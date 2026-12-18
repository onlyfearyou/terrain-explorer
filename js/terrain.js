// Quadtree globe terrain: Web Mercator tiles projected onto the WGS84 ellipsoid,
// rendered camera-relative so precision holds from orbit down to a footstep.
import * as THREE from 'three';
import { llhToEcef, enu, radiiAt, tileLat, tileLon, lonToTileX, latToTileY, sub, dot, len, A, D2R } from './geo.js';
import { TERRARIUM_MAX_Z, USGS_Z, LC_MAX_Z, WATER_MIN_Z, WATER_MAX_Z } from './data.js';
import { terrainVertex, terrainFragment, PALETTE } from './shaders.js';
import { makeMaterialTextures } from './textures.js';

const N = 32; // grid segments per tile edge
const USGS_MIN_Z = 13; // USGS 3DEP near the viewer; wide low-zoom exports are slow, and terrarium z11+ is the same USGS NED data

// Places below sea level on land; elsewhere sub-zero heights are sea floor and get a sea surface.
const BASINS = [
  [35.75, 36.85, -117.45, -116.35], // Death Valley
  [32.4, 33.75, -116.4, -115.0],    // Salton Trough / Imperial Valley
];
function inBasin(latD, lonD) {
  for (const b of BASINS) if (latD > b[0] && latD < b[1] && lonD > b[2] && lonD < b[3]) return true;
  return false;
}

// 0 = humid, 1 = arid. Rough climate of the contiguous US from position (arid West, humid East
// and Pacific Northwest coast).
// How far into winter dormancy the date is (northern hemisphere, mainland US).
function winterness(d) {
  return [1, 1, 0.6, 0.25, 0, 0, 0, 0, 0, 0.25, 0.6, 1][d.getMonth()];
}

// Dryness used only until the measured value (from land cover, see aridAt) has loaded.
function aridityGuess(latD, lonD) {
  const west = Math.min(Math.max((-98 - lonD) / 6, 0), 1);
  const pnw = Math.min(Math.max((latD - 42) / 3, 0), 1) * Math.min(Math.max((-120 - lonD) / 2, 0), 1);
  return Math.max(0, west * (1 - pnw));
}

