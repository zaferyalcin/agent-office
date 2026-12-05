// Studio: one floor of an office building. Every project gets its own glass-walled office off a central
// corridor, with a door sign, a whiteboard and a desk for every agent working on it. Lead agents sit at the
// back facing their team; arcs over the desks show who started whom, and small packets travel along them
// while a subagent works. A stalled or failed agent's screen turns red and a warning floats over its head.
//
// Cost: this module is loaded only when the Studio view opens and is fully disposed when it closes.
// Everything is flat-shaded primitives with shared geometry and materials, no shadows, no post-processing,
// pixel ratio capped at 1.25, and a frame is drawn only while something moves, at most 30 per second.
import * as THREE from './vendor/three/three.module.js';

const VENDOR = { anthropic: 0xdba46c, openai: 0xb9c6d2, google: 0x6fa2f6, other: 0xa8b38a };
const STATE = { working: 0x4fc08d, idle: 0x8d97a3, stalled: 0xe5a43c, failed: 0xe2655d, done: 0x59616b };
const SKIN = [0xe8c4a0, 0xc99a74, 0x9b6b4b, 0xf0d2b6, 0x7a5038];
const HAIR = [0x2b2118, 0x5a3b22, 0x1d1d1f, 0x8a6a45, 0x6b6f75, 0xb8452f];
// carpet tints, one per office: muted and distinct from the vendor colours
const CARPET = [0x2e4a48, 0x4a3a2c, 0x3b4630, 0x2f3d55, 0x4b3438, 0x3d3f46];
const WALL = 0xd9d4ca, WALL_H = 1.25, CORRIDOR = 3.2, ROOM_D_MIN = 7.5, MAX_PEOPLE = 70, RECENT = 2 * 3600e3;

