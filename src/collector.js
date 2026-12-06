'use strict';
// Runs every provider, puts their sessions in one shape, groups them by workspace and adds up usage.
const { MIN, HOUR, DAY, vendorOf } = require('./util');
const { deriveState, ageFailed, liftParents, markSuperseded, traceFailReason } = require('./state');
const { resolveWorkspace } = require('./workspace');

const PROVIDER_LOADERS = {
  'claude-code': () => require('./providers/claude-code'),
  antigravity: () => require('./providers/antigravity'),
  codex: () => require('./providers/codex'),
  'gemini-cli': () => require('./providers/gemini-cli'),
};
const VENDOR_LABEL = { anthropic: 'Claude', openai: 'GPT', google: 'Gemini', xai: 'Grok', mistral: 'Mistral', deepseek: 'DeepSeek', qwen: 'Qwen', meta: 'Llama', other: 'Other models' };
const USAGE_WINDOW = 8 * DAY;

class Collector {
  constructor(cfg) {
    this.cfg = cfg || {};
    this.demo = !!this.cfg.demo;
    this.providers = [];
    if (this.demo) {
      const DemoProvider = require('./providers/demo');
      this.providers.push(new DemoProvider(this.cfg));
    } else {
      const pc = this.cfg.providers || {};
      for (const id of Object.keys(PROVIDER_LOADERS)) {
        const c = pc[id] || {};
        if (c.enabled === false) continue;
        const Provider = PROVIDER_LOADERS[id]();
        this.providers.push(new Provider(c));
      }
    }
    this.cache = null; this.cacheTs = 0; this.busy = false;
    this.byId = new Map();
    this.failReasons = new Map(); // id -> { last, reason }
  }