function sampleDem(v, u, t) {
  // u,t in [0,1] across the data tile; v = loaded tile value.
  let px, py;
  if (v.centers) { px = u * v.w - 0.5; py = t * v.h - 0.5; }
  else { px = u * (v.w - 1); py = t * (v.h - 1); }
  px = Math.min(Math.max(px, 0), v.w - 1); py = Math.min(Math.max(py, 0), v.h - 1);
  const x0 = Math.floor(px), y0 = Math.floor(py);
  const x1 = Math.min(x0 + 1, v.w - 1), y1 = Math.min(y0 + 1, v.h - 1);
  const fx = px - x0, fy = py - y0, d = v.data, w = v.w;
  const a = d[y0 * w + x0], b = d[y0 * w + x1], c = d[y1 * w + x0], e = d[y1 * w + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy;
}

class Node {
  constructor(z, x, y, parent) {
    this.z = z; this.x = x; this.y = y; this.parent = parent;
    this.children = null; this.mesh = null; this.ready = false;
    this.used = 0; this.demKey = null; this.lcKey = null;
    this.minH = parent ? parent.minH : -100; this.maxH = parent ? parent.maxH : 4500;
    const latC = tileLat(y + 0.5, z);
    this.widthM = (2 * Math.PI * radiiAt(latC).perLon) / 2 ** z;
    this.bounds();
  }
  bounds() {
    const pts = [];
    for (let j = 0; j <= 2; j++) for (let i = 0; i <= 2; i++) {
      const lat = tileLat(this.y + j / 2, this.z), lon = tileLon(this.x + i / 2, this.z);
      pts.push(llhToEcef(lat, lon, this.minH), llhToEcef(lat, lon, this.maxH));
    }
    const c = [0, 0, 0];
    for (const p of pts) { c[0] += p[0]; c[1] += p[1]; c[2] += p[2]; }
    c[0] /= pts.length; c[1] /= pts.length; c[2] /= pts.length;
    let r = 0;
    for (const p of pts) r = Math.max(r, len(sub(p, c)));
    this.center = c; this.radius = r * 1.02;
  }
}

export class Terrain {
  constructor(scene, store) {
    this.scene = scene; this.store = store;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.roots = [];
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) this.roots.push(new Node(2, x, y, null));
    this.frame = 0;
    this.tau = 3;
    this.buildMs = 5;
    this.visible = [];
    this.origin = { lat: 0, lon: 0, ecef: [0, 0, 0], enu: enu(0, 0) };
    this.uniforms = {
      uSun: { value: new THREE.Vector3(0, 0, 1) },
      uHaze: { value: new THREE.Color().setHex(0xc9dcea, THREE.LinearSRGBColorSpace) },
      uFogDensity: { value: 1 / 60000 },
      uCamUp: { value: new THREE.Vector3(0, 0, 1) },
      uDetail: { value: 1 },
      uPal: { value: PALETTE.map((c) => new THREE.Color().setHex(c, THREE.LinearSRGBColorSpace)) },
      uUseLc: { value: 1 },
      uMat: { value: null },
      uMatN: { value: null },
      uTime: { value: 0 },
      // ground classes 20..42 from data/ground-classes.json
      uG: { value: Array.from({ length: 23 }, () => new THREE.Vector4()) },
      uGT: { value: Array.from({ length: 23 }, () => new THREE.Vector4(1, 1, 1, 0)) },
      uGC: { value: Array.from({ length: 23 }, () => new THREE.Vector4()) },
      uSeasonK: { value: winterness(new Date()) },
    };
    fetch(new URL('../data/ground-classes.json', import.meta.url)).then((r) => r.json()).then((t) => {
      for (const k in t) {
        const i = +k - 20; if (!(i >= 0 && i < 23)) continue;
        const c = t[k];
        this.uniforms.uG.value[i].set(c.a, c.b, c.mix, c.forest);
        this.uniforms.uGT.value[i].set(c.tint[0], c.tint[1], c.tint[2], c.dorm);
        this.uniforms.uGC.value[i].set(c.canopy[0], c.canopy[1], c.canopy[2], c.decid);
      }
    }).catch(() => {});
    this.frustum = new THREE.Frustum();
    this.tmpM = new THREE.Matrix4();
    this.tmpS = new THREE.Sphere();
    this.dummyLc = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
    this.dummyLc.needsUpdate = true;
    this.dummyRelief = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.dummyRelief.needsUpdate = true;
    this.dummyFeat = new THREE.DataTexture(new Uint8Array([0, 128, 128, 0]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.dummyFeat.needsUpdate = true;
  }
  initMaterials() {
    if (this.uniforms.uMat.value) return;
    const m = makeMaterialTextures();
    this.uniforms.uMat.value = m.color; this.uniforms.uMatN.value = m.normal;
  }

  setOrigin(lat, lon) {
    this.origin = { lat, lon, ecef: llhToEcef(lat, lon, 0), enu: enu(lat, lon) };
    // Meshes carry ENU coordinates for texture noise; rebuild them for the new origin.
    const reset = (n) => { this.disposeNode(n); };
    for (const r of this.roots) reset(r);
  }

  // Move the texture-noise origin without reloading anything: only the ENU coordinates baked
  // into each mesh change (float precision of the ground texture needs them near the viewer).
  rebase(lat, lon) {
    this.origin = { lat, lon, ecef: llhToEcef(lat, lon, 0), enu: enu(lat, lon) };
    const o = this.origin.ecef, E = this.origin.enu;
    const walk = (n) => {
      if (n.mesh && n.meshCenter) {
        const g = n.mesh.geometry, P = g.attributes.position.array, G = g.attributes.aGeo;
        const c = n.meshCenter, A = G.array;
        for (let k = 0; k < P.length; k += 3) {
          const dx = P[k] + c[0] - o[0], dy = P[k + 1] + c[1] - o[1], dz = P[k + 2] + c[2] - o[2];
          A[k] = dx * E.e[0] + dy * E.e[1] + dz * E.e[2];
          A[k + 1] = dx * E.n[0] + dy * E.n[1] + dz * E.n[2];
        }
        G.needsUpdate = true;
      }
      if (n.children) for (const ch of n.children) if (ch) walk(ch);
    };
    for (const r of this.roots) walk(r);
  }

  get maxZ() { return this.store.dead('u') ? 18 : 20; }

  // ---------- elevation source selection ----------
  // One elevation source for everything near the viewer: USGS 3DEP, requested at the tile's own
  // zoom (corner-aligned 257 grid, so neighbours share identical edge samples). Coarse, far-away
  // tiles and gaps in USGS coverage use the global terrarium tiles.
  demSource(z, x, y, readyOnly = false) {
    if (z >= USGS_MIN_Z && !this.store.dead('u')) {
      const uz = Math.min(z, USGS_Z), s = z - uz, dx = x >> s, dy = y >> s;
      const e = this.store.get('u', uz, dx, dy);
      if (!e || e.state === 'loading') { if (readyOnly) return null; return { src: 'u', z: uz, x: dx, y: dy, entry: e, wait: true }; }
      if (e.state === 'ready') return { src: 'u', z: uz, x: dx, y: dy, entry: e };
      // failed or patchy → fall through to terrarium
    }
    for (let dz = Math.min(z, TERRARIUM_MAX_Z); dz >= 0; dz--) {
      const s = z - dz, tx = x >> s, ty = y >> s;
      const e = this.store.get('t', dz, tx, ty);
      if (e && e.state === 'failed') continue;
      if (readyOnly && (!e || e.state !== 'ready')) return null;
      return { src: 't', z: dz, x: tx, y: ty, entry: e, wait: !e || e.state === 'loading' };
    }
    return null;
  }

  // Height at fractional tile coordinates (X, Y at zoom z) from a resolved source.
  sampleSource(src, X, Y, z, latD, lonD) {
    const sc = 2 ** (z - src.z);
    let h = sampleDem(src.entry.value, X / sc - src.x, Y / sc - src.y);
    if (h < 0 && !inBasin(latD, lonD)) h = 0;
    return h;
  }

  // Dryness of the area around a tile, measured from the land cover of the surrounding ~150 km
  // (z8 land cover tiles, bilinear between tile centres so there are no steps between areas).
  aridAt(n, latD, lonD) {
    const Z = 8, S = 2 ** Z;
    const fx = (lonD + 180) / 360 * S - 0.5;
    const fy = (1 - Math.log(Math.tan(Math.PI / 4 + latD * Math.PI / 360)) / Math.PI) / 2 * S - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    let sum = 0, wsum = 0, missing = 0;
    for (const [dx, dy, w] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]]) {
      const e = this.store.get('l', Z, x0 + dx, y0 + dy);
      if (e && e.state === 'ready' && e.value.arid >= 0) { sum += e.value.arid * w; wsum += w; }
      else { missing++; if (!e && !this.store.dead('l')) this.store.request('l', Z, x0 + dx, y0 + dy, 50); }
    }
    if (n) n.aridDone = missing === 0 || wsum > 0.999;
    // the dry-ground materials switch on at about 0.5: half the natural cover desert scrub or bare
    return wsum > 0.05 ? Math.min(1, Math.max(0, (sum / wsum - 0.25) * 2)) : aridityGuess(latD, lonD);
  }

  lcSource(z, x, y) {
    // Land cover only for tiles at z8+ (continent-scale WMS requests are very slow); farther
    // tiles use the regional default ground.
    if (this.store.dead('l') || z < 4) return null;
    for (let dz = Math.min(z, LC_MAX_Z); dz >= 4; dz--) {
      const s = z - dz, tx = x >> s, ty = y >> s;
      const e = this.store.get('l', dz, tx, ty);
      if (e && e.state === 'failed') continue;
      if (e && e.state === 'ready' && e.value.allDev && dz > 4) continue; // all built up: use the wider area's natural cover
      return { z: dz, x: tx, y: ty, entry: e };
    }
    return null;
  }

  // ---------- height query (for walking / camera collision) ----------
  heightAt(lat, lon, wantFine = false) {
    const st = this.store;
    if (!st.dead('u')) {
      const fx = lonToTileX(lon, USGS_Z), fy = latToTileY(lat, USGS_Z);
      const e = st.get('u', USGS_Z, Math.floor(fx), Math.floor(fy));
      if (e && e.state === 'ready') return { h: sampleDem(e.value, fx - Math.floor(fx), fy - Math.floor(fy)), src: 'u' };
      if (wantFine && (!e || e.state === 'loading')) { st.request('u', USGS_Z, Math.floor(fx), Math.floor(fy), 1e9); return null; }
    }
    for (let z = TERRARIUM_MAX_Z; z >= 0; z--) {
      const fx = lonToTileX(lon, z), fy = latToTileY(lat, z);
      const e = st.get('t', z, Math.floor(fx), Math.floor(fy));
      if (e && e.state === 'ready') {
        let h = sampleDem(e.value, fx - Math.floor(fx), fy - Math.floor(fy));
        if (h < 0 && !inBasin(lat / D2R, lon / D2R)) h = 0;
        return { h, src: 't', z };
      }
      if (wantFine && z === TERRARIUM_MAX_Z && (!e || e.state === 'loading')) { st.request('t', z, Math.floor(fx), Math.floor(fy), 1e9); return null; }
    }
    return null;
  }

  // Height of the surface as currently drawn (the finest tile in use at this spot), following
  // the mesh triangles. The camera is kept above this so it never dips under a coarser tile.
  meshHeightAt(lat, lon) {
    let n = null;
    const fx2 = lonToTileX(lon, 2), fy2 = latToTileY(lat, 2);
    let cur = this.roots.find((r) => r.x === Math.floor(fx2) && r.y === Math.floor(fy2));
    while (cur) {
      if (cur.ready && cur.drawn === this.frame) n = cur; // the tile actually on screen, not a finer one still waiting
      if (!cur.children) break;
      const fx = lonToTileX(lon, cur.z + 1), fy = latToTileY(lat, cur.z + 1);
      cur = cur.children.find((c) => c.x === Math.floor(fx) && c.y === Math.floor(fy));
    }
    if (!n || !n.demRef) return null;
    const { v, u0, t0, us } = n.demRef;
    const gx = (lonToTileX(lon, n.z) - n.x) * N, gy = (latToTileY(lat, n.z) - n.y) * N;
    const i = Math.min(Math.floor(gx), N - 1), j = Math.min(Math.floor(gy), N - 1);
    const fx = gx - i, fy = gy - j;
    const H = (a, b) => {
      let h = sampleDem(v, u0 + (a / N) * us, t0 + (b / N) * us);
      if (h < 0 && !inBasin(lat / D2R, lon / D2R)) h = 0;
      return h;
    };
    const ha = H(i, j), hb = H(i + 1, j), hc = H(i, j + 1), hd = H(i + 1, j + 1);
    return fx + fy <= 1 ? ha + (hb - ha) * fx + (hc - ha) * fy : hd + (hc - hd) * (1 - fx) + (hb - hd) * (1 - fy);
  }

  // ---------- per-frame selection ----------
  update(camera, camEcef, viewportH, camAlt = 0) {
    this.camAlt = camAlt;
    this.frame++;
    this.camEcef = camEcef;
    this.tmpM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.tmpM);
    this.K = viewportH / (2 * Math.tan((camera.fov * D2R) / 2));
    const cl = len(camEcef);
    this.horizonDot = cl > 6356000 ? (6355000 ** 2) / cl : -Infinity;
    this.camUnit = [camEcef[0] / cl, camEcef[1] / cl, camEcef[2] / cl];
    this.frameStart = performance.now();
    this.wants = 0; this.wantsNear = 0;
    this.nearRadius = Math.max(5000, Math.min(this.camAlt * 4, 60000));
    for (const m of this.visible) m.visible = false;
    this.visible.length = 0;
    for (const r of this.roots) this.visit(r);
    this.stitch();
    for (const n of this.visible) {
      const m = n.mesh;
      m.visible = true;
      m.position.set(n.meshCenter[0] - camEcef[0], n.meshCenter[1] - camEcef[1], n.meshCenter[2] - camEcef[2]);
      m.updateMatrix(); m.matrixWorld.copy(m.matrix);
    }
    for (let i = 0; i < this.visible.length; i++) this.visible[i] = this.visible[i].mesh;
    if (this.frame % 30 === 0) for (const r of this.roots) this.prune(r);
  }

  // For each drawn tile, how many levels coarser the drawn neighbour across each edge is.
  stitch() {
    const drawn = new Set();
    for (const n of this.visible) drawn.add(`${n.z}/${n.x}/${n.y}`);
    const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    for (const n of this.visible) {
      const e = n.mesh.material.uniforms.uEdge.value, w = 2 ** n.z;
      const out = [0, 0, 0, 0];
      dirs.forEach(([dx, dy], side) => {
        const nx = (n.x + dx + w) % w, ny = n.y + dy;
        if (ny < 0 || ny >= w) return;
        for (let k = 1; k <= 3 && n.z - k >= 0; k++) {
          if (drawn.has(`${n.z - k}/${nx >> k}/${ny >> k}`)) { out[side] = k; break; }
        }
      });
      e.set(out[0], out[1], out[2], out[3]);
    }
  }

  isVisible(n) {
    if (dot(n.center, this.camUnit) + n.radius < this.horizonDot) return false;
    const c = this.camEcef;
    this.tmpS.center.set(n.center[0] - c[0], n.center[1] - c[1], n.center[2] - c[2]);
    this.tmpS.radius = n.radius;
    return this.frustum.intersectsSphere(this.tmpS);
  }

  screenError(n) {
    const d = Math.max(len(sub(this.camEcef, n.center)) - n.radius, 0.5);
    return ((n.widthM / N) / d) * this.K;
  }

  // Tiles near the camera stay loaded and refined even when off screen, so turning around
  // shows terrain that is already there instead of reloading it.
  near(n) {
    const d = len(sub(this.camEcef, n.center)) - n.radius;
    return d < this.nearRadius;
  }

  visit(n) {
    n.used = this.frame;
    const vis = this.isVisible(n);
    if (!vis && !this.near(n)) return;
    const err = this.screenError(n);
    const tau = this.tau; // same detail off screen near the viewer, so turning never swaps tiles
    if (!n.ready) { this.load(n, vis ? err : err * 0.3); this.prefetch(n, err, tau, vis, 4); return; }
    if (n.z < this.maxZ && err > tau) {
      if (!n.children) {
        n.children = [];
        for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) n.children.push(new Node(n.z + 1, n.x * 2 + i, n.y * 2 + j, n));
      }
      if (!vis) { for (const c of n.children) this.visit(c); return; }
      // Draw every finer tile that is ready. Where one is still missing, this tile fills in only
      // that quarter, so a coarse tile never covers ground that finer tiles already show.
      let missing = false;
      const skip = [0, 0, 0, 0];
      for (let q = 0; q < 4; q++) {
        const c = n.children[q];
        c.used = this.frame;
        if (!this.isVisible(c)) { if (this.near(c)) this.visit(c); continue; }
        if (c.ready) { this.visit(c); skip[q] = 1; }
        else { missing = true; this.load(c, this.screenError(c)); }
      }
      if (!missing) return;
      if (n.mesh) n.mesh.material.uniforms.uSkip.value.set(skip[0], skip[1], skip[2], skip[3]);
      n.partial = true;
    } else if (n.partial) {
      n.mesh.material.uniforms.uSkip.value.set(0, 0, 0, 0); n.partial = false;
    }
    n.drawn = this.frame; // the tile selected here (drawn when in view)
    if (n.mesh) {
      const ua = n.mesh.material.uniforms.uAppear;
      if (ua.value < 1) { const now = performance.now(); n.appearT ??= now; ua.value = Math.min(1, (now - n.appearT) / 600); }
    }
    // Land cover and water load for off-screen tiles near you too, so turning shows them finished.
    if (n.lcPending) { this.attachLc(n); if (n.lcPending) this.want(n); }
    if (n.waterPending) { this.attachWater(n); if (n.waterPending) this.wants++; } // water never holds the loading screen
    if (!vis) return;
    this.visible.push(n);
    if (!n.aridDone && n.mesh && n.cLL && (this.frame + n.x) % 15 === 0) n.mesh.material.uniforms.uArid.value = this.aridAt(n, n.cLL[0], n.cLL[1]);
  }

  // Request the elevation data of the finer tiles this one will split into, so every detail level
  // downloads in parallel instead of one level after another.
  prefetch(n, err, tau, vis, depth) {
    if (depth <= 0 || n.z >= this.maxZ || err <= tau) return;
    if (!n.children) {
      n.children = [];
      for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) n.children.push(new Node(n.z + 1, n.x * 2 + i, n.y * 2 + j, n));
    }
    for (const c of n.children) {
      const cv = vis && this.isVisible(c);
      if (!cv && !this.near(c)) continue;
      c.used = this.frame;
      const ce = this.screenError(c);
      const d = this.demSource(c.z, c.x, c.y);
      if (d && d.wait) this.store.request(d.src, d.z, d.x, d.y, (cv ? ce : ce * 0.3) * 0.5);
      this.prefetch(c, ce, tau, cv, depth - 1);
    }
  }

  // Count unfinished work; work within ~4 km of the viewer is what the loading screen waits for.
  want(n) {
    this.wants++;
    if (len(sub(this.camEcef, n.center)) - n.radius < 4000) this.wantsNear++;
  }

  load(n, priority) {
    this.want(n);
    const s = this.demSource(n.z, n.x, n.y);
    if (!s) return;
    if (s.wait) { this.store.request(s.src, s.z, s.x, s.y, priority); return; }
    if (performance.now() - this.frameStart > this.buildMs) return;
    this.build(n, s);
  }

  build(n, s) {
    const v = s.entry.value;
    const sc = 2 ** (n.z - s.z);
    const u0 = n.x / sc - s.x, t0 = n.y / sc - s.y, us = 1 / sc;
    const nv = (N + 1) * (N + 1);
    const total = nv + 4 * (N + 1);
    const ecef = new Float64Array(nv * 3);
    const heights = new Float32Array(nv);
    const sea = new Float32Array(total);
    let mn = Infinity, mx = -Infinity;
    const lats = new Float64Array(N + 1), lons = new Float64Array(N + 1);
    for (let k = 0; k <= N; k++) { lats[k] = tileLat(n.y + k / N, n.z); lons[k] = tileLon(n.x + k / N, n.z); }
    const p = [0, 0, 0];
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const idx = j * (N + 1) + i;
      let h = sampleDem(v, u0 + (i / N) * us, t0 + (j / N) * us);
      if (h < 0 && !inBasin(lats[j] / D2R, lons[i] / D2R)) { h = 0; sea[idx] = 1; }
      heights[idx] = h;
      if (h < mn) mn = h; if (h > mx) mx = h;
      llhToEcef(lats[j], lons[i], h, p);
      ecef[idx * 3] = p[0]; ecef[idx * 3 + 1] = p[1]; ecef[idx * 3 + 2] = p[2];
    }
    n.minH = mn; n.maxH = mx; n.bounds();
    const c = n.center;
    n.meshCenter = c;
    const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3), uv = new Float32Array(total * 2), geo = new Float32Array(total * 3);
    const o = this.origin.ecef, E = this.origin.enu;
    const tileUp = [c[0] / len(c), c[1] / len(c), c[2] / len(c)];
    const at = (i, j) => (Math.min(Math.max(j, 0), N) * (N + 1) + Math.min(Math.max(i, 0), N)) * 3;
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const idx = j * (N + 1) + i, k = idx * 3;
      const x = ecef[k], y = ecef[k + 1], z = ecef[k + 2];
      pos[k] = x - c[0]; pos[k + 1] = y - c[1]; pos[k + 2] = z - c[2];
      const a = at(i - 1, j), b = at(i + 1, j), cc = at(i, j - 1), d = at(i, j + 1);
      const ex = ecef[b] - ecef[a], ey = ecef[b + 1] - ecef[a + 1], ez = ecef[b + 2] - ecef[a + 2];
      const sx = ecef[d] - ecef[cc], sy = ecef[d + 1] - ecef[cc + 1], sz = ecef[d + 2] - ecef[cc + 2];
      // east × south points down; use south × east
      let nx = sy * ez - sz * ey, ny = sz * ex - sx * ez, nz = sx * ey - sy * ex;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      if (nx * tileUp[0] + ny * tileUp[1] + nz * tileUp[2] < 0) { nx = -nx; ny = -ny; nz = -nz; }
      nor[k] = nx; nor[k + 1] = ny; nor[k + 2] = nz;
      uv[idx * 2] = i / N; uv[idx * 2 + 1] = j / N;
      const dx = x - o[0], dy = y - o[1], dz = z - o[2];
      geo[k] = dx * E.e[0] + dy * E.e[1] + dz * E.e[2];
      geo[k + 1] = dx * E.n[0] + dy * E.n[1] + dz * E.n[2];
      geo[k + 2] = heights[idx];
    }
    // Edge stitching: for every edge vertex, the height change that puts it on the edge of a
    // neighbour 1, 2 or 3 levels coarser (sampled from that level's own elevation tile, so it
    // matches the neighbour's vertices exactly). The vertex shader applies the right one each frame.
    const morph = new Float32Array(total * 4);
    for (let k = 0; k < nv; k++) morph[k * 4] = -1;
    const coarseSrc = [null];
    for (let k = 1; k <= 3; k++) coarseSrc.push(n.z - k >= 0 ? this.demSource(n.z - k, n.x >> k, n.y >> k, true) : null);
    const vtx = (side, t) => side === 0 ? [t, 0] : side === 1 ? [N, t] : side === 2 ? [t, N] : [0, t];
    for (let side = 0; side < 4; side++) {
      for (let t = 0; t <= N; t++) {
        const [i, j] = vtx(side, t), idx = j * (N + 1) + i;
        if (morph[idx * 4] >= 0) continue; // corner already assigned
        morph[idx * 4] = side;
        for (let k = 1; k <= 3; k++) {
          const step = 1 << k;
          const t0 = Math.floor(t / step) * step, t1 = Math.min(t0 + step, N), f = (t - t0) / step;
          const H = (tt) => {
            const [ii, jj] = vtx(side, tt);
            const cs = coarseSrc[k];
            if (cs) return this.sampleSource(cs, n.x + ii / N, n.y + jj / N, n.z, lats[jj] / D2R, lons[ii] / D2R);
            return heights[jj * (N + 1) + ii];
          };
          const hc = f === 0 ? H(t0) : H(t0) * (1 - f) + H(t1) * f;
          morph[idx * 4 + k] = hc - heights[idx];
        }
      }
    }

    // Appear morph: each vertex starts at the parent tile's surface and eases to its own height,
    // so new detail grows in instead of popping. Edges are left to the edge stitching.
    const pop = new Float32Array(total);
    if (coarseSrc[1]) {
      const hp = new Float32Array(nv);
      for (let j = 0; j <= N; j += 2) for (let i = 0; i <= N; i += 2)
        hp[j * (N + 1) + i] = this.sampleSource(coarseSrc[1], n.x + i / N, n.y + j / N, n.z, lats[j] / D2R, lons[i] / D2R);
      for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
        if (!(i & 1) && !(j & 1)) continue;
        const i0 = i & ~1, j0 = j & ~1, i1 = Math.min(i0 + 2, N), j1 = Math.min(j0 + 2, N);
        const fx = (i - i0) / 2, fy = (j - j0) / 2;
        const a = hp[j0 * (N + 1) + i0], b = hp[j0 * (N + 1) + i1], c2 = hp[j1 * (N + 1) + i0], d = hp[j1 * (N + 1) + i1];
        hp[j * (N + 1) + i] = (a * (1 - fx) + b * fx) * (1 - fy) + (c2 * (1 - fx) + d * fx) * fy;
      }
      for (let j = 1; j < N; j++) for (let i = 1; i < N; i++) {
        const idx = j * (N + 1) + i, d = hp[idx] - heights[idx];
        pop[idx] = Number.isFinite(d) && Math.abs(d) < 2000 ? d : 0;
      }
    }

    // skirts (only hide sub-metre cracks now that edges are stitched)
    const skirt = Math.min((n.widthM / N) * 0.6, 3000) + 2;
    const edges = [];
    for (let i = 0; i <= N; i++) edges.push([i, 0]);
    for (let j = 0; j <= N; j++) edges.push([N, j]);
    for (let i = N; i >= 0; i--) edges.push([i, N]);
    for (let j = N; j >= 0; j--) edges.push([0, j]);
    // edges has 4*(N+1) entries
    edges.forEach(([i, j], e) => {
      const src = j * (N + 1) + i, dst = nv + e;
      const ks = src * 3, kd = dst * 3;
      const up = [ecef[ks], ecef[ks + 1], ecef[ks + 2]];
      const ul = len(up);
      pos[kd] = pos[ks] - (up[0] / ul) * skirt; pos[kd + 1] = pos[ks + 1] - (up[1] / ul) * skirt; pos[kd + 2] = pos[ks + 2] - (up[2] / ul) * skirt;
      nor[kd] = nor[ks]; nor[kd + 1] = nor[ks + 1]; nor[kd + 2] = nor[ks + 2];
      uv[dst * 2] = uv[src * 2]; uv[dst * 2 + 1] = uv[src * 2 + 1];
      geo[kd] = geo[ks]; geo[kd + 1] = geo[ks + 1]; geo[kd + 2] = geo[ks + 2];
      sea[dst] = sea[src];
      pop[dst] = pop[src];
      for (let q = 0; q < 4; q++) morph[dst * 4 + q] = morph[src * 4 + q];
    });
    const index = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, b = a + 1, cc = a + N + 1, d = cc + 1;
      index.push(a, cc, b, b, cc, d);
    }
    const ring = (e) => nv + e;
    const edgeSrc = edges.map(([i, j]) => j * (N + 1) + i);
    for (let e = 0; e < edges.length - 1; e++) {
      if ((e + 1) % (N + 1) === 0) continue; // corner break between edges
      const a = edgeSrc[e], b = edgeSrc[e + 1], ad = ring(e), bd = ring(e + 1);
      index.push(a, ad, b, b, ad, bd);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setAttribute('aGeo', new THREE.BufferAttribute(geo, 3));
    g.setAttribute('aSea', new THREE.BufferAttribute(sea, 1));
    g.setAttribute('aMorph', new THREE.BufferAttribute(morph, 4));
    g.setAttribute('aPop', new THREE.BufferAttribute(pop, 1));
    g.setIndex(total > 65535 ? new THREE.Uint32BufferAttribute(index, 1) : new THREE.Uint16BufferAttribute(index, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), n.radius);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        ...this.uniforms,
        uLc: { value: this.dummyLc },
        uLcXf: { value: new THREE.Vector4(0, 0, 1, 1) },
        uLcSize: { value: new THREE.Vector2(1, 1) },
        uHasLc: { value: 0 },
        uDorm: { value: 1 },
        uRelief: { value: this.reliefTex(v) },
        uFeat: { value: this.featTex(v) },
        uLidar: { value: s.src === 'u' ? 1 : 0 },
        uReliefXf: { value: this.reliefXf(v, u0, t0, us) },
        uWater: { value: this.dummyLc },
        uWaterXf: { value: new THREE.Vector4(0, 0, 1, 1) },
        uHasWater: { value: 0 },
        uArid: { value: this.aridAt(n, lats[N >> 1] / D2R, lons[N >> 1] / D2R) },
        uTileCenter: { value: new THREE.Vector3(c[0], c[1], c[2]) },
        uEdge: { value: new THREE.Vector4(0, 0, 0, 0) },
        uSkip: { value: new THREE.Vector4(0, 0, 0, 0) },
        uAppear: { value: coarseSrc[1] ? 0 : 1 },
      },
      vertexShader: terrainVertex,
      fragmentShader: terrainFragment,
      side: THREE.DoubleSide,
    });
    if (n.mesh) { n.mesh.geometry.dispose(); n.mesh.material.dispose(); this.group.remove(n.mesh); }
    const m = new THREE.Mesh(g, mat);
    n.cLL = [lats[N >> 1] / D2R, lons[N >> 1] / D2R];
    m.frustumCulled = false; m.matrixAutoUpdate = false; m.visible = false;
    this.group.add(m);
    n.mesh = m; n.ready = true; n.demSrc = s.src; n.demZ = s.z;
    n.demRef = { v, u0, t0, us };
    n.lcPending = true; n.waterPending = n.z >= WATER_MIN_Z;
    this.attachLc(n);
    if (n.waterPending) this.attachWater(n);
  }

  reliefTex(v) {
    if (!v.relief) return this.dummyRelief;
    if (!v.reliefTex) {
      const t = new THREE.DataTexture(v.relief, v.w, v.h, THREE.RGBAFormat, THREE.UnsignedByteType);
      t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
      t.flipY = false; t.needsUpdate = true; this.renderer?.initTexture(t); // upload now, not on first view
      v.reliefTex = t;
    }
    return v.reliefTex;
  }
  featTex(v) {
    if (!v.feat) return this.dummyFeat;
    if (!v.featTex) {
      const t = new THREE.DataTexture(v.feat, v.w, v.h, THREE.RGBAFormat, THREE.UnsignedByteType);
      t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
      t.flipY = false; t.needsUpdate = true; this.renderer?.initTexture(t);
      v.featTex = t;
    }
    return v.featTex;
  }
  reliefXf(v, u0, t0, us) {
    if (v.centers) return new THREE.Vector4(u0, t0, us, us);
    const k = (v.w - 1) / v.w, o = 0.5 / v.w;
    return new THREE.Vector4(u0 * k + o, t0 * k + o, us * k, us * k);
  }

  attachWater(n) {
    if (this.store.dead('w')) { n.waterPending = false; return; }
    const z = Math.min(n.z, WATER_MAX_Z), sh = n.z - z;
    const e = this.store.get('w', z, n.x >> sh, n.y >> sh);
    if (e && e.state === 'ready') { this.applyWater(n, z, e); n.waterPending = false; return; }
    if (e && e.state === 'failed') { n.waterPending = false; return; }
    this.store.request('w', z, n.x >> sh, n.y >> sh, this.screenError(n) * 0.6);
    for (let dz = z - 1; dz >= WATER_MIN_Z; dz--) {
      const s2 = n.z - dz, a = this.store.get('w', dz, n.x >> s2, n.y >> s2);
      if (a && a.state === 'ready') { if (n.waterZ !== dz) this.applyWater(n, dz, a); break; }
    }
  }
  applyWater(n, z, e) {
    const v = e.value;
    if (!v.tex) {
      const t = new THREE.DataTexture(v.data, v.w, v.h, THREE.RedFormat, THREE.UnsignedByteType);
      t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
      t.flipY = false; t.needsUpdate = true; this.renderer?.initTexture(t); // upload now, not on first view
      v.tex = t;
    }
    const sc = 2 ** (n.z - z), u = n.mesh.material.uniforms;
    u.uWater.value = v.tex;
    u.uWaterXf.value.set(n.x / sc - (n.x >> (n.z - z)), n.y / sc - (n.y >> (n.z - z)), 1 / sc, 1 / sc);
    u.uHasWater.value = v.any > 0 ? 1 : 0;
    n.waterZ = z;
  }

  attachLc(n) {
    const s = this.lcSource(n.z, n.x, n.y);
    if (!s) { n.lcPending = false; return; }
    if (!s.entry || s.entry.state === 'loading') {
      this.store.request('l', s.z, s.x, s.y, this.screenError(n) * 0.5);
      // Meanwhile use any coarser ancestor that is ready.
      for (let dz = s.z - 1; dz >= 0; dz--) {
        const sh = n.z - dz, e = this.store.get('l', dz, n.x >> sh, n.y >> sh);
        if (e && e.state === 'ready') { this.applyLc(n, dz, n.x >> sh, n.y >> sh, e, true); break; }
      }
      return;
    }
    this.applyLc(n, s.z, s.x, s.y, s.entry, false);
  }

  applyLc(n, z, x, y, e, stillPending) {
    if (n.lcZ === z && !stillPending) { n.lcPending = false; return; }
    if (!e.value.tex) {
      const v = e.value;
      const t = new THREE.DataTexture(v.data, v.w, v.h, THREE.RedFormat, THREE.UnsignedByteType);
      t.magFilter = t.minFilter = THREE.NearestFilter; t.generateMipmaps = false; t.flipY = false;
      t.needsUpdate = true; this.renderer?.initTexture(t);
      v.tex = t;
    }
    const sc = 2 ** (n.z - z);
    const u = n.mesh.material.uniforms;
    u.uLc.value = e.value.tex;
    u.uLcXf.value.set(n.x / sc - x, n.y / sc - y, 1 / sc, 1 / sc);
    u.uLcSize.value.set(e.value.w, e.value.h);
    u.uHasLc.value = e.value.any > 0 ? 1 : 0;
    u.uDorm.value = e.value.dorm ?? 1;
    n.lcZ = z;
    n.lcPending = stillPending;
  }

  disposeNode(n) {
    if (n.children) for (const c of n.children) this.disposeNode(c);
    n.children = null;
    if (n.mesh) { n.mesh.geometry.dispose(); n.mesh.material.dispose(); this.group.remove(n.mesh); }
    n.mesh = null; n.ready = false; n.lcZ = undefined; n.waterZ = undefined;
  }

  prune(n) {
    if (!n.children) return;
    const stale = (x) => this.frame - x.used > 600 && (!x.children || x.children.every(stale));
    if (n.children.every(stale)) { for (const c of n.children) this.disposeNode(c); n.children = null; return; }
    for (const c of n.children) this.prune(c);
  }

  stats() {
    let fine = 0;
    for (const m of this.visible) fine++;
    return { tiles: fine };
  }
}
