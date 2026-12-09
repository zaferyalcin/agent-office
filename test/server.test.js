'use strict';
// Real HTTP server integration tests against an empty temp config (never reads the machine's logs).
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { serve, loadConfig } = require('../src/server');

function request({ port, reqPath, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const buf = body !== undefined ? Buffer.from(body, 'utf8') : null;
    const reqHeaders = { Connection: 'close', ...headers };
    if (buf !== null && !('Content-Length' in reqHeaders) && !('content-length' in reqHeaders)) {
      reqHeaders['Content-Length'] = buf.length;
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: reqHeaders,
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
    if (buf !== null) req.end(buf);
    else req.end();
  });
}

test('HTTP server serves UI, API state, security guards and trace 404s', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-server-test-'));
  const emptyDir = path.join(tmpDir, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    providers: {
      'claude-code': { root: emptyDir, quota: 'off', appData: emptyDir },
      antigravity: { brain: emptyDir, runs: '', quota: false },
      codex: { home: emptyDir },
      'gemini-cli': { root: emptyDir },
      'claude-remote': { logs: emptyDir, data: emptyDir },
    },
  }));

  const { srv } = serve({ port: 0, host: '127.0.0.1', config: cfgFile });
  if (!srv.listening) {
    await new Promise((resolve, reject) => {
      srv.once('listening', resolve);
      srv.once('error', reject);
    });
  }
  const { port } = srv.address();
  assert.ok(port > 0, 'ephemeral port should be assigned by the OS');

  try {
    await t.test('GET / returns 200 HTML containing Agent Office', async () => {
      const res = await request({ port, reqPath: '/' });
      assert.strictEqual(res.status, 200);
      assert.match(String(res.headers['content-type'] || ''), /^text\/html/i);
      assert.ok(res.body.includes('Agent Office'), 'index HTML should contain "Agent Office"');
    });

    await t.test('static assets return 200 with sensible content types', async () => {
      const assets = [
        ['/app.js', /javascript/i],
        ['/app.css', /^text\/css/i],
        ['/i18n.js', /javascript/i],
        ['/studio.js', /javascript/i],
        ['/favicon.svg', /^image\/svg\+xml/i],
        ['/vendor/three/three.module.js', /javascript/i],
      ];
      for (const [reqPath, mimeRe] of assets) {
        const res = await request({ port, reqPath });
        assert.strictEqual(res.status, 200, `${reqPath} should return 200`);
        assert.match(String(res.headers['content-type'] || ''), mimeRe, `${reqPath} content-type`);
        assert.ok(res.body.length > 0, `${reqPath} should be non-empty`);
      }
    });

    await t.test('GET /api/state returns valid JSON with documented shape and no sessions', async () => {
      const res = await request({ port, reqPath: '/api/state' });
      assert.strictEqual(res.status, 200);
      assert.match(String(res.headers['content-type'] || ''), /^application\/json/i);
      const data = JSON.parse(res.body);

      assert.strictEqual(typeof data.now, 'number');
      assert.ok(data.now > 0);
      assert.strictEqual(typeof data.version, 'number');
      assert.ok(Array.isArray(data.providers));
      assert.strictEqual(data.providers.length, 5);
      assert.deepStrictEqual(data.sessions, []);
      assert.deepStrictEqual(data.workspaces, []);
      assert.ok(data.usage && typeof data.usage === 'object');
      assert.strictEqual(data.usage.today, 0);
      assert.deepStrictEqual(data.usage.vendors, []);
      assert.deepStrictEqual(data.quotas, []);
      assert.ok(data.totals && typeof data.totals === 'object');
      assert.strictEqual(data.totals.working, 0);
      assert.strictEqual(data.totals.idle, 0);
      assert.deepStrictEqual(data.totals.stalled, []);
      assert.strictEqual(data.totals.tokens_today, 0);
      assert.strictEqual(data.totals.rate_per_min, 0);
      assert.strictEqual(data.totals.sessions, 0);
    });

    await t.test('non-GET methods are refused', async () => {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const r1 = await request({ port, reqPath: '/', method });
        assert.strictEqual(r1.status, 405, `${method} / should return 405`);
        const r2 = await request({ port, reqPath: '/api/state', method });
        assert.strictEqual(r2.status, 405, `${method} /api/state should return 405`);
      }
    });

    await t.test('wrong Host header is refused by DNS-rebinding guard', async () => {
      const bad1 = await request({ port, reqPath: '/api/state', headers: { Host: 'evil.example:' + port } });
      assert.strictEqual(bad1.status, 403);
      const bad2 = await request({ port, reqPath: '/', headers: { Host: 'attacker.invalid' } });
      assert.strictEqual(bad2.status, 403);
      const badZero = await request({ port, reqPath: '/api/state', headers: { Host: '127.0.0.1:0' } });
      assert.strictEqual(badZero.status, 403);

      const okLocalhost = await request({ port, reqPath: '/api/state', headers: { Host: 'localhost:' + port } });
      assert.strictEqual(okLocalhost.status, 200);
    });

    await t.test('path traversal attempts do not leak files', async () => {
      const attempts = [
        '/../package.json',
        '/%2e%2e/package.json',
        '/%2e%2e%2fpackage.json',
        '/vendor/%2e%2e/%2e%2e/package.json',
        '/..%5cpackage.json',
      ];
      for (const reqPath of attempts) {
        const res = await request({ port, reqPath });
        assert.strictEqual(res.status, 404, `${reqPath} should return 404`);
        assert.ok(!res.body.includes('"agent-office"'), `${reqPath} must not leak package.json`);
      }
    });

    await t.test('unknown trace id returns 404 without crashing', async () => {
      const ids = [
        '/api/trace/does-not-exist',
        '/api/trace/cc:missing-session',
        '/api/trace/cx:missing-session',
        '/api/trace/gc:missing-session',
        '/api/trace/ag:missing-session',
        '/api/trace/ag:missing-session?expand=0',
      ];
      for (const reqPath of ids) {
        const res = await request({ port, reqPath });
        assert.strictEqual(res.status, 404, `${reqPath} should return 404`);
      }
      // Server remains healthy after unknown trace lookups
      const after = await request({ port, reqPath: '/api/state' });
      assert.strictEqual(after.status, 200);
    });
  } finally {
    await new Promise((resolve) => {
      srv.close(resolve);
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('serve() supports ephemeral port 0 (number and string) over AO_PORT and cfg.port', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-port0-test-'));
  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    port: 5999,
    providers: {
      'claude-code': { enabled: false },
      antigravity: { enabled: false },
      codex: { enabled: false },
      'gemini-cli': { enabled: false },
      'claude-remote': { enabled: false },
    },
  }));

  const prevAoPort = process.env.AO_PORT;
  process.env.AO_PORT = '5998';
  const origLog = console.log;
  try {
    for (const portOpt of [0, '0']) {
      const logs = [];
      console.log = (...args) => logs.push(args.join(' '));
      const { srv } = serve({ port: portOpt, host: '127.0.0.1', config: cfgFile });
      try {
        if (!srv.listening) {
          await new Promise((resolve, reject) => {
            srv.once('listening', resolve);
            srv.once('error', reject);
          });
        }
        const boundPort = srv.address().port;
        assert.ok(boundPort > 0 && boundPort !== 4777 && boundPort !== 5998 && boundPort !== 5999,
          `expected OS ephemeral port for port=${JSON.stringify(portOpt)}, got ${boundPort}`);
        assert.ok(logs.some((l) => l.includes('http://127.0.0.1:' + boundPort + '/')),
          'startup log should include the bound port, not :0');
        assert.ok(!logs.some((l) => l.includes(':0/')), 'startup log must not print :0');

        const okRes = await request({ port: boundPort, reqPath: '/api/state' });
        assert.strictEqual(okRes.status, 200);
        const badZero = await request({ port: boundPort, reqPath: '/api/state', headers: { Host: '127.0.0.1:0' } });
        assert.strictEqual(badZero.status, 403);
      } finally {
        console.log = origLog;
        await new Promise((resolve) => {
          srv.close(resolve);
          if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        });
      }
    }
  } finally {
    console.log = origLog;
    if (prevAoPort === undefined) delete process.env.AO_PORT;
    else process.env.AO_PORT = prevAoPort;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/trace/ag:<unknown> returns 404 without invoking agy usage when Antigravity is unavailable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-trace-unavail-'));
  const missingBrain = path.join(tmpDir, 'no-brain');
  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    providers: {
      'claude-code': { enabled: false },
      codex: { enabled: false },
      'gemini-cli': { enabled: false },
      'claude-remote': { enabled: false },
      antigravity: { brain: missingBrain, runs: '' },
    },
  }));
  const prevNoUsage = process.env.AGY_NO_USAGE;
  delete process.env.AGY_NO_USAGE;
  const { srv, col } = serve({ port: 0, host: '127.0.0.1', config: cfgFile });
  try {
    if (!srv.listening) {
      await new Promise((resolve, reject) => {
        srv.once('listening', resolve);
        srv.once('error', reject);
      });
    }
    const { port } = srv.address();
    const res = await request({ port, reqPath: '/api/trace/ag:does-not-exist' });
    assert.strictEqual(res.status, 404);
    const ag = col.find('ag:does-not-exist');
    assert.strictEqual(ag.available(), false);
    assert.strictEqual(ag.col.quota.tried, 0);
  } finally {
    if (prevNoUsage === undefined) delete process.env.AGY_NO_USAGE;
    else process.env.AGY_NO_USAGE = prevNoUsage;
    await new Promise((resolve) => {
      srv.close(resolve);
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig() throws on a missing or empty explicit config path', () => {
  const missing = path.join(os.tmpdir(), 'ao-definitely-missing-' + Date.now() + '.json');
  assert.throws(() => loadConfig(missing), /not found/i);
  assert.throws(() => loadConfig(''), /empty/i);
});

test('HTTP /api/history, /api/report and /api/open guards, cwd resolution and platform spawn', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-open-test-'));
  const ccRoot = path.join(tmpDir, 'cc-projects');
  const projDir = path.join(tmpDir, 'my-service');
  const ccProjDir = path.join(ccRoot, 'proj-a');
  fs.mkdirSync(path.join(projDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(projDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(ccProjDir, 'sess-1', 'subagents'), { recursive: true });

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const nowIso = (msAgo) => new Date(Math.max(todayStart.getTime() + 1000, Date.now() - msAgo)).toISOString();
  const base = { cwd: projDir, gitBranch: 'main', entrypoint: 'cli', sessionId: 'sess-1' };
  const mainLines = [
    { ...base, type: 'user', timestamp: nowIso(60e3), message: { role: 'user', content: 'Implement weekly history endpoint' } },
    { ...base, type: 'assistant', timestamp: nowIso(30e3), message: { id: 'm1', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }], usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 500 } } },
  ];
  fs.writeFileSync(path.join(ccProjDir, 'sess-1.jsonl'), mainLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(
    path.join(ccProjDir, 'sess-1', 'subagents', 'agent-sub1.jsonl'),
    JSON.stringify({ ...base, type: 'assistant', timestamp: nowIso(20e3), message: { id: 'm2', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Tests ok' }], usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 100 } } }) + '\n'
  );
  fs.writeFileSync(
    path.join(ccProjDir, 'sess-1', 'subagents', 'agent-sub1.meta.json'),
    JSON.stringify({ agentType: 'tester', description: 'Run unit tests' })
  );

  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    history: false,
    providers: {
      'claude-code': { root: ccRoot, quota: 'off' },
      antigravity: { enabled: false },
      codex: { enabled: false },
      'gemini-cli': { enabled: false },
      'claude-remote': { enabled: false },
    },
  }));

  const spawns = [];
  const fakeSpawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.unref = () => {};
    spawns.push({ cmd, args, opts });
    return child;
  };

  const origLog = console.log;
  console.log = () => {};
  const { srv } = serve({ port: 0, host: '127.0.0.1', config: cfgFile, spawn: fakeSpawn, platform: 'linux' });
  try {
    if (!srv.listening) {
      await new Promise((resolve, reject) => {
        srv.once('listening', resolve);
        srv.once('error', reject);
      });
    }
    const { port } = srv.address();

    await t.test('GET /api/state exposes can_open and quota_warn_pct', async () => {
      const res = await request({ port, reqPath: '/api/state' });
      assert.strictEqual(res.status, 200);
      const data = JSON.parse(res.body);
      assert.strictEqual(data.can_open, true);
      assert.strictEqual(data.quota_warn_pct, 10);
    });

    await t.test('GET /api/history returns 7 days and rolls up child tokens into top_agents', async () => {
      const res = await request({ port, reqPath: '/api/history' });
      assert.strictEqual(res.status, 200);
      const data = JSON.parse(res.body);
      assert.strictEqual(data.days.length, 7);
      assert.strictEqual(data.by_workspace.length, 1);
      assert.strictEqual(data.by_workspace[0].name, 'my-service');
      assert.strictEqual(data.by_workspace[0].total, 6600);
      assert.strictEqual(data.by_vendor[0].vendor, 'anthropic');
      assert.strictEqual(data.by_vendor[0].total, 6600);
      assert.strictEqual(data.top_agents.length, 1);
      assert.strictEqual(data.top_agents[0].id, 'cc:sess-1');
      assert.strictEqual(data.top_agents[0].total, 6600);
    });

    await t.test('GET /api/report defaults to today, includes markdown, and rejects bad days with 400', async () => {
      const res = await request({ port, reqPath: '/api/report' });
      assert.strictEqual(res.status, 200);
      const rep = JSON.parse(res.body);
      assert.strictEqual(rep.totals.tokens, 6600);
      assert.strictEqual(rep.totals.agents, 1);
      assert.ok(rep.markdown.includes('## my-service'));

      const bad1 = await request({ port, reqPath: '/api/report?day=2020-01-01' });
      assert.strictEqual(bad1.status, 400);
      const bad2 = await request({ port, reqPath: '/api/report?day=not-a-day' });
      assert.strictEqual(bad2.status, 400);
    });

    await t.test('POST /api/open enforces header, content-type, body limit, session lookup, and ignores client path', async () => {
      // Missing X-Agent-Office header -> 403
      const noHdr = await request({
        port, reqPath: '/api/open', method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'cc:sess-1', what: 'folder' }),
      });
      assert.strictEqual(noHdr.status, 403);

      // Wrong Content-Type -> 415
      const badCt = await request({
        port, reqPath: '/api/open', method: 'POST',
        headers: { 'X-Agent-Office': '1', 'Content-Type': 'text/plain' },
        body: JSON.stringify({ id: 'cc:sess-1', what: 'folder' }),
      });
      assert.strictEqual(badCt.status, 415);

      // Body over 4 KB -> 413
      const tooBig = await request({
        port, reqPath: '/api/open', method: 'POST',
        headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'cc:sess-1', what: 'folder', pad: 'x'.repeat(5000) }),
      });
      assert.strictEqual(tooBig.status, 413);

      // Unknown session id -> 404
      const unknown = await request({
        port, reqPath: '/api/open', method: 'POST',
        headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'cc:does-not-exist', what: 'folder' }),
      });
      assert.strictEqual(unknown.status, 404);
      assert.strictEqual(spawns.length, 0);

      // Valid id with hostile client path -> uses session cwd, never client path
      const ok = await request({
        port, reqPath: '/api/open', method: 'POST',
        headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'cc:sess-1', what: 'folder', path: '/etc/passwd' }),
      });
      assert.strictEqual(ok.status, 200);
      assert.deepStrictEqual(JSON.parse(ok.body), { ok: true, path: projDir });
      assert.strictEqual(spawns.length, 1);
      assert.strictEqual(spawns[0].cmd, 'xdg-open');
      assert.deepStrictEqual(spawns[0].args, [projDir]);

      // Terminal target on linux
      const okTerm = await request({
        port, reqPath: '/api/open', method: 'POST',
        headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'cc:sess-1', what: 'terminal' }),
      });
      assert.strictEqual(okTerm.status, 200);
      assert.strictEqual(spawns.length, 2);
      assert.strictEqual(spawns[1].cmd, 'x-terminal-emulator');
      assert.deepStrictEqual(spawns[1].args, ['--working-directory=' + projDir]);
    });
  } finally {
    console.log = origLog;
    await new Promise((resolve) => {
      srv.close(resolve);
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/open returns 403 disabled when allow_open:false and spawns nothing in demo mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-open-dis-'));
  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    allow_open: false,
    history: false,
    providers: {
      'claude-code': { enabled: false },
      antigravity: { enabled: false },
      codex: { enabled: false },
      'gemini-cli': { enabled: false },
      'claude-remote': { enabled: false },
    },
  }));
  const spawns = [];
  const fakeSpawn = (cmd, args) => { spawns.push({ cmd, args }); return { on() {}, unref() {} }; };
  const origLog = console.log;
  console.log = () => {};

  const { srv } = serve({ port: 0, host: '127.0.0.1', config: cfgFile, spawn: fakeSpawn });
  try {
    if (!srv.listening) {
      await new Promise((resolve, reject) => {
        srv.once('listening', resolve);
        srv.once('error', reject);
      });
    }
    const { port } = srv.address();
    const stRes = await request({ port, reqPath: '/api/state' });
    assert.strictEqual(JSON.parse(stRes.body).can_open, false);

    const openRes = await request({
      port, reqPath: '/api/open', method: 'POST',
      headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'cc:anything', what: 'folder' }),
    });
    assert.strictEqual(openRes.status, 403);
    assert.deepStrictEqual(JSON.parse(openRes.body), { error: 'disabled' });
    assert.strictEqual(spawns.length, 0);
  } finally {
    console.log = origLog;
    await new Promise((resolve) => {
      srv.close(resolve);
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Demo mode: returns ok + demo + fictional path, spawns nothing
  console.log = () => {};
  const { srv: demoSrv } = serve({ port: 0, host: '127.0.0.1', demo: true, spawn: fakeSpawn });
  try {
    if (!demoSrv.listening) {
      await new Promise((resolve, reject) => {
        demoSrv.once('listening', resolve);
        demoSrv.once('error', reject);
      });
    }
    const { port } = demoSrv.address();
    const res = await request({
      port, reqPath: '/api/open', method: 'POST',
      headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'cc:pay-lead', what: 'terminal' }),
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { ok: true, demo: true, path: '/work/ledgerline/payments-api' });
    assert.strictEqual(spawns.length, 0, 'demo mode must not spawn anything');

    const miss = await request({
      port, reqPath: '/api/open', method: 'POST',
      headers: { 'X-Agent-Office': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'cc:missing', what: 'folder' }),
    });
    assert.strictEqual(miss.status, 404);
  } finally {
    console.log = origLog;
    await new Promise((resolve) => {
      demoSrv.close(resolve);
      if (typeof demoSrv.closeAllConnections === 'function') demoSrv.closeAllConnections();
    });
  }
});
