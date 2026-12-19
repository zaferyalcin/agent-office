'use strict';
// Claude cloud sessions that work on this computer: Claude project threads, coordinators and Cowork tasks
// that run in the cloud but run their commands on this machine through the Claude desktop app.
// They write no transcript here, so the only local trace is the desktop app's logs:
//   main.log     "<local time> [info] [remote-bash] vmUser=rcw-<session id, lower case> mounts=<folder>:rw ..."
//   main.log     "<local time> [info] [remote-file] committed 2 files, ..." (file tools; the line names no session)
//   coworkd.log  "<UTC time> [process:...] spawn: name=rcw-<session id> ..." (copied out of the Cowork VM)
// and the folders each session was granted, in the app's claude_desktop_config.json
// (preferences.remoteSessionFolderGrants) and local-agent-mode-sessions/**/remote-session-spaces.json.
// Read only. Each log is read incrementally; only a timestamp per command or file transfer is kept.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MIN, short, statOrNull, listDir, readJSONFile, Samples, claudeAppDirs } = require('../util');

const FIRST_READ = 4 * 1024 * 1024;  // how much of an existing log is read the first time
const CHUNK = 1024 * 1024;
const GRANTS_TTL = 30 * 1000;
const QUIET_DONE = 10 * MIN;
const HOUR_MS = 60 * MIN;          // no command for this long: the session is treated as finished its turn

const MAIN_RE = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.\d+)? \[[a-z]+\] \[remote-bash\] vmUser=rcw-([a-z0-9]+)(?: mounts=(\S*))?/;
const FILE_RE = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.\d+)? \[[a-z]+\] \[remote-file\] (?:staged|committed) /;
const VM_RE = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) \[process:[^\]]*\] spawn: name=rcw-([a-z0-9]+)/;

// Reads lines appended to a text log since the last call. Starts over when the file shrinks (rotation).
class LogTail {
  constructor(file) { this.file = file; this.pos = -1; this.size = 0; this.rest = ''; this.skip = false; }
  update(onLine) {
    const st = statOrNull(this.file);
    if (!st) { this.pos = -1; return; }
    if (this.pos < 0 || st.size < this.size) { this.pos = Math.max(0, st.size - FIRST_READ); this.rest = ''; this.skip = this.pos > 0; }
    this.size = st.size;
    if (st.size <= this.pos) return;
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      while (this.pos < st.size) {
        const n = Math.min(CHUNK, st.size - this.pos), b = Buffer.alloc(n);
        const got = fs.readSync(fd, b, 0, n, this.pos);
        if (got <= 0) break;
        this.pos += got;
        const lines = (this.rest + b.toString('utf8', 0, got)).split('\n');
        this.rest = lines.pop();
        for (const l of lines) { if (this.skip) { this.skip = false; continue; } onLine(l.replace(/\r$/, '')); }
      }
    } catch (e) { /* unreadable right now: try again next scan */ }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
  }
}

