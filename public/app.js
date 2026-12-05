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
    q: '', tool: 'all', openRooms: new Set(), openRows: new Set(), openKids: new Set(),
    closedRooms: new Set(JSON.parse(localStorage.getItem('ao.closed') || '[]')), sel: null, trace: null, traceFor: null, tab: 'activity',
    lang: (window.LANGS.some((l) => l.id === localStorage.getItem('ao.lang')) && localStorage.getItem('ao.lang')) || 'en',
    topo: localStorage.getItem('ao.topo') !== '0',
  };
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
    renderLive(); renderKpis(); renderChips(); renderTopo(); renderRooms(); renderSide();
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
      const closed = S.closedRooms.has(r.w.id) && !S.q;
      const work = r.own.filter((s) => s.state === 'working').length, stall = r.own.filter((s) => s.state === 'stalled').length;
      const branches = [...new Set(r.own.map((s) => s.branch).filter((b) => b && b !== 'HEAD'))];
      let rows = '';
      const add = (s, depth) => {
        const list = (kids.get(s.id) || []).sort(sortFn);
        const kOpen = S.openKids.has(s.id) || !!S.q;
        rows += row(s, depth, list, kOpen);
        if (kOpen) for (const k of list) add(k, depth + 1);
      };
      if (!closed) { for (const s of r.active) add(s, 0); if (open) for (const s of r.done) add(s, 0); }
      const counts = [work ? '<span class="w">' + esc(t('room.working', { n: work })) + '</span>' : '', stall ? '<span class="s">' + esc(t('room.stalled', { n: stall })) + '</span>' : '',
        r.own.length === 1 ? t('room.agent') : t('room.agents', { n: r.own.length })].filter(Boolean).join('&ensp;');
      html += '<section class="room' + (closed ? ' closed' : '') + (stall ? ' alarm' : '') + '" data-room="' + esc(r.w.id) + '"><header class="room-head" role="button" tabindex="0" data-toggle-room="' + esc(r.w.id) + '" aria-expanded="' + !closed + '" title="' + esc(t(closed ? 'room.expand' : 'room.collapse')) + '"><h3>' + CHEV + esc(r.w.id === '~' ? t('room.unknown') : r.w.name) + '</h3>' +
        '<div class="room-count">' + counts + '</div>' +
        (r.w.path ? '<div class="room-path" title="' + esc(r.w.path) + '">' + esc(r.w.path) + '</div><div></div>' : '') +
        (branches.length ? '<div class="branches">' + branches.slice(0, 8).map((b) => '<span class="branch">' + esc(b) + '</span>').join('') + '</div>' : '') +
        '</header>' + (rows ? '<div class="rows" role="list">' + rows + '</div>' : '') +
        (!closed && r.done.length && !S.showDone && !S.q ? '<button class="room-more" data-more="' + esc(r.w.id) + '">' + esc(open ? t('room.less') : t('room.more', { n: r.done.length })) + '</button>' : '') +
        '</section>';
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
    const cx = x + 22, cy = y + NH / 2, bx = cx + 13, by = cy + 13;
    let badge;
    if (s.state === 'working') {
      badge = '<circle cx="' + bx + '" cy="' + by + '" r="5" class="badge-cut"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="5.4" class="badge-ring"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="3.3" class="badge-dot"/>';
    } else if (s.state === 'stalled') {
      badge = '<circle cx="' + bx + '" cy="' + by + '" r="6.3" class="badge-cut"/>' +
        '<circle cx="' + bx + '" cy="' + by + '" r="5" class="badge-dot"/>' +
        '<path d="M' + bx + ' ' + (by - 2.6) + 'v2.9" class="badge-mark"/>' +
        '<circle cx="' + bx + '" cy="' + (by + 2.3) + '" r="0.85" class="badge-mark-dot"/>';
    } else if (s.state === 'failed') {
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
    const live = (s, d) => ACTIVE.has(s.state) || (d < 20 && (kids.get(s.id) || []).some((k) => live(k, d + 1)));
    let html = '', shown = 0;
    for (const w of D.workspaces) {
      const roots = all.filter((s) => (s.workspace || '~') === w.id && (!s.parent || !ids.has(s.parent)) && live(s, 0))
        .sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state]) || (a.started - b.started));
      if (!roots.length || shown > 48) continue;
      // levels: roots, their children, grandchildren...; each level wraps into rows that fit the width
      const levels = []; let cur = roots; const parentOf = new Map();
      while (cur.length && levels.length < 6) {
        levels.push(cur);
        const next = [];
        for (const p of cur) for (const k of (kids.get(p.id) || []).filter((k) => ACTIVE.has(k.state) || Date.now() - k.last < 3600e3).sort((a, b) => a.started - b.started)) { parentOf.set(k.id, p.id); next.push(k); }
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
        const c = byId(cid), x1 = a.x + NW / 2, y1 = a.y + NH, x2 = b.x + NW / 2, y2 = b.y, my = (y1 + y2) / 2;
        const d = 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + my + ' ' + x2 + ' ' + my + ' ' + x2 + ' ' + y2;
        const pid2 = 'e' + Math.abs(hashStr(cid));
        edges += '<path id="' + pid2 + '" d="' + d + '" class="edge ' + esc(c.state) + '"/>';
        if (c.state === 'working') edges += '<circle r="3" class="packet ' + vClass(c.vendor) + '"><animateMotion dur="' + (1.6 + (hashStr(cid) % 10) / 10) + 's" repeatCount="indefinite"><mpath href="#' + pid2 + '"/></animateMotion></circle>';

      }
      for (const [id, p] of pos) {
        const s = byId(id);
        const clip = (x, n) => (x.length > n ? x.slice(0, n - 1) + '…' : x);
        const name = clip(s.label || s.name || '', 19), sub = clip(s.role || modelName(s.model) || s.tool, 24);
        nodes += '<g class="node ' + esc(s.state) + (S.sel === id ? ' sel' : '') + '" data-id="' + esc(id) + '" tabindex="0" role="button" aria-label="' + esc((s.label || s.name) + ', ' + t('state.' + s.state)) + '">' +
          '<rect x="' + p.x + '" y="' + p.y + '" width="' + NW + '" height="' + NH + '" rx="12" class="card"/>' + avatar(s, p.x, p.y) +
          '<text x="' + (p.x + 46) + '" y="' + (p.y + 24) + '" class="nname">' + esc(name) + '</text>' +
          '<text x="' + (p.x + 46) + '" y="' + (p.y + 41) + '" class="nsub ' + vClass(s.vendor) + '">' + esc(sub) + '</text>' +
          (s.state === 'stalled' || s.state === 'failed' ? '<g class="alert"><circle cx="' + (p.x + NW - 6) + '" cy="' + (p.y + 6) + '" r="9"/><text x="' + (p.x + NW - 6) + '" y="' + (p.y + 10.5) + '" text-anchor="middle">!</text></g>' : '') +
          '<title>' + esc(t('state.' + s.state) + (s.state_why ? ': ' + s.state_why : '') + ' — ' + (s.task || '')) + '</title></g>';
      }
      html += '<svg class="band" viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" role="group" aria-label="' + esc(w.name) + '">' +
        '<rect x="1" y="1" width="' + (W - 2) + '" height="' + (H - 2) + '" rx="14" class="bandbg"/>' +
        '<text x="' + PAD + '" y="20" class="bandname">' + esc(w.id === '~' ? t('room.unknown') : w.name) + '</text>' + edges + nodes + '</svg>';
    }
    setHTML($('topo'), html || '<div class="hint" style="padding:6px 2px 4px">' + esc(t('topo.empty')) + '</div>');
  }
  function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }

  const CHEV = '<svg class="chev" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  function subsPill(list, open) {
    if (!list.length) return '';
    const work = list.filter((k) => k.state === 'working').length, bad = list.filter((k) => k.state === 'stalled' || k.state === 'failed').length;
    return '<button class="subs' + (open ? ' open' : '') + (bad ? ' bad' : work ? ' live' : '') + '" data-kids="' + esc(list[0].parent) + '" aria-expanded="' + open + '">' + CHEV +
      esc(list.length === 1 ? t('row.sub') : t('row.subs', { n: list.length })) + (bad ? '<i class="bad"></i>' : work ? '<i class="ok"></i>' : '') + '</button>';
  }
  function sameStart(a, b) { const x = String(a || '').replace(/[.…]+$/, '').trim().toLowerCase(); return !!x && String(b || '').trim().toLowerCase().startsWith(x); }
  function row(s, depth, list, kOpen) {
    list = list || [];
    const exp = S.openRows.has(s.id);
    const isSession = s.kind === 'session';
    const title = s.label || (isSession ? (s.task || s.tool) : s.name);
    const second = isSession ? (s.label && s.label !== s.task ? s.task : s.last_action) : s.task;
    const third = isSession && s.label && s.label !== s.task ? s.last_action : (isSession ? '' : s.last_action);
    const beat = s.activity || [];
    const max = Math.max(1, ...beat);
    const ticks = beat.map((v) => '<i' + (v ? ' class="on" style="height:' + (3 + Math.round((v / max) * 17)) + 'px"' : '') + '></i>').join('');
    const running = (s.state === 'done' || s.state === 'failed' ? s.last : now()) - (s.started || s.last);
    const stateTxt = t('state.' + s.state) + (s.state_why ? ': ' + s.state_why : '');
    const meta = [s.branch && s.branch !== 'HEAD' ? t('insp.branch') + ': ' + s.branch : '', s.cwd ? t('insp.folder') + ': ' + s.cwd : '', s.started ? t('insp.started') + ': ' + fullTime(s.started) : ''].filter(Boolean);
    return '<div class="agent ' + esc(s.state) + (depth ? ' child' : '') + (exp ? ' open' : '') + '" role="listitem" tabindex="0" aria-expanded="' + exp + '" data-id="' + esc(s.id) + '" aria-selected="' + (S.sel === s.id) + '"' + (depth ? ' style="--depth:' + depth + '"' : '') + '>' +
      '<span class="dot ' + esc(s.state) + '" title="' + esc(stateTxt) + '"><span class="sr">' + esc(stateTxt) + '</span></span>' +
      '<div class="who"><div class="line">' + CHEV + '<b>' + esc(title) + '</b>' + (!isSession && s.role && s.role !== s.task ? '<span class="role">' + esc(s.role) + '</span>' : '') +
      (!exp && second && !sameStart(title, second) ? '<span class="peek">' + esc(second) + '</span>' : '') + subsPill(list, kOpen) + '</div>' +
      '</div>' +
      '<div class="tm"><div class="tool">' + esc(s.tool) + (s.client && s.client !== 'cli' ? ' <span style="color:var(--ink-3)">' + esc(s.client) + '</span>' : '') + '</div>' +
      '<div class="model ' + vClass(s.vendor) + '">' + esc(modelName(s.model) || '–') + '</div></div>' +
      '<div class="person" title="' + esc(s.account || '') + '">' + esc(s.user || '–') + '</div>' +
      '<div class="beat ' + vClass(s.vendor) + '" title="' + esc(t('usage.spark')) + '">' + ticks + '</div>' +
      '<div class="num">' + esc(dur(running)) + '<small>' + esc(ago(s.last)) + '</small></div>' +
      '<div class="num tok">' + esc(num(s.tokens_tree ? s.tokens_tree.in + s.tokens_tree.cache + s.tokens_tree.out : 0)) + '<small>token</small></div>' +
      (exp ? '<div class="more">' + (s.state_why ? '<div class="why ' + esc(s.state) + '">' + esc(stateTxt) + '</div>' : '') + (second ? '<div class="task">' + esc(second) + '</div>' : '') + (third ? '<div class="act">' + esc(third) + '</div>' : '') +
        (meta.length ? '<div class="meta">' + meta.map((m) => '<span>' + esc(m) + '</span>').join('') + '</div>' : '') + '</div>' : '') +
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
    document.documentElement.dir = (window.LANGS.find((l) => l.id === S.lang) || {}).dir || 'ltr';
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
    $('langBtn').setAttribute('aria-label', t('lang.label')); $('langBtn').title = t('lang.label');
    $('langMenu').innerHTML = window.LANGS.map((l) => '<button role="menuitemradio" aria-checked="' + (l.id === S.lang) + '" data-lang="' + l.id + '" lang="' + l.id + '">' + esc(l.name) + '</button>').join('');
    $('pauseBtn').textContent = S.paused ? t('resume') : t('pause');
    $('hours').value = String(S.hours); $('showDone').checked = S.showDone;
  }
  $('vOffice').onclick = () => setView('office');
  $('vStudio').onclick = () => setView('studio');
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
  $('showDone').onchange = (e) => { S.showDone = e.target.checked; localStorage.setItem('ao.done', S.showDone ? '1' : '0'); renderRooms(); };
  $('q').oninput = (e) => { S.q = e.target.value.trim().toLowerCase(); renderRooms(); };
  $('toolChips').onclick = (e) => { const b = e.target.closest('[data-tool]'); if (!b) return; S.tool = b.dataset.tool; renderChips(); renderRooms(); };
  $('rooms').onclick = (e) => {
    const more = e.target.closest('[data-more]');
    if (more) { toggleSet(S.openRooms, more.dataset.more); renderRooms(); return; }
    const k = e.target.closest('[data-kids]');
    if (k) { toggleSet(S.openKids, k.dataset.kids); renderRooms(); renderTopo(); return; }
    const rh = e.target.closest('[data-toggle-room]');
    if (rh) { toggleRoom(rh.dataset.toggleRoom); return; }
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
    const rh = e.target.closest('[data-toggle-room]'); if (rh) { e.preventDefault(); toggleRoom(rh.dataset.toggleRoom); return; }
    const a = e.target.closest('.agent'); if (a) { e.preventDefault(); toggleRow(a.dataset.id); }
  };
  function toggleSet(set, id) { if (set.has(id)) set.delete(id); else set.add(id); }
  function toggleRoom(id) { toggleSet(S.closedRooms, id); localStorage.setItem('ao.closed', JSON.stringify([...S.closedRooms])); renderRooms(); }
  function toggleRow(id) {
    if (S.openRows.has(id)) { S.openRows.delete(id); if (S.sel === id) select(null); }
    else { S.openRows.add(id); select(id); }
    renderRooms();
  }
  $('side').onclick = (e) => {
    if (e.target.closest('#back')) { select(null); return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) { S.tab = tab.dataset.tab; renderSide(); }
  };
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) { if (e.key === 'Escape') e.target.blur(); return; }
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

  applyStatic();
  poll();
})();
