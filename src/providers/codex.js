'use strict';
// OpenAI Codex CLI: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl (default ~/.codex).
// Token counts and the exact rate-limit windows come from the "token_count" events Codex writes itself.
const os = require('os');
const path = require('path');
const { MIN, DAY, short, cut, tryJSON, statOrNull, listDir, readJSONFile, readText, JsonlTail, Samples, firstLine } = require('../util');

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && (b.text || b.input_text || b.output_text)) || '').join('\n');
}
function callArg(name, args) {
  const a = typeof args === 'string' ? tryJSON(args) || args : args || {};
  if (typeof a === 'string') return short(a, 200);
  const cmd = Array.isArray(a.command) ? a.command.join(' ') : a.command;
  return short(cmd || a.path || a.file_path || a.query || JSON.stringify(a), 200);
}

class Session {
  constructor(id, file) { this.id = id; this.file = file; this.tail = new JsonlTail(file, { maxFirst: 24 * 1024 * 1024 }); this.reset(); }
  reset() {
    this.samples = new Samples(); this.models = {}; this.tokens = { in: 0, cache: 0, out: 0 };
    this.first = 0; this.last = 0; this.steps = 0; this.cwd = ''; this.branch = ''; this.client = ''; this.model = '';
    this.prompt = ''; this.end = ''; this.lastAction = ''; this.limits = null; this.limitsTs = 0; this.parent = null; this.role = '';
  }
  update() { const r = this.tail.update((l) => this.line(l)); if (r === 'reset') { this.reset(); this.tail.update((l) => this.line(l)); } }
  line(text) {
    const o = tryJSON(text); if (!o || typeof o !== 'object') return;
    const ts = Date.parse(o.timestamp) || 0, p = o.payload || {};
    if (ts) { if (!this.first || ts < this.first) this.first = ts; if (ts > this.last) this.last = ts; }
    if (o.type === 'session_meta') {
      if (p.cwd) this.cwd = p.cwd;
      if (p.git && p.git.branch) this.branch = p.git.branch;
      this.client = String(p.originator || 'cli').replace(/^codex_/, '').replace(/_rs$/, '');
      const src = p.source && p.source.subagent;
      if (src && src.parent_thread_id) { this.parent = src.parent_thread_id; this.role = src.agent_role || ''; }
      return;
    }
    if (o.type === 'turn_context') { if (p.model) this.model = p.model; if (p.cwd) this.cwd = p.cwd; return; }
    if (o.type === 'response_item') {
      if (p.type === 'message' && p.role === 'user') {
        const t = textOf(p.content).trim();
        if (t && !this.prompt && !/^<(environment_context|user_instructions|permissions)/.test(t)) this.prompt = t;
        this.end = '';
      } else if (p.type === 'function_call' || p.type === 'local_shell_call' || p.type === 'custom_tool_call') {
        this.lastAction = (p.name || 'shell') + ': ' + callArg(p.name, p.arguments || p.action || p.input); this.end = 'tool';
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') { this.end = ''; }
      return;
    }
    if (o.type === 'event_msg') {
      if (p.type === 'user_message' && p.message && !this.prompt) this.prompt = p.message;
      if (p.type === 'task_complete' || p.type === 'turn_complete') this.end = 'turn';
      if (p.type === 'turn_aborted') this.end = 'canceled';
      if (p.type === 'error' || p.type === 'stream_error') this.end = 'error';
      if (p.type === 'token_count') {
        const u = p.info && p.info.last_token_usage;
        if (u) {
          const cached = u.cached_input_tokens || 0, tin = Math.max(0, (u.input_tokens || 0) - cached), tout = u.output_tokens || 0;
          const m = this.model || 'gpt';
          const mm = this.models[m] || (this.models[m] = { in: 0, cache: 0, out: 0 });
          mm.in += tin; mm.cache += cached; mm.out += tout;
          this.tokens.in += tin; this.tokens.cache += cached; this.tokens.out += tout;
          this.samples.add(ts, m, tin, cached, tout); this.steps++;
        }
        if (p.rate_limits) { this.limits = p.rate_limits; this.limitsTs = ts; }
      }
    }
  }
}

class Codex {
  constructor(cfg) {
    this.id = 'codex'; this.label = 'Codex';
    this.home = (cfg && cfg.home) || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    this.root = path.join(this.home, 'sessions');
    this.sessions = new Map(); this.acct = null; this.acctAt = 0;
  }
  available() { return !!statOrNull(this.root); }
  account() {
    if (Date.now() - this.acctAt < 5 * MIN) return this.acct;
    this.acctAt = Date.now();
    const a = readJSONFile(path.join(this.home, 'auth.json'));
    const jwt = a && a.tokens && a.tokens.id_token;
    let email = '';
    if (typeof jwt === 'string' && jwt.split('.').length === 3) {
      const claims = tryJSON(Buffer.from(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      email = (claims && claims.email) || '';
    }
    this.acct = email ? { name: email.split('@')[0], email } : (a ? { name: a.OPENAI_API_KEY ? 'API key' : '', email: '' } : null);
    return this.acct;
  }
  scan(now, windowMs) {
    const seen = new Set(), from = now - windowMs;
    // walk only the day folders inside the window
    for (let t = from - DAY; t <= now + DAY; t += DAY) {
      const d = new Date(t);
      const dir = path.join(this.root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
      for (const f of listDir(dir) || []) {
        if (!f.name.endsWith('.jsonl')) continue;
        const file = path.join(dir, f.name), st = statOrNull(file);
        if (!st || st.mtimeMs < from) continue;
        const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(f.name);
        const id = 'cx:' + (m ? m[1] : f.name);
        seen.add(id);
        let s = this.sessions.get(id); if (!s) { s = new Session(id, file); this.sessions.set(id, s); }
        s.update();
      }
    }
    for (const id of [...this.sessions.keys()]) if (!seen.has(id)) this.sessions.delete(id);
    const acct = this.account(), out = [];
    for (const s of this.sessions.values()) {
      s.samples.prune(now - 8 * DAY);
      out.push({
        id: s.id, provider: this.id, tool: this.label, kind: s.parent ? 'subagent' : 'session',
        parent: s.parent ? 'cx:' + s.parent : null, name: s.parent ? (s.role || 'subagent') : 'Codex', role: s.role,
        task: short(firstLine(s.prompt), 160), cwd: s.cwd, branch: s.branch, client: s.client || 'cli',
        user: acct ? acct.name : '', account: acct ? acct.email : '',
        started: s.first, last: s.last, steps: s.steps, model: s.model || null, models: s.models, tokens: s.tokens,
        end: s.parent && s.end === 'turn' ? 'final' : s.end, interactive: !s.parent, last_action: s.lastAction,
        partial: s.tail.partial, samples: s.samples,
      });
    }
    return out;
  }
  // Codex reports both windows with their exact reset time in every token_count event; use the newest one.
  quotas(now) {
    let best = null;
    for (const s of this.sessions.values()) if (s.limits && (!best || s.limitsTs > best.limitsTs)) best = s;
    if (!best) return [];
    const windows = [];
    for (const key of ['primary', 'secondary']) {
      const l = best.limits[key]; if (!l) continue;
      const mins = l.window_minutes || 0;
      const reset = l.resets_at ? (l.resets_at > 1e12 ? l.resets_at : l.resets_at * 1000)
        : l.resets_in_seconds != null ? best.limitsTs + l.resets_in_seconds * 1000 : null;
      windows.push({
        window: mins >= 9000 ? 'week' : mins >= 250 && mins <= 330 ? '5h' : 'other',
        label: mins && !(mins >= 9000 || (mins >= 250 && mins <= 330)) ? Math.round(mins / 60) + '-hour window' : null,
        left_pct: Math.max(0, Math.round(100 - (l.used_percent || 0))), resets_at: reset && reset > now ? reset : null,
        note: reset && reset <= now ? 'reset since last update' : null,
      });
    }
    return [{ id: 'codex', tool: this.label, label: 'ChatGPT plan (Codex)', vendors: ['openai'], windows, checked: best.limitsTs }];
  }
  trace(id, limit) {
    const s = this.sessions.get(id); if (!s) return null;
    const txt = readText(s.file) || '';
    const rows = [], calls = new Map(); let lastAnswer = null;
    for (const line of txt.split('\n')) {
      const o = tryJSON(line); if (!o || o.type !== 'response_item') continue;
      const p = o.payload || {}, ts = Date.parse(o.timestamp) || 0;
      if (p.type === 'message') {
        const t = textOf(p.content).trim(); if (!t) continue;
        if (p.role === 'assistant') { rows.push({ ts, kind: 'answer', tool: 'text', text: cut(t, 300) }); lastAnswer = t; }
        else if (p.role === 'user' && !/^<(environment_context|user_instructions|permissions)/.test(t)) rows.push({ ts, kind: 'in', tool: 'prompt', text: cut(t, 300) });
      } else if (/call$/.test(p.type)) {
        const r = { ts, kind: 'tool', tool: p.name || 'shell', arg: callArg(p.name, p.arguments || p.action || p.input) };
        rows.push(r); if (p.call_id) calls.set(p.call_id, r);
      } else if (/call_output$/.test(p.type)) {
        const r = calls.get(p.call_id); if (r) { r.res = cut(typeof p.output === 'string' ? p.output : JSON.stringify(p.output), 300); r.dur = ts - r.ts; }
      }
    }
    return { rows: limit === 'all' ? rows : rows.slice(-(Number(limit) || 30)), total: rows.length, task_full: s.prompt, result: lastAnswer, files: [], commands: [], messages: [] };
  }
}

module.exports = Codex;
