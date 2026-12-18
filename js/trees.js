// Measured trees and shrubs near the viewer, drawn from the lidar results of js/lidar.js.
// Each tree sits at its measured position with its measured height and crown width; the shape
// family and leaf colour come from the LANDFIRE 30 m vegetation map and today's date.
import * as THREE from 'three';
import { llhToEcef, enu, lonToTileX, latToTileY, D2R, A } from './geo.js';
import { makeAtlas, CELLS } from './treesprites.js';

const TREE_Z = 16;
const TMP_C = new THREE.Color();
const RANGE = 1;           // tiles around the viewer's tile (3 x 3 z16 tiles, ~1.8 km across)
const MAX_ALT = 1500;      // metres above ground; higher up the ground shader's canopy colour takes over

// form ids (see data/evt-forms.json): 1 broadleaf, 2 riparian (cottonwood/willow), 3 oak, 4 pine,
// 5 fir/spruce, 6 juniper/pinyon, 7 aspen/birch, 8 deciduous shrub, 9 evergreen shrub
const FORMS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const DECIDUOUS = new Set([1, 2, 3, 7, 8]);

function season() {
  const m = new Date().getMonth(); // 0 = Jan
  if (m <= 2 || m === 11) return 'winter';
  if (m === 9 || m === 10) return 'autumn';
  if (m === 3) return 'spring';
  return 'summer';
}

function crownGeo(kind) {
  // unit tree: base at y=0, top at y=1, crown radius 1 (x/z), trunk included
  const parts = [];
  const trunk = (top, r) => { const g = new THREE.CylinderGeometry(r * 0.7, r, top, 5, 1, true); g.translate(0, top / 2, 0); return g; };
  const blob = (y0, y1, detail = 0) => {
    const g = new THREE.IcosahedronGeometry(1, detail);
    g.scale(1, (y1 - y0) / 2, 1); g.translate(0, (y0 + y1) / 2, 0);
    return g;
  };
  if (kind === 'cone') { parts.push(trunk(0.25, 0.07)); const c = new THREE.ConeGeometry(1, 0.88, 7, 2); c.translate(0, 0.12 + 0.44, 0); parts.push(c); }
  else if (kind === 'pine') { parts.push(trunk(0.6, 0.06)); parts.push(blob(0.45, 1, 0)); }
  else if (kind === 'juniper') { parts.push(trunk(0.25, 0.1)); parts.push(blob(0.12, 1, 0)); }
  else if (kind === 'shrub') { parts.push(blob(0, 1, 0)); }
  else if (kind === 'narrow') { parts.push(trunk(0.45, 0.06)); parts.push(blob(0.3, 1, 0)); }
  else { parts.push(trunk(0.45, 0.05)); parts.push(blob(0.3, 1, 0)); }
  // colour attribute: trunk dark, crown white (tinted per instance)
  const geos = parts.map((g, i) => {
    g = g.toNonIndexed();
    const n = g.attributes.position.count, c = new Float32Array(n * 3);
    const isTrunk = parts.length > 1 && i === 0;
    for (let k = 0; k < n; k++) { const v = isTrunk ? 0.45 : 1; c[k * 3] = v; c[k * 3 + 1] = isTrunk ? 0.4 : 1; c[k * 3 + 2] = isTrunk ? 0.36 : 1; }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    g.deleteAttribute('uv');
    return g;
  });
  const merged = mergeGeos(geos);
  merged.computeVertexNormals();
  return merged;
}
function mergeGeos(geos) {
  let n = 0; for (const g of geos) n += g.attributes.position.count;
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
  let o = 0;
  for (const g of geos) { pos.set(g.attributes.position.array, o * 3); col.set(g.attributes.color.array, o * 3); o += g.attributes.position.count; }
  const m = new THREE.BufferGeometry();
  m.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  m.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return m;
}
const SHAPE = { 1: 'broad', 2: 'broad', 3: 'broad', 4: 'pine', 5: 'cone', 6: 'juniper', 7: 'narrow', 8: 'shrub', 9: 'shrub' };