  collect(nowOpt) {
    const now = typeof nowOpt === 'number' ? nowOpt : Date.now();
    if (nowOpt === undefined && this.cache && now - this.cacheTs < 1500) return this.cache;
    const sessions = [], provInfo = [], quotas = [];
    for (const p of this.providers) {
      if (p.providersInfo) {
        try {
          if (p.available()) {
            const list = p.scan(now, USAGE_WINDOW);
            sessions.push(...list);
            quotas.push(...(p.quotas(now) || []));
            provInfo.push(...p.providersInfo(list));
          }
        } catch (e) {
          provInfo.push({ id: p.id, label: p.label, available: false, sessions: 0, error: String((e && e.message) || e) });
          console.error('[' + p.id + ']', e);
        }
        continue;
      }
      const info = { id: p.id, label: p.label, available: false, sessions: 0, error: null };
      try {
        info.available = p.available();
        if (info.available) {
          const list = p.scan(now, USAGE_WINDOW);
          info.sessions = list.length;
          sessions.push(...list);
          quotas.push(...(p.quotas(now) || []));
        }
      } catch (e) { info.error = String((e && e.message) || e); console.error('[' + p.id + ']', e); }
      provInfo.push(info);
    }
    const byId = new Map();
    for (const s of sessions) { s.children = []; byId.set(s.id, s); }
    for (const s of sessions) {
      if (s.parent && byId.has(s.parent)) byId.get(s.parent).children.push(s.id);
      else if (s.parent) { s.parent_missing = s.parent; s.parent = null; }
    }
    // state: children first so parents can see them
    for (const s of sessions) {
      if (!s.state) deriveState(s, now);
      else ageFailed(s, now);
    }
    liftParents(byId);
    // workspace: a child without its own folder sits with its parent
    for (const s of sessions) if (!s.ws && s.cwd) s.ws = resolveWorkspace(s.cwd);
    for (const s of sessions) {
      if (s.ws) continue;
      let p = s.parent && byId.get(s.parent);
      for (let k = 0; p && !p.ws && k < 20; k++) p = p.parent && byId.get(p.parent);
      s.ws = p && p.ws ? p.ws : null;
    }
    if (!this.demo) mergeLooseFolders(sessions);
    const usage = this.usage(sessions, now);
    // per-session extras computed from token samples, then drop the samples from the payload
    const rateFrom = now - 5 * MIN, actFrom = now - 30 * MIN;
    for (const s of sessions) {
      const act = new Array(30).fill(0); let rate = 0;
      const list = s.samples ? s.samples.list : [];
      for (let k = list.length - 1; k >= 0; k--) {
        const x = list[k]; if (x[0] < actFrom) break;
        const b = Math.floor((x[0] - actFrom) / MIN); if (b >= 0 && b < 30) act[b]++;
        if (x[0] >= rateFrom) rate += x[2];
      }
      s.activity = act; s.rate_per_min = Math.round(rate / 5);
      s.vendor = vendorOf(s.model);
      if (!s.label) s.label = labelFor(s);
      s.workspace = s.ws ? s.ws.id : '';
      if (!s.branch && s.ws && s.cwd) s.branch = s.ws.branch || '';
      if (s.ws && s.cwd && s.ws.top && s.ws.top !== s.ws.path) s.worktree = s.ws.top;
    }
    markSuperseded(sessions);
    // plain failure reason from the trace (cached per session last timestamp)
    for (const id of [...this.failReasons.keys()]) if (!byId.has(id)) this.failReasons.delete(id);
    for (const s of sessions) {
      if (s.state !== 'failed') { this.failReasons.delete(s.id); continue; }
      if (s.state_why !== 'last step is an error' && s.state_why !== 'runner reported failed') continue;
      const c = this.failReasons.get(s.id);
      let reason;
      if (c && c.last === s.last) {
        reason = c.reason;
      } else {
        reason = '';
        const p = this.find(s.id);
        if (p && p.available && p.available() && p.trace) {
          try {
            const tr = p.trace(s.id, 10);
            if (s.state_why === 'last step is an error') {
              reason = traceFailReason(tr);
            } else if (tr && Array.isArray(tr.rows) && tr.rows.length) {
              const lastRow = tr.rows[tr.rows.length - 1];
              if (lastRow && (lastRow.err || lastRow.kind === 'err')) reason = traceFailReason({ rows: [lastRow] });
            }
          } catch (e) { /* keep current reason */ }
        }
        this.failReasons.set(s.id, { last: s.last, reason });
      }
      if (reason) s.state_why = reason;
    }
    // tree roll-ups (children before parents)
    const done = new Set();
    const roll = (s, d) => {
      if (done.has(s.id) || d > 40) return s;
      done.add(s.id);
      const t = { in: s.tokens.in, cache: s.tokens.cache, out: s.tokens.out }; let r = s.rate_per_min;
      for (const c of s.children) { const k = roll(byId.get(c), d + 1); t.in += k.tokens_tree.in; t.cache += k.tokens_tree.cache; t.out += k.tokens_tree.out; r += k.rate_per_min_tree; }
      s.tokens_tree = t; s.rate_per_min_tree = r; return s;
    };
    for (const s of sessions) roll(s, 0);
    const workspaces = this.groupWorkspaces(sessions, byId);
    const out = sessions.map((s) => { const o = { ...s }; delete o.samples; delete o.ws; delete o.file; return o; });
    out.sort((a, b) => b.last - a.last);
    const roots = out.filter((s) => !s.parent);
    const state = {
      now, version: 3, app: { name: 'Agent Office', version: require('../package.json').version },
      providers: provInfo, sessions: out, workspaces, usage, quotas,
      totals: {
        working: out.filter((s) => s.state === 'working').length,
        idle: out.filter((s) => s.state === 'idle').length,
        stalled: out.filter((s) => s.state === 'stalled').map((s) => s.id),
        tokens_today: usage.today, rate_per_min: roots.reduce((n, s) => n + s.rate_per_min_tree, 0),
        sessions: out.length,
      },
    };
    if (this.demo) state.demo = true;
    this.byId = byId;
    this.cache = state; this.cacheTs = now;
    return state;
  }

  groupWorkspaces(sessions, byId) {
    const map = new Map();
    for (const s of sessions) {
      const key = s.ws ? s.ws.id : '~';
      let w = map.get(key);
      if (!w) {
        w = { id: key, name: s.ws ? s.ws.name : 'Unknown folder', path: s.ws ? s.ws.path : '', branches: new Set(), tools: new Set(), users: new Set(), last: 0, working: 0, idle: 0, stalled: 0, failed: 0, total: 0 };
        map.set(key, w);
      }
      w.total++;
      if (s.branch) w.branches.add(s.branch);
      w.tools.add(s.tool); if (s.user) w.users.add(s.user);
      if (s.last > w.last) w.last = s.last;
      if (w[s.state] != null) w[s.state]++;
    }
    return [...map.values()].map((w) => ({ ...w, branches: [...w.branches], tools: [...w.tools], users: [...w.users] }))
      .sort((a, b) => (b.working - a.working) || (b.last - a.last));
  }

