// Streaming of raster data tiles (elevation + land cover) with a priority queue,
// concurrency limit and LRU cache.
import { tileBounds3857 } from './geo.js';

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
  return { kind: 'terrarium', w: img.width, h: img.height, data: h, min: mn, max: mx, centers: true };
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
  return { kind: 'usgs', w: pb.width, h: pb.height, data: out, min: mn, max: mx, centers: false };
}

async function loadLandcover(z, x, y, signal) {
  const r = await fetch(WORLDCOVER(z, x, y), { signal, mode: 'cors' });
  if (!r.ok) throw new Error('http ' + r.status);
  const img = await pixels(await r.blob());
  const n = img.width * img.height, src = img.data, cls = new Uint8Array(n);
  let any = 0;
  for (let i = 0; i < n; i++) {
    if (src[i * 4 + 3] < 128) continue;
    const r0 = src[i * 4], g0 = src[i * 4 + 1], b0 = src[i * 4 + 2];
    let best = 0, bd = 1e9;
    for (const c of LC_COLORS) {
      const d = (c[0] - r0) ** 2 + (c[1] - g0) ** 2 + (c[2] - b0) ** 2;
      if (d < bd) { bd = d; best = c[3]; }
    }
    if (bd < 3000) { cls[i] = best; any++; }
  }
  return { kind: 'lc', w: img.width, h: img.height, data: cls, any };
}

const LOADERS = { t: loadTerrarium, u: loadUsgs, l: loadLandcover };

export class DataStore {
  constructor() {
    this.cache = new Map();     // key -> {state, value, used}
    this.queue = new Map();     // key -> {priority}
    this.active = 0;
    this.maxActive = 8;
    this.frame = 0;
    this.failures = { t: 0, u: 0, l: 0 };
    this.ok = { t: 0, u: 0, l: 0 };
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
      this.cache.delete(k);
    }
  }
}
