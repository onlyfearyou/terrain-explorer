// Streaming of raster data tiles (elevation + land cover) with a priority queue,
// concurrency limit and LRU cache.
import { tileBounds3857, tileLat, tileLon, radiiAt, D2R } from './geo.js';
import { loadTrees } from './lidar.js';

const TERRARIUM = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
// USGS 3DEP dynamic elevation service: best available (1 m lidar where flown).
// Export pixels are cells covering the bbox, sampled at cell centres. We want samples exactly on the
// 256-cell tile grid (257 per side, edges shared with neighbours) plus one extra ring for full
// slope estimates at the edges: 259 cells over the tile grown by 1.5 cells each side.
// n x n tiles in one export: a big export costs about the same server time as a small one.
const USGS = (z, x, y, n = 1) => {
  const t0 = tileBounds3857(z, x, y), t1 = tileBounds3857(z, x + n - 1, y + n - 1);
  const b = [t0[0], t1[1], t1[2], t0[3]], c = (t0[2] - t0[0]) / 256, g = c * 1.5;
  const bb = [b[0] - g, b[1] - g, b[2] + g, b[3] + g];
  return 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?' +
    `bbox=${bb.join(',')}&bboxSR=3857&imageSR=3857&size=${256 * n + 3},${256 * n + 3}&format=lerc&pixelType=F32` +
    '&interpolation=RSP_BilinearInterpolation&compressionTolerance=0.05&noData=-9999&f=image';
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
export const LC_MAX_Z = 12;    // ≈ 30 m per pixel: matches NLCD, and every nearby tile shares the same land cover tile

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
export const LC_NAMES = { e: 'ground from LANDFIRE plant communities 30 m', n: 'ground from USGS NLCD 30 m' };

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

export async function decodeLerc(buf) {
  const L = await lerc();
  const pb = L.decode(buf);
  const data = pb.pixels[0], m = pb.mask;
  // pixels outside the data's coverage (masked) hold undefined values: mark them 0
  if (m) for (let i = 0; i < data.length; i++) if (!m[i]) data[i] = 0;
  return { w: pb.width, h: pb.height, data, masked: !!m };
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
function reliefMap(h, w, hh, z, x, y, centers, pxFactor) {
  const latC = tileLat(y + 0.5, z);
  const tileW = (2 * Math.PI * radiiAt(latC).perLon) / 2 ** z;
  const px = pxFactor ? (tileW / 256) : tileW / (centers ? w : w - 1);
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

// Fetch with a per-attempt timeout and retries: USGS servers sometimes stall for 10+ s on one
// request, while a retry of the same URL usually comes back in well under a second.
async function fetchRetry(url, signal, tries = 2, ms = 25000) {
  let last;
  for (let a = 0; a < tries; a++) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await fetch(url, { signal: ctl.signal, mode: 'cors' });
      if (r.ok) return r;
      last = new Error('http ' + r.status);
      if (r.status < 500 && r.status !== 429) throw last;
    } catch (e) {
      if (signal && signal.aborted) throw e;
      last = e;
    } finally {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    await new Promise(res => setTimeout(res, 300 * (a + 1)));
  }
  throw last;
}

// ---------- terrain features for the ground engine ----------
// Per pixel (RGBA8): R slope (0-70 deg), G small-scale relief (TPI, +-3 m within ~4 m: banks,
// rills, rock steps), B large-scale relief (TPI, +-20 m within ~40 m: ridges vs gullies),
// A water: 255 = water surface, 1-200 = proximity to water within ~30 m, 0 = dry land.
// Water comes from the lidar itself: 3DEP is hydro-flattened, so water is a perfectly smooth sheet.
function boxMean(h, W, H) {
  const I = new Float64Array((W + 1) * (H + 1));
  for (let j = 0; j < H; j++) {
    let row = 0;
    for (let i = 0; i < W; i++) { row += h[j * W + i]; I[(j + 1) * (W + 1) + i + 1] = I[j * (W + 1) + i + 1] + row; }
  }
  return (i, j, r) => {
    const x0 = Math.max(0, i - r), y0 = Math.max(0, j - r), x1 = Math.min(W, i + r + 1), y1 = Math.min(H, j + r + 1);
    return (I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0]) / ((x1 - x0) * (y1 - y0));
  };
}
export function terrainFeatures(h, W, H, px, lidar) {
  const out = new Uint8Array(W * H * 4);
  const at = (i, j) => h[Math.min(Math.max(j, 0), H - 1) * W + Math.min(Math.max(i, 0), W - 1)];
  const mean = boxMean(h, W, H);
  const rS = Math.max(1, Math.round(4 / px)), rL = Math.min(64, Math.max(2, Math.round(40 / px)));
  let lapMean = null;
  if (lidar && px < 6) {
    const lap = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++)
      lap[j * W + i] = Math.abs(4 * at(i, j) - at(i - 1, j) - at(i + 1, j) - at(i, j - 1) - at(i, j + 1));
    lapMean = boxMean(lap, W, H);
  }
  const water = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const k = j * W + i, c = h[k];
    const gx = (at(i + 1, j) - at(i - 1, j)) / (2 * px), gy = (at(i, j + 1) - at(i, j - 1)) / (2 * px);
    const deg = Math.atan(Math.hypot(gx, gy)) * 57.2958;
    out[k * 4] = Math.min(255, deg / 70 * 255);
    out[k * 4 + 1] = Math.max(0, Math.min(255, 128 + (c - mean(i, j, rS)) / 3 * 127));
    out[k * 4 + 2] = Math.max(0, Math.min(255, 128 + (c - mean(i, j, rL)) / 20 * 127));
    if (lapMean && deg < 1.5 && lapMean(i, j, 4) < 0.006) water[k] = 1;
  }
  // Drop tiny smooth patches (roofs, pads, isolated flat cells): keep water with enough smooth neighbours.
  if (lapMean) {
    const wm = boxMean(Float32Array.from(water), W, H), r = Math.max(2, Math.round(6 / px));
    for (let k = 0; k < W * H; k++) if (water[k] && wm(k % W, (k / W) | 0, r) < 0.6) water[k] = 2;
    for (let k = 0; k < W * H; k++) if (water[k] === 2) water[k] = 0;
  }
  // Distance to water (two-pass chamfer, metres) for the shore band.
  const d = new Float32Array(W * H).fill(1e9);
  for (let k = 0; k < W * H; k++) if (water[k]) d[k] = 0;
  const D = px, Dd = px * 1.4142;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const k = j * W + i; let v = d[k];
    if (i > 0) v = Math.min(v, d[k - 1] + D);
    if (j > 0) { v = Math.min(v, d[k - W] + D); if (i > 0) v = Math.min(v, d[k - W - 1] + Dd); if (i < W - 1) v = Math.min(v, d[k - W + 1] + Dd); }
    d[k] = v;
  }
  for (let j = H - 1; j >= 0; j--) for (let i = W - 1; i >= 0; i--) {
    const k = j * W + i; let v = d[k];
    if (i < W - 1) v = Math.min(v, d[k + 1] + D);
    if (j < H - 1) { v = Math.min(v, d[k + W] + D); if (i < W - 1) v = Math.min(v, d[k + W + 1] + Dd); if (i > 0) v = Math.min(v, d[k + W - 1] + Dd); }
    d[k] = v;
  }
  for (let k = 0; k < W * H; k++) out[k * 4 + 3] = water[k] ? 255 : d[k] < 30 ? Math.max(1, Math.round(200 * (1 - d[k] / 30))) : 0;
  return out;
}

