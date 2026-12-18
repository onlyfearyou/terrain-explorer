// Procedural 3D tree models, one family per vegetation form: real branch structure (tapered
// limbs that fork and thin out) carrying leaf or needle clusters. Near the viewer they are drawn
// as instanced 3D meshes; farther away as pictures rendered from these same models (impostors),
// so a tree looks the same whatever its distance.
import * as THREE from 'three';

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// ---------- foliage textures (alpha cut-outs), painted once ----------
// cells: 0 broad leaves, 1 needle spray, 2 scale foliage (juniper/cedar), 3 small leaves (shrubs)
export function makeFoliageTexture() {
  const S = 256, cv = document.createElement('canvas');
  cv.width = S * 4; cv.height = S;
  const g = cv.getContext('2d');
  const r = rng(77);
  const shade = (k) => `rgb(${Math.round(255 * k)},${Math.round(255 * k)},${Math.round(255 * k)})`;
  // broad leaves: many overlapping ovate leaves on twigs
  g.save(); g.translate(0, 0);
  for (let i = 0; i < 70; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * S * 0.42;
    const x = S / 2 + Math.cos(a) * d, y = S / 2 + Math.sin(a) * d, L = 18 + r() * 16;
    g.save(); g.translate(x, y); g.rotate(r() * Math.PI * 2);
    g.fillStyle = shade(0.55 + r() * 0.45);
    g.beginPath(); g.moveTo(0, -L); g.quadraticCurveTo(L * 0.55, 0, 0, L * 0.6); g.quadraticCurveTo(-L * 0.55, 0, 0, -L); g.fill();
    g.strokeStyle = shade(0.35); g.lineWidth = 1; g.beginPath(); g.moveTo(0, -L * 0.9); g.lineTo(0, L * 0.6); g.stroke();
    g.restore();
  }
  g.restore();
  // needle spray: a twig with fine needles both sides, several sprays
  g.save(); g.translate(S, 0);
  for (let k = 0; k < 7; k++) {
    const x0 = S / 2 + (r() - 0.5) * S * 0.5, y0 = S * 0.9, ang = -Math.PI / 2 + (r() - 0.5) * 1.2, len = S * (0.5 + r() * 0.3);
    for (let t = 0; t < 1; t += 0.025) {
      const x = x0 + Math.cos(ang) * len * t, y = y0 + Math.sin(ang) * len * t;
      for (const sd of [-1, 1]) {
        const na = ang + sd * (0.9 + r() * 0.3), nl = 14 + r() * 10;
        g.strokeStyle = shade(0.45 + r() * 0.5); g.lineWidth = 1.6;
        g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(na) * nl, y + Math.sin(na) * nl); g.stroke();
      }
    }
    g.strokeStyle = shade(0.3); g.lineWidth = 2.5; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x0 + Math.cos(ang) * len, y0 + Math.sin(ang) * len); g.stroke();
  }
  g.restore();
  // scale foliage: dense lumpy sprays
  g.save(); g.translate(S * 2, 0);
  for (let i = 0; i < 260; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * S * 0.44;
    g.fillStyle = shade(0.45 + r() * 0.55);
    g.beginPath(); g.ellipse(S / 2 + Math.cos(a) * d, S / 2 + Math.sin(a) * d, 6 + r() * 6, 3 + r() * 4, r() * 3, 0, Math.PI * 2); g.fill();
  }
  g.restore();
  // small leaves (shrubs)
  g.save(); g.translate(S * 3, 0);
  for (let i = 0; i < 180; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r()) * S * 0.44, L = 6 + r() * 7;
    g.save(); g.translate(S / 2 + Math.cos(a) * d, S / 2 + Math.sin(a) * d); g.rotate(r() * 6.3);
    g.fillStyle = shade(0.5 + r() * 0.5);
    g.beginPath(); g.ellipse(0, 0, L * 0.45, L, 0, 0, Math.PI * 2); g.fill(); g.restore();
  }
  g.restore();
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.NoColorSpace; t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 4;
  return t;
}

