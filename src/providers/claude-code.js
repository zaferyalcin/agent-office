'use strict';
// Claude Code: ~/.claude/projects/<project>/<session>.jsonl, subagents in <session>/subagents/agent-*.jsonl.
// Read only. Each file is tailed incrementally; only compact facts are kept in memory.
const os = require('os');
const path = require('path');
const https = require('https');
const {
  MIN, HOUR, DAY, short, cut, tryJSON, statOrNull, listDir, readJSONFile, readText, JsonlTail, Samples, firstLine, claudeAppDirs,
} = require('../util');

const MAX_FIRST = 24 * 1024 * 1024;
const QUOTA_POLL_MS = 5 * MIN;
const QUOTA_MAX_BACKOFF_MS = 60 * MIN;
const QUOTA_STALE_MS = 15 * MIN;
// The desktop app records plan usage about every 10-15 minutes while its usage view was opened in the last day.
const DESKTOP_STALE_MS = 30 * MIN;
const DESKTOP_KEEP_MS = 8 * DAY;
// bookkeeping records Claude Code writes next to the conversation; never needed here
const SKIP_HEAD = /^\{"type":"(api-|data-flow|queue-|attachment|file-history|tools-used|derived-from|atis|denial|artifact|cost-state|mode|last-prompt|progress)/;

function parseExpiresAt(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return 0;
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
    }
    const ts = Date.parse(s);
    return Number.isNaN(ts) ? 0 : ts;
  }
  return 0;
}
function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const low = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === low) return headers[k];
  }
  return null;
}
function parseRetryAfter(val, now) {
  if (val == null) return 0;
  const s = String(val).trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.round(Number(s) * 1000));
  const ts = Date.parse(s);
  if (!Number.isNaN(ts)) return Math.max(0, ts - now);
  return 0;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}
function cleanPrompt(t) {
  t = String(t || '');
  const note = /<note>\s*([\s\S]*?)\s*<\/note>/.exec(t);
  if (note) t = note[1];
  const cmd = /<command-name>([^<]*)<\/command-name>[\s\S]*?(?:<command-args>([^<]*)<\/command-args>)?/.exec(t);
  if (cmd) return (cmd[1] + ' ' + (cmd[2] || '')).trim();
  return t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<[^>\n]{1,80}>/g, '').trim();
}
function toolArg(name, input) {
  input = input || {};
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.query
    || input.description || input.prompt || input.skill || '';
  return short((name === 'Bash' && input.description ? input.description + ': ' : '') + (typeof v === 'string' ? v : JSON.stringify(v)), 200);
}

