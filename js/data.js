// Streaming of raster data tiles (elevation + land cover) with a priority queue,
// concurrency limit and LRU cache.
import { tileBounds3857, tileLat, tileLon, radiiAt, D2R } from './geo.js';

const TERRARIUM = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
// USGS 3DEP dynamic elevation service: best available (1 m lidar where flown).
const USGS = (z, x, y) => {
  const b = tileBounds3857(z, x, y);
  return 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?' +
    `bbox=${b.join(',')}&bboxSR=3857&imageSR=3857&size=257,257&format=lerc&pixelType=F32` +
    '&interpolation=RSP_BilinearInterpolation&noData=-9999&f=image';
};
// ESA WorldCover 10 m land cover (2021) WMTS.
const WORLDCOVER = (z, x, y) =>
  'https://services.terrascope.be/wmts/v2?layer=WORLDCOVER_2021_MAP&style=default&tilematrixset=EPSG:3857' +
  `&Service=WMTS&Request=GetTile&Version=1.0.0&Format=image/png&TileMatrix=EPSG:3857:${z}&TileCol=${x}&TileRow=${y}`;

// USGS National Land Cover Database (30 m, contiguous US) via the MRLC WMS. Fallback when WorldCover can't be reached.
const NLCD = (z, x, y) =>
  'https://www.mrlc.gov/geoserver/mrlc_display/NLCD_2021_Land_Cover_L48/wms?service=WMS&version=1.1.1&request=GetMap' +
  `&layers=NLCD_2021_Land_Cover_L48&styles=&srs=EPSG:3857&bbox=${tileBounds3857(z, x, y).join(',')}&width=256&height=256&format=image/png&transparent=true`;

// USGS National Hydrography Dataset: river and lake polygons at true width.
// Large-scale layers (9 area, 12 waterbody) draw from ~z13; small-scale (7, 10) from z10.
// Only real open water: StreamRiver/SeaOcean areas; Lake/Pond, Reservoir, Estuary waterbodies.
const NHD = (z, x, y) => {
  const big = z >= 13, a = big ? 9 : 7, w = big ? 12 : 10;
  const defs = encodeURIComponent(JSON.stringify({ [a]: 'ftype IN (460,445)', [w]: 'ftype IN (390,436,493)' }));
  return 'https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer/export?' +
    `bbox=${tileBounds3857(z, x, y).join(',')}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true` +
    `&layers=show:${a},${w}&layerDefs=${defs}&f=image`;
};
export const WATER_MIN_Z = 10, WATER_MAX_Z = 16;

export const TERRARIUM_MAX_Z = 15;
export const USGS_Z = 17;      // 257 px over a z17 tile ≈ 0.9 m per sample in the US
export const LC_MAX_Z = 14;    // ≈ 7 m per pixel in the US, finer than the 10 m source

// WorldCover legend colours → our class ids (1..11). 0 = no data.
const LC_COLORS = [
  [0x00, 0x64, 0x00, 1],  // tree cover
  [0xff, 0xbb, 0x22, 2],  // shrubland
  [0xff, 0xff, 0x4c, 3],  // grassland
  [0xf0, 0x96, 0xff, 4],  // cropland
  [0xfa, 0x00, 0x00, 5],  // built-up (shown as grass, no infrastructure)
  [0xb4, 0xb4, 0xb4, 6],  // bare / sparse vegetation
  [0xf0, 0xf0, 0xf0, 7],  // snow and ice
  [0x00, 0x64, 0xc8, 8],  // permanent water
  [0x00, 0x96, 0xa0, 9],  // herbaceous wetland
  [0x00, 0xcf, 0x75, 10], // mangroves
  [0xfa, 0xe6, 0xa0, 11], // moss and lichen
];