// ---------- geometry builder ----------
class Builder {
  constructor() { this.p = []; this.n = []; this.uv = []; this.leaf = []; this.cell = []; this.idx = []; }
  // tapered limb from a to b, radii ra -> rb
  limb(a, b, ra, rb, sides = 5) {
    const d = b.clone().sub(a), L = d.length(); if (L < 1e-5) return;
    const dir = d.clone().normalize();
    const ref = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = new THREE.Vector3().crossVectors(dir, ref).normalize(), v = new THREE.Vector3().crossVectors(dir, u);
    const base = this.p.length / 3;
    for (let ring = 0; ring < 2; ring++) {
      const c = ring ? b : a, r = ring ? rb : ra;
      for (let s = 0; s <= sides; s++) {
        const ang = (s / sides) * Math.PI * 2, cs = Math.cos(ang), sn = Math.sin(ang);
        const nx = u.x * cs + v.x * sn, ny = u.y * cs + v.y * sn, nz = u.z * cs + v.z * sn;
        this.p.push(c.x + nx * r, c.y + ny * r, c.z + nz * r); this.n.push(nx, ny, nz);
        this.uv.push(s / sides, ring * L * 4); this.leaf.push(0); this.cell.push(0);
      }
    }
    for (let s = 0; s < sides; s++) {
      const i0 = base + s, i1 = base + s + 1, j0 = base + sides + 1 + s, j1 = j0 + 1;
      this.idx.push(i0, j0, i1, i1, j0, j1);
    }
  }
  // foliage card: a quad of size w centred at c, facing a random direction, normal pointing out of the crown
  card(c, w, cell, out, r) {
    const nrm = out.clone().normalize();
    const t = new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5).cross(nrm).normalize();
    const b = new THREE.Vector3().crossVectors(nrm, t);
    // tilt the card so it is not flat against the crown surface
    const tilt = t.clone().multiplyScalar(0.0).add(nrm.clone().multiplyScalar(0.0));
    const base = this.p.length / 3;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const axisA = t.clone().multiplyScalar(w / 2), axisB = b.clone().applyAxisAngle(t, (r() - 0.5) * 1.6).multiplyScalar(w / 2);
    const cn = new THREE.Vector3().crossVectors(axisA, axisB).normalize();
    if (cn.dot(nrm) < 0) cn.negate();
    const n2 = cn.multiplyScalar(0.4).add(nrm.clone().multiplyScalar(0.6)).normalize(); // crown-shaped normals light like a mass of leaves
    for (const [x, y] of corners) {
      this.p.push(c.x + axisA.x * x + axisB.x * y + tilt.x, c.y + axisA.y * x + axisB.y * y + tilt.y, c.z + axisA.z * x + axisB.z * y + tilt.z);
      this.n.push(n2.x, n2.y, n2.z);
      this.uv.push((x + 1) / 2, (y + 1) / 2); this.leaf.push(1); this.cell.push(cell);
    }
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('aLeaf', new THREE.Float32BufferAttribute(this.leaf, 1));
    g.setAttribute('aCell', new THREE.Float32BufferAttribute(this.cell, 1));
    g.setIndex(this.p.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    return g;
  }
}

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Recursive branching. Returns branch tips (position, outward direction).
function grow(B, r, p, dir, len, rad, depth, P, tips, centre) {
  const end = p.clone().add(dir.clone().multiplyScalar(len));
  // gravity / phototropism bend
  end.y += len * P.bend;
  B.limb(p, end, rad, rad * P.taper, depth > 2 ? 5 : 3);
  if (depth <= 0) { tips.push([end, end.clone().sub(centre)]); return; }
  const kids = P.kids(depth, r);
  for (let i = 0; i < kids; i++) {
    const az = r() * Math.PI * 2;
    const spread = P.spread * (0.7 + r() * 0.6);
    const ref = Math.abs(dir.y) < 0.95 ? V(0, 1, 0) : V(1, 0, 0);
    const side = new THREE.Vector3().crossVectors(dir, ref).normalize().applyAxisAngle(dir, az);
    const nd = dir.clone().multiplyScalar(Math.cos(spread)).add(side.multiplyScalar(Math.sin(spread))).normalize();
    nd.y += P.up; nd.normalize();
    grow(B, r, end, nd, len * P.shrink * (0.8 + r() * 0.35), rad * P.taper * 0.85, depth - 1, P, tips, centre);
  }
}

// Each family is built at unit height (base y=0, top y≈1); crown radius ≈ 0.35-0.45 unless noted.
export const FAMILIES = ['cottonwood', 'hardwood', 'aspen', 'fir', 'pine', 'juniper', 'shrub', 'tropical', 'mangrove', 'generic'];