async function loadTerrarium(z, x, y, signal) {
  const r = await fetchRetry(TERRARIUM(z, x, y), signal);
  if (!r.ok) throw new Error('http ' + r.status);
  const img = await pixels(await r.blob());
  const n = img.width * img.height, src = img.data, h = new Float32Array(n);
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = src[i * 4] * 256 + src[i * 4 + 1] + src[i * 4 + 2] / 256 - 32768;
    h[i] = v; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  // Terrarium samples are pixel centres.
  const tileW = (2 * Math.PI * radiiAt(tileLat(y + 0.5, z)).perLon) / 2 ** z;
  return { kind: 'terrarium', w: img.width, h: img.height, data: h, min: mn, max: mx, centers: true,
    relief: reliefMap(h, img.width, img.height, z, x, y, true),
    feat: terrainFeatures(h, img.width, img.height, tileW / img.width, false) };
}

// USGS elevation is fetched in 4x4-tile blocks (one 1027 px export) and split per tile.
// Each tile window is 259 px: the 257 on-grid samples plus one sample of padding per side.
const USGS_BLOCK = 4;
const usgsBlocks = new Map();
function usgsBlock(z, bx, by) {
  const key = z + '/' + bx + '/' + by;
  let p = usgsBlocks.get(key);
  if (!p) {
    p = (async () => {
      const [L, r] = await Promise.all([lerc(), fetchRetry(USGS(z, bx * USGS_BLOCK, by * USGS_BLOCK, USGS_BLOCK), null)]);
      const pb = L.decode(await r.arrayBuffer());
      const W = pb.width, px = pb.pixels[0], hb = new Float32Array(W * W);
      let lo = Infinity;
      for (let i = 0; i < W * W; i++) { const v = px[i]; if ((!pb.mask || pb.mask[i]) && v > -500 && v < 9000 && v < lo) lo = v; }
      for (let i = 0; i < W * W; i++) { const v = px[i]; hb[i] = (!pb.mask || pb.mask[i]) && v > -500 && v < 9000 ? v : lo; }
      const tileW = (2 * Math.PI * radiiAt(tileLat(by * USGS_BLOCK + 2, z)).perLon) / 2 ** z;
      // Features over the whole block, so neighbouring tiles inside it see each other's terrain.
      return { W, px, mask: pb.mask, feat: terrainFeatures(hb, W, W, tileW / 256, true) };
    })();
    p.catch(() => usgsBlocks.delete(key));
    usgsBlocks.set(key, p);
    while (usgsBlocks.size > 6) usgsBlocks.delete(usgsBlocks.keys().next().value);
  }
  return p;
}

