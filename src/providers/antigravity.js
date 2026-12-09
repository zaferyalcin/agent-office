'use strict';
// Antigravity CLI (agy): wraps antigravity-core.js and maps its conversation tree onto the shared session shape.
const fs = require('fs');
const os = require('os');
const path = require('path');
const url = require('url');
const core = require('./antigravity-core');
const { MIN, DAY, Samples, readJSONFile, statOrNull, tailText } = require('../util');
const { guessDir } = require('../workspace');

// absolute paths inside free text; Windows paths may contain spaces ("C:\My Projects\...")
const PATH_RE = /(?:[a-zA-Z]:\\(?:[^\\"'<>|*?\r\n:]+\\?)+|\/(?:home|Users|mnt|srv|opt|var|tmp)\/[^\s"'<>|*?\r\n]+)/g;

class Antigravity {
  constructor(cfg) {
    cfg = cfg || {};
    this.id = 'antigravity'; this.label = 'Antigravity';
    const base = core.defaultConfig();
    const out = cfg.runs !== undefined ? (cfg.runs || '')
      : process.env.AO_AGY_RUNS !== undefined ? process.env.AO_AGY_RUNS
      : base.out;
    this.col = new core.Collector({
      ...base,
      brain: cfg.brain || base.brain,
      out,
      noUsage: cfg.quota === false || base.noUsage,
    });
    this.samples = new Map(); // conversation id -> { version, samples }
    this.dirs = new Map();    // conversation id -> { version, dir }
    this.acct = null; this.acctAt = 0;
    this.agyAcct = { mtime: -1, email: '' };
    this.byAccount = new Map(); // account e-mail ('' when unknown) -> last usage reading { groups, checked }
  }
  // The Google account agy is signed in to, from its newest log (written by every agy run, `agy usage` included).
  agyAccount() {
    const f = path.join(path.dirname(this.col.cfg.brain), 'cli.log'), st = statOrNull(f);
    if (!st) return this.agyAcct.email;
    if (st.mtimeMs === this.agyAcct.mtime) return this.agyAcct.email;
    const txt = tailText(f, 512 * 1024) || '';
    const re = /(?:authenticated successfully as|applyAuthResult: email=)\s*([^\s,]+@[^\s,]+)/g;
    let m, email = '';
    while ((m = re.exec(txt))) email = m[1];
    this.agyAcct = { mtime: st.mtimeMs, email: email || this.agyAcct.email };
    return this.agyAcct.email;
  }
  available() { return !!statOrNull(this.col.cfg.brain); }
  account() {
    if (Date.now() - this.acctAt < 5 * MIN) return this.acct;
    this.acctAt = Date.now();
    const j = readJSONFile(path.join(os.homedir(), '.gemini', 'google_accounts.json'));
    const email = (j && typeof j.active === 'string' && j.active) || this.agyAccount();
    this.acct = email ? { name: email.split('@')[0], email } : null;
    return this.acct;
  }
  scan(now, windowMs) {
    this.col.cfg.windowMs = Math.max(windowMs, 8 * DAY);
    const state = this.col.collect(true);
    this.lastState = state;
    const acct = this.account();
    const out = [];
    for (const n of state.agents) {
      const tr = this.col.transcripts.get(n.id);
      out.push({
        id: 'ag:' + n.id, provider: this.id, tool: this.label,
        kind: n.kind === 'inline' ? 'subagent' : (n.kind || 'session'),
        parent: n.parent ? 'ag:' + n.parent : null,
        name: n.kind === 'session' ? 'Antigravity' : n.name, role: n.role || '', task: n.task || '',
        cwd: this.dirFor(n.id, tr), branch: '', client: n.kind === 'runner' ? 'runner' : 'cli',
        user: acct ? acct.name : '', account: acct ? acct.email : '',
        started: n.started, last: n.last, steps: n.steps, model: n.model, models: n.models || {}, tokens: n.tokens,
        state: n.state, state_why: n.state_why, note: n.note || '', result_short: n.result_short || '',
        last_action: lastAction(tr), partial: !!n.partial, n_files: n.n_files || 0,
        samples: this.samplesFor(n.id, tr, now),
      });
    }
    return out;
  }
  samplesFor(id, tr, now) {
    if (!tr) return null;
    const c = this.samples.get(id);
    if (c && c.version === tr.version) return c.samples;
    const s = new Samples(), from = now - 8 * DAY;
    for (const st of tr.steps) if (st.tin != null && st.ts >= from) s.add(st.ts, st.model, st.tin, st.tc, st.tout);
    this.samples.set(id, { version: tr.version, samples: s });
    return s;
  }
  // agy's own conversation index (conversation_summaries.db) records each conversation's workspace,
  // subagents included. Read with Node's built-in SQLite when this Node has it; re-read when it changes.
  workspaces(now) {
    const w = this.ws || (this.ws = { at: 0, sig: '', byId: new Map(), off: false });
    if (w.off || now - w.at < 5000) return w.byId;
    w.at = now;
    const file = path.join(path.dirname(this.col.cfg.brain), 'conversation_summaries.db');
    const st = statOrNull(file), wal = statOrNull(file + '-wal');
    if (!st) return w.byId;
    const sig = st.mtimeMs + ':' + st.size + ':' + (wal ? wal.mtimeMs + ':' + wal.size : '');
    if (sig === w.sig) return w.byId;
    let sqlite;
    try { sqlite = require('node:sqlite'); } catch (e) { w.off = true; return w.byId; }
    let db;
    try {
      db = new sqlite.DatabaseSync(file, { readOnly: true });
      const byId = new Map();
      for (const r of db.prepare('SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries').all()) {
        let list; try { list = JSON.parse(r.uris); } catch (e) { list = null; }
        const uri = Array.isArray(list) ? list.find((u) => typeof u === 'string' && u.startsWith('file:')) : null;
        if (!uri) continue;
        try { byId.set(r.id, url.fileURLToPath(uri)); } catch (e) { /* not a local path */ }
      }
      w.byId = byId; w.sig = sig;
    } catch (e) { /* locked or unreadable right now: keep the last index, try again later */ }
    finally { try { db && db.close(); } catch (e) { /* ignore */ } }
    return w.byId;
  }
  dirFor(id, tr) {
    const known = this.workspaces(Date.now()).get(id);
    if (known) return known;
    if (!tr) return '';
    const c = this.dirs.get(id);
    if (c && c.version === tr.version && c.dir) return c.dir;
    const sum = this.col.summary(id);
    const paths = [...(sum ? sum.files.keys() : [])];
    for (const s of tr.steps) {
      if (s.calls) for (const k of s.calls) { const m = String(k.a || '').match(PATH_RE); if (m) paths.push(...m); }
      if (paths.length > 400) break;
    }
    const first = sum && sum.firstUser ? (sum.firstUser.big || sum.firstUser.text || '') : '';
    paths.push(...(first.match(PATH_RE) || []));
    const dir = guessDir(paths);
    this.dirs.set(id, { version: tr.version, dir });
    return dir;
  }
  // One set of cards per Google account: the signed-in account's live reading, and the last reading of any
  // other account agy was signed in to while Agent Office ran.
  quotas(now) {
    const q = this.col.quota;
    const current = this.agyAccount();
    // a reading older than the newest log may belong to the account that was signed in before
    if (q.groups.length && q.checked && !(this.agyAcct.mtime > q.checked + 5000)) {
      const prev = this.byAccount.get(current);
      if (!prev || prev.checked !== q.checked) this.byAccount.set(current, { groups: q.groups, checked: q.checked });
    }
    if (!this.byAccount.size) return q.error && this.col.transcripts.size ? [{ id: 'antigravity', tool: this.label, label: 'Antigravity quota', windows: [], error: q.error, checked: null }] : [];
    const out = [];
    const accounts = [...this.byAccount.keys()].sort((a, b) => (a === current ? -1 : b === current ? 1 : 0));
    for (const acct of accounts) out.push(...this.cardsFor(acct, this.byAccount.get(acct), acct !== current));
    return out;
  }
  cardsFor(acct, reading, other) {
    return reading.groups.map((g) => ({
      id: 'antigravity:' + g.name + (acct ? ':' + acct : ''), tool: this.label,
      label: g.name.replace(/\s+models?$/i, ''), shared: /and/i.test(g.name),
      vendors: vendorsIn(g.name), checked: reading.checked,
      account: acct, stale: other || undefined,
      windows: g.limits.map((l) => {
        const reset = Date.parse(l.reset) || 0;
        return {
          window: /five|5.?h/i.test(l.name) ? '5h' : /week/i.test(l.name) ? 'week' : /day/i.test(l.name) ? 'day' : 'other',
          label: /five|week|day/i.test(l.name) ? null : l.name,
          left_pct: l.pct, resets_at: reset > 0 && reset > 86400e3 ? reset : null,
          note: reset > 0 && reset <= 86400e3 ? 'window not started' : null,
        };
      }),
    }));
  }
  trace(id, limit) {
    if (!this.available()) return null;
    const r = this.col.trace(id.replace(/^ag:/, ''), limit);
    if (!r) return null;
    for (const row of r.rows) if (row.child) row.child = 'ag:' + row.child;
    for (const m of r.messages) if (m.peer) m.peer = 'ag:' + m.peer;
    return r;
  }
  expand(id, i) {
    if (!this.available()) return null;
    return this.col.expand(id.replace(/^ag:/, ''), i);
  }
}

function lastAction(tr) {
  if (!tr) return '';
  for (let k = tr.steps.length - 1; k >= 0 && k > tr.steps.length - 12; k--) {
    const s = tr.steps[k];
    if (s.calls && s.calls.length) { const c = s.calls[s.calls.length - 1]; return c.n + (c.a ? ': ' + c.a : ''); }
  }
  return '';
}
function vendorsIn(name) {
  const n = name.toLowerCase(), v = [];
  if (n.includes('claude')) v.push('anthropic');
  if (n.includes('gpt')) v.push('openai');
  if (n.includes('gemini')) v.push('google');
  return v;
}

module.exports = Antigravity;