// Leaf colour by form and season (sRGB 0-1). Bare deciduous trees in winter show twig grey-brown.
function leafColour(form, ever, s) {
  const deciduous = !ever && DECIDUOUS.has(form);
  if (deciduous && s === 'winter') return form === 8 ? [0.55, 0.48, 0.40] : [0.62, 0.56, 0.50];
  if (deciduous && s === 'autumn') {
    if (form === 2 || form === 7) return [0.78, 0.62, 0.22]; // cottonwood, aspen: gold
    if (form === 3) return [0.55, 0.32, 0.16];               // oak: russet
    if (form === 8) return [0.60, 0.45, 0.25];
    return [0.72, 0.45, 0.18];
  }
  switch (form) {
    case 4: return [0.20, 0.30, 0.16];
    case 5: return [0.13, 0.22, 0.13];
    case 6: return [0.26, 0.32, 0.20];
    case 9: return [0.38, 0.40, 0.30];
    case 8: return [0.36, 0.42, 0.24];
    case 2: return s === 'spring' ? [0.48, 0.58, 0.28] : [0.32, 0.44, 0.20];
    default: return s === 'spring' ? [0.42, 0.55, 0.26] : [0.24, 0.36, 0.17];
  }
}

export class Trees {
  constructor(scene, store, terrain) {
    this.scene = scene; this.store = store; this.terrain = terrain;
    this.group = new THREE.Group(); scene.add(this.group);
    this.tiles = new Map(); // key -> {group, data, offset, ready}
    this.geos = {};
    for (const k of new Set(Object.values(SHAPE))) this.geos[k] = crownGeo(k);
    this.ptsMat = new THREE.PointsMaterial({ size: 2.5, sizeAttenuation: false, vertexColors: true });
    this.showData = false;
    this.season = season();
    this.atlas = makeAtlas(this.season);
    this.spriteMat = new THREE.ShaderMaterial({
      uniforms: { uAtlas: { value: this.atlas.tex }, uCols: { value: this.atlas.cols }, uSideV: { value: this.atlas.sideV } },
      vertexShader: SPRITE_VS, fragmentShader: SPRITE_FS, alphaToCoverage: true, side: THREE.DoubleSide,
    });
    this.topMat = new THREE.ShaderMaterial({
      uniforms: this.spriteMat.uniforms, defines: { TOP: 1 },
      vertexShader: SPRITE_VS, fragmentShader: SPRITE_FS, alphaToCoverage: true, side: THREE.DoubleSide,
    });
    this.info = null;
    this.hemi = new THREE.HemisphereLight(0xbcd2f0, 0x6b5a45, 1.1);
    this.sun = new THREE.DirectionalLight(0xfff1dc, 2.2);
    scene.add(this.hemi, this.sun, this.sun.target);
  }

  setSun(s, up) {
    this.sun.position.set(s[0] * 1000, s[1] * 1000, s[2] * 1000);
    this.sun.target.position.set(0, 0, 0);
    this.hemi.position.set(up[0], up[1], up[2]);
  }

  setShowData(on) {
    this.showData = on;
    for (const t of this.tiles.values()) {
      if (t.meshes) for (const m of t.meshes) m.visible = !on;
      if (t.points) t.points.visible = on;
    }
  }

  update(camEcef, latR, lonR, alt) {
    const want = new Set();
    const active = alt < MAX_ALT;
    if (active) {
      const fx = lonToTileX(lonR, TREE_Z), fy = latToTileY(latR, TREE_Z);
      const tx = Math.floor(fx), ty = Math.floor(fy);
      for (let dy = -RANGE; dy <= RANGE; dy++) for (let dx = -RANGE; dx <= RANGE; dx++) {
        const x = tx + dx, y = ty + dy, key = x + '/' + y;
        want.add(key);
        let t = this.tiles.get(key);
        if (!t) { t = { x, y }; this.tiles.set(key, t); }
        t.near = dx * dx + dy * dy <= 1; // your tile and the four beside it
        if (!t.built) {
          const d2 = dx * dx + dy * dy;
          const e = this.store.request('v', TREE_Z, x, y, 2 - d2 * 0.2); // after the ground near you
          if (e && e.state === 'ready' && e.value) this.build(t, e.value);
          else if (e && e.state !== 'loading') t.built = true; // failed: nothing to show
        }
      }
    }
    for (const [key, t] of this.tiles) {
      const on = want.has(key);
      if (t.root) {
        t.root.visible = on;
        if (t.appear && t.appear.value < 1) t.appear.value = Math.min(1, (performance.now() - t.t0) / 700);
        if (on) t.root.position.set(t.ecef[0] - camEcef[0], t.ecef[1] - camEcef[1], t.ecef[2] - camEcef[2]);
      }
      if (!on && t.root && ++t.idle > 600) this.dispose(key, t);
      if (on) t.idle = 0;
    }
    this.info = this.summary(want);
  }

