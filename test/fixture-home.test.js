'use strict';
// Default log locations on every OS: builds a fake home folder with sample logs for each tool at the path the
// tool itself uses (~/.claude, ~/.codex, ~/.gemini/tmp, ~/.gemini/antigravity-cli/brain) and checks that the
// collector finds them without any config. CI runs this on Linux, macOS and Windows.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'AGY_BRAIN', 'AGY_OUT', 'AO_AGY_RUNS', 'AGY_NO_USAGE', 'AO_CLAUDE_QUOTA'];
const SRC = ['../src/collector', '../src/workspace', '../src/providers/antigravity', '../src/providers/antigravity-core',
  '../src/providers/claude-code', '../src/providers/codex', '../src/providers/gemini-cli'];
const clear = () => { for (const m of SRC) delete require.cache[require.resolve(m)]; };

function withHome(home, fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.HOME = home; process.env.USERPROFILE = home; process.env.AGY_NO_USAGE = '1';
    assert.strictEqual(os.homedir(), home);
    clear();
    return fn(require('../src/collector').Collector);
  } finally {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clear();
  }
}

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const pad = (n) => String(n).padStart(2, '0');

function buildHome(home) {
  const now = Date.now(), iso = (ago) => new Date(now - ago).toISOString();
  const work = (name) => { const d = path.join(home, 'work', name); fs.mkdirSync(d, { recursive: true }); return d; };

  // Claude Code: ~/.claude/projects/<encoded cwd>/<session>.jsonl
  const ccWork = work('api');
  const ccDir = path.join(home, '.claude', 'projects', ccWork.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(ccDir, { recursive: true });
  const base = { cwd: ccWork, gitBranch: 'main', entrypoint: 'cli', sessionId: 'cc-1' };
  fs.writeFileSync(path.join(ccDir, 'cc-1.jsonl'), jsonl([
    { ...base, type: 'user', timestamp: iso(5000), message: { role: 'user', content: 'Add rate limiting' } },
    { ...base, type: 'assistant', timestamp: iso(1000), message: { id: 'm1', model: 'claude-sonnet-4-5', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 30 } } },
  ]));

  // Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<uuid>.jsonl
  const cxWork = work('web'), d = new Date(now);
  const cxDir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  fs.mkdirSync(cxDir, { recursive: true });
  fs.writeFileSync(path.join(cxDir, 'rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl'), jsonl([
    { timestamp: iso(6000), type: 'session_meta', payload: { cwd: cxWork, originator: 'codex_cli_rs' } },
    { timestamp: iso(5500), type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: cxWork } },
    { timestamp: iso(5000), type: 'event_msg', payload: { type: 'user_message', message: 'Fix the login form' } },
    { timestamp: iso(2000), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 20 } } } },
  ]));

  // Gemini CLI: ~/.gemini/tmp/<hash>/chats/session-*.json, project folder in .project_root
  const gcWork = work('docs');
  const gcDir = path.join(home, '.gemini', 'tmp', 'abc123');
  fs.mkdirSync(path.join(gcDir, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(gcDir, '.project_root'), gcWork);
  fs.writeFileSync(path.join(gcDir, 'chats', 'session-1.json'), JSON.stringify({
    sessionId: 'gc-1', startTime: iso(8000), lastUpdated: iso(3000),
    messages: [
      { type: 'user', timestamp: iso(8000), content: 'Write the README' },
      { type: 'gemini', timestamp: iso(3000), model: 'gemini-2.5-pro', content: 'Done', tokens: { input: 50, cached: 0, output: 10, thoughts: 0 } },
    ],
  }));

  // Antigravity: the brain folder exists (its contents are covered by antigravity.test.js)
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
  return { ccWork, cxWork, gcWork };
}

test('finds every tool at its default log location on ' + process.platform, () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ao-home-')));
  try {
    const w = buildHome(home);
    withHome(home, (Collector) => {
      const state = new Collector({}).collect();
      const prov = Object.fromEntries(state.providers.map((p) => [p.id, p]));
      for (const id of ['claude-code', 'codex', 'gemini-cli']) {
        assert.strictEqual(prov[id].available, true, id + ' should be found under the home folder');
        assert.strictEqual(prov[id].sessions, 1, id + ' should have one session');
      }
      assert.ok(prov.antigravity, 'antigravity should be listed');

      const by = Object.fromEntries(state.sessions.map((s) => [s.provider, s]));
      assert.strictEqual(by['claude-code'].task, 'Add rate limiting');
      assert.strictEqual(by.codex.task, 'Fix the login form');
      assert.strictEqual(by['gemini-cli'].task, 'Write the README');
      assert.strictEqual(by.codex.cwd, w.cxWork);

      const names = state.workspaces.map((x) => x.name).sort();
      assert.deepStrictEqual(names, ['api', 'docs', 'web']);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
