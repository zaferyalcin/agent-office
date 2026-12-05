// Agent Office front end. No framework, no build step. Polls /api/state every 3 s while the tab is visible.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  const POLL_MS = 3000, TRACE_MS = 5000;
  const ACTIVE = new Set(['working', 'idle', 'stalled']);
  const STATE_ORDER = { working: 0, idle: 1, stalled: 2, failed: 3, done: 4 };

  const S = {
    data: null, lastOk: 0, error: false, paused: false, view: 'office',
    hours: +(localStorage.getItem('ao.hours') || 24), showDone: localStorage.getItem('ao.done') === '1',
    q: '', tool: 'all', openRooms: new Set(), sel: null, trace: null, traceFor: null, tab: 'activity',
    lang: localStorage.getItem('ao.lang') || ((navigator.language || '').startsWith('tr') ? 'tr' : 'en'),
  };
  let studio = null, studioLoading = false, pollTimer = null, traceTimer = null;

  // ---------------------------------------------------------------- text and formatting
  function t(key, vars) {
    const d = window.I18N[S.lang] || window.I18N.en;
    let s = d[key] != null ? d[key] : (window.I18N.en[key] != null ? window.I18N.en[key] : key);
    if (vars) for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
    return s;
  }
  const locale = () => (S.lang === 'tr' ? 'tr-TR' : 'en-GB');
  function num(n) {
    n = n || 0;
    if (n >= 1e9) return (n / 1e9).toFixed(2) + ' B';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + ' M';
    if (n >= 1e4) return Math.round(n / 1e3) + ' k';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + ' k';
    return String(Math.round(n));
  }
  function dur(ms) {
    ms = Math.max(0, ms || 0);
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
    if (d) return d + (S.lang === 'tr' ? 'g ' : 'd ') + (h % 24) + (S.lang === 'tr' ? 'sa' : 'h');
    if (h) return h + (S.lang === 'tr' ? 'sa ' : 'h ') + (m % 60) + (S.lang === 'tr' ? 'dk' : 'm');
    if (m) return m + (S.lang === 'tr' ? 'dk' : 'm');
    return s + (S.lang === 'tr' ? 'sn' : 's');
  }
  const now = () => (S.data ? S.data.now + (Date.now() - S.lastOk) : Date.now());
  const ago = (ts) => (ts ? t('insp.ago', { d: dur(now() - ts) }) : '');
  const hhmm = (d) => d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', hour12: false });
  // exact local reset time: "today 23:51", "tomorrow 03:40", or "Thu 10 Dec 23:17"
  function when(ts) {
    const d = new Date(ts), n = new Date(now());
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(n)) / 864e5);
    if (diff === 0) return t('quota.today') + ' ' + hhmm(d);
    if (diff === 1) return t('quota.tomorrow') + ' ' + hhmm(d);
    return d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + hhmm(d);
  }
  function fullTime(ts) { return ts ? new Date(ts).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short', hour12: false }) : ''; }
  // "claude-opus-5-5" -> "Claude Opus 5.5", "gemini-4-neon-high" -> "Gemini 4 Neon High", "gpt-5-codex" -> "GPT-5 Codex"
  function modelName(m) {
    if (!m) return '';
    const parts = String(m).replace(/\[.*\]$/, '').split(/[-_ ]/).filter(Boolean);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (/^\d+$/.test(p) && out.length && /^\d+(\.\d+)?$/.test(out[out.length - 1]) && p.length <= 2 && !/\./.test(out[out.length - 1])) { out[out.length - 1] += '.' + p; continue; }
      if (/^gpt$/i.test(p)) { out.push('GPT'); continue; }
      if (/^o\d/i.test(p) || /^\d{8}$/.test(p)) { out.push(p); continue; }
      out.push(p.charAt(0).toUpperCase() + p.slice(1));
    }
    return out.join(' ').replace(/^GPT (\d)/, 'GPT-$1');
  }
  const vClass = (v) => 'v-' + (['anthropic', 'openai', 'google'].includes(v) ? v : 'other');
  function vendorOfModel(m) {
    m = String(m || '').toLowerCase();
    if (m.includes('claude')) return 'anthropic';
    if (/^(gpt|o\d|codex)/.test(m)) return 'openai';
    if (m.includes('gemini') || /neon|carbon|hydrogen/.test(m)) return 'google';
    return 'other';
  }

  // ---------------------------------------------------------------- data
  async function poll() {
    clearTimeout(pollTimer);
    if (!S.paused && !document.hidden) {
      try {
        const r = await fetch('api/state', { cache: 'no-store' });
        if (!r.ok) throw new Error(r.status);
        S.data = await r.json(); S.lastOk = Date.now(); S.error = false;
        render();
      } catch (e) { S.error = true; renderLive(); }
    }
    pollTimer = setTimeout(poll, POLL_MS);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  setInterval(renderLive, 1000);

  function byId(id) { return S.data && S.data.sessions.find((s) => s.id === id); }
  function visible(s) {
    if (S.tool !== 'all' && s.tool !== S.tool) return false;
    if (S.q) {
      const hay = [s.label, s.name, s.role, s.task, s.tool, s.model, modelName(s.model), s.cwd, s.branch, s.user, s.last_action].join(' ').toLowerCase();
      if (!hay.includes(S.q)) return false;
    }
    return ACTIVE.has(s.state) || s.last >= now() - S.hours * 3600e3;
  }

  // ---------------------------------------------------------------- render
  function render() {
    renderLive(); renderKpis(); renderChips(); renderRooms(); renderSide();
    if (studio) studio.update(S.data);
  }
  function renderLive() {
    const el = $('live');
    el.classList.toggle('off', S.error); el.classList.toggle('paused', S.paused);
    $('liveText').textContent = S.paused ? t('live.paused') : S.error ? t('live.off') : S.lastOk ? t('live.updated', { s: dur(Date.now() - S.lastOk) }) : t('live.connecting');
  }
  function renderKpis() {
    const T = S.data.totals;
    const k = (v, label, cls) => '<div class="kpi' + (cls ? ' ' + cls : '') + '"><b>' + esc(v) + '</b><span>' + esc(label) + '</span></div>';
    setHTML($('kpis'), k(T.working, t('kpi.working')) + k(T.idle, t('kpi.idle')) + k(T.stalled.length, t('kpi.stalled'), T.stalled.length ? 'alert' : '') +
      k(num(T.tokens_today), t('kpi.today')) + k(num(T.rate_per_min), t('kpi.rate')));
  }
  function renderChips() {
    const tools = S.data.providers.filter((p) => p.available && p.sessions);
    if (tools.length < 2) { setHTML($('toolChips'), ''); return; }
    const chip = (id, label, n) => '<button class="chip" data-tool="' + esc(id) + '" aria-pressed="' + (S.tool === id) + '">' + esc(label) + (n != null ? '<span class="n">' + n + '</span>' : '') + '</button>';
    const counts = {};
    for (const s of S.data.sessions) if (ACTIVE.has(s.state)) counts[s.tool] = (counts[s.tool] || 0) + 1;
    setHTML($('toolChips'), chip('all', t('all')) + ' ' + tools.map((p) => chip(p.label, p.label, counts[p.label] || 0)).join(' '));
  }

  function renderRooms() {
    const D = S.data;
    const missing = D.providers.filter((p) => p.error).map((p) => p.label + ': ' + p.error);
    const notice = $('notice'); notice.hidden = !missing.length; notice.textContent = missing.join('  ');
    const sessions = D.sessions.filter(visible);
    const ids = new Set(sessions.map((s) => s.id));
    if (!D.sessions.length) { setHTML($('rooms'), '<div class="empty"><b>' + esc(t('empty.title')) + '</b>' + esc(t('empty.body')) + '</div>'); return; }
    if (!sessions.length) { setHTML($('rooms'), '<div class="empty">' + esc(t('empty.filtered')) + '</div>'); return; }
    const kids = new Map();
    for (const s of sessions) if (s.parent && ids.has(s.parent)) { if (!kids.has(s.parent)) kids.set(s.parent, []); kids.get(s.parent).push(s); }
    const treeActive = (s, d) => ACTIVE.has(s.state) || (d < 20 && (kids.get(s.id) || []).some((k) => treeActive(k, d + 1)));
    const sortFn = (a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || (b.last - a.last);
    let html = '';
    const rooms = D.workspaces.map((w) => {
      const own = sessions.filter((s) => (s.workspace || '~') === w.id);
      const roots = own.filter((s) => !s.parent || !ids.has(s.parent)).sort(sortFn);
      return { w, own, roots, active: roots.filter((r) => treeActive(r, 0)), done: roots.filter((r) => !treeActive(r, 0)) };
    }).filter((r) => r.own.length)
      .sort((a, b) => (b.active.length ? 1 : 0) - (a.active.length ? 1 : 0) || (b.w.last - a.w.last));
    for (const r of rooms) {
      const open = S.showDone || S.openRooms.has(r.w.id) || !!S.q;
      const work = r.own.filter((s) => s.state === 'working').length, stall = r.own.filter((s) => s.state === 'stalled').length;
      const branches = [...new Set(r.own.map((s) => s.branch).filter((b) => b && b !== 'HEAD'))];
      let rows = '';
      const add = (s, depth) => {
        rows += row(s, depth);
        const list = (kids.get(s.id) || []).sort(sortFn);
        for (const k of list) add(k, depth + 1);
      };
      for (const s of r.active) add(s, 0);
      if (open) for (const s of r.done) add(s, 0);
      const counts = [work ? '<span class="w">' + esc(t('room.working', { n: work })) + '</span>' : '', stall ? '<span class="s">' + esc(t('room.stalled', { n: stall })) + '</span>' : '',
        r.own.length === 1 ? t('room.agent') : t('room.agents', { n: r.own.length })].filter(Boolean).join('&ensp;');
      html += '<section class="room" data-room="' + esc(r.w.id) + '"><header class="room-head"><h3>' + esc(r.w.id === '~' ? t('room.unknown') : r.w.name) + '</h3>' +
        '<div class="room-count">' + counts + '</div>' +
        (r.w.path ? '<div class="room-path" title="' + esc(r.w.path) + '">' + esc(r.w.path) + '</div><div></div>' : '') +
        (branches.length ? '<div class="branches">' + branches.slice(0, 8).map((b) => '<span class="branch">' + esc(b) + '</span>').join('') + '</div>' : '') +
        '</header>' + (rows ? '<div class="rows" role="list">' + rows + '</div>' : '') +
        (r.done.length && !S.showDone && !S.q ? '<button class="room-more" data-more="' + esc(r.w.id) + '">' + esc(open ? t('room.less') : t('room.more', { n: r.done.length })) + '</button>' : '') +
        '</section>';
    }
    setHTML($('rooms'), html);
  }
  function row(s, depth) {
    const isSession = s.kind === 'session';
    const title = s.label || (isSession ? (s.task || s.tool) : s.name);
    const second = isSession ? (s.label && s.label !== s.task ? s.task : s.last_action) : s.task;
    const third = isSession && s.label && s.label !== s.task ? s.last_action : (isSession ? '' : s.last_action);
    const beat = s.activity || [];
    const max = Math.max(1, ...beat);
    const ticks = beat.map((v) => '<i' + (v ? ' class="on" style="height:' + (3 + Math.round((v / max) * 17)) + 'px"' : '') + '></i>').join('');
    const running = (s.state === 'done' || s.state === 'failed' ? s.last : now()) - (s.started || s.last);
    const stateTxt = t('state.' + s.state) + (s.state_why ? ': ' + s.state_why : '');
    return '<div class="agent ' + esc(s.state) + (depth ? ' child' : '') + '" role="listitem" tabindex="0" data-id="' + esc(s.id) + '" aria-selected="' + (S.sel === s.id) + '"' + (depth ? ' style="--depth:' + depth + '"' : '') + '>' +
      '<span class="dot ' + esc(s.state) + '" title="' + esc(stateTxt) + '"><span class="sr">' + esc(stateTxt) + '</span></span>' +
      '<div class="who"><div class="task" style="color:var(--ink)"><b>' + esc(title) + '</b>' + (!isSession && s.role && s.role !== s.task ? '<span class="role">' + esc(s.role) + '</span>' : '') + '</div>' +
      (second ? '<div class="task">' + esc(second) + '</div>' : '') + (third ? '<div class="act">' + esc(third) + '</div>' : '') + '</div>' +
      '<div class="tm"><div class="tool">' + esc(s.tool) + (s.client && s.client !== 'cli' ? ' <span style="color:var(--ink-3)">' + esc(s.client) + '</span>' : '') + '</div>' +
      '<div class="model ' + vClass(s.vendor) + '">' + esc(modelName(s.model) || '–') + '</div></div>' +
      '<div class="person" title="' + esc(s.account || '') + '">' + esc(s.user || '–') + '</div>' +
      '<div class="beat ' + vClass(s.vendor) + '" title="' + esc(t('usage.spark')) + '">' + ticks + '</div>' +
      '<div class="num">' + esc(dur(running)) + '<small>' + esc(ago(s.last)) + '</small></div>' +
      '<div class="num tok">' + esc(num(s.tokens_tree ? s.tokens_tree.in + s.tokens_tree.cache + s.tokens_tree.out : 0)) + '<small>token</small></div>' +
      '</div>';
  }

  // ---------------------------------------------------------------- right column
  function renderSide() {
    if (S.sel && byId(S.sel)) return renderInspector();
    S.sel = null;
    const U = S.data.usage;
    let h = '<section class="sect"><h2>' + esc(t('quota.title')) + '<small>' + esc(t('quota.sub')) + '</small></h2>';
    h += S.data.quotas.length ? S.data.quotas.map(quotaCard).join('') : '<div class="card hint">' + esc(t('quota.none')) + '</div>';
    h += '</section><section class="sect"><h2>' + esc(t('usage.title')) + '<small>' + esc(t('usage.sub')) + '</small></h2>';
    h += U.vendors.length ? U.vendors.map(vendorCard).join('') : '<div class="card hint">' + esc(t('usage.none')) + '</div>';
    h += '</section>';
    setHTML($('side'), h);
  }
  function quotaCard(q) {
    const order = { '5h': 0, day: 1, week: 2, other: 3 };
    const wins = [...q.windows].sort((a, b) => (order[a.window] - order[b.window]));
    const vnames = (q.vendors || []).map((v) => ({ anthropic: 'Claude', openai: 'GPT', google: 'Gemini' })[v] || v);
    let h = '<div class="card quota"><h3>' + esc(q.tool + (q.label && q.label !== q.tool ? ': ' + q.label : '')) + '</h3><div class="src">' +
      esc([q.shared && vnames.length > 1 ? t('quota.shared', { v: vnames.join(', ') }) : '', q.checked ? t('quota.checked', { s: dur(now() - q.checked) }) : ''].filter(Boolean).join('. ')) + '</div>';
    let needOptin = false;
    for (const w of wins) {
      const name = w.label || t('quota.' + w.window);
      const pct = w.left_pct;
      h += '<div class="win"><div class="name">' + esc(name) + '</div>';
      if (pct != null) {
        const cls = pct <= 0 ? 'out' : pct < 20 ? 'low' : '';
        h += '<div style="display:grid;grid-template-columns:1fr 70px;gap:10px;align-items:center"><div class="meter"><i class="' + cls + '" style="width:' + Math.max(0, Math.min(100, pct)) + '%"></i></div><div class="pct">' +
          esc(pct <= 0 ? t('quota.reached') : t('quota.left', { p: Math.round(pct) })) + '</div></div>';
      } else h += '<div class="note">' + esc(w.note === 'window not started' ? t('quota.notStarted') : w.note === 'not exposed in local files' ? t('quota.notLocal') : (w.note || '')) + '</div>';
      if (w.resets_at) h += '<div class="reset" title="' + esc(fullTime(w.resets_at)) + '">' + esc(t('quota.resets', { when: when(w.resets_at) })) + ' <em>(' + esc(t('quota.in', { d: dur(w.resets_at - now()) })) + ')</em></div>';
      else if (pct != null) h += '<div class="note">' + esc(t('quota.noReset')) + '</div>';
      else if (w.note === 'window not started') h += '';
      if (w.note === 'not exposed in local files') needOptin = true;
      h += '</div>';
    }
    if (q.error && !needOptin) h += '<div class="hint">' + esc(q.error) + '</div>';
    if (needOptin && q.optin) h += '<div class="hint">' + esc(t('quota.optin')) + '</div>';
    return h + '</div>';
  }
  function vendorCard(V) {
    const max = Math.max(1, ...V.series);
    const spark = V.series.map((v) => '<i style="height:' + (v ? Math.max(2, Math.round((v / max) * 34)) : 1) + 'px;' + (v ? '' : 'opacity:.25') + '"></i>').join('');
    let rows = '<div class="h">' + esc(t('usage.model')) + '</div><div class="h r">' + esc(t('usage.h5')) + '</div><div class="h r">' + esc(t('usage.today')) + '</div>';
    for (const M of V.models.slice(0, 12)) {
      rows += '<div class="m" title="' + esc(M.model) + '"><b>' + esc(modelName(M.model)) + '</b><span>' + esc(t('usage.via', { t: M.tools.join(', ') })) + '</span></div>' +
        '<div class="r">' + esc(num(M.h5)) + '</div><div class="r">' + esc(num(M.today)) + '</div>';
    }
    return '<div class="card"><div class="vhead"><h3 class="' + vClass(V.vendor) + '">' + esc(t('usage.vendor', { v: V.label })) + '</h3><span class="big">' + esc(num(V.today)) + '</span></div>' +
      '<div class="vsub"><span>' + esc(t('usage.spark')) + '</span><span>' + esc(t('usage.week')) + ': ' + esc(num(V.week)) + '</span></div>' +
      '<div class="spark ' + vClass(V.vendor) + '">' + spark + '</div><div class="models">' + rows + '</div></div>';
  }

  // ---------------------------------------------------------------- inspector
  function renderInspector() {
    const s = byId(S.sel);
    const fact = (k, v, title) => v || v === 0 ? '<div><dt>' + esc(t(k)) + '</dt><dd title="' + esc(title || v) + '">' + esc(v) + '</dd></div>' : '';
    const parent = s.parent && byId(s.parent);
    const tok = (x) => x ? num(x.in + x.cache + x.out) : '';
    let h = '<button class="btn" id="back">← ' + esc(t('insp.back')) + '</button>' +
      '<div class="insp-head" style="margin-top:14px"><span class="dot ' + esc(s.state) + '" style="margin-top:8px"></span><h2>' + esc(s.label || s.name) + (s.role ? ' <span style="color:var(--ink-2);font-weight:400">' + esc(s.role) + '</span>' : '') + '</h2></div>' +
      '<div class="insp-state">' + esc(t('state.' + s.state) + (s.state_why ? ': ' + s.state_why : '')) + '</div>' +
      (s.task ? '<div class="insp-task">' + esc(S.trace && S.traceFor === s.id && S.trace.task_full ? S.trace.task_full : s.task) + '</div>' : '') +
      '<dl class="facts">' + fact('insp.tool', s.tool + (s.client && s.client !== 'cli' ? ' (' + s.client + ')' : '')) + fact('insp.model', modelName(s.model), s.model) +
      fact('insp.user', s.user || '', s.account) + fact('insp.branch', s.branch && s.branch !== 'HEAD' ? s.branch : '') +
      fact('insp.folder', s.cwd || '') + fact('insp.parent', parent ? parent.label || parent.name : '') +
      fact('insp.started', fullTime(s.started)) + fact('insp.last', ago(s.last), fullTime(s.last)) + fact('insp.steps', s.steps) +
      fact('insp.tokens', tok(s.tokens)) + (s.children.length ? fact('insp.tokensTree', tok(s.tokens_tree)) + fact('insp.children', s.children.length) : '') + '</dl>';
    const tabs = [['activity', 'insp.activity'], ['files', 'insp.files'], ['result', 'insp.result']];
    h += '<div class="tabs" role="tablist">' + tabs.map(([id, k]) => '<button role="tab" data-tab="' + id + '" aria-selected="' + (S.tab === id) + '">' + esc(t(k)) + '</button>').join('') + '</div>';
    h += '<div id="tabBody">' + tabBody(s) + '</div>';
    setHTML($('side'), h);
  }
  function tabBody(s) {
    const tr = S.traceFor === s.id ? S.trace : null;
    if (!tr) return '<div class="hint">' + esc(t('insp.loading')) + '</div>';
    if (S.tab === 'files') return tr.files && tr.files.length ? '<div class="files">' + tr.files.map((f) => '<div><em>' + esc(f.op) + '</em>' + esc(f.path) + '</div>').join('') + '</div>' : '<div class="hint">' + esc(t('insp.noFiles')) + '</div>';
    if (S.tab === 'result') return tr.result ? '<div class="pre">' + esc(tr.result) + '</div>' : '<div class="hint">' + esc(t('insp.noResult')) + '</div>';
    if (!tr.rows.length) return '<div class="hint">' + esc(t('insp.noRows')) + '</div>';
    const rows = [...tr.rows].reverse().map((r) => {
      const label = r.kind === 'in' ? t('insp.activity') && (S.lang === 'tr' ? 'görev' : 'prompt') : r.tool;
      const tk = r.tout != null ? num((r.tin || 0) + (r.tc || 0)) + ' / ' + num(r.tout) : '';
      return '<div class="row ' + esc(r.err ? 'err' : r.kind) + '"><div class="rh"><b>' + esc(label) + '</b>' + (r.from ? '<span style="color:var(--ink-3)">' + esc(r.from) + '</span>' : '') +
        '<span class="t" title="' + esc(fullTime(r.ts)) + '">' + esc(tk ? tk + '  ' : '') + esc(r.ts ? hhmm(new Date(r.ts)) : '') + (r.dur ? ' · ' + esc(dur(r.dur)) : '') + (r.running ? ' · …' : '') + '</span></div>' +
        (r.arg ? '<div class="arg">' + esc(r.arg) + '</div>' : '') + (r.text ? '<div class="arg">' + esc(r.text) + '</div>' : '') + (r.res ? '<div class="res">' + esc(r.res) + '</div>' : '') + '</div>';
    }).join('');
    return (tr.partial ? '<div class="hint">' + esc(t('insp.partial')) + '</div>' : '') + rows;
  }
  async function loadTrace() {
    clearTimeout(traceTimer);
    const id = S.sel; if (!id) return;
    if (!S.paused && !document.hidden) {
      try {
        const r = await fetch('api/trace/' + encodeURIComponent(id) + '?limit=40', { cache: 'no-store' });
        if (r.ok && S.sel === id) { S.trace = await r.json(); S.traceFor = id; if (S.view === 'office') renderSide(); }
      } catch (e) { /* keep the last trace */ }
    }
    traceTimer = setTimeout(loadTrace, TRACE_MS);
  }
  function select(id) {
    if (S.sel === id) return;
    S.sel = id; S.tab = 'activity';
    if (S.traceFor !== id) { S.trace = null; S.traceFor = null; }
    renderRooms(); renderSide(); loadTrace();
    if (id) $('side').scrollTop = 0;
  }

  // set innerHTML only when it changed, so scroll position and focus survive a refresh
  function setHTML(el, html) {
    if (el._html === html) return;
    const focusId = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.id;
    el.innerHTML = html; el._html = html;
    if (focusId && el.contains(document.activeElement) === false) {
      const f = el.querySelector('[data-id="' + CSS.escape(focusId) + '"]'); if (f) f.focus({ preventScroll: true });
    }
  }

  // ---------------------------------------------------------------- studio (loaded and run only while it is shown)
  async function setView(v) {
    S.view = v;
    $('vOffice').setAttribute('aria-pressed', v === 'office'); $('vStudio').setAttribute('aria-pressed', v === 'studio');
    document.body.classList.toggle('view-studio', v === 'studio');
    if (v === 'studio') {
      if (studio || studioLoading) return;
      studioLoading = true;
      $('studio').innerHTML = '<div class="empty" style="padding:40px">' + esc(t('studio.loading')) + '</div>';
      try {
        const mod = await import('./studio.js');
        if (S.view !== 'studio') { studioLoading = false; return; }
        $('studio').innerHTML = '';
        studio = mod.mount($('studio'), {
          t, modelName, num, dur, now,
          onOpen: (id) => { setView('office'); select(id); },
        });
        if (!studio) $('studio').innerHTML = '<div class="empty" style="padding:40px">' + esc(t('studio.nogl')) + '</div>';
        else if (S.data) studio.update(S.data);
      } catch (e) { console.error(e); $('studio').innerHTML = '<div class="empty" style="padding:40px">' + esc(t('studio.nogl')) + '</div>'; }
      studioLoading = false;
    } else if (studio) { studio.dispose(); studio = null; $('studio').innerHTML = ''; }
  }

  // ---------------------------------------------------------------- events
  function applyStatic() {
    document.documentElement.lang = S.lang;
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
    $('langBtn').textContent = S.lang === 'tr' ? 'EN' : 'TR';
    $('pauseBtn').textContent = S.paused ? t('resume') : t('pause');
    $('hours').value = String(S.hours); $('showDone').checked = S.showDone;
  }
  $('vOffice').onclick = () => setView('office');
  $('vStudio').onclick = () => setView('studio');
  $('pauseBtn').onclick = () => { S.paused = !S.paused; $('pauseBtn').setAttribute('aria-pressed', S.paused); applyStatic(); renderLive(); if (!S.paused) { poll(); loadTrace(); } };
  $('langBtn').onclick = () => { S.lang = S.lang === 'tr' ? 'en' : 'tr'; localStorage.setItem('ao.lang', S.lang); applyStatic(); if (S.data) render(); };
  $('hours').onchange = (e) => { S.hours = +e.target.value; localStorage.setItem('ao.hours', S.hours); renderRooms(); };
  $('showDone').onchange = (e) => { S.showDone = e.target.checked; localStorage.setItem('ao.done', S.showDone ? '1' : '0'); renderRooms(); };
  $('q').oninput = (e) => { S.q = e.target.value.trim().toLowerCase(); renderRooms(); };
  $('toolChips').onclick = (e) => { const b = e.target.closest('[data-tool]'); if (!b) return; S.tool = b.dataset.tool; renderChips(); renderRooms(); };
  $('rooms').onclick = (e) => {
    const more = e.target.closest('[data-more]');
    if (more) { const id = more.dataset.more; if (S.openRooms.has(id)) S.openRooms.delete(id); else S.openRooms.add(id); renderRooms(); return; }
    const a = e.target.closest('.agent'); if (a) select(S.sel === a.dataset.id ? null : a.dataset.id);
  };
  $('rooms').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { const a = e.target.closest('.agent'); if (a) { e.preventDefault(); select(a.dataset.id); } } };
  $('side').onclick = (e) => {
    if (e.target.closest('#back')) { select(null); return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) { S.tab = tab.dataset.tab; renderSide(); }
  };
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.key === '/') { e.preventDefault(); $('q').focus(); }
    else if (e.key === 'Escape') select(null);
    else if (e.key === 'v' || e.key === 'V') setView(S.view === 'office' ? 'studio' : 'office');
    else if ((e.key === 'j' || e.key === 'k') && S.view === 'office') {
      const rows = [...document.querySelectorAll('.agent')]; if (!rows.length) return;
      const i = rows.findIndex((r) => r.dataset.id === S.sel);
      const n = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + (e.key === 'j' ? 1 : -1)))];
      select(n.dataset.id); n.scrollIntoView({ block: 'nearest' }); n.focus({ preventScroll: true });
    }
  });

  applyStatic();
  poll();
})();
