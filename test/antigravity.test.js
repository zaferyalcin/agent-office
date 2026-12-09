'use strict';
// Antigravity and workspace lazy-env, runs config, and unavailable-trace tests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Antigravity = require('../src/providers/antigravity');
const core = require('../src/providers/antigravity-core');
const { Collector } = require('../src/collector');
const { guessDir } = require('../src/workspace');

function withEnv(overrides, fn) {
  const prev = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

test('Antigravity and antigravity-core read home and env vars lazily after require()', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-agy-lazy-'));
  try {
    const homeA = path.join(tmpRoot, 'home-a');
    const homeB = path.join(tmpRoot, 'home-b');
    const brainA = path.join(homeA, '.gemini', 'antigravity-cli', 'brain');
    const brainB = path.join(homeB, '.gemini', 'antigravity-cli', 'brain');
    const customBrain = path.join(tmpRoot, 'custom-brain');
    fs.mkdirSync(brainA, { recursive: true });
    fs.mkdirSync(brainB, { recursive: true });
    fs.mkdirSync(customBrain, { recursive: true });

    withEnv({
      HOME: homeA,
      USERPROFILE: homeA,
      AGY_BRAIN: undefined,
      AGY_OUT: undefined,
      AO_AGY_RUNS: undefined,
      AGY_NO_USAGE: undefined,
      AGY_USAGE_CMD: undefined,
    }, () => {
      const a1 = new Antigravity();
      assert.strictEqual(a1.col.cfg.brain, brainA);
      assert.strictEqual(a1.col.cfg.out, '');
      assert.strictEqual(a1.col.cfg.noUsage, false);
      assert.strictEqual(a1.col.cfg.usageCmd, 'agy usage');
      assert.strictEqual(core.CFG.brain, brainA);

      const c1 = new core.Collector();
      assert.strictEqual(c1.cfg.brain, brainA);
    });

    withEnv({
      HOME: homeB,
      USERPROFILE: homeB,
      AGY_BRAIN: undefined,
      AGY_OUT: '/env-out',
      AO_AGY_RUNS: undefined,
      AGY_NO_USAGE: '1',
      AGY_USAGE_CMD: 'custom-usage',
    }, () => {
      const a2 = new Antigravity();
      assert.strictEqual(a2.col.cfg.brain, brainB);
      assert.strictEqual(a2.col.cfg.out, '/env-out');
      assert.strictEqual(a2.col.cfg.noUsage, true);
      assert.strictEqual(a2.col.cfg.usageCmd, 'custom-usage');
      assert.strictEqual(core.CFG.brain, brainB);
      assert.strictEqual(core.CFG.noUsage, true);

      const c2 = new core.Collector();
      assert.strictEqual(c2.cfg.brain, brainB);
      assert.strictEqual(c2.cfg.out, '/env-out');
      assert.strictEqual(c2.cfg.noUsage, true);
      assert.strictEqual(c2.cfg.usageCmd, 'custom-usage');
    });

    withEnv({
      HOME: homeA,
      USERPROFILE: homeA,
      AGY_BRAIN: customBrain,
      AGY_NO_USAGE: undefined,
    }, () => {
      const a3 = new Antigravity();
      assert.strictEqual(a3.col.cfg.brain, customBrain);
      assert.strictEqual(a3.col.cfg.noUsage, false);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('workspace.guessDir evaluates internal home folders lazily', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-ws-lazy-'));
  try {
    const homeA = path.join(tmpRoot, 'home-a');
    const homeB = path.join(tmpRoot, 'home-b');
    const internalInB = path.join(homeB, '.claude', 'settings');
    const workDir = path.join(tmpRoot, 'my-project');
    fs.mkdirSync(internalInB, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    withEnv({ HOME: homeA, USERPROFILE: homeA }, () => {
      const guessed = guessDir([path.join(internalInB, 'a.json')]);
      assert.strictEqual(guessed.toLowerCase(), internalInB.toLowerCase());
    });

    withEnv({ HOME: homeB, USERPROFILE: homeB }, () => {
      assert.strictEqual(guessDir([path.join(internalInB, 'a.json')]), '');
      const guessed = guessDir([
        path.join(internalInB, 'a.json'),
        path.join(internalInB, 'b.json'),
        path.join(workDir, 'index.js'),
      ]);
      assert.strictEqual(guessed.toLowerCase(), workDir.toLowerCase());
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Antigravity treats explicit runs: "" as disabled and only falls back to env when undefined', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-agy-runs-'));
  try {
    const brainDir = path.join(tmpRoot, 'brain');
    const envRunsDir = path.join(tmpRoot, 'env-runs');
    const agyOutDir = path.join(tmpRoot, 'agy-out');
    const runFolder = path.join(envRunsDir, '20260101-120000-test-agent');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(runFolder, { recursive: true });
    fs.writeFileSync(path.join(runFolder, 'status.json'), JSON.stringify({ agent: 'test-agent', state: 'done', updated: new Date().toISOString() }));
    fs.writeFileSync(path.join(runFolder, 'task.md'), '# Task: Runner job from env\n');

    withEnv({
      AO_AGY_RUNS: envRunsDir,
      AGY_OUT: agyOutDir,
      AGY_NO_USAGE: '1',
    }, () => {
      const disabled = new Antigravity({ brain: brainDir, runs: '', quota: false });
      assert.strictEqual(disabled.col.cfg.out, '');
      assert.deepStrictEqual(disabled.scan(Date.now(), 864e5), []);

      const fromAoEnv = new Antigravity({ brain: brainDir, quota: false });
      assert.strictEqual(fromAoEnv.col.cfg.out, envRunsDir);
      const envSessions = fromAoEnv.scan(Date.now(), 864e5);
      assert.strictEqual(envSessions.length, 1);
      assert.strictEqual(envSessions[0].name, 'test-agent');
    });

    withEnv({
      AO_AGY_RUNS: undefined,
      AGY_OUT: agyOutDir,
      AGY_NO_USAGE: '1',
    }, () => {
      const fromAgyOut = new Antigravity({ brain: brainDir, quota: false });
      assert.strictEqual(fromAgyOut.col.cfg.out, agyOutDir);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('unavailable Antigravity never invokes usageCmd on trace(), expand() or collect()', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-agy-nou-'));
  try {
    const missingBrain = path.join(tmpRoot, 'no-such-brain');
    const marker = path.join(tmpRoot, 'usage-was-called');
    const cmd = `"${process.execPath}" -e "require('fs').writeFileSync(${JSON.stringify(marker)}, '1')"`;

    withEnv({
      AGY_BRAIN: missingBrain,
      AGY_NO_USAGE: undefined,
      AGY_USAGE_CMD: cmd,
      AO_AGY_RUNS: undefined,
      AGY_OUT: undefined,
    }, () => {
      const ag = new Antigravity();
      assert.strictEqual(ag.available(), false);
      assert.strictEqual(ag.trace('ag:unknown', 30), null);
      assert.strictEqual(ag.expand('ag:unknown', 0), null);
      assert.strictEqual(ag.col.quota.tried, 0);

      const coreCol = new core.Collector();
      const coreState = coreCol.collect(true);
      assert.strictEqual(coreState.sources.brain_ok, false);
      assert.strictEqual(coreCol.trace('unknown', 30), null);
      assert.strictEqual(coreCol.quota.tried, 0);

      const col = new Collector({
        providers: {
          'claude-code': { enabled: false },
          codex: { enabled: false },
          'gemini-cli': { enabled: false },
          antigravity: { brain: missingBrain, runs: '' },
        },
      });
      assert.strictEqual(col.trace('ag:unknown', 30), null);
      assert.strictEqual(col.expand('ag:unknown', 0), null);
      const agProv = col.find('ag:unknown');
      assert.strictEqual(agProv.col.quota.tried, 0);

      assert.strictEqual(fs.existsSync(marker), false, 'usageCmd must not be executed when Antigravity is unavailable');
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Antigravity takes each conversation's folder from agy's own conversation index", (t) => {
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch (e) { t.skip('node:sqlite is not available in this Node version'); return; }
  const fs = require('fs'), os = require('os'), path = require('path'), url = require('url');
  const Antigravity = require('../src/providers/antigravity');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-agyws-'));
  const brain = path.join(root, 'brain'); fs.mkdirSync(brain);
  const work = path.join(root, 'work', 'episode 1');
  const db = new sqlite.DatabaseSync(path.join(root, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('conv-1', JSON.stringify([url.pathToFileURL(work).href]));
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('conv-2', '[]');
  db.close();
  const a = new Antigravity({ brain, runs: '', quota: false });
  assert.strictEqual(a.dirFor('conv-1', null), work);
  assert.strictEqual(a.dirFor('conv-2', null), '');
  fs.rmSync(root, { recursive: true, force: true });
});