export function buildTree(family, leaves, seed) {
  const r = rng(seed), B = new Builder(), tips = [];
  const leafCell = family === 'fir' || family === 'pine' ? 1 : family === 'juniper' ? 2 : family === 'shrub' ? 3 : 0;
  const addLeaves = (density, size, jitter) => {
    if (!leaves) return;
    for (const [tp, out] of tips) for (let i = 0; i < density; i++) {
      const c = tp.clone().add(V((r() - 0.5) * jitter, (r() - 0.5) * jitter, (r() - 0.5) * jitter));
      B.card(c, size * (0.75 + r() * 0.5), leafCell, out.lengthSq() > 1e-6 ? out : V(0, 1, 0), r);
    }
  };
  if (family === 'cottonwood' || family === 'hardwood' || family === 'tropical' || family === 'generic') {
    const spreading = family === 'cottonwood';
    const trunkTop = spreading ? 0.3 : 0.38;
    B.limb(V(0, 0, 0), V(0, trunkTop, 0), spreading ? 0.03 : 0.022, spreading ? 0.024 : 0.018, 6);
    const centre = V(0, spreading ? 0.6 : 0.62, 0);
    const P = {
      bend: spreading ? -0.05 : 0.0, taper: 0.72, shrink: 0.74, up: spreading ? 0.05 : 0.25, spread: spreading ? 0.75 : 0.55,
      kids: (d) => (d >= 4 ? 3 : 2),
    };
    const limbs = spreading ? 3 : 4;
    for (let i = 0; i < limbs; i++) {
      const az = (i / limbs) * Math.PI * 2 + r();
      const d = V(Math.cos(az) * (spreading ? 0.75 : 0.45), 1, Math.sin(az) * (spreading ? 0.75 : 0.45)).normalize();
      grow(B, r, V(0, trunkTop, 0), d, spreading ? 0.2 : 0.17, 0.022, 4, P, tips, centre);
    }
    addLeaves(family === 'tropical' ? 4 : 3, family === 'tropical' ? 0.14 : 0.12, 0.05);
  } else if (family === 'aspen') {
    B.limb(V(0, 0, 0), V(0, 1, 0), 0.02, 0.004, 6);
    const centre = V(0, 0.7, 0);
    const P = { bend: 0.02, taper: 0.6, shrink: 0.65, up: 0.3, spread: 0.6, kids: () => 2 };
    for (let i = 0; i < 16; i++) {
      const y = 0.45 + (i / 16) * 0.5, az = r() * Math.PI * 2;
      grow(B, r, V(0, y, 0), V(Math.cos(az), 0.6, Math.sin(az)).normalize(), 0.12 * (1.1 - (y - 0.45)), 0.008, 2, P, tips, centre);
    }
    addLeaves(3, 0.08, 0.04);
  } else if (family === 'fir') {
    B.limb(V(0, 0, 0), V(0, 1, 0), 0.018, 0.003, 6);
    const centre = V(0, 0.5, 0);
    const P = { bend: -0.12, taper: 0.55, shrink: 0.55, up: -0.05, spread: 0.5, kids: () => 2 };
    for (let w = 0; w < 18; w++) {
      const y = 0.1 + (w / 18) * 0.86, L = 0.36 * (1 - (y - 0.1) / 0.9) + 0.02;
      for (let k = 0; k < 5; k++) {
        const az = (k / 5) * Math.PI * 2 + w * 0.7;
        grow(B, r, V(0, y, 0), V(Math.cos(az), -0.15, Math.sin(az)).normalize(), L, 0.006, 1, P, tips, V(0, y, 0));
      }
    }
    addLeaves(2, 0.1, 0.03);
  } else if (family === 'pine') {
    B.limb(V(0, 0, 0), V(0, 0.95, 0), 0.02, 0.008, 6);
    const centre = V(0, 0.78, 0);
    const P = { bend: 0.05, taper: 0.65, shrink: 0.7, up: 0.35, spread: 0.6, kids: () => 2 };
    for (let i = 0; i < 9; i++) {
      const y = 0.55 + (i / 9) * 0.38, az = r() * Math.PI * 2;
      grow(B, r, V(0, y, 0), V(Math.cos(az), 0.25, Math.sin(az)).normalize(), 0.16 * (1.2 - (y - 0.55)), 0.012, 2, P, tips, centre);
    }
    addLeaves(3, 0.12, 0.04);
  } else if (family === 'juniper' || family === 'shrub' || family === 'mangrove') {
    const stems = family === 'shrub' ? 7 : family === 'mangrove' ? 6 : 4;
    const centre = V(0, family === 'shrub' ? 0.45 : 0.55, 0);
    const P = { bend: 0, taper: 0.7, shrink: 0.7, up: 0.2, spread: 0.6, kids: () => 2 };
    if (family === 'mangrove') {
      for (let i = 0; i < 10; i++) { // arching prop roots
        const az = r() * Math.PI * 2, R = 0.25 + r() * 0.15;
        B.limb(V(Math.cos(az) * R, 0, Math.sin(az) * R), V(Math.cos(az) * R * 0.4, 0.22, Math.sin(az) * R * 0.4), 0.006, 0.008, 3);
      }
    }
    for (let i = 0; i < stems; i++) {
      const az = (i / stems) * Math.PI * 2 + r();
      const y0 = family === 'mangrove' ? 0.22 : 0;
      grow(B, r, V(0, y0, 0), V(Math.cos(az) * 0.5, 1, Math.sin(az) * 0.5).normalize(), family === 'shrub' ? 0.3 : 0.28, family === 'shrub' ? 0.012 : 0.02, 3, P, tips, centre);
    }
    addLeaves(family === 'shrub' ? 4 : 5, family === 'shrub' ? 0.2 : 0.16, 0.08);
  }
  // normalise to unit height
  const g = B.geometry();
  g.computeBoundingBox();
  const bb = g.boundingBox, h = Math.max(bb.max.y, 1e-3);
  g.scale(1 / h, 1 / h, 1 / h);
  g.computeBoundingBox();
  const b2 = g.boundingBox;
  g.userData.crownR = Math.max(b2.max.x - b2.min.x, b2.max.z - b2.min.z) / 2;
  return g;
}