  summary(want) {
    const surveys = new Map(); let count = 0, none = 0, species = new Set(), pending = 0, pendingNear = 0;
    for (const key of want) {
      const t = this.tiles.get(key);
      if (!t || !t.built) { pending++; if (t && t.near) pendingNear++; continue; }
      if (!t.data || t.data.none) { none++; continue; }
      count += t.data.count;
      surveys.set(t.data.survey, t.data.year);
      if (t.data.species) species.add(t.data.species);
    }
    return { count, surveys: [...surveys], species: [...species], none, pending, pendingNear };
  }

  build(t, v) {
    t.built = true; t.data = v; t.idle = 0;
    if (v.none) return;
    // Line lidar heights up with the terrain's datum using the ground samples.
    const k = Math.cos(Math.atan(Math.sinh(v.cy / A)));
    const toLL = (mx, my) => [Math.atan(Math.sinh(my / A)), mx / A];
    const diffs = [];
    for (let i = 0; i < v.samples.length; i += 3) {
      const [la, lo] = toLL(v.cx + v.samples[i], v.cy + v.samples[i + 1]);
      const g = this.terrain.heightAt(la, lo, true);
      if (g) diffs.push(g.h - v.samples[i + 2]);
    }
    if (!diffs.length) { t.built = false; return; } // terrain not ready yet: try again next frame
    diffs.sort((a, b) => a - b);
    const off = diffs[diffs.length >> 1];
    const [clat, clon] = toLL(v.cx, v.cy);
    const refH = v.samples.length ? v.samples[2] + off : 0;
    t.ecef = llhToEcef(clat, clon, refH);
    const E = enu(clat, clon);
    const root = new THREE.Group();
    // rotate local ENU (x east, y up, z south) into ECEF
    const m = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(...E.e), new THREE.Vector3(...E.u), new THREE.Vector3(-E.n[0], -E.n[1], -E.n[2]));
    root.quaternion.setFromRotationMatrix(m);
    root.matrixAutoUpdate = true;
    t.root = root; t.meshes = [];
    const tr = v.trees, n = tr.length / 7;
    // Billboards: one camera-facing quad per tree (side view) plus a horizontal crown disc (seen from above).
    const n2 = tr.length / 7;
    const bpos = new Float32Array(n2 * 3), size = new Float32Array(n2 * 2), cell = new Float32Array(n2 * 2);
    const winter = this.season === 'winter';
    for (let i = 0; i < n2; i++) {
      const o = i * 7, h = tr[o + 3], cr = tr[o + 4], form = tr[o + 5], ever = tr[o + 6];
      const seed = Math.sin(i * 12.9898 + v.cx * 0.001) * 43758.5453, r1 = seed - Math.floor(seed);
      bpos[i * 3] = tr[o] * k; bpos[i * 3 + 1] = tr[o + 2] + off - refH - 0.15; bpos[i * 3 + 2] = -tr[o + 1] * k;
      const bare = winter && !ever && DECIDUOUS.has(form);
      let c = CELLS.generic;
      if (form === 5) c = CELLS.fir; else if (form === 4) c = CELLS.pine; else if (form === 6) c = CELLS.juniper;
      else if (form === 8) c = bare ? CELLS.bareShrub : CELLS.shrub; else if (form === 9) c = CELLS.shrub;
      else if (form === 10) c = CELLS.mangrove;
      else if (form === 2) c = bare ? CELLS.bare : CELLS.gold;          // cottonwood / willow
      else if (form === 7) c = bare ? CELLS.bareAspen : CELLS.gold;     // aspen / birch
      else if (form === 1 || form === 3) c = ever ? CELLS.tropical : bare ? CELLS.bareOak : CELLS.broad;
      // sprite width: conifers are painted narrow inside their cell, so they get the crown diameter as is
      const wd = form === 8 || form === 9 ? Math.min(cr * 2.1, h * 1.6 + 1) : Math.max(cr * 2.1, h * 0.25); // shrubs: crown no wider than its height allows
      size[i * 2] = wd * (r1 < 0.5 ? -1 : 1); size[i * 2 + 1] = h; // random mirror so neighbours differ
      cell[i * 2] = c; cell[i * 2 + 1] = 0.85 + r1 * 0.3; // tint jitter
    }
    const mk = (mat, top) => {
      const g = new THREE.InstancedBufferGeometry();
      const quad = top ? new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5]) : new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0]);
      g.setAttribute('position', new THREE.BufferAttribute(quad, 3));
      g.setIndex([0, 1, 2, 0, 2, 3]);
      g.setAttribute('iPos', new THREE.InstancedBufferAttribute(bpos, 3));
      g.setAttribute('iSize', new THREE.InstancedBufferAttribute(size, 2));
      g.setAttribute('iCell', new THREE.InstancedBufferAttribute(cell, 2));
      g.instanceCount = n2;
      const m = new THREE.Mesh(g, mat);
      m.frustumCulled = false; m.visible = !this.showData;
      root.add(m); t.meshes.push(m);
    };
    // per-tile materials (sharing the atlas) so a newly loaded tile fades in instead of popping
    t.appear = { value: 0 }; t.t0 = performance.now();
    const own = (m) => new THREE.ShaderMaterial({ uniforms: { ...m.uniforms, uAppear: t.appear }, defines: m.defines,
      vertexShader: m.vertexShader, fragmentShader: m.fragmentShader, alphaToCoverage: true, side: THREE.DoubleSide });
    mk(own(this.spriteMat), false);
    mk(own(this.topMat), true);
    // Data overlay: the raw vegetation returns, coloured by measured height above ground.
    const p = v.pts, np = p.length / 4;
    const pos = new Float32Array(np * 3), col = new Float32Array(np * 3);
    for (let i = 0; i < np; i++) {
      pos[i * 3] = p[i * 4] * k; pos[i * 3 + 1] = p[i * 4 + 2] + p[i * 4 + 3] + off - refH; pos[i * 3 + 2] = -p[i * 4 + 1] * k;
      const hn = Math.min(1, p[i * 4 + 3] / 30);
      const C = TMP_C.setHSL(0.66 - hn * 0.66, 0.9, 0.5);
      col[i * 3] = C.r; col[i * 3 + 1] = C.g; col[i * 3 + 2] = C.b;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    t.points = new THREE.Points(g, this.ptsMat);
    t.points.frustumCulled = false;
    t.points.visible = this.showData;
    root.add(t.points);
    this.group.add(root);
  }

  dispose(key, t) {
    if (t.root) { this.group.remove(t.root); t.points?.geometry.dispose(); for (const m of t.meshes) { m.geometry.dispose(); m.material.dispose(); } }
    this.tiles.delete(key);
  }
}

