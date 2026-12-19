'use strict';
// Claude cloud sessions seen through the desktop app's logs. Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ClaudeRemote = require('../src/providers/claude-remote');

const pad = (n) => String(n).padStart(2, '0');
const localStamp = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
const utcStamp = (d) => d.getUTCFullYear() + '/' + pad(d.getUTCMonth() + 1) + '/' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());

test('cloud sessions are read from the desktop app logs and get their granted folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-remote-'));
  const logs = path.join(root, 'logs'), data = path.join(root, 'data');
  fs.mkdirSync(logs); fs.mkdirSync(path.join(data, 'local-agent-mode-sessions', 'a', 'b'), { recursive: true });
  const now = Date.now();
  const t1 = new Date(now - 30 * 1000), t2 = new Date(now - 20 * 1000), old = new Date(now - 40 * 60 * 1000);
  fs.writeFileSync(path.join(logs, 'main.log'),
    localStamp(t1) + ' [info] [remote-bash] vmUser=rcw-016abcdefg mounts=videos:rw+hide cmdLen=10\n' +
    localStamp(t1) + ' [info] something else\n' +
    localStamp(old) + ' [info] [remote-bash] vmUser=rcw-016oldsession mounts=docs:rw cmdLen=5\n');
  // the same command again in the VM log (UTC) is not counted twice; a later one is
  fs.writeFileSync(path.join(logs, 'coworkd.log'),
    utcStamp(t1) + ' [process:oneshot-1] spawn: name=rcw-016abcdefg cmd=bash argc=2\n' +
    utcStamp(t2) + ' [process:oneshot-2] spawn: name=rcw-016abcdefg cmd=bash argc=2\n');
  fs.writeFileSync(path.join(data, 'claude_desktop_config.json'),
    JSON.stringify({ preferences: { remoteSessionFolderGrants: { session_016AbcDefG: ['/work/videos'] } } }));
  fs.writeFileSync(path.join(data, 'local-agent-mode-sessions', 'a', 'b', 'remote-session-spaces.json'),
    JSON.stringify({ entries: [{ sessionId: 'session_016OldSession', folders: ['/work/docs'] }] }));

  const p = new ClaudeRemote({ logs: [logs], data: [data] });
  assert.ok(p.available());
  const list = p.scan(now, 8 * 24 * 3600 * 1000);
  const live = list.find((s) => s.id === 'cr:016abcdefg');
  const done = list.find((s) => s.id === 'cr:016oldsession');
  assert.ok(live && done);
  assert.strictEqual(live.cwd, '/work/videos');
  assert.strictEqual(live.steps, 2);
  assert.strictEqual(live.end, '');
  assert.strictEqual(done.cwd, '/work/docs');
  assert.strictEqual(done.end, 'turn');

  // appended lines are picked up on the next scan
  fs.appendFileSync(path.join(logs, 'main.log'), localStamp(new Date(now - 5000)) + ' [info] [remote-bash] vmUser=rcw-016abcdefg mounts=videos:rw cmdLen=7\n');
  const again = p.scan(now, 8 * 24 * 3600 * 1000).find((s) => s.id === 'cr:016abcdefg');
  assert.strictEqual(again.steps, 3);
  fs.rmSync(root, { recursive: true, force: true });
});

test('no desktop app logs means the provider is not available', () => {
  const p = new ClaudeRemote({ logs: [path.join(os.tmpdir(), 'ao-none-' + Date.now())], data: [] });
  assert.strictEqual(p.available(), false);
});

test('a newly granted cloud session shows up before it runs a command, in a folder that still exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-remote-'));
  const logs = path.join(root, 'logs'), data = path.join(root, 'data');
  const oldDir = path.join(root, 'old-name'), newDir = path.join(root, 'new-name');
  fs.mkdirSync(logs); fs.mkdirSync(data); fs.mkdirSync(newDir);
  const now = Date.now();
  fs.writeFileSync(path.join(logs, 'main.log'), localStamp(new Date(now - 60 * 1000)) + ' [info] [remote-bash] vmUser=rcw-016moved mounts=new-name:rw cmdLen=4\n');
  const cfgFile = path.join(data, 'claude_desktop_config.json');
  const write = (grants) => fs.writeFileSync(cfgFile, JSON.stringify({ preferences: { remoteSessionFolderGrants: grants } }));
  write({ session_016Moved: [oldDir, newDir] });
  const p = new ClaudeRemote({ logs: [logs], data: [data] });
  let list = p.scan(now, 8 * 24 * 3600 * 1000);
  assert.strictEqual(list.find((s) => s.id === 'cr:016moved').cwd, newDir); // the renamed folder, not the old one
  // a session granted while Agent Office runs appears at once
  write({ session_016Moved: [oldDir, newDir], session_016Fresh: [newDir] });
  p.grantsAt = 0;
  list = p.scan(now + 1000, 8 * 24 * 3600 * 1000);
  const fresh = list.find((s) => s.id === 'cr:016fresh');
  assert.ok(fresh, 'new session should be listed');
  assert.strictEqual(fresh.steps, 0);
  assert.strictEqual(fresh.end, '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('file transfers keep a cloud session active even when it runs no command', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-remote-'));
  const logs = path.join(root, 'logs'), data = path.join(root, 'data'), dir = path.join(root, 'videos');
  fs.mkdirSync(logs); fs.mkdirSync(data); fs.mkdirSync(dir);
  const now = Date.now(), M = 60 * 1000, log = path.join(logs, 'main.log');
  const file = (ms) => localStamp(new Date(ms)) + ' [info] [remote-file] committed 2 files, 0 rejected\n';
  fs.writeFileSync(log,
    file(now - 5 * 60 * M) + // too old to guess whose it was
    localStamp(new Date(now - 50 * M)) + ' [info] [remote-bash] vmUser=rcw-016older mounts=videos:rw cmdLen=4\n' +
    file(now - 49 * M) + // next to a command: the same session
    file(now - 20 * 1000));
  const cfgFile = path.join(data, 'claude_desktop_config.json');
  const write = (grants) => fs.writeFileSync(cfgFile, JSON.stringify({ preferences: { remoteSessionFolderGrants: grants } }));
  write({ session_016Older: [dir], session_016Newer: [dir] });
  // the grant is older than the last hour, so it carries no usable time
  fs.utimesSync(cfgFile, new Date(now - 180 * M), new Date(now - 180 * M));
  const p = new ClaudeRemote({ logs: [logs], data: [data] });
  let list = p.scan(now, 8 * 24 * 60 * M);
  const get = (id) => list.find((s) => s.id === 'cr:' + id);
  assert.strictEqual(get('016older').steps, 2);
  assert.strictEqual(get('016older').end, 'turn');
  assert.strictEqual(get('016newer').steps, 1);
  assert.strictEqual(get('016newer').end, '');
  assert.strictEqual(get('016newer').cwd, dir);
  assert.match(get('016newer').last_action, /^Files/);
  assert.strictEqual(p.trace('cr:016newer').rows[0].tool, 'Files');

  // a session granted just now gets the transfer logged right after, without waiting for the grant cache
  write({ session_016Older: [dir], session_016Newer: [dir], session_016Third: [dir] });
  fs.appendFileSync(log, file(now + 1000));
  list = p.scan(now + 2000, 8 * 24 * 60 * M);
  assert.strictEqual(get('016third').steps, 1);
  assert.strictEqual(get('016newer').steps, 1);
  fs.rmSync(root, { recursive: true, force: true });
});
