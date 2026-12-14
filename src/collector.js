'use strict';
// Runs every provider, puts their sessions in one shape, groups them by workspace and adds up usage.
const { MIN, HOUR, DAY, vendorOf, short } = require('./util');
const { deriveState, ageFailed, liftParents, markSuperseded, traceFailReason } = require('./state');
const { resolveWorkspace } = require('./workspace');
const { QuotaHistory } = require('./history');
const { Pricing, PRICES_CHECKED } = require('./pricing');

const PROVIDER_LOADERS = {
  'claude-code': () => require('./providers/claude-code'),
  antigravity: () => require('./providers/antigravity'),
  codex: () => require('./providers/codex'),
  'gemini-cli': () => require('./providers/gemini-cli'),
  'claude-remote': () => require('./providers/claude-remote'),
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
    const userPrices = this.cfg.prices && typeof this.cfg.prices === 'object' && !Array.isArray(this.cfg.prices) ? this.cfg.prices : {};
    const demoPrices = this.demo ? (require('./providers/demo').PRICES || {}) : {};
    this.pricing = new Pricing({ ...demoPrices, ...userPrices });
    this.customPrices = Object.keys(userPrices).length > 0;
    this.sampleCosts = new WeakMap(); // sample row -> USD (or null when its model has no price)
    this.cache = null; this.cacheTs = 0; this.busy = false;
    this.byId = new Map();
    this.failReasons = new Map(); // id -> { last, reason }
    this.quotaWarnPct = typeof this.cfg.quota_warn_pct === 'number' && Number.isFinite(this.cfg.quota_warn_pct) ? this.cfg.quota_warn_pct : 10;
    this.canOpen = this.cfg.allow_open !== false;
    this.quotaHistory = new QuotaHistory({
      history: this.demo ? false : this.cfg.history,
      file: this.cfg.history_file,
      demo: this.demo,
    });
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
    // folders are re-checked on every collect (cached a few seconds), so a removed folder shows up quickly
    for (const s of sessions) if (s.cwd && !this.demo) s.folder_missing = !this.folderExists(s.cwd, now);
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
    // a session that never named a folder sits where its subagents work
    for (const s of sessions) {
      if (s.ws || !s.children.length) continue;
      const c = s.children.map((id) => byId.get(id)).find((x) => x && x.ws);
      if (c) s.ws = c.ws;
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
      s.cost = this.sessionCost(s);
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
      const cost = { usd: s.cost.usd, unpriced: s.cost.unpriced, unpriced_models: [...s.cost.unpriced_models] };
      for (const c of s.children) {
        const k = roll(byId.get(c), d + 1); t.in += k.tokens_tree.in; t.cache += k.tokens_tree.cache; t.out += k.tokens_tree.out; r += k.rate_per_min_tree;
        cost.usd += k.cost_tree.usd; cost.unpriced += k.cost_tree.unpriced;
        for (const m of k.cost_tree.unpriced_models) if (!cost.unpriced_models.includes(m)) cost.unpriced_models.push(m);
      }
      s.tokens_tree = t; s.rate_per_min_tree = r; s.cost_tree = cost; return s;
    };
    for (const s of sessions) roll(s, 0);
    const workspaces = this.groupWorkspaces(sessions, byId);
    const warn = this.quotaWarnPct;
    const outQuotas = quotas.map((q) => ({
      ...q,
      windows: (q.windows || []).map((w) => {
        const copy = { ...w };
        if (copy.left_pct != null && copy.left_pct < warn) copy.low = true;
        return copy;
      }),
    }));
    if (!this.demo) this.quotaHistory.record(outQuotas, now);
    const out = sessions.map((s) => { const o = { ...s }; delete o.samples; delete o.ws; delete o.file; return o; });
    out.sort((a, b) => b.last - a.last);
    const roots = out.filter((s) => !s.parent);
    const state = {
      now, version: 3, app: { name: 'Agent Office', version: require('../package.json').version },
      can_open: this.canOpen, quota_warn_pct: warn,
      pricing: { checked: PRICES_CHECKED, custom: this.customPrices },
      providers: provInfo, sessions: out, workspaces, usage, quotas: outQuotas,
      totals: {
        working: out.filter((s) => s.state === 'working').length,
        idle: out.filter((s) => s.state === 'idle').length,
        stalled: out.filter((s) => s.state === 'stalled').map((s) => s.id),
        tokens_today: usage.today, cost_today: usage.cost_today, unpriced_today: usage.unpriced_today, rate_per_min: roots.reduce((n, s) => n + s.rate_per_min_tree, 0),
        sessions: out.length,
      },
    };
    if (this.demo) state.demo = true;
    this.byId = byId;
    this.cache = state; this.cacheTs = now;
    return state;
  }

  folderExists(dir, now) {
    if (!this.folders) this.folders = new Map();
    const c = this.folders.get(dir);
    if (c && now - c.at < 10e3 && now >= c.at) return c.ok;
    let ok = true;
    try { ok = require('fs').statSync(dir).isDirectory(); } catch (e) { ok = !(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')); }
    this.folders.set(dir, { at: now, ok });
    if (this.folders.size > 2000) this.folders.clear();
    return ok;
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
    let today = 0, costToday = 0, unpricedToday = 0;
    for (const s of sessions) {
      if (!s.samples) continue;
      for (const x of s.samples.list) {
        const [ts, model, tot, tin, tc, tout] = x;
        if (ts < week) continue;
        const v = vendorOf(model);
        let V = vendors.get(v);
        if (!V) { V = { vendor: v, label: VENDOR_LABEL[v] || v, today: 0, h5: 0, week: 0, usd_today: 0, usd_h5: 0, usd_week: 0, models: new Map(), series: new Array(NB).fill(0), tools: new Set() }; vendors.set(v, V); }
        let M = V.models.get(model);
        if (!M) { M = { model, today: 0, h5: 0, week: 0, in: 0, cache: 0, out: 0, usd_today: 0, usd_h5: 0, usd_week: 0, priced: true, tools: new Set() }; V.models.set(model, M); }
        const usd = this.sampleUsd(x), c = usd || 0;
        if (usd == null && tot) M.priced = false;
        V.week += tot; M.week += tot; V.usd_week += c; M.usd_week += c; V.tools.add(s.tool); M.tools.add(s.tool);
        if (ts >= h5) { V.h5 += tot; M.h5 += tot; V.usd_h5 += c; M.usd_h5 += c; }
        if (ts >= dayStart) {
          V.today += tot; M.today += tot; M.in += tin; M.cache += tc; M.out += tout; today += tot;
          V.usd_today += c; M.usd_today += c; costToday += c; if (usd == null) unpricedToday += tot;
        }
        const b = Math.floor((ts - binStart) / BIN); if (b >= 0 && b < NB) V.series[b] += tot;
      }
    }
    const list = [...vendors.values()].map((V) => ({
      ...V, tools: [...V.tools],
      models: [...V.models.values()].map((M) => ({ ...M, tools: [...M.tools] })).sort((a, b) => b.week - a.week),
    })).sort((a, b) => b.week - a.week);
    return { today, cost_today: costToday, unpriced_today: unpricedToday, vendors: list, bin_min: 10, bin_start: binStart };
  }

  // USD for one sample row, cached per row (rows are kept by the providers between scans)
  sampleUsd(x) {
    let c = this.sampleCosts.get(x);
    if (c === undefined) {
      c = this.pricing.cost(x[1], x[3] || 0, x[4] || 0, x[5] || 0, x[6] || 0, x[7] || 0, x[0]);
      this.sampleCosts.set(x, c);
    }
    return c;
  }

  // Estimated cost of a session at API list prices. Each sampled request is priced on its own (so long-prompt
  // and dated prices apply); tokens the samples no longer hold are priced from the per-model totals.
  sessionCost(s) {
    let usd = 0, unpriced = 0;
    const missing = new Set(), seen = new Map();
    const list = s.samples ? s.samples.list : [];
    for (const x of list) {
      const c = this.sampleUsd(x);
      if (c == null) { if (x[2]) { unpriced += x[2]; missing.add(x[1]); } } else usd += c;
      let k = seen.get(x[1]);
      if (!k) { k = { in: 0, cache: 0, out: 0, cw5: 0, cw1h: 0 }; seen.set(x[1], k); }
      k.in += x[3] || 0; k.cache += x[4] || 0; k.out += x[5] || 0; k.cw5 += x[6] || 0; k.cw1h += x[7] || 0;
    }
    let models = s.models && typeof s.models === 'object' ? s.models : {};
    if (!Object.keys(models).length && !list.length && s.model && s.tokens) models = { [s.model]: s.tokens };
    for (const m of Object.keys(models)) {
      const t = models[m] || {}, k = seen.get(m) || { in: 0, cache: 0, out: 0, cw5: 0, cw1h: 0 };
      const rin = Math.max(0, (t.in || 0) - k.in), rc = Math.max(0, (t.cache || 0) - k.cache), ro = Math.max(0, (t.out || 0) - k.out);
      if (!rin && !rc && !ro) continue;
      const c = this.pricing.cost(m, rin, rc, ro, Math.max(0, (t.cw5 || 0) - k.cw5), Math.max(0, (t.cw1h || 0) - k.cw1h), s.last || s.started);
      if (c == null) { unpriced += rin + rc + ro; missing.add(m); } else usd += c;
    }
    return { usd, unpriced, unpriced_models: [...missing] };
  }

  sessionDir(id) {
    const s = this.byId.get(id);
    if (!s) return null;
    return s.cwd || (s.ws && s.ws.path) || '';
  }

  history(nowOpt) {
    const state = this.collect(nowOpt);
    const now = state.now;
    const { days, bounds } = localDayWindow(now, 7);
    const wsMap = new Map();
    const vendorMap = new Map();
    const rootMap = new Map();

    for (const s of this.byId.values()) {
      const list = s.samples ? s.samples.list : [];
      if (!list.length) continue;
      const wsId = s.ws ? s.ws.id : '~';
      const wsName = s.ws ? s.ws.name : 'Unknown folder';
      const root = rootOf(s, this.byId);
      for (const x of list) {
        const ts = x[0], model = x[1], tot = x[2] || 0;
        if (!tot) continue;
        const idx = dayIndexOf(ts, bounds);
        if (idx < 0) continue;

        let w = wsMap.get(wsId);
        if (!w) { w = { id: wsId, name: wsName, tokens: new Array(7).fill(0), total: 0 }; wsMap.set(wsId, w); }
        w.tokens[idx] += tot;
        w.total += tot;

        const v = vendorOf(model);
        let V = vendorMap.get(v);
        if (!V) { V = { vendor: v, label: VENDOR_LABEL[v] || v, tokens: new Array(7).fill(0), total: 0 }; vendorMap.set(v, V); }
        V.tokens[idx] += tot;
        V.total += tot;

        let R = rootMap.get(root.id);
        if (!R) { R = { s: root, tokens: new Array(7).fill(0), total: 0, usd: 0 }; rootMap.set(root.id, R); }
        R.tokens[idx] += tot;
        R.total += tot;
        R.usd += this.sampleUsd(x) || 0;
      }
    }

    const by_workspace = [...wsMap.values()].sort((a, b) => (b.total - a.total) || a.name.localeCompare(b.name));
    const by_vendor = [...vendorMap.values()].sort((a, b) => (b.total - a.total) || a.vendor.localeCompare(b.vendor));
    const top_agents = [...rootMap.values()]
      .filter((r) => !r.s.parent && r.total > 0)
      .sort((a, b) => (b.total - a.total) || ((b.s.last || 0) - (a.s.last || 0)))
      .slice(0, 12)
      .map((r) => ({
        id: r.s.id,
        label: r.s.label,
        workspace: r.s.ws ? r.s.ws.id : '~',
        workspace_name: r.s.ws ? r.s.ws.name : 'Unknown folder',
        tool: r.s.tool,
        model: r.s.model,
        tokens: r.tokens,
        total: r.total,
        cost: r.usd,
      }));

    let quota;
    if (this.demo && this.providers[0] && typeof this.providers[0].quotaHistory === 'function') {
      quota = this.providers[0].quotaHistory(now);
    } else {
      quota = this.quotaHistory.list(now);
    }

    const res = { days, by_workspace, by_vendor, top_agents, quota };
    if (this.demo) res.demo = true;
    return res;
  }

  report(dayOpt, nowOpt) {
    const state = this.collect(nowOpt);
    const now = state.now;
    const { days, bounds } = localDayWindow(now, 7);
    const day = dayOpt == null || dayOpt === '' ? days[days.length - 1] : String(dayOpt);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const dayIdx = days.indexOf(day);
    if (dayIdx < 0) return null;

    const dayStart = bounds[dayIdx], dayEnd = bounds[dayIdx + 1];
    const inDay = (ts) => typeof ts === 'number' && ts >= dayStart && ts < dayEnd;

    const vendorMap = new Map();
    const rootAgg = new Map();
    const getAgg = (root) => {
      let a = rootAgg.get(root.id);
      if (!a) { a = { root, tokens: 0, usd: 0, unpriced: 0, children: 0, activeOnDay: false }; rootAgg.set(root.id, a); }
      return a;
    };

    for (const s of this.byId.values()) {
      const root = rootOf(s, this.byId);
      const agg = getAgg(root);
      if (s.id !== root.id) agg.children++;
      if (inDay(s.last) || inDay(s.started)) agg.activeOnDay = true;
      const list = s.samples ? s.samples.list : [];
      for (const x of list) {
        const ts = x[0], model = x[1], tot = x[2] || 0;
        if (!inDay(ts)) continue;
        agg.activeOnDay = true;
        if (!tot) continue;
        agg.tokens += tot;
        const usd = this.sampleUsd(x);
        if (usd == null) agg.unpriced += tot; else agg.usd += usd;
        const v = vendorOf(model);
        let V = vendorMap.get(v);
        if (!V) { V = { vendor: v, label: VENDOR_LABEL[v] || v, tokens: 0, cost: 0 }; vendorMap.set(v, V); }
        V.tokens += tot; V.cost += usd || 0;
      }
    }

    const wsMap = new Map();
    let totalTokens = 0, totalCost = 0, totalUnpriced = 0, totalAgents = 0, failed = 0, done = 0, active = 0;

    for (const agg of rootAgg.values()) {
      const r = agg.root;
      if (r.parent || !agg.activeOnDay) continue;
      const wsId = r.ws ? r.ws.id : '~';
      const wsName = r.ws ? r.ws.name : 'Unknown folder';
      let w = wsMap.get(wsId);
      if (!w) { w = { id: wsId, name: wsName, tokens: 0, cost: 0, agents: [] }; wsMap.set(wsId, w); }
      const agent = {
        id: r.id,
        label: r.label,
        tool: r.tool,
        model: r.model,
        user: r.user || '',
        state: r.state,
        task: short(r.task || '', 200),
        first: r.started || 0,
        last: r.last || 0,
        tokens: agg.tokens,
        cost: agg.usd,
        unpriced: agg.unpriced,
        children: agg.children,
        why: r.state === 'failed' ? (r.state_why || '') : '',
      };
      w.agents.push(agent);
      w.tokens += agg.tokens; w.cost += agg.usd;
      totalTokens += agg.tokens; totalCost += agg.usd; totalUnpriced += agg.unpriced;
      totalAgents++;
      if (r.state === 'failed') failed++;
      else if (r.state === 'done') done++;
      else active++;
    }

    const workspaces = [...wsMap.values()].map((w) => {
      w.agents.sort((a, b) => (b.tokens - a.tokens) || (b.last - a.last));
      return w;
    }).sort((a, b) => (b.tokens - a.tokens) || (b.agents.length - a.agents.length));

    const by_vendor = [...vendorMap.values()].sort((a, b) => (b.tokens - a.tokens) || a.vendor.localeCompare(b.vendor));
    const totals = { tokens: totalTokens, cost: totalCost, unpriced: totalUnpriced, agents: totalAgents, workspaces: workspaces.length, failed, done, active };
    const markdown = buildReportMarkdown(day, totals, workspaces);

    return { day, totals, by_vendor, workspaces, markdown };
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

function formatLocalDay(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function localDayWindow(now, count) {
  const base = new Date(now);
  const y = base.getFullYear(), m = base.getMonth(), day = base.getDate();
  const days = [], bounds = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(y, m, day - i);
    days.push(formatLocalDay(d));
    bounds.push(d.getTime());
  }
  bounds.push(new Date(y, m, day + 1).getTime());
  return { days, bounds };
}
function dayIndexOf(ts, bounds) {
  if (ts < bounds[0] || ts >= bounds[bounds.length - 1]) return -1;
  for (let i = bounds.length - 2; i >= 0; i--) if (ts >= bounds[i]) return i;
  return -1;
}
function rootOf(s, byId) {
  let cur = s;
  const seen = new Set([cur.id]);
  for (let d = 0; cur.parent && d < 40; d++) {
    const p = byId.get(cur.parent);
    if (!p || seen.has(p.id)) break;
    seen.add(p.id);
    cur = p;
  }
  return cur;
}
function fmtTokens(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.00$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (n >= 1e4) return Math.round(n / 1e3) + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(n));
}
function fmtUsd(n) {
  n = n || 0;
  if (n > 0 && n < 0.01) return '<$0.01';
  if (n >= 1000) return '$' + Math.round(n).toLocaleString('en-US');
  return '$' + n.toFixed(2);
}
function buildReportMarkdown(day, totals, workspaces) {
  const lines = [
    '# Agent Office daily summary, ' + day,
    '',
    'Totals: ' + fmtTokens(totals.tokens) + ' tokens across ' + totals.agents + ' agent' + (totals.agents === 1 ? '' : 's') +
      ' in ' + totals.workspaces + ' workspace' + (totals.workspaces === 1 ? '' : 's') +
      ' (' + totals.active + ' active, ' + totals.done + ' done, ' + totals.failed + ' failed).' +
      (totals.cost > 0 ? ' Estimated cost at API prices: ' + fmtUsd(totals.cost) + (totals.unpriced ? ' plus tokens from models with no known price' : '') + '.' : ''),
  ];
  if (!workspaces.length) {
    lines.push('', 'No agent activity recorded for this day.');
    return lines.join('\n') + '\n';
  }
  for (const w of workspaces) {
    lines.push('', '## ' + w.name, '');
    for (const a of w.agents) {
      const meta = a.model ? a.tool + ', ' + a.model : a.tool;
      const stateTxt = a.state === 'failed' && a.why ? a.state + ' (' + a.why + ')' : a.state;
      let bullet = '- **' + a.label + '** (' + meta + '): ' + stateTxt + ', ' + fmtTokens(a.tokens) + ' tokens' + (a.cost > 0 ? ', ~' + fmtUsd(a.cost) : '') + '.';
      if (a.task) bullet += ' Task: ' + a.task;
      lines.push(bullet);
    }
  }
  return lines.join('\n') + '\n';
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

module.exports = { Collector, VENDOR_LABEL, labelFor, formatLocalDay, fmtTokens, fmtUsd };