// NLCD legend colours → our class ids. 12..16 are classes only NLCD distinguishes.
const NLCD_COLORS = [
  [0x46, 0x6b, 0x9f, 8],  // 11 open water
  [0xd1, 0xde, 0xf8, 7],  // 12 perennial ice / snow
  [0xde, 0xc5, 0xc5, 5],  // 21 developed, open space
  [0xd9, 0x92, 0x82, 5],  // 22 developed, low
  [0xeb, 0x00, 0x00, 5],  // 23 developed, medium
  [0xab, 0x00, 0x00, 5],  // 24 developed, high
  [0xb3, 0xac, 0x9f, 6],  // 31 barren (rock, sand, clay)
  [0x68, 0xab, 0x5f, 12], // 41 deciduous forest
  [0x1c, 0x5f, 0x2c, 13], // 42 evergreen forest
  [0xb5, 0xc5, 0x8f, 14], // 43 mixed forest
  [0xcc, 0xb8, 0x79, 2],  // 52 shrub / scrub
  [0xdf, 0xdf, 0xc2, 3],  // 71 grassland / herbaceous
  [0xdc, 0xd9, 0x39, 15], // 81 pasture / hay
  [0xab, 0x6c, 0x28, 4],  // 82 cultivated crops
  [0xb8, 0xd9, 0xeb, 16], // 90 woody wetlands
  [0x6c, 0x9f, 0xb8, 9],  // 95 emergent herbaceous wetlands
];
export const LC_NAMES = { l: 'ESA WorldCover 10 m', n: 'USGS NLCD 30 m' };

let lercPromise = null;
async function lerc() {
  if (!lercPromise) {
    lercPromise = import('./vendor/LercDecode.es.js').then(async (L) => {
      await L.load({ locateFile: (f) => new URL('./vendor/' + f, import.meta.url).href });
      return L;
    });
  }
  return lercPromise;
}

const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(256, 256) : document.createElement('canvas');
canvas.width = canvas.height = 256;
const ctx = canvas.getContext('2d', { willReadFrequently: true });

async function pixels(blob) {
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
  ctx.clearRect(0, 0, bmp.width, bmp.height);
  ctx.drawImage(bmp, 0, 0);
  const d = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close?.();
  return d;
}

// Relief normals (east, north, up) and a small ambient-occlusion term from the full-resolution DEM.
function reliefMap(h, w, hh, z, x, y, centers) {
  const latC = tileLat(y + 0.5, z);
  const tileW = (2 * Math.PI * radiiAt(latC).perLon) / 2 ** z;
  const px = tileW / (centers ? w : w - 1);
  const out = new Uint8Array(w * hh * 4);
  const at = (i, j) => h[Math.min(Math.max(j, 0), hh - 1) * w + Math.min(Math.max(i, 0), w - 1)];
  const R = 3;
  for (let j = 0; j < hh; j++) for (let i = 0; i < w; i++) {
    const dzdx = (at(i + 1, j) - at(i - 1, j)) / (2 * px);
    const dzdn = (at(i, j - 1) - at(i, j + 1)) / (2 * px);
    const l = Math.hypot(dzdx, dzdn, 1);
    const k = (j * w + i) * 4;
    out[k] = (-dzdx / l * 0.5 + 0.5) * 255;
    out[k + 1] = (-dzdn / l * 0.5 + 0.5) * 255;
    out[k + 2] = (1 / l * 0.5 + 0.5) * 255;
    // occlusion: how far this point sits below its neighbourhood, relative to the neighbourhood size
    const c = at(i, j);
    const m = (at(i - R, j) + at(i + R, j) + at(i, j - R) + at(i, j + R) + at(i - R, j - R) + at(i + R, j + R) + at(i - R, j + R) + at(i + R, j - R)) / 8;
    const occ = Math.max(0, Math.min(1, ((m - c) / (R * px)) * 1.2));
    out[k + 3] = (1 - occ) * 255;
  }
  return out;
}

async function loadTerrarium(z, x, y, signal) {
  const r = await fetch(TERRARIUM(z, x, y), { signal, mode: 'cors' });
  if (!r.ok) throw new Error('http ' + r.status);
  const img = await pixels(await r.blob());
  const n = img.width * img.height, src = img.data, h = new Float32Array(n);
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = src[i * 4] * 256 + src[i * 4 + 1] + src[i * 4 + 2] / 256 - 32768;
    h[i] = v; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  // Terrarium samples are pixel centres.
  return { kind: 'terrarium', w: img.width, h: img.height, data: h, min: mn, max: mx, centers: true,
    relief: reliefMap(h, img.width, img.height, z, x, y, true) };
}