async function loadUsgs(z, x, y, signal) {
  const bk = await usgsBlock(z, Math.floor(x / USGS_BLOCK), Math.floor(y / USGS_BLOCK));
  if (signal && signal.aborted) throw new Error('aborted');
  const W = 259, ox = (x % USGS_BLOCK) * 256, oy = (y % USGS_BLOCK) * 256;
  const n = W * W, out = new Float32Array(n);
  let mn = Infinity, mx = -Infinity, bad = 0;
  for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
    const s = (oy + j) * bk.W + ox + i, v = bk.px[s];
    const ok = (!bk.mask || bk.mask[s]) && v > -500 && v < 9000;
    const k = j * W + i;
    if (!ok) { out[k] = NaN; bad++; continue; }
    out[k] = v; if (v < mn) mn = v; if (v > mx) mx = v;
  }
  if (bad > n * 0.02) return null; // patchy coverage: fall back to the coarser source
  if (bad) for (let i = 0; i < n; i++) if (Number.isNaN(out[i])) out[i] = mn;
  // Relief from the padded grid (true slopes at the edges), then crop to the 257 on-grid samples.
  const G = W - 2;
  const reliefFull = reliefMap(out, W, W, z, x, y, false, 256 / (W - 1));
  const data = new Float32Array(G * G), relief = new Uint8Array(G * G * 4), feat = new Uint8Array(G * G * 4);
  for (let j = 0; j < G; j++) {
    data.set(out.subarray((j + 1) * W + 1, (j + 1) * W + 1 + G), j * G);
    relief.set(reliefFull.subarray(((j + 1) * W + 1) * 4, ((j + 1) * W + 1 + G) * 4), j * G * 4);
    const b0 = ((oy + j + 1) * bk.W + ox + 1) * 4;
    feat.set(bk.feat.subarray(b0, b0 + G * 4), j * G * 4);
  }
  return { kind: 'usgs', w: G, h: G, data, min: mn, max: mx, centers: false, relief, feat };
}

const lcState = { evtFail: 0, evtOk: 0, last: null };
const dataUrl = (f) => new URL('../data/' + f, import.meta.url);
let groundP = null;
// LANDFIRE plant community (EVT) -> ground class, and per-class dryness, from the data tables.
const groundTables = () => groundP ||= Promise.all([
  fetch(dataUrl('evt-ground.json')).then((r) => r.json()),
  fetch(dataUrl('ground-classes.json')).then((r) => r.json()),
]).then(([map, cls]) => {
  const lut = new Uint8Array(10000), dorm = new Uint8Array(10000);
  for (const k in map) { lut[+k] = map[k] >> 2; dorm[+k] = map[k] & 3; }
  const dry = new Float32Array(64);
  for (const k in cls) if (k[0] !== '_') dry[+k] = cls[k].dry;
  return { lut, dorm, dry };
});
const EVT_URL = (z, x, y) => 'https://lfps.usgs.gov/arcgis/rest/services/Landfire_LF2025/LF2025_EVT_CONUS/ImageServer/exportImage?' +
  `bbox=${tileBounds3857(z, x, y).join(',')}&bboxSR=3857&imageSR=3857&size=256,256&format=lerc&interpolation=RSP_NearestNeighbor&f=image`;

