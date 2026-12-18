import { Trees } from './trees.js';
// 3D viewer: renderer, camera modes (walk / fly), input, HUD.
import * as THREE from 'three';
import { DataStore, LC_NAMES, lcProvider } from './data.js';
import { Terrain } from './terrain.js';
import { skyVertex, skyFragment } from './shaders.js';
import { llhToEcef, ecefToLlh, enu, radiiAt, D2R } from './geo.js';

const EYE = 1.65;          // eye height above the ground, metres (average adult)
const WALK = 1.4;          // typical walking pace, m/s
const GRAVITY = 9.81;
const JUMP_V = 2.6;        // ≈ 35 cm hop
const FLY_MIN = 4, FLY_MAX = 6.5e6;
const isTouch = matchMedia('(pointer: coarse)').matches;

const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class Viewer {
  constructor(root, ui) {
    this.root = root; this.ui = ui;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.prMax = Math.min(devicePixelRatio || 1, isTouch ? 1.5 : 1.75);
    this.pr = this.prMax;
    this.renderer.setPixelRatio(this.pr);
    root.appendChild(this.renderer.domElement);
    this.canvas = this.renderer.domElement;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 5e7);
    this.store = new DataStore();
    this.terrain = new Terrain(this.scene, this.store);
    this.trees = new Trees(this.scene, this.store, this.terrain);
    this.terrain.renderer = this.renderer;
    try { this.trees.init(this.renderer); } catch (e) { console.warn('3D trees unavailable', e); }
    this.terrain.tau = isTouch ? 7 : 5; // px per grid cell; relief normal maps carry the finer detail
    this.baseTau = this.terrain.tau;
    const u = this.terrain.uniforms;
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), new THREE.ShaderMaterial({
      uniforms: { uCamUp: u.uCamUp, uHaze: u.uHaze, uSun: u.uSun, uSpace: { value: 0 } },
      vertexShader: skyVertex, fragmentShader: skyFragment, side: THREE.BackSide, depthWrite: false, depthTest: false,
    }));
    this.sky.renderOrder = -1; this.sky.frustumCulled = false;
    this.scene.add(this.sky);

    this.mode = 'fly';
    this.walk = { lat: 0, lon: 0, feet: 0, yaw: 0, pitch: 0, vz: 0, grounded: true };
    this.fly = { lat: 0, lon: 0, th: 0, dist: 1000, heading: 0, pitch: 45 * D2R };
    this.input = { x: 0, y: 0, keys: new Set(), jump: false };
    this.anim = null;
    this.running = false;
    this.frameTimes = [];
    this.frame = 0;
    this.lastHudT = 0;
    this.bindInput();
    addEventListener('resize', () => this.resize());
    this.resize();
  }

  setPr(pr) { this.pr = pr; this.renderer.setPixelRatio(pr); this.resize(); }

  resize() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const vf = 2 * Math.atan(Math.tan(32.5 * D2R) / this.camera.aspect) / D2R;
    this.camera.fov = clamp(vf, 50, 75);
    this.camera.updateProjectionMatrix();
    this.vh = h;
  }

  start() { if (!this.running) { this.running = true; this.t0 = performance.now(); requestAnimationFrame((t) => this.loop(t)); } }
  stop() { this.running = false; }

  // Sun from the southeast, 34° high at a place (fixed, for clear relief shading).
  placeSun(lat, lon) {
    const E = enu(lat, lon);
    const az = 140 * D2R, el = 34 * D2R;
    const s = [0, 1, 2].map((i) => Math.cos(el) * (Math.sin(az) * E.e[i] + Math.cos(az) * E.n[i]) + Math.sin(el) * E.u[i]);
    this.terrain.uniforms.uSun.value.set(s[0], s[1], s[2]).normalize();
    this.trees.setSun(s, E.u);
  }

  recentre(lat, lon) {
    this.terrain.rebase(lat, lon);
    this.placeSun(lat, lon);
  }

  // ---------- app start: flying over the US, nothing to wait for ----------
  startFly(latD, lonD, dist) {
    const lat = latD * D2R, lon = lonD * D2R;
    this.terrain.initMaterials();
    this.recentre(lat, lon);
    Object.assign(this.fly, { lat, lon, th: 0, dist, heading: 0, pitch: 89 * D2R });
    this.loading = null;
    this.setMode('fly', true);
    this.ui.loading(false);
    this.start();
  }

  // ---------- street mode: on foot at a pinned point ----------
  dropIn(latD, lonD) {
    const lat = latD * D2R, lon = lonD * D2R;
    this.terrain.initMaterials();
    this.recentre(lat, lon);
    Object.assign(this.fly, { lat, lon, th: 0, dist: 650, heading: 0, pitch: 38 * D2R });
    Object.assign(this.walk, { lat, lon, feet: 0, yaw: 0, pitch: 0, vz: 0, grounded: true });
    this.setMode('walk', true);
    this.loading = { lat, lon, t: performance.now() };
    this.ui.loading(true, 'Loading terrain…');
    this.start();
  }

  setMode(m, silent) {
    if (m === this.mode && !silent) return;
    const was = this.mode;
    this.mode = m;
    this.anim = null;
    if (!silent) {
      if (m === 'fly' && was === 'walk') {
        const w = this.walk;
        Object.assign(this.fly, { lat: w.lat, lon: w.lon, th: w.feet, heading: w.yaw, pitch: 8 * D2R, dist: 3 });
        this.animate({ dist: 650, pitch: 38 * D2R }, 1800);
      } else if (m === 'walk' && was === 'fly') {
        const f = this.fly;
        const g = this.terrain.heightAt(f.lat, f.lon);
        Object.assign(this.walk, { lat: f.lat, lon: f.lon, feet: g ? g.h : f.th, yaw: f.heading, pitch: 0, vz: 0, grounded: true });
        this.ui.fade();
      }
    }
    this.ui.mode(m);
  }

  animate(to, ms, done) {
    const from = {};
    for (const k in to) from[k] = this.fly[k];
    this.anim = { from, to, t0: performance.now(), ms, done };
  }

  // ---------- input ----------
  bindInput() {
    const c = this.canvas;
    c.style.touchAction = 'none';
    this.ptrs = new Map();
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, btn: e.button, shift: e.shiftKey || e.ctrlKey || e.metaKey, type: e.pointerType });
      this.anim = null;
      this.gestureReset();
    });
    c.addEventListener('pointermove', (e) => {
      const p = this.ptrs.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      if (this.mode === 'walk') this.walkPointer(p, dx, dy);
      else this.flyPointer(e.pointerId, p, dx, dy, e);
      p.x = e.clientX; p.y = e.clientY;
    });
    const up = (e) => { this.ptrs.delete(e.pointerId); this.gestureReset(); };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.mode !== 'fly') return;
      this.anim = null;
      const k = e.ctrlKey ? 0.01 : 0.0015;
      this.fly.dist = clamp(this.fly.dist * Math.exp(e.deltaY * k), FLY_MIN, FLY_MAX);
    }, { passive: false });
    addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement) return;
      this.input.keys.add(e.code);
      if (e.code === 'Space') { this.input.jump = true; e.preventDefault(); }
    });
    addEventListener('keyup', (e) => this.input.keys.delete(e.code));
    addEventListener('blur', () => this.input.keys.clear());
  }

  gestureReset() { this.pinch = null; }

  walkPointer(p, dx, dy) {
    const k = p.type === 'mouse' ? 0.0042 : 0.0058;
    this.walk.yaw += dx * k;
    this.walk.pitch = clamp(this.walk.pitch - dy * k, -1.45, 1.45);
  }

  flyPointer(id, p, dx, dy, e) {
    const f = this.fly;
    const pts = [...this.ptrs.values()];
    if (pts.length >= 2) {
      const [a, b] = pts;
      const span = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const my = (a.y + b.y) / 2;
      if (this.pinch) {
        // apply the change of this pointer's move
        const na = id === [...this.ptrs.keys()][0] ? { x: a.x + dx, y: a.y + dy } : a;
        const nb = id === [...this.ptrs.keys()][1] ? { x: b.x + dx, y: b.y + dy } : b;
        const nspan = Math.hypot(na.x - nb.x, na.y - nb.y) || 1;
        const nang = Math.atan2(nb.y - na.y, nb.x - na.x);
        const nmy = (na.y + nb.y) / 2;
        f.dist = clamp(f.dist * (span / nspan), FLY_MIN, FLY_MAX);
        let da = nang - ang; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
        f.heading -= da;
        f.pitch = clamp(f.pitch + (nmy - my) * 0.006, this.minPitch(), 89.9 * D2R);
      }
      this.pinch = true;
      return;
    }
    const rotate = p.btn === 2 || p.shift;
    if (rotate) {
      f.heading += dx * 0.005;
      f.pitch = clamp(f.pitch + dy * 0.005, this.minPitch(), 89.9 * D2R);
      return;
    }
    // Grab-and-drag panning.
    const mpp = (f.dist * 2 * Math.tan((this.camera.fov * D2R) / 2)) / this.vh;
    const s = mpp / Math.max(Math.sin(f.pitch), 0.35);
    const fe = Math.sin(f.heading), fn = Math.cos(f.heading);
    const re = Math.cos(f.heading), rn = -Math.sin(f.heading);
    const dE = -re * dx * mpp + fe * dy * s, dN = -rn * dx * mpp + fn * dy * s;
    const R = radiiAt(f.lat);
    f.lat = clamp(f.lat + dN / R.M, -80 * D2R, 80 * D2R);
    f.lon += dE / R.perLon;
  }

  minPitch() {
    // Looking towards the horizon only makes sense near the ground.
    const d = this.fly.dist;
    return clamp((Math.log10(d) - 3.3) * 25, 2, 75) * D2R;
  }

  // ---------- per frame ----------
  loop(t) {
    if (!this.running) return;
    requestAnimationFrame((tt) => this.loop(tt));
    const dt = Math.min((t - (this.lastT || t)) / 1000, 0.1);
    this.lastT = t;
    this.trackPerf(dt);

    if (this.loading) this.stepLoading();
    if (this.anim) this.stepAnim();
    const camEcef = this.mode === 'walk' ? this.stepWalk(dt) : this.stepFly(dt);

    this.terrain.update(this.camera, camEcef, this.vh, this.agl || 0);
    const tl = this.mode === 'walk' ? this.walk : this.fly;
    this.trees.update(camEcef, tl.lat, tl.lon, this.agl || 0);
    this.store.pump();
    this.frameNo = (this.frameNo || 0) + 1;
    if (!this.loading) this.renderer.render(this.scene, this.camera);
    if (t - this.lastHudT > 250) { this.lastHudT = t; this.hud(); }
  }

  trackPerf(dt) {
    const ft = this.frameTimes;
    ft.push(dt); if (ft.length > 60) ft.shift();
    if (ft.length < 60 || this.frame++ % 60) return;
    const avg = ft.reduce((a, b) => a + b, 0) / ft.length;
    const T = this.terrain;
    // Too slow: first drop render resolution, then terrain detail. Recover when fast again.
    // Only render resolution adapts; terrain detail stays fixed so tiles never swap on their own.
    if (this.loading) return;
    if (avg > 0.028 && this.pr > 1) this.setPr(Math.max(1, this.pr - 0.25));
    // never step back up: resizing the canvas causes a hitch, and up/down oscillation stutters
  }

  // Hold a loading screen until the terrain around the drop point is fully streamed in.
  stepLoading() {
    const L = this.loading, st = this.store;
    const g = this.terrain.heightAt(L.lat, L.lon, true);
    if (g) { if (!L.placed || Math.abs(this.walk.feet - g.h) > 0.01) { this.walk.feet = g.h; L.placed = true; } }
    const fine = g && (g.src === 'u' || st.dead('u') || (g.z >= 15 && performance.now() - L.t > 6000));
    // Ready only when, frame after frame, nothing near the viewer is waiting for data or for its
    // mesh, land cover or water to be built, and no download is in flight.
    // Everything within ~4 km must be final; distant tiles get up to 25 s more, then may finish
    // streaming after the reveal (far away, so it isn't noticeable).
    const elapsed = performance.now() - L.t;
    const treesPending = this.trees.info && elapsed < 70000 ? this.trees.info.pendingNear : 0; // measured trees load before the reveal too
    const pending = this.terrain.wantsNear + (elapsed < 25000 ? this.terrain.wants : 0) + treesPending;
    L.quiet = fine && pending === 0 && this.terrain.visible.length > 0 ? (L.quiet || 0) + 1 : 0;
    if (this.frameNo % 10 === 0) {
      L.peak = Math.max(L.peak || 1, pending);
      const pct = Math.round(100 * (1 - pending / L.peak));
      this.ui.loading(true, pending ? `Loading terrain… ${pct}%` : 'Finishing…');
    }
    if (L.quiet > 45 || (g && elapsed > 90000)) {
      this.loading = null;
      this.ui.loading(false);
      this.ui.fade();
    }
  }

  stepAnim() {
    const a = this.anim;
    const k = clamp((performance.now() - a.t0) / a.ms, 0, 1);
    const e = ease(k);
    for (const key in a.to) {
      if (key === 'dist') this.fly.dist = Math.exp(Math.log(a.from.dist) + (Math.log(a.to.dist) - Math.log(a.from.dist)) * e);
      else this.fly[key] = a.from[key] + (a.to[key] - a.from[key]) * e;
    }
    if (k >= 1) { this.anim = null; a.done?.(); }
  }

  stepWalk(dt) {
    const w = this.walk, keys = this.input.keys;
    let mx = this.loading ? 0 : this.input.x, my = this.loading ? 0 : this.input.y;
    if (keys.has('KeyW') || keys.has('ArrowUp')) my += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) my -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) mx += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) mx -= 1;
    const m = Math.hypot(mx, my);
    if (m > 1) { mx /= m; my /= m; }
    const fe = Math.sin(w.yaw), fn = Math.cos(w.yaw);
    const dE = (fe * my + fn * mx) * WALK * dt, dN = (fn * my - fe * mx) * WALK * dt;
    const R = radiiAt(w.lat);
    const nlat = w.lat + dN / R.M, nlon = w.lon + dE / R.perLon;
    const g = this.terrain.heightAt(nlat, nlon, true);
    if (g || m === 0) { w.lat = nlat; w.lon = nlon; }
    const ground = g ? g.h : w.feet;
    if (this.input.jump && w.grounded) { w.vz = JUMP_V; w.grounded = false; }
    this.input.jump = false;
    if (w.grounded) {
      // Ease onto the ground so a switch to finer elevation data doesn't jolt the view.
      const d = ground - w.feet;
      w.feet = Math.abs(d) > 0.6 ? w.feet + d * Math.min(1, dt * 4) : ground;
    }
    else {
      w.vz -= GRAVITY * dt; w.feet += w.vz * dt;
      if (w.feet <= ground) { w.feet = ground; w.vz = 0; w.grounded = true; }
    }
    const E = enu(w.lat, w.lon);
    const cp = Math.cos(w.pitch), sp = Math.sin(w.pitch);
    const fwd = [0, 1, 2].map((i) => cp * (fe * E.e[i] + fn * E.n[i]) + sp * E.u[i]);
    this.camera.near = 0.05;
    const drawn = this.terrain.meshHeightAt(w.lat, w.lon);
    // Stay above the drawn surface, but never jump far up onto a coarse placeholder tile.
    const eye = Math.max(w.feet + EYE, drawn != null && drawn < w.feet + 15 ? drawn + 0.6 : -1e9);
    this.groundH = w.feet; this.agl = EYE;
    this.ui.coords(w.lat, w.lon);
    return this.orient(llhToEcef(w.lat, w.lon, eye), fwd, E.u, 0);
  }

  stepFly() {
    const f = this.fly;
    if (f.dist < 80000 && !this.anim) {
      const o = this.terrain.origin;
      const dl = Math.hypot((f.lat - o.lat) * 6.371e6, (f.lon - o.lon) * 6.371e6 * Math.cos(f.lat));
      if (dl > 40000) this.recentre(f.lat, f.lon);
    }
    const g = this.terrain.heightAt(f.lat, f.lon);
    if (g) f.th += (g.h - f.th) * 0.15;
    const E = enu(f.lat, f.lon);
    const cp = Math.cos(f.pitch), sp = Math.sin(f.pitch);
    const fe = Math.sin(f.heading), fn = Math.cos(f.heading);
    const view = [0, 1, 2].map((i) => cp * (fe * E.e[i] + fn * E.n[i]) - sp * E.u[i]);
    const tgt = llhToEcef(f.lat, f.lon, f.th);
    let cam = [tgt[0] - view[0] * f.dist, tgt[1] - view[1] * f.dist, tgt[2] - view[2] * f.dist];
    // Keep the camera above the ground.
    const c = ecefToLlh(cam[0], cam[1], cam[2]);
    const cg = this.terrain.heightAt(c.lat, c.lon);
    const cm = this.terrain.meshHeightAt(c.lat, c.lon); // the drawn surface can sit above the fine data
    const floor = Math.max(cg ? cg.h : f.th, cm != null ? cm : -1e9) + 2;
    if (c.h < floor) cam = llhToEcef(c.lat, c.lon, floor);
    const alt = Math.max(c.h, floor) - (cg ? cg.h : f.th);
    this.camera.near = clamp(alt * 0.02, 0.05, 1000);
    const Ec = enu(c.lat, c.lon);
    this.groundH = cg ? cg.h : null; this.agl = alt;
    this.ui.coords(f.lat, f.lon);
    return this.orient(cam, [tgt[0] - cam[0], tgt[1] - cam[1], tgt[2] - cam[2]], Ec.u, alt);
  }

  orient(camEcef, fwd, up, alt) {
    const cam = this.camera;
    cam.position.set(0, 0, 0);
    cam.up.set(up[0], up[1], up[2]);
    cam.lookAt(fwd[0], fwd[1], fwd[2]);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    this.sky.scale.setScalar(cam.near * 5);
    const U = this.terrain.uniforms;
    U.uCamUp.value.set(up[0], up[1], up[2]);
    const a = Math.max(alt, 0);
    U.uFogDensity.value = (1 / 60000) * Math.exp(-a / 9000) + 1 / 9e6;
    this.sky.material.uniforms.uSpace.value = clamp((a - 30000) / 600000, 0, 1);
    return camEcef;
  }

  hud() {
    const st = this.store;
    const elev = this.groundH;
    const src = this.mode === 'walk' ? this.terrain.heightAt(this.walk.lat, this.walk.lon) : this.terrain.heightAt(this.fly.lat, this.fly.lon);
    const dem = !src ? '—' : src.src === 'u' ? 'USGS 3DEP lidar, ~1 m' : `elevation tiles, ~${src.z >= 15 ? '4–10' : Math.round(156543 * Math.cos(this.fly.lat) / 2 ** src.z)} m`;
    const lc = st.dead('l') ? 'land cover unavailable' : (LC_NAMES[lcProvider()] || 'land cover loading');
    this.ui.hud({
      elev, agl: this.mode === 'fly' ? this.agl : null, dem, lc,
      busy: st.active + st.queue.size, trees: this.trees.info,
    });
  }
}
