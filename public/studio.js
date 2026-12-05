// Studio: a small low-poly office where every agent sits at a desk, grouped by workspace.
// Loaded only when the Studio view is opened and torn down when it closes. It draws a frame only when
// something moves (a working agent, the camera, a hover), at most 30 frames per second, never while hidden.
import * as THREE from './vendor/three/three.module.js';

const VENDOR = { anthropic: 0xdba46c, openai: 0xb9c6d2, google: 0x6fa2f6, other: 0xa8b38a };
const STATE = { working: 0x4fc08d, idle: 0x8d97a3, stalled: 0xe5a43c, failed: 0xe2655d, done: 0x59616b };
const HAIR = [0x2b2118, 0x5a3b22, 0x1d1d1f, 0x8a6a45, 0x6b6f75];
const SKIN = [0xe8c4a0, 0xc99a74, 0x9b6b4b, 0xf0d2b6, 0x7a5038];
const DESK_W = 2.3, DESK_D = 2.7, PER_ROW = 4, ROOM_PAD = 1.1, ROOM_GAP = 1.6, MAX_PEOPLE = 60;
const RECENT = 2 * 3600e3;

export function mount(host, api) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'low-power', alpha: false });
  } catch (e) { return null; }
  if (!renderer.getContext()) return null;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x171a1f);
  host.appendChild(renderer.domElement);
  renderer.domElement.style.display = 'block';

  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden';
  host.appendChild(overlay);
  const hint = document.createElement('div');
  hint.textContent = api.t('studio.hint');
  hint.style.cssText = 'position:absolute;left:20px;bottom:16px;color:var(--ink-3);font-size:12px';
  overlay.appendChild(hint);
  const card = document.createElement('div');
  card.style.cssText = 'position:absolute;right:20px;top:20px;width:340px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px;pointer-events:auto;display:none';
  overlay.appendChild(card);
  const tip = document.createElement('div');
  tip.style.cssText = 'position:absolute;background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:4px 8px;font-size:12px;white-space:nowrap;display:none;transform:translate(-50%,-130%)';
  overlay.appendChild(tip);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x171a1f, 40, 90);
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 200);
  scene.add(new THREE.HemisphereLight(0xdfe6ee, 0x2a2f36, 1.6));
  const sun = new THREE.DirectionalLight(0xfff1dd, 1.6); sun.position.set(8, 14, 6); scene.add(sun);

  // ---- shared geometry and materials (one of each, reused by every desk)
  const G = {
    floor: new THREE.PlaneGeometry(1, 1),
    deskTop: new THREE.BoxGeometry(1.5, 0.06, 0.8), leg: new THREE.BoxGeometry(0.05, 0.72, 0.05),
    monitor: new THREE.BoxGeometry(0.62, 0.38, 0.04), stand: new THREE.BoxGeometry(0.05, 0.2, 0.05),
    seat: new THREE.BoxGeometry(0.5, 0.08, 0.5), back: new THREE.BoxGeometry(0.5, 0.55, 0.07),
    torso: new THREE.CylinderGeometry(0.17, 0.22, 0.5, 6), head: new THREE.IcosahedronGeometry(0.15, 0),
    arm: new THREE.BoxGeometry(0.08, 0.08, 0.36), thigh: new THREE.BoxGeometry(0.11, 0.11, 0.42), shin: new THREE.BoxGeometry(0.1, 0.42, 0.1),
    gem: new THREE.OctahedronGeometry(0.08, 0), hair: new THREE.IcosahedronGeometry(0.15, 0), shadow: new THREE.CircleGeometry(1, 16),
  };
  const matCache = new Map();
  const mat = (color, opts) => {
    const k = color + JSON.stringify(opts || {});
    if (!matCache.has(k)) matCache.set(k, new THREE.MeshLambertMaterial({ color, flatShading: true, ...(opts || {}) }));
    return matCache.get(k);
  };
  const M = {
    desk: mat(0xb08a63), leg: mat(0x3a4048), chair: mat(0x2c3138), screenOff: mat(0x22262c),
    shadow: new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.22, depthWrite: false }),
    pants: mat(0x343a44),
  };
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), mat(0x1c2026));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.001; scene.add(ground);

  const world = new THREE.Group(); scene.add(world);
  const desks = new Map();   // id -> desk object
  const roomLabels = [];     // { el, pos }
  let layoutKey = '', lastState = null, selected = null, hovered = null;

  function makeDesk(s) {
    const g = new THREE.Group();
    const top = new THREE.Mesh(G.deskTop, M.desk); top.position.y = 0.74; g.add(top);
    for (const [x, z] of [[-0.7, -0.35], [0.7, -0.35], [-0.7, 0.35], [0.7, 0.35]]) { const l = new THREE.Mesh(G.leg, M.leg); l.position.set(x, 0.36, z); g.add(l); }
    const stand = new THREE.Mesh(G.stand, M.leg); stand.position.set(0, 0.87, -0.22); g.add(stand);
    const screen = new THREE.Mesh(G.monitor, M.screenOff); screen.position.set(0, 1.12, -0.24); g.add(screen);
    const seat = new THREE.Mesh(G.seat, M.chair); seat.position.set(0, 0.46, 0.62); g.add(seat);
    const back = new THREE.Mesh(G.back, M.chair); back.position.set(0, 0.76, 0.86); g.add(back);
    const shadow = new THREE.Mesh(G.shadow, M.shadow); shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.002; shadow.scale.set(1.0, 0.85, 1); g.add(shadow);
    // the person: seated, facing the screen (-z)
    const p = new THREE.Group(); p.position.set(0, 0, 0.6); g.add(p);
    const skin = mat(SKIN[hash(s.id) % SKIN.length]);
    const shirt = mat(VENDOR[s.vendor] || VENDOR.other);
    const torso = new THREE.Mesh(G.torso, shirt); torso.position.y = 0.78; p.add(torso);
    const head = new THREE.Mesh(G.head, skin); head.position.y = 1.15; p.add(head);
    const hair = new THREE.Mesh(G.hair, mat(HAIR[hash(s.id + "h") % HAIR.length])); hair.position.set(0, 0.07, 0.02); hair.scale.set(1.08, 0.6, 1.08); head.add(hair);
    p.scale.setScalar(1.18);
    const armL = new THREE.Group(), armR = new THREE.Group();
    for (const [a, x] of [[armL, -0.2], [armR, 0.2]]) {
      a.position.set(x, 0.95, 0); const m = new THREE.Mesh(G.arm, shirt); m.position.z = -0.17; a.add(m); a.rotation.x = 0.5; p.add(a);
    }
    for (const x of [-0.09, 0.09]) {
      const th = new THREE.Mesh(G.thigh, M.pants); th.position.set(x, 0.52, -0.18); p.add(th);
      const sh = new THREE.Mesh(G.shin, M.pants); sh.position.set(x, 0.27, -0.38); p.add(sh);
    }
    const gem = new THREE.Mesh(G.gem, mat(STATE[s.state] || STATE.done, { emissive: STATE[s.state] || 0, emissiveIntensity: 0.6 }));
    gem.position.y = 1.5; p.add(gem);
    const d = { id: s.id, group: g, person: p, head, torso, armL, armR, gem, screen, shirt, phase: Math.random() * 6.28, state: '', vendor: '' };
    g.traverse((o) => { o.userData.deskId = s.id; });
    applyState(d, s);
    return d;
  }
  function applyState(d, s) {
    if (d.state !== s.state) {
      d.state = s.state;
      d.gem.material = mat(STATE[s.state] || STATE.done, { emissive: STATE[s.state] || 0, emissiveIntensity: 0.6 });
      d.gem.visible = s.state !== 'done';
      d.screen.material = s.state === 'working' || s.state === 'idle'
        ? mat(VENDOR[s.vendor] || VENDOR.other, { emissive: VENDOR[s.vendor] || VENDOR.other, emissiveIntensity: s.state === 'working' ? 0.55 : 0.18 })
        : M.screenOff;
      d.person.visible = s.state !== 'done' && s.state !== 'failed';
      // pose: working sits upright, waiting leans back, stalled slumps
      d.person.rotation.x = s.state === 'idle' ? 0.12 : s.state === 'stalled' ? -0.15 : 0;
      d.head.position.y = s.state === 'stalled' ? 1.1 : 1.15;
    }
    if (d.vendor !== s.vendor) {
      d.vendor = s.vendor;
      const m = mat(VENDOR[s.vendor] || VENDOR.other);
      d.torso.material = m; d.armL.children[0].material = m; d.armR.children[0].material = m;
    }
    d.s = s;
  }

  // ---- which agents get a desk: active ones and those that finished in the last two hours
  function pick(state) {
    const t = api.now();
    return state.sessions.filter((s) => s.state === 'working' || s.state === 'idle' || s.state === 'stalled' || t - s.last < RECENT)
      .sort((a, b) => (a.workspace || '').localeCompare(b.workspace || '') || (a.started - b.started)).slice(0, MAX_PEOPLE);
  }
  function layout(list, state) {
    // one room per workspace, children next to their parent
    const rooms = new Map();
    for (const s of list) { const k = s.workspace || '~'; if (!rooms.has(k)) rooms.set(k, []); rooms.get(k).push(s); }
    for (const [k, arr] of rooms) {
      const ids = new Set(arr.map((s) => s.id)), ordered = [];
      const add = (s) => { ordered.push(s); for (const c of arr.filter((x) => x.parent === s.id)) add(c); };
      for (const s of arr.filter((x) => !x.parent || !ids.has(x.parent))) add(s);
      rooms.set(k, ordered);
    }
    for (const r of roomLabels) r.el.remove();
    roomLabels.length = 0;
    for (const o of [...world.children]) if (o.userData.room) { world.remove(o); }
    let x = 0, z = 0, rowDepth = 0;
    const maxW = 26;
    const wsName = (k) => { const w = state.workspaces.find((w) => w.id === k); return w ? (k === '~' ? '?' : w.name) : k; };
    for (const [k, arr] of rooms) {
      const cols = Math.min(PER_ROW, arr.length), rows = Math.ceil(arr.length / PER_ROW);
      const w = cols * DESK_W + ROOM_PAD * 2, d = rows * DESK_D + ROOM_PAD * 2;
      if (x > 0 && x + w > maxW) { x = 0; z += rowDepth + ROOM_GAP; rowDepth = 0; }
      const rug = new THREE.Mesh(G.floor, mat(0x232830)); rug.rotation.x = -Math.PI / 2; rug.scale.set(w, d, 1);
      rug.position.set(x + w / 2, 0.001, z + d / 2); rug.userData.room = true; world.add(rug);
      const el = document.createElement('div');
      el.textContent = wsName(k);
      el.style.cssText = 'position:absolute;font:600 13px var(--display);color:var(--ink-2);transform:translate(-50%,-100%);white-space:nowrap';
      overlay.appendChild(el);
      roomLabels.push({ el, pos: new THREE.Vector3(x + w / 2, 0, z - 0.3) });
      arr.forEach((s, i) => {
        const d0 = desks.get(s.id); if (!d0) return;
        d0.group.position.set(x + ROOM_PAD + (i % PER_ROW) * DESK_W + DESK_W / 2, 0, z + ROOM_PAD + Math.floor(i / PER_ROW) * DESK_D + 0.6);
      });
      x += w + ROOM_GAP; rowDepth = Math.max(rowDepth, d);
    }
    fit();
  }

  function update(state) {
    lastState = state;
    const list = pick(state);
    const ids = new Set(list.map((s) => s.id));
    for (const [id, d] of desks) if (!ids.has(id)) { world.remove(d.group); desks.delete(id); }
    for (const s of list) {
      let d = desks.get(s.id);
      if (!d) { d = makeDesk(s); desks.set(s.id, d); world.add(d.group); }
      applyState(d, s);
    }
    const key = list.map((s) => s.id + ':' + (s.workspace || '')).join('|');
    if (key !== layoutKey) { layoutKey = key; layout(list, state); }
    if (selected) showCard(selected);
    wake();
  }

  // ---- camera: orbit around the middle of the office
  // start in front of the desks, a little to the side, so faces and screens are both visible
  const orbit = { theta: 2.45, phi: 0.92, radius: 24, target: new THREE.Vector3() };
  function fit() {
    const box = new THREE.Box3();
    for (const d of desks.values()) box.expandByPoint(d.group.position);
    if (box.isEmpty()) box.set(new THREE.Vector3(-3, 0, -3), new THREE.Vector3(3, 0, 3));
    box.getCenter(orbit.target);
    const size = box.getSize(new THREE.Vector3());
    orbit.radius = Math.min(70, Math.max(9, Math.max(size.x, size.z) * 1.05 + 5));
    placeCamera();
  }
  function placeCamera() {
    orbit.phi = Math.max(0.35, Math.min(1.35, orbit.phi));
    const r = orbit.radius;
    camera.position.set(
      orbit.target.x + r * Math.sin(orbit.phi) * Math.sin(orbit.theta),
      orbit.target.y + r * Math.cos(orbit.phi),
      orbit.target.z + r * Math.sin(orbit.phi) * Math.cos(orbit.theta));
    camera.lookAt(orbit.target);
  }
  const el = renderer.domElement;
  let drag = null;
  el.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false }; el.setPointerCapture(e.pointerId); });
  el.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      orbit.theta -= dx * 0.006; orbit.phi -= dy * 0.006; drag.x = e.clientX; drag.y = e.clientY;
      placeCamera(); wake();
    } else hover(e);
  });
  el.addEventListener('pointerup', (e) => { if (drag && !drag.moved) click(e); drag = null; });
  el.addEventListener('wheel', (e) => { e.preventDefault(); orbit.radius = Math.max(6, Math.min(90, orbit.radius * (e.deltaY > 0 ? 1.1 : 0.9))); placeCamera(); wake(); }, { passive: false });

  // ---- picking
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  function deskAt(e) {
    const r = el.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(world.children, true).find((h) => h.object.userData.deskId);
    return hit ? desks.get(hit.object.userData.deskId) : null;
  }
  function hover(e) {
    const d = deskAt(e);
    if (d === hovered) return;
    hovered = d; el.style.cursor = d ? 'pointer' : 'default';
    if (d) { tip.textContent = d.s.label || d.s.name; tip.style.display = 'block'; } else tip.style.display = 'none';
    wake();
  }
  function click(e) { const d = deskAt(e); selected = d ? d.id : null; if (d) showCard(d.id); else card.style.display = 'none'; }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  function showCard(id) {
    const d = desks.get(id); if (!d) { card.style.display = 'none'; return; }
    const s = d.s;
    card.innerHTML = '<div style="display:flex;gap:8px;align-items:center"><span class="dot ' + esc(s.state) + '"></span><b style="font:620 15px var(--display)">' + esc(s.label || s.name) + '</b></div>' +
      '<div style="color:var(--ink-2);font-size:13px;margin:6px 0 8px">' + esc(api.t('state.' + s.state) + (s.state_why ? ': ' + s.state_why : '')) + '</div>' +
      (s.task ? '<div style="font-size:13px;margin-bottom:8px;max-height:80px;overflow:hidden">' + esc(s.task) + '</div>' : '') +
      '<div style="font-size:12px;color:var(--ink-3);margin-bottom:10px">' + esc(s.tool) + ', ' + esc(api.modelName(s.model)) + (s.user ? ', ' + esc(s.user) : '') + '</div>' +
      '<button class="btn" data-open="' + esc(s.id) + '">' + esc(api.t('studio.open')) + '</button>';
    card.style.display = 'block';
  }
  card.addEventListener('click', (e) => { const b = e.target.closest('[data-open]'); if (b) api.onOpen(b.dataset.open); });

  // ---- frame loop on demand
  let raf = 0, lastFrame = 0, idleUntil = 0, disposed = false;
  const v = new THREE.Vector3();
  function wake() { idleUntil = performance.now() + 400; if (!raf && !disposed) raf = requestAnimationFrame(frame); }
  function frame(ts) {
    raf = 0;
    if (disposed) return;
    const anyWorking = [...desks.values()].some((d) => d.state === 'working' || d.state === 'stalled');
    if (ts - lastFrame >= 33) {
      lastFrame = ts;
      const t = ts / 1000;
      for (const d of desks.values()) {
        if (d.state === 'working') {
          d.armL.rotation.x = 0.5 + Math.sin(t * 9 + d.phase) * 0.12;
          d.armR.rotation.x = 0.5 + Math.sin(t * 9 + d.phase + 2) * 0.12;
          d.head.rotation.y = Math.sin(t * 0.7 + d.phase) * 0.25;
        }
        if (d.gem.visible) { d.gem.rotation.y = t * 1.5; d.gem.position.y = 1.5 + (d.state === 'stalled' ? Math.sin(t * 4 + d.phase) * 0.06 : 0); }
      }
      renderer.render(scene, camera);
      const r = el.getBoundingClientRect();
      for (const l of roomLabels) {
        v.copy(l.pos).project(camera);
        l.el.style.display = v.z < 1 ? 'block' : 'none';
        l.el.style.left = ((v.x + 1) / 2) * r.width + 'px'; l.el.style.top = ((1 - v.y) / 2) * r.height - 4 + 'px';
      }
      if (hovered) {
        v.copy(hovered.group.position); v.y += 1.8; v.project(camera);
        tip.style.left = ((v.x + 1) / 2) * r.width + 'px'; tip.style.top = ((1 - v.y) / 2) * r.height + 'px';
      }
    }
    if (anyWorking || ts < idleUntil) raf = requestAnimationFrame(frame);
  }

  function resize() {
    const w = host.clientWidth || 1, h = host.clientHeight || 1;
    renderer.setSize(w, h, false); renderer.domElement.style.width = w + 'px'; renderer.domElement.style.height = h + 'px';
    camera.aspect = w / h; camera.updateProjectionMatrix(); wake();
  }
  const ro = new ResizeObserver(resize); ro.observe(host);
  resize(); placeCamera();

  function dispose() {
    disposed = true; cancelAnimationFrame(raf); ro.disconnect();
    for (const g of Object.values(G)) g.dispose();
    for (const m of matCache.values()) m.dispose();
    M.shadow.dispose(); ground.geometry.dispose();
    renderer.dispose(); renderer.forceContextLoss();
    host.innerHTML = '';
  }
  return { update, dispose };
}

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
