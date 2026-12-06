'use strict';
// Reader and rule tests on synthetic files. Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JsonlTail, vendorOf } = require('../src/util');
const { deriveState } = require('../src/state');
const { labelFor } = require('../src/collector');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ao-test-'));
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

test('JsonlTail reads appended lines once and keeps a half-written line', () => {
  const f = path.join(tmp(), 'a.jsonl');
  fs.writeFileSync(f, '{"n":1}\n{"n":2}\n{"n":');
  const t = new JsonlTail(f), got = [];
  t.update((l) => got.push(JSON.parse(l).n));
  assert.deepStrictEqual(got, [1, 2]);
  fs.appendFileSync(f, '3}\n{"n":4}\n');
  t.update((l) => got.push(JSON.parse(l).n));
  assert.deepStrictEqual(got, [1, 2, 3, 4]);
  assert.strictEqual(t.update(() => assert.fail('nothing new')), false);
});

test('JsonlTail handles lines that cross the 1 MB read chunk', () => {
  const f = path.join(tmp(), 'b.jsonl');
  const big = 'x'.repeat(1.5 * 1024 * 1024);
  fs.writeFileSync(f, JSON.stringify({ a: big }) + '\n' + JSON.stringify({ b: 1 }) + '\n');
  const lens = [];
  new JsonlTail(f).update((l) => lens.push(JSON.parse(l)));
  assert.strictEqual(lens.length, 2);
  assert.strictEqual(lens[0].a.length, big.length);
});

test('JsonlTail starts over when a file is rewritten', () => {
  const f = path.join(tmp(), 'c.jsonl');
  fs.writeFileSync(f, '{"n":1}\n{"n":2}\n');
  const t = new JsonlTail(f);
  t.update(() => {});
  fs.writeFileSync(f, '{"n":9}\n');
  const got = [];
  assert.strictEqual(t.update((l) => got.push(JSON.parse(l).n)), 'reset');
  assert.deepStrictEqual(got, [9]);
});

test('vendorOf maps model names to vendors', () => {
  assert.strictEqual(vendorOf('claude-opus-5-5'), 'anthropic');
  assert.strictEqual(vendorOf('gpt-5-codex'), 'openai');
  assert.strictEqual(vendorOf('o4-mini'), 'openai');
  assert.strictEqual(vendorOf('gemini-4-neon-high'), 'google');
  assert.strictEqual(vendorOf('something-new'), 'other');
});

test('state rules', () => {
  const now = Date.now();
  const st = (o) => { const s = { started: now - 3600e3, ...o }; deriveState(s, now); return s.state; };
  assert.strictEqual(st({ last: now - 10e3 }), 'working');
  assert.strictEqual(st({ last: now - 5 * 60e3, end: 'tool' }), 'working');
  assert.strictEqual(st({ last: now - 5 * 60e3, end: 'turn' }), 'idle');
  assert.strictEqual(st({ last: now - 60 * 60e3, end: 'turn' }), 'done');
  assert.strictEqual(st({ last: now - 20 * 60e3 }), 'stalled');
  assert.strictEqual(st({ last: now - 5 * 3600e3, interactive: true }), 'done');
  assert.strictEqual(st({ last: now - 2 * 3600e3 }), 'failed');
  assert.strictEqual(st({ last: now - 5 * 3600e3 }), 'done'); // old failures age out (AO_FAILED_TTL_MIN)
  assert.strictEqual(st({ last: now - 10e3, runner: 'done' }), 'done');
});

test('labels say what an agent works on', () => {
  assert.strictEqual(labelFor({ kind: 'session', task: 'Read C:\\My Projects\\agy-out\\characters-ual\\TASK.md and carry it through' }), 'characters-ual');
  assert.strictEqual(labelFor({ kind: 'session', task: 'Read C:\\work\\asset-library\\TASK-GALLERY.md and do it' }), 'asset-library gallery');
  assert.strictEqual(labelFor({ kind: 'subagent', name: 'gem-coder', task: 'x' }), 'gem-coder');
  assert.strictEqual(labelFor({ kind: 'session', task: 'Fix the login button on Safari' }), 'Fix the login button on Safari');
});

