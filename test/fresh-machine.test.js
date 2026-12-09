'use strict';
// Fresh-machine tests: empty HOME/USERPROFILE (no tools installed) and single-tool setup.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENV_KEYS = [
  'HOME', 'USERPROFILE',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'AGY_BRAIN', 'AGY_OUT', 'AO_AGY_RUNS', 'AGY_NO_USAGE',
  'AO_CLAUDE_QUOTA', 'AO_CLAUDE_APP_LOGS', 'AO_CLAUDE_APP_DATA',
];

const SRC_MODULES = [
  '../src/collector',
  '../src/workspace',
  '../src/providers/antigravity',
  '../src/providers/antigravity-core',
  '../src/providers/claude-code',
  '../src/providers/codex',
  '../src/providers/gemini-cli',
  '../src/providers/claude-remote',
];

function clearSrcCache() {
  for (const mod of SRC_MODULES) {
    delete require.cache[require.resolve(mod)];
  }
}

function withFreshHome(homeDir, fn) {
  const saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
  }
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.AGY_NO_USAGE = '1';
    assert.strictEqual(os.homedir(), homeDir, 'os.homedir() should resolve to the temp home');
    clearSrcCache();
    const { Collector } = require('../src/collector');
    return fn(Collector);
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    clearSrcCache();
  }
}

test('fresh machine with no tools installed returns zero sessions without throwing', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-fresh-empty-'));
  try {
    withFreshHome(homeDir, (Collector) => {
      const col = new Collector({});
      const state = col.collect();

      assert.deepStrictEqual(state.sessions, []);
      assert.deepStrictEqual(state.workspaces, []);
      assert.deepStrictEqual(state.quotas, []);
      assert.strictEqual(state.usage.today, 0);
      assert.deepStrictEqual(state.usage.vendors, []);
      assert.strictEqual(state.totals.sessions, 0);
      assert.strictEqual(state.totals.working, 0);

      assert.ok(Array.isArray(state.providers) && state.providers.length === 5);
      for (const p of state.providers) {
        assert.ok(
          p.available === false || (typeof p.error === 'string' && p.error.length > 0),
          `${p.id} should report available: false or a readable error`
        );
        assert.strictEqual(p.sessions, 0, `${p.id} should have 0 sessions`);
      }
    });
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('machine with only Claude Code logs shows data only from Claude Code', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-fresh-claude-'));
  try {
    const workDir = path.join(homeDir, 'sample-project');
    const projDir = path.join(homeDir, '.claude', 'projects', 'sample-project');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const now = Date.now();
    const base = { cwd: workDir, gitBranch: 'main', entrypoint: 'cli', sessionId: 's-only' };
    const lines = [
      {
        ...base,
        type: 'user',
        timestamp: new Date(now - 2000).toISOString(),
        message: { role: 'user', content: 'Add health check endpoint' },
      },
      {
        ...base,
        type: 'assistant',
        timestamp: new Date(now).toISOString(),
        message: {
          id: 'm-only',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 120, cache_read_input_tokens: 300, output_tokens: 45 },
        },
      },
    ];
    fs.writeFileSync(path.join(projDir, 's-only.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    withFreshHome(homeDir, (Collector) => {
      const state = new Collector({}).collect();

      const cc = state.providers.find((p) => p.id === 'claude-code');
      assert.ok(cc, 'claude-code provider should be listed');
      assert.strictEqual(cc.available, true);
      assert.strictEqual(cc.sessions, 1);
      assert.strictEqual(cc.error, null);

      for (const p of state.providers) {
        if (p.id === 'claude-code') continue;
        assert.strictEqual(p.available, false, `${p.id} should be unavailable`);
        assert.strictEqual(p.sessions, 0, `${p.id} should have 0 sessions`);
      }

      assert.strictEqual(state.sessions.length, 1);
      const s = state.sessions[0];
      assert.strictEqual(s.provider, 'claude-code');
      assert.strictEqual(s.id, 'cc:s-only');
      assert.strictEqual(s.model, 'claude-sonnet-4-5');
      assert.strictEqual(s.task, 'Add health check endpoint');
      assert.deepStrictEqual(s.tokens, { in: 120, cache: 300, out: 45 });

      assert.strictEqual(state.workspaces.length, 1);
      assert.strictEqual(state.workspaces[0].name, 'sample-project');
      assert.strictEqual(state.usage.vendors.length, 1);
      assert.strictEqual(state.usage.vendors[0].vendor, 'anthropic');
      assert.strictEqual(state.usage.vendors[0].week, 465);
    });
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
