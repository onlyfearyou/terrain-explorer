// Procedural, tileable ground materials generated once at start-up.
// Each layer is RGBA: rgb = sRGB colour, a = "height" used for natural height-blended transitions.
import * as THREE from 'three';

export const SIZE = 512;
export const LAYERS = ['grass', 'dryGrass', 'sand', 'rock', 'forestFloor', 'desertSoil', 'snow', 'gravel', 'canopy', 'dirt'];
// Layers replaced by real photo-scanned surfaces (CC0, ambientCG) once their images load.
const PHOTO = ['grass', 'dryGrass', 'sand', 'rock', 'forestFloor', 'desertSoil', 'gravel', 'dirt'];

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// Tileable value noise with integer period.
function makeNoise(seed) {
  const r = rng(seed), P = 256, g = new Float32Array(P * P);
  for (let i = 0; i < g.length; i++) g[i] = r();
  return (x, y, period) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const m = (v) => ((v % period) + period) % period;
    const x0 = m(xi), x1 = m(xi + 1), y0 = m(yi), y1 = m(yi + 1);
    const a = g[(y0 & 255) * P + (x0 & 255)], b = g[(y0 & 255) * P + (x1 & 255)];
    const c = g[(y1 & 255) * P + (x0 & 255)], d = g[(y1 & 255) * P + (x1 & 255)];
    return (a + (b - a) * ux) * (1 - uy) + (c + (d - c) * ux) * uy;
  };
}
function fbm(n, u, v, base, oct, gain = 0.5) {
  let s = 0, a = 1, t = 0, f = base;
  for (let i = 0; i < oct; i++) { s += a * n(u * f, v * f, f); t += a; a *= gain; f *= 2; }
  return s / t;
}
const mix = (a, b, t) => a + (b - a) * t;
const mix3 = (c1, c2, t) => [mix(c1[0], c2[0], t), mix(c1[1], c2[1], t), mix(c1[2], c2[2], t)];
const sat = (x) => Math.min(Math.max(x, 0), 1);
const sstep = (a, b, x) => { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); };

// Scatter: returns 0..1 coverage of small blobs (pebbles, tufts) on a tileable jittered grid.
function scatter(r, cells, sizeMin, sizeMax) {
  const pts = [];
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
    pts.push([(i + r()) / cells, (j + r()) / cells, mix(sizeMin, sizeMax, r()), r()]);
  }
  const grid = new Float32Array(SIZE * SIZE), tone = new Float32Array(SIZE * SIZE);
  for (const [px, py, s, t] of pts) {
    const R = Math.ceil(s * SIZE);
    const cx = px * SIZE, cy = py * SIZE;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const d = Math.hypot(dx, dy) / (s * SIZE);
      if (d > 1) continue;
      const x = ((Math.round(cx + dx) % SIZE) + SIZE) % SIZE, y = ((Math.round(cy + dy) % SIZE) + SIZE) % SIZE;
      const v = Math.sqrt(1 - d * d);
      if (v > grid[y * SIZE + x]) { grid[y * SIZE + x] = v; tone[y * SIZE + x] = t; }
    }
  }
  return { grid, tone };
}

function layer(fn) {
  const out = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const [r, g, b, h] = fn(x / SIZE, y / SIZE, y * SIZE + x);
    const k = (y * SIZE + x) * 4;
    out[k] = sat(r) * 255; out[k + 1] = sat(g) * 255; out[k + 2] = sat(b) * 255; out[k + 3] = sat(h) * 255;
  }
  return out;
}

