// Studio: one floor of an office building. Every project gets its own glass-walled office off a central
// corridor, with a door sign, a whiteboard and a desk for every agent working on it. Lead agents sit at the
// back facing their team; arcs over the desks show who started whom, and small packets travel along them
// while a subagent works. Clicking an office smoothly flies the camera to frame it; clicking an agent desk
// or list entry focuses that agent and opens its details; Esc or the Overview button flies back out.
//
// Cost: this module is loaded only when the Studio view opens and is fully disposed when it closes.
// All character and furniture geometries and materials are shared, no shadows, no post-processing,
// pixel ratio capped at 1.25, and a frame is drawn only while something moves, at most 30 per second.
import * as THREE from './vendor/three/three.module.js';

const VENDOR = { anthropic: 0xdba46c, openai: 0xb9c6d2, google: 0x6fa2f6, other: 0xa8b38a };
const STATE = { working: 0x4fc08d, idle: 0x8d97a3, stalled: 0xe5a43c, failed: 0xe2655d, done: 0x59616b };

// Stylised worker palettes: 2-3 clothing colours per person, harmonised with vendor hue
const TOP_PALETTE = {
  anthropic: [0xd89b62, 0xc77e4c, 0xdfb17d, 0xb86f46],
  openai:    [0xa8bac9, 0x8da4b8, 0xc1cdd8, 0x7a93a8],
  google:    [0x5f96ed, 0x4c7fd4, 0x78abfa, 0x4b6fb8],
  other:     [0x97a879, 0x7e9468, 0xadb88d, 0x6f8760],
};
const ACCENT_PALETTE = [0xf2ede4, 0x2b313a, 0x364a63, 0x753c42, 0xdcc59e, 0x31524c, 0xe3d9c8, 0x4d3f59];
const PANTS_PALETTE  = [0x2b3446, 0x343840, 0x6e604f, 0x36463b, 0x473c35, 0x3b4b5f];
const SHOE_PALETTE   = [0x22252b, 0x4e392a, 0x2f3b4d, 0xd6d1c7];
const SKIN = [0xf0cfb5, 0xe3b895, 0xc9946e, 0xa7724f, 0x85553a, 0x66402c];
const HAIR = [0x241c16, 0x4c3320, 0x191a1d, 0x8c6840, 0x6c7178, 0xa6442c, 0x38281e];
// carpet tints, one per office: muted and distinct from the vendor colours
const CARPET = [0x2e4a48, 0x4a3a2c, 0x3b4630, 0x2f3d55, 0x4b3438, 0x3d3f46];
const WALL = 0xd9d4ca, WALL_H = 1.25, CORRIDOR = 3.2, ROOM_D_MIN = 7.5, MAX_PEOPLE = 70, RECENT = 2 * 3600e3;
const ACTIVE_STATES = new Set(['working', 'idle', 'stalled']);

const POSES = {
  working: { spineX: -0.07, spineZ: 0, headX: -0.03, headY: 0, headZ: 0, lArmX: 0.48, lArmZ: 0.04, lElbX: 1.24, lElbZ: 0.22, rArmX: 0.48, rArmZ: -0.04, rElbX: 1.24, rElbZ: -0.22 },
  idle:    { spineX: 0.11,  spineZ: 0, headX: -0.02, headY: 0, headZ: 0, lArmX: 0.14, lArmZ: 0.08, lElbX: 1.08, lElbZ: 0.24, rArmX: 0.34, rArmZ: -0.04, rElbX: 1.26, rElbZ: -0.06 },
  stalled: { spineX: -0.14, spineZ: 0.04, headX: 0.08, headY: -0.06, headZ: -0.15, lArmX: 0.44, lArmZ: 0.06, lElbX: 1.24, lElbZ: 0.20, rArmX: 0.82, rArmZ: -0.14, rElbX: 2.02, rElbZ: -0.28 },
  failed:  { spineX: -0.28, spineZ: 0, headX: 0.32, headY: 0, headZ: 0, lArmX: 0.90, lArmZ: 0.12, lElbX: 1.94, lElbZ: 0.26, rArmX: 0.90, rArmZ: -0.12, rElbX: 1.94, rElbZ: -0.26 },
  done:    { spineX: 0, spineZ: 0, headX: 0, headY: 0, headZ: 0, lArmX: 0.1, lArmZ: 0.06, lElbX: 1.0, lElbZ: 0.1, rArmX: 0.1, rArmZ: -0.06, rElbX: 1.0, rElbZ: -0.1 },
};