export function mount(host, api) {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'low-power' }); } catch (e) { return null; }
  if (!renderer.getContext()) return null;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x14171b);
  host.appendChild(renderer.domElement);
  renderer.domElement.style.cssText = 'display:block;position:absolute;inset:0';

  // ---------------------------------------------------------------- DOM overlay: side panel, signs, detail card
  const ui = document.createElement('div');
  ui.className = 'st-ui';
  ui.innerHTML = '<aside class="st-panel"><h2 class="st-h"></h2><div class="st-list"></div></aside>' +
    '<div class="st-signs"></div><div class="st-toasts" aria-live="polite"></div>' +
    '<section class="st-card" hidden></section>' +
    '<div class="st-bar"><button class="btn" data-act="overview"></button><button class="btn" data-act="orbit" aria-pressed="false"></button><span class="st-hint"></span></div>' +
    '<div class="st-tip" hidden></div>';
  host.appendChild(ui);
  const $ = (sel) => ui.querySelector(sel);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------------------------------------------------------------- scene
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x14171b, 45, 110);
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 250);
  scene.add(new THREE.HemisphereLight(0xe8eef5, 0x2a2f36, 1.7));
  const sun = new THREE.DirectionalLight(0xfff0dc, 1.5); sun.position.set(10, 18, 12); scene.add(sun);

  const G = {
    plane: new THREE.PlaneGeometry(1, 1), box: new THREE.BoxGeometry(1, 1, 1),
    deskTop: new THREE.BoxGeometry(1.4, 0.06, 0.75), leg: new THREE.BoxGeometry(0.05, 0.72, 0.05),
    monitor: new THREE.BoxGeometry(0.62, 0.38, 0.035), screen: new THREE.PlaneGeometry(0.56, 0.32), stand: new THREE.BoxGeometry(0.05, 0.2, 0.05),
    seat: new THREE.BoxGeometry(0.48, 0.08, 0.48), back: new THREE.BoxGeometry(0.48, 0.5, 0.07),
    torso: new THREE.CylinderGeometry(0.17, 0.22, 0.5, 6), head: new THREE.IcosahedronGeometry(0.15, 0), hair: new THREE.IcosahedronGeometry(0.15, 0),
    arm: new THREE.BoxGeometry(0.08, 0.08, 0.36), thigh: new THREE.BoxGeometry(0.11, 0.11, 0.42), shin: new THREE.BoxGeometry(0.1, 0.42, 0.1),
    pot: new THREE.CylinderGeometry(0.22, 0.16, 0.36, 7), leaves: new THREE.IcosahedronGeometry(0.42, 0), mug: new THREE.CylinderGeometry(0.05, 0.05, 0.1, 6),
    ring: new THREE.RingGeometry(0.55, 0.72, 20), packet: new THREE.IcosahedronGeometry(0.07, 0),
  };
  const mats = new Map();
  const mat = (color, kind, extra) => {
    const k = (kind || 'l') + color + (extra ? JSON.stringify(extra) : '');
    if (!mats.has(k)) mats.set(k, kind === 'b' ? new THREE.MeshBasicMaterial({ color, ...(extra || {}) }) : new THREE.MeshLambertMaterial({ color, flatShading: true, ...(extra || {}) }));
    return mats.get(k);
  };
  const lineMat = (color, opacity) => {
    const k = 'line' + color + ':' + opacity;
    if (!mats.has(k)) mats.set(k, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    return mats.get(k);
  };
  const M = {
    desk: mat(0xb08a63), leg: mat(0x3a4048), chair: mat(0x2c3138), pants: mat(0x343a44), wall: mat(WALL), trim: mat(0x8f8a80),
    glass: mat(0xbfd8e6, 'l', { transparent: true, opacity: 0.16, depthWrite: false }), corridor: mat(0x2a2e34), lobby: mat(0x34312c),
    screenOff: mat(0x1b1e22, 'b'), screenAlarm: new THREE.MeshBasicMaterial({ color: 0xe2655d }),
    ring: new THREE.MeshBasicMaterial({ color: 0xe2655d, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide }),
    pot: mat(0xc9c2b4), leaves: mat(0x4f7d4c), mug: mat(0xece6da),
  };
  const textures = [];
  function canvasTex(w, h, draw) {
    const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 2; textures.push(t); return t;
  }
  // scrolling "code" for working screens, one texture per vendor
  const codeTex = {};
  for (const v of Object.keys(VENDOR)) {
    const t = canvasTex(128, 128, (g, w, h) => {
      g.fillStyle = '#16191e'; g.fillRect(0, 0, w, h);
      const col = '#' + VENDOR[v].toString(16).padStart(6, '0');
      for (let y = 4; y < h; y += 8) {
        let x = 6 + ((y * 7) % 4) * 8;
        while (x < w - 10) { const len = 6 + ((x * 13 + y * 5) % 26); g.fillStyle = (x + y) % 3 ? col : '#6c7682'; g.globalAlpha = 0.85; g.fillRect(x, y, len, 3); x += len + 5; if ((x + y) % 5 === 0) break; }
      }
    });
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(1, 0.5);
    codeTex[v] = { tex: t, mat: new THREE.MeshBasicMaterial({ map: t }) };
  }
  const sprite = (draw) => new THREE.SpriteMaterial({ map: canvasTex(64, 64, draw), depthWrite: false });
  const SP = {
    alert: sprite((g) => { g.fillStyle = '#e2655d'; g.beginPath(); g.moveTo(32, 4); g.lineTo(60, 56); g.lineTo(4, 56); g.closePath(); g.fill(); g.fillStyle = '#fff'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.fillText('!', 32, 50); }),
    warn: sprite((g) => { g.fillStyle = '#e5a43c'; g.beginPath(); g.arc(32, 32, 26, 0, 7); g.fill(); g.fillStyle = '#1b1f25'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.fillText('!', 32, 44); }),
    zz: sprite((g) => { g.fillStyle = '#c8d0da'; g.font = 'bold 26px sans-serif'; g.fillText('z', 14, 46); g.font = 'bold 18px sans-serif'; g.fillText('z', 36, 26); }),
  };

  const world = new THREE.Group(); scene.add(world);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(500, 500), mat(0x191c21)); ground.rotation.x = -Math.PI / 2; ground.position.y = -0.02; scene.add(ground);
  const building = new THREE.Group(); world.add(building);
  const arcs = new THREE.Group(); world.add(arcs);

  const desks = new Map(); // id -> desk
  let rooms = [];          // { key, name, group, el, door, center, size, arr }
  let links = [];          // { line, packet, curve, child, t }
  let layoutKey = '', lastState = null, selected = null, hovered = null, autoOrbit = false, feedTimer = 0, feedFor = null, feed = null;

  // ---------------------------------------------------------------- props
  function add(parent, geo, material, x, y, z, sx, sy, sz) {
    const m = new THREE.Mesh(geo, material); m.position.set(x, y, z); if (sx) m.scale.set(sx, sy, sz); parent.add(m); return m;
  }
  function plant(parent, x, z) { add(parent, G.pot, M.pot, x, 0.18, z); const l = add(parent, G.leaves, M.leaves, x, 0.72, z); l.scale.set(1, 1.25, 1); }
  function whiteboard(parent, x, y, z, rotY, title, lines) {
    const t = canvasTex(256, 128, (g, w, h) => {
      g.fillStyle = '#f2efe8'; g.fillRect(0, 0, w, h); g.strokeStyle = '#9a958b'; g.lineWidth = 4; g.strokeRect(2, 2, w - 4, h - 4);
      g.fillStyle = '#26303a'; g.font = '600 22px "Segoe UI", sans-serif'; g.fillText(String(title).slice(0, 20), 12, 32);
      g.font = '15px "Segoe UI", sans-serif'; g.fillStyle = '#4b5866';
      lines.slice(0, 4).forEach((l, i) => g.fillText('• ' + String(l).slice(0, 28), 14, 58 + i * 19));
    });
    const m = new THREE.Mesh(G.plane, new THREE.MeshBasicMaterial({ map: t })); m.scale.set(1.9, 0.95, 1); m.position.set(x, y, z); m.rotation.y = rotY; m.userData.own = true; parent.add(m); return m;
  }

  // ---------------------------------------------------------------- a desk with a person; the person faces -z in local space
  function makeDesk(s) {
    const g = new THREE.Group();
    add(g, G.deskTop, M.desk, 0, 0.74, 0);
    for (const [x, z] of [[-0.64, -0.32], [0.64, -0.32], [-0.64, 0.32], [0.64, 0.32]]) add(g, G.leg, M.leg, x, 0.36, z);
    add(g, G.stand, M.leg, 0, 0.87, -0.2);
    add(g, G.monitor, M.leg, 0, 1.12, -0.22);
    const screen = add(g, G.screen, M.screenOff, 0, 1.12, -0.2);
    if (hash(s.id) % 3 === 0) add(g, G.mug, M.mug, 0.5, 0.82, 0.05);
    add(g, G.seat, M.chair, 0, 0.46, 0.62); add(g, G.back, M.chair, 0, 0.74, 0.86);
    const ring = add(g, G.ring, M.ring, 0, 0.01, 0.3); ring.rotation.x = -Math.PI / 2; ring.visible = false;
    const p = new THREE.Group(); p.position.set(0, 0, 0.6); p.scale.setScalar(1.15); g.add(p);
    const skin = mat(SKIN[hash(s.id) % SKIN.length]);
    const torso = add(p, G.torso, mat(VENDOR[s.vendor] || VENDOR.other), 0, 0.78, 0);
    const head = add(p, G.head, skin, 0, 1.15, 0);
    const hair = add(head, G.hair, mat(HAIR[hash(s.id + 'h') % HAIR.length]), 0, 0.07, 0.02); hair.scale.set(1.08, 0.6, 1.08);
    const armL = new THREE.Group(), armR = new THREE.Group();
    for (const [a, x] of [[armL, -0.2], [armR, 0.2]]) { a.position.set(x, 0.95, 0); add(a, G.arm, torso.material, 0, 0, -0.17); a.rotation.x = 0.5; p.add(a); }
    for (const x of [-0.09, 0.09]) { add(p, G.thigh, M.pants, x, 0.52, -0.18); add(p, G.shin, M.pants, x, 0.27, -0.38); }
    const badge = new THREE.Sprite(SP.alert); badge.scale.set(0.42, 0.42, 1); badge.position.set(0, 1.75, 0); badge.visible = false; p.add(badge);
    const d = { id: s.id, group: g, person: p, head, torso, armL, armR, screen, ring, badge, phase: (hash(s.id) % 628) / 100, state: '', vendor: '', s };
    g.traverse((o) => { o.userData.deskId = s.id; });
    applyState(d, s);
    return d;
  }
  function applyState(d, s) {
    d.s = s;
    if (d.vendor !== s.vendor) {
      d.vendor = s.vendor;
      const m = mat(VENDOR[s.vendor] || VENDOR.other);
      d.torso.material = m; d.armL.children[0].material = m; d.armR.children[0].material = m;
    }
    if (d.state === s.state) return;
    d.state = s.state;
    const st = s.state;
    d.screen.material = st === 'working' || st === 'idle' ? (codeTex[s.vendor] || codeTex.other).mat : st === 'stalled' || st === 'failed' ? M.screenAlarm : M.screenOff;
    d.person.visible = st !== 'done';
    d.person.rotation.x = st === 'idle' ? 0.14 : st === 'failed' ? -0.3 : st === 'stalled' ? -0.12 : 0;
    d.head.position.set(0, st === 'failed' ? 1.02 : 1.15, st === 'failed' ? -0.14 : 0);
    d.armL.rotation.x = d.armR.rotation.x = st === 'idle' ? -0.2 : 0.5;
    d.ring.visible = st === 'stalled' || st === 'failed';
    d.badge.visible = st === 'stalled' || st === 'failed' || st === 'idle';
    d.badge.material = st === 'failed' ? SP.alert : st === 'stalled' ? SP.warn : SP.zz;
    d.badge.scale.setScalar(st === 'idle' ? 0.36 : 0.44);
  }

  // ---------------------------------------------------------------- who gets a desk, and the floor plan
  function pick(state) {
    const now = api.now();
    return state.sessions.filter((s) => s.state === 'working' || s.state === 'idle' || s.state === 'stalled' || now - s.last < RECENT)
      .sort((a, b) => a.started - b.started).slice(0, MAX_PEOPLE);
  }
  function clearBuilding() {
    for (const d of desks.values()) if (d.group.parent) d.group.parent.remove(d.group);
    for (const o of [...building.children]) {
      building.remove(o);
      o.traverse((c) => { if (c.userData.own && c.material) { if (c.material.map) c.material.map.dispose(); c.material.dispose(); } });
    }
    $('.st-signs').innerHTML = '';
    rooms = [];
  }
  function layout(list, state) {
    clearBuilding();
    const byWs = new Map();
    for (const s of list) { const k = s.workspace || '~'; if (!byWs.has(k)) byWs.set(k, []); byWs.get(k).push(s); }
    const order = [...byWs.entries()].sort((a, b) => score(b[1]) - score(a[1]));
    const plans = order.map(([key, arr], i) => {
      const ids = new Set(arr.map((s) => s.id));
      const leads = arr.filter((s) => !s.parent || !ids.has(s.parent));
      const team = [];
      const walk = (p, d) => { for (const c of arr.filter((x) => x.parent === p.id)) { team.push(c); if (d < 6) walk(c, d + 1); } };
      for (const l of leads) walk(l, 0);
      const pods = Math.ceil(team.length / 2), podCols = Math.min(3, Math.max(1, pods)), podRows = pods ? Math.ceil(pods / podCols) : 0;
      const w = Math.max(6.2, Math.max(podCols * 2.7, leads.length * 2.0) + 1.8);
      const d = Math.max(ROOM_D_MIN, 3.0 + podRows * 3.3 + 2.4);
      const ws = state.workspaces.find((x) => x.id === key);
      return { key, arr, leads, team, podCols, w, d, name: key === '~' ? '?' : (ws ? ws.name : key), carpet: CARPET[i % CARPET.length], branches: ws ? ws.branches.filter((b) => b !== 'HEAD') : [] };
    });
    // lobby at the west end, offices on both sides of the corridor, filling whichever side is shorter
    const LOBBY = 6.5;
    let xN = LOBBY, xS = LOBBY;
    for (const pl of plans) {
      const north = xN <= xS;
      pl.side = north ? -1 : 1; pl.x0 = north ? xN : xS;
      if (north) xN += pl.w + 0.3; else xS += pl.w + 0.3;
    }
    const length = Math.max(xN, xS, LOBBY + 8);
    const corr = add(building, G.plane, M.corridor, length / 2, 0.003, 0, length, CORRIDOR, 1); corr.rotation.x = -Math.PI / 2;
    const lob = add(building, G.plane, M.lobby, LOBBY / 2, 0.004, 0, LOBBY, 9, 1); lob.rotation.x = -Math.PI / 2;
    add(building, G.box, M.desk, 2.4, 0.5, 0, 0.8, 1.0, 2.6);                     // reception counter
    add(building, G.box, M.wall, 0.3, WALL_H / 2, 0, 0.2, WALL_H, 9);               // lobby wall
    const sign = canvasTex(512, 96, (g, w) => { g.fillStyle = '#1d2127'; g.fillRect(0, 0, w, 96); g.fillStyle = '#ece8e0'; g.font = '600 52px "Segoe UI", sans-serif'; g.fillText('Agent Office', 22, 66); g.fillStyle = '#4fc08d'; g.fillRect(w - 46, 38, 18, 18); });
    const sg = new THREE.Mesh(G.plane, new THREE.MeshBasicMaterial({ map: sign })); sg.userData.own = true; sg.scale.set(3.2, 0.6, 1); sg.position.set(0.42, 0.95, 0); sg.rotation.y = Math.PI / 2; building.add(sg);
    plant(building, 1.0, 3.6); plant(building, 1.0, -3.6); plant(building, length - 0.6, 0.9);
    add(building, G.box, M.chair, 4.6, 0.25, 3.4, 2.0, 0.5, 0.8); add(building, G.box, M.chair, 4.6, 0.6, 3.75, 2.0, 0.6, 0.15);  // sofa
    for (const pl of plans) buildRoom(pl);
    world.updateMatrixWorld(true);
    fit(true);
  }
  function score(arr) { return arr.reduce((n, s) => n + (s.state === 'working' ? 3 : s.state === 'stalled' || s.state === 'failed' ? 2 : s.state === 'idle' ? 1 : 0), 0); }

  function buildRoom(pl) {
    const g = new THREE.Group();
    // local space: x across the room, z from the glass front (0) to the back wall (D). North offices are turned to face the corridor.
    g.position.set(pl.x0 + (pl.side < 0 ? pl.w : 0), 0, pl.side * CORRIDOR / 2);
    g.rotation.y = pl.side < 0 ? Math.PI : 0;
    building.add(g);
    const W = pl.w, D = pl.d;
    const floor = add(g, G.plane, mat(pl.carpet), W / 2, 0.006, D / 2, W, D, 1); floor.rotation.x = -Math.PI / 2;
    add(g, G.box, M.wall, W / 2, WALL_H / 2, D, W, WALL_H, 0.12);
    add(g, G.box, M.wall, 0, WALL_H / 2, D / 2, 0.12, WALL_H, D);
    add(g, G.box, M.wall, W, WALL_H / 2, D / 2, 0.12, WALL_H, D);
    const door = 1.3, seg = (W - door) / 2;
    add(g, G.box, M.glass, seg / 2, WALL_H / 2, 0, seg, WALL_H, 0.05);
    add(g, G.box, M.glass, W - seg / 2, WALL_H / 2, 0, seg, WALL_H, 0.05);
    add(g, G.box, M.trim, W / 2, WALL_H + 0.02, 0, W, 0.05, 0.08);
    plant(g, 0.5, D - 0.5); plant(g, W - 0.5, 0.6);
    whiteboard(g, W / 2, 0.9, D - 0.08, Math.PI, pl.name, pl.branches.length ? pl.branches : pl.arr.map((s) => s.label || s.name));
    const place = (s, x, z, rotY) => { const d0 = desks.get(s.id); if (!d0) return; d0.group.position.set(x, 0, z); d0.group.rotation.y = rotY; g.add(d0.group); };
    // leads at the back, looking at their team; the team in pods of two, facing each other
    const lw = W / (pl.leads.length + 1);
    pl.leads.forEach((s, i) => place(s, lw * (i + 1), D - 1.9, 0));
    const pw = W / pl.podCols;
    pl.team.forEach((s, i) => {
      const pod = Math.floor(i / 2), col = pod % pl.podCols, rowi = Math.floor(pod / pl.podCols);
      const x = pw * (col + 0.5), zc = 2.4 + rowi * 3.3;
      if (i % 2 === 0) place(s, x, zc - 0.55, Math.PI); else place(s, x, zc + 0.55, 0);
    });
    const el = document.createElement('button');
    el.className = 'st-sign'; el.type = 'button';
    $('.st-signs').appendChild(el);
    g.updateMatrixWorld(true);
    const doorWorld = g.localToWorld(new THREE.Vector3(W / 2, WALL_H + 0.35, 0));
    const center = g.localToWorld(new THREE.Vector3(W / 2, 0, D / 2));
    const room = { key: pl.key, name: pl.name, group: g, el, door: doorWorld, center, size: Math.max(W, D), arr: pl.arr };
    el.onclick = () => flyTo(room.center, room.size * 1.3 + 4);
    rooms.push(room);
    signText(room);
  }
  function signText(room) {
    const arr = room.arr.map((s) => (desks.get(s.id) || {}).s || s);
    const work = arr.filter((s) => s.state === 'working').length, bad = arr.filter((s) => s.state === 'stalled' || s.state === 'failed').length;
    room.el.classList.toggle('alarm', bad > 0);
    const h = '<b>' + esc(room.name) + '</b><span>' + (work ? '<i class="ok"></i>' + esc(api.t('room.working', { n: work })) : '') +
      (bad ? '<i class="bad"></i>' + esc(api.t('room.stalled', { n: bad })) : '') + (!work && !bad ? esc(arr.length === 1 ? api.t('room.agent') : api.t('room.agents', { n: arr.length })) : '') + '</span>';
    if (room.el._h !== h) { room.el.innerHTML = h; room.el._h = h; }
  }

  // ---------------------------------------------------------------- links: arcs from a lead to each subagent
  function buildLinks(list) {
    for (const l of links) { arcs.remove(l.line); l.line.geometry.dispose(); if (l.packet) arcs.remove(l.packet); }
    links = [];
    for (const s of list) {
      if (!s.parent || !desks.has(s.parent) || !desks.has(s.id)) continue;
      const a = headPos(desks.get(s.parent)), b = headPos(desks.get(s.id));
      const mid = a.clone().lerp(b, 0.5); mid.y += 1.2 + a.distanceTo(b) * 0.2;
      const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
      const geo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(28));
      const color = s.state === 'stalled' ? STATE.stalled : s.state === 'failed' ? STATE.failed : s.state === 'working' ? 0x7fd6ad : 0x5a6470;
      const line = new THREE.Line(geo, lineMat(color, s.state === 'done' ? 0.25 : 0.8));
      arcs.add(line);
      let packet = null;
      if (s.state === 'working') { packet = new THREE.Mesh(G.packet, mat(VENDOR[s.vendor] || VENDOR.other, 'b')); arcs.add(packet); }
      links.push({ line, packet, curve, child: s.id, t: (hash(s.id) % 100) / 100 });
    }
  }
  function headPos(d) { return d.group.localToWorld(new THREE.Vector3(0, 1.6, 0.6)); }

  // ---------------------------------------------------------------- update from the server state
  function update(state) {
    lastState = state;
    const list = pick(state);
    const ids = new Set(list.map((s) => s.id));
    for (const [id, d] of desks) if (!ids.has(id)) { if (d.group.parent) d.group.parent.remove(d.group); desks.delete(id); }
    for (const s of list) { let d = desks.get(s.id); if (!d) { d = makeDesk(s); desks.set(s.id, d); } applyState(d, s); }
    const key = list.map((s) => s.id + ':' + (s.workspace || '') + ':' + (s.parent || '')).join('|');
    if (key !== layoutKey) { layoutKey = key; layout(list, state); }
    world.updateMatrixWorld(true);
    buildLinks(list);
    for (const r of rooms) signText(r);
    renderPanel();
    toasts(list);
    if (selected && desks.has(selected)) renderCard(); else if (selected) closeCard();
    wake();
  }

  // ---------------------------------------------------------------- side panel: everyone in the office, by room
  const rank = (st) => ({ stalled: 0, failed: 1, working: 2, idle: 3, done: 4 })[st];
  function renderPanel() {
    let h = '';
    for (const r of rooms) {
      h += '<div class="st-room' + (r.el.classList.contains('alarm') ? ' alarm' : '') + '"><button class="st-rname" data-room="' + esc(r.key) + '">' + esc(r.name) + '</button>';
      const arr = r.arr.map((s) => desks.get(s.id) && desks.get(s.id).s).filter(Boolean).sort((a, b) => (rank(a.state) - rank(b.state)) || (a.started - b.started));
      for (const s of arr) {
        h += '<button class="st-agent ' + esc(s.state) + (selected === s.id ? ' sel' : '') + (s.parent ? ' sub' : '') + '" data-id="' + esc(s.id) + '">' +
          '<span class="dot ' + esc(s.state) + '"></span><span class="st-txt"><b>' + esc(s.label || s.name) + '</b><small>' + esc(s.last_action || s.task || '') + '</small></span></button>';
      }
      h += '</div>';
    }
    const list$ = $('.st-list');
    if (list$._h !== h) { list$.innerHTML = h; list$._h = h; }
  }
  $('.st-list').addEventListener('click', (e) => {
    const a = e.target.closest('[data-id]'); if (a) { select(a.dataset.id, true); return; }
    const r = e.target.closest('[data-room]'); if (r) { const room = rooms.find((x) => x.key === r.dataset.room); if (room) flyTo(room.center, room.size * 1.3 + 4); }
  });
  $('.st-list').addEventListener('mouseover', (e) => { const a = e.target.closest('[data-id]'); setHover(a ? desks.get(a.dataset.id) : null); });
  $('.st-list').addEventListener('mouseleave', () => setHover(null));

  // ---------------------------------------------------------------- alerts
  function toasts(list) {
    let h = '';
    for (const s of list) {
      if (s.state !== 'stalled' && s.state !== 'failed') continue;
      const msg = s.state === 'failed' ? api.t('studio.failed', { n: s.label || s.name }) : api.t('studio.quiet', { n: s.label || s.name, d: api.dur(api.now() - s.last) });
      h += '<button class="st-toast ' + s.state + '" data-id="' + esc(s.id) + '">' + esc(msg) + '</button>';
    }
    const box = $('.st-toasts');
    if (box._h !== h) { box.innerHTML = h; box._h = h; }
  }
  $('.st-toasts').addEventListener('click', (e) => { const a = e.target.closest('[data-id]'); if (a) select(a.dataset.id, true); });

  // ---------------------------------------------------------------- detail card with a live activity feed
  function select(id, flyThere) {
    selected = id;
    const d = desks.get(id);
    if (!d) { closeCard(); return; }
    if (flyThere) flyTo(d.group.getWorldPosition(new THREE.Vector3()), 9);
    feedFor = null; renderCard(); loadFeed(); renderPanel();
  }
  function closeCard() { selected = null; $('.st-card').hidden = true; clearTimeout(feedTimer); renderPanel(); }
  async function loadFeed() {
    clearTimeout(feedTimer);
    const id = selected; if (!id) return;
    if (!document.hidden) {
      try { const r = await fetch('api/trace/' + encodeURIComponent(id) + '?limit=12', { cache: 'no-store' }); if (r.ok && selected === id) { feed = await r.json(); feedFor = id; renderCard(); } } catch (e) { /* keep the last feed */ }
    }
    feedTimer = setTimeout(loadFeed, 4000);
  }
  function renderCard() {
    const d = desks.get(selected); if (!d) return;
    const s = d.s, card = $('.st-card');
    const parent = s.parent && desks.get(s.parent) ? desks.get(s.parent).s : null;
    const kids = lastState ? lastState.sessions.filter((x) => x.parent === s.id) : [];
    const rows = feedFor === s.id && feed
      ? (feed.rows.length ? feed.rows.slice().reverse().slice(0, 10).map((r) => '<li class="' + esc(r.err ? 'err' : r.kind) + '"><b>' + esc(r.kind === 'in' ? api.t('row.prompt') : r.tool) + '</b><span>' + esc(r.arg || r.text || r.res || '') + '</span></li>').join('') : '<li><span>' + esc(api.t('insp.noRows')) + '</span></li>')
      : '<li><span>' + esc(api.t('insp.loading')) + '</span></li>';
    const h = '<header><span class="dot ' + esc(s.state) + '"></span><h3>' + esc(s.label || s.name) + '</h3><button class="btn small" data-close>' + esc(api.t('studio.close')) + '</button></header>' +
      '<p class="st-state ' + esc(s.state) + '">' + esc(api.t('state.' + s.state) + (s.state_why ? ': ' + s.state_why : '')) + '</p>' +
      (s.task ? '<p class="st-task">' + esc(s.task) + '</p>' : '') +
      '<dl><div><dt>' + esc(api.t('insp.tool')) + '</dt><dd>' + esc(s.tool) + '</dd></div><div><dt>' + esc(api.t('insp.model')) + '</dt><dd>' + esc(api.modelName(s.model)) + '</dd></div>' +
      (s.user ? '<div><dt>' + esc(api.t('insp.user')) + '</dt><dd>' + esc(s.user) + '</dd></div>' : '') +
      (parent ? '<div><dt>' + esc(api.t('insp.parent')) + '</dt><dd><a href="#" data-goto="' + esc(parent.id) + '">' + esc(parent.label || parent.name) + '</a></dd></div>' : '') +
      (kids.length ? '<div><dt>' + esc(api.t('insp.children')) + '</dt><dd>' + kids.length + '</dd></div>' : '') +
      '<div><dt>' + esc(api.t('insp.tokens')) + '</dt><dd>' + esc(api.num(s.tokens.in + s.tokens.cache + s.tokens.out)) + '</dd></div></dl>' +
      '<h4>' + esc(api.t('studio.feed')) + '</h4><ul class="st-feed">' + rows + '</ul>' +
      '<button class="btn" data-open="' + esc(s.id) + '">' + esc(api.t('studio.open')) + '</button>';
    if (card._h !== h) { card.innerHTML = h; card._h = h; }
    card.hidden = false;
  }
  $('.st-card').addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) closeCard();
    const o = e.target.closest('[data-open]'); if (o) api.onOpen(o.dataset.open);
    const g = e.target.closest('[data-goto]'); if (g) { e.preventDefault(); select(g.dataset.goto, true); }
  });

  // ---------------------------------------------------------------- camera
  const orbit = { theta: 0.5, phi: 0.85, radius: 30, target: new THREE.Vector3() };
  let fly = null;
  function fit(instant) {
    const box = new THREE.Box3().setFromObject(building);
    if (box.isEmpty()) box.set(new THREE.Vector3(-4, 0, -4), new THREE.Vector3(4, 0, 4));
    const c = box.getCenter(new THREE.Vector3()); c.y = 0;
    const size = box.getSize(new THREE.Vector3());
    const r = Math.min(95, Math.max(12, Math.max(size.x * 0.85, size.z * 1.3) + 3));
    if (instant) { orbit.target.copy(c); orbit.radius = r; placeCamera(); } else flyTo(c, r);
  }
  function flyTo(target, radius) { fly = { t0: performance.now(), from: orbit.target.clone(), to: target.clone().setY(0), r0: orbit.radius, r1: radius }; wake(); }
  function placeCamera() {
    orbit.phi = Math.max(0.3, Math.min(1.32, orbit.phi));
    const r = orbit.radius;
    camera.position.set(orbit.target.x + r * Math.sin(orbit.phi) * Math.sin(orbit.theta), r * Math.cos(orbit.phi), orbit.target.z + r * Math.sin(orbit.phi) * Math.cos(orbit.theta));
    camera.lookAt(orbit.target);
  }
  const el = renderer.domElement;
  let drag = null;
  el.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false, pan: e.button === 2 || e.shiftKey }; el.setPointerCapture(e.pointerId); fly = null; });
  el.addEventListener('pointermove', (e) => {
    if (!drag) { setHover(deskAt(e)); return; }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.pan) {
      const k = orbit.radius * 0.0016, f = new THREE.Vector3(Math.sin(orbit.theta), 0, Math.cos(orbit.theta)), side = new THREE.Vector3(f.z, 0, -f.x);
      orbit.target.addScaledVector(side, -dx * k).addScaledVector(f, -dy * k);
    } else { orbit.theta -= dx * 0.005; orbit.phi -= dy * 0.005; }
    drag.x = e.clientX; drag.y = e.clientY; placeCamera(); wake();
  });
  el.addEventListener('pointerup', (e) => { if (drag && !drag.moved) { const d = deskAt(e); if (d) select(d.id, false); else closeCard(); } drag = null; });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('wheel', (e) => { e.preventDefault(); fly = null; orbit.radius = Math.max(5, Math.min(110, orbit.radius * (e.deltaY > 0 ? 1.1 : 0.9))); placeCamera(); wake(); }, { passive: false });
  $('.st-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'overview') fit(false);
    else { autoOrbit = !autoOrbit; b.setAttribute('aria-pressed', autoOrbit); wake(); }
  });

  // ---------------------------------------------------------------- picking and hover
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  function deskAt(e) {
    const r = el.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(building.children, true).find((h) => h.object.userData.deskId);
    return hit ? desks.get(hit.object.userData.deskId) : null;
  }
  function setHover(d) {
    if (d === hovered) return;
    if (hovered) hovered.torso.scale.setScalar(1);
    hovered = d; el.style.cursor = d ? 'pointer' : 'default';
    if (d) d.torso.scale.setScalar(1.12);
    const tip = $('.st-tip');
    if (d) { tip.textContent = (d.s.label || d.s.name) + ': ' + api.t('state.' + d.s.state); tip.hidden = false; } else tip.hidden = true;
    wake();
  }

  // ---------------------------------------------------------------- frame loop, on demand
  let raf = 0, lastFrame = 0, idleUntil = 0, disposed = false, prevTs = 0;
  const v = new THREE.Vector3();
  function wake() { idleUntil = performance.now() + 500; if (!raf && !disposed) raf = requestAnimationFrame(frame); }
  function frame(ts) {
    raf = 0;
    if (disposed) return;
    let moving = autoOrbit || !!fly;
    if (ts - lastFrame >= 33) {
      const dt = Math.min(0.1, (ts - (prevTs || ts)) / 1000); prevTs = ts; lastFrame = ts;
      const t = ts / 1000;
      if (fly) {
        const k = Math.min(1, (ts - fly.t0) / 700), e = 1 - Math.pow(1 - k, 3);
        orbit.target.lerpVectors(fly.from, fly.to, e); orbit.radius = fly.r0 + (fly.r1 - fly.r0) * e; placeCamera();
        if (k >= 1) fly = null;
      }
      if (autoOrbit) { orbit.theta += dt * 0.08; placeCamera(); }
      let alarm = false;
      for (const d of desks.values()) {
        if (d.state === 'working') {
          moving = true;
          d.armL.rotation.x = 0.5 + Math.sin(t * 9 + d.phase) * 0.13;
          d.armR.rotation.x = 0.5 + Math.sin(t * 9 + d.phase + 2) * 0.13;
          d.head.rotation.y = Math.sin(t * 0.6 + d.phase) * 0.3;
        } else if (d.state === 'stalled' || d.state === 'failed') {
          alarm = true;
          d.badge.position.y = 1.75 + Math.sin(t * 4 + d.phase) * 0.06;
          d.ring.scale.setScalar(1 + ((t * 0.8 + d.phase) % 1) * 0.5);
        } else if (d.state === 'idle') { d.badge.position.y = 1.7 + Math.sin(t * 1.5 + d.phase) * 0.05; moving = true; }
      }
      if (alarm) { moving = true; const p = 0.5 + 0.5 * Math.sin(t * 5); M.screenAlarm.color.setRGB(0.55 + 0.4 * p, 0.16 + 0.1 * p, 0.14); M.ring.opacity = 0.25 + 0.35 * p; }
      for (const c of Object.values(codeTex)) c.tex.offset.y -= dt * 0.12;
      for (const l of links) if (l.packet) { l.t = (l.t + dt * 0.45) % 1; l.packet.position.copy(l.curve.getPoint(l.t)); }
      renderer.render(scene, camera);
      // DOM: door signs and the hover tip follow the scene
      const r = el.getBoundingClientRect();
      for (const room of rooms) {
        v.copy(room.door).project(camera);
        const vis = v.z < 1 && Math.abs(v.x) < 1.2 && Math.abs(v.y) < 1.2;
        room.el.style.display = vis ? '' : 'none';
        if (vis) room.el.style.transform = 'translate(' + (((v.x + 1) / 2) * r.width).toFixed(1) + 'px,' + (((1 - v.y) / 2) * r.height).toFixed(1) + 'px) translate(-50%,-100%)';
      }
      if (hovered) {
        hovered.group.getWorldPosition(v); v.y += 2.1; v.project(camera);
        const tip = $('.st-tip'); tip.style.left = ((v.x + 1) / 2) * r.width + 'px'; tip.style.top = ((1 - v.y) / 2) * r.height + 'px';
      }
    } else moving = true;
    if (moving || ts < idleUntil) raf = requestAnimationFrame(frame);
  }

  function relabel() {
    $('.st-panel').setAttribute('aria-label', api.t('studio.agents'));
    $('.st-h').textContent = api.t('studio.agents');
    $('[data-act="overview"]').textContent = api.t('studio.overview');
    $('[data-act="orbit"]').textContent = api.t('studio.orbit');
    $('.st-hint').textContent = api.t('studio.hint');
    $('.st-list')._h = null; $('.st-toasts')._h = null; $('.st-card')._h = null;
    for (const r of rooms) r.el._h = null;
    if (lastState) update(lastState);
  }
  function resize() {
    const w = host.clientWidth || 1, h = host.clientHeight || 1;
    renderer.setSize(w, h, false); renderer.domElement.style.width = w + 'px'; renderer.domElement.style.height = h + 'px';
    camera.aspect = w / h; camera.updateProjectionMatrix(); wake();
  }
  const ro = new ResizeObserver(resize); ro.observe(host);
  const onVis = () => { if (!document.hidden) wake(); };
  document.addEventListener('visibilitychange', onVis);
  relabel(); resize(); placeCamera();

  function dispose() {
    disposed = true; cancelAnimationFrame(raf); ro.disconnect(); clearTimeout(feedTimer);
    document.removeEventListener('visibilitychange', onVis);
    clearBuilding();
    for (const l of links) l.line.geometry.dispose();
    for (const g of Object.values(G)) g.dispose();
    for (const m of mats.values()) m.dispose();
    for (const m of [M.screenAlarm, M.ring, ...Object.values(SP), ...Object.values(codeTex).map((c) => c.mat)]) m.dispose();
    for (const t of textures) t.dispose();
    ground.geometry.dispose();
    renderer.dispose(); renderer.forceContextLoss();
    host.innerHTML = '';
  }
  return { update, dispose, relabel };
}

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
