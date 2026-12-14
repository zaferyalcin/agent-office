'use strict';
// Tests for QuotaHistory, Collector.history(), Collector.report(), quota low warnings, openPath and demo 7-day data.
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MIN, HOUR, DAY, Samples } = require('../src/util');
const { QuotaHistory } = require('../src/history');
const { Collector, formatLocalDay } = require('../src/collector');
const { openPath, SPAWN_OPTS } = require('../src/open');

const T0 = new Date(2026, 5, 10, 14, 30, 0).getTime();

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'ao-hist-test-'));
}

test('QuotaHistory records at most every 10 minutes, skips nulls, drops >8d, and persists', () => {
  const dir = mkTmp('ao-qh-');
  const file = path.join(dir, 'nested', 'quota-history.json');
  try {
    const qh = new QuotaHistory({ file });
    const card = (pct5h, pctWk) => [{
      id: 'claude-code',
      tool: 'Claude Code',
      label: 'Claude subscription',
      windows: [
        { window: '5h', label: null, left_pct: pct5h, resets_at: T0 + 2 * HOUR },
        { window: 'week', label: null, left_pct: pctWk, resets_at: T0 + 3 * DAY },
      ],
    }];

    // Initial record at T0 - 9 days (will later age out)
    const oldTs = T0 - 9 * DAY;
    qh.record(card(95, null), oldTs);
    assert.strictEqual(qh.list(oldTs).length, 1, 'null left_pct window should be skipped');
    assert.strictEqual(qh.list(oldTs)[0].key, 'claude-code:5h');
    assert.strictEqual(qh.list(oldTs)[0].label, 'Claude Code 5-hour window');
    assert.strictEqual(fs.existsSync(file), true, 'history file and parent folder should be created');

    // Within 10 min of previous point: ignored
    qh.record(card(90, null), oldTs + 5 * MIN);
    assert.strictEqual(qh.list(oldTs + 5 * MIN)[0].points.length, 1);

    // At T0: >8d old point dropped, new points recorded
    qh.record(card(42, 70), T0);
    // Within 10 min of T0: ignored
    qh.record(card(40, 69), T0 + 9 * MIN);
    // Exactly 10 min later: recorded
    qh.record(card(38, 68), T0 + 10 * MIN);

    const list = qh.list(T0 + 10 * MIN);
    const s5 = list.find((x) => x.key === 'claude-code:5h');
    const sw = list.find((x) => x.key === 'claude-code:week');
    assert.ok(s5 && sw, 'both windows should be present');
    assert.deepStrictEqual(s5.points, [[T0, 42], [T0 + 10 * MIN, 38]], 'points >8d old dropped and throttled to 10 min');
    assert.deepStrictEqual(sw.points, [[T0, 70], [T0 + 10 * MIN, 68]]);

    // Survives reload from JSON file
    const reloaded = new QuotaHistory({ file });
    const list2 = reloaded.list(T0 + 10 * MIN);
    assert.deepStrictEqual(list2, list);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QuotaHistory with history:false keeps points in memory and writes no file', () => {
  const dir = mkTmp('ao-qh-nofile-');
  const file = path.join(dir, 'should-not-exist.json');
  try {
    const qh = new QuotaHistory({ history: false, file });
    qh.record([{ id: 'codex', tool: 'Codex', windows: [{ window: '5h', left_pct: 55 }] }], T0);
    assert.strictEqual(fs.existsSync(file), false, 'history:false must not write a file');
    const list = qh.list(T0);
    assert.strictEqual(list.length, 1);
    assert.deepStrictEqual(list[0].points, [[T0, 55]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QuotaHistory survives unreadable and corrupt files without crashing', () => {
  const dir = mkTmp('ao-qh-err-');
  const corruptFile = path.join(dir, 'corrupt.json');
  fs.writeFileSync(corruptFile, '{not valid json', 'utf8');
  const origErr = console.error;
  const errs = [];
  console.error = (...args) => errs.push(args.join(' '));
  try {
    // Corrupt JSON on load is ignored
    const qhCorrupt = new QuotaHistory({ file: corruptFile });
    assert.deepStrictEqual(qhCorrupt.list(T0), []);

    // Path pointing to a directory fails both read and write, logs at most once, never throws
    const qhDir = new QuotaHistory({ file: dir });
    qhDir.record([{ id: 'codex', tool: 'Codex', windows: [{ window: '5h', left_pct: 50 }] }], T0);
    qhDir.record([{ id: 'codex', tool: 'Codex', windows: [{ window: '5h', left_pct: 45 }] }], T0 + 15 * MIN);
    assert.strictEqual(errs.length, 1, 'write error should be logged once');
    assert.strictEqual(qhDir.list(T0 + 15 * MIN)[0].points.length, 2, 'in-memory history still kept');
  } finally {
    console.error = origErr;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Collector.history() and Collector.report() compute 7-day totals, roll up children, and validate days', () => {
  const dayStart = (daysAgo, hour) => new Date(2026, 5, 10 - daysAgo, hour, 15, 0).getTime();

  const makeSamples = (entries) => {
    const s = new Samples();
    for (const [ts, model, tin, tc, tout] of entries) s.add(ts, model, tin, tc, tout);
    return s;
  };

  const wsAlpha = { id: '/work/alpha', name: 'alpha', path: '/work/alpha', top: '/work/alpha', branch: 'main', git: true };
  const wsBeta = { id: '/work/beta', name: 'beta', path: '/work/beta', top: '/work/beta', branch: 'main', git: true };

  const mockProvider = {
    id: 'claude-code',
    label: 'Claude Code',
    available: () => true,
    scan: () => [
      {
        id: 'cc:root1', provider: 'claude-code', tool: 'Claude Code', kind: 'session', parent: null,
        name: 'Claude Code', role: '', label: 'Alpha root', task: 'Build payment retry pipeline for alpha',
        cwd: wsAlpha.path, ws: wsAlpha, branch: 'main', client: 'cli', user: 'Alice', account: 'a@example',
        started: dayStart(0, 9), last: T0 - 20_000, steps: 10, model: 'claude-opus-5-5', models: {},
        tokens: { in: 1000, cache: 5000, out: 500 }, end: 'tool', interactive: true, last_action: 'Bash: npm test',
        samples: makeSamples([
          [dayStart(0, 10), 'claude-opus-5-5', 100000, 200000, 40000], // 340k today
          [dayStart(2, 11), 'claude-opus-5-5', 50000, 50000, 10000],   // 110k 2 days ago
        ]),
      },
      {
        id: 'cc:root1/sub1', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:root1',
        name: 'sub-tester', role: 'tests', label: 'sub-tester', task: 'Run unit tests',
        cwd: wsAlpha.path, ws: wsAlpha, branch: 'main', client: 'cli', user: 'Alice', account: 'a@example',
        started: dayStart(0, 10), last: T0 - 15_000, steps: 5, model: 'claude-sonnet-5-5', models: {},
        tokens: { in: 500, cache: 2000, out: 200 }, end: 'tool', interactive: false, last_action: 'Bash: npm test',
        samples: makeSamples([
          [dayStart(0, 11), 'claude-sonnet-5-5', 400000, 500000, 100000], // 1M today (child)
        ]),
      },
      {
        id: 'cc:root1/sub2', provider: 'claude-code', tool: 'Claude Code', kind: 'subagent', parent: 'cc:root1/sub1',
        name: 'sub-leaf', role: 'lint', label: 'sub-leaf', task: 'Run linter',
        cwd: wsAlpha.path, ws: wsAlpha, branch: 'main', client: 'cli', user: 'Alice', account: 'a@example',
        started: dayStart(0, 11), last: T0 - 10_000, steps: 2, model: 'claude-haiku-5-5', models: {},
        tokens: { in: 100, cache: 400, out: 50 }, end: 'final', interactive: false, last_action: 'Bash: lint',
        samples: makeSamples([
          [dayStart(0, 12), 'claude-haiku-5-5', 10000, 40000, 10000], // 60k today (grandchild)
        ]),
      },
      {
        id: 'cx:root2', provider: 'codex', tool: 'Codex', kind: 'session', parent: null,
        name: 'Codex', role: '', label: 'Beta migration', task: 'Upgrade database schema in beta service',
        cwd: wsBeta.path, ws: wsBeta, branch: 'dev', client: 'cli', user: 'Bob', account: 'b@example',
        started: dayStart(0, 12), last: T0 - 10 * MIN, steps: 4, model: 'gpt-5-codex', models: {},
        tokens: { in: 500, cache: 1000, out: 200 }, end: 'error', interactive: true, last_action: 'shell: migrate',
        samples: makeSamples([
          [dayStart(0, 13), 'gpt-5-codex', 100000, 200000, 40000], // 340k today
        ]),
      },
    ],
    quotas: () => [{
      id: 'claude-code', tool: 'Claude Code', label: 'Claude subscription', vendors: ['anthropic'],
      windows: [
        { window: '5h', label: null, left_pct: 8, resets_at: T0 + HOUR },
        { window: 'week', label: null, left_pct: 65, resets_at: T0 + 3 * DAY },
        { window: 'day', label: null, left_pct: null, resets_at: null },
      ],
    }],
  };

  const col = new Collector({ history: false, quota_warn_pct: 10 });
  col.providers = [mockProvider];

  const state = col.collect(T0);
  assert.strictEqual(state.quota_warn_pct, 10);
  assert.strictEqual(state.can_open, true);
  assert.strictEqual(state.quotas[0].windows[0].low, true, '8% < 10% should set low: true');
  assert.ok(!state.quotas[0].windows[1].low, '65% >= 10% should not set low');
  assert.ok(!state.quotas[0].windows[2].low, 'null left_pct should not set low');

  const hist = col.history(T0);
  assert.strictEqual(hist.days.length, 7);
  assert.strictEqual(hist.days[6], formatLocalDay(new Date(T0)));
  assert.strictEqual(hist.demo, undefined, 'demo flag only present in demo mode');

  // by_workspace sums match samples and are sorted descending
  assert.strictEqual(hist.by_workspace.length, 2);
  assert.strictEqual(hist.by_workspace[0].name, 'alpha');
  assert.strictEqual(hist.by_workspace[0].tokens[6], 1_400_000, 'alpha today = 340k + 1M + 60k');
  assert.strictEqual(hist.by_workspace[0].tokens[4], 110_000, 'alpha 2 days ago = 110k');
  assert.strictEqual(hist.by_workspace[0].total, 1_510_000);
  assert.strictEqual(hist.by_workspace[1].name, 'beta');
  assert.strictEqual(hist.by_workspace[1].total, 340_000);

  // by_vendor sums match
  const vAnthropic = hist.by_vendor.find((v) => v.vendor === 'anthropic');
  const vOpenai = hist.by_vendor.find((v) => v.vendor === 'openai');
  assert.strictEqual(vAnthropic.label, 'Claude');
  assert.strictEqual(vAnthropic.total, 1_510_000);
  assert.strictEqual(vOpenai.label, 'GPT');
  assert.strictEqual(vOpenai.total, 340_000);

  // top_agents only root sessions with child + grandchild rolled up
  assert.strictEqual(hist.top_agents.length, 2);
  assert.strictEqual(hist.top_agents[0].id, 'cc:root1');
  assert.strictEqual(hist.top_agents[0].total, 1_510_000);
  assert.strictEqual(hist.top_agents[0].tokens[6], 1_400_000);
  assert.strictEqual(hist.top_agents[1].id, 'cx:root2');

  // Quota history recorded from collect()
  assert.strictEqual(hist.quota.length, 2);
  assert.strictEqual(hist.quota[0].key, 'claude-code:5h');
  assert.deepStrictEqual(hist.quota[0].points, [[T0, 8]]);

  // Report default (today)
  const rep = col.report(null, T0);
  assert.strictEqual(rep.day, hist.days[6]);
  const { cost, unpriced, ...counts } = rep.totals;
  assert.deepStrictEqual(counts, { tokens: 1_740_000, agents: 2, workspaces: 2, failed: 1, done: 0, active: 1 });
  // opus 1.24 + sonnet 1.85 + haiku 0.0064 (alpha tree) + gpt-5-codex 0.55 (beta), all at API list prices
  assert.ok(Math.abs(cost - 3.6464) < 1e-9, 'report cost ' + cost);
  assert.strictEqual(unpriced, 0);
  const alpha = rep.workspaces.find((w) => w.name === 'alpha');
  assert.ok(Math.abs(alpha.agents[0].cost - 3.0964) < 1e-9);
  assert.ok(rep.markdown.includes('~$3.10'));
  assert.strictEqual(rep.workspaces[0].name, 'alpha');
  assert.strictEqual(rep.workspaces[0].agents[0].tokens, 1_400_000);
  assert.strictEqual(rep.workspaces[0].agents[0].children, 2);
  assert.strictEqual(rep.workspaces[1].name, 'beta');
  assert.strictEqual(rep.workspaces[1].agents[0].state, 'failed');
  assert.ok(rep.workspaces[1].agents[0].why.length > 0, 'failed agent should include why');

  // Markdown summary format
  assert.ok(rep.markdown.startsWith('# Agent Office daily summary, ' + rep.day));
  assert.ok(rep.markdown.includes('## alpha'));
  assert.ok(rep.markdown.includes('## beta'));
  assert.ok(rep.markdown.includes('1.4M tokens'));
  assert.ok(rep.markdown.includes('340k tokens'));

  // Out-of-range and malformed days return null
  assert.strictEqual(col.report('2026-06-03', T0), null, '8 days ago should be out of range');
  assert.strictEqual(col.report('2026-06-11', T0), null, 'tomorrow should be out of range');
  assert.strictEqual(col.report('bad-date', T0), null, 'malformed date should be rejected');
});

test('Demo mode has 7 non-empty history days, quota history without disk writes, and at least one low quota window', () => {
  const dir = mkTmp('ao-demo-nofile-');
  const file = path.join(dir, 'demo-history.json');
  try {
    const col = new Collector({ demo: true, origin: T0, history_file: file });
    const state = col.collect(T0);
    const lowWins = state.quotas.flatMap((q) => q.windows.filter((w) => w.low === true));
    assert.ok(lowWins.length >= 1, 'demo should have at least one low quota window');
    assert.ok(lowWins.every((w) => w.left_pct < state.quota_warn_pct));

    const hist = col.history(T0);
    assert.strictEqual(hist.demo, true);
    assert.strictEqual(hist.days.length, 7);
    assert.strictEqual(fs.existsSync(file), false, 'demo mode must never write quota history file');

    // Sum tokens per day across all workspaces: every single day must be non-empty
    const dayTotals = new Array(7).fill(0);
    for (const w of hist.by_workspace) {
      assert.strictEqual(w.tokens.length, 7);
      for (let i = 0; i < 7; i++) dayTotals[i] += w.tokens[i];
    }
    for (let i = 0; i < 7; i++) {
      assert.ok(dayTotals[i] > 0, `demo day ${hist.days[i]} (index ${i}) should have non-zero tokens`);
    }

    assert.ok(hist.top_agents.length > 0 && hist.top_agents.length <= 12);
    assert.ok(hist.quota.length >= 6, 'demo quota history should cover 5h and week for all 3 plans');
    for (const q of hist.quota) {
      assert.ok(q.points.length > 20, `expected rich history points for ${q.key}`);
    }

    // Daily report works for every day of the 7-day window
    for (const day of hist.days) {
      const rep = col.report(day, T0);
      assert.ok(rep, `expected report for ${day}`);
      assert.ok(rep.totals.agents > 0, `expected agents on ${day}`);
      assert.ok(rep.totals.tokens > 0, `expected tokens on ${day}`);
      assert.ok(rep.markdown.includes('# Agent Office daily summary, ' + day));
      for (const w of rep.workspaces) {
        assert.ok(rep.markdown.includes('## ' + w.name));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openPath spawns the right command and fallback per platform without invoking a shell', () => {
  const makeFakeSpawn = (failCmd) => {
    const calls = [];
    const fn = (cmd, args, opts) => {
      const child = new EventEmitter();
      child.unrefCalled = false;
      child.unref = () => { child.unrefCalled = true; };
      calls.push({ cmd, args, opts, child });
      if (failCmd && cmd === failCmd) {
        process.nextTick(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      }
      return child;
    };
    return { fn, calls };
  };

  // win32 folder
  const wFolder = makeFakeSpawn();
  openPath('C:\\work\\proj', 'folder', { platform: 'win32', spawn: wFolder.fn });
  assert.strictEqual(wFolder.calls.length, 1);
  assert.strictEqual(wFolder.calls[0].cmd, 'explorer.exe');
  assert.deepStrictEqual(wFolder.calls[0].args, ['C:\\work\\proj']);
  assert.deepStrictEqual(wFolder.calls[0].opts, SPAWN_OPTS);
  assert.strictEqual(wFolder.calls[0].child.unrefCalled, true);

  // win32 terminal with fallback when wt.exe errors
  const wTerm = makeFakeSpawn('wt.exe');
  openPath('C:\\work\\proj', 'terminal', { platform: 'win32', spawn: wTerm.fn });
  assert.strictEqual(wTerm.calls[0].cmd, 'wt.exe');
  assert.deepStrictEqual(wTerm.calls[0].args, ['-d', 'C:\\work\\proj']);

  // darwin folder and terminal
  const dFolder = makeFakeSpawn();
  openPath('/work/proj', 'folder', { platform: 'darwin', spawn: dFolder.fn });
  assert.strictEqual(dFolder.calls[0].cmd, 'open');
  assert.deepStrictEqual(dFolder.calls[0].args, ['/work/proj']);

  const dTerm = makeFakeSpawn();
  openPath('/work/proj', 'terminal', { platform: 'darwin', spawn: dTerm.fn });
  assert.strictEqual(dTerm.calls[0].cmd, 'open');
  assert.deepStrictEqual(dTerm.calls[0].args, ['-a', 'Terminal', '/work/proj']);

  // linux folder and terminal with fallback
  const lFolder = makeFakeSpawn();
  openPath('/work/proj', 'folder', { platform: 'linux', spawn: lFolder.fn });
  assert.strictEqual(lFolder.calls[0].cmd, 'xdg-open');
  assert.deepStrictEqual(lFolder.calls[0].args, ['/work/proj']);

  const lTerm = makeFakeSpawn('x-terminal-emulator');
  openPath('/work/proj', 'terminal', { platform: 'linux', spawn: lTerm.fn });
  assert.strictEqual(lTerm.calls[0].cmd, 'x-terminal-emulator');
  assert.deepStrictEqual(lTerm.calls[0].args, ['--working-directory=/work/proj']);

  return new Promise((resolve) => {
    setImmediate(() => {
      assert.strictEqual(wTerm.calls.length, 2, 'win32 terminal should fall back to cmd.exe');
      assert.strictEqual(wTerm.calls[1].cmd, 'cmd.exe');
      assert.deepStrictEqual(wTerm.calls[1].args, ['/K']);
      assert.strictEqual(wTerm.calls[1].opts.cwd, 'C:\\work\\proj', 'the folder goes in as cwd, never as a cmd argument');
      assert.strictEqual(lTerm.calls.length, 2, 'linux terminal should fall back to gnome-terminal');
      assert.strictEqual(lTerm.calls[1].cmd, 'gnome-terminal');
      assert.deepStrictEqual(lTerm.calls[1].args, ['--working-directory=/work/proj']);
      resolve();
    });
  });
});