const GEN = {
  grass(n, r) {
    const tufts = scatter(r, 40, 0.008, 0.02);
    return layer((u, v, i) => {
      const blades = n(u * 256, v * 64, 256) * 0.6 + n(u * 64, v * 256, 64) * 0.4; // crossing blade strokes
      const fine = n(u * 128, v * 128, 128);
      const patch = fbm(n, u, v, 4, 4);
      let c = mix3([0.30, 0.40, 0.17], [0.44, 0.52, 0.24], patch);
      c = mix3(c, [0.55, 0.55, 0.30], sstep(0.62, 0.8, fbm(n, u + 0.3, v, 8, 3)) * 0.5); // straw
      const t = tufts.grid[i];
      c = mix3(c, [0.24, 0.33, 0.13], t * 0.5);
      const k = 0.78 + blades * 0.3 + fine * 0.12;
      return [c[0] * k, c[1] * k, c[2] * k, 0.35 + blades * 0.3 + t * 0.3];
    });
  },
  dryGrass(n, r) {
    const tufts = scatter(r, 36, 0.01, 0.024);
    return layer((u, v, i) => {
      const blades = n(u * 384, v * 384, 384) * 0.6 + n(u * 160, v * 160, 160) * 0.4;
      const patch = fbm(n, u, v, 4, 4);
      let c = mix3([0.55, 0.48, 0.31], [0.70, 0.62, 0.42], patch);
      const soil = sstep(0.55, 0.75, fbm(n, u + 0.7, v + 0.1, 8, 3));
      c = mix3(c, [0.56, 0.47, 0.35], soil * 0.7);
      const t = tufts.grid[i];
      c = mix3(c, [0.62, 0.55, 0.36], t * 0.4);
      const k = 0.78 + blades * 0.34;
      return [c[0] * k, c[1] * k, c[2] * k, 0.3 + blades * 0.35 + t * 0.3 - soil * 0.2];
    });
  },
  sand(n) {
    return layer((u, v) => {
      const ripple = Math.sin((v * 22 + fbm(n, u, v, 6, 3) * 3.0) * Math.PI * 2) * 0.5 + 0.5;
      const grain = n(u * 512, v * 512, 512);
      const patch = fbm(n, u, v, 4, 4);
      let c = mix3([0.76, 0.66, 0.50], [0.84, 0.75, 0.59], patch);
      const k = 0.92 + ripple * 0.08 + grain * 0.08;
      return [c[0] * k, c[1] * k, c[2] * k, 0.2 + ripple * 0.15 + grain * 0.1];
    });
  },
  rock(n) {
    return layer((u, v) => {
      const big = fbm(n, u, v, 3, 5);
      const ridged = 1 - Math.abs(fbm(n, u + 0.4, v * 1.0, 6, 4) * 2 - 1);
      const crack = sstep(0.95, 0.995, ridged) * 0.6;
      const strata = Math.sin((v * 9 + big * 2.5) * Math.PI * 2) * 0.5 + 0.5;
      const grain = n(u * 256, v * 256, 256);
      let c = mix3([0.43, 0.40, 0.37], [0.60, 0.56, 0.51], big);
      c = mix3(c, [0.55, 0.45, 0.36], sstep(0.4, 0.8, fbm(n, u + 0.2, v + 0.6, 4, 3)) * 0.5); // iron staining
      c = mix3(c, [0.42, 0.45, 0.33], sstep(0.72, 0.85, fbm(n, u + 0.9, v, 16, 3)) * 0.6); // lichen
      const k = (0.82 + strata * 0.1 + grain * 0.14) * (1 - crack * 0.55);
      return [c[0] * k, c[1] * k, c[2] * k, 0.55 + big * 0.35 - crack * 0.4];
    });
  },
  forestFloor(n, r) {
    const litter = scatter(r, 70, 0.004, 0.012);
    return layer((u, v, i) => {
      const patch = fbm(n, u, v, 4, 4);
      const needles = n(u * 300, v * 90, 300) * 0.5 + n(u * 90, v * 300, 90) * 0.5;
      let c = mix3([0.27, 0.21, 0.14], [0.40, 0.31, 0.20], patch);
      c = mix3(c, [0.28, 0.36, 0.16], sstep(0.6, 0.78, fbm(n, u + 0.5, v + 0.5, 6, 3)) * 0.7); // moss
      const l = litter.grid[i];
      c = mix3(c, mix3([0.50, 0.36, 0.20], [0.36, 0.25, 0.15], litter.tone[i]), l * 0.8);
      const k = 0.8 + needles * 0.3;
      return [c[0] * k, c[1] * k, c[2] * k, 0.3 + l * 0.4 + needles * 0.2];
    });
  },
  desertSoil(n, r) {
    const pebbles = scatter(r, 60, 0.003, 0.009);
    const bushes = scatter(r, 8, 0.012, 0.045);
    return layer((u, v, i) => {
      const patch = fbm(n, u, v, 4, 4);
      const grain = n(u * 512, v * 512, 512);
      let c = mix3([0.55, 0.48, 0.40], [0.68, 0.60, 0.50], patch);
      const p = pebbles.grid[i];
      c = mix3(c, mix3([0.48, 0.42, 0.36], [0.70, 0.64, 0.56], pebbles.tone[i]), p * 0.85);
      // sparse shrubs (sage, chamisa, creosote): ragged twiggy outlines, grey-green, a shadow at the base
      const rag = 0.35 + 0.9 * fbm(n, u, v, 96, 3);
      const bm = bushes.grid[i] * rag;
      const b = sstep(0.25, 0.55, bm);
      const shadow = sstep(0.05, 0.25, bm) * (1 - b);
      const t = bushes.tone[i];
      c = mix3(c, mix3(c, [0.38, 0.34, 0.28], 0.5), shadow * 0.6);
      const leaf = mix3([0.40, 0.42, 0.33], [0.55, 0.55, 0.44], t);
      c = mix3(c, mix3(leaf, [0.30, 0.31, 0.24], n(u * 256, v * 256, 256) * 0.6), b * 0.9);
      const k = 0.9 + grain * 0.14;
      return [c[0] * k, c[1] * k, c[2] * k, 0.25 + p * 0.3 + b * 0.45];
    });
  },
  snow(n) {
    return layer((u, v) => {
      const s = fbm(n, u, v, 4, 5);
      const sp = n(u * 512, v * 512, 512);
      const k = 0.9 + s * 0.08 + sp * 0.04;
      return [0.90 * k, 0.92 * k, 0.96 * k, 0.4 + s * 0.3];
    });
  },
  gravel(n, r) {
    const stones = scatter(r, 80, 0.004, 0.011);
    return layer((u, v, i) => {
      const patch = fbm(n, u, v, 4, 4);
      let c = mix3([0.45, 0.41, 0.35], [0.58, 0.53, 0.45], patch);
      const s = stones.grid[i];
      c = mix3(c, mix3([0.40, 0.38, 0.35], [0.70, 0.66, 0.60], stones.tone[i]), s * 0.9);
      const k = 0.85 + n(u * 512, v * 512, 512) * 0.12;
      return [c[0] * k, c[1] * k, c[2] * k, 0.2 + s * 0.6];
    });
  },
};