class Session {
  constructor(id, file, meta) {
    this.id = id; this.file = file; this.tail = new JsonlTail(file, { maxFirst: MAX_FIRST, skipHead: SKIP_HEAD, maxLine: 64 * 1024, onBig: (b, x, y) => this.bigLine(b, x, y) });
    this.meta = meta || null;
    this.reset();
  }
  reset() {
    this.seen = new Set(); this.samples = new Samples(); this.models = {}; this.tokens = { in: 0, cache: 0, out: 0 };
    this.first = 0; this.last = 0; this.steps = 0; this.cwd = ''; this.branch = ''; this.client = ''; this.version = '';
    this.prompt = ''; this.metaPrompt = ''; this.title = ''; this.end = ''; this.lastAction = ''; this.pendingTools = 0;
    this.files = new Map(); this.limits = [];
  }
  update() {
    const r = this.tail.update((line) => this.line(line));
    if (r === 'reset') { this.reset(); this.tail.update((line) => this.line(line)); }
    return r;
  }
  // A very long line is almost always a user record carrying a large tool result or a pasted image.
  // Only what the state needs is read from it, without decoding the whole line.
  bigLine(buf, a, b) {
    const tail = buf.toString('utf8', Math.max(a, b - 4096), b);
    if (!tail.includes('"type":"user"') && !buf.toString('utf8', a, Math.min(b, a + 600)).includes('"type":"user"')) return;
    const ts = Date.parse((/"timestamp":"([^"]+)"/.exec(tail) || [])[1]) || 0;
    if (ts) { if (!this.first || ts < this.first) this.first = ts; if (ts > this.last) this.last = ts; }
    let n = 0, pos = a;
    for (;;) { const k = buf.indexOf('"type":"tool_result"', pos); if (k < 0 || k >= b) break; n++; pos = k + 20; }
    if (n) { this.pendingTools = Math.max(0, this.pendingTools - n); this.end = this.pendingTools ? 'tool' : ''; }
    else this.end = '';
  }
  line(text) {
    // cheap pre-filter: skip the large bookkeeping records Claude Code also writes
    if (!(text.includes('"type":"assistant"') || text.includes('"type":"user"') || text.includes('-title"') || text.includes('"type":"summary"'))) return;
    const o = tryJSON(text); if (!o || typeof o !== 'object') return;
    const ts = Date.parse(o.timestamp) || 0;
    if (o.type === 'ai-title' || o.type === 'custom-title' || o.type === 'summary') {
      const t = o.title || o.customTitle || o.aiTitle || o.summary;
      if (t && (o.type === 'custom-title' || !this.title)) this.title = short(t, 160);
      return;
    }
    if (o.type !== 'user' && o.type !== 'assistant') return;
    if (ts) { if (!this.first || ts < this.first) this.first = ts; if (ts > this.last) this.last = ts; }
    if (o.cwd) this.cwd = o.cwd;
    if (o.gitBranch) this.branch = o.gitBranch;
    if (o.entrypoint) this.client = o.entrypoint;
    if (o.version) this.version = o.version;
    const msg = o.message || {};
    if (o.type === 'user') {
      const c = msg.content;
      const isResult = Array.isArray(c) && c.some((b) => b && b.type === 'tool_result');
      if (isResult) {
        this.pendingTools = Math.max(0, this.pendingTools - c.filter((b) => b && b.type === 'tool_result').length);
        this.end = this.pendingTools ? 'tool' : '';
        return;
      }
      const t = cleanPrompt(textOf(c));
      if (!t) return;
      if (o.isMeta || o.textNotTyped) { if (!this.metaPrompt) this.metaPrompt = t; }
      else if (!this.prompt) this.prompt = t;
      if (/^\[Request interrupted/.test(t)) this.end = 'canceled'; else this.end = '';
      return;
    }
    // assistant: one API message may span several lines (one per content block); count usage once per message id
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const b of content) {
      if (b && b.type === 'tool_use') {
        this.lastAction = b.name + (toolArg(b.name, b.input) ? ': ' + toolArg(b.name, b.input) : '');
        this.pendingTools++;
        const fp = b.input && (b.input.file_path || b.input.notebook_path);
        if (fp && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(b.name)) this.files.set(fp, b.name === 'Write' && !this.files.has(fp) ? 'created' : 'edited');
      }
    }
    if (o.apiErrorParams && o.apiErrorParams.rate_limit_info) {
      const li = o.apiErrorParams.rate_limit_info;
      if (li.resetsAt) this.limits.push({ ts, kind: li.rateLimitType || '', resetsAt: li.resetsAt * 1000 });
    }
    const id = msg.id || o.uuid;
    if (this.seen.has(id)) { this.stopReason(msg); return; }
    this.seen.add(id);
    if (msg.model && msg.model !== '<synthetic>') {
      this.steps++;
      const u = msg.usage || {};
      const tin = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), tc = u.cache_read_input_tokens || 0, tout = u.output_tokens || 0;
      if (tin || tc || tout) {
        const m = this.models[msg.model] || (this.models[msg.model] = { in: 0, cache: 0, out: 0 });
        m.in += tin; m.cache += tc; m.out += tout;
        this.tokens.in += tin; this.tokens.cache += tc; this.tokens.out += tout;
        this.samples.add(ts, msg.model, tin, tc, tout);
      }
    }
    this.stopReason(msg);
  }
  stopReason(msg) {
    if (msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence') { this.end = 'turn'; this.pendingTools = 0; }
    else if (msg.stop_reason === 'tool_use') this.end = 'tool';
    else if (msg.stop_reason === 'refusal') this.end = 'error';
  }
}

