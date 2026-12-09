'use strict';
// Tests for demo mode: fictional Ledgerline Bank data, zero real providers, live progression and HTTP wiring.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { Collector } = require('../src/collector');
const { serve } = require('../src/server');

// Local afternoon timestamp so "earlier today" samples are after local midnight in every timezone.
const T0 = new Date(2026, 5, 10, 14, 30, 0).getTime();

function request({ port, reqPath, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: { Connection: 'close', ...headers },
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('demo mode loads only the demo provider and no real provider', () => {
  const col = new Collector({ demo: true });
  assert.strictEqual(col.demo, true);
  assert.strictEqual(col.providers.length, 1);
  assert.strictEqual(col.providers[0].id, 'demo');

  const state = col.collect(T0);
  assert.strictEqual(state.demo, true);
  assert.strictEqual(state.now, T0);
  // Real provider tool summaries are exposed for UI tool-filter chips without loading real providers.
  assert.strictEqual(state.providers.length, 5);
  for (const p of state.providers) {
    assert.strictEqual(p.available, true);
    assert.strictEqual(p.error, null);
    assert.ok(p.sessions > 0, `expected demo sessions for ${p.label}`);
  }
});

test('demo payload has workspaces, every state, subagents (incl. 3-level tree), 3 usage vendors and exact quotas', () => {
  const col = new Collector({ demo: true, origin: T0 });
  const state = col.collect(T0);

  // Several workspaces under the fictional Ledgerline root
  const wsNames = new Set(state.workspaces.map((w) => w.name));
  for (const expected of ['payments-api', 'mobile-app', 'risk-models', 'core-ledger', 'infra']) {
    assert.ok(wsNames.has(expected), `missing workspace ${expected}`);
  }
  for (const w of state.workspaces) {
    assert.ok(w.path.startsWith('/work/ledgerline/'), `expected fictional path, got ${w.path}`);
  }

  // Sessions in every state
  const states = new Set(state.sessions.map((s) => s.state));
  for (const st of ['working', 'idle', 'stalled', 'failed', 'done']) {
    assert.ok(states.has(st), `expected at least one session in state "${st}"`);
  }

  // All 5 fictional engineers present
  const users = new Set(state.sessions.map((s) => s.user));
  for (const person of ['Maya Chen', 'Daniel Okafor', 'Sofia Romero', 'Ken Tanaka', 'Aylin Demir']) {
    assert.ok(users.has(person), `missing fictional engineer ${person}`);
  }

  // Subagents and 3-level tree in core-ledger
  const byId = new Map(state.sessions.map((s) => [s.id, s]));
  const subs = state.sessions.filter((s) => s.kind === 'subagent');
  assert.ok(subs.length >= 8, `expected at least 8 subagents, got ${subs.length}`);
  for (const sub of subs) {
    assert.ok(sub.parent && byId.has(sub.parent), `subagent ${sub.id} should have valid parent`);
  }
  const ledRoot = byId.get('cc:led-root');
  const ledMid = byId.get('cc:led-root/agent-posting');
  const ledLeaf = byId.get('cc:led-root/agent-posting-fuzz');
  assert.ok(ledRoot && ledMid && ledLeaf, 'expected 3-level core-ledger tree');
  assert.strictEqual(ledMid.parent, ledRoot.id);
  assert.strictEqual(ledLeaf.parent, ledMid.id);
  assert.strictEqual(ledRoot.state, 'working', 'parent should be lifted to working by active subagents');
  assert.ok(ledRoot.tokens_tree.out > ledRoot.tokens.out, 'tokens_tree should roll up descendant tokens');

  // Session shape parity
  for (const s of state.sessions) {
    assert.ok(/^(cc|ag|cx|gc|cr):/.test(s.id), `unexpected id prefix: ${s.id}`);
    assert.ok(Array.isArray(s.activity) && s.activity.length === 30, `activity beat should have 30 bins for ${s.id}`);
    assert.ok(s.started <= s.last, `started <= last for ${s.id}`);
    // cloud sessions keep no transcript, so they have no model
    assert.ok(s.label && s.task && (s.model || s.provider === 'claude-remote') && s.vendor, `missing display fields on ${s.id}`);
    assert.strictEqual(s.samples, undefined, 'samples should be stripped from serialized payload');
  }

  // 3 vendors in usage with 6-hour activity series
  const vendors = new Map(state.usage.vendors.map((v) => [v.vendor, v]));
  for (const v of ['anthropic', 'openai', 'google']) {
    const card = vendors.get(v);
    assert.ok(card, `missing usage vendor ${v}`);
    assert.ok(card.today > 0, `${v} today tokens should be > 0`);
    assert.ok(card.h5 > 0, `${v} 5h tokens should be > 0`);
    assert.ok(card.week > card.today, `${v} week tokens should exceed today`);
    assert.strictEqual(card.series.length, 36, `${v} series should cover 6 hours (36 x 10 min)`);
    assert.ok(card.series.some((n) => n > 0), `${v} series should have non-zero bins`);
    assert.ok(card.models.length >= 2, `${v} should include multiple models`);
  }

  // Quotas with 5h and week windows and exact future resets_at
  assert.ok(state.quotas.length >= 3, 'expected quota cards for Claude, Codex and Antigravity');
  for (const q of state.quotas) {
    const winMap = new Map(q.windows.map((w) => [w.window, w]));
    const w5 = winMap.get('5h');
    const wk = winMap.get('week');
    assert.ok(w5 && wk, `quota ${q.id} should expose both 5h and week windows`);
    assert.ok(typeof w5.left_pct === 'number' && w5.left_pct > 0 && w5.left_pct <= 100);
    assert.ok(typeof wk.left_pct === 'number' && wk.left_pct > 0 && wk.left_pct <= 100);
    assert.ok(typeof w5.resets_at === 'number' && w5.resets_at > T0 && w5.resets_at - T0 <= 5 * 3600e3);
    assert.ok(typeof wk.resets_at === 'number' && wk.resets_at > T0 && wk.resets_at - T0 <= 7 * 86400e3);
  }
});

test('two collects 10 s apart show deterministic progress, and longer spans rotate subagents and stalls', () => {
  const col = new Collector({ demo: true, origin: T0 });
  const s1 = col.collect(T0);
  const s1Again = col.collect(T0);
  assert.deepStrictEqual(s1Again, s1, 'same timestamp should be deterministic');

  const s2 = col.collect(T0 + 10_000);
  const byId1 = new Map(s1.sessions.map((s) => [s.id, s]));
  const byId2 = new Map(s2.sessions.map((s) => [s.id, s]));

  // Working sessions gain steps and tokens over 10 s
  for (const id of ['cc:pay-lead', 'cx:pay-fraud', 'ag:mob-lead', 'gc:mob-i18n', 'cc:risk-backtest']) {
    const a = byId1.get(id);
    const b = byId2.get(id);
    assert.ok(a && b, `expected session ${id}`);
    assert.strictEqual(a.state, 'working');
    assert.strictEqual(b.state, 'working');
    assert.ok(b.steps > a.steps, `${id} steps should increase (${a.steps} -> ${b.steps})`);
    const totA = a.tokens.in + a.tokens.cache + a.tokens.out;
    const totB = b.tokens.in + b.tokens.cache + b.tokens.out;
    assert.ok(totB > totA, `${id} tokens should increase (${totA} -> ${totB})`);
    assert.ok(b.last > a.last, `${id} last timestamp should advance`);
  }

  // Usage grows
  assert.ok(s2.usage.today > s1.usage.today, 'usage.today should grow over 10 s');

  // 5h quotas tick down slowly while reset times stay fixed
  for (let i = 0; i < s1.quotas.length; i++) {
    if (s1.quotas[i].stale) continue; // a previous account's last reading does not move
    const q1 = s1.quotas[i].windows.find((w) => w.window === '5h');
    const q2 = s2.quotas[i].windows.find((w) => w.window === '5h');
    assert.strictEqual(q2.resets_at, q1.resets_at, '5h reset timestamp should stay fixed');
    assert.ok(q2.left_pct < q1.left_pct, `5h quota should tick down (${q1.left_pct} -> ${q2.left_pct})`);
  }

  // After 75 s, the rotating payments-api subagent finishes and a new wave starts
  const sWave = col.collect(T0 + 75_000);
  const byIdWave = new Map(sWave.sessions.map((s) => [s.id, s]));
  assert.strictEqual(byId1.get('cc:pay-lead/agent-wave-0').state, 'working');
  assert.strictEqual(byIdWave.get('cc:pay-lead/agent-wave-0').state, 'done');
  assert.strictEqual(byIdWave.get('cc:pay-lead/agent-wave-1').state, 'working');

  // After 110 s, the stalled payments agent recovers and the infra deploy agent stalls
  const sStall = col.collect(T0 + 110_000);
  const byIdStall = new Map(sStall.sessions.map((s) => [s.id, s]));
  assert.strictEqual(byId1.get('cc:pay-perm').state, 'stalled');
  assert.strictEqual(byId1.get('cc:inf-deploy').state, 'working');
  assert.strictEqual(byIdStall.get('cc:pay-perm').state, 'working');
  assert.strictEqual(byIdStall.get('cc:inf-deploy').state, 'stalled');
});

test('trace and expand work for demo session ids and return null for unknown ids', () => {
  const col = new Collector({ demo: true, origin: T0 });
  const tr1 = col.trace('cc:pay-lead', 30, T0);
  assert.ok(tr1 && Array.isArray(tr1.rows) && tr1.rows.length > 0, 'trace should return rows');
  assert.ok(tr1.task_full && tr1.task_full.includes('ACH'), 'trace should include full task');
  assert.ok(Array.isArray(tr1.files) && tr1.files.length > 0, 'trace should include touched files');

  const tr2 = col.trace('cc:pay-lead', 30, T0 + 10_000);
  assert.ok(tr2.total > tr1.total, `trace total should grow over 10 s (${tr1.total} -> ${tr2.total})`);

  const trErr = col.trace('cx:pay-build-err', 30, T0);
  assert.ok(trErr.rows.some((r) => r.err === 1), 'failed session trace should include an error row');

  const exp = col.expand('cc:pay-lead', 0);
  assert.ok(exp && typeof exp.text === 'string' && exp.text.length > 0);

  assert.strictEqual(col.trace('cc:does-not-exist', 30, T0), null);
  assert.strictEqual(col.trace('unknown-prefix:123', 30, T0), null);
});

test('HTTP server serves demo state and trace via demo option and AO_DEMO=1', async (t) => {
  const origLog = console.log;
  console.log = () => {};
  const { srv, col } = serve({ port: 0, host: '127.0.0.1', demo: true });
  try {
    if (!srv.listening) {
      await new Promise((resolve, reject) => {
        srv.once('listening', resolve);
        srv.once('error', reject);
      });
    }
    const { port } = srv.address();
    assert.strictEqual(col.providers.length, 1);
    assert.strictEqual(col.providers[0].id, 'demo');

    await t.test('GET /api/state returns demo: true with populated data', async () => {
      const res = await request({ port, reqPath: '/api/state' });
      assert.strictEqual(res.status, 200);
      const data = JSON.parse(res.body);
      assert.strictEqual(data.demo, true);
      assert.ok(data.workspaces.length >= 5);
      assert.strictEqual(data.usage.vendors.length, 3);
      assert.ok(data.quotas.length >= 3);
    });

    await t.test('GET /api/trace/<demo-id> returns 200 and unknown id returns 404', async () => {
      const ok = await request({ port, reqPath: '/api/trace/cc:pay-lead' });
      assert.strictEqual(ok.status, 200);
      const tr = JSON.parse(ok.body);
      assert.ok(Array.isArray(tr.rows) && tr.rows.length > 0);

      const miss = await request({ port, reqPath: '/api/trace/cc:not-a-demo-id' });
      assert.strictEqual(miss.status, 404);
    });
  } finally {
    console.log = origLog;
    await new Promise((resolve) => {
      srv.close(resolve);
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
  }

  // Also verify AO_DEMO=1 activates demo mode
  const prevDemo = process.env.AO_DEMO;
  process.env.AO_DEMO = '1';
  console.log = () => {};
  const { srv: srvEnv, col: colEnv } = serve({ port: 0, host: '127.0.0.1' });
  try {
    if (!srvEnv.listening) {
      await new Promise((resolve, reject) => {
        srvEnv.once('listening', resolve);
        srvEnv.once('error', reject);
      });
    }
    assert.strictEqual(colEnv.demo, true);
    assert.strictEqual(colEnv.providers.length, 1);
    assert.strictEqual(colEnv.providers[0].id, 'demo');
    const res = await request({ port: srvEnv.address().port, reqPath: '/api/state' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(JSON.parse(res.body).demo, true);
  } finally {
    console.log = origLog;
    if (prevDemo === undefined) delete process.env.AO_DEMO;
    else process.env.AO_DEMO = prevDemo;
    await new Promise((resolve) => {
      srvEnv.close(resolve);
      if (typeof srvEnv.closeAllConnections === 'function') srvEnv.closeAllConnections();
    });
  }
});