test('Claude Code reader: tokens once per message, state, subagents, limits', () => {
  const ClaudeCode = require('../src/providers/claude-code');
  const root = tmp(), proj = path.join(root, 'C--work-app');
  fs.mkdirSync(path.join(proj, 's1', 'subagents'), { recursive: true });
  const base = { cwd: '/work/app', gitBranch: 'main', entrypoint: 'cli', sessionId: 's1' };
  const lines = [
    { ...base, type: 'user', timestamp: iso(60e3), message: { role: 'user', content: 'Fix the flaky test' } },
    { ...base, type: 'assistant', timestamp: iso(50e3), message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Looking' }], usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 } } },
    { ...base, type: 'assistant', timestamp: iso(50e3), message: { id: 'm1', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 } } },
    { type: 'api-request', blob: 'x'.repeat(5000) },
  ];
  fs.writeFileSync(path.join(proj, 's1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(proj, 's1', 'subagents', 'agent-a1.jsonl'), JSON.stringify({ ...base, type: 'assistant', timestamp: iso(40e3), message: { id: 'm2', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1, output_tokens: 2 } } }) + '\n');
  fs.writeFileSync(path.join(proj, 's1', 'subagents', 'agent-a1.meta.json'), JSON.stringify({ agentType: 'explorer', description: 'Find the test' }));
  const cc = new ClaudeCode({ root });
  cc.configFile = path.join(root, 'none.json');
  const list = cc.scan(Date.now(), 864e5);
  const main = list.find((s) => s.id === 'cc:s1'), sub = list.find((s) => s.parent === 'cc:s1');
  assert.strictEqual(main.tokens.out, 5, 'usage counted once per message id');
  assert.strictEqual(main.end, 'tool');
  assert.strictEqual(main.branch, 'main');
  assert.strictEqual(main.task, 'Fix the flaky test');
  assert.match(main.last_action, /^Bash: npm test/);
  assert.strictEqual(sub.name, 'explorer');
  assert.strictEqual(sub.end, 'final');
});

test('Codex reader: tokens, model and exact limit windows', () => {
  const Codex = require('../src/providers/codex');
  const home = tmp(), d = new Date();
  const dir = path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const reset5h = Math.floor(Date.now() / 1000) + 3600, resetWeek = Math.floor(Date.now() / 1000) + 5 * 86400;
  const lines = [
    { timestamp: iso(30e3), type: 'session_meta', payload: { id: '11111111-2222-3333-4444-555555555555', cwd: '/work/api', git: { branch: 'dev' }, originator: 'codex_cli_rs' } },
    { timestamp: iso(29e3), type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: '/work/api' } },
    { timestamp: iso(28e3), type: 'event_msg', payload: { type: 'user_message', message: 'Add pagination' } },
    { timestamp: iso(20e3), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } },
      rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: reset5h }, secondary: { used_percent: 60, window_minutes: 10080, resets_at: resetWeek } } } },
  ];
  fs.writeFileSync(path.join(dir, 'rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const cx = new Codex({ home });
  const [s] = cx.scan(Date.now(), 864e5);
  assert.strictEqual(s.model, 'gpt-5-codex');
  assert.deepStrictEqual(s.tokens, { in: 200, cache: 800, out: 50 });
  assert.strictEqual(s.task, 'Add pagination');
  const [q] = cx.quotas(Date.now());
  const w5 = q.windows.find((w) => w.window === '5h'), ww = q.windows.find((w) => w.window === 'week');
  assert.strictEqual(w5.left_pct, 75); assert.strictEqual(w5.resets_at, reset5h * 1000);
  assert.strictEqual(ww.left_pct, 40); assert.strictEqual(ww.resets_at, resetWeek * 1000);
});

test('Gemini CLI reader', () => {
  const Gemini = require('../src/providers/gemini-cli');
  const root = tmp(), p = path.join(root, 'abc');
  fs.mkdirSync(path.join(p, 'chats'), { recursive: true });
  fs.writeFileSync(path.join(p, '.project_root'), '/work/site');
  fs.writeFileSync(path.join(p, 'chats', 'session-1.json'), JSON.stringify({
    sessionId: 'g1', startTime: iso(60e3), lastUpdated: iso(10e3),
    messages: [
      { type: 'user', timestamp: iso(60e3), content: 'Write the README' },
      { type: 'gemini', timestamp: iso(10e3), model: 'gemini-2.5-pro', content: 'Done', tokens: { input: 500, cached: 100, output: 40, thoughts: 10 } },
    ],
  }));
  const g = new Gemini({ root });
  const [s] = g.scan(Date.now(), 864e5);
  assert.strictEqual(s.cwd, '/work/site');
  assert.strictEqual(s.model, 'gemini-2.5-pro');
  assert.deepStrictEqual(s.tokens, { in: 400, cache: 100, out: 50 });
  assert.strictEqual(s.end, 'turn');
});