class ClaudeCode {
  constructor(cfg) {
    const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    this.id = 'claude-code'; this.label = 'Claude Code';
    this.root = (cfg && cfg.root) || path.join(base, 'projects');
    // Claude Code registers every running session in <config>/sessions/<pid>.json (pid, session id, busy/idle).
    this.liveDir = (cfg && cfg.liveDir) || (cfg && cfg.root ? path.join(path.dirname(cfg.root), 'sessions') : path.join(base, 'sessions'));
    this.live = { at: 0, available: false, byId: new Map() };
    this.configFile = process.env.CLAUDE_CONFIG_DIR ? path.join(base, '.claude.json') : path.join(os.homedir(), '.claude.json');
    this.credFile = (cfg && cfg.credFile) || path.join(base, '.credentials.json');
    this.quotaMode = (cfg && cfg.quota) || process.env.AO_CLAUDE_QUOTA || 'off';
    this.requestFn = (cfg && cfg.request) || https.request;
    this.fetchUsage = (cfg && cfg.fetchUsage) || null;
    this.sessions = new Map();
    this.acct = null; this.acctAt = 0;
    // Plan usage the Claude desktop app records for every account signed in to it (no network call here).
    const appData = (cfg && cfg.appData !== undefined) ? cfg.appData
      : process.env.AO_CLAUDE_APP_DATA !== undefined ? process.env.AO_CLAUDE_APP_DATA
      : claudeAppDirs(os.homedir()).data;
    this.appDataDirs = Array.isArray(appData) ? appData : appData ? [appData] : [];
    this.desk = { sig: '', byOrg: new Map() };
    this.orgNames = new Map(); // organization uuid -> account e-mail or name, learned from Claude Code's config
    this.q = {
      checked: 0, tried: 0, nextTry: 0, retryAt: 0, backoff: 0,
      authBlockedMtime: null, lastCredMtime: null,
      busy: false, windows: null, error: null, errorCode: null,
    };
  }
  available() { return !!statOrNull(this.root); }
  account() {
    if (Date.now() - this.acctAt < 5 * MIN) return this.acct;
    this.acctAt = Date.now();
    const j = readJSONFile(this.configFile);
    const a = j && j.oauthAccount;
    this.acct = a ? { name: a.displayName || a.fullName || '', email: a.emailAddress || '', org: a.organizationName || '' } : null;
    if (a && a.organizationUuid) this.orgNames.set(a.organizationUuid, a.emailAddress || a.displayName || a.organizationName || '');
    return this.acct;
  }
  // Which sessions have a running process right now. Re-checked every few seconds, so a closed
  // session stops showing as working even when its log ended mid-turn.
  liveSessions(now) {
    if (now - this.live.at < 5000 && now >= this.live.at) return this.live;
    const byId = new Map();
    const ents = listDir(this.liveDir);
    for (const f of ents || []) {
      if (!f.isFile() || !/^\d+\.json$/.test(f.name)) continue;
      const j = readJSONFile(path.join(this.liveDir, f.name));
      if (!j || typeof j.sessionId !== 'string' || !(j.pid > 0)) continue;
      let alive = true;
      try { process.kill(j.pid, 0); } catch (e) { alive = !!(e && e.code === 'EPERM'); }
      if (alive) byId.set(j.sessionId, { pid: j.pid, status: j.status === 'busy' ? 'busy' : 'idle', name: typeof j.name === 'string' ? j.name : '' });
    }
    this.live = { at: now, available: !!ents, byId };
    return this.live;
  }
  scan(now, windowMs) {
    const live = this.liveSessions(now);
    const dirs = listDir(this.root) || [];
    const seen = new Set(), from = now - windowMs;
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const pdir = path.join(this.root, d.name);
      for (const f of listDir(pdir) || []) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const file = path.join(pdir, f.name);
        const sid = f.name.slice(0, -6);
        const st = statOrNull(file);
        const subDir = path.join(pdir, sid, 'subagents');
        const subSt = statOrNull(subDir);
        const fresh = st && st.mtimeMs >= from;
        if (fresh) this.track('cc:' + sid, file, null, seen);
        if (subSt && subSt.mtimeMs >= from - DAY) {
          for (const sf of listDir(subDir) || []) {
            if (!sf.name.endsWith('.jsonl')) continue;
            const sfile = path.join(subDir, sf.name), sst = statOrNull(sfile);
            if (!sst || sst.mtimeMs < from) continue;
            const aid = sf.name.slice(0, -6);
            const meta = readJSONFile(path.join(subDir, aid + '.meta.json')) || {};
            meta.parent = 'cc:' + sid;
            if (!this.sessions.has('cc:' + sid)) this.track('cc:' + sid, file, null, seen);
            this.track('cc:' + sid + '/' + aid, sfile, meta, seen);
          }
        }
      }
    }
    for (const id of [...this.sessions.keys()]) if (!seen.has(id)) this.sessions.delete(id);
    const acct = this.account();
    const out = [];
    for (const s of this.sessions.values()) {
      s.samples.prune(now - 8 * DAY);
      if (!s.steps && !s.prompt && !s.metaPrompt) continue;
      const m = s.meta;
      let best = null, bestOut = -1;
      for (const k in s.models) if (s.models[k].out > bestOut) { best = k; bestOut = s.models[k].out; }
      // the top-level session id is the part after "cc:" and before any "/agent-..."
      const sid = s.id.slice(3).split('/')[0], proc = live.byId.get(sid);
      out.push({
        id: s.id, provider: this.id, tool: this.label,
        kind: m ? 'subagent' : 'session', parent: m ? m.parent : null,
        name: m ? (m.agentType || 'subagent') : 'Claude Code',
        role: m ? (m.description || '') : '',
        task: s.title || short(firstLine(s.prompt || s.metaPrompt || (m && m.description) || ''), 160),
        cwd: s.cwd, branch: s.branch, client: s.client ? s.client.replace(/^claude-/, '') : 'cli',
        user: acct ? acct.name : '', account: acct ? acct.email : '',
        started: s.first, last: s.last, steps: s.steps,
        model: best || (m && m.model) || null, models: s.models, tokens: s.tokens,
        end: m ? (m.finished || s.end === 'turn' ? 'final' : s.end) : s.end,
        interactive: !m, last_action: s.lastAction, partial: s.tail.partial,
        n_files: s.files.size, samples: s.samples,
        // live process check; a subagent only learns that its session's process is gone
        live: proc && !m ? proc.status : null,
        gone: live.available && !proc,
      });
    }
    return out;
  }
  track(id, file, meta, seen) {
    seen.add(id);
    let s = this.sessions.get(id);
    if (!s) { s = new Session(id, file, meta); this.sessions.set(id, s); }
    else if (meta) s.meta = meta;
    s.update();
  }

  // One card per Claude account. Sources, freshest first per account:
  //  - the opt-in usage check (Claude Code's own sign-in): both windows with exact reset times
  //  - the Claude desktop app's plan usage history: both windows for every account used in the app, no reset times
  //  - a rejected request in a log: the reset time of the window that was hit
  quotas(now) {
    if (typeof now !== 'number') now = Date.now();
    this.account();
    const api = this.apiQuota(now);
    const desk = this.desktopUsage(now);
    const apiOrg = this.q.org || '';
    const out = [];
    let apiShown = false;
    for (const [org, d] of desk) {
      if (now - d.t > DESKTOP_KEEP_MS) continue;
      const sameAsApi = api && (org === apiOrg || (!apiOrg && desk.size === 1));
      if (sameAsApi && this.q.windows && this.q.checked >= d.t) continue; // the usage check is newer
      const apiWins = sameAsApi && this.q.windows ? this.q.windows : [];
      const resetOf = (win) => {
        const w = apiWins.find((x) => x.window === win && !x.label);
        return w && w.resets_at && w.resets_at > now ? w.resets_at : null;
      };
      const windows = [];
      // a window that has certainly rolled over since the reading says nothing about usage now
      const win = (name, used, span) => (now - d.t >= span
        ? { window: name, left_pct: null, resets_at: null, note: 'reset' }
        : { window: name, left_pct: Math.max(0, Math.round(100 - used)), resets_at: resetOf(name) });
      if (typeof d.fh === 'number') windows.push(win('5h', d.fh, 5 * HOUR));
      if (typeof d.sd === 'number') windows.push(win('week', d.sd, 7 * DAY));
      if (!windows.length) continue;
      if (sameAsApi) apiShown = true;
      const stale = now - d.t > DESKTOP_STALE_MS;
      // when this card stands in for a usage check that is failing, say why it is not updating
      const why = sameAsApi && stale && api.error ? api : null;
      out.push({
        id: 'claude-code:' + org, tool: this.label, label: 'Claude subscription', vendors: ['anthropic'],
        account: this.orgNames.get(org) || '', account_id: org.slice(0, 8), source: 'desktop',
        windows, checked: d.t, stale,
        error: why ? why.error : null, error_code: why ? why.error_code : null, next_try: why ? why.next_try : null, optin: false,
      });
    }
    if (api && !apiShown) {
      if (apiOrg) { api.id = 'claude-code:' + apiOrg; api.account = this.orgNames.get(apiOrg) || ''; api.account_id = apiOrg.slice(0, 8); }
      out.unshift(api);
    }
    return out;
  }
  // Latest desktop-app reading per organization, re-read only when the file changes.
  desktopUsage() {
    const files = [];
    for (const d of this.appDataDirs) {
      const f = path.join(d, 'plan-usage-history.json'), st = statOrNull(f);
      if (st) files.push([f, st]);
    }
    const sig = files.map(([f, st]) => f + ':' + st.mtimeMs + ':' + st.size).join('|');
    if (sig === this.desk.sig) return this.desk.byOrg;
    const byOrg = new Map();
    for (const [f] of files) {
      const j = readJSONFile(f);
      for (const x of (j && Array.isArray(j.samples)) ? j.samples : []) {
        if (!x || typeof x.org !== 'string' || typeof x.t !== 'number' || !x.u) continue;
        const cur = byOrg.get(x.org);
        if (!cur || x.t > cur.t) byOrg.set(x.org, { t: x.t, fh: x.u.fh, sd: x.u.sd });
      }
    }
    this.desk = { sig, byOrg };
    return byOrg;
  }
  // The opt-in usage check, or limits seen in the logs.
  apiQuota(now) {
    this.refreshQuota(now);
    const windows = [];
    if (this.q.windows) {
      for (const w of this.q.windows) {
        if (w.resets_at && w.resets_at <= now) {
          windows.push({ window: w.window, label: w.label, left_pct: null, resets_at: w.resets_at, note: 'reset' });
        } else {
          windows.push({ ...w });
        }
      }
    } else {
      let hit = null;
      let lastOk = 0;
      for (const s of this.sessions.values()) {
        for (const l of s.limits) if (l.resetsAt > now && (!hit || l.ts > hit.ts)) hit = l;
        const list = s.samples.list; if (list.length && list[list.length - 1][0] > lastOk) lastOk = list[list.length - 1][0];
      }
      // a limit that was hit and then followed by successful requests no longer applies (new plan, extra usage, other account)
      if (hit && lastOk > hit.ts) hit = null;
      const kinds = [['five_hour', '5h'], ['seven_day', 'week']];
      for (const [k, w] of kinds) {
        if (hit && hit.kind === k) windows.push({ window: w, left_pct: 0, resets_at: hit.resetsAt, source: 'limit reached' });
        else windows.push({ window: w, left_pct: null, resets_at: null, note: this.quotaMode === 'oauth' ? (this.q.error ? 'unavailable' : 'checking') : 'not exposed in local files' });
      }
    }
    if (!this.sessions.size && !this.q.windows && !this.q.error) return null;
    const checked = this.q.checked || null;
    const stale = !!(checked && now - checked > QUOTA_STALE_MS);
    const nextTry = this.q.retryAt && this.q.retryAt > now ? this.q.retryAt : null;
    return {
      id: 'claude-code', tool: this.label, label: 'Claude subscription', vendors: ['anthropic'],
      windows, checked, stale,
      error: this.q.error || null, error_code: this.q.errorCode || null, next_try: nextTry,
      optin: this.quotaMode !== 'oauth',
    };
  }
  scheduleBackoff(now, retryAfterVal) {
    const expDelay = Math.min(QUOTA_MAX_BACKOFF_MS, QUOTA_POLL_MS * Math.pow(2, this.q.backoff));
    this.q.backoff = Math.min(this.q.backoff + 1, 6);
    const retryAfterMs = parseRetryAfter(retryAfterVal, now);
    const delay = Math.max(expDelay, retryAfterMs);
    this.q.nextTry = now + delay;
    this.q.retryAt = this.q.nextTry;
  }
  doFetchUsage(tok, cb) {
    if (this.fetchUsage) {
      this.fetchUsage(tok, cb);
      return;
    }
    let done = false;
    const finish = (err, res) => { if (done) return; done = true; cb(err, res); };
    const req = this.requestFn({
      host: 'api.anthropic.com', path: '/api/oauth/usage', method: 'GET', timeout: 15000,
      headers: { Authorization: 'Bearer ' + tok, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'agent-office' },
    }, (res) => {
      let body = '';
      if (typeof res.setEncoding === 'function') res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 1e5) body += d; });
      res.on('end', () => finish(null, { statusCode: res.statusCode, headers: res.headers || {}, body }));
      res.on('error', (e) => finish(e));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => finish(e));
    req.end();
  }
  refreshQuota(now) {
    if (typeof now !== 'number') now = Date.now();
    if (this.quotaMode !== 'oauth' || this.q.busy) return;
    const st = statOrNull(this.credFile);
    const mtime = st ? st.mtimeMs : null;

    // On 401/403 stop calling the endpoint until the credentials file changes.
    if (this.q.authBlockedMtime !== null) {
      if (mtime === this.q.authBlockedMtime) return;
      this.q.authBlockedMtime = null;
      this.q.backoff = 0;
      this.q.nextTry = 0;
    }
    if ((this.q.errorCode === 'expired' || this.q.errorCode === 'no_creds') && mtime === this.q.lastCredMtime) return;
    if (this.q.nextTry && now < this.q.nextTry) return;

    this.q.tried = now;
    this.q.lastCredMtime = mtime;
    const cred = readJSONFile(this.credFile);
    const oauth = cred && cred.claudeAiOauth;
    const tok = oauth && oauth.accessToken;
    this.q.org = (oauth && typeof oauth.organizationUuid === 'string') ? oauth.organizationUuid : '';
    if (!tok) {
      this.q.errorCode = 'no_creds';
      this.q.error = 'no local sign-in found';
      this.q.retryAt = 0;
      this.q.nextTry = 0;
      return;
    }
    const expMs = parseExpiresAt(oauth.expiresAt);
    if (expMs > 0 && expMs <= now) {
      this.q.errorCode = 'expired';
      this.q.error = 'sign-in expired';
      this.q.retryAt = 0;
      this.q.nextTry = 0;
      return;
    }

    this.q.busy = true;
    this.doFetchUsage(tok, (err, res) => {
      this.q.busy = false;
      if (err) {
        this.scheduleBackoff(now, null);
        this.q.errorCode = 'failed';
        this.q.error = 'usage check failed: ' + (err.message || err);
        return;
      }
      const status = res.statusCode;
      if (status === 401 || status === 403) {
        this.q.authBlockedMtime = mtime;
        this.q.backoff = 0;
        this.q.nextTry = 0;
        this.q.retryAt = 0;
        this.q.errorCode = 'expired';
        this.q.error = 'sign-in expired (' + status + ')';
        return;
      }
      if (status === 429 || (status >= 500 && status < 600)) {
        this.scheduleBackoff(now, getHeader(res.headers, 'retry-after'));
        this.q.errorCode = status === 429 ? 'rate_limit' : 'server_error';
        this.q.error = status === 429 ? 'rate limited (429)' : 'usage check failed (' + status + ')';
        return;
      }
      const j = tryJSON(res.body);
      if (status !== 200 || !j) {
        this.q.backoff = 0;
        this.q.nextTry = now + QUOTA_POLL_MS;
        this.q.retryAt = this.q.nextTry;
        this.q.errorCode = 'failed';
        this.q.error = 'usage check failed (' + status + ')';
        return;
      }
      const w = [];
      const add = (o, window, label) => { if (o && typeof o.utilization === 'number') w.push({ window, label, left_pct: Math.max(0, Math.round(100 - o.utilization)), resets_at: Date.parse(o.resets_at) || null }); };
      add(j.five_hour, '5h'); add(j.seven_day, 'week');
      add(j.seven_day_opus, 'week', 'Weekly, Opus'); add(j.seven_day_sonnet, 'week', 'Weekly, Sonnet');
      this.q.backoff = 0;
      this.q.authBlockedMtime = null;
      this.q.nextTry = now + QUOTA_POLL_MS;
      this.q.retryAt = 0;
      this.q.windows = w.length ? w : null;
      if (w.length) {
        this.q.checked = now;
        this.q.error = null;
        this.q.errorCode = null;
      } else {
        this.q.error = 'no limits in the answer';
        this.q.errorCode = 'failed';
      }
    });
  }

  trace(id, limit) {
    const s = this.sessions.get(id); if (!s) return null;
    const txt = (s.tail.size > 4 * 1024 * 1024 ? require('../util').tailText(s.file, 4 * 1024 * 1024) : readText(s.file)) || '';
    const rows = [], pending = new Map(), seen = new Set();
    let firstPrompt = null, lastAnswer = null;
    for (const line of txt.split('\n')) {
      if (!(line.includes('"type":"assistant"') || line.includes('"type":"user"'))) continue;
      const o = tryJSON(line); if (!o || !o.message) continue;
      const ts = Date.parse(o.timestamp) || 0, msg = o.message, c = msg.content;
      if (o.type === 'user') {
        if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) {
          for (const b of c) if (b && b.type === 'tool_result') {
            const r = pending.get(b.tool_use_id);
            const res = typeof b.content === 'string' ? b.content : textOf(b.content);
            if (r) { r.res = cut(res, 300); r.dur = ts - r.ts; if (b.is_error) r.err = 1; pending.delete(b.tool_use_id); }
          }
          continue;
        }
        const t = cleanPrompt(textOf(c)); if (!t) continue;
        if (!firstPrompt) firstPrompt = t;
        rows.push({ ts, kind: o.isMeta ? 'msg' : 'in', tool: o.isMeta ? 'message' : 'prompt', text: cut(t, 300) });
        continue;
      }
      const u = msg.usage || {};
      const first = !seen.has(msg.id); seen.add(msg.id);
      for (const b of Array.isArray(c) ? c : []) {
        if (b.type === 'tool_use') {
          const r = { ts, kind: b.name === 'Agent' || b.name === 'Task' ? 'sub' : 'tool', tool: b.name, arg: toolArg(b.name, b.input), model: msg.model };
          rows.push(r); pending.set(b.id, r);
        } else if (b.type === 'text' && b.text && b.text.trim()) {
          rows.push({ ts, kind: 'answer', tool: 'text', text: cut(b.text.trim(), 300), model: msg.model });
          lastAnswer = b.text;
        }
      }
      if (first && rows.length && (u.output_tokens || u.input_tokens)) {
        const r = rows[rows.length - 1];
        r.tin = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0); r.tc = u.cache_read_input_tokens || 0; r.tout = u.output_tokens || 0;
      }
    }
    for (const r of pending.values()) r.running = 1;
    return {
      rows: limit === 'all' ? rows : rows.slice(-(Number(limit) || 30)), total: rows.length, partial: s.tail.partial,
      task_full: firstPrompt || s.prompt || s.metaPrompt, result: lastAnswer ? cut(lastAnswer, 6000) : null,
      files: [...s.files].map(([p, op]) => ({ path: p, op })).slice(-200), commands: [], messages: [],
    };
  }
}

module.exports = ClaudeCode;