const SPRITE_VS = /* glsl */`
attribute vec3 iPos;
attribute vec2 iSize;
attribute vec2 iCell;
uniform float uCols;
uniform float uAppear;
uniform float uSideV;
varying vec2 vUv;
varying float vTint;
varying float vFade;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vec3 camL = (inverse(modelMatrix) * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec3 toCam = camL - iPos;
  float dist = length(toCam);
  vec3 p;
#ifdef TOP
  // crown disc at 70% of the height, only for trees (not shrubs)
  float w = abs(iSize.x) * 0.95;
  p = iPos + vec3(position.x * w, iSize.y * 0.7, position.z * w);
  vUv = vec2((iCell.x + position.x + 0.5) / uCols, (position.z + 0.5) * (1.0 - uSideV));
  // fade in as the view gets steep (side views take over near the horizon)
  float steep = clamp(toCam.y / max(dist, 1e-3), 0.0, 1.0);
  vFade = smoothstep(0.35, 0.75, steep) * step(2.5, iSize.y) * uAppear;
#else
  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
  if (dot(right, right) < 1e-6) right = vec3(1.0, 0.0, 0.0);
  p = iPos + right * position.x * iSize.x + vec3(0.0, position.y * iSize.y, 0.0);
  vUv = vec2((iCell.x + position.x + 0.5) / uCols, 1.0 - uSideV + position.y * uSideV);
  float steep = clamp(toCam.y / max(dist, 1e-3), 0.0, 1.0);
  vFade = (1.0 - smoothstep(0.6, 0.95, steep) * step(2.5, iSize.y) * 0.8) * uAppear;
#endif
  vTint = iCell.y;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(p, 1.0);
  #include <logdepthbuf_vertex>
}`;

const SPRITE_FS = /* glsl */`
uniform sampler2D uAtlas;
varying vec2 vUv;
varying float vTint;
varying float vFade;
#include <common>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec4 c = texture2D(uAtlas, vUv);
  float a = c.a * vFade;
  if (a < 0.04) discard;
  gl_FragColor = vec4(c.rgb * vTint, a);
}`;