async function loadUsgs(z, x, y, signal) {
  const [L, r] = await Promise.all([lerc(), fetch(USGS(z, x, y), { signal, mode: 'cors' })]);
  if (!r.ok) throw new Error('http ' + r.status);
  const buf = await r.arrayBuffer();
  const pb = L.decode(buf);
  const px = pb.pixels[0], n = pb.width * pb.height;
  const out = new Float32Array(n);
  let mn = Infinity, mx = -Infinity, bad = 0;
  for (let i = 0; i < n; i++) {
    const v = px[i];
    const ok = (!pb.mask || pb.mask[i]) && v > -500 && v < 9000;
    if (!ok) { out[i] = NaN; bad++; continue; }
    out[i] = v; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  if (bad > n * 0.02) return null; // patchy coverage: fall back to the coarser source
  if (bad) for (let i = 0; i < n; i++) if (Number.isNaN(out[i])) out[i] = mn;
  // Samples sit exactly on the tile grid (257 over the tile, edges shared).
  return { kind: 'usgs', w: pb.width, h: pb.height, data: out, min: mn, max: mx, centers: false,
    relief: reliefMap(out, pb.width, pb.height, z, x, y, false) };
}

const lcState = { wcFail: 0, wcOk: 0, last: null };
async function loadLandcover(z, x, y, signal) {
  if (lcState.wcOk || lcState.wcFail < 3) {
    try {
      const v = await loadClasses(WORLDCOVER(z, x, y), LC_COLORS, signal);
      lcState.wcOk++; lcState.last = 'l';
      return fillDeveloped(v, z, x);
    } catch (e) { lcState.wcFail++; }
  }
  const v = await loadClasses(NLCD(z, x, y), NLCD_COLORS, signal);
  lcState.last = 'n';
  return fillDeveloped(v, z, x);
}

// No infrastructure: developed pixels take the class of the nearest natural pixel
// (two-pass nearest-label propagation). Fully built-up tiles get the regional natural cover.
function fillDeveloped(v, z, x) {
  const { w, h, data } = v;
  let dev = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === 5) dev++;
  if (!dev) return v;
  const lon = tileLon(x + 0.5, z) / D2R;
  const regional = lon < -100 ? 2 : 3; // west: scrub, east: grassland
  if (dev === data.length || dev > data.length - 8) { data.fill(regional); return v; }
  const dist = new Float32Array(w * h);
  for (let i = 0; i < data.length; i++) dist[i] = data[i] === 5 || data[i] === 0 ? 1e9 : 0;
  const pass = (fwd) => {
    for (let jj = 0; jj < h; jj++) {
      const j = fwd ? jj : h - 1 - jj;
      for (let ii = 0; ii < w; ii++) {
        const i = fwd ? ii : w - 1 - ii, k = j * w + i;
        const nb = fwd ? [[i - 1, j, 1], [i, j - 1, 1], [i - 1, j - 1, 1.41], [i + 1, j - 1, 1.41]]
                       : [[i + 1, j, 1], [i, j + 1, 1], [i + 1, j + 1, 1.41], [i - 1, j + 1, 1.41]];
        for (const [a, b, c] of nb) {
          if (a < 0 || b < 0 || a >= w || b >= h) continue;
          const q = b * w + a;
          if (dist[q] + c < dist[k]) { dist[k] = dist[q] + c; data[k] = data[q]; }
        }
      }
    }
  };
  pass(true); pass(false);
  for (let i = 0; i < data.length; i++) if (data[i] === 5) data[i] = regional;
  return v;
}

async function loadWater(z, x, y, signal) {
  const r = await fetch(NHD(z, x, y), { signal, mode: 'cors' });
  if (!r.ok) throw new Error('http ' + r.status);
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('image')) throw new Error('not an image');
  const img = await pixels(await r.blob());
  const n = img.width * img.height, m = new Uint8Array(n);
  let any = 0;
  for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] > 40) { m[i] = 255; any++; }
  return { kind: 'water', w: img.width, h: img.height, data: m, any };
}
export const lcProvider = () => lcState.last;

