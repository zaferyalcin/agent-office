// Agent Office front end. No framework, no build step. Polls /api/state every 3 s while the tab is visible.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  const POLL_MS = 3000, TRACE_MS = 5000;
  const ACTIVE = new Set(['working', 'idle', 'stalled']);
  const STATE_ORDER = { working: 0, idle: 1, stalled: 2, failed: 3, done: 4 };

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
    data: null, lastOk: 0, error: false, paused: false, view: 'office',
    hours: +(localStorage.getItem('ao.hours') || 24), showDone: localStorage.getItem('ao.done') === '1',
    q: '', tool: 'all', openRooms: new Set(), openRows: new Set(), openKids: new Set(),
    closedRooms: loadSet('ao.closed'), openQuiet: loadSet('ao.open'), closedQuiet: new Set(),
    dismissed: loadMap('ao.dismissed'),
    sel: null, trace: null, traceFor: null, tab: 'activity',
    lang: (window.LANGS.some((l) => l.id === localStorage.getItem('ao.lang')) && localStorage.getItem('ao.lang')) || 'en',
    topo: localStorage.getItem('ao.topo') !== '0',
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
  let studio = null, studioLoading = false, pollTimer = null, traceTimer = null;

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
    return ACTIVE.has(effState(s)) || s.last >= now() - S.hours * 3600e3;
  }

  // ---------------------------------------------------------------- render
  function render() {
    renderLive(); renderKpis(); renderChips(); renderTopo(); renderRooms(); renderSide();
    if (studio) studio.update(studioData());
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
      k(num(T.tokens_today), 'kpi.today') + k(num(T.rate_per_min), 'kpi.rate'));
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
    return '<div class="agent mqs ' + esc(st) + (depth ? ' child' : '') + (exp ? ' open' : '') + '" role="listitem" tabindex="0" aria-expanded="' + exp + '" data-id="' + esc(s.id) + '" aria-selected="' + (S.sel === s.id) + '"' + (depth ? ' style="--depth:' + depth + '"' : '') + '>' +
      '<span class="mark ' + esc(st) + '" title="' + esc(stateTxt) + '"><span class="sr">' + esc(stateTxt) + '</span></span>' +
      '<div class="who"><div class="agent-head"><b class="agent-name">' + mq(esc(title)) + '</b>' +
      (!isSession && s.role && s.role !== s.task ? '<span class="role">' + esc(s.role) + '</span>' : '') +
      (alertState ? '<span class="state-tag ' + esc(st) + '">' + esc(t('state.' + st)) + '</span>' : '') +
      subsPill(list, kOpen) + '</div>' +
      (!exp && subText ? '<div class="agent-now' + subCls + '">' + mq(esc(subText)) + '</div>' : '') +
      '</div>' +
      '<div class="agent-facts">' +
      (mName ? '<span class="fact-model ' + vClass(s.vendor) + '" title="' + esc(s.model) + '">' + mq(esc(mName)) + '</span>' : '') +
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
    let h = '<div class="card quota mqs' + (stale ? ' stale' : '') + '"><h3>' + mq(esc(q.tool + (q.label && q.label !== q.tool ? ': ' + q.label : ''))) + '</h3><div class="src">' +
      srcParts.join('. ') + '</div>';
    let needOptin = false;
    for (const w of wins) {
      const name = w.label || t('quota.' + w.window);
      const pct = w.left_pct;
      h += '<div class="win"><div class="name">' + esc(name) + '</div>';
      if (pct != null) {
        const cls = pct <= 0 ? 'out' : pct < 20 ? 'low' : '';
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
      rows += '<div class="m mqs" title="' + esc(M.model) + '"><b>' + mq(esc(modelName(M.model))) + '</b><span>' + esc(t('usage.via', { t: M.tools.join(', ') })) + '</span></div>' +
        '<div class="r">' + esc(num(M.h5)) + '</div><div class="r">' + esc(num(M.today)) + '</div>';
    }
    return '<div class="card"><div class="vhead mqs"><h3 class="' + vClass(V.vendor) + '">' + mq(esc(t('usage.vendor', { v: V.label }))) + '</h3><span class="big">' + esc(num(V.today)) + '</span></div>' +
      '<div class="vsub"><span>' + esc(t('usage.spark')) + '</span><span>' + esc(t('usage.week')) + ': ' + esc(num(V.week)) + '</span></div>' +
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
    let h = '<button class="btn" id="back">← ' + esc(t('insp.back')) + '</button>' +
      '<div class="insp-head" style="margin-top:14px"><span class="dot ' + esc(st) + '" style="margin-top:8px"></span><h2>' + esc(s.label || s.name) + (s.role ? ' <span style="color:var(--ink-2);font-weight:400">' + esc(s.role) + '</span>' : '') + '</h2></div>' +
      '<div class="insp-state' + (endedBadly ? ' ended-badly' : '') + '">' + (endedBadly ? WARN_IC : '') + '<span>' + esc(t('state.' + st) + (s.state_why ? ': ' + s.state_why : '')) + '</span>' + dismissBtn + '</div>' +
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
      if (ds.id) sel = '[data-id="' + CSS.escape(ds.id) + '"]';
      else if (ds.toggleRoom) sel = '[data-toggle-room="' + CSS.escape(ds.toggleRoom) + '"]';
      else if (ds.more) sel = '[data-more="' + CSS.escape(ds.more) + '"]';
      else if (ds.kids) sel = '[data-kids="' + CSS.escape(ds.kids) + '"]';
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
  // re-measure after the layout width changes or the Office view comes back (hidden elements measure as zero)
  function refit() {
    if (S.view !== 'office') return;
    fitMarquees($('rooms')); fitMarquees($('side')); fitSvgText($('topo'));
  }
  let refitTimer = 0;
  window.addEventListener('resize', () => { clearTimeout(refitTimer); refitTimer = setTimeout(refit, 150); });

  // ---------------------------------------------------------------- studio (loaded and run only while it is shown)
  async function setView(v) {
    S.view = v;
    $('vOffice').setAttribute('aria-pressed', v === 'office'); $('vStudio').setAttribute('aria-pressed', v === 'studio');
    document.body.classList.toggle('view-studio', v === 'studio');
    if (v === 'office') refit();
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
    $('langMenu').innerHTML = window.LANGS.map((l) => '<button role="menuitemradio" aria-checked="' + (l.id === S.lang) + '" data-lang="' + l.id + '" lang="' + l.id + '">' + esc(l.name) + '</button>').join('');
    $('pauseBtn').textContent = S.paused ? t('resume') : t('pause');
    $('hours').value = String(S.hours); $('showDone').checked = S.showDone;
  }
  $('vOffice').onclick = () => setView('office');
  $('vStudio').onclick = () => setView('studio');

  // theme: follows the system until the person picks one, then the choice is kept in localStorage
  const lightQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function savedTheme() { const v = localStorage.getItem('ao.theme'); return v === 'day' || v === 'night' ? v : null; }
  function applyTheme() {
    const th = savedTheme() || (lightQuery && lightQuery.matches ? 'day' : 'night');
    document.documentElement.setAttribute('data-theme', th);
    $('themeBtn').setAttribute('aria-pressed', String(th === 'day'));
  }
  if (lightQuery) {
    const onScheme = () => { if (!savedTheme()) applyTheme(); };
    if (lightQuery.addEventListener) lightQuery.addEventListener('change', onScheme); else if (lightQuery.addListener) lightQuery.addListener(onScheme);
  }
  $('themeBtn').onclick = () => { localStorage.setItem('ao.theme', document.documentElement.getAttribute('data-theme') === 'day' ? 'night' : 'day'); applyTheme(); };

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
  $('pauseBtn').onclick = () => { S.paused = !S.paused; $('pauseBtn').setAttribute('aria-pressed', S.paused); applyStatic(); renderLive(); if (!S.paused) { poll(); loadTrace(); } };
  const langMenu = (open) => { $('langMenu').hidden = !open; $('langBtn').setAttribute('aria-expanded', open); if (open) { const c = $('langMenu').querySelector('[aria-checked="true"]'); if (c) c.focus(); } };
  $('langBtn').onclick = (e) => { e.stopPropagation(); langMenu($('langMenu').hidden); };
  $('langMenu').onclick = (e) => {
    const b = e.target.closest('[data-lang]'); if (!b) return;
    S.lang = b.dataset.lang; localStorage.setItem('ao.lang', S.lang); langMenu(false); applyStatic();
    for (const id of ['kpis', 'rooms', 'side', 'toolChips', 'topo']) if ($(id)) $(id)._html = null;
    if (S.data) render();
    if (studio) studio.relabel();
    $('langBtn').focus();
  };
  $('langMenu').onkeydown = (e) => {
    const items = [...$('langMenu').querySelectorAll('button')], i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
    else if (e.key === 'Escape') { e.stopPropagation(); langMenu(false); $('langBtn').focus(); }
  };
  document.addEventListener('click', (e) => { if (!$('langMenu').hidden && !e.target.closest('.lang')) langMenu(false); });
  $('hours').onchange = (e) => { S.hours = +e.target.value; localStorage.setItem('ao.hours', S.hours); renderRooms(); };
  $('showDone').onchange = (e) => { S.showDone = e.target.checked; S.closedQuiet.clear(); localStorage.setItem('ao.done', S.showDone ? '1' : '0'); renderRooms(); };
  $('q').oninput = (e) => { S.q = e.target.value.trim().toLowerCase(); renderRooms(); };
  $('toolChips').onclick = (e) => { const b = e.target.closest('[data-tool]'); if (!b) return; S.tool = b.dataset.tool; renderChips(); renderRooms(); };
  $('rooms').onclick = (e) => {
    if (e.target.closest('[data-help]')) { openHelp(); return; }
    if (e.target.closest('[data-clear]')) { S.q = ''; $('q').value = ''; S.tool = 'all'; renderChips(); renderRooms(); return; }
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
  $('topoBtn').onclick = () => { S.topo = !S.topo; localStorage.setItem('ao.topo', S.topo ? '1' : '0'); renderTopo(); };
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
    const dis = e.target.closest('[data-dismiss]');
    if (dis) { dismissSession(dis.dataset.dismiss); return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) { S.tab = tab.dataset.tab; renderSide(); }
  };
  document.addEventListener('keydown', (e) => {
    if (help.open) return;
    if (e.target.matches && e.target.matches('input, select, textarea')) { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.key === '/') { e.preventDefault(); $('q').focus(); }
    else if (e.key === 'Escape') { if (S.view === 'studio' && studio && studio.onEscape) studio.onEscape(); else select(null); }
    else if (e.key === 'v' || e.key === 'V') setView(S.view === 'office' ? 'studio' : 'office');
    else if ((e.key === 'j' || e.key === 'k') && S.view === 'office') {
      const rows = [...document.querySelectorAll('.agent')]; if (!rows.length) return;
      const i = rows.findIndex((r) => r.dataset.id === S.sel);
      const n = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + (e.key === 'j' ? 1 : -1)))];
      select(n.dataset.id); n.scrollIntoView({ block: 'nearest' }); n.focus({ preventScroll: true });
    }
  });

  applyTheme();
  applyStatic();
  poll();
})();