  usage(sessions, now) {
    const day = new Date(now); day.setHours(0, 0, 0, 0);
    const dayStart = day.getTime(), h5 = now - 5 * HOUR, week = now - 7 * DAY;
    const BIN = 10 * MIN, NB = 36, binStart = Math.floor((now - 6 * HOUR) / BIN) * BIN;
    const vendors = new Map();
    let today = 0;
    for (const s of sessions) {
      if (!s.samples) continue;
      for (const x of s.samples.list) {
        const [ts, model, tot, tin, tc, tout] = x;
        if (ts < week) continue;
        const v = vendorOf(model);
        let V = vendors.get(v);
        if (!V) { V = { vendor: v, label: VENDOR_LABEL[v] || v, today: 0, h5: 0, week: 0, models: new Map(), series: new Array(NB).fill(0), tools: new Set() }; vendors.set(v, V); }
        let M = V.models.get(model);
        if (!M) { M = { model, today: 0, h5: 0, week: 0, in: 0, cache: 0, out: 0, tools: new Set() }; V.models.set(model, M); }
        V.week += tot; M.week += tot; V.tools.add(s.tool); M.tools.add(s.tool);
        if (ts >= h5) { V.h5 += tot; M.h5 += tot; }
        if (ts >= dayStart) { V.today += tot; M.today += tot; M.in += tin; M.cache += tc; M.out += tout; today += tot; }
        const b = Math.floor((ts - binStart) / BIN); if (b >= 0 && b < NB) V.series[b] += tot;
      }
    }
    const list = [...vendors.values()].map((V) => ({
      ...V, tools: [...V.tools],
      models: [...V.models.values()].map((M) => ({ ...M, tools: [...M.tools] })).sort((a, b) => b.week - a.week),
    })).sort((a, b) => b.week - a.week);
    return { today, vendors: list, bin_min: 10, bin_start: binStart };
  }

  find(id) {
    for (const p of this.providers) if ((p.handles && p.handles(id)) || id.startsWith(prefixOf(p.id))) return p;
    return null;
  }
  trace(id, limit, nowOpt) {
    this.collect(nowOpt);
    const p = this.find(id);
    return p && p.available() && p.trace ? p.trace(id, limit, typeof nowOpt === 'number' ? nowOpt : undefined) : null;
  }
  expand(id, i) { const p = this.find(id); return p && p.available() && p.expand ? p.expand(id, i) : null; }
}
// A short name that says what the agent works on, instead of the tool's generic name.
//   "Read C:\work\agy-out\characters-ual\TASK.md and carry it through"  ->  "characters-ual"
//   "Read C:\work\asset-library\TASK-GALLERY.md and do it"               ->  "asset-library gallery"
//   a subagent keeps its own name ("gem-coder"); anything else gets the first words of its task
function labelFor(s) {
  if (s.kind !== 'session' && s.name) return s.name;
  const task = String(s.task || '');
  const m = /([^\\/\s]+)[\\/]+(?:TASKS?|BRIEF|PLAN|SPEC)(?:[-_ ]([\w-]+))?\.md/i.exec(task);
  if (m) return m[1] + (m[2] ? ' ' + m[2].toLowerCase().replace(/[-_]/g, ' ') : '');
  // drop path fragments (Windows paths may contain spaces, so any word with a slash or a drive letter goes)
  const words = task.replace(/^(please|read|then|now)\s+/i, '').split(/\s+/).filter((w) => w && !/[\\/]/.test(w) && !/^[a-zA-Z]:$/.test(w));
  const short = words.slice(0, 7).join(' ');
  return short ? short.replace(/[,.;:]+$/, '') + (words.length > 7 ? '\u2026' : '') : (s.branch && s.branch !== 'HEAD' ? s.branch : s.tool);
}

// A session in a plain (non-git) subfolder of another workspace joins that workspace, so work on one
// project is listed together. The home folder and drive roots never absorb anything.
function mergeLooseFolders(sessions) {
  const home = require('os').homedir().toLowerCase();
  const tops = new Map();
  for (const s of sessions) if (s.ws) tops.set(s.ws.path.toLowerCase(), s.ws);
  const sep = require('path').sep;
  for (const s of sessions) {
    if (!s.ws || s.ws.git) continue;
    let best = null;
    for (const [p, w] of tops) {
      if (w === s.ws || p === home || p.length <= 3) continue;
      const mine = s.ws.path.toLowerCase();
      if (mine.startsWith(p + sep) && (!best || p.length > best.path.length)) best = w;
    }
    if (best) s.ws = best;
  }
}
function prefixOf(pid) { return { 'claude-code': 'cc:', antigravity: 'ag:', codex: 'cx:', 'gemini-cli': 'gc:' }[pid] || pid + ':'; }

module.exports = { Collector, VENDOR_LABEL, labelFor };