class ClaudeRemote {
  constructor(cfg) {
    cfg = cfg || {};
    this.id = 'claude-remote'; this.label = 'Claude (cloud)';
    const home = os.homedir();
    const def = claudeAppDirs(home);
    const asList = (v) => (Array.isArray(v) ? v : v ? [v] : null);
    this.logDirs = asList(cfg.logs) || asList(process.env.AO_CLAUDE_APP_LOGS) || def.logs;
    this.dataDirs = asList(cfg.data) || def.data;
    this.configFile = process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
    this.tails = new Map();   // file -> LogTail
    this.events = new Map();  // lower-case id -> { ms: Set<number>, mounts: Set<string> }
    this.grants = new Map(); this.grantsAt = 0;
    this.grantSeen = new Map(); // session (lower case) -> when its folder grant first appeared (0: before we started)
    this.grantsLoaded = false;
    this.newest = null;         // the session granted a folder last
    this.startNewest = null;    // the same at start-up, when its grant time is only a guess
    this.files = [];            // file transfers read from the log, not yet given to a session
    this.acct = null; this.acctAt = 0;
  }
  logFiles() {
    const out = [];
    for (const d of this.logDirs) {
      // oldest first, so a rotated file is read before the current one
      for (const n of ['main4.log', 'main3.log', 'main2.log', 'main1.log', 'main.log', 'coworkd.log']) {
        const f = path.join(d, n);
        if (statOrNull(f)) out.push(f);
      }
    }
    return out;
  }
  available() { return this.logFiles().length > 0; }
  account() {
    if (Date.now() - this.acctAt < 5 * MIN) return this.acct;
    this.acctAt = Date.now();
    const j = readJSONFile(this.configFile);
    const a = j && j.oauthAccount;
    this.acct = a ? { name: a.displayName || a.fullName || '', email: a.emailAddress || '' } : null;
    return this.acct;
  }
  // session id (lower case) -> { id, folders }
  loadGrants(now) {
    if (now - this.grantsAt < GRANTS_TTL) return this.grants;
    this.grantsAt = now;
    const g = new Map();
    const add = (id, folders) => {
      if (typeof id !== 'string' || !Array.isArray(folders)) return;
      const k = id.replace(/^session_/, '').toLowerCase();
      const cur = g.get(k) || { id, folders: [] };
      for (const f of folders) if (typeof f === 'string' && !cur.folders.includes(f)) cur.folders.push(f);
      g.set(k, cur);
    };
    let newest = null, cfgMtime = 0;
    for (const d of this.dataDirs) {
      const cfgFile = path.join(d, 'claude_desktop_config.json'), st = statOrNull(cfgFile);
      const cfg = readJSONFile(cfgFile);
      const grants = cfg && cfg.preferences && cfg.preferences.remoteSessionFolderGrants;
      if (grants && typeof grants === 'object') {
        for (const id of Object.keys(grants)) { add(id, grants[id]); newest = id.replace(/^session_/, '').toLowerCase(); }
        if (st && st.mtimeMs > cfgMtime) cfgMtime = st.mtimeMs;
      }
      const lam = path.join(d, 'local-agent-mode-sessions');
      for (const a of listDir(lam) || []) {
        if (!a.isDirectory()) continue;
        for (const b of listDir(path.join(lam, a.name)) || []) {
          if (!b.isDirectory()) continue;
          const j = readJSONFile(path.join(lam, a.name, b.name, 'remote-session-spaces.json'));
          if (j && Array.isArray(j.entries)) for (const e of j.entries) if (e) add(e.sessionId, e.folders);
        }
      }
    }
    this.newest = newest;
    if (!this.grantsLoaded) this.startNewest = newest;
    // A session gets its folder grant when it starts, often before it runs any command. Grants carry no
    // time, so a grant that appears while Agent Office runs is stamped with the time it was first seen; at
    // start-up only the newest grant is taken as recent, stamped with the config file's time.
    for (const k of g.keys()) {
      if (this.grantSeen.has(k)) continue;
      let t = 0;
      if (this.grantsLoaded) t = now;
      else if (k === newest && cfgMtime && now - cfgMtime < HOUR_MS) t = Math.min(now, cfgMtime);
      this.grantSeen.set(k, t);
    }
    this.grantsLoaded = true;
    this.grants = g;
    return g;
  }
  // The folder a session works in: the one it last ran a command in, else any granted folder still on disk.
  folderFor(g, e) {
    const folders = g ? g.folders : [];
    const exists = (f) => { const st = statOrNull(f); return !!(st && st.isDirectory()); };
    if (e && e.lastMount) { const f = folders.find((x) => path.basename(x) === e.lastMount && exists(x)); if (f) return f; }
    for (let i = folders.length - 1; i >= 0; i--) if (exists(folders[i])) return folders[i];
    return folders[folders.length - 1] || '';
  }
  note(id, ms, mount, isFile) {
    let e = this.events.get(id);
    if (!e) { e = { ms: new Set(), files: new Set(), mounts: new Set() }; this.events.set(id, e); }
    (isFile ? e.files : e.ms).add(ms);
    if (mount) for (const m of mount.split(',')) {
      const name = m.split(':')[0];
      if (name) { e.mounts.add(name); if (!e.lastAt || ms >= e.lastAt) { e.lastAt = ms; e.lastMount = name; } }
    }
  }
  // File transfers name no session, so this is a best guess: the session that ran a command closest to
  // it (within 10 minutes), else the one granted a folder last, else the last one that ran a command.
  fileOwner(ms) {
    let near = null, gap = Infinity, prev = null, prevAt = 0;
    for (const [k, e] of this.events) for (const c of e.ms) {
      const d = Math.abs(ms - c);
      if (d < gap) { gap = d; near = k; }
      if (c <= ms && c > prevAt) { prevAt = c; prev = k; }
    }
    if (near && gap <= QUIET_DONE) return near;
    const n = this.newest;
    if (n && (n === this.startNewest || ms >= (this.grantSeen.get(n) || 0) - MIN)) return n;
    return prev;
  }
  line(l) {
    let m = l.includes('[remote-file]') && FILE_RE.exec(l);
    if (m) { this.files.push(new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()); return; } // local time
    if (!l.includes('rcw-')) return;
    m = MAIN_RE.exec(l);
    if (m) {
      const ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(); // local time
      return this.note(m[7], ms, m[8] || '');
    }
    m = VM_RE.exec(l);
    if (m) return this.note(m[7], Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), '');
  }
  scan(now, windowMs) {
    const files = this.logFiles();
    for (const f of files) {
      let t = this.tails.get(f);
      if (!t) { t = new LogTail(f); this.tails.set(f, t); }
      t.update((l) => this.line(l));
    }
    for (const f of [...this.tails.keys()]) if (!files.includes(f)) this.tails.delete(f);
    // only recent transfers are used: who made an older one is too uncertain
    const moved = this.files.filter((ms) => now - ms < HOUR_MS);
    this.files = [];
    if (moved.length) this.grantsAt = 0; // a session granted a moment ago must be known first
    const from = now - windowMs, grants = this.loadGrants(now), acct = this.account(), out = [];
    for (const ms of moved) { const k = this.fileOwner(ms); if (k) this.note(k, ms, '', true); }
    for (const [k, e] of [...this.events]) {
      for (const ms of e.ms) if (ms < from) e.ms.delete(ms);
      for (const ms of e.files) if (ms < from) e.files.delete(ms);
      if (!e.ms.size && !e.files.size) { this.events.delete(k); continue; }
      let first = Infinity, last = 0, lastCmd = 0;
      for (const ms of e.ms) if (ms > lastCmd) lastCmd = ms;
      for (const ms of [...e.ms, ...e.files]) { if (ms < first) first = ms; if (ms > last) last = ms; }
      const g = grants.get(k);
      const cwd = this.folderFor(g, e);
      const where = cwd ? path.basename(cwd) : e.lastMount || [...e.mounts][0] || '';
      out.push({
        id: 'cr:' + k, provider: this.id, tool: this.label, kind: 'session', parent: null,
        name: 'Claude', role: '',
        task: short(where ? 'Cloud session working in ' + where : 'Cloud session ' + (g ? g.id : k), 160),
        cwd, branch: '', client: 'cloud',
        user: acct ? acct.name : '', account: acct ? acct.email : '',
        started: first, last, steps: e.ms.size + e.files.size,
        model: null, models: {}, tokens: { in: 0, cache: 0, out: 0 },
        // the log only shows commands and file transfers, not turns: a quiet session is taken to have finished its turn
        end: now - last > QUIET_DONE ? 'turn' : '',
        interactive: true, last_action: last > lastCmd ? 'Files read or written (on this computer)' : 'Bash (on this computer)', partial: false,
        n_files: 0, samples: new Samples(),
      });
    }
    // sessions that were just granted a folder but have not run a command yet
    for (const [k, g] of grants) {
      const t = this.grantSeen.get(k) || 0;
      if (!t || t < from || this.events.has(k)) continue;
      const cwd = this.folderFor(g, null);
      out.push({
        id: 'cr:' + k, provider: this.id, tool: this.label, kind: 'session', parent: null,
        name: 'Claude', role: '',
        task: short('Cloud session started' + (cwd ? ' in ' + path.basename(cwd) : ''), 160),
        cwd, branch: '', client: 'cloud',
        user: acct ? acct.name : '', account: acct ? acct.email : '',
        started: t, last: t, steps: 0,
        model: null, models: {}, tokens: { in: 0, cache: 0, out: 0 },
        end: now - t > QUIET_DONE ? 'turn' : '',
        interactive: true, last_action: 'Started, no command run on this computer yet', partial: false,
        n_files: 0, samples: new Samples(),
      });
    }
    return out;
  }
  quotas() { return []; }
  trace(id) {
    if (!id.startsWith('cr:')) return null;
    const e = this.events.get(id.slice(3));
    if (!e) return null;
    const rows = [
      ...[...e.ms].map((ts) => ({ ts, kind: 'tool', tool: 'Bash', arg: 'command run on this computer' })),
      ...[...e.files].map((ts) => ({ ts, kind: 'tool', tool: 'Files', arg: 'files read or written on this computer' })),
    ].sort((a, b) => a.ts - b.ts).slice(-30);
    return { rows, total: e.ms.size + e.files.size, task_full: '', result: null, files: [], commands: [], messages: [] };
  }
}

ClaudeRemote.LogTail = LogTail;
module.exports = ClaudeRemote;
