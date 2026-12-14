// Agent Office front end. No framework, no build step. Polls /api/state every 3 s while the tab is visible.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  const POLL_MS = 3000, TRACE_MS = 5000, HISTORY_MS = 60000, REPORT_MS = 60000;
  const ACTIVE = new Set(['working', 'idle', 'stalled']);
  const STATE_ORDER = { working: 0, idle: 1, stalled: 2, failed: 3, done: 4 };
  const CHART_COLORS = ['var(--c-1)', 'var(--c-2)', 'var(--c-3)', 'var(--c-4)', 'var(--c-5)', 'var(--c-6)'];

  function safeGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(key, val) {
    try { localStorage.setItem(key, val); } catch (e) { /* storage blocked */ }
  }
  function savedView() {
    const v = safeGet('ao.view');
    return v === 'office' || v === 'studio' || v === 'reports' ? v : 'office';
  }
  function loadSet(key) {
    try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return new Set(Array.isArray(v) ? v : []); }
    catch (e) { return new Set(); }
  }
  function saveSet(key, set) {
    try { localStorage.setItem(key, JSON.stringify([...set])); } catch (e) { /* storage blocked */ }
  }
  function loadMap(key) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (e) { return {}; }
  }
  function saveMap(key, obj) {
    try { localStorage.setItem(key, JSON.stringify(obj)); } catch (e) { /* storage blocked */ }
  }
  const S = {
    data: null, lastOk: 0, error: false, paused: false, view: savedView(),
    hours: +(safeGet('ao.hours') || 24), showDone: safeGet('ao.done') === '1',
    q: '', tool: 'all', openRooms: new Set(), openRows: new Set(), openKids: new Set(),
    closedRooms: loadSet('ao.closed'), openQuiet: loadSet('ao.open'), closedQuiet: new Set(),
    dismissed: loadMap('ao.dismissed'), dismissedQuotas: loadMap('ao.quotaDismiss'),
    notify: safeGet('ao.notify') === '1',
    sel: null, trace: null, traceFor: null, tab: 'activity',
    lang: (window.LANGS.some((l) => l.id === safeGet('ao.lang')) && safeGet('ao.lang')) || 'en',
    topo: safeGet('ao.topo') !== '0',
    history: null, historyAt: 0, historyErr: false, historyLoading: false,
    report: null, reportDay: '', reportAt: 0, reportErr: false, reportLoading: false,
    reportClosedWs: new Set(),
  };
  function isDismissed(s) {
    if (!s || s.state !== 'failed') return false;
    const ts = S.dismissed[s.id];
    return typeof ts === 'number' && (s.last || 0) <= ts;
  }
  const effState = (s) => (isDismissed(s) ? 'done' : s.state);
  function pruneDismissed() {
    if (!S.data) return;
    let changed = false;
    for (const s of S.data.sessions) {
      if (typeof S.dismissed[s.id] === 'number' && (s.last || 0) > S.dismissed[s.id]) {
        delete S.dismissed[s.id];
        changed = true;
      }
    }
    if (changed) saveMap('ao.dismissed', S.dismissed);
  }
  function dismissSession(id) {
    const s = byId(id);
    if (!s) return;
    S.dismissed[id] = s.last || now();
    saveMap('ao.dismissed', S.dismissed);
    S.openRows.delete(id);
    render();
  }
  function studioData() {
    if (!S.data) return null;
    if (!S.data.sessions.some(isDismissed)) return S.data;
    const sessions = S.data.sessions.map((s) => (isDismissed(s) ? { ...s, state: 'done', ended_badly: true } : s));
    return { ...S.data, sessions };
  }
  let studio = null, studioLoading = false, pollTimer = null, traceTimer = null, reportsTimer = null;
  let prevStates = null, prevLowQuotas = null;
  const notifiedKeys = new Set();
  let demoSimScheduled = false, demoSimDone = false, demoSimTimer = null;
  let copiedTimer = null, repCopied = false;
  let quotaPlotMeta = null;

  // ---------------------------------------------------------------- text and formatting
  function t(key, vars) {
    const d = window.I18N[S.lang] || window.I18N.en;
    let s = d[key] != null ? d[key] : (window.I18N.en[key] != null ? window.I18N.en[key] : key);
    if (vars) for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
    return s;
  }
  const locale = () => (window.LANGS.find((l) => l.id === S.lang) || window.LANGS[0]).locale;
  function num(n) {
    n = n || 0;
    if (n >= 1e9) return (n / 1e9).toFixed(2) + ' B';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + ' M';
    if (n >= 1e4) return Math.round(n / 1e3) + ' k';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + ' k';
    return String(Math.round(n));
  }
  // estimated cost at API list prices, in US dollars
  function money(usd) {
    usd = usd || 0;
    if (usd <= 0) return '$0';
    if (usd < 0.01) return '<$0.01';
    if (usd < 1000) return '$' + usd.toFixed(2);
    return '$' + Math.round(usd).toLocaleString('en-US');
  }
  // text and tooltip for a cost { usd, unpriced, unpriced_models }; empty text when there is nothing to show
  function costView(c) {
    if (!c || (!c.usd && !c.unpriced)) return { text: '', tip: '' };
    const lines = [t('cost.tip')];
    if (c.unpriced) lines.push(t(c.usd ? 'cost.partly' : 'cost.unpriced', { models: (c.unpriced_models || []).join(', ') }));
    return { text: c.usd ? money(c.usd) + (c.unpriced ? '+' : '') : '–', tip: lines.join('\n') };
  }
  function dur(ms) {
    ms = Math.max(0, ms || 0);
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
    const u = (k) => t('unit.' + k);
    if (d) return d + u('d') + ' ' + (h % 24) + u('h');
    if (h) return h + u('h') + ' ' + (m % 60) + u('m');
    if (m) return m + u('m');
    return s + u('s');
  }
  function shortDur(ms) {
    ms = Math.max(0, ms || 0);
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
    const u = (k) => t('unit.' + k);
    if (d) return d + u('d');
    if (h) return h + u('h');
    if (m) return m + u('m');
    return s + u('s');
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
  // past reset time: "07:40" if today, otherwise "Sat 5 Dec 07:40"
  function resetTime(ts) {
    const d = new Date(ts), n = new Date(now());
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    if (day(d) === day(n)) return hhmm(d);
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
        pruneDismissed();
        checkNotifications();
        render();
      } catch (e) { S.error = true; renderLive(); }
    }
    pollTimer = setTimeout(poll, POLL_MS);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      poll();
      if (S.view === 'reports') loadReports();
    }
  });
  setInterval(renderLive, 1000);

  function byId(id) { return S.data && S.data.sessions.find((s) => s.id === id); }
  function visible(s) {
    if (S.tool !== 'all' && s.tool !== S.tool) return false;
    if (S.q) {
      const hay = [s.label, s.name, s.role, s.task, s.tool, s.model, modelName(s.model), s.cwd, s.branch, s.user, s.last_action].join(' ').toLowerCase();
      if (!hay.includes(S.q)) return false;
    }
    return ACTIVE.has(effState(s)) || s.last >= now() - S.hours * 3600e3;
  }

  // ---------------------------------------------------------------- render
  function render() {
    renderLive(); renderKpis(); renderQuotaBanner(); renderUpdateBanner(); renderChips(); renderTopo(); renderRooms(); renderSide();
    if (studio) studio.update(studioData());
    if (S.view === 'reports') renderReports();
  }
  function renderLive() {
    const el = $('live');
    el.classList.toggle('off', S.error); el.classList.toggle('paused', S.paused);
    $('liveText').textContent = S.paused ? t('live.paused') : S.error ? t('live.off') : S.lastOk ? t('live.updated', { s: dur(Date.now() - S.lastOk) }) : t('live.connecting');
  }
  function renderKpis() {
    const T = S.data.totals;
    // short label under the number, the full explanation in the tooltip
    const k = (v, key, cls) => '<div class="kpi' + (cls ? ' ' + cls : '') + '" title="' + esc(t(key + '.tip')) + '"><b>' + esc(v) + '</b><span>' + esc(t(key)) + '</span></div>';
    setHTML($('kpis'), k(T.working, 'kpi.working') + k(T.idle, 'kpi.idle') + k(T.stalled.length, 'kpi.stalled', T.stalled.length ? 'alert' : '') +
      k(num(T.tokens_today), 'kpi.today') + k(money(T.cost_today) + (T.unpriced_today ? '+' : ''), 'kpi.cost') + k(num(T.rate_per_min), 'kpi.rate'));
  }
  function renderChips() {
    const tools = S.data.providers.filter((p) => p.available && p.sessions);
    if (tools.length < 2) { setHTML($('toolChips'), ''); return; }
    const chip = (id, label, n) => '<button class="chip" data-tool="' + esc(id) + '" aria-pressed="' + (S.tool === id) + '">' + esc(label) + (n != null ? '<span class="n">' + n + '</span>' : '') + '</button>';
    const counts = {};
    for (const s of S.data.sessions) if (ACTIVE.has(effState(s))) counts[s.tool] = (counts[s.tool] || 0) + 1;
    setHTML($('toolChips'), chip('all', t('all')) + ' ' + tools.map((p) => chip(p.label, p.label, counts[p.label] || 0)).join(' '));
  }

  function userInitials(name) {
    const clean = String(name || '').split('@')[0].trim();
    const parts = clean.split(/[\s._-]+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length >= 2) return (Array.from(parts[0])[0] + Array.from(parts[parts.length - 1])[0]).toUpperCase();
    return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  }
  function peopleHtml(users) {
    if (!users.length) return '';
    const tip = users.join(', ');
    if (users.length === 1) {
      return '<span class="room-people" title="' + esc(tip) + '">' +
        '<span class="avatar-init" aria-hidden="true">' + esc(userInitials(users[0])) + '</span>' +
        '<span class="person-name">' + esc(users[0]) + '</span></span>';
    }
    const shown = users.slice(0, 4);
    const extra = users.length > 4 ? '<span class="avatar-more">+' + (users.length - 4) + '</span>' : '';
    return '<span class="room-people" title="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
      '<span class="avatar-stack" aria-hidden="true">' +
      shown.map((u) => '<span class="avatar-init">' + esc(userInitials(u)) + '</span>').join('') +
      '</span>' + extra + '</span>';
  }
  function toolAbbr(tool) {
    const l = String(tool || '').toLowerCase();
    if (l.includes('claude')) return 'CC';
    if (l.includes('codex')) return 'CX';
    if (l.includes('gemini')) return 'GC';
    if (l.includes('antigravity') || l.includes('agy')) return 'AG';
    const parts = String(tool || '').trim().split(/[\s_-]+/).filter(Boolean);
    if (parts.length >= 2) return (Array.from(parts[0])[0] + Array.from(parts[1])[0]).toUpperCase();
    return Array.from(String(tool || '?')).slice(0, 2).join('').toUpperCase();
  }
  function vendorStripHtml(own) {
    const order = ['anthropic', 'openai', 'google', 'other'];
    const counts = { anthropic: 0, openai: 0, google: 0, other: 0 };
    for (const s of own) {
      const v = s.vendor || vendorOfModel(s.model);
      counts[order.includes(v) ? v : 'other']++;
    }
    const segs = order.filter((v) => counts[v] > 0)
      .map((v) => '<i class="' + vClass(v) + '" style="flex:' + counts[v] + '"></i>').join('');
    return segs ? '<span class="tile-strip" aria-hidden="true">' + segs + '</span>' : '';
  }
  function toolTagsHtml(own) {
    const seen = new Map();
    for (const s of own) {
      const tool = s.tool || '';
      if (!tool || seen.has(tool)) continue;
      seen.set(tool, s.vendor || vendorOfModel(s.model));
    }
    const list = [...seen.entries()].slice(0, 4);
    if (!list.length) return '';
    return '<span class="tile-tools">' + list.map(([tool, v]) =>
      '<span class="tile-tool ' + vClass(v) + '" title="' + esc(tool) + '">' + esc(toolAbbr(tool)) + '</span>'
    ).join('') + '</span>';
  }
  function sessionTitle(s) {
    return s.label || (s.kind === 'session' ? (s.task || s.tool) : s.name) || s.tool || '';
  }
  function roomAlertReasons(own) {
    const out = [];
    const stalled = own.filter((s) => effState(s) === 'stalled').sort((a, b) => (a.last || 0) - (b.last || 0));
    const failed = own.filter((s) => effState(s) === 'failed').sort((a, b) => (b.last || 0) - (a.last || 0));
    if (stalled.length) {
      const s = stalled[0];
      const perm = /permission/i.test(String(s.last_action || '') + ' ' + String(s.state_why || ''));
      const why = perm ? t('room.why.perm') : t('room.why.quiet', { d: shortDur(Math.max(0, now() - (s.last || s.started || now()))) });
      const who = sessionTitle(s);
      out.push({ cls: 'stalled', text: who ? who + ': ' + why : why, short: why });
    }
    if (failed.length) {
      const s = failed[0];
      const rawWhy = String(s.state_why || '');
      const shortWhy = /abandoned/i.test(rawWhy) ? t('room.why.stopped') : t('room.why.error');
      const why = /^last step failed:/i.test(rawWhy) ? rawWhy : shortWhy;
      const who = sessionTitle(s);
      out.push({ cls: 'failed', text: who ? who + ': ' + why : why, short: shortWhy });
    }
    return out;
  }
  function roomSummaryHtml(c, isQuiet) {
    const parts = [];
    if (c.working) parts.push('<span class="st-w">' + esc(t('room.working', { n: c.working })) + '</span>');
    if (c.idle) parts.push('<span class="st-i">' + esc(t('room.waiting', { n: c.idle })) + '</span>');
    if (c.stalled) parts.push('<span class="st-s">' + esc(t('room.stalled', { n: c.stalled })) + '</span>');
    if (c.failed) parts.push('<span class="st-f">' + esc(t('room.failed', { n: c.failed })) + '</span>');
    if (isQuiet && c.done) parts.push('<span class="st-d">' + esc(t('room.finished', { n: c.done })) + '</span>');
    if (!parts.length) parts.push('<span class="st-d">' + esc(c.total === 1 ? t('room.agent') : t('room.agents', { n: c.total })) + '</span>');
    return parts.join('<span class="room-sep">' + esc(t('list.sep')) + '</span>');
  }
  function roomHeaderHtml(r, kind, expanded, reasons) {
    const name = r.w.id === '~' ? t('room.unknown') : r.w.name;
    const tip = [r.w.path || '', r.branches.length ? t('room.branches') + ': ' + r.branches.join(', ') : ''].filter(Boolean).join('\n');
    const age = r.last ? Math.max(0, now() - r.last) : 0;
    const timeTxt = !r.last ? '' : age < 60e3
      ? (kind === 'quiet' ? t('room.lastActiveNow') : t('room.justNow'))
      : (kind === 'quiet' ? t('room.lastActive', { d: shortDur(age) }) : t('insp.ago', { d: shortDur(age) }));
    const whyHtml = reasons.map((x) => '<span class="room-why ' + x.cls + '">' + mq(esc(x.text)) + '</span>').join('');
    return '<button type="button" class="room-head mqs" data-toggle-room="' + esc(r.w.id) + '" data-room-kind="' + kind + '" aria-expanded="' + expanded + '">' +
      '<span class="room-head-main">' +
        '<span class="room-name"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + mq(esc(name)) + '</span>' +
        '<span class="room-summary">' + roomSummaryHtml(r.counts, kind === 'quiet') + '</span>' +
        whyHtml +
      '</span>' +
      '<span class="room-head-meta">' +
        peopleHtml(r.users) +
        (timeTxt ? '<span class="room-time" title="' + esc(fullTime(r.last)) + '">' + esc(timeTxt) + '</span>' : '') +
        '<span class="room-chev" aria-hidden="true" title="' + esc(t(expanded ? 'room.collapse' : 'room.expand')) + '">' + CHEV + '</span>' +
      '</span>' +
    '</button>';
  }
  function renderQuietTile(r, reasons) {
    const name = r.w.id === '~' ? t('room.unknown') : r.w.name;
    const tip = [r.w.path || '', r.branches.length ? t('room.branches') + ': ' + r.branches.join(', ') : ''].filter(Boolean).join('\n');
    const age = r.last ? Math.max(0, now() - r.last) : 0;
    const lastTxt = !r.last ? '' : age < 60e3 ? t('room.lastActiveNow') : t('room.lastActive', { d: shortDur(age) });
    const countTxt = r.own.length === 1 ? t('room.agent') : t('room.agents', { n: r.own.length });
    const metaTxt = [lastTxt, countTxt].filter(Boolean).join(' · ');
    const latest = [...r.own].sort((a, b) => (b.last || 0) - (a.last || 0)).find((s) => s.task || s.label);
    const taskTxt = latest ? (latest.task || latest.label) : '';
    const failReason = reasons.find((x) => x.cls === 'failed');
    const alertCls = r.counts.failed ? ' has-failed' : '';
    return '<section class="room quiet closed' + alertCls + '" data-room="' + esc(r.w.id) + '" aria-label="' + esc(name) + '">' +
      '<button type="button" class="room-head tile-btn mqs" data-toggle-room="' + esc(r.w.id) + '" data-room-kind="quiet" aria-expanded="false">' +
        vendorStripHtml(r.own) +
        '<span class="tile-body">' +
          '<span class="tile-top">' +
            '<span class="room-name"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + mq(esc(name)) + '</span>' +
            '<span class="room-chev" aria-hidden="true">' + CHEV + '</span>' +
          '</span>' +
          (failReason ? '<span class="tile-alert failed">' + mq(esc(t('room.failed', { n: r.counts.failed }) + ' · ' + failReason.short)) + '</span>' : '') +
          (taskTxt ? '<span class="tile-task">' + mq(esc(taskTxt)) + '</span>' : '') +
          '<span class="tile-foot">' +
            '<span class="tile-meta"' + (r.last ? ' title="' + esc(fullTime(r.last)) + '"' : '') + '>' + esc(metaTxt) + '</span>' +
            toolTagsHtml(r.own) +
          '</span>' +
        '</span>' +
      '</button>' +
    '</section>';
  }
  function renderRoomRows(roots, kids, sortFn) {
    let rows = '';
    const add = (s, depth) => {
      const list = (kids.get(s.id) || []).sort(sortFn);
      const kOpen = S.openKids.has(s.id) || !!S.q;
      rows += row(s, depth, list, kOpen);
      if (kOpen) for (const k of list) add(k, depth + 1);
    };
    for (const s of roots) add(s, 0);
    return rows;
  }

  function renderRooms() {
    const D = S.data;
    const missing = D.providers.filter((p) => p.error).map((p) => p.label + ': ' + p.error);
    const notice = $('notice'); notice.hidden = !missing.length; notice.textContent = missing.join('  ');
    const sessions = D.sessions.filter(visible);
    const ids = new Set(sessions.map((s) => s.id));
    if (!D.sessions.length) {
      setHTML($('rooms'), '<div class="empty"><b>' + esc(t('empty.title')) + '</b><p>' + esc(t('empty.body')) + '</p><p><button class="btn" data-help>' + esc(t('help.btn')) + '</button></p></div>');
      return;
    }
    if (!sessions.length) {
      const canClear = !!S.q || S.tool !== 'all';
      setHTML($('rooms'), '<div class="empty"><b>' + esc(t('empty.filtered')) + '</b><p>' + esc(t('empty.filteredHint')) + '</p>' +
        (canClear ? '<p><button class="btn" data-clear>' + esc(t('empty.clear')) + '</button></p>' : '') + '</div>');
      return;
    }
    const kids = new Map();
    for (const s of sessions) if (s.parent && ids.has(s.parent)) { if (!kids.has(s.parent)) kids.set(s.parent, []); kids.get(s.parent).push(s); }
    const treeActive = (s, d) => ACTIVE.has(effState(s)) || (d < 20 && (kids.get(s.id) || []).some((k) => treeActive(k, d + 1)));
    const treeFailed = (s, d) => effState(s) === 'failed' || (d < 20 && (kids.get(s.id) || []).some((k) => treeFailed(k, d + 1)));
    const sortFn = (a, b) => (STATE_ORDER[effState(a)] - STATE_ORDER[effState(b)]) || (b.last - a.last);
    const roomSort = (a, b) => ((a.w.id === '~' ? 1 : 0) - (b.w.id === '~' ? 1 : 0)) || (b.last - a.last);
    const todayStart = new Date(now()); todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();
    const rooms = D.workspaces.map((w) => {
      const own = sessions.filter((s) => (s.workspace || '~') === w.id);
      const roots = own.filter((s) => !s.parent || !ids.has(s.parent)).sort(sortFn);
      const activeRoots = roots.filter((r) => treeActive(r, 0));
      const failedRoots = roots.filter((r) => !treeActive(r, 0) && treeFailed(r, 0));
      const doneRoots = roots.filter((r) => !treeActive(r, 0) && !treeFailed(r, 0));
      const counts = { working: 0, idle: 0, stalled: 0, failed: 0, done: 0, total: own.length };
      let last = 0;
      for (const s of own) {
        const st = effState(s);
        if (counts[st] != null) counts[st]++;
        if ((s.last || 0) > last) last = s.last;
      }
      if (!last) last = w.last || 0;
      const users = [...new Set(own.map((s) => s.user).filter(Boolean))];
      const branches = [...new Set(own.map((s) => s.branch).filter((b) => b && b !== 'HEAD'))];
      return { w, own, roots, activeRoots, failedRoots, doneRoots, isActive: activeRoots.length > 0, counts, last, users, branches };
    }).filter((r) => r.own.length);
    const activeRooms = rooms.filter((r) => r.isActive).sort(roomSort);
    const quietRooms = rooms.filter((r) => !r.isActive).sort(roomSort);
    let html = '';
    if (activeRooms.length) {
      let cards = '';
      for (const r of activeRooms) {
        const expanded = !!S.q || !S.closedRooms.has(r.w.id);
        const showFinished = S.showDone || S.openRooms.has(r.w.id) || !!S.q;
        const reasons = roomAlertReasons(r.own);
        const alertCls = r.counts.stalled ? ' alarm' : (r.counts.failed ? ' has-failed' : '');
        const visibleRoots = [...r.activeRoots, ...r.failedRoots, ...(showFinished ? r.doneRoots : [])];
        const rows = expanded ? renderRoomRows(visibleRoots, kids, sortFn) : '';
        const doneCount = r.doneRoots.length;
        const allToday = doneCount > 0 && r.doneRoots.every((s) => (s.last || 0) >= todayMs);
        const moreLabel = showFinished
          ? (doneCount === 1 ? t('room.doneHide1') : t('room.doneHide', { n: doneCount }))
          : allToday
            ? (doneCount === 1 ? t('room.doneTodayShow1') : t('room.doneTodayShow', { n: doneCount }))
            : (doneCount === 1 ? t('room.doneShow1') : t('room.doneShow', { n: doneCount }));
        const name = r.w.id === '~' ? t('room.unknown') : r.w.name;
        cards += '<section class="room active ' + (expanded ? 'open' : 'closed') + alertCls + '" data-room="' + esc(r.w.id) + '" aria-label="' + esc(name) + '">' +
          roomHeaderHtml(r, 'active', expanded, reasons) +
          (rows ? '<div class="rows" role="list">' + rows + '</div>' : '') +
          (expanded && doneCount && !S.showDone && !S.q ? '<button class="room-more" type="button" data-more="' + esc(r.w.id) + '">' + esc(moreLabel) + '</button>' : '') +
          '</section>';
      }
      html += '<div class="rooms-group rooms-group-active" role="region" aria-labelledby="grpActive">' +
        '<div class="rooms-group-head"><h3 id="grpActive">' + esc(t('rooms.active')) + '</h3><span class="rooms-group-n">' + activeRooms.length + '</span></div>' +
        '<div class="rooms-active-list">' + cards + '</div></div>';
    }
    if (quietRooms.length) {
      let tiles = '';
      for (const r of quietRooms) {
        const expanded = !!S.q || (S.showDone ? !S.closedQuiet.has(r.w.id) : S.openQuiet.has(r.w.id));
        const reasons = roomAlertReasons(r.own);
        if (!expanded) {
          tiles += renderQuietTile(r, reasons);
        } else {
          const alertCls = r.counts.failed ? ' has-failed' : '';
          const name = r.w.id === '~' ? t('room.unknown') : r.w.name;
          const rows = renderRoomRows(r.roots, kids, sortFn);
          tiles += '<section class="room quiet open expanded' + alertCls + '" data-room="' + esc(r.w.id) + '" aria-label="' + esc(name) + '">' +
            roomHeaderHtml(r, 'quiet', true, reasons) +
            (rows ? '<div class="rows" role="list">' + rows + '</div>' : '') +
            '</section>';
        }
      }
      html += '<div class="rooms-group rooms-group-quiet" role="region" aria-labelledby="grpQuiet">' +
        '<div class="rooms-group-head"><h3 id="grpQuiet">' + esc(t('rooms.quiet')) + '</h3><span class="rooms-group-n">' + quietRooms.length + '</span></div>' +
        '<div class="rooms-quiet-grid">' + tiles + '</div></div>';
    }
    setHTML($('rooms'), html);
  }
  // ---------------------------------------------------------------- topology: one band per workspace, nodes with tool avatars
  const NW = 184, NH = 60, HG = 16, VG = 44, PAD = 14, HEAD = 30;
  function toolGlyph(s, cx, cy) {
    const tool = String(s.tool || '').toLowerCase();
    const kind = tool.includes('claude') ? 'claude'
      : tool.includes('codex') ? 'codex'
      : (tool.includes('antigravity') || tool.includes('agy')) ? 'antigravity'
      : tool.includes('gemini') ? 'gemini'
      : s.vendor === 'anthropic' ? 'claude'
      : s.vendor === 'openai' ? 'codex'
      : s.vendor === 'google' ? 'gemini'
      : 'other';
    if (kind === 'claude') {
      // terminal prompt chevron + cursor
      return '<path d="M' + (cx - 5.5) + ' ' + (cy - 3.5) + 'L' + (cx - 1.5) + ' ' + cy + 'L' + (cx - 5.5) + ' ' + (cy + 3.5) +
        'M' + (cx + 0.5) + ' ' + (cy + 3.5) + 'H' + (cx + 5.5) + '" class="glyph"/>';
    }
    if (kind === 'codex') {
      // geometric code brackets with slash
      return '<path d="M' + (cx - 3) + ' ' + (cy - 4) + 'L' + (cx - 6.5) + ' ' + cy + 'L' + (cx - 3) + ' ' + (cy + 4) +
        'M' + (cx + 3) + ' ' + (cy - 4) + 'L' + (cx + 6.5) + ' ' + cy + 'L' + (cx + 3) + ' ' + (cy + 4) +
        'M' + (cx + 1.2) + ' ' + (cy - 4.5) + 'L' + (cx - 1.2) + ' ' + (cy + 4.5) + '" class="glyph"/>';
    }
    if (kind === 'gemini') {
      // architectural twin pillars
      return '<path d="M' + (cx - 5) + ' ' + (cy - 4.5) + 'H' + (cx + 5) +
        'M' + (cx - 5) + ' ' + (cy + 4.5) + 'H' + (cx + 5) +
        'M' + (cx - 2.2) + ' ' + (cy - 4.5) + 'V' + (cy + 4.5) +
        'M' + (cx + 2.2) + ' ' + (cy - 4.5) + 'V' + (cy + 4.5) + '" class="glyph"/>';
    }
    if (kind === 'antigravity') {
      // upward lift chevron + floating orb above a horizon line
      return '<path d="M' + (cx - 4.5) + ' ' + (cy - 0.5) + 'L' + cx + ' ' + (cy - 5) + 'L' + (cx + 4.5) + ' ' + (cy - 0.5) +
        'M' + (cx - 5) + ' ' + (cy + 5) + 'H' + (cx + 5) + '" class="glyph"/>' +
        '<circle cx="' + cx + '" cy="' + (cy + 1) + '" r="1.4" class="glyph-dot"/>';
    }
    // generic geometric agent node
    return '<path d="M' + cx + ' ' + (cy - 5.5) + 'L' + (cx + 5.5) + ' ' + cy + 'L' + cx + ' ' + (cy + 5.5) + 'L' + (cx - 5.5) + ' ' + cy + 'Z" class="glyph"/>' +
      '<circle cx="' + cx + '" cy="' + cy + '" r="1.4" class="glyph-dot"/>';
  }
  function avatar(s, x, y) {
    // rounded-square vendor tile with geometric tool glyph and corner state badge
    const cx = x + 22, cy = y + NH / 2, bx = cx + 13, by = cy + 13, st = effState(s);
    let badge;
    if (st === 'working') {
      badge = '<circle cx="' + bx + '" cy="' + by + '" r="5" class="badge-cut"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="5.4" class="badge-ring"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="3.3" class="badge-dot"/>';
    } else if (st === 'stalled') {
      badge = '<circle cx="' + bx + '" cy="' + by + '" r="6.3" class="badge-cut"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="5" class="badge-dot"/>' +
        '<path d="M' + bx + ' ' + (by - 2.6) + 'v2.9" class="badge-mark"/>' +
        '<circle cx="' + bx + '" cy="' + (by + 2.3) + '" r="0.85" class="badge-mark-dot"/>';
    } else if (st === 'failed') {
      badge = '<circle cx="' + bx + '" cy="' + by + '" r="6.3" class="badge-cut"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="5" class="badge-dot"/>' +
        '<path d="M' + (bx - 2) + ' ' + (by - 2) + 'l4 4m0-4l-4 4" class="badge-mark"/>';
    } else {
      badge = '<circle cx="' + bx + '" cy="' + by + '" r="4.8" class="badge-cut"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="3.3" class="badge-dot"/>';
    }
    return '<g class="avatar ' + vClass(s.vendor) + '">' +
      '<rect x="' + (cx - 15) + '" y="' + (cy - 15) + '" width="30" height="30" rx="8" class="avatar-tile"/>' +
      toolGlyph(s, cx, cy) + '</g>' + badge;
  }
  function renderTopo() {
    const wrap = $('topoWrap');
    $('topoBtn').textContent = S.topo ? t('topo.hide') : t('topo.show');
    wrap.classList.toggle('closed', !S.topo);
    if (!S.topo) { setHTML($('topo'), ''); return; }
    const D = S.data, W = Math.max(320, $('topo').clientWidth || 800);
    const perRow = Math.max(1, Math.floor((W - PAD * 2 + HG) / (NW + HG)));
    const all = D.sessions.filter(visible);
    const ids = new Set(all.map((s) => s.id));
    const kids = new Map();
    for (const s of all) if (s.parent && ids.has(s.parent)) { if (!kids.has(s.parent)) kids.set(s.parent, []); kids.get(s.parent).push(s); }
    const live = (s, d) => ACTIVE.has(effState(s)) || (d < 20 && (kids.get(s.id) || []).some((k) => live(k, d + 1)));
    let html = '', shown = 0;
    for (const w of D.workspaces) {
      const roots = all.filter((s) => (s.workspace || '~') === w.id && (!s.parent || !ids.has(s.parent)) && live(s, 0))
        .sort((a, b) => (STATE_ORDER[effState(a)] - STATE_ORDER[effState(b)]) || (a.started - b.started));
      if (!roots.length || shown > 48) continue;
      // levels: roots, their children, grandchildren...; each level wraps into rows that fit the width
      const levels = []; let cur = roots; const parentOf = new Map();
      while (cur.length && levels.length < 6) {
        levels.push(cur);
        const next = [];
        for (const p of cur) for (const k of (kids.get(p.id) || []).filter((k) => ACTIVE.has(effState(k)) || Date.now() - k.last < 3600e3).sort((a, b) => a.started - b.started)) { parentOf.set(k.id, p.id); next.push(k); }
        cur = next;
      }
      const pos = new Map(); let y = HEAD;
      for (const lv of levels) {
        for (let i = 0; i < lv.length; i += perRow) {
          const rowItems = lv.slice(i, i + perRow);
          const rowW = rowItems.length * NW + (rowItems.length - 1) * HG;
          let x = Math.max(PAD, (W - rowW) / 2);
          for (const s of rowItems) { pos.set(s.id, { x, y }); x += NW + HG; shown++; }
          y += NH + (i + perRow < lv.length ? 18 : VG);
        }
      }
      const H = y - VG + PAD + 4;
      let edges = '', nodes = '';
      for (const [cid, pid] of parentOf) {
        const a = pos.get(pid), b = pos.get(cid); if (!a || !b) continue;
        const c = byId(cid), cst = effState(c), x1 = a.x + NW / 2, y1 = a.y + NH, x2 = b.x + NW / 2, y2 = b.y, my = (y1 + y2) / 2;
        const d = 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + my + ' ' + x2 + ' ' + my + ' ' + x2 + ' ' + y2;
        const pid2 = 'e' + Math.abs(hashStr(cid));
        edges += '<path id="' + pid2 + '" d="' + d + '" class="edge ' + esc(cst) + '"/>';
        if (cst === 'working') edges += '<circle r="3" class="packet ' + vClass(c.vendor) + '"><animateMotion dur="' + (1.6 + (hashStr(cid) % 10) / 10) + 's" repeatCount="indefinite"><mpath href="#' + pid2 + '"/></animateMotion></circle>';

      }
      for (const [id, p] of pos) {
        const s = byId(id), st = effState(s);
        // names are trimmed to the card by fitSvgText() after render; the full text is in the node's <title>
        const name = String(s.label || s.name || '').slice(0, 80), sub = String(s.role || modelName(s.model) || s.tool || '').slice(0, 80);
        const alert = st === 'stalled' || st === 'failed';
        const tip = name + (sub ? ' · ' + sub : '') + '\n' + t('state.' + st) + (s.state_why ? ': ' + s.state_why : '') + (s.task ? '\n' + String(s.task).slice(0, 300) : '');
        nodes += '<g class="node ' + esc(st) + (S.sel === id ? ' sel' : '') + '" data-id="' + esc(id) + '" tabindex="0" role="button" aria-label="' + esc((s.label || s.name) + ', ' + t('state.' + st)) + '">' +
          '<title>' + esc(tip) + '</title>' +
          '<rect x="' + p.x + '" y="' + p.y + '" width="' + NW + '" height="' + NH + '" rx="12" class="card"/>' + avatar(s, p.x, p.y) +
          '<text x="' + (p.x + 46) + '" y="' + (p.y + 24) + '" class="nname"><tspan data-fit="' + (NW - 46 - (alert ? 22 : 12)) + '" data-full="' + esc(name) + '">' + esc(name) + '</tspan></text>' +
          '<text x="' + (p.x + 46) + '" y="' + (p.y + 41) + '" class="nsub ' + vClass(s.vendor) + '"><tspan data-fit="' + (NW - 46 - 12) + '" data-full="' + esc(sub) + '">' + esc(sub) + '</tspan></text>' +
          (alert ? '<g class="alert"><circle cx="' + (p.x + NW - 6) + '" cy="' + (p.y + 6) + '" r="9"/><text x="' + (p.x + NW - 6) + '" y="' + (p.y + 10.5) + '" text-anchor="middle">!</text></g>' : '') +
          '</g>';
      }
      html += '<svg class="band" viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" role="group" aria-label="' + esc(w.name) + '">' +
        '<rect x="1" y="1" width="' + (W - 2) + '" height="' + (H - 2) + '" rx="14" class="bandbg"/>' +
        '<text x="' + PAD + '" y="20" class="bandname">' + esc(w.id === '~' ? t('room.unknown') : w.name) + '</text>' + edges + nodes + '</svg>';
    }
    if (setHTML($('topo'), html || '<div class="hint" style="padding:6px 2px 4px">' + esc(t('topo.empty')) + '</div>')) fitSvgText($('topo'));
  }
  function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
  // Trim SVG names to the room left on their card, cutting at a clean point (no trailing space or punctuation
  // before the ellipsis). Measured, so wide scripts (CJK) are trimmed correctly too. Skipped while hidden.
  function fitSvgText(root) {
    for (const ts of root.querySelectorAll('tspan[data-fit]')) {
      const max = +ts.getAttribute('data-fit'), full = ts.getAttribute('data-full') || '';
      if (ts.textContent !== full) ts.textContent = full;
      const w = ts.getComputedTextLength();
      if (!w || w <= max) continue;
      const chars = Array.from(full);
      let n = Math.max(1, Math.floor(chars.length * max / w));
      for (;;) {
        ts.textContent = chars.slice(0, n).join('').replace(/[\s.,;:·\-–—_\/\\|]+$/, '') + '…';
        if (n <= 1 || ts.getComputedTextLength() <= max) break;
        n--;
      }
    }
  }

  const CHEV = '<svg class="chev" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const WARN_IC = '<svg class="warn-ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2.2 14.2 13.2H1.8Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.2v3.3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.4" r="0.85" fill="currentColor"/></svg>';
  const FOLDER_IC = '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.7v6.1A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8Z"/></svg>';
  const TERM_IC = '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.6"/><path d="M5 6.5 7.2 8.2 5 9.9M8.5 10h2.5"/></svg>';
  const CLOSE_IC = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/></svg>';
  const PREV_IC = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5 5.5 8 10 12.5"/></svg>';
  const NEXT_IC = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 10.5 8 6 12.5"/></svg>';
  function canOpenSession(s) {
    return !!(S.data && S.data.can_open && s && (s.cwd || (s.workspace && s.workspace !== '~')));
  }
  function openBtnsHtml(s, cls) {
    if (!canOpenSession(s)) return '';
    const fLbl = t('open.folder'), tLbl = t('open.terminal');
    return '<button type="button" class="' + cls + '" data-open-id="' + esc(s.id) + '" data-open-what="folder" aria-label="' + esc(fLbl) + '" title="' + esc(fLbl) + '">' + FOLDER_IC + '</button>' +
      '<button type="button" class="' + cls + '" data-open-id="' + esc(s.id) + '" data-open-what="terminal" aria-label="' + esc(tLbl) + '" title="' + esc(tLbl) + '">' + TERM_IC + '</button>';
  }
  // wrap already-escaped single-line text so fitMarquees() can slide it when it overflows
  const mq = (html) => '<span class="mq">' + html + '</span>';
  function subsPill(list, open) {
    if (!list.length) return '';
    const bad = list.some((k) => { const ks = effState(k); return ks === 'stalled' || ks === 'failed'; });
    const label = list.length === 1 ? t('row.subPlus') : t('row.subsPlus', { n: list.length });
    return '<button class="subs' + (open ? ' open' : '') + (bad ? ' bad' : '') + '" type="button" data-kids="' + esc(list[0].parent) + '" aria-expanded="' + open + '">' +
      esc(label) + '</button>';
  }
  function sameStart(a, b) { const x = String(a || '').replace(/[.…]+$/, '').trim().toLowerCase(); return !!x && String(b || '').trim().toLowerCase().startsWith(x); }
  function detailCell(labelKey, valHtml, title, cls) {
    return '<div class="detail-item"><dt>' + esc(t(labelKey)) + '</dt><dd' +
      (cls ? ' class="' + cls + '"' : '') + (title ? ' title="' + esc(title) + '"' : '') + '>' + valHtml + '</dd></div>';
  }
  function rowDetails(s, stateTxt) {
    const beat = s.activity || [];
    const max = Math.max(1, ...beat);
    const ticks = beat.map((v) => '<i' + (v ? ' class="on" style="height:' + (3 + Math.round((v / max) * 15)) + 'px"' : '') + '></i>').join('');
    const tokSum = (x) => (x ? x.in + x.cache + x.out : 0);
    const treeTok = tokSum(s.tokens_tree), ownTok = tokSum(s.tokens);
    const tokVal = num(treeTok || ownTok);
    const tokTip = s.children && s.children.length && ownTok !== treeTok
      ? t('insp.tokens') + ': ' + num(ownTok) + ' · ' + t('insp.tokensTree') + ': ' + num(treeTok)
      : t('col.tokens.tip');
    const cv = costView(s.cost_tree || s.cost), own = costView(s.cost);
    const costTip = (s.children && s.children.length && own.text !== cv.text ? t('insp.cost') + ': ' + (own.text || '–') + ' · ' + t('insp.costTree') + ': ' + cv.text + '\n' : '') + cv.tip;
    const toolText = s.tool ? s.tool + (s.client && s.client !== 'cli' ? ' (' + s.client + ')' : '') : '';
    const mName = modelName(s.model);
    const branch = s.branch && s.branch !== 'HEAD' ? s.branch : '';
    const grid = '<dl class="details-grid">' +
      detailCell('insp.tool', toolText ? mq(esc(toolText)) : '–', toolText, toolText ? '' : 'muted') +
      detailCell('insp.model', mName ? mq(esc(mName)) : '–', s.model || '', mName ? vClass(s.vendor) : 'muted') +
      detailCell('insp.user', s.user ? mq(esc(s.user)) : '–', s.account || s.user || '', s.user ? '' : 'muted') +
      detailCell('insp.branch', branch ? mq(esc(branch)) : '–', branch, branch ? '' : 'muted') +
      detailCell('insp.folder', s.cwd ? mq(esc(s.cwd)) : '–', s.cwd || '', s.cwd ? '' : 'muted') +
      detailCell('insp.started', s.started ? esc(fullTime(s.started)) : '–', s.last ? t('insp.last') + ': ' + ago(s.last) : '', s.started ? '' : 'muted') +
      detailCell('insp.tokens', esc(tokVal), tokTip, '') +
      detailCell('insp.cost', cv.text ? esc(cv.text) : '–', cv.text ? costTip : '', cv.text ? 'cost' : 'muted') +
      detailCell('col.beat', beat.length ? '<div class="beat ' + vClass(s.vendor) + '" title="' + esc(t('usage.beat')) + '">' + ticks + '</div>' : '–', beat.length ? t('usage.beat') : '', beat.length ? 'detail-beat' : 'muted') +
      '</dl>';
    const st = effState(s);
    const endedBadly = st === 'done' && (s.ended_badly || isDismissed(s));
    const dismissBtn = st === 'failed'
      ? '<button class="btn small dismiss-btn" type="button" data-dismiss="' + esc(s.id) + '" title="' + esc(t('row.dismiss.tip')) + '">' + esc(t('row.dismiss')) + '</button>'
      : '';
    const whyHtml = (s.state_why || st === 'failed')
      ? '<div class="why ' + esc(st) + (endedBadly ? ' ended-badly' : '') + '">' + (endedBadly ? WARN_IC : '') + '<span>' + esc(stateTxt) + '</span>' + dismissBtn + '</div>'
      : '';
    return '<div class="more">' +
      whyHtml +
      (s.task ? '<div class="more-text"><span class="more-lbl">' + esc(t('row.task')) + '</span><div class="task">' + esc(s.task) + '</div></div>' : '') +
      (s.last_action && s.last_action !== s.task ? '<div class="more-text"><span class="more-lbl">' + esc(t('row.lastAction')) + '</span><div class="act">' + esc(s.last_action) + '</div></div>' : '') +
      grid + '</div>';
  }
  function row(s, depth, list, kOpen) {
    list = list || [];
    const st = effState(s);
    const exp = S.openRows.has(s.id);
    const isSession = s.kind === 'session';
    const title = s.label || (isSession ? (s.task || s.tool) : s.name);
    const second = isSession ? (s.label && s.label !== s.task ? s.task : s.last_action) : s.task;
    const third = isSession && s.label && s.label !== s.task ? s.last_action : (isSession ? '' : s.last_action);
    const nowLine = (!sameStart(title, second) && second) || (!sameStart(title, third) && third) || '';
    const running = (st === 'done' || st === 'failed' ? s.last : now()) - (s.started || s.last);
    const quietDur = dur(Math.max(0, now() - (s.last || s.started || now())));
    const stateTxt = t('state.' + st) + (s.state_why ? ': ' + s.state_why : '');
    const alertState = st === 'stalled' || st === 'failed';
    const why = s.state_why ? String(s.state_why).trim() : '';
    const whyHasQuiet = /\b(quiet|silent|no activity|inactive)\b/i.test(why);
    const quietRight = st === 'stalled' && !whyHasQuiet;
    const subText = alertState && why ? why : nowLine;
    const subCls = alertState && why ? ' ' + esc(st) : '';
    const mName = modelName(s.model);
    const timeText = quietRight ? t('row.quietFor', { d: quietDur }) : dur(running);
    const timeTip = quietRight ? (s.started ? t('insp.started') + ': ' + fullTime(s.started) : '') : (ago(s.last) || t('col.running.tip'));
    const cost = costView(s.cost_tree || s.cost);
    return '<div class="agent mqs ' + esc(st) + (depth ? ' child' : '') + (exp ? ' open' : '') + '" role="listitem" tabindex="0" aria-expanded="' + exp + '" data-id="' + esc(s.id) + '" aria-selected="' + (S.sel === s.id) + '"' + (depth ? ' style="--depth:' + depth + '"' : '') + '>' +
      '<span class="mark ' + esc(st) + '" title="' + esc(stateTxt) + '"><span class="sr">' + esc(stateTxt) + '</span></span>' +
      '<div class="who"><div class="agent-head"><b class="agent-name">' + mq(esc(title)) + '</b>' +
      (!isSession && s.role && s.role !== s.task ? '<span class="role">' + esc(s.role) + '</span>' : '') +
      (alertState ? '<span class="state-tag ' + esc(st) + '">' + esc(t('state.' + st)) + '</span>' : '') +
      subsPill(list, kOpen) + '</div>' +
      (!exp && subText ? '<div class="agent-now' + subCls + '">' + mq(esc(subText)) + '</div>' : '') +
      '</div>' +
      '<div class="agent-facts">' +
      (canOpenSession(s) ? '<span class="row-acts">' + openBtnsHtml(s, 'row-act-btn') + '</span>' : '') +
      (mName ? '<span class="fact-model ' + vClass(s.vendor) + '" title="' + esc(s.model) + '">' + mq(esc(mName)) + '</span>' : '') +
      (cost.text ? '<span class="fact-cost" title="' + esc(cost.tip) + '">' + esc(cost.text) + '</span>' : '') +
      '<span class="fact-time' + (quietRight ? ' stalled' : '') + '" title="' + esc(timeTip) + '">' + esc(timeText) + '</span>' +
      '</div>' +
      (exp ? rowDetails(s, stateTxt) : '') +
      '</div>';
  }

  // ---------------------------------------------------------------- right column
  function renderSide() {
    if (S.sel && byId(S.sel)) return renderInspector();
    S.sel = null;
    const U = S.data.usage;
    const head = (key, subKey) => '<h2>' + esc(t(key)) + '</h2><p class="sect-sub">' + esc(t(subKey)) + '</p>';
    let h = '<section class="sect">' + head('quota.title', 'quota.help');
    h += S.data.quotas.length ? S.data.quotas.map(quotaCard).join('') : '<div class="card empty-card">' + esc(t('quota.none')) + '</div>';
    h += '</section><section class="sect">' + head('usage.title', 'usage.help');
    h += U.vendors.length ? U.vendors.map(vendorCard).join('') : '<div class="card empty-card">' + esc(t('usage.none')) + '</div>';
    h += '</section>';
    setHTML($('side'), h);
  }
  function quotaNote(w) {
    if (w.note === 'reset') return w.resets_at ? t('quota.resetWaiting', { time: resetTime(w.resets_at) }) : t('quota.waiting');
    if (w.note === 'window not started') return t('quota.notStarted');
    if (w.note === 'not exposed in local files') return t('quota.notLocal');
    if (w.note === 'checking') return t('quota.checking');
    if (w.note === 'unavailable') return t('quota.unavailable');
    return w.note || '';
  }
  function quotaReason(q) {
    if (!q.error && !q.error_code) return '';
    const rem = q.next_try ? q.next_try - now() : 0;
    if (q.error_code === 'expired') return t('quota.err.expired');
    if (q.error_code === 'no_creds') return t('quota.err.noCreds');
    if (q.error_code === 'rate_limit') return rem >= 1000 ? t('quota.err.rateLimitNext', { d: dur(rem) }) : t('quota.err.rateLimit');
    if (q.error_code === 'server_error' || q.error_code === 'failed') return rem >= 1000 ? t('quota.err.failedNext', { d: dur(rem) }) : (q.error || '');
    return q.error || '';
  }
  function quotaCard(q) {
    const order = { '5h': 0, day: 1, week: 2, other: 3 };
    const wins = [...q.windows].sort((a, b) => (order[a.window] - order[b.window]));
    const vnames = (q.vendors || []).map((v) => ({ anthropic: 'Claude', openai: 'GPT', google: 'Gemini' })[v] || v);
    const stale = !!q.stale;
    const srcParts = [];
    if (q.shared && vnames.length > 1) srcParts.push(esc(t('quota.shared', { v: vnames.join(', ') })));
    if (q.checked) {
      const age = dur(now() - q.checked);
      srcParts.push(stale
        ? '<span class="stale-age" title="' + esc(fullTime(q.checked)) + '">' + esc(t('quota.lastReading', { s: age })) + '</span>'
        : '<span title="' + esc(fullTime(q.checked)) + '">' + esc(t('quota.checked', { s: age })) + '</span>');
    }
    // which account this reading belongs to, so several subscriptions of one tool stay apart
    const acct = q.account || (q.account_id ? '#' + q.account_id : '');
    let h = '<div class="card quota mqs' + (stale ? ' stale' : '') + '"><h3>' + mq(esc(q.tool + (q.label && q.label !== q.tool ? ': ' + q.label : ''))) + '</h3>' +
      (acct ? '<div class="acct" title="' + esc(acct) + '">' + esc(acct) + '</div>' : '') + '<div class="src">' +
      srcParts.join('. ') + '</div>';
    let needOptin = false;
    for (const w of wins) {
      const name = w.label || t('quota.' + w.window);
      const pct = w.left_pct;
      const isLow = !!w.low;
      const isCrit = pct != null && (pct <= 0 || (isLow && pct < 3));
      h += '<div class="win' + (isLow ? ' win-low' : '') + (isCrit ? ' win-crit' : '') + '"><div class="name">' +
        (isLow ? '<span title="' + esc(t('quota.lowBadge')) + '">' + WARN_IC + '</span>' : '') +
        '<span>' + esc(name) + '</span></div>';
      if (pct != null) {
        const cls = isCrit ? 'out' : (isLow || pct < 20) ? 'low' : '';
        h += '<div style="display:grid;grid-template-columns:1fr 70px;gap:10px;align-items:center"><div class="meter"><i class="' + cls + '" style="width:' + Math.max(0, Math.min(100, pct)) + '%"></i></div><div class="pct">' +
          esc(pct <= 0 ? t('quota.reached') : t('quota.left', { p: Math.round(pct) })) + '</div></div>';
      } else {
        const noteTitle = w.note === 'reset' && w.resets_at ? ' title="' + esc(fullTime(w.resets_at)) + '"' : '';
        h += '<div class="note"' + noteTitle + '>' + esc(quotaNote(w)) + '</div>';
      }
      if (w.note === 'reset') {
        // reset time is already shown in the note above
      } else if (w.resets_at) {
        const rem = w.resets_at - now();
        if (rem >= 1000) h += '<div class="reset" title="' + esc(fullTime(w.resets_at)) + '">' + esc(t('quota.resets', { when: when(w.resets_at) })) + ' <em>(' + esc(t('quota.in', { d: dur(rem) })) + ')</em></div>';
        else h += '<div class="reset" title="' + esc(fullTime(w.resets_at)) + '">' + esc(t('quota.resetAt', { time: resetTime(w.resets_at) })) + '</div>';
      } else if (pct != null) h += '<div class="note">' + esc(t('quota.noReset')) + '</div>';
      if (w.note === 'not exposed in local files') needOptin = true;
      h += '</div>';
    }
    const reason = !needOptin ? quotaReason(q) : '';
    if (reason) h += '<div class="hint' + (stale || q.error_code ? ' quota-err' : '') + '">' + esc(reason) + '</div>';
    if (needOptin && q.optin) h += '<div class="hint">' + esc(t('quota.optin')) + '</div>';
    return h + '</div>';
  }
  function vendorCard(V) {
    const max = Math.max(1, ...V.series);
    const spark = V.series.map((v) => '<i style="height:' + (v ? Math.max(2, Math.round((v / max) * 34)) : 1) + 'px;' + (v ? '' : 'opacity:.25') + '"></i>').join('');
    let rows = '<div class="h">' + esc(t('usage.model')) + '</div><div class="h r">' + esc(t('usage.h5')) + '</div><div class="h r">' + esc(t('usage.today')) + '</div>';
    for (const M of V.models.slice(0, 12)) {
      const mTip = M.model + (M.usd_today ? '\n' + t('usage.costToday', { cost: money(M.usd_today) }) : '') + (M.priced === false ? '\n' + t('cost.unpriced', { models: M.model }) : '');
      rows += '<div class="m mqs" title="' + esc(mTip) + '"><b>' + mq(esc(modelName(M.model))) + '</b><span>' + esc(t('usage.via', { t: M.tools.join(', ') })) + '</span></div>' +
        '<div class="r">' + esc(num(M.h5)) + '</div><div class="r">' + esc(num(M.today)) + '</div>';
    }
    return '<div class="card"><div class="vhead mqs"><h3 class="' + vClass(V.vendor) + '">' + mq(esc(t('usage.vendor', { v: V.label }))) + '</h3><span class="big">' + esc(num(V.today)) + '</span></div>' +
      '<div class="vsub"><span>' + esc(t('usage.spark')) + '</span><span>' + esc(t('usage.week')) + ': ' + esc(num(V.week)) + '</span></div>' +
      (V.usd_week ? '<div class="vsub vcost" title="' + esc(t('cost.tip')) + '"><span>' + esc(t('usage.costToday', { cost: money(V.usd_today) })) + '</span><span>' + esc(t('usage.week')) + ': ' + esc(money(V.usd_week)) + '</span></div>' : '') +
      '<div class="spark ' + vClass(V.vendor) + '">' + spark + '</div><div class="models">' + rows + '</div></div>';
  }

  // ---------------------------------------------------------------- inspector
  function renderInspector() {
    const s = byId(S.sel);
    const st = effState(s);
    const endedBadly = st === 'done' && (s.ended_badly || isDismissed(s));
    const fact = (k, v, title) => v || v === 0 ? '<div class="mqs"><dt>' + esc(t(k)) + '</dt><dd title="' + esc(title || v) + '">' + mq(esc(v)) + '</dd></div>' : '';
    const parent = s.parent && byId(s.parent);
    const tok = (x) => x ? num(x.in + x.cache + x.out) : '';
    const dismissBtn = st === 'failed'
      ? '<button class="btn small dismiss-btn" type="button" data-dismiss="' + esc(s.id) + '" title="' + esc(t('row.dismiss.tip')) + '">' + esc(t('row.dismiss')) + '</button>'
      : '';
    let h = '<div class="insp-top"><button class="btn" id="back">← ' + esc(t('insp.back')) + '</button>' +
      (canOpenSession(s) ? '<div class="insp-acts">' + openBtnsHtml(s, 'btn icon') + '</div>' : '') + '</div>' +
      '<div class="insp-head" style="margin-top:14px"><span class="dot ' + esc(st) + '" style="margin-top:8px"></span><h2>' + esc(s.label || s.name) + (s.role ? ' <span style="color:var(--ink-2);font-weight:400">' + esc(s.role) + '</span>' : '') + '</h2></div>' +
      '<div class="insp-state' + (endedBadly ? ' ended-badly' : '') + '">' + (endedBadly ? WARN_IC : '') + '<span>' + esc(t('state.' + st) + (s.state_why ? ': ' + s.state_why : '')) + '</span>' + dismissBtn + '</div>' +
      (s.task ? '<div class="insp-task">' + esc(S.trace && S.traceFor === s.id && S.trace.task_full ? S.trace.task_full : s.task) + '</div>' : '') +
      '<dl class="facts">' + fact('insp.tool', s.tool + (s.client && s.client !== 'cli' ? ' (' + s.client + ')' : '')) + fact('insp.model', modelName(s.model), s.model) +
      fact('insp.user', s.user || '', s.account) + fact('insp.branch', s.branch && s.branch !== 'HEAD' ? s.branch : '') +
      fact('insp.folder', s.cwd || '') + fact('insp.parent', parent ? parent.label || parent.name : '') +
      fact('insp.started', fullTime(s.started)) + fact('insp.last', ago(s.last), fullTime(s.last)) + fact('insp.steps', s.steps) +
      fact('insp.tokens', tok(s.tokens)) + fact('insp.cost', costView(s.cost).text, costView(s.cost).tip) +
      (s.children.length ? fact('insp.tokensTree', tok(s.tokens_tree)) + fact('insp.costTree', costView(s.cost_tree).text, costView(s.cost_tree).tip) + fact('insp.children', s.children.length) : '') + '</dl>';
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
      const label = r.kind === 'in' ? t('row.prompt') : r.tool;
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
    renderTopo(); renderRooms(); renderSide(); loadTrace();
    if (id) $('side').scrollTop = 0;
  }

  // set innerHTML only when it changed, so scroll position and focus survive a refresh; returns true when it did
  function setHTML(el, html) {
    if (el._html === html) return false;
    const ae = document.activeElement, ds = ae && ae.dataset;
    let sel = null;
    if (ds && el.contains(ae)) {
      if (ds.openId && ds.openWhat) sel = '[data-open-id="' + CSS.escape(ds.openId) + '"][data-open-what="' + CSS.escape(ds.openWhat) + '"]';
      else if (ds.id) sel = '[data-id="' + CSS.escape(ds.id) + '"]';
      else if (ds.toggleRoom) sel = '[data-toggle-room="' + CSS.escape(ds.toggleRoom) + '"]';
      else if (ds.more) sel = '[data-more="' + CSS.escape(ds.more) + '"]';
      else if (ds.kids) sel = '[data-kids="' + CSS.escape(ds.kids) + '"]';
      else if (ds.repWs) sel = '[data-rep-ws="' + CSS.escape(ds.repWs) + '"]';
      else if (ds.repAgent) sel = '[data-rep-agent="' + CSS.escape(ds.repAgent) + '"]';
      else if (ds.dayStep) sel = '[data-day-step="' + CSS.escape(ds.dayStep) + '"]';
    }
    el.innerHTML = html; el._html = html;
    if (sel) {
      const f = el.querySelector(sel); if (f) f.focus({ preventScroll: true });
    }
    fitMarquees(el);
    return true;
  }
  // Overflowing single-line text (.mq inside a clipping box): one cheap measure per render, all reads first and
  // then all writes. Marks the box .mq-on with the signed distance (right-to-left text is cut on the left, so it
  // slides the other way) and a duration; CSS animates it only while its row or card is hovered or focused.
  // The full text also goes into the title attribute, which is what reduced-motion users get.
  function fitMarquees(root) {
    const spans = root.querySelectorAll('.mq');
    if (!spans.length) return;
    const found = [];
    for (const s of spans) {
      const box = s.parentElement, over = box.scrollWidth - box.clientWidth;
      if (over > 1) found.push([box, over, s.getBoundingClientRect().left < box.getBoundingClientRect().left - 1 ? 1 : -1, s.textContent]);
      else if (box.classList.contains('mq-on')) found.push([box, 0, 0, '']);
    }
    for (const [box, over, sign, text] of found) {
      box.classList.toggle('mq-on', over > 0);
      if (over > 0) {
        box.style.setProperty('--mq', sign * over + 'px');
        box.style.setProperty('--mq-t', (Math.max(1.2, over / 40) * 2 + 2.4).toFixed(1) + 's');
        if (!box.closest('[title]')) { box.title = text; box.dataset.mqTitle = '1'; }
      } else if (box.dataset.mqTitle) { box.removeAttribute('title'); delete box.dataset.mqTitle; }
    }
  }
  // re-measure after the layout width changes or a view comes back (hidden elements measure as zero)
  function refit() {
    if (S.view === 'office') {
      fitMarquees($('rooms')); fitMarquees($('side')); fitSvgText($('topo'));
    } else if (S.view === 'reports') {
      fitMarquees($('reports')); fitSvgText($('reports'));
    }
  }
  let refitTimer = 0;
  window.addEventListener('resize', () => { clearTimeout(refitTimer); refitTimer = setTimeout(refit, 150); });

  function focusAgent(id) {
    if (!id || !S.data) return;
    if (S.view !== 'office') setView('office');
    if (S.sel === id) { renderSide(); $('side').scrollTop = 0; }
    else select(id);
  }

  // ---------------------------------------------------------------- toasts & desktop notifications
  function showToast(opts) {
    const o = typeof opts === 'string' ? { msg: opts } : (opts || {});
    const host = $('toasts');
    if (!host) return;
    while (host.children.length >= 4) host.firstElementChild.remove();
    const el = document.createElement('div');
    el.className = 'toast' + (o.tone ? ' ' + o.tone : '') + (o.onClick ? ' clickable' : '');
    el.setAttribute('role', 'status');
    const body = document.createElement('div');
    body.className = 'toast-body';
    if (o.title) {
      const b = document.createElement('span');
      b.className = 'toast-title';
      b.textContent = o.title;
      body.appendChild(b);
    }
    if (o.msg) {
      const sp = document.createElement('span');
      sp.className = 'toast-msg';
      sp.textContent = o.msg;
      body.appendChild(sp);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.setAttribute('aria-label', t('studio.close'));
    close.innerHTML = CLOSE_IC;
    let timer = null;
    const remove = () => { clearTimeout(timer); if (el.parentNode) el.remove(); };
    close.onclick = (e) => { e.stopPropagation(); remove(); };
    if (o.onClick) {
      el.tabIndex = 0;
      el.onclick = () => { o.onClick(); remove(); };
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); o.onClick(); remove(); }
        else if (e.key === 'Escape') { e.preventDefault(); remove(); }
      };
    }
    el.appendChild(body);
    el.appendChild(close);
    host.appendChild(el);
    timer = setTimeout(remove, o.duration || 6500);
  }

  function notifPerm() {
    return typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  }
  function notifActive() {
    // in-page toasts still work when the browser blocks system notifications
    return !!S.notify;
  }
  function renderNotifyBtn() {
    const btn = $('notifyBtn');
    if (!btn) return;
    const perm = notifPerm();
    const denied = perm === 'denied';
    const on = !!S.notify;
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('denied', denied);
    btn.setAttribute('aria-label', t('notify.label'));
    btn.title = denied ? t('notify.deniedTip') : on ? t('notify.onTip') : t('notify.offTip');
  }
  function fireNotification(ev) {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const n = new Notification(ev.title, { body: ev.body, tag: ev.tag });
        n.onclick = () => {
          try { window.focus(); } catch (e) { /* ignore */ }
          if (ev.id) focusAgent(ev.id);
          try { n.close(); } catch (e) { /* ignore */ }
        };
      } catch (e) { /* Notification blocked */ }
    }
    if (!document.hidden) {
      showToast({
        title: ev.title,
        msg: ev.body,
        tone: ev.tone || '',
        onClick: ev.id ? () => focusAgent(ev.id) : null,
      });
    }
  }
  function runDemoNotification() {
    if (demoSimDone || !S.data || !S.data.demo || !notifActive()) return;
    demoSimDone = true;
    const s = S.data.sessions.find((x) => !x.parent && effState(x) === 'working') || S.data.sessions[0];
    if (!s) return;
    const w = S.data.workspaces.find((x) => x.id === (s.workspace || '~'));
    const ws = !w || w.id === '~' ? t('room.unknown') : w.name;
    const body = t('notify.bodyWhy', { ws, state: t('state.stalled'), why: t('room.why.perm') });
    fireNotification({ tag: s.id, title: sessionTitle(s), body, id: s.id, tone: 'warn' });
  }
  function checkNotifications() {
    if (!S.data) return;
    const curStates = new Map();
    for (const s of S.data.sessions) curStates.set(s.id, effState(s));
    const lowEntries = lowQuotaEntries();
    const curLow = new Set(lowEntries.map((e) => e.key));
    if (prevStates === null) {
      prevStates = curStates;
      prevLowQuotas = curLow;
      if (S.data.demo && !demoSimScheduled) {
        demoSimScheduled = true;
        demoSimTimer = setTimeout(runDemoNotification, 6000);
      }
      return;
    }
    const events = [];
    const wsNames = new Map(S.data.workspaces.map((w) => [w.id, w.id === '~' ? t('room.unknown') : w.name]));
    for (const s of S.data.sessions) {
      const st = effState(s);
      const prev = prevStates.get(s.id);
      if (prev !== st && (st === 'stalled' || st === 'idle' || st === 'failed')) {
        const nKey = s.id + ':' + st;
        if (!notifiedKeys.has(nKey)) {
          const ws = wsNames.get(s.workspace || '~') || t('room.unknown');
          const why = String(s.state_why || '').trim();
          const body = why
            ? t('notify.bodyWhy', { ws, state: t('state.' + st), why })
            : t('notify.bodyState', { ws, state: t('state.' + st) });
          events.push({
            nKey, tag: s.id, title: sessionTitle(s), body, id: s.id,
            tone: st === 'failed' ? 'failed' : st === 'stalled' ? 'warn' : '',
          });
        }
      }
    }
    for (const e of lowEntries) {
      if (!prevLowQuotas.has(e.key)) {
        const nKey = 'quota:' + e.key + ':' + e.resetsAt;
        if (!notifiedKeys.has(nKey)) {
          events.push({
            nKey, tag: 'quota:' + e.key, title: quotaWinLabel(e.q, e.w),
            body: quotaWarnMessage(e.q, e.w), id: null,
            tone: e.pct != null && e.pct < 3 ? 'failed' : 'warn',
          });
        }
      }
    }
    prevStates = curStates;
    prevLowQuotas = curLow;
    if (!notifActive() || !events.length) return;
    for (const ev of events) notifiedKeys.add(ev.nKey);
    const shown = events.slice(0, 3);
    for (const ev of shown) fireNotification(ev);
    if (events.length > 3) {
      fireNotification({
        tag: 'ao-more', title: 'Agent Office',
        body: t('notify.more', { n: events.length - 3 }), id: null, tone: 'warn',
      });
    }
  }

  // ---------------------------------------------------------------- quota warning banner
  function quotaWinKey(q, w, seen) {
    const base = String(q.id || q.tool || 'quota') + ':' + String(w.window || 'other');
    if (!seen || !seen.has(base)) return base;
    const extra = String(w.label || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (extra && !seen.has(base + ':' + extra)) return base + ':' + extra;
    let n = 2;
    while (seen.has(base + ':' + n)) n++;
    return base + ':' + n;
  }
  function quotaWinLabel(q, w) {
    const winLabel = w.label || t('quota.' + (w.window || 'other'));
    const provLabel = q.tool && q.label && q.label !== q.tool && String(q.id || '').includes(':')
      ? q.tool + ' ' + q.label
      : (q.tool || q.label || q.id || '');
    return (provLabel ? provLabel + ' ' : '') + winLabel;
  }
  function quotaWarnMessage(q, w) {
    const pct = Math.max(0, Math.round(w.left_pct || 0));
    const rem = w.resets_at ? w.resets_at - now() : 0;
    if (w.resets_at && rem >= 1000) {
      return t('quota.warn', {
        label: quotaWinLabel(q, w), p: pct,
        time: resetTime(w.resets_at), in: t('quota.in', { d: dur(rem) }),
      });
    }
    return t('quota.warnNoReset', { label: quotaWinLabel(q, w), p: pct });
  }
  function lowQuotaEntries() {
    if (!S.data || !Array.isArray(S.data.quotas)) return [];
    const out = [];
    for (const q of S.data.quotas) {
      const seen = new Set();
      for (const w of q.windows || []) {
        const key = quotaWinKey(q, w, seen);
        seen.add(key);
        if (w.low && w.left_pct != null) {
          out.push({ key, q, w, resetsAt: w.resets_at || 0, pct: w.left_pct });
        }
      }
    }
    return out;
  }
  function pruneDismissedQuotas(entries) {
    const activeByKey = new Map(entries.map((e) => [e.key, e]));
    let changed = false;
    const tNow = now();
    for (const k of Object.keys(S.dismissedQuotas)) {
      const savedTs = S.dismissedQuotas[k];
      const cur = activeByKey.get(k);
      if (!cur || (savedTs > 0 && (tNow >= savedTs || (cur.resetsAt && cur.resetsAt !== savedTs)))) {
        delete S.dismissedQuotas[k];
        changed = true;
      }
    }
    if (changed) saveMap('ao.quotaDismiss', S.dismissedQuotas);
  }
  function isQuotaDismissed(e) {
    if (!Object.prototype.hasOwnProperty.call(S.dismissedQuotas, e.key)) return false;
    const saved = S.dismissedQuotas[e.key];
    if (e.resetsAt) return saved === e.resetsAt && now() < e.resetsAt;
    return saved === 0;
  }
  function renderQuotaBanner() {
    const el = $('quotaBanner');
    if (!el) return;
    if (!S.data || S.view === 'reports') { el.hidden = true; return; }
    const entries = lowQuotaEntries();
    pruneDismissedQuotas(entries);
    const active = entries.filter((e) => !isQuotaDismissed(e)).sort((a, b) => a.pct - b.pct);
    if (!active.length) { el.hidden = true; return; }
    const top = active[0];
    const crit = top.pct != null && top.pct < 3;
    el.classList.toggle('crit', crit);
    const html = WARN_IC +
      '<span class="qb-text">' + esc(quotaWarnMessage(top.q, top.w)) +
      (active.length > 1 ? '<span class="qb-more">(+' + (active.length - 1) + ')</span>' : '') + '</span>' +
      '<button type="button" class="qb-close" data-dismiss-quota="' + esc(top.key) + '" data-resets-at="' + esc(top.resetsAt) +
      '" aria-label="' + esc(t('quota.dismiss')) + '" title="' + esc(t('quota.dismiss')) + '">' + CLOSE_IC + '</button>';
    setHTML(el, html);
    el.hidden = false;
  }

  // ---------------------------------------------------------------- update notice
  function renderUpdateBanner() {
    const el = $('updateBanner');
    if (!el) return;
    const u = S.data && S.data.update;
    let hidden = '';
    try { hidden = localStorage.getItem('ao.updateDismiss') || ''; } catch (e) { /* ignore */ }
    if (!u || !u.latest || hidden === u.latest) { el.hidden = true; return; }
    const cmd = u.how === 'git' ? 'git pull' : 'npx @zaferyalcin/agent-office@latest';
    const url = typeof u.url === 'string' && /^https:\/\/github\.com\//.test(u.url) ? u.url : '';
    const html = '<span class="ub-text">' + esc(t('update.available', { v: u.latest, cur: u.current })) +
      ' <span class="ub-how">' + esc(t('update.how')) + ' <code>' + esc(cmd) + '</code></span>' +
      (url ? ' <a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(t('update.notes')) + '</a>' : '') + '</span>' +
      '<button type="button" class="qb-close" data-dismiss-update="' + esc(u.latest) + '" aria-label="' + esc(t('update.dismiss')) +
      '" title="' + esc(t('update.dismiss')) + '">' + CLOSE_IC + '</button>';
    setHTML(el, html);
    el.hidden = false;
  }

  // ---------------------------------------------------------------- open folder / terminal
  async function openAgentPath(id, what) {
    if (!id || (what !== 'folder' && what !== 'terminal')) return;
    try {
      const r = await fetch('api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Office': '1' },
        body: JSON.stringify({ id, what }),
      });
      let data = null;
      try { data = await r.json(); } catch (e) { /* non-json */ }
      if (r.ok && data && data.ok) {
        const msg = t(data.demo ? 'open.demo' : 'open.ok', { path: data.path || '' });
        showToast({ msg, tone: data.demo ? '' : 'ok' });
      } else {
        showToast({ msg: t('open.err', { err: (data && data.error) || String(r.status) }), tone: 'failed' });
      }
    } catch (e) {
      showToast({ msg: t('open.err', { err: (e && e.message) || String(e) }), tone: 'failed' });
    }
  }

  // ---------------------------------------------------------------- Reports view (daily summary + weekly SVG charts)
  function parseLocalDay(str) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function formatLocalDayStr(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function localDays7() {
    if (S.history && Array.isArray(S.history.days) && S.history.days.length) return S.history.days;
    const base = new Date(now());
    const out = [];
    for (let i = 6; i >= 0; i--) out.push(formatLocalDayStr(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i)));
    return out;
  }
  function fmtDayShort(str) {
    const d = parseLocalDay(str);
    return d ? d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' }) : str;
  }
  function fmtDayMedium(str) {
    const d = parseLocalDay(str);
    return d ? d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' }) : str;
  }
  function niceMax(v) {
    if (!v || v <= 0) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / exp;
    for (const s of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (f <= s) return s * exp;
    return 10 * exp;
  }
  function vendorColor(vendor, idx) {
    if (vendor === 'anthropic') return 'var(--v-anthropic)';
    if (vendor === 'openai') return 'var(--v-openai)';
    if (vendor === 'google') return 'var(--v-google)';
    if (vendor === 'other') return 'var(--v-other)';
    return CHART_COLORS[(idx || 0) % CHART_COLORS.length];
  }

  async function loadReports(opts) {
    clearTimeout(reportsTimer);
    if (S.view !== 'reports') return;
    opts = opts || {};
    const nowMs = Date.now();
    const allowBg = !S.paused && !document.hidden;
    const needHistory = !S.historyLoading && (!S.history || (allowBg && nowMs - S.historyAt >= HISTORY_MS));
    const days = localDays7();
    const targetDay = (S.reportDay && days.includes(S.reportDay)) ? S.reportDay : days[days.length - 1];
    if (!S.reportDay) S.reportDay = targetDay;
    const needReport = !S.reportLoading && (opts.forceReport || !S.report || S.report.day !== targetDay || (allowBg && nowMs - S.reportAt >= REPORT_MS));

    if (needHistory) {
      S.historyLoading = true;
      fetch('api/history', { cache: 'no-store' })
        .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then((h) => {
          S.history = h; S.historyAt = Date.now(); S.historyErr = false;
          if (h && Array.isArray(h.days) && h.days.length && (!S.reportDay || !h.days.includes(S.reportDay))) {
            S.reportDay = h.days[h.days.length - 1];
          }
        })
        .catch(() => { S.historyErr = true; })
        .finally(() => { S.historyLoading = false; if (S.view === 'reports') renderReports(); });
    }
    if (needReport) {
      S.reportLoading = true;
      const reqDay = targetDay;
      fetch('api/report?day=' + encodeURIComponent(reqDay), { cache: 'no-store' })
        .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then((rep) => {
          if (S.reportDay === reqDay || !S.reportDay) {
            S.report = rep; S.reportDay = rep.day; S.reportAt = Date.now(); S.reportErr = false;
          }
        })
        .catch(() => { if (S.reportDay === reqDay) S.reportErr = true; })
        .finally(() => { S.reportLoading = false; if (S.view === 'reports') renderReports(); });
    }
    if (S.view === 'reports') {
      reportsTimer = setTimeout(() => {
        if (S.view === 'reports' && !S.paused && !document.hidden) loadReports();
      }, REPORT_MS);
    }
  }
  function stepReportDay(delta) {
    const days = localDays7();
    const cur = S.reportDay || (S.report && S.report.day) || days[days.length - 1];
    let idx = days.indexOf(cur);
    if (idx < 0) idx = days.length - 1;
    const next = idx + delta;
    if (next < 0 || next >= days.length) return;
    S.reportDay = days[next];
    repCopied = false;
    clearTimeout(copiedTimer);
    renderReports();
    loadReports({ forceReport: true });
  }
  async function copyReportMarkdown() {
    if (!S.report || !S.report.markdown) return;
    const text = S.report.markdown;
    let ok = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { /* fallback */ }
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (e) { ok = false; }
    }
    if (ok) {
      repCopied = true;
      clearTimeout(copiedTimer);
      renderReports();
      copiedTimer = setTimeout(() => { repCopied = false; if (S.view === 'reports') renderReports(); }, 2000);
    }
  }
  function downloadReportMarkdown() {
    if (!S.report || !S.report.markdown) return;
    const blob = new Blob([S.report.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'agent-office-' + (S.report.day || 'report') + '.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderDailyReport() {
    const days = localDays7();
    const curDay = S.reportDay || (S.report && S.report.day) || days[days.length - 1];
    const idx = Math.max(0, days.indexOf(curDay));
    const isToday = idx === days.length - 1;
    const canPrev = idx > 0;
    const canNext = idx < days.length - 1;
    const R = S.report && S.report.day === curDay ? S.report : null;
    const hasMd = !!(R && R.markdown);

    let h = '<div class="rep-head"><h2>' + esc(t('rep.daily')) + '</h2>' +
      '<div class="rep-controls">' +
        '<div class="rep-day-nav" role="group" aria-label="' + esc(t('rep.dayNav')) + '">' +
          '<button type="button" data-day-step="-1" aria-label="' + esc(t('rep.prevDay')) + '" title="' + esc(t('rep.prevDay')) + '"' + (canPrev ? '' : ' disabled') + '>' + PREV_IC + '</button>' +
          '<span class="rep-day-label" title="' + esc(curDay) + '">' + esc(fmtDayMedium(curDay)) +
            (isToday ? '<span class="rep-today-tag">' + esc(t('rep.today')) + '</span>' : '') + '</span>' +
          '<button type="button" data-day-step="1" aria-label="' + esc(t('rep.nextDay')) + '" title="' + esc(t('rep.nextDay')) + '"' + (canNext ? '' : ' disabled') + '>' + NEXT_IC + '</button>' +
        '</div>' +
        '<div class="rep-export">' +
          '<button type="button" class="btn small' + (repCopied ? ' copied' : '') + '" id="repCopyMd"' + (hasMd ? '' : ' disabled') + '>' + esc(t(repCopied ? 'rep.copied' : 'rep.copyMd')) + '</button>' +
          '<button type="button" class="btn small" id="repDlMd"' + (hasMd ? '' : ' disabled') + '>' + esc(t('rep.downloadMd')) + '</button>' +
        '</div>' +
      '</div></div>';

    if (S.reportErr && !R) {
      return h + '<div class="card empty-card">' + esc(t('rep.error')) + '</div>';
    }
    if (!R) {
      return h + '<div class="card empty-card">' + esc(t('rep.loading')) + '</div>';
    }
    const T = R.totals || { tokens: 0, agents: 0, workspaces: 0, done: 0, failed: 0, active: 0 };
    h += '<div class="rep-summary-strip">' +
      '<p class="rep-summary-line">' + esc(t('rep.totals', { tokens: num(T.tokens), agents: T.agents, projects: T.workspaces })) + '</p>' +
      '<div class="rep-figures">' +
        '<div class="rep-fig"><b>' + esc(num(T.tokens)) + '</b><span>' + esc(t('rep.statTokens')) + '</span></div>' +
        (T.cost ? '<div class="rep-fig" title="' + esc(t('cost.tip')) + '"><b>' + esc(money(T.cost) + (T.unpriced ? '+' : '')) + '</b><span>' + esc(t('rep.statCost')) + '</span></div>' : '') +
        '<div class="rep-fig"><b>' + esc(T.agents) + '</b><span>' + esc(t('rep.statAgents')) + '</span></div>' +
        '<div class="rep-fig"><b>' + esc(T.workspaces) + '</b><span>' + esc(t('rep.statProjects')) + '</span></div>' +
        '<div class="rep-fig done"><b>' + esc(T.done) + '</b><span>' + esc(t('rep.statDone')) + '</span></div>' +
        '<div class="rep-fig' + (T.failed ? ' failed' : '') + '"><b>' + esc(T.failed) + '</b><span>' + esc(t('rep.statFailed')) + '</span></div>' +
      '</div></div>';

    if (!R.workspaces || !R.workspaces.length) {
      return h + '<div class="card empty-card">' + esc(t('rep.noActivity')) + '</div>';
    }

    let wsHtml = '';
    for (const w of R.workspaces) {
      const wsName = w.id === '~' ? t('room.unknown') : w.name;
      const expanded = !S.reportClosedWs.has(w.id);
      const countLbl = w.agents.length === 1 ? t('room.agent') : t('room.agents', { n: w.agents.length });
      let agentsHtml = '';
      if (expanded) {
        for (const a of w.agents) {
          const mName = modelName(a.model);
          const toolModel = mName ? a.tool + ' · ' + mName : a.tool;
          const vCls = vClass(vendorOfModel(a.model));
          const t1 = a.first ? hhmm(new Date(a.first)) : '';
          const t2 = a.last ? hhmm(new Date(a.last)) : '';
          const range = t1 && t2 && t1 !== t2 ? t1 + '–' + t2 : (t2 || t1);
          const rangeTip = [a.first ? fullTime(a.first) : '', a.last && a.last !== a.first ? fullTime(a.last) : ''].filter(Boolean).join(' – ');
          const stateLbl = t('state.' + a.state);
          agentsHtml += '<button type="button" class="rep-agent mqs" data-rep-agent="' + esc(a.id) + '">' +
            '<span class="rep-agent-top">' +
              '<span class="mark ' + esc(a.state) + '" aria-hidden="true"></span>' +
              '<span class="rep-agent-name">' + mq(esc(a.label || a.tool)) + '</span>' +
              '<span class="rep-state-chip ' + esc(a.state) + '">' + esc(stateLbl) + '</span>' +
              '<span class="rep-agent-meta">' +
                '<span class="rep-agent-tool ' + vCls + '" title="' + esc(a.model || a.tool) + '">' + esc(toolModel) + '</span>' +
                '<span class="rep-agent-tok">' + esc(num(a.tokens)) + '</span>' +
                (a.cost ? '<span class="rep-agent-cost" title="' + esc(t('cost.tip')) + '">' + esc(money(a.cost) + (a.unpriced ? '+' : '')) + '</span>' : '') +
                (range ? '<span title="' + esc(rangeTip) + '">' + esc(range) + '</span>' : '') +
              '</span>' +
            '</span>' +
            (a.task ? '<span class="rep-agent-task">' + mq(esc(a.task)) + '</span>' : '') +
            (a.state === 'failed' && a.why ? '<span class="rep-agent-why">' + mq(esc(a.why)) + '</span>' : '') +
          '</button>';
        }
      }
      wsHtml += '<section class="rep-ws ' + (expanded ? 'open' : 'closed') + '">' +
        '<button type="button" class="rep-ws-head" data-rep-ws="' + esc(w.id) + '" aria-expanded="' + expanded + '">' +
          '<span class="rep-ws-title">' +
            '<span class="rep-ws-chev" aria-hidden="true">' + CHEV + '</span>' +
            '<span class="rep-ws-name">' + esc(wsName) + '</span>' +
          '</span>' +
          '<span class="rep-ws-meta"><span>' + esc(countLbl) + '</span><span class="rep-ws-tok">' + esc(num(w.tokens)) + '</span>' + (w.cost ? '<span class="rep-ws-cost">' + esc(money(w.cost)) + '</span>' : '') + '</span>' +
        '</button>' +
        (expanded ? '<div class="rep-agents" role="list">' + agentsHtml + '</div>' : '') +
      '</section>';
    }
    return h + '<div class="rep-ws-list">' + wsHtml + '</div>';
  }

  function svgStackedByProject(H) {
    const days = H.days || [];
    const list = (H.by_workspace || []).filter((w) => w.total > 0);
    if (!days.length || !list.length) return '<p class="rep-empty">' + esc(t('rep.emptyWeek')) + '</p>';
    const series = list.slice(0, 6).map((w, i) => ({
      name: w.id === '~' ? t('room.unknown') : w.name,
      tokens: w.tokens || [],
      total: w.total || 0,
      color: CHART_COLORS[i % CHART_COLORS.length],
    }));
    if (list.length > 6) {
      const otherTok = new Array(days.length).fill(0);
      let otherTot = 0;
      for (const w of list.slice(6)) {
        for (let i = 0; i < days.length; i++) otherTok[i] += (w.tokens && w.tokens[i]) || 0;
        otherTot += w.total || 0;
      }
      if (otherTot > 0) series.push({ name: t('rep.other'), tokens: otherTok, total: otherTot, color: 'var(--c-other)' });
    }
    const dayTotals = days.map((_, i) => series.reduce((acc, s) => acc + (s.tokens[i] || 0), 0));
    const maxY = niceMax(Math.max(...dayTotals, 1));
    const W = 560, Hh = 216, L = 52, R = 12, T = 14, B = 30, pw = W - L - R, ph = Hh - T - B;
    const slotW = pw / days.length;
    const barW = Math.min(42, Math.max(14, slotW * 0.6));
    let svg = '<svg viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="' + esc(t('rep.chartWs')) + '">';
    for (const frac of [0, 0.5, 1]) {
      const y = T + ph * (1 - frac);
      svg += '<line x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R) + '" y2="' + y.toFixed(1) + '" class="ch-grid"/>' +
        '<text x="' + (L - 7) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" class="ch-axis">' + esc(num(maxY * frac)) + '</text>';
    }
    for (let i = 0; i < days.length; i++) {
      const cx = L + slotW * (i + 0.5);
      const bx = cx - barW / 2;
      let yCur = T + ph;
      const dayLbl = fmtDayMedium(days[i]);
      for (let j = 0; j < series.length; j++) {
        const val = series[j].tokens[i] || 0;
        if (!val) continue;
        const bh = Math.max(1.5, (val / maxY) * ph);
        yCur -= bh;
        const tip = series[j].name + '\n' + dayLbl + ': ' + num(val) + '\n' + t('rep.total') + ': ' + num(dayTotals[i]);
        svg += '<rect class="ch-seg" tabindex="0" role="img" aria-label="' + esc(tip.replace(/\n/g, ', ')) + '" data-tip="' + esc(tip) +
          '" x="' + bx.toFixed(1) + '" y="' + yCur.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) +
          '" rx="1.5" fill="' + series[j].color + '"/>';
      }
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (Hh - 10) + '" text-anchor="middle" class="ch-axis">' + esc(fmtDayShort(days[i])) + '</text>';
    }
    svg += '</svg>';
    const leg = '<div class="rep-legend">' + series.map((s) =>
      '<span class="rep-leg-item"><i class="rep-leg-sw" style="background:' + s.color + '"></i>' +
      '<span class="rep-leg-name" title="' + esc(s.name) + '">' + esc(s.name) + '</span>' +
      '<span class="rep-leg-val">' + esc(num(s.total)) + '</span></span>'
    ).join('') + '</div>';
    return '<div class="rep-chart">' + svg + '</div>' + leg;
  }

  function svgTopAgents(H) {
    const items = (H.top_agents || []).filter((a) => a.total > 0).slice(0, 10);
    if (!items.length) return '<p class="rep-empty">' + esc(t('rep.emptyAgents')) + '</p>';
    const maxX = niceMax(Math.max(...items.map((a) => a.total), 1));
    const W = 560, L = 148, R = 56, T = 8, B = 28, rowH = 26, pw = W - L - R;
    const ph = items.length * rowH;
    const Hh = T + ph + B;
    let svg = '<svg viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="' + esc(t('rep.chartAgents')) + '">';
    for (const frac of [0, 0.5, 1]) {
      const x = L + pw * frac;
      svg += '<line x1="' + x.toFixed(1) + '" y1="' + T + '" x2="' + x.toFixed(1) + '" y2="' + (T + ph) + '" class="ch-grid"/>' +
        '<text x="' + x.toFixed(1) + '" y="' + (Hh - 8) + '" text-anchor="middle" class="ch-axis">' + esc(num(maxX * frac)) + '</text>';
    }
    const vendorsSeen = new Map();
    items.forEach((a, idx) => {
      const y = T + idx * rowH;
      const bw = Math.max(2, (a.total / maxX) * pw);
      const v = vendorOfModel(a.model);
      const col = vendorColor(v, idx);
      if (!vendorsSeen.has(v)) vendorsSeen.set(v, col);
      const wsName = a.workspace === '~' ? t('room.unknown') : (a.workspace_name || '');
      const mName = modelName(a.model);
      const tip = (a.label || a.tool) + (wsName ? ' · ' + wsName : '') + '\n' +
        (mName ? a.tool + ' · ' + mName : a.tool) + '\n' + num(a.total) + ' ' + t('row.tokens');
      svg += '<g class="ch-bar-row" tabindex="0" role="button" data-rep-agent="' + esc(a.id) + '" data-tip="' + esc(tip) +
        '" aria-label="' + esc((a.label || a.tool) + ', ' + num(a.total)) + '">' +
        '<text x="' + (L - 8) + '" y="' + (y + 16.5) + '" text-anchor="end" class="ch-label"><tspan data-fit="' + (L - 14) + '" data-full="' + esc(a.label || a.tool) + '">' + esc(a.label || a.tool) + '</tspan></text>' +
        '<rect x="' + L + '" y="' + (y + 5) + '" width="' + bw.toFixed(1) + '" height="15" rx="3" fill="' + col + '"/>' +
        '<text x="' + (L + bw + 6).toFixed(1) + '" y="' + (y + 16.5) + '" class="ch-val">' + esc(num(a.total)) + '</text>' +
      '</g>';
    });
    svg += '</svg>';
    const vLbl = { anthropic: 'Claude', openai: 'GPT', google: 'Gemini', other: t('rep.other') };
    const leg = '<div class="rep-legend">' + [...vendorsSeen.entries()].map(([v, col]) =>
      '<span class="rep-leg-item"><i class="rep-leg-sw" style="background:' + col + '"></i><span class="rep-leg-name">' + esc(vLbl[v] || v) + '</span></span>'
    ).join('') + '</div>';
    return '<div class="rep-chart">' + svg + '</div>' + leg;
  }

  function svgByVendor(H) {
    const days = H.days || [];
    const vendors = (H.by_vendor || []).filter((v) => v.total > 0);
    if (!days.length || !vendors.length) return '<p class="rep-empty">' + esc(t('rep.emptyWeek')) + '</p>';
    let maxVal = 1;
    for (const v of vendors) for (const x of v.tokens || []) if (x > maxVal) maxVal = x;
    const maxY = niceMax(maxVal);
    const W = 560, Hh = 216, L = 52, R = 12, T = 14, B = 30, pw = W - L - R, ph = Hh - T - B;
    const slotW = pw / days.length;
    const grpW = Math.min(54, slotW * 0.74);
    const gap = vendors.length > 1 ? 2 : 0;
    const barW = Math.max(4, (grpW - gap * (vendors.length - 1)) / vendors.length);
    let svg = '<svg viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="' + esc(t('rep.chartVendor')) + '">';
    for (const frac of [0, 0.5, 1]) {
      const y = T + ph * (1 - frac);
      svg += '<line x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R) + '" y2="' + y.toFixed(1) + '" class="ch-grid"/>' +
        '<text x="' + (L - 7) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" class="ch-axis">' + esc(num(maxY * frac)) + '</text>';
    }
    for (let i = 0; i < days.length; i++) {
      const cx = L + slotW * (i + 0.5);
      const startX = cx - grpW / 2;
      const dayLbl = fmtDayMedium(days[i]);
      vendors.forEach((v, j) => {
        const val = (v.tokens && v.tokens[i]) || 0;
        if (!val) return;
        const bh = Math.max(1.5, (val / maxY) * ph);
        const bx = startX + j * (barW + gap);
        const by = T + ph - bh;
        const col = vendorColor(v.vendor, j);
        const tip = v.label + '\n' + dayLbl + ': ' + num(val);
        svg += '<rect class="ch-seg" tabindex="0" role="img" aria-label="' + esc(v.label + ', ' + dayLbl + ': ' + num(val)) + '" data-tip="' + esc(tip) +
          '" x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) +
          '" rx="1.5" fill="' + col + '"/>';
      });
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (Hh - 10) + '" text-anchor="middle" class="ch-axis">' + esc(fmtDayShort(days[i])) + '</text>';
    }
    svg += '</svg>';
    const leg = '<div class="rep-legend">' + vendors.map((v, j) =>
      '<span class="rep-leg-item"><i class="rep-leg-sw" style="background:' + vendorColor(v.vendor, j) + '"></i>' +
      '<span class="rep-leg-name">' + esc(v.label) + '</span>' +
      '<span class="rep-leg-val">' + esc(num(v.total)) + '</span></span>'
    ).join('') + '</div>';
    return '<div class="rep-chart">' + svg + '</div>' + leg;
  }

  function svgQuotaHistory(H) {
    quotaPlotMeta = null;
    const all = (H.quota || []).filter((q) => Array.isArray(q.points) && q.points.length);
    // A week view reads best with the long windows; 5-hour windows reset 30+ times a week and turn into noise.
    // They stay in the Limits panel. Fall back to every window when a tool reports only short ones.
    const longOnly = all.filter((q) => !/:5h$/.test(String(q.key || '')));
    const raw = longOnly.length ? longOnly : all;
    if (!raw.length) return '<p class="rep-empty">' + esc(t('rep.emptyQuota')) + '</p>';
    const days = H.days || localDays7();
    const d0 = parseLocalDay(days[0]);
    let minPt = Infinity, maxPt = -Infinity;
    for (const q of raw) {
      for (const pt of q.points) {
        if (pt[0] < minPt) minPt = pt[0];
        if (pt[0] > maxPt) maxPt = pt[0];
      }
    }
    const tMax = Math.max(S.historyAt || 0, maxPt);
    const tMin = d0 ? Math.min(d0.getTime(), minPt) : Math.min(tMax - 7 * 864e5, minPt);
    const span = Math.max(3600e3, tMax - tMin);
    const warnPct = S.data && typeof S.data.quota_warn_pct === 'number' ? Math.max(0, Math.min(100, S.data.quota_warn_pct)) : 10;
    const W = 560, Hh = 220, L = 44, R = 14, T = 14, B = 30, pw = W - L - R, ph = Hh - T - B;
    const xOf = (ts) => L + Math.max(0, Math.min(1, (ts - tMin) / span)) * pw;
    const yOf = (pct) => T + (1 - Math.max(0, Math.min(100, pct)) / 100) * ph;

    let svg = '<svg viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="' + esc(t('rep.chartQuota')) + '">';
    for (const p of [0, 50, 100]) {
      const y = yOf(p);
      svg += '<line x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (W - R) + '" y2="' + y.toFixed(1) + '" class="ch-grid"/>' +
        '<text x="' + (L - 7) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" class="ch-axis">' + p + '%</text>';
    }
    // day ticks along bottom
    for (let i = 0; i < days.length; i++) {
      const dd = parseLocalDay(days[i]);
      if (!dd) continue;
      const x = xOf(dd.getTime() + 12 * 3600e3);
      svg += '<text x="' + x.toFixed(1) + '" y="' + (Hh - 10) + '" text-anchor="middle" class="ch-axis">' + esc(fmtDayShort(days[i])) + '</text>';
    }
    // warning threshold dashed line
    const yWarn = yOf(warnPct);
    svg += '<line x1="' + L + '" y1="' + yWarn.toFixed(1) + '" x2="' + (W - R) + '" y2="' + yWarn.toFixed(1) + '" class="ch-warn-line"/>' +
      '<text x="' + (W - R) + '" y="' + Math.max(T + 10, yWarn - 4).toFixed(1) + '" text-anchor="end" class="ch-warn-lbl">' + esc(t('rep.warnLine', { p: warnPct })) + '</text>';

    const seriesMeta = [];
    let paths = '', dots = '';
    raw.forEach((q, idx) => {
      const col = CHART_COLORS[idx % CHART_COLORS.length];
      const dash = idx >= CHART_COLORS.length ? ' stroke-dasharray="5 3"' : '';
      const pts = [...q.points].sort((a, b) => a[0] - b[0]);
      seriesMeta.push({ label: q.label || q.key, color: col, points: pts });
      let d = 'M' + xOf(pts[0][0]).toFixed(1) + ' ' + yOf(pts[0][1]).toFixed(1);
      for (let k = 1; k < pts.length; k++) {
        d += ' H' + xOf(pts[k][0]).toFixed(1) + ' V' + yOf(pts[k][1]).toFixed(1);
      }
      paths += '<path d="' + d + '" class="ch-step" stroke="' + col + '"' + dash + '/>';
      // expose keyboard-focusable anchor points (latest + lowest point if distinct)
      const last = pts[pts.length - 1];
      let lowPt = pts[0];
      for (const p of pts) if (p[1] < lowPt[1]) lowPt = p;
      const keyPts = lowPt[0] !== last[0] ? [lowPt, last] : [last];
      for (const p of keyPts) {
        const tip = (q.label || q.key) + '\n' + fullTime(p[0]) + ': ' + Math.round(p[1]) + '%';
        dots += '<circle class="ch-pt" tabindex="0" role="img" aria-label="' + esc(tip.replace(/\n/g, ', ')) + '" data-tip="' + esc(tip) +
          '" cx="' + xOf(p[0]).toFixed(1) + '" cy="' + yOf(p[1]).toFixed(1) + '" r="3.2" fill="' + col + '"/>';
      }
    });
    quotaPlotMeta = { tMin, tMax, span, L, T, pw, ph, W, Hh, series: seriesMeta };
    svg += paths +
      '<line id="chQuotaCursor" class="ch-cursor" x1="0" y1="' + T + '" x2="0" y2="' + (T + ph) + '" visibility="hidden"/>' +
      '<rect class="ch-hit" data-quota-plot="1" x="' + L + '" y="' + T + '" width="' + pw + '" height="' + ph + '"/>' +
      dots + '</svg>';

    const leg = '<div class="rep-legend">' + seriesMeta.map((s) => {
      const last = s.points[s.points.length - 1];
      return '<span class="rep-leg-item"><i class="rep-leg-line" style="background:' + s.color + '"></i>' +
        '<span class="rep-leg-name" title="' + esc(s.label) + '">' + esc(s.label) + '</span>' +
        '<span class="rep-leg-val">' + Math.round(last[1]) + '%</span></span>';
    }).join('') + '</div>';
    return '<div class="rep-chart">' + svg + '</div>' + leg;
  }

  function renderWeeklyCharts() {
    let h = '<div class="rep-head"><h2>' + esc(t('rep.weekly')) + '</h2></div>';
    if (S.historyErr && !S.history) {
      return h + '<div class="card empty-card">' + esc(t('rep.error')) + '</div>';
    }
    if (!S.history) {
      return h + '<div class="card empty-card">' + esc(t('rep.loading')) + '</div>';
    }
    const H = S.history;
    const card = (titleKey, body) => '<section class="rep-chart-card"><h3>' + esc(t(titleKey)) + '</h3>' + body + '</section>';
    h += '<div class="rep-charts">' +
      card('rep.chartWs', svgStackedByProject(H)) +
      card('rep.chartAgents', svgTopAgents(H)) +
      card('rep.chartVendor', svgByVendor(H)) +
      card('rep.chartQuota', svgQuotaHistory(H)) +
    '</div>';
    return h;
  }

  function renderReports() {
    const el = $('reports');
    if (!el || S.view !== 'reports') return;
    const html = '<div class="reports-grid">' +
      '<div class="rep-col rep-col-daily">' + renderDailyReport() + '</div>' +
      '<div class="rep-col rep-col-weekly">' + renderWeeklyCharts() + '</div>' +
    '</div>';
    if (setHTML(el, html)) fitSvgText(el);
  }

  function showChartTip(text, x, y) {
    const tip = $('chartTip');
    if (!tip || !text) return;
    tip.textContent = text;
    tip.hidden = false;
    const pad = 12;
    const r = tip.getBoundingClientRect();
    let left = x + pad;
    let top = y - r.height - pad;
    if (left + r.width > window.innerWidth - 8) left = Math.max(8, x - r.width - pad);
    if (top < 8) top = Math.min(window.innerHeight - r.height - 8, y + pad);
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }
  function hideChartTip() {
    const tip = $('chartTip');
    if (tip) tip.hidden = true;
    const cur = $('chQuotaCursor');
    if (cur) cur.setAttribute('visibility', 'hidden');
  }
  function updateQuotaHover(e, rectEl) {
    if (!quotaPlotMeta) return;
    const svg = rectEl.ownerSVGElement;
    if (!svg) return;
    const box = svg.getBoundingClientRect();
    if (!box.width) return;
    const svgX = ((e.clientX - box.left) / box.width) * quotaPlotMeta.W;
    const frac = Math.max(0, Math.min(1, (svgX - quotaPlotMeta.L) / quotaPlotMeta.pw));
    const ts = quotaPlotMeta.tMin + frac * quotaPlotMeta.span;
    const cur = $('chQuotaCursor');
    if (cur) {
      const cx = (quotaPlotMeta.L + frac * quotaPlotMeta.pw).toFixed(1);
      cur.setAttribute('x1', cx);
      cur.setAttribute('x2', cx);
      cur.setAttribute('visibility', 'visible');
    }
    const lines = [fullTime(ts)];
    for (const s of quotaPlotMeta.series) {
      let chosen = null;
      for (let i = s.points.length - 1; i >= 0; i--) {
        if (s.points[i][0] <= ts) { chosen = s.points[i]; break; }
      }
      if (!chosen && s.points.length && s.points[0][0] - ts < 3600e3) chosen = s.points[0];
      if (chosen) lines.push(s.label + ': ' + Math.round(chosen[1]) + '%');
    }
    showChartTip(lines.join('\n'), e.clientX, e.clientY);
  }

  // ---------------------------------------------------------------- views (studio loaded only while shown)
  async function setView(v) {
    if (v !== 'office' && v !== 'studio' && v !== 'reports') v = 'office';
    S.view = v;
    safeSet('ao.view', v);
    $('vOffice').setAttribute('aria-pressed', String(v === 'office'));
    $('vStudio').setAttribute('aria-pressed', String(v === 'studio'));
    $('vReports').setAttribute('aria-pressed', String(v === 'reports'));
    document.body.classList.toggle('view-studio', v === 'studio');
    document.body.classList.toggle('view-reports', v === 'reports');
    $('reports').hidden = v !== 'reports';
    hideChartTip();
    renderQuotaBanner(); renderUpdateBanner();
    if (v !== 'reports') clearTimeout(reportsTimer);
    if (v === 'office') refit();
    if (v === 'reports') {
      renderReports();
      loadReports();
      refit();
    }
    if (v === 'studio') {
      if (studio || studioLoading) return;
      studioLoading = true;
      $('studio').innerHTML = '<div class="empty" style="padding:40px">' + esc(t('studio.loading')) + '</div>';
      try {
        const mod = await import('./studio.js');
        if (S.view !== 'studio') { studioLoading = false; return; }
        $('studio').innerHTML = '';
        studio = mod.mount($('studio'), {
          t, modelName, num, dur, now, costView,
          onOpen: (id) => { focusAgent(id); },
        });
        if (!studio) $('studio').innerHTML = '<div class="empty" style="padding:40px">' + esc(t('studio.nogl')) + '</div>';
        else if (S.data) studio.update(studioData());
      } catch (e) { console.error(e); $('studio').innerHTML = '<div class="empty" style="padding:40px">' + esc(t('studio.nogl')) + '</div>'; }
      studioLoading = false;
    } else if (studio) { studio.dispose(); studio = null; $('studio').innerHTML = ''; }
  }

  // ---------------------------------------------------------------- events
  function applyStatic() {
    document.documentElement.lang = S.lang;
    document.documentElement.dir = (window.LANGS.find((l) => l.id === S.lang) || {}).dir || 'ltr';
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
    const label = (id, key, tipKey) => { $(id).setAttribute('aria-label', t(key)); $(id).title = t(tipKey || key); };
    label('langBtn', 'lang.label'); label('themeBtn', 'theme.label', 'theme.tip'); label('helpBtn', 'help.btn'); label('helpClose', 'studio.close');
    $('reports').setAttribute('aria-label', t('rep.title'));
    renderNotifyBtn();
    $('langMenu').innerHTML = window.LANGS.map((l) => '<button role="menuitemradio" aria-checked="' + (l.id === S.lang) + '" data-lang="' + l.id + '" lang="' + l.id + '">' + esc(l.name) + '</button>').join('');
    $('pauseBtn').textContent = S.paused ? t('resume') : t('pause');
    $('hours').value = String(S.hours); $('showDone').checked = S.showDone;
  }
  $('vOffice').onclick = () => setView('office');
  $('vStudio').onclick = () => setView('studio');
  $('vReports').onclick = () => setView('reports');

  $('notifyBtn').onclick = async () => {
    const perm = notifPerm();
    if (perm === 'denied') {
      renderNotifyBtn();
      showToast({ msg: t('notify.deniedTip'), tone: 'warn' });
      return;
    }
    if (S.notify) {
      S.notify = false;
      safeSet('ao.notify', '0');
      renderNotifyBtn();
      return;
    }
    if (perm === 'default' && typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
      try {
        const res = await Notification.requestPermission();
        if (res === 'granted') {
          S.notify = true;
          safeSet('ao.notify', '1');
        } else {
          S.notify = false;
          safeSet('ao.notify', '0');
          if (res === 'denied') showToast({ msg: t('notify.deniedTip'), tone: 'warn' });
        }
      } catch (e) {
        S.notify = false;
        safeSet('ao.notify', '0');
      }
    } else {
      S.notify = true;
      safeSet('ao.notify', '1');
    }
    renderNotifyBtn();
  };

  $('updateBanner').onclick = (e) => {
    const btn = e.target.closest('[data-dismiss-update]');
    if (!btn) return;
    try { localStorage.setItem('ao.updateDismiss', btn.dataset.dismissUpdate); } catch (err) { /* ignore */ }
    $('updateBanner').hidden = true;
  };
  $('quotaBanner').onclick = (e) => {
    const btn = e.target.closest('[data-dismiss-quota]');
    if (!btn) return;
    S.dismissedQuotas[btn.dataset.dismissQuota] = Number(btn.dataset.resetsAt) || 0;
    saveMap('ao.quotaDismiss', S.dismissedQuotas);
    renderQuotaBanner(); renderUpdateBanner();
  };

  // theme: follows the system until the person picks one, then the choice is kept in localStorage
  const lightQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function savedTheme() { const v = safeGet('ao.theme'); return v === 'day' || v === 'night' ? v : null; }
  function applyTheme() {
    const th = savedTheme() || (lightQuery && lightQuery.matches ? 'day' : 'night');
    document.documentElement.setAttribute('data-theme', th);
    $('themeBtn').setAttribute('aria-pressed', String(th === 'day'));
  }
  if (lightQuery) {
    const onScheme = () => { if (!savedTheme()) applyTheme(); };
    if (lightQuery.addEventListener) lightQuery.addEventListener('change', onScheme); else if (lightQuery.addListener) lightQuery.addListener(onScheme);
  }
  $('themeBtn').onclick = () => { safeSet('ao.theme', document.documentElement.getAttribute('data-theme') === 'day' ? 'night' : 'day'); applyTheme(); };

  // "How it works": a modal <dialog>. showModal() makes the page behind it inert and Esc closes it natively;
  // the keydown handler keeps Tab inside the dialog and covers browsers without showModal().
  const help = $('help');
  let helpOpener = null;
  function openHelp() {
    if (help.open) return;
    helpOpener = document.activeElement;
    if (typeof help.showModal === 'function') help.showModal(); else help.setAttribute('open', '');
    $('helpClose').focus();
  }
  // focus goes back to whatever opened the dialog (header button or the empty-state button)
  function restoreFocus() { (helpOpener && document.contains(helpOpener) ? helpOpener : $('helpBtn')).focus(); helpOpener = null; }
  function closeHelp() {
    if (!help.open) return;
    if (typeof help.close === 'function') help.close(); else { help.removeAttribute('open'); restoreFocus(); }
  }
  $('helpBtn').onclick = openHelp;
  $('helpClose').onclick = closeHelp;
  help.addEventListener('close', restoreFocus);
  help.addEventListener('click', (e) => { if (e.target === help) closeHelp(); });
  help.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeHelp(); return; }
    if (e.key !== 'Tab') return;
    const items = [...help.querySelectorAll('button, [href], input, select, [tabindex]:not([tabindex="-1"])')];
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  $('pauseBtn').onclick = () => {
    S.paused = !S.paused; $('pauseBtn').setAttribute('aria-pressed', S.paused); applyStatic(); renderLive();
    if (!S.paused) { poll(); loadTrace(); if (S.view === 'reports') loadReports(); }
  };
  const langMenu = (open) => { $('langMenu').hidden = !open; $('langBtn').setAttribute('aria-expanded', open); if (open) { const c = $('langMenu').querySelector('[aria-checked="true"]'); if (c) c.focus(); } };
  $('langBtn').onclick = (e) => { e.stopPropagation(); langMenu($('langMenu').hidden); };
  $('langMenu').onclick = (e) => {
    const b = e.target.closest('[data-lang]'); if (!b) return;
    S.lang = b.dataset.lang; safeSet('ao.lang', S.lang); langMenu(false); applyStatic();
    for (const id of ['kpis', 'rooms', 'side', 'toolChips', 'topo', 'quotaBanner', 'updateBanner', 'reports']) if ($(id)) $(id)._html = null;
    if (S.data) render();
    else if (S.view === 'reports') renderReports();
    if (studio) studio.relabel();
    $('langBtn').focus();
  };
  $('langMenu').onkeydown = (e) => {
    const items = [...$('langMenu').querySelectorAll('button')], i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
    else if (e.key === 'Escape') { e.stopPropagation(); langMenu(false); $('langBtn').focus(); }
  };
  document.addEventListener('click', (e) => { if (!$('langMenu').hidden && !e.target.closest('.lang')) langMenu(false); });
  $('hours').onchange = (e) => { S.hours = +e.target.value; safeSet('ao.hours', S.hours); renderRooms(); };
  $('showDone').onchange = (e) => { S.showDone = e.target.checked; S.closedQuiet.clear(); safeSet('ao.done', S.showDone ? '1' : '0'); renderRooms(); };
  $('q').oninput = (e) => { S.q = e.target.value.trim().toLowerCase(); renderRooms(); };
  $('toolChips').onclick = (e) => { const b = e.target.closest('[data-tool]'); if (!b) return; S.tool = b.dataset.tool; renderChips(); renderRooms(); };
  $('rooms').onclick = (e) => {
    if (e.target.closest('[data-help]')) { openHelp(); return; }
    if (e.target.closest('[data-clear]')) { S.q = ''; $('q').value = ''; S.tool = 'all'; renderChips(); renderRooms(); return; }
    const op = e.target.closest('[data-open-id]');
    if (op) { e.stopPropagation(); openAgentPath(op.dataset.openId, op.dataset.openWhat); return; }
    const dis = e.target.closest('[data-dismiss]');
    if (dis) { dismissSession(dis.dataset.dismiss); return; }
    const more = e.target.closest('[data-more]');
    if (more) { toggleSet(S.openRooms, more.dataset.more); renderRooms(); return; }
    const k = e.target.closest('[data-kids]');
    if (k) { toggleSet(S.openKids, k.dataset.kids); renderRooms(); renderTopo(); return; }
    const rh = e.target.closest('[data-toggle-room]');
    if (rh) { toggleRoom(rh.dataset.toggleRoom, rh.dataset.roomKind); return; }
    const a = e.target.closest('.agent'); if (a) toggleRow(a.dataset.id);
  };
  $('topoBtn').onclick = () => { S.topo = !S.topo; safeSet('ao.topo', S.topo ? '1' : '0'); renderTopo(); };
  $('topo').onclick = (e) => { const n = e.target.closest('.node'); if (n) select(S.sel === n.dataset.id ? null : n.dataset.id); };
  $('topo').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { const n = e.target.closest('.node'); if (n) { e.preventDefault(); select(n.dataset.id); } } };
  let topoW = 0;
  new ResizeObserver(() => { const w = $('topo').clientWidth; if (S.data && Math.abs(w - topoW) > 30) { topoW = w; renderTopo(); } }).observe($('topo'));
  $('rooms').onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.matches('button')) return;
    const rh = e.target.closest('[data-toggle-room]'); if (rh) { e.preventDefault(); toggleRoom(rh.dataset.toggleRoom, rh.dataset.roomKind); return; }
    const a = e.target.closest('.agent'); if (a) { e.preventDefault(); toggleRow(a.dataset.id); }
  };
  function toggleSet(set, id) { if (set.has(id)) set.delete(id); else set.add(id); }
  function toggleRoom(id, kind) {
    if (kind === 'quiet') {
      if (S.showDone) toggleSet(S.closedQuiet, id);
      else { toggleSet(S.openQuiet, id); saveSet('ao.open', S.openQuiet); }
    } else {
      toggleSet(S.closedRooms, id); saveSet('ao.closed', S.closedRooms);
    }
    renderRooms();
  }
  function toggleRow(id) {
    if (S.openRows.has(id)) { S.openRows.delete(id); if (S.sel === id) select(null); }
    else { S.openRows.add(id); select(id); }
    renderRooms();
  }
  $('side').onclick = (e) => {
    if (e.target.closest('#back')) { select(null); return; }
    const op = e.target.closest('[data-open-id]');
    if (op) { e.stopPropagation(); openAgentPath(op.dataset.openId, op.dataset.openWhat); return; }
    const dis = e.target.closest('[data-dismiss]');
    if (dis) { dismissSession(dis.dataset.dismiss); return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) { S.tab = tab.dataset.tab; renderSide(); }
  };

  $('reports').onclick = (e) => {
    const step = e.target.closest('[data-day-step]');
    if (step) { stepReportDay(+step.dataset.dayStep); return; }
    if (e.target.closest('#repCopyMd')) { copyReportMarkdown(); return; }
    if (e.target.closest('#repDlMd')) { downloadReportMarkdown(); return; }
    const ws = e.target.closest('[data-rep-ws]');
    if (ws) { toggleSet(S.reportClosedWs, ws.dataset.repWs); renderReports(); return; }
    const ag = e.target.closest('[data-rep-agent]');
    if (ag) { focusAgent(ag.dataset.repAgent); return; }
  };
  $('reports').onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const ag = e.target.closest('g[data-rep-agent]');
      if (ag) { e.preventDefault(); focusAgent(ag.dataset.repAgent); }
    }
  };
  $('reports').addEventListener('mousemove', (e) => {
    const qPlot = e.target.closest('[data-quota-plot]');
    if (qPlot) { updateQuotaHover(e, qPlot); return; }
    const tEl = e.target.closest('[data-tip]');
    if (tEl) { showChartTip(tEl.dataset.tip, e.clientX, e.clientY); return; }
    hideChartTip();
  });
  $('reports').addEventListener('mouseleave', hideChartTip);
  $('reports').addEventListener('scroll', hideChartTip);
  $('reports').addEventListener('focusin', (e) => {
    const tEl = e.target.closest('[data-tip]');
    if (!tEl) return;
    const r = tEl.getBoundingClientRect();
    showChartTip(tEl.dataset.tip, r.left + r.width / 2, r.top);
  });
  $('reports').addEventListener('focusout', (e) => {
    if (e.target.closest('[data-tip]')) hideChartTip();
  });

  document.addEventListener('keydown', (e) => {
    if (help.open) return;
    if (e.target.matches && e.target.matches('input, select, textarea')) { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.key === '/' && S.view === 'office') { e.preventDefault(); $('q').focus(); }
    else if (e.key === 'Escape') {
      hideChartTip();
      if (S.view === 'studio' && studio && studio.onEscape) studio.onEscape();
      else if (S.view === 'office') select(null);
    }
    else if (e.key === 'v' || e.key === 'V') {
      const order = ['office', 'studio', 'reports'];
      setView(order[(order.indexOf(S.view) + 1) % order.length]);
    }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && S.view === 'reports' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const rtl = document.documentElement.dir === 'rtl';
      const step = e.key === 'ArrowLeft' ? (rtl ? 1 : -1) : (rtl ? -1 : 1);
      stepReportDay(step);
    }
    else if ((e.key === 'j' || e.key === 'k') && S.view === 'office') {
      const rows = [...document.querySelectorAll('.agent')]; if (!rows.length) return;
      const i = rows.findIndex((r) => r.dataset.id === S.sel);
      const n = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + (e.key === 'j' ? 1 : -1)))];
      select(n.dataset.id); n.scrollIntoView({ block: 'nearest' }); n.focus({ preventScroll: true });
    }
  });

  applyTheme();
  applyStatic();
  setView(S.view);
  poll();
})();