export function mount(host, api) {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'low-power' }); } catch (e) { return null; }
  if (!renderer.getContext()) return null;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  renderer.setClearColor(0x14171b);
  host.appendChild(renderer.domElement);
  renderer.domElement.style.cssText = 'display:block;position:absolute;inset:0';

  // ---------------------------------------------------------------- DOM overlay: side panel, focus bar, signs, detail card
  const ui = document.createElement('div');
  ui.className = 'st-ui';
  ui.innerHTML = '<aside class="st-panel"><h2 class="st-h"></h2><div class="st-list"></div></aside>' +
    '<div class="st-signs"></div>' +
    '<div class="st-focus" hidden><button class="btn st-back" data-act="overview"></button><span class="st-crumb"></span></div>' +
    '<div class="st-toasts" aria-live="polite"></div>' +
    '<section class="st-card" hidden></section>' +
    '<div class="st-bar"><button class="btn" data-act="overview"></button><button class="btn" data-act="orbit" aria-pressed="false"></button><span class="st-hint"></span></div>' +
    '<div class="st-tip" hidden></div>';
  host.appendChild(ui);
  const $ = (sel) => ui.querySelector(sel);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------------------------------------------------------------- scene & lighting
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x14171b, 55, 140);
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 260);
  scene.add(new THREE.HemisphereLight(0xdce7f5, 0x2a303a, 1.45));
  const sun = new THREE.DirectionalLight(0xfff2e0, 1.45); sun.position.set(14, 22, 16); scene.add(sun);
  const rim = new THREE.DirectionalLight(0x9fc2f0, 0.52); rim.position.set(-14, 12, -14); scene.add(rim);

  // Sculpted torso lathe profile (hip -> tapered waist -> rounded chest -> shoulder slope)
  const torsoPts = [
    new THREE.Vector2(0.01, 0.00), new THREE.Vector2(0.145, 0.01), new THREE.Vector2(0.138, 0.10),
    new THREE.Vector2(0.152, 0.22), new THREE.Vector2(0.175, 0.34), new THREE.Vector2(0.162, 0.415),
    new THREE.Vector2(0.105, 0.45), new THREE.Vector2(0.052, 0.46),
  ];

  const G = {
    plane: new THREE.PlaneGeometry(1, 1), box: new THREE.BoxGeometry(1, 1, 1),
    // Desk & monitor
    deskTop: new THREE.BoxGeometry(1.44, 0.055, 0.76), leg: new THREE.BoxGeometry(0.045, 0.72, 0.045),
    deskCross: new THREE.BoxGeometry(1.26, 0.032, 0.032),
    monitor: new THREE.BoxGeometry(0.66, 0.40, 0.032), screen: new THREE.PlaneGeometry(0.60, 0.34),
    stand: new THREE.BoxGeometry(0.052, 0.22, 0.042), standBase: new THREE.BoxGeometry(0.24, 0.018, 0.16),
    keyboard: new THREE.BoxGeometry(0.42, 0.018, 0.145), keyStrip: new THREE.BoxGeometry(0.38, 0.008, 0.105),
    mousePad: new THREE.BoxGeometry(0.22, 0.006, 0.20), mouse: new THREE.CapsuleGeometry(0.025, 0.034, 4, 8),
    notebook: new THREE.BoxGeometry(0.19, 0.016, 0.25),
    // Ergonomic swivel chair
    chairSeat: new THREE.BoxGeometry(0.46, 0.068, 0.44), chairBack: new THREE.BoxGeometry(0.44, 0.46, 0.058),
    chairSpine: new THREE.BoxGeometry(0.075, 0.36, 0.045), chairStem: new THREE.CylinderGeometry(0.028, 0.034, 0.37, 8),
    chairFoot: new THREE.BoxGeometry(0.042, 0.028, 0.25), chairArm: new THREE.BoxGeometry(0.044, 0.028, 0.27),
    chairArmPost: new THREE.BoxGeometry(0.032, 0.20, 0.032),
    // Stylised person anatomy
    pelvis: new THREE.CapsuleGeometry(0.095, 0.14, 6, 10),
    torso: new THREE.LatheGeometry(torsoPts, 16),
    collar: new THREE.TorusGeometry(0.068, 0.022, 8, 14),
    belt: new THREE.TorusGeometry(0.132, 0.015, 6, 16),
    scarf: new THREE.TorusGeometry(0.084, 0.024, 8, 14),
    neck: new THREE.CylinderGeometry(0.044, 0.052, 0.11, 10),
    head: new THREE.SphereGeometry(0.128, 16, 12),
    ear: new THREE.SphereGeometry(0.026, 8, 6),
    eye: new THREE.SphereGeometry(0.014, 8, 6),
    brow: new THREE.BoxGeometry(0.033, 0.008, 0.010),
    nose: new THREE.SphereGeometry(0.014, 6, 6),
    glassesRim: new THREE.TorusGeometry(0.031, 0.0055, 6, 12),
    glassesBridge: new THREE.BoxGeometry(0.022, 0.0055, 0.0055),
    hpBand: new THREE.TorusGeometry(0.136, 0.013, 6, 16, Math.PI),
    hpCup: new THREE.CylinderGeometry(0.040, 0.040, 0.026, 10),
    // Hairstyles
    hairCap: new THREE.SphereGeometry(0.134, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.49),
    hairBack: new THREE.SphereGeometry(0.128, 14, 10),
    hairFringe: new THREE.CapsuleGeometry(0.028, 0.105, 5, 8),
    hairBob: new THREE.CapsuleGeometry(0.038, 0.155, 6, 8),
    hairPony: new THREE.CapsuleGeometry(0.040, 0.175, 6, 8),
    hairBun: new THREE.SphereGeometry(0.062, 12, 10),
    hairTie: new THREE.TorusGeometry(0.040, 0.010, 6, 10),
    hairPuff: new THREE.SphereGeometry(0.052, 10, 8),
    // Articulated arms & hands
    shoulder: new THREE.SphereGeometry(0.056, 10, 8),
    upperArm: new THREE.CapsuleGeometry(0.044, 0.135, 6, 10),
    elbow: new THREE.SphereGeometry(0.041, 8, 8),
    forearmUpper: new THREE.CapsuleGeometry(0.040, 0.065, 6, 10),
    forearmLower: new THREE.CapsuleGeometry(0.034, 0.105, 6, 10),
    cuff: new THREE.TorusGeometry(0.040, 0.011, 6, 10),
    palm: new THREE.BoxGeometry(0.060, 0.056, 0.022),
    fingers: new THREE.BoxGeometry(0.054, 0.044, 0.018),
    thumb: new THREE.CapsuleGeometry(0.010, 0.022, 4, 6),
    // Legs & shoes
    thigh: new THREE.CapsuleGeometry(0.066, 0.24, 6, 10),
    knee: new THREE.SphereGeometry(0.058, 8, 8),
    calf: new THREE.CapsuleGeometry(0.047, 0.28, 6, 10),
    shoe: new THREE.CapsuleGeometry(0.045, 0.105, 6, 10),
    // Props & indicators
    pot: new THREE.CylinderGeometry(0.22, 0.16, 0.36, 10), leaves: new THREE.DodecahedronGeometry(0.38, 1),
    mug: new THREE.CylinderGeometry(0.044, 0.038, 0.095, 10), mugHandle: new THREE.TorusGeometry(0.024, 0.007, 6, 10, Math.PI),
    ring: new THREE.RingGeometry(0.56, 0.72, 28), focusRing: new THREE.RingGeometry(0.50, 0.60, 32),
    packet: new THREE.SphereGeometry(0.065, 8, 6),
  };

  const mats = new Map();
  const mat = (color, kind, extra) => {
    const k = (kind || 's') + ':' + color + (extra ? JSON.stringify(extra) : '');
    if (!mats.has(k)) {
      if (kind === 'b') mats.set(k, new THREE.MeshBasicMaterial({ color, ...(extra || {}) }));
      else if (kind === 'f') mats.set(k, new THREE.MeshLambertMaterial({ color, flatShading: true, ...(extra || {}) }));
      else mats.set(k, new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.04, ...(extra || {}) }));
    }
    return mats.get(k);
  };
  const lineMat = (color, opacity) => {
    const k = 'line' + color + ':' + opacity;
    if (!mats.has(k)) mats.set(k, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    return mats.get(k);
  };
  const M = {
    desk: mat(0xb58f68, 's', { roughness: 0.68 }), leg: mat(0x363c45, 's', { roughness: 0.45, metalness: 0.35 }),
    chair: mat(0x2b3038, 's', { roughness: 0.82 }), chairMetal: mat(0x4c5460, 's', { roughness: 0.38, metalness: 0.5 }),
    keyboard: mat(0x23272e, 's', { roughness: 0.65 }), keycap: mat(0x474f5c, 's', { roughness: 0.7 }),
    mousePad: mat(0x282d35, 's', { roughness: 0.9 }), notebook: mat(0xe3dccb, 's', { roughness: 0.85 }),
    eye: mat(0x1b1e24, 's', { roughness: 0.3 }), glasses: mat(0x242830, 's', { roughness: 0.35, metalness: 0.5 }),
    hp: mat(0x2b3038, 's', { roughness: 0.5, metalness: 0.2 }), hpPad: mat(0x4a525e, 's', { roughness: 0.85 }),
    wall: mat(WALL, 's', { roughness: 0.88 }), trim: mat(0x8f8a80, 's', { roughness: 0.65, metalness: 0.15 }),
    glass: mat(0xbfd8e6, 's', { transparent: true, opacity: 0.17, depthWrite: false, roughness: 0.15, metalness: 0.1 }),
    corridor: mat(0x2a2e34, 's', { roughness: 0.9 }), lobby: mat(0x34312c, 's', { roughness: 0.88 }),
    screenOff: mat(0x1b1e22, 'b'), screenAlarm: new THREE.MeshBasicMaterial({ color: 0xe2655d }),
    ring: new THREE.MeshBasicMaterial({ color: 0xe2655d, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide }),
    focusRing: new THREE.MeshBasicMaterial({ color: 0x6fa2f6, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide }),
    hoverRing: new THREE.MeshBasicMaterial({ color: 0xece8e0, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide }),
    roomFocus: new THREE.LineBasicMaterial({ color: 0x6fa2f6, transparent: true, opacity: 0.9 }),
    roomHover: new THREE.LineBasicMaterial({ color: 0xece8e0, transparent: true, opacity: 0.45 }),
    pot: mat(0xc9c2b4, 's', { roughness: 0.85 }), leaves: mat(0x4b7a48, 's', { roughness: 0.82 }), mug: mat(0xece6da, 's', { roughness: 0.35 }),
    // Dark office material variants (shared via mat(), no per-mesh cloning)
    wallDark: mat(darken(WALL, 0.34), 's', { roughness: 0.92 }), trimDark: mat(0x32302d, 's', { roughness: 0.78, metalness: 0.1 }),
    glassDark: mat(0x4a667a, 's', { transparent: true, opacity: 0.25, depthWrite: false, roughness: 0.2, metalness: 0.1 }),
    deskDark: mat(0x433528, 's', { roughness: 0.82 }), legDark: mat(0x191c21, 's', { roughness: 0.65, metalness: 0.2 }),
    chairDark: mat(0x16191e, 's', { roughness: 0.9 }), chairMetalDark: mat(0x22262c, 's', { roughness: 0.55, metalness: 0.35 }),
    keyboardDark: mat(0x13161a, 's', { roughness: 0.8 }), keycapDark: mat(0x21252c, 's', { roughness: 0.85 }),
    mousePadDark: mat(0x14171c, 's', { roughness: 0.95 }), notebookDark: mat(0x524f49, 's', { roughness: 0.92 }),
    potDark: mat(0x4a4842, 's', { roughness: 0.9 }), leavesDark: mat(0x213520, 's', { roughness: 0.9 }), mugDark: mat(0x54524e, 's', { roughness: 0.55 }),
    // Active office warm unlit ceiling glow & wall-top strips (no real lights, no shadows)
    ceilGlow: mat(0xfff0d4, 'b', { transparent: true, opacity: 0.055, depthWrite: false, side: THREE.DoubleSide }),
    lightStrip: mat(0xffe9c2, 'b', { transparent: true, opacity: 0.72 }),
  };

  const textures = [];
  function canvasTex(w, h, draw, track = true) {
    const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 2;
    if (track) textures.push(t);
    return t;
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
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(500, 500), mat(0x191c21, 's', { roughness: 0.95 })); ground.rotation.x = -Math.PI / 2; ground.position.y = -0.02; scene.add(ground);
  const building = new THREE.Group(); world.add(building);
  const arcs = new THREE.Group(); world.add(arcs);

  const desks = new Map(); // id -> desk
  let rooms = [];          // { key, name, group, el, door, center, w, d, side, size, border, arr }
  let links = [];          // { line, packet, curve, child, t }
  let layoutKey = '', lastState = null, selected = null, hovered = null, hoveredRoom = null;
  let focusMode = 'overview', focusedRoomKey = null;
  let autoOrbit = false, feedTimer = 0, feedFor = null, feed = null;

  // ---------------------------------------------------------------- props
  function add(parent, geo, material, x, y, z, sx, sy, sz) {
    const m = new THREE.Mesh(geo, material); m.position.set(x, y, z); if (sx != null) m.scale.set(sx, sy, sz); parent.add(m); return m;
  }
  function plant(parent, x, z) {
    const pot = add(parent, G.pot, M.pot, x, 0.18, z);
    const l = add(parent, G.leaves, M.leaves, x, 0.68, z, 0.95, 1.2, 0.95);
    l.rotation.y = (x + z) * 0.7;
    return { pot, leaves: l };
  }
  function whiteboard(parent, x, y, z, rotY, title, lines) {
    const t = canvasTex(256, 128, (g, w, h) => {
      g.fillStyle = '#f2efe8'; g.fillRect(0, 0, w, h); g.strokeStyle = '#9a958b'; g.lineWidth = 4; g.strokeRect(2, 2, w - 4, h - 4);
      g.fillStyle = '#26303a'; g.font = '600 22px "Segoe UI", sans-serif'; g.fillText(String(title).slice(0, 20), 12, 32);
      g.font = '15px "Segoe UI", sans-serif'; g.fillStyle = '#4b5866';
      lines.slice(0, 4).forEach((l, i) => g.fillText('• ' + String(l).slice(0, 28), 14, 58 + i * 19));
    }, false);
    const m = new THREE.Mesh(G.plane, new THREE.MeshBasicMaterial({ map: t })); m.scale.set(1.9, 0.95, 1); m.position.set(x, y, z); m.rotation.y = rotY; m.userData.own = true; parent.add(m); return m;
  }

  // ---------------------------------------------------------------- stylised worker & desk (faces -z in local space)
  function buildHair(head, hairMat, accentMat, style) {
    const cap = add(head, G.hairCap, hairMat, 0, 0.022, 0.012, 0.98, 1.04, 1.02);
    cap.rotation.x = 0.28;
    add(head, G.hairBack, hairMat, 0, 0.018, 0.042, 0.94, 0.92, 0.78);
    if (style === 0) {
      // Neat short crop with soft upper forehead fringe
      const f = add(head, G.hairFringe, hairMat, 0, 0.105, -0.062, 1.05, 0.72, 0.85);
      f.rotation.z = Math.PI / 2; f.rotation.y = 0.08;
    } else if (style === 1) {
      // Side-parted swept style
      const f = add(head, G.hairFringe, hairMat, 0.025, 0.110, -0.056, 1.12, 0.78, 0.88);
      f.rotation.set(0.12, 0.18, Math.PI / 2 - 0.18);
      add(head, G.hairPuff, hairMat, -0.075, 0.082, 0.0, 0.88, 0.82, 1.02);
    } else if (style === 2) {
      // Shoulder-length sleek bob
      add(head, G.hairBack, hairMat, 0, -0.028, 0.048, 1.02, 1.08, 0.84);
      const bL = add(head, G.hairBob, hairMat, -0.094, -0.042, 0.032, 0.68, 0.96, 1.06); bL.rotation.z = 0.06;
      const bR = add(head, G.hairBob, hairMat, 0.094, -0.042, 0.032, 0.68, 0.96, 1.06); bR.rotation.z = -0.06;
      const f = add(head, G.hairFringe, hairMat, 0, 0.104, -0.058, 1.04, 0.64, 0.78); f.rotation.z = Math.PI / 2;
    } else if (style === 3) {
      // High ponytail with hair tie
      const tie = add(head, G.hairTie, accentMat, 0, 0.055, 0.126); tie.rotation.x = 0.4;
      const pony = add(head, G.hairPony, hairMat, 0, -0.035, 0.165, 1.0, 1.05, 0.95); pony.rotation.x = -0.35;
    } else if (style === 4) {
      // Neat top bun
      const tie = add(head, G.hairTie, accentMat, 0, 0.126, 0.055); tie.rotation.x = Math.PI / 2 + 0.35;
      add(head, G.hairBun, hairMat, 0, 0.156, 0.064, 1.02, 0.92, 1.02);
    } else {
      // Curly / wavy crown volume
      const pts = [[0, 0.125, -0.012], [-0.078, 0.106, -0.005], [0.078, 0.106, -0.005], [-0.072, 0.082, 0.072], [0.072, 0.082, 0.072], [0, 0.112, 0.072], [-0.098, 0.045, 0.035], [0.098, 0.045, 0.035]];
      for (const [x, y, z] of pts) add(head, G.hairPuff, hairMat, x, y, z, 0.90, 0.86, 0.90);
    }
  }

  function buildArm(side, sleeveMat, cuffMat, skinMat, rolled) {
    const sign = side === 'L' ? -1 : 1;
    const arm = new THREE.Group();
    arm.position.set(sign * 0.174, 0.398, -0.005);
    const sh = add(arm, G.shoulder, sleeveMat, 0, 0, 0);
    const up = add(arm, G.upperArm, sleeveMat, 0, -0.108, 0);
    const elbow = new THREE.Group();
    elbow.position.set(0, -0.215, 0);
    arm.add(elbow);
    const ej = add(elbow, G.elbow, sleeveMat, 0, 0, 0);
    const fu = add(elbow, G.forearmUpper, sleeveMat, 0, -0.052, 0);
    let fl, cuff;
    if (rolled) {
      cuff = add(elbow, G.cuff, cuffMat, 0, -0.095, 0); cuff.rotation.x = Math.PI / 2;
      fl = add(elbow, G.forearmLower, skinMat, 0, -0.150, 0);
    } else {
      fl = add(elbow, G.forearmLower, sleeveMat, 0, -0.140, 0);
      cuff = add(elbow, G.cuff, cuffMat, 0, -0.195, 0); cuff.rotation.x = Math.PI / 2;
    }
    const hand = new THREE.Group();
    hand.position.set(0, -0.215, 0);
    elbow.add(hand);
    add(hand, G.palm, skinMat, 0, -0.026, 0);
    const fg = add(hand, G.fingers, skinMat, 0, -0.064, 0.008); fg.rotation.x = 0.28;
    const th = add(hand, G.thumb, skinMat, -sign * 0.033, -0.026, 0.006); th.rotation.z = sign * 0.42;
    return { arm, elbow, hand, sleeveMeshes: rolled ? [sh, up, ej, fu] : [sh, up, ej, fu, fl], cuff };
  }

  function outfitColors(id, vendor) {
    const pal = TOP_PALETTE[vendor] || TOP_PALETTE.other;
    const top = pal[hash(id + 'top') % pal.length];
    const accent = ACCENT_PALETTE[hash(id + 'acc') % ACCENT_PALETTE.length];
    const pants = PANTS_PALETTE[hash(id + 'pan') % PANTS_PALETTE.length];
    const shoe = SHOE_PALETTE[hash(id + 'sho') % SHOE_PALETTE.length];
    const style = hash(id + 'sty') % 3; // 0: blazer/cardigan, 1: crewneck+collar, 2: vest+shirt
    return { top, accent, pants, shoe, style };
  }

  function makeDesk(s) {
    const g = new THREE.Group();
    // Desk & accessories
    const deskTop = add(g, G.deskTop, M.desk, 0, 0.74, 0);
    const legMeshes = [];
    for (const [x, z] of [[-0.65, -0.32], [0.65, -0.32], [-0.65, 0.32], [0.65, 0.32]]) legMeshes.push(add(g, G.leg, M.leg, x, 0.36, z));
    legMeshes.push(add(g, G.deskCross, M.leg, 0, 0.66, -0.32));
    legMeshes.push(add(g, G.standBase, M.leg, 0, 0.775, -0.24));
    legMeshes.push(add(g, G.stand, M.leg, 0, 0.88, -0.25));
    legMeshes.push(add(g, G.monitor, M.leg, 0, 1.09, -0.24));
    const screen = add(g, G.screen, M.screenOff, 0, 1.09, -0.222);
    // Keyboard & mouse
    const kb = add(g, G.keyboard, M.keyboard, -0.02, 0.777, 0.11);
    const ks = add(g, G.keyStrip, M.keycap, -0.02, 0.788, 0.105);
    const mp = add(g, G.mousePad, M.mousePad, 0.34, 0.771, 0.12);
    const mouse = add(g, G.mouse, M.keyboard, 0.34, 0.785, 0.12, 1, 1, 0.65); mouse.rotation.x = Math.PI / 2;
    const mugMeshes = [], notebookMeshes = [];
    const propRoll = hash(s.id + 'p') % 3;
    if (propRoll !== 2) {
      const mx = propRoll === 0 ? 0.54 : -0.52, mz = propRoll === 0 ? -0.04 : -0.02;
      mugMeshes.push(add(g, G.mug, M.mug, mx, 0.815, mz));
      const mh = add(g, G.mugHandle, M.mug, mx + 0.042, 0.815, mz); mh.rotation.z = -Math.PI / 2;
      mugMeshes.push(mh);
    }
    if (propRoll !== 0) {
      const nb = add(g, G.notebook, M.notebook, -0.48, 0.776, 0.14); nb.rotation.y = 0.12;
      notebookMeshes.push(nb);
    }
    // Ergonomic swivel chair
    const chair = new THREE.Group(); chair.position.set(0, 0, 0.50); g.add(chair);
    const chairMeshes = [
      add(chair, G.chairSeat, M.chair, 0, 0.475, 0),
      add(chair, G.chairBack, M.chair, 0, 0.79, 0.21),
    ];
    const chairMetalMeshes = [
      add(chair, G.chairSpine, M.chairMetal, 0, 0.59, 0.22),
      add(chair, G.chairStem, M.chairMetal, 0, 0.24, 0),
    ];
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      const f = add(chair, G.chairFoot, M.chairMetal, Math.sin(a) * 0.12, 0.03, Math.cos(a) * 0.12);
      f.rotation.y = a;
      chairMetalMeshes.push(f);
    }
    for (const sx of [-0.255, 0.255]) {
      chairMetalMeshes.push(add(chair, G.chairArmPost, M.chairMetal, sx, 0.57, 0.02));
      chairMeshes.push(add(chair, G.chairArm, M.chair, sx, 0.675, 0.0));
    }
    const furniture = {
      desk: [deskTop], leg: legMeshes, chair: chairMeshes, chairMetal: chairMetalMeshes,
      keyboard: [kb, mouse], keycap: [ks], mousePad: [mp], mug: mugMeshes, notebook: notebookMeshes,
    };

    // Floor indicators (alarm pulse, focus halo, hover halo)
    const ring = add(g, G.ring, M.ring, 0, 0.014, 0.30); ring.rotation.x = -Math.PI / 2; ring.visible = false;
    const focusRing = add(g, G.focusRing, M.focusRing, 0, 0.016, 0.30); focusRing.rotation.x = -Math.PI / 2; focusRing.visible = false;
    const hoverRing = add(g, G.focusRing, M.hoverRing, 0, 0.015, 0.30); hoverRing.rotation.x = -Math.PI / 2; hoverRing.visible = false;

    // Stylised seated worker (local origin at chair center, faces -Z)
    const p = new THREE.Group(); p.position.set(0, 0, 0.47); p.scale.setScalar(1.06); g.add(p);
    const oc = outfitColors(s.id, s.vendor);
    const skinMat = mat(SKIN[hash(s.id + 'sk') % SKIN.length], 's', { roughness: 0.72 });
    const hairMat = mat(HAIR[hash(s.id + 'hr') % HAIR.length], 's', { roughness: 0.65 });
    const topMat = mat(oc.top, 's', { roughness: 0.80 });
    const accentMat = mat(oc.accent, 's', { roughness: 0.78 });
    const pantsMat = mat(oc.pants, 's', { roughness: 0.85 });
    const shoeMat = mat(oc.shoe, 's', { roughness: 0.62 });

    // Pelvis, thighs, calves, shoes (grounded on seat & carpet)
    const pelv = add(p, G.pelvis, pantsMat, 0, 0.505, 0.02); pelv.rotation.z = Math.PI / 2;
    for (const sx of [-0.092, 0.092]) {
      const th = add(p, G.thigh, pantsMat, sx, 0.51, -0.14); th.rotation.x = Math.PI / 2;
      add(p, G.knee, pantsMat, sx, 0.505, -0.30);
      add(p, G.calf, pantsMat, sx, 0.285, -0.32);
      const sh = add(p, G.shoe, shoeMat, sx, 0.042, -0.37, 1.0, 0.75, 1.0); sh.rotation.x = Math.PI / 2;
    }

    // Articulated upper body (spine pivot at waist)
    const spine = new THREE.Group(); spine.position.set(0, 0.54, 0.01); p.add(spine);
    const torsoMat = oc.style === 2 ? accentMat : topMat;
    const sleeveMat = oc.style === 1 ? accentMat : topMat;
    const innerMat = oc.style === 2 ? topMat : accentMat;

    const torso = add(spine, G.torso, torsoMat, 0, 0, 0, 1.18, 1.0, 0.80);
    const belt = add(spine, G.belt, shoeMat, 0, 0.025, 0, 1.16, 0.82, 1.0); belt.rotation.x = Math.PI / 2;
    const collar = add(spine, G.collar, innerMat, 0, 0.448, 0); collar.rotation.x = Math.PI / 2;
    if (oc.style === 0) {
      // Soft knit scarf / layered neckline
      const sc = add(spine, G.scarf, innerMat, 0, 0.435, -0.006, 1.08, 0.92, 1.0); sc.rotation.x = Math.PI / 2 + 0.14;
    }

    // Neck & head
    add(spine, G.neck, skinMat, 0, 0.485, 0);
    const head = new THREE.Group(); head.position.set(0, 0.615, 0); spine.add(head);
    add(head, G.head, skinMat, 0, 0, 0, 0.94, 1.07, 0.98);
    add(head, G.ear, skinMat, -0.118, -0.005, 0.008, 0.55, 1.0, 0.85);
    add(head, G.ear, skinMat, 0.118, -0.005, 0.008, 0.55, 1.0, 0.85);
    // Clean minimal facial features
    add(head, G.eye, M.eye, -0.042, 0.012, -0.116);
    add(head, G.eye, M.eye, 0.042, 0.012, -0.116);
    add(head, G.brow, hairMat, -0.042, 0.042, -0.116);
    add(head, G.brow, hairMat, 0.042, 0.042, -0.116);
    add(head, G.nose, skinMat, 0, -0.016, -0.124, 0.8, 0.9, 0.8);

    // Hair & optional accessories
    buildHair(head, hairMat, innerMat, hash(s.id + 'hs') % 6);
    const accRoll = hash(s.id + 'ac') % 6;
    if (accRoll === 0 || accRoll === 3) {
      // Stylised glasses
      add(head, G.glassesRim, M.glasses, -0.042, 0.012, -0.124);
      add(head, G.glassesRim, M.glasses, 0.042, 0.012, -0.124);
      add(head, G.glassesBridge, M.glasses, 0, 0.016, -0.125);
    } else if (accRoll === 1) {
      // Studio headphones
      add(head, G.hpBand, M.hp, 0, 0.025, 0.005);
      const cL = add(head, G.hpCup, M.hp, -0.132, 0.0, 0.005); cL.rotation.z = Math.PI / 2;
      const cR = add(head, G.hpCup, M.hp, 0.132, 0.0, 0.005); cR.rotation.z = Math.PI / 2;
    }

    // Articulated arms & hands
    const rolled = (hash(s.id + 'sl') % 2) === 0;
    const armL = buildArm('L', sleeveMat, innerMat, skinMat, rolled);
    const armR = buildArm('R', sleeveMat, innerMat, skinMat, rolled);
    spine.add(armL.arm); spine.add(armR.arm);

    const badge = new THREE.Sprite(SP.alert); badge.scale.set(0.42, 0.42, 1); badge.position.set(0, 1.62, 0); badge.visible = false; p.add(badge);
    const initPose = { ...(POSES[s.state] || POSES.idle) };
    const topTargets = oc.style === 2
      ? [collar, ...armL.sleeveMeshes, ...armR.sleeveMeshes]
      : oc.style === 1
        ? [torso]
        : [torso, ...armL.sleeveMeshes, ...armR.sleeveMeshes];

    const d = {
      id: s.id, group: g, person: p, spine, head, armL, armR, screen, ring, focusRing, hoverRing, badge,
      topTargets, furniture, outfitStyle: oc.style, pose: initPose, phase: (hash(s.id) % 628) / 100, state: '', vendor: s.vendor, roomKey: null, dark: false, s,
    };
    g.traverse((o) => { o.userData.deskId = s.id; });
    applyPose(d, initPose);
    applyState(d, s);
    return d;
  }

  function applyPose(d, p) {
    d.spine.rotation.set(p.spineX, 0, p.spineZ);
    d.head.rotation.set(p.headX, p.headY, p.headZ);
    d.armL.arm.rotation.set(p.lArmX, 0, p.lArmZ);
    d.armL.elbow.rotation.set(p.lElbX, 0, p.lElbZ);
    d.armR.arm.rotation.set(p.rArmX, 0, p.rArmZ);
    d.armR.elbow.rotation.set(p.rElbX, 0, p.rElbZ);
  }

  function applyDeskScreen(d) {
    const st = d.state;
    if (d.dark) {
      d.screen.material = M.screenOff;
      d.ring.visible = false;
      d.badge.visible = false;
    } else {
      d.screen.material = st === 'working' || st === 'idle' ? (codeTex[d.vendor] || codeTex.other).mat : st === 'stalled' || st === 'failed' ? M.screenAlarm : M.screenOff;
      d.ring.visible = st === 'stalled' || st === 'failed';
      d.badge.visible = st === 'stalled' || st === 'failed' || st === 'idle';
    }
  }

  function setDeskDark(d, dark) {
    d.dark = dark;
    const f = d.furniture;
    for (const m of f.desk) m.material = dark ? M.deskDark : M.desk;
    for (const m of f.leg) m.material = dark ? M.legDark : M.leg;
    for (const m of f.chair) m.material = dark ? M.chairDark : M.chair;
    for (const m of f.chairMetal) m.material = dark ? M.chairMetalDark : M.chairMetal;
    for (const m of f.keyboard) m.material = dark ? M.keyboardDark : M.keyboard;
    for (const m of f.keycap) m.material = dark ? M.keycapDark : M.keycap;
    for (const m of f.mousePad) m.material = dark ? M.mousePadDark : M.mousePad;
    for (const m of f.mug) m.material = dark ? M.mugDark : M.mug;
    for (const m of f.notebook) m.material = dark ? M.notebookDark : M.notebook;
    applyDeskScreen(d);
  }

  function applyState(d, s) {
    d.s = s;
    let vendorChanged = false;
    if (d.vendor !== s.vendor) {
      d.vendor = s.vendor;
      vendorChanged = true;
      const oc = outfitColors(s.id, s.vendor);
      const m = mat(oc.top, 's', { roughness: 0.80 });
      for (const mesh of d.topTargets) mesh.material = m;
    }
    if (d.state === s.state) {
      if (vendorChanged) applyDeskScreen(d);
      return;
    }
    d.state = s.state;
    const st = s.state;
    d.person.visible = st !== 'done';
    d.badge.material = st === 'failed' ? SP.alert : st === 'stalled' ? SP.warn : SP.zz;
    d.badge.scale.setScalar(st === 'idle' ? 0.34 : 0.42);
    applyDeskScreen(d);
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
      o.traverse((c) => {
        if (c.userData.ownGeo && c.geometry) c.geometry.dispose();
        if (c.userData.own && c.material) { if (c.material.map) c.material.map.dispose(); c.material.dispose(); }
      });
    }
    $('.st-signs').innerHTML = '';
    rooms = [];
  }
  function layout(list, state) {
    const firstLayout = rooms.length === 0;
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
    const sign = canvasTex(512, 96, (g, w) => { g.fillStyle = '#1d2127'; g.fillRect(0, 0, w, 96); g.fillStyle = '#ece8e0'; g.font = '600 52px "Segoe UI", sans-serif'; g.fillText('Agent Office', 22, 66); g.fillStyle = '#4fc08d'; g.fillRect(w - 46, 38, 18, 18); }, false);
    const sg = new THREE.Mesh(G.plane, new THREE.MeshBasicMaterial({ map: sign })); sg.userData.own = true; sg.scale.set(3.2, 0.6, 1); sg.position.set(0.42, 0.95, 0); sg.rotation.y = Math.PI / 2; building.add(sg);
    plant(building, 1.0, 3.6); plant(building, 1.0, -3.6); plant(building, length - 0.6, 0.9);
    add(building, G.box, M.chair, 4.6, 0.25, 3.4, 2.0, 0.5, 0.8); add(building, G.box, M.chair, 4.6, 0.6, 3.75, 2.0, 0.6, 0.15);  // sofa
    for (const pl of plans) buildRoom(pl);
    world.updateMatrixWorld(true);
    if (firstLayout || focusMode === 'overview') fit(firstLayout);
    else if (focusedRoomKey && !rooms.some((r) => r.key === focusedRoomKey && r.active)) focusOverview(false);
    syncFocusVisuals();
  }
  function score(arr) { return arr.reduce((n, s) => n + (s.state === 'working' ? 3 : s.state === 'stalled' || s.state === 'failed' ? 2 : s.state === 'idle' ? 1 : 0), 0); }

  function isRoomActive(room) {
    return room.arr.some((s) => {
      const live = (desks.get(s.id) || {}).s || s;
      return ACTIVE_STATES.has(live.state);
    });
  }

  function syncRoomActive(room) {
    const active = isRoomActive(room);
    if (room.active === active) return false;
    room.active = active;
    room.floor.material = active ? mat(room.carpet, 's', { roughness: 0.94 }) : mat(darken(room.carpet, 0.34), 's', { roughness: 0.96 });
    for (const m of room.walls) m.material = active ? M.wall : M.wallDark;
    room.trim.material = active ? M.trim : M.trimDark;
    for (const m of room.glasses) m.material = active ? M.glass : M.glassDark;
    for (const m of room.pots) m.material = active ? M.pot : M.potDark;
    for (const m of room.leaves) m.material = active ? M.leaves : M.leavesDark;
    room.board.material.color.setHex(active ? 0xffffff : 0x4b515a);
    room.glow.visible = active;
    for (const s of room.arr) {
      const d = desks.get(s.id);
      if (d) setDeskDark(d, !active);
    }
    room.el.classList.toggle('dark', !active);
    room.el.disabled = !active;
    room.el.tabIndex = active ? 0 : -1;
    if (!active) {
      room.border.visible = false;
      if (hoveredRoom === room) { hoveredRoom = null; $('.st-tip').hidden = true; renderer.domElement.style.cursor = 'default'; }
      if (hovered && hovered.roomKey === room.key) { hovered.hoverRing.visible = false; hovered = null; $('.st-tip').hidden = true; renderer.domElement.style.cursor = 'default'; }
    }
    return true;
  }

  function buildRoom(pl) {
    const g = new THREE.Group();
    // local space: x across the room, z from the glass front (0) to the back wall (D). North offices are turned to face the corridor.
    g.position.set(pl.x0 + (pl.side < 0 ? pl.w : 0), 0, pl.side * CORRIDOR / 2);
    g.rotation.y = pl.side < 0 ? Math.PI : 0;
    building.add(g);
    const W = pl.w, D = pl.d;
    const floor = add(g, G.plane, mat(pl.carpet, 's', { roughness: 0.94 }), W / 2, 0.006, D / 2, W, D, 1); floor.rotation.x = -Math.PI / 2;
    const walls = [
      add(g, G.box, M.wall, W / 2, WALL_H / 2, D, W, WALL_H, 0.12),
      add(g, G.box, M.wall, 0, WALL_H / 2, D / 2, 0.12, WALL_H, D),
      add(g, G.box, M.wall, W, WALL_H / 2, D / 2, 0.12, WALL_H, D),
    ];
    const door = 1.3, seg = (W - door) / 2;
    const glasses = [
      add(g, G.box, M.glass, seg / 2, WALL_H / 2, 0, seg, WALL_H, 0.05),
      add(g, G.box, M.glass, W - seg / 2, WALL_H / 2, 0, seg, WALL_H, 0.05),
    ];
    for (const gl of glasses) gl.userData.isGlass = true;
    const trim = add(g, G.box, M.trim, W / 2, WALL_H + 0.02, 0, W, 0.05, 0.08);
    // Warm unlit ceiling light wash + wall-top light strips shown while the office is active
    const glow = new THREE.Group();
    const ceilWash = add(glow, G.plane, M.ceilGlow, W / 2, WALL_H + 0.01, D / 2, W - 0.16, D - 0.16, 1); ceilWash.rotation.x = -Math.PI / 2;
    add(glow, G.box, M.lightStrip, W / 2, WALL_H - 0.04, D - 0.075, W - 0.16, 0.032, 0.025);
    add(glow, G.box, M.lightStrip, 0.075, WALL_H - 0.04, D / 2, 0.025, 0.032, D - 0.16);
    add(glow, G.box, M.lightStrip, W - 0.075, WALL_H - 0.04, D / 2, 0.025, 0.032, D - 0.16);
    glow.traverse((o) => { o.userData.noHit = true; });
    g.add(glow);
    // Subtle architectural highlight border on the floor for hover / focus
    const bPts = [new THREE.Vector3(0.08, 0.024, 0.08), new THREE.Vector3(W - 0.08, 0.024, 0.08), new THREE.Vector3(W - 0.08, 0.024, D - 0.08), new THREE.Vector3(0.08, 0.024, D - 0.08)];
    const borderGeo = new THREE.BufferGeometry().setFromPoints(bPts);
    const border = new THREE.LineLoop(borderGeo, M.roomFocus);
    border.userData.ownGeo = true;
    border.userData.noHit = true;
    border.visible = false;
    g.add(border);

    const p1 = plant(g, 0.5, D - 0.5), p2 = plant(g, W - 0.5, 0.6);
    const pots = [p1.pot, p2.pot], leaves = [p1.leaves, p2.leaves];
    const board = whiteboard(g, W / 2, 0.9, D - 0.08, Math.PI, pl.name, pl.branches.length ? pl.branches : pl.arr.map((s) => s.label || s.name));
    const place = (s, x, z, rotY) => {
      const d0 = desks.get(s.id); if (!d0) return;
      d0.group.position.set(x, 0, z); d0.group.rotation.y = rotY; d0.roomKey = pl.key;
      g.add(d0.group);
    };
    // leads at the back, looking at their team; the team in pods of two, facing each other
    const lw = W / (pl.leads.length + 1);
    pl.leads.forEach((s, i) => place(s, lw * (i + 1), D - 1.9, 0));
    const pw = W / pl.podCols;
    pl.team.forEach((s, i) => {
      const pod = Math.floor(i / 2), col = pod % pl.podCols, rowi = Math.floor(pod / pl.podCols);
      const x = pw * (col + 0.5), zc = 2.4 + rowi * 3.3;
      if (i % 2 === 0) place(s, x, zc - 0.55, Math.PI); else place(s, x, zc + 0.55, 0);
    });
    // Tag every object in the office with roomKey so clicking anywhere in the office focuses it
    g.traverse((o) => { o.userData.roomKey = pl.key; });

    const el = document.createElement('button');
    el.className = 'st-sign'; el.type = 'button';
    $('.st-signs').appendChild(el);
    g.updateMatrixWorld(true);
    const doorWorld = g.localToWorld(new THREE.Vector3(W / 2, WALL_H + 0.35, 0));
    const center = g.localToWorld(new THREE.Vector3(W / 2, 0, D / 2));
    const room = {
      key: pl.key, name: pl.name, group: g, el, door: doorWorld, center, w: W, d: D, side: pl.side, size: Math.max(W, D),
      carpet: pl.carpet, floor, walls, trim, glasses, pots, leaves, board, glow, border, active: null, arr: pl.arr,
    };
    el.onclick = () => { if (room.active) focusRoom(room.key); };
    rooms.push(room);
    syncRoomActive(room);
    signText(room);
  }
  function signText(room) {
    const arr = room.arr.map((s) => (desks.get(s.id) || {}).s || s);
    const work = arr.filter((s) => s.state === 'working').length, bad = arr.filter((s) => s.state === 'stalled' || s.state === 'failed').length;
    room.el.classList.toggle('alarm', !!room.active && bad > 0);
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
  function headPos(d) { return d.group.localToWorld(new THREE.Vector3(0, 1.48, 0.54)); }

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
    let activeChanged = false;
    for (const r of rooms) if (syncRoomActive(r)) activeChanged = true;
    buildLinks(list);
    for (const r of rooms) signText(r);
    if (selected && (!desks.has(selected) || desks.get(selected).dark)) closeCard(false);
    const focusedRoom = focusedRoomKey ? rooms.find((r) => r.key === focusedRoomKey) : null;
    if (focusedRoom && !focusedRoom.active) focusOverview(false);
    else if (activeChanged) syncFocusVisuals();
    renderPanel();
    renderFocusBar();
    toasts(list);
    if (selected && desks.has(selected) && !desks.get(selected).dark) renderCard();
    wake();
  }

  // ---------------------------------------------------------------- side panel: everyone in the office, by room
  const rank = (st) => ({ stalled: 0, failed: 1, working: 2, idle: 3, done: 4 })[st];
  function renderPanel() {
    let h = '';
    for (const r of rooms) {
      const dark = !r.active;
      const cls = 'st-room' + (dark ? ' dark' : '') + (r.active && r.el.classList.contains('alarm') ? ' alarm' : '') + (r.active && focusedRoomKey === r.key ? ' focused' : '');
      h += '<div class="' + cls + '">' + (dark
        ? '<div class="st-rname">' + esc(r.name) + '</div>'
        : '<button class="st-rname" data-room="' + esc(r.key) + '">' + esc(r.name) + '</button>');
      const arr = r.arr.map((s) => desks.get(s.id) && desks.get(s.id).s).filter(Boolean).sort((a, b) => (rank(a.state) - rank(b.state)) || (a.started - b.started));
      for (const s of arr) {
        if (dark) {
          h += '<div class="st-agent ' + esc(s.state) + (s.parent ? ' sub' : '') + '">' +
            '<span class="dot ' + esc(s.state) + '"></span><span class="st-txt"><b>' + esc(s.label || s.name) + '</b><small>' + esc(s.last_action || s.task || '') + '</small></span></div>';
        } else {
          h += '<button class="st-agent ' + esc(s.state) + (selected === s.id ? ' sel' : '') + (s.parent ? ' sub' : '') + '" data-id="' + esc(s.id) + '">' +
            '<span class="dot ' + esc(s.state) + '"></span><span class="st-txt"><b>' + esc(s.label || s.name) + '</b><small>' + esc(s.last_action || s.task || '') + '</small></span></button>';
        }
      }
      h += '</div>';
    }
    const list$ = $('.st-list');
    if (list$._h !== h) { list$.innerHTML = h; list$._h = h; }
  }
  $('.st-list').addEventListener('click', (e) => {
    const a = e.target.closest('[data-id]'); if (a) { focusAgent(a.dataset.id); return; }
    const r = e.target.closest('[data-room]'); if (r) focusRoom(r.dataset.room);
  });
  $('.st-list').addEventListener('mouseover', (e) => {
    const a = e.target.closest('[data-id]');
    if (a) { const d = desks.get(a.dataset.id); setHover(d && !d.dark ? d : null, null); return; }
    const r = e.target.closest('[data-room]');
    const rm = r ? rooms.find((x) => x.key === r.dataset.room) : null;
    setHover(null, rm && rm.active ? rm : null);
  });
  $('.st-list').addEventListener('mouseleave', () => setHover(null, null));

  // ---------------------------------------------------------------- focus bar & visuals
  function syncFocusVisuals() {
    const isFocused = focusMode !== 'overview';
    ui.classList.toggle('focused', isFocused);
    const barOv = $('.st-bar [data-act="overview"]');
    if (barOv) barOv.classList.toggle('st-ov-active', isFocused);
    for (const r of rooms) {
      const isF = !!r.active && r.key === focusedRoomKey;
      const isH = !!r.active && hoveredRoom === r && !isF;
      r.border.visible = isF || isH;
      r.border.material = isF ? M.roomFocus : M.roomHover;
      r.el.classList.toggle('focused', isF);
      r.el.classList.toggle('focus', isF);
      r.el.classList.toggle('dim', !!r.active && isFocused && !isF);
    }
    for (const d of desks.values()) {
      d.focusRing.visible = !d.dark && selected === d.id;
      d.hoverRing.visible = !d.dark && hovered === d && selected !== d.id;
    }
    renderFocusBar();
    renderPanel();
    wake();
  }
  function renderFocusBar() {
    const bar = $('.st-focus');
    if (focusMode === 'overview') { bar.hidden = true; return; }
    const room = rooms.find((r) => r.key === focusedRoomKey);
    const d = selected ? desks.get(selected) : null;
    let crumb = '';
    if (room) {
      crumb += '<button class="st-crumb-room" data-room="' + esc(room.key) + '">' + esc(room.name) + '</button>';
    }
    if (d) {
      crumb += (room ? '<span class="st-crumb-sep">›</span>' : '') + '<span class="st-crumb-agent">' + esc(d.s.label || d.s.name) + '</span>';
    }
    const cEl = $('.st-crumb');
    if (cEl._h !== crumb) { cEl.innerHTML = crumb; cEl._h = crumb; }
    bar.hidden = false;
  }
  $('.st-focus').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="overview"]')) { focusOverview(false); return; }
    const r = e.target.closest('[data-room]'); if (r) focusRoom(r.dataset.room);
  });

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
  $('.st-toasts').addEventListener('click', (e) => { const a = e.target.closest('[data-id]'); if (a) focusAgent(a.dataset.id); });

  // ---------------------------------------------------------------- detail card with a live activity feed
  function roomTheta(room) { return room.side < 0 ? 0.24 : Math.PI - 0.24; }
  function panelOffset(radius, theta, cardOpen) {
    const cw = host.clientWidth || 1;
    const panelEl = $('.st-panel'), cardEl = $('.st-card');
    const leftPx = (panelEl && panelEl.offsetWidth ? panelEl.offsetWidth : 270) + 12;
    const rightPx = cardOpen ? ((cardEl && cardEl.offsetWidth ? cardEl.offsetWidth : 330) + 12) : 0;
    const shiftPx = (leftPx - rightPx) / 2;
    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const visW = 2 * radius * Math.tan(vFov / 2) * camera.aspect;
    const shiftWorld = (shiftPx / cw) * visW;
    // Camera screen-right vector in XZ is (cos(theta), 0, -sin(theta)); shifting target opposite centres the subject in the free area
    return new THREE.Vector3(-Math.cos(theta) * shiftWorld, 0, Math.sin(theta) * shiftWorld);
  }
  function roomFraming(room, cardOpen) {
    const cw = host.clientWidth || 1, ch = host.clientHeight || 1;
    const panelEl = $('.st-panel'), cardEl = $('.st-card');
    const leftPx = (panelEl && panelEl.offsetWidth ? panelEl.offsetWidth : 270) + 12;
    const rightPx = cardOpen ? ((cardEl && cardEl.offsetWidth ? cardEl.offsetWidth : 330) + 12) : 0;
    const freeWFrac = Math.max(0.35, (cw - leftPx - rightPx) / cw);
    const freeHFrac = Math.max(0.5, (ch - 60) / ch);
    const theta = roomTheta(room), phi = 0.9;
    const cosT = Math.abs(Math.cos(theta)), sinT = Math.abs(Math.sin(theta));
    const spanW = room.w * cosT + room.d * sinT;
    const projD = room.d * cosT + room.w * sinT;
    const spanH = projD * Math.cos(phi) + 1.6 * Math.sin(phi);
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    const fill = 1.0; // the span estimate is conservative (near edges look larger), so 1.0 fills about 80% of the free area
    const rH = spanH / (2 * tanHalf * fill * freeHFrac);
    const rW = spanW / (2 * tanHalf * camera.aspect * fill * freeWFrac);
    const radius = Math.max(8.5, Math.min(60, Math.max(rH, rW)));
    const target = room.center.clone().add(panelOffset(radius, theta, cardOpen));
    target.y = 0.45;
    return { target, radius, theta, phi };
  }
  function focusAgent(id) {
    const d = desks.get(id);
    if (!d) { closeCard(false); return; }
    if (d.dark) return;
    const prevRoomKey = focusedRoomKey;
    selected = id;
    focusMode = 'agent';
    focusedRoomKey = d.roomKey;
    stopOrbit();
    const room = rooms.find((r) => r.key === d.roomKey);
    const deskBase = d.group.localToWorld(new THREE.Vector3(0, 0.90, 0.16));
    const candA = d.group.localToWorld(new THREE.Vector3(2.8, 0, -1.05));
    const candB = d.group.localToWorld(new THREE.Vector3(-2.8, 0, -1.05));
    const pickPos = room && candB.distanceToSquared(room.center) < candA.distanceToSquared(room.center) ? candB : candA;
    const theta = Math.atan2(pickPos.x - deskBase.x, pickPos.z - deskBase.z);
    const deskR = 4.2;
    const deskTarget = deskBase.clone().add(panelOffset(deskR, theta, true));
    feedFor = null; renderCard(); loadFeed(); syncFocusVisuals();
    const flyDesk = () => flyTo(deskTarget, deskR, theta, 0.96, 12, 36, 520);
    if (room && prevRoomKey !== room.key) {
      const f = roomFraming(room, true);
      flyTo(f.target, f.radius, f.theta, f.phi, f.radius * 1.6, f.radius * 4.0, 480, flyDesk);
    } else {
      flyDesk();
    }
  }
  function focusRoom(roomKey) {
    const room = rooms.find((r) => r.key === roomKey);
    if (!room || !room.active) return;
    selected = null;
    $('.st-card').hidden = true;
    clearTimeout(feedTimer);
    focusMode = 'room';
    focusedRoomKey = room.key;
    stopOrbit();
    const f = roomFraming(room, false);
    flyTo(f.target, f.radius, f.theta, f.phi, f.radius * 1.6, f.radius * 4.0);
    syncFocusVisuals();
  }
  function focusOverview(instant) {
    selected = null;
    $('.st-card').hidden = true;
    clearTimeout(feedTimer);
    focusMode = 'overview';
    focusedRoomKey = null;
    stopOrbit();
    fit(instant);
    syncFocusVisuals();
  }
  function closeCard(pullBackToRoom = true) {
    selected = null;
    $('.st-card').hidden = true;
    clearTimeout(feedTimer);
    if (pullBackToRoom && focusMode === 'agent' && focusedRoomKey) {
      focusRoom(focusedRoomKey);
    } else {
      if (focusMode === 'agent') focusMode = focusedRoomKey ? 'room' : 'overview';
      syncFocusVisuals();
    }
  }
  function stopOrbit() {
    if (!autoOrbit) return;
    autoOrbit = false;
    const b = $('[data-act="orbit"]');
    if (b) b.setAttribute('aria-pressed', 'false');
  }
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
    if (e.target.closest('[data-close]')) closeCard(true);
    const o = e.target.closest('[data-open]'); if (o) api.onOpen(o.dataset.open);
    const g = e.target.closest('[data-goto]'); if (g) { e.preventDefault(); focusAgent(g.dataset.goto); }
  });

  // ---------------------------------------------------------------- camera
  const orbit = { theta: 0.48, phi: 0.88, radius: 30, target: new THREE.Vector3() };
  let fly = null;
  function fit(instant) {
    const box = new THREE.Box3().setFromObject(building);
    if (box.isEmpty()) box.set(new THREE.Vector3(-4, 0, -4), new THREE.Vector3(4, 0, 4));
    const c = box.getCenter(new THREE.Vector3()); c.y = 0;
    const size = box.getSize(new THREE.Vector3());
    const r = Math.min(95, Math.max(13, Math.max(size.x * 0.85, size.z * 1.32) + 3.5));
    if (instant) {
      orbit.target.copy(c); orbit.radius = r; orbit.theta = 0.48; orbit.phi = 0.88;
      scene.fog.near = 55; scene.fog.far = 140;
      placeCamera();
    } else {
      flyTo(c, r, 0.48, 0.88, 55, 140);
    }
  }
  function shortestDelta(from, to) {
    let d = (to - from) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return d;
  }
  function flyTo(target, radius, theta, phi, fogNear, fogFar, dur, onDone) {
    const th1 = theta != null ? orbit.theta + shortestDelta(orbit.theta, theta) : orbit.theta;
    const ph1 = phi != null ? phi : orbit.phi;
    fly = {
      t0: performance.now(), dur: dur || 760,
      from: orbit.target.clone(), to: target.clone(),
      r0: orbit.radius, r1: radius,
      th0: orbit.theta, th1, ph0: orbit.phi, ph1,
      fn0: scene.fog.near, fn1: fogNear != null ? fogNear : 55,
      ff0: scene.fog.far, ff1: fogFar != null ? fogFar : 140,
      onDone: onDone || null,
    };
    wake();
  }
  function placeCamera() {
    orbit.phi = Math.max(0.28, Math.min(1.34, orbit.phi));
    const r = orbit.radius;
    camera.position.set(
      orbit.target.x + r * Math.sin(orbit.phi) * Math.sin(orbit.theta),
      orbit.target.y + r * Math.cos(orbit.phi),
      orbit.target.z + r * Math.sin(orbit.phi) * Math.cos(orbit.theta)
    );
    camera.lookAt(orbit.target);
  }

  const el = renderer.domElement;
  let drag = null;
  el.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false, pan: e.button === 2 || e.shiftKey }; el.setPointerCapture(e.pointerId); fly = null; });
  el.addEventListener('pointermove', (e) => {
    if (!drag) { const hit = pickAt(e); setHover(hit.desk, hit.room); return; }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.pan) {
      const k = orbit.radius * 0.0016, f = new THREE.Vector3(Math.sin(orbit.theta), 0, Math.cos(orbit.theta)), side = new THREE.Vector3(f.z, 0, -f.x);
      orbit.target.addScaledVector(side, -dx * k).addScaledVector(f, -dy * k);
    } else { orbit.theta -= dx * 0.005; orbit.phi -= dy * 0.005; }
    drag.x = e.clientX; drag.y = e.clientY; placeCamera(); wake();
  });
  el.addEventListener('pointerup', (e) => {
    if (drag && !drag.moved) {
      const hit = pickAt(e);
      if (hit.dark) {
        // Dark offices are not interactive
      } else if (hit.desk) {
        focusAgent(hit.desk.id);
      } else if (hit.room) {
        focusRoom(hit.room.key);
      } else if (selected) {
        closeCard(false);
      }
    }
    drag = null;
  });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('wheel', (e) => { e.preventDefault(); fly = null; orbit.radius = Math.max(2.6, Math.min(115, orbit.radius * (e.deltaY > 0 ? 1.1 : 0.9))); placeCamera(); wake(); }, { passive: false });
  $('.st-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'overview') focusOverview(false);
    else { autoOrbit = !autoOrbit; b.setAttribute('aria-pressed', autoOrbit); wake(); }
  });

  // ---------------------------------------------------------------- picking and hover (desks and glass offices)
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  function isVisible(o) { while (o) { if (!o.visible) return false; o = o.parent; } return true; }
  function pickAt(e) {
    const r = el.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hits = ray.intersectObjects(building.children, true);
    let glassRoom = null;
    for (const h of hits) {
      if (h.object.userData.noHit || !isVisible(h.object)) continue;
      if (h.object.userData.deskId) {
        const d = desks.get(h.object.userData.deskId);
        if (d) {
          const rm = rooms.find((x) => x.key === d.roomKey) || null;
          if (glassRoom && rm !== glassRoom) return { desk: null, room: glassRoom, dark: false };
          if (d.dark || (rm && !rm.active)) return { desk: null, room: null, dark: true };
          return { desk: d, room: rm, dark: false };
        }
      }
      if (h.object.userData.roomKey) {
        const rm = rooms.find((x) => x.key === h.object.userData.roomKey) || null;
        if (glassRoom && rm !== glassRoom) return { desk: null, room: glassRoom, dark: false };
        if (h.object.userData.isGlass) {
          if (rm && !rm.active) return { desk: null, room: null, dark: true };
          if (!glassRoom) glassRoom = rm;
          continue;
        }
        if (rm && !rm.active) return { desk: null, room: null, dark: true };
        return { desk: null, room: rm, dark: false };
      }
      break;
    }
    if (glassRoom) {
      if (!glassRoom.active) return { desk: null, room: null, dark: true };
      return { desk: null, room: glassRoom, dark: false };
    }
    return { desk: null, room: null, dark: false };
  }
  function setHover(d, r) {
    if (d && d.dark) d = null;
    if (r && !r.active) r = null;
    const room = d ? null : r;
    if (d === hovered && room === hoveredRoom) return;
    if (hovered) hovered.hoverRing.visible = false;
    hovered = d;
    hoveredRoom = room;
    if (d && selected !== d.id) d.hoverRing.visible = true;
    for (const rm of rooms) {
      const isF = !!rm.active && rm.key === focusedRoomKey;
      const isH = !!rm.active && hoveredRoom === rm && !isF;
      rm.border.visible = isF || isH;
      rm.border.material = isF ? M.roomFocus : M.roomHover;
    }
    el.style.cursor = (d || room) ? 'pointer' : 'default';
    const tip = $('.st-tip');
    if (d) {
      tip.textContent = (d.s.label || d.s.name) + ': ' + api.t('state.' + d.s.state);
      tip.hidden = false;
    } else if (room && room.key !== focusedRoomKey) {
      tip.textContent = room.name + ' — ' + api.t('studio.clickRoom');
      tip.hidden = false;
    } else {
      tip.hidden = true;
    }
    wake();
  }

  // ---------------------------------------------------------------- frame loop, on demand
  let raf = 0, lastFrame = 0, idleUntil = 0, disposed = false, prevTs = 0;
  const v = new THREE.Vector3();
  const poseKeys = Object.keys(POSES.working);
  function wake() { idleUntil = performance.now() + 500; if (!raf && !disposed) raf = requestAnimationFrame(frame); }
  function frame(ts) {
    raf = 0;
    if (disposed) return;
    let moving = autoOrbit || !!fly;
    if (ts - lastFrame >= 33) {
      const dt = Math.min(0.1, (ts - (prevTs || ts)) / 1000); prevTs = ts; lastFrame = ts;
      const t = ts / 1000;
      const damp = 1 - Math.exp(-8 * dt);
      if (fly) {
        const k = Math.min(1, (ts - fly.t0) / fly.dur);
        const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
        orbit.target.lerpVectors(fly.from, fly.to, e);
        orbit.radius = fly.r0 + (fly.r1 - fly.r0) * e;
        orbit.theta = fly.th0 + (fly.th1 - fly.th0) * e;
        orbit.phi = fly.ph0 + (fly.ph1 - fly.ph0) * e;
        scene.fog.near = fly.fn0 + (fly.fn1 - fly.fn0) * e;
        scene.fog.far = fly.ff0 + (fly.ff1 - fly.ff0) * e;
        placeCamera();
        if (k >= 1) { const next = fly.onDone; fly = null; if (next) next(); }
      }
      if (autoOrbit) { orbit.theta += dt * 0.08; placeCamera(); }
      let alarm = false;
      for (const d of desks.values()) {
        const base = POSES[d.state] || POSES.idle;
        const ph = d.phase;
        // Blend current pose smoothly toward the target state pose + organic motion
        let maxDiff = 0;
        const target = { ...base };
        if (d.state === 'working') {
          moving = true;
          const burst = 0.55 + 0.45 * Math.sin(t * 1.4 + ph * 2.1);
          const typeL = Math.sin(t * 11.5 + ph) * 0.09 * burst;
          const typeR = Math.sin(t * 12.2 + ph + 1.9) * 0.09 * burst;
          const mouseShift = Math.max(0, Math.sin(t * 0.55 + ph) - 0.72) * 0.7;
          target.spineX += Math.sin(t * 2.1 + ph) * 0.015;
          target.headY = Math.sin(t * 0.85 + ph) * 0.16;
          target.headX += Math.sin(t * 0.42 + ph * 1.7) * 0.05;
          target.lArmX += typeL * 0.35;
          target.lElbX += typeL;
          target.rArmX += typeR * 0.35;
          target.rElbX += typeR * (1 - mouseShift);
          target.rElbZ -= mouseShift * 0.25;
          d.armL.hand.rotation.x = typeL * 1.4;
          d.armR.hand.rotation.x = typeR * 1.4 * (1 - mouseShift);
        } else if (d.state === 'idle') {
          moving = true;
          target.spineX += Math.sin(t * 1.3 + ph) * 0.016;
          target.headY = Math.sin(t * 0.45 + ph) * 0.26;
          target.headZ = Math.sin(t * 0.35 + ph) * 0.05;
          d.armL.hand.rotation.x = 0; d.armR.hand.rotation.x = 0;
          d.badge.position.y = 1.60 + Math.sin(t * 1.5 + ph) * 0.045;
        } else if (d.state === 'stalled') {
          alarm = true;
          target.spineX += Math.sin(t * 1.1 + ph) * 0.018;
          target.headZ += Math.sin(t * 0.9 + ph) * 0.04;
          target.headY += Math.sin(t * 0.65 + ph) * 0.08;
          d.armL.hand.rotation.x = 0; d.armR.hand.rotation.x = 0.25;
          d.badge.position.y = 1.64 + Math.sin(t * 4 + ph) * 0.055;
          d.ring.scale.setScalar(1 + ((t * 0.8 + ph) % 1) * 0.48);
        } else if (d.state === 'failed') {
          if (!d.dark) {
            alarm = true;
            target.spineX += Math.sin(t * 1.4 + ph) * 0.022;
            d.armL.hand.rotation.x = 0.2; d.armR.hand.rotation.x = 0.2;
            d.badge.position.y = 1.58 + Math.sin(t * 4 + ph) * 0.055;
            d.ring.scale.setScalar(1 + ((t * 0.8 + ph) % 1) * 0.48);
          }
        }
        for (const k of poseKeys) {
          const diff = target[k] - d.pose[k];
          if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
          d.pose[k] += diff * damp;
        }
        if (maxDiff > 0.002) moving = true;
        applyPose(d, d.pose);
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
        hovered.group.getWorldPosition(v); v.y += 1.9; v.project(camera);
        const tip = $('.st-tip'); tip.style.left = ((v.x + 1) / 2) * r.width + 'px'; tip.style.top = ((1 - v.y) / 2) * r.height + 'px';
      } else if (hoveredRoom && hoveredRoom.key !== focusedRoomKey) {
        v.copy(hoveredRoom.center); v.y += 1.5; v.project(camera);
        const tip = $('.st-tip'); tip.style.left = ((v.x + 1) / 2) * r.width + 'px'; tip.style.top = ((1 - v.y) / 2) * r.height + 'px';
      }
    } else moving = true;
    if (moving || ts < idleUntil) raf = requestAnimationFrame(frame);
  }

  function relabel() {
    $('.st-panel').setAttribute('aria-label', api.t('studio.agents'));
    $('.st-h').textContent = api.t('studio.agents');
    $('.st-focus [data-act="overview"]').innerHTML = '← ' + esc(api.t('studio.overview')) + ' <kbd>Esc</kbd>';
    $('.st-bar [data-act="overview"]').textContent = api.t('studio.overview');
    $('[data-act="orbit"]').textContent = api.t('studio.orbit');
    $('.st-hint').textContent = api.t('studio.hint');
    $('.st-list')._h = null; $('.st-toasts')._h = null; $('.st-card')._h = null; $('.st-crumb')._h = null;
    for (const r of rooms) r.el._h = null;
    if (lastState) update(lastState);
  }
  function onEscape() {
    if (focusMode !== 'overview' || selected || autoOrbit) {
      focusOverview(false);
    } else {
      fit(false);
    }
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
    for (const m of [M.screenAlarm, M.ring, M.focusRing, M.hoverRing, M.roomFocus, M.roomHover, ...Object.values(SP), ...Object.values(codeTex).map((c) => c.mat)]) m.dispose();
    for (const t of textures) t.dispose();
    ground.geometry.dispose();
    renderer.dispose(); renderer.forceContextLoss();
    host.innerHTML = '';
  }
  return { update, dispose, relabel, onEscape };
}

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
function darken(hex, f) {
  const r = Math.round(((hex >> 16) & 255) * f);
  const g = Math.round(((hex >> 8) & 255) * f);
  const b = Math.round((hex & 255) * f);
  return (r << 16) | (g << 8) | b;
}