async function loadEvtGround(z, x, y, signal) {
  const T = await groundTables();
  const r = await fetchRetry(EVT_URL(z, x, y), signal, 2, 20000);
  if (!r.ok) throw new Error('http ' + r.status);
  const d = await decodeLerc(await r.arrayBuffer());
  const n = d.w * d.h, cls = new Uint8Array(n);
  let dsum = 0, dn = 0, any = 0;
  for (let i = 0; i < n; i++) {
    const c = d.data[i];
    const g = c > 0 && c < 10000 ? T.lut[c] : 0;
    cls[i] = g;
    if (g) any++;
    if (g >= 20) { dsum += T.dorm[c]; dn++; }
  }
  if (any < n * 0.02) throw new Error('outside LANDFIRE coverage');
  // climate dormancy of the area (from LANDFIRE's climate-zone naming): 0 tropical, 0.5 warm temperate, 1 cool
  return { kind: 'lc', w: d.w, h: d.h, data: cls, any, dorm: dn ? dsum / dn / 2 : 1, dryTab: T.dry };
}

async function loadLandcover(z, x, y, signal) {
  if (lcState.evtOk || lcState.evtFail < 25) { // per-tile fallback; only give up if LANDFIRE never answers
    try {
      const v = await loadEvtGround(z, x, y, signal);
      lcState.evtOk++; lcState.last = 'e'; v.provider = 'e';
      return fillDeveloped(v, z, x);
    } catch (e) { if (signal?.aborted) throw e; lcState.evtFail++; }
  }
  if (z < 8) throw new Error('no coarse fallback'); // NLCD WMS is too slow at continental scale
  const v = await loadClasses(NLCD(z, x, y), NLCD_COLORS, signal);
  lcState.last = 'n'; v.provider = 'n'; v.dorm = 1;
  return fillDeveloped(v, z, x);
}

// No infrastructure: developed pixels take the class of the nearest natural pixel
// (two-pass nearest-label propagation). Fully built-up tiles get the regional natural cover.
function fillDeveloped(v, z, x) {
  const { w, h, data } = v;
  // How dry is this area, measured from its own land cover: share of desert scrub and bare
  // ground (plus half the grassland) among natural, non-water cover.
  {
    let nat = 0, dry = 0;
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (c === 0 || c === 5 || c === 8 || c === 7) continue;
      nat++;
      if (c >= 20) dry += v.dryTab ? v.dryTab[c] : 0;
      else if (c === 2 || c === 6) dry++; else if (c === 3) dry += 0.5;
    }
    v.arid = nat > 20 ? dry / nat : -1;
    delete v.dryTab;
  }
  let dev = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === 5) dev++;
  if (!dev) return v;
  const lon = tileLon(x + 0.5, z) / D2R;
  const regional = 3; // only used when a tile is entirely built up; the viewer then uses a coarser tile
  if (dev === data.length || dev > data.length - 8) { data.fill(regional); v.allDev = true; return v; }
  const dist = new Float32Array(w * h);
  for (let i = 0; i < data.length; i++) dist[i] = data[i] === 5 ? 1e9 : 0; // fill built-up cells only, never areas outside the data
  const relax = (k, q, c) => { if (dist[q] + c < dist[k]) { dist[k] = dist[q] + c; data[k] = data[q]; } };
  const pass = (fwd) => {
    for (let jj = 0; jj < h; jj++) {
      const j = fwd ? jj : h - 1 - jj;
      for (let ii = 0; ii < w; ii++) {
        const i = fwd ? ii : w - 1 - ii, k = j * w + i;
        if (fwd) {
          if (i > 0) relax(k, k - 1, 1);
          if (j > 0) { relax(k, k - w, 1); if (i > 0) relax(k, k - w - 1, 1.41); if (i < w - 1) relax(k, k - w + 1, 1.41); }
        } else {
          if (i < w - 1) relax(k, k + 1, 1);
          if (j < h - 1) { relax(k, k + w, 1); if (i < w - 1) relax(k, k + w + 1, 1.41); if (i > 0) relax(k, k + w - 1, 1.41); }
        }
      }
    }
  };
  pass(true); pass(false);
  for (let i = 0; i < data.length; i++) if (data[i] === 5) data[i] = regional;
  return v;
}

async function loadWater(z, x, y, signal) {
  const r = await fetchRetry(NHD(z, x, y), signal, 1, 15000); // water is optional: fail fast
  if (!r.ok) throw new Error('http ' + r.status);
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('image')) throw new Error('not an image');
  const img = await pixels(await r.blob());
  const n = img.width * img.height, m = new Uint8Array(n);
  let any = 0;
  for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] > 40) { m[i] = 255; any++; }
  return { kind: 'water', w: img.width, h: img.height, data: m, any };
}

async function loadClasses(url, palette, signal, tries = 2, ms = 15000) {
  const r = await fetchRetry(url, signal, tries, ms);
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

export const LOADERS = { t: loadTerrarium, u: loadUsgs, l: loadLandcover, w: loadWater, v: loadTrees };