async function loadClasses(url, palette, signal) {
  const r = await fetch(url, { signal, mode: 'cors' });
  if (!r.ok) throw new Error('http ' + r.status);
  const img = await pixels(await r.blob());
  const n = img.width * img.height, src = img.data, cls = new Uint8Array(n);
  let any = 0;
  for (let i = 0; i < n; i++) {
    if (src[i * 4 + 3] < 128) continue;
    const r0 = src[i * 4], g0 = src[i * 4 + 1], b0 = src[i * 4 + 2];
    let best = 0, bd = 1e9;
    for (const c of palette) {
      const d = (c[0] - r0) ** 2 + (c[1] - g0) ** 2 + (c[2] - b0) ** 2;
      if (d < bd) { bd = d; best = c[3]; }
    }
    if (bd < 3000) { cls[i] = best; any++; }
  }
  return { kind: 'lc', w: img.width, h: img.height, data: cls, any };
}

const LOADERS = { t: loadTerrarium, u: loadUsgs, l: loadLandcover, w: loadWater };

export class DataStore {
  constructor() {
    this.cache = new Map();     // key -> {state, value, used}
    this.queue = new Map();     // key -> {priority}
    this.active = 0;
    this.maxActive = 8;
    this.frame = 0;
    this.failures = { t: 0, u: 0, l: 0, w: 0 };
    this.ok = { t: 0, u: 0, l: 0, w: 0 };
    this.onLoad = null;
  }
  // A source is considered unavailable (e.g. blocked by CORS) after repeated failures with no successes.
  dead(src) { return this.ok[src] === 0 && this.failures[src] >= 4; }
  key(src, z, x, y) { return `${src}/${z}/${x}/${y}`; }
  get(src, z, x, y) {
    const e = this.cache.get(this.key(src, z, x, y));
    if (!e) return undefined;
    e.used = this.frame;
    return e;
  }
  request(src, z, x, y, priority) {
    const k = this.key(src, z, x, y);
    const e = this.cache.get(k);
    if (e) { e.used = this.frame; return e; }
    if (this.dead(src)) return { state: 'failed' };
    const q = this.queue.get(k);
    if (!q || q.priority < priority) this.queue.set(k, { src, z, x, y, priority, frame: this.frame });
    else q.frame = this.frame;
    return undefined;
  }
  pump() {
    this.frame++;
    // Forget stale requests (no longer wanted by anything on screen).
    for (const [k, q] of this.queue) if (this.frame - q.frame > 2) this.queue.delete(k);
    while (this.active < this.maxActive && this.queue.size) {
      let bk = null, bq = null;
      for (const [k, q] of this.queue) if (!bq || q.priority > bq.priority) { bk = k; bq = q; }
      this.queue.delete(bk);
      this.start(bk, bq);
    }
    if (this.cache.size > 900) this.evict(700);
  }
  start(k, q) {
    const entry = { state: 'loading', value: null, used: this.frame };
    this.cache.set(k, entry);
    this.active++;
    LOADERS[q.src](q.z, q.x, q.y).then((v) => {
      entry.value = v; entry.state = v ? 'ready' : 'failed';
      if (v) this.ok[q.src]++;
    }).catch((err) => {
      entry.state = 'failed'; this.failures[q.src]++;
      if (this.failures[q.src] <= 2) console.warn('tile load failed', k, err?.message || err);
    }).finally(() => { this.active--; this.onLoad?.(); });
  }
  evict(target) {
    const arr = [...this.cache.entries()].filter(([, e]) => e.state !== 'loading').sort((a, b) => a[1].used - b[1].used);
    for (const [k] of arr) {
      if (this.cache.size <= target) break;
      if (/^t\/[0-3]\//.test(k)) continue; // keep coarse world tiles
      const v = this.cache.get(k).value;
      v?.tex?.dispose(); v?.reliefTex?.dispose();
      this.cache.delete(k);
    }
  }
}