// Tree canopy seen from above: packed crowns, each lit from one side, dark gaps between.
GEN.canopy = (n, r) => {
  const crowns = scatter(r, 22, 0.022, 0.045);
  return layer((u, v, i) => {
    const g = crowns.grid[i], t = crowns.tone[i];
    const shade = 0.55 + 0.45 * g;
    const leaf = n(u * 256, v * 256, 256);
    const k = (0.35 + 0.65 * sstep(0.0, 0.35, g)) * shade * (0.85 + leaf * 0.3) * (0.85 + t * 0.3);
    return [k, k, k, 0.3 + g * 0.6];
  });
};

export function makeMaterialTextures() {
  const data = new Uint8Array(SIZE * SIZE * 4 * LAYERS.length);
  LAYERS.forEach((name, i) => {
    if (PHOTO.includes(name)) { data.fill(128, i * SIZE * SIZE * 4, (i + 1) * SIZE * SIZE * 4); return; } // photo arrives shortly
    data.set(GEN[name](makeNoise(101 + i * 7), rng(977 + i * 13)), i * SIZE * SIZE * 4);
  });
  const t = new THREE.DataArrayTexture(data, SIZE, SIZE, LAYERS.length);
  t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true; t.anisotropy = 8;
  t.needsUpdate = true;
  // detail normals (x, y in rg), flat until the photo layers arrive
  const nd = new Uint8Array(SIZE * SIZE * 4 * LAYERS.length);
  for (let i = 0; i < nd.length; i += 4) { nd[i] = 128; nd[i + 1] = 128; nd[i + 2] = 255; nd[i + 3] = 255; }
  const tn = new THREE.DataArrayTexture(nd, SIZE, SIZE, LAYERS.length);
  tn.format = THREE.RGBAFormat; tn.type = THREE.UnsignedByteType;
  tn.wrapS = tn.wrapT = THREE.RepeatWrapping;
  tn.magFilter = THREE.LinearFilter; tn.minFilter = THREE.LinearMipmapLinearFilter;
  tn.generateMipmaps = true; tn.anisotropy = 8; tn.needsUpdate = true;
  loadPhotos(t, tn);
  return { color: t, normal: tn };
}

async function readPixels(url) {
  const r = await fetch(url);
  const bmp = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const c = document.createElement('canvas'); c.width = SIZE; c.height = SIZE;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, SIZE, SIZE);
  return g.getImageData(0, 0, SIZE, SIZE).data;
}

async function loadPhotos(t, tn) {
  await Promise.all(PHOTO.map(async (name) => {
    const i = LAYERS.indexOf(name);
    try {
      const base = new URL(`../textures/ground/${name}`, import.meta.url).href;
      const [c, nh] = await Promise.all([readPixels(base + '.jpg'), readPixels(base + '_nh.jpg')]);
      const o = i * SIZE * SIZE * 4, d = t.image.data, n = tn.image.data;
      for (let k = 0; k < SIZE * SIZE; k++) {
        const q = k * 4;
        d[o + q] = c[q]; d[o + q + 1] = c[q + 1]; d[o + q + 2] = c[q + 2]; d[o + q + 3] = nh[q + 2]; // alpha = height
        n[o + q] = nh[q]; n[o + q + 1] = nh[q + 1];
      }
    } catch (e) { console.warn('ground photo failed', name, e); }
  }));
  t.needsUpdate = true; tn.needsUpdate = true;
}
