'use strict';
// Per-account usage and the live re-checks (running process, folder still there). Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ClaudeCode = require('../src/providers/claude-code');
const { deriveState } = require('../src/state');
const { MIN } = require('../src/util');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ao-live-'));

test('desktop app usage gives one card per Claude account, named when the account is known', () => {
  const root = tmp(), data = path.join(root, 'app'), projects = path.join(root, '.claude', 'projects');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(projects, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(data, 'plan-usage-history.json'), JSON.stringify({ version: 2, samples: [
    { t: now - 20 * MIN, org: 'org-aaaa-1111', u: { fh: 10, sd: 2 } },
    { t: now - 5 * MIN, org: 'org-aaaa-1111', u: { fh: 35, sd: 5 } },
    { t: now - 3 * 60 * MIN, org: 'org-bbbb-2222', u: { fh: 80, sd: 60 } },
  ] }));
  const cc = new ClaudeCode({ root: projects, appData: data, credFile: path.join(root, 'none.json') });
  cc.configFile = path.join(root, 'claude.json');
  fs.writeFileSync(cc.configFile, JSON.stringify({ oauthAccount: { organizationUuid: 'org-aaaa-1111', emailAddress: 'a@example.com' } }));
  const q = cc.quotas(now);
  assert.strictEqual(q.length, 2);
  const a = q.find((x) => x.id === 'claude-code:org-aaaa-1111'), b = q.find((x) => x.id === 'claude-code:org-bbbb-2222');
  assert.strictEqual(a.account, 'a@example.com');
  assert.deepStrictEqual(a.windows.map((w) => [w.window, w.left_pct]), [['5h', 65], ['week', 95]]);
  assert.strictEqual(a.stale, false);
  assert.strictEqual(b.account, '');
  assert.strictEqual(b.account_id, 'org-bbbb');
  assert.strictEqual(b.stale, true); // last reading three hours old
  fs.rmSync(root, { recursive: true, force: true });
});

test('an old desktop reading drops rolled-over windows and shows why the usage check is not updating it', () => {
  const root = tmp(), data = path.join(root, 'app'), projects = path.join(root, '.claude', 'projects');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(projects, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(data, 'plan-usage-history.json'), JSON.stringify({ version: 2, samples: [
    { t: now - 3 * 24 * 60 * MIN, org: 'org-aaaa-1111', u: { fh: 12, sd: 56 } },
  ] }));
  const credFile = path.join(root, 'creds.json');
  fs.writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: now - 60 * MIN, organizationUuid: 'org-aaaa-1111' } }));
  const cc = new ClaudeCode({ root: projects, appData: data, credFile, quota: 'oauth', fetchUsage: () => assert.fail('no request with an expired token') });
  cc.configFile = path.join(root, 'claude.json');
  const q = cc.quotas(now);
  assert.strictEqual(q.length, 1);
  assert.strictEqual(q[0].source, 'desktop');
  assert.strictEqual(q[0].stale, true);
  assert.strictEqual(q[0].error_code, 'expired');
  assert.deepStrictEqual(q[0].windows.map((w) => [w.window, w.left_pct, w.note]), [['5h', null, 'reset'], ['week', 44, undefined]]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('running-process registry marks live and closed Claude Code sessions', () => {
  const root = tmp(), projects = path.join(root, '.claude', 'projects'), sessions = path.join(root, '.claude', 'sessions');
  const pdir = path.join(projects, 'C--work');
  fs.mkdirSync(pdir, { recursive: true }); fs.mkdirSync(sessions, { recursive: true });
  const ts = new Date(Date.now() - 30 * MIN).toISOString();
  const line = (sid) => JSON.stringify({ type: 'user', timestamp: ts, cwd: root, sessionId: sid, message: { role: 'user', content: 'hello' } }) + '\n';
  fs.writeFileSync(path.join(pdir, 'live-1.jsonl'), line('live-1'));
  fs.writeFileSync(path.join(pdir, 'dead-2.jsonl'), line('dead-2'));
  fs.writeFileSync(path.join(sessions, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: 'live-1', status: 'idle' }));
  fs.writeFileSync(path.join(sessions, '999999.json'), JSON.stringify({ pid: 999999, sessionId: 'dead-2', status: 'busy' }));
  const cc = new ClaudeCode({ root: projects, appData: '' });
  const list = cc.scan(Date.now(), 8 * 24 * 60 * MIN);
  const live = list.find((s) => s.id === 'cc:live-1'), dead = list.find((s) => s.id === 'cc:dead-2');
  assert.strictEqual(live.live, 'idle'); assert.strictEqual(live.gone, false);
  assert.strictEqual(dead.live, null); assert.strictEqual(dead.gone, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('live checks override what the log suggests', () => {
  const now = Date.now();
  const base = { last: now - 40 * MIN, started: now - 60 * MIN, end: '', interactive: true };
  const busy = { ...base, live: 'busy' }; deriveState(busy, now);
  assert.strictEqual(busy.state, 'working');
  const open = { ...base, end: 'turn', live: 'idle' }; deriveState(open, now);
  assert.strictEqual(open.state, 'idle');
  const closed = { ...base, last: now - 20 * 1000, gone: true }; deriveState(closed, now);
  assert.strictEqual(closed.state, 'done'); assert.strictEqual(closed.state_why, 'process closed');
  const moved = { ...base, last: now - 5 * MIN, folder_missing: true }; deriveState(moved, now);
  assert.strictEqual(moved.state, 'done'); assert.strictEqual(moved.state_why, 'folder no longer exists');
});