// Shared shader for 3D trees (instanced) and for rendering their impostor pictures.
export const TREE_VS = /* glsl */`
attribute float aLeaf;
attribute float aCell;
uniform float uNear;
varying vec2 vUv;
varying float vLeaf;
varying float vCell;
varying vec3 vN;
varying vec3 vCol;
varying float vFade;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vUv = uv; vLeaf = aLeaf; vCell = aCell;
  vCol = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    vCol = instanceColor;
  #endif
  #ifdef USE_INSTANCING
    mat4 m = modelMatrix * instanceMatrix;
  #else
    mat4 m = modelMatrix;
  #endif
  vN = normalize(mat3(m) * normal);
  vec4 wp = m * vec4(position, 1.0);
  // hand over to the impostor pictures beyond uNear metres
  vFade = uNear > 0.0 ? 1.0 - smoothstep(uNear * 0.8, uNear, length(wp.xyz)) : 1.0;
  gl_Position = projectionMatrix * viewMatrix * wp;
  #include <logdepthbuf_vertex>
}`;

export const TREE_FS = /* glsl */`
uniform sampler2D uFoliage;
uniform vec3 uSunDir;
uniform vec3 uUpDir;
uniform vec3 uBark;
varying vec2 vUv;
varying float vLeaf;
varying float vCell;
varying vec3 vN;
varying vec3 vCol;
varying float vFade;
#include <common>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec3 alb; float a = 1.0;
  if (vLeaf > 0.5) {
    vec4 f = texture2D(uFoliage, vec2((vCell + vUv.x) / 4.0, vUv.y));
    a = f.a;
    alb = vCol * (0.55 + 0.6 * f.r);
  } else {
    // bark: vertical furrows broken up along the trunk
    float f1 = sin(vUv.x * 62.8 + sin(vUv.y * 7.0) * 1.5), f2 = sin(vUv.x * 150.0 + vUv.y * 11.0);
    float streak = 0.78 + 0.16 * f1 + 0.08 * f2;
    alb = uBark * streak;
  }
  a *= vFade;
  if (a < 0.35) discard;
  vec3 n = normalize(vN);
  if (!gl_FrontFacing) n = -n;
  float ndl = dot(n, uSunDir);
  float diff = vLeaf > 0.5 ? max(ndl, 0.0) * 0.8 + max(-ndl, 0.0) * 0.25 : max(ndl, 0.0); // leaves pass some light through
  float hemi = 0.55 + 0.45 * dot(n, uUpDir);
  vec3 lin = alb * alb; // to linear
  vec3 col = lin * (vec3(1.0, 0.94, 0.84) * 1.9 * diff + vec3(0.5, 0.6, 0.75) * 0.55 * hemi);
  col = col / (1.0 + col * 0.25);
  gl_FragColor = vec4(sqrt(col), a);
}`;
