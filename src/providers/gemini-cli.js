'use strict';
// Google Gemini CLI: ~/.gemini/tmp/<project>/chats/session-*.json (whole JSON file, rewritten as the chat grows).
// The project folder is in ~/.gemini/tmp/<project>/.project_root when the CLI wrote one.
const os = require('os');
const path = require('path');
const { MIN, DAY, short, cut, tryJSON, statOrNull, listDir, readJSONFile, readText, Samples, firstLine } = require('../util');

const MAX_FILE = 32 * 1024 * 1024;

function textOf(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p && (p.text || '')) || '').join('\n');
  return '';
}

class GeminiCli {
  constructor(cfg) {
    this.id = 'gemini-cli'; this.label = 'Gemini CLI';
    this.root = (cfg && cfg.root) || path.join(os.homedir(), '.gemini', 'tmp');
    this.cache = new Map(); // file -> { mtimeMs, size, data }
    this.acct = null; this.acctAt = 0;
  }
  available() { return !!statOrNull(this.root); }
  account() {
    if (Date.now() - this.acctAt < 5 * MIN) return this.acct;
    this.acctAt = Date.now();
    const j = readJSONFile(path.join(os.homedir(), '.gemini', 'google_accounts.json'));
    const email = j && typeof j.active === 'string' ? j.active : '';
    this.acct = email ? { name: email.split('@')[0], email } : null;
    return this.acct;
  }
  scan(now, windowMs) {
    const from = now - windowMs, out = [], seen = new Set(), acct = this.account();
    for (const p of listDir(this.root) || []) {
      if (!p.isDirectory()) continue;
      const pdir = path.join(this.root, p.name);
      const chats = path.join(pdir, 'chats');
      const cst = statOrNull(chats);
      if (!cst || cst.mtimeMs < from - DAY) continue;
      const rootTxt = readText(path.join(pdir, '.project_root'), 4096);
      for (const f of listDir(chats) || []) {
        if (!f.name.endsWith('.json')) continue;
        const file = path.join(chats, f.name), st = statOrNull(file);
        if (!st || st.mtimeMs < from || st.size > MAX_FILE) continue;
        seen.add(file);
        let c = this.cache.get(file);
        if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
          c = { mtimeMs: st.mtimeMs, size: st.size, data: this.parse(file, now) };
          this.cache.set(file, c);
        }
        const d = c.data; if (!d) continue;
        out.push({
          id: 'gc:' + d.id, provider: this.id, tool: this.label, kind: 'session', parent: null, name: 'Gemini CLI', role: '',
          task: d.task, cwd: rootTxt ? rootTxt.trim() : '', branch: '', client: 'cli',
          user: acct ? acct.name : '', account: acct ? acct.email : '',
          started: d.first, last: d.last, steps: d.steps, model: d.model, models: d.models,
          tokens: d.tokens, end: d.end, interactive: true, last_action: d.lastAction, samples: d.samples, file,
        });
      }
    }
    for (const k of [...this.cache.keys()]) if (!seen.has(k)) this.cache.delete(k);
    return out;
  }
  parse(file, now) {
    const j = readJSONFile(file);
    if (!j || !Array.isArray(j.messages)) return null;
    const d = { id: j.sessionId || path.basename(file, '.json'), first: Date.parse(j.startTime) || 0, last: Date.parse(j.lastUpdated) || 0,
      steps: 0, models: {}, tokens: { in: 0, cache: 0, out: 0 }, samples: new Samples(), task: '', end: '', lastAction: '', model: null, rows: [] };
    let bestOut = -1;
    for (const m of j.messages) {
      const ts = Date.parse(m.timestamp) || 0;
      if (ts > d.last) d.last = ts;
      if (m.type === 'user') {
        const t = textOf(m.content).trim();
        if (t && !d.task) d.task = short(firstLine(t), 160);
        d.end = ''; d.rows.push({ ts, kind: 'in', tool: 'prompt', text: cut(t, 300) });
      } else if (m.type === 'gemini' || m.type === 'model') {
        d.steps++;
        const tk = m.tokens || {};
        const cached = tk.cached || 0, tin = Math.max(0, (tk.input || 0) - cached), tout = (tk.output || 0) + (tk.thoughts || 0);
        const model = m.model || 'gemini';
        if (tin || cached || tout) {
          const mm = d.models[model] || (d.models[model] = { in: 0, cache: 0, out: 0 });
          mm.in += tin; mm.cache += cached; mm.out += tout;
          d.tokens.in += tin; d.tokens.cache += cached; d.tokens.out += tout;
          if (ts >= now - 8 * DAY) d.samples.add(ts, model, tin, cached, tout);
          if (mm.out > bestOut) { bestOut = mm.out; d.model = model; }
        }
        const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
        for (const c of calls) {
          const a = c.args || {};
          const arg = short(a.command || a.file_path || a.absolute_path || a.path || a.pattern || a.query || '', 200);
          d.lastAction = (c.name || 'tool') + (arg ? ': ' + arg : '');
          d.rows.push({ ts, kind: 'tool', tool: c.name || 'tool', arg, err: c.status === 'error' ? 1 : 0, res: cut(textOf(c.resultDisplay) || '', 300) });
        }
        const t = textOf(m.content).trim();
        if (t) d.rows.push({ ts, kind: 'answer', tool: 'text', text: cut(t, 300), model });
        d.end = calls.some((c) => c.status === 'executing' || c.status === 'scheduled') ? 'tool' : calls.length ? '' : 'turn';
      } else if (m.type === 'error') { d.end = 'error'; d.rows.push({ ts, kind: 'err', tool: 'error', text: cut(textOf(m.content), 300) }); }
    }
    d.rows = d.rows.slice(-200);
    return d;
  }
  quotas() { return []; }
  trace(id) {
    for (const c of this.cache.values()) if (c.data && 'gc:' + c.data.id === id) {
      const rows = c.data.rows;
      const firstIn = rows.find((r) => r.kind === 'in'); const lastAns = [...rows].reverse().find((r) => r.kind === 'answer');
      return { rows: rows.slice(-30), total: rows.length, task_full: firstIn ? firstIn.text : '', result: lastAns ? lastAns.text : null, files: [], commands: [], messages: [] };
    }
    return null;
  }
}

module.exports = GeminiCli;
