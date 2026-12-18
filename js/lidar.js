// Measured trees and shrubs from USGS 3DEP lidar point clouds (Entwine Point Tiles on AWS).
// Runs in a worker. For one z16 tile: pick the newest lidar survey covering it, stream the
// point-cloud nodes down to ~0.5 m spacing, build ground and canopy-height grids at 1 m, and find
// each tree/shrub top with its measured height and crown radius. Species comes from the LANDFIRE
// 30 m vegetation map (mapped, not measured per tree).
import { tileBounds3857, A } from './geo.js';
import createLazPerf from './vendor/laz-perf.js';

export const TREE_Z = 16;
const EPT_BASE = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/';
const base = new URL('..', import.meta.url);

let indexP = null, evtP = null, lazP = null;
const index = () => indexP ||= fetch(new URL('data/lidar-index.json', base)).then((r) => r.json());
const evtForms = () => evtP ||= fetch(new URL('data/evt-forms.json', base)).then((r) => r.json());
const laz = () => lazP ||= createLazPerf({ locateFile: (f) => new URL('./vendor/' + f, import.meta.url).href });

const datasets = new Map(); // name -> {meta, hier: Map, loadedFiles: Set}

function inside(x, y, ring) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x1, y1] = ring[i], [x2, y2] = ring[j];
    if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) c = !c;
  }
  return c;
}

export const STATS = { bytes: 0, nodes: 0 };
export let SPACING = 1.0; // ~1 return per m² at the finest level read: enough for 1 m canopy grids, far less to download
export const setSpacing = (v) => { SPACING = v; };

async function getDataset(name) {
  let d = datasets.get(name);
  if (!d) {
    d = (async () => {
      const meta = await (await fetch(EPT_BASE + name + '/ept.json')).json();
      return { name, meta, hier: new Map(), files: new Map() };
    })();
    d.catch(() => datasets.delete(name));
    datasets.set(name, d);
  }
  return d;
}

function hierFile(ds, key) {
  let p = ds.files.get(key);
  if (!p) {
    p = fetch(EPT_BASE + ds.name + '/ept-hierarchy/' + key + '.json').then((r) => r.json()).then((j) => {
      for (const k in j) ds.hier.set(k, j[k]);
    });
    ds.files.set(key, p);
  }
  return p;
}

function nodeBounds(root, key) {
  const [d, x, y, z] = key.split('-').map(Number);
  const s = 2 ** d;
  const w = (root[3] - root[0]) / s, h = (root[4] - root[1]) / s, t = (root[5] - root[2]) / s;
  return [root[0] + x * w, root[1] + y * h, root[2] + z * t, root[0] + (x + 1) * w, root[1] + (y + 1) * h, root[2] + (z + 1) * t];
}

// All nodes down to depth dMax that intersect the box (x/y only).
async function nodesIn(ds, box, dMax) {
  await hierFile(ds, '0-0-0-0');
  const out = [], root = ds.meta.bounds;
  const walk = async (key) => {
    let c = ds.hier.get(key);
    if (c === undefined) return;
    if (c === -1) { await hierFile(ds, key); c = ds.hier.get(key); if (!c || c === -1) return; }
    const b = nodeBounds(root, key);
    if (b[3] < box[0] || b[0] > box[2] || b[4] < box[1] || b[1] > box[3]) return;
    if (c > 0) out.push(key);
    const [d, x, y, z] = key.split('-').map(Number);
    if (d >= dMax) return;
    const kids = [];
    for (let i = 0; i < 8; i++) kids.push(walk(`${d + 1}-${2 * x + (i & 1)}-${2 * y + ((i >> 1) & 1)}-${2 * z + ((i >> 2) & 1)}`));
    await Promise.all(kids);
  };
  await walk('0-0-0-0');
  return out;
}

// Decode one LAZ node into the callback (x, y, z, cls, ret) in source units (EPSG:3857, metres).
async function readNode(ds, key, each) {
  const r = await fetch(EPT_BASE + ds.name + '/ept-data/' + key + '.laz');
  if (!r.ok) throw new Error('laz ' + r.status);
  const buf = new Uint8Array(await r.arrayBuffer());
  STATS.bytes += buf.length; STATS.nodes++;
  const L = await laz();
  const hv = new DataView(buf.buffer);
  const sx = hv.getFloat64(131, true), sy = hv.getFloat64(139, true), sz = hv.getFloat64(147, true);
  const ox = hv.getFloat64(155, true), oy = hv.getFloat64(163, true), oz = hv.getFloat64(171, true);
  const fp = L._malloc(buf.length);
  L.HEAPU8.set(buf, fp);
  const f = new L.LASZip();
  try {
    f.open(fp, buf.length);
    const n = f.getCount(), len = f.getPointLength(), fmt = f.getPointFormat() & 0x3f;
    const pp = L._malloc(len);
    const ext = fmt >= 6;
    for (let i = 0; i < n; i++) {
      f.getPoint(pp);
      const v = new DataView(L.HEAPU8.buffer, pp, len);
      const x = v.getInt32(0, true) * sx + ox, y = v.getInt32(4, true) * sy + oy, z = v.getInt32(8, true) * sz + oz;
      const cls = ext ? v.getUint8(16) : v.getUint8(15) & 31;
      const ret = ext ? v.getUint8(14) & 15 : v.getUint8(14) & 7;
      each(x, y, z, cls, ret);
    }
    L._free(pp);
  } finally {
    f.delete();
    L._free(fp);
  }
}

async function pool(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) { const k = items[i++]; try { await fn(k); } catch (e) { /* skip a bad node */ } } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

async function evtGrid(box, G) {
  const { decodeLerc } = await import('./decode.js');
  const url = 'https://lfps.usgs.gov/arcgis/rest/services/Landfire_LF2025/LF2025_EVT_CONUS/ImageServer/exportImage?' +
    `bbox=${box.join(',')}&bboxSR=3857&imageSR=3857&size=${G},${G}&format=lerc&interpolation=RSP_NearestNeighbor&f=image`;
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (r.ok) return await decodeLerc(await r.arrayBuffer());
    } catch (e) { /* retry */ }
    await new Promise((res) => setTimeout(res, 1500 * (a + 1)));
  }
  return null;
}

// Finished tiles are kept in the browser's Cache Storage, so a place visited before shows its
// trees at once.
const CACHE_V = 'trees-v3';
async function cached(z, tx, ty, make) {
  let c = null;
  const key = `https://cache.local/${CACHE_V}/${z}/${tx}/${ty}`;
  try { c = await caches.open(CACHE_V); const r = await c.match(key); if (r) return unpack(await r.arrayBuffer()); } catch (e) { c = null; }
  const v = await make();
  if (c && v && !v.none && v.evtOk) { try { await c.put(key, new Response(pack(v))); } catch (e) { /* quota */ } }
  return v;
}
function pack(v) {
  const meta = { ...v }; delete meta.trees; delete meta.pts; delete meta.samples;
  const mj = new TextEncoder().encode(JSON.stringify(meta));
  const arrs = [v.trees, v.pts, v.samples].map((a) => a || new Float32Array(0));
  const head = new Uint32Array([mj.length, ...arrs.map((a) => a.length)]);
  const pad = (n) => (n + 3) & ~3;
  const buf = new Uint8Array(16 + pad(mj.length) + arrs.reduce((s2, a) => s2 + a.byteLength, 0));
  buf.set(new Uint8Array(head.buffer), 0); buf.set(mj, 16);
  let o = 16 + pad(mj.length);
  for (const a of arrs) { buf.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o); o += a.byteLength; }
  return buf;
}
function unpack(ab) {
  const head = new Uint32Array(ab, 0, 4);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 16, head[0])));
  let o = 16 + ((head[0] + 3) & ~3);
  const take = (n) => { const a = new Float32Array(ab.slice(o, o + n * 4)); o += n * 4; return a; };
  meta.trees = take(head[1]); meta.pts = take(head[2]); meta.samples = take(head[3]);
  return meta;
}

export async function loadTrees(z, tx, ty) { return cached(z, tx, ty, () => loadTreesFresh(z, tx, ty)); }

async function loadTreesFresh(z, tx, ty) {
  const box = tileBounds3857(z, tx, ty);
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  const lon = (cx / A) * 57.29578, lat = Math.atan(Math.sinh(cy / A)) * 57.29578;
  const k = Math.cos(lat / 57.29578); // ground metres per mercator metre
  const idx = await index();
  const cands = idx.filter((e) => lon >= e.b[0] && lon <= e.b[2] && lat >= e.b[1] && lat <= e.b[3] && e.p.some((r) => inside(lon, lat, r)))
    .sort((a, b) => b.y - a.y);
  if (!cands.length) return { kind: 'trees', none: true, reason: 'no lidar survey covers this spot' };

  // Grid: 1 ground metre cells over the tile (in mercator units).
  const cell = 1 / k, W = Math.ceil((box[2] - box[0]) / cell), H = Math.ceil((box[3] - box[1]) / cell);
  for (const c of cands.slice(0, 2)) {
    const ds = await getDataset(c.n);
    const root = ds.meta.bounds;
    const span = ds.meta.span || 128;
    let dMax = 0;
    while (((root[3] - root[0]) / span / 2 ** dMax) * k > SPACING && dMax < 20) dMax++;
    const keys = await nodesIn(ds, box, dMax);
    if (!keys.length) continue;

    const gSum = new Float32Array(W * H), gCnt = new Uint16Array(W * H);
    const top = new Float32Array(W * H).fill(-1e9), topVeg = new Float32Array(W * H).fill(-1e9);
    let vegCls = 0, otherCls = 0;
    const RES = 60000, pts = new Float64Array(RES * 3); let seen = 0; // reservoir sample of vegetation returns for the data overlay
    await pool(keys, 6, (key) => readNode(ds, key, (x, y, zz, cls, ret) => {
      if (x < box[0] || x >= box[2] || y < box[1] || y >= box[3]) return;
      if (cls === 7 || cls === 18 || cls === 6 || cls === 9 || cls === 17) return; // noise, buildings, water, bridges
      const i = Math.min(W - 1, ((x - box[0]) / cell) | 0), j = Math.min(H - 1, ((box[3] - y) / cell) | 0), q = j * W + i;
      if (cls === 2) { gSum[q] += zz; gCnt[q]++; return; }
      if (cls >= 3 && cls <= 5) { vegCls++; if (zz > topVeg[q]) topVeg[q] = zz; }
      else if (cls <= 1) { otherCls++; if (zz > top[q]) top[q] = zz; }
      if (cls >= 3 && cls <= 5 || cls <= 1) {
        const slot = seen < RES ? seen : Math.floor(Math.random() * (seen + 1));
        if (slot < RES) { pts[slot * 3] = x; pts[slot * 3 + 1] = y; pts[slot * 3 + 2] = zz; }
        seen++;
      }
    }));

    // Ground (DTM): mean ground return per cell, gaps filled from neighbours.
    const dtm = new Float32Array(W * H).fill(NaN);
    let gs = 0, gn = 0;
    for (let q = 0; q < W * H; q++) if (gCnt[q]) { dtm[q] = gSum[q] / gCnt[q]; gs += dtm[q]; gn++; }
    if (!gn) continue;
    for (let pass = 0; pass < 40; pass++) {
      let missing = 0;
      const nx = dtm.slice();
      for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
        const q = j * W + i;
        if (!Number.isNaN(dtm[q])) continue;
        let s = 0, n = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const a = i + di, b = j + dj;
          if (a < 0 || b < 0 || a >= W || b >= H) continue;
          const v = dtm[b * W + a]; if (!Number.isNaN(v)) { s += v; n++; }
        }
        if (n) nx[q] = s / n; else missing++;
      }
      dtm.set(nx);
      if (!missing) break;
    }
    for (let q = 0; q < W * H; q++) if (Number.isNaN(dtm[q])) dtm[q] = gs / gn;

    // Canopy height model. Surveys that classify vegetation use those classes; others use unclassified returns.
    const useVeg = vegCls > 200 && vegCls > otherCls * 0.05;
    const src = useVeg ? topVeg : top;
    const chm = new Float32Array(W * H);
    for (let q = 0; q < W * H; q++) chm[q] = src[q] > -1e8 ? Math.max(0, src[q] - dtm[q]) : 0;
    // light smoothing fills single-cell gaps between returns
    const sm = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      let s = 0, n = 0, mx = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const a = i + di, b = j + dj;
        if (a < 0 || b < 0 || a >= W || b >= H) continue;
        const v = chm[b * W + a]; const wgt = di || dj ? 1 : 2; s += v * wgt; n += wgt; if (v > mx) mx = v;
      }
      sm[j * W + i] = Math.max(chm[j * W + i], s / n * 0.9);
    }

    // Tree and shrub tops: local maxima with a search window that grows with height.
    const trees = [];
    for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) {
      const h = sm[j * W + i];
      if (h < 0.7) continue;
      const r = Math.min(5, Math.max(1, Math.round(0.6 + 0.09 * h)));
      let peak = true;
      for (let dj = -r; dj <= r && peak; dj++) for (let di = -r; di <= r; di++) {
        if (!di && !dj) continue;
        if (di * di + dj * dj > r * r) continue;
        const a = i + di, b = j + dj;
        if (a < 0 || b < 0 || a >= W || b >= H) continue;
        const v = sm[b * W + a];
        if (v > h || (v === h && (dj < 0 || (dj === 0 && di < 0)))) { peak = false; break; }
      }
      if (!peak) continue;
      // crown radius: walk 8 directions until the canopy drops below half the height or rises again
      let rs = 0;
      for (let d = 0; d < 8; d++) {
        const ax = Math.round(Math.cos(d * Math.PI / 4)), ay = Math.round(Math.sin(d * Math.PI / 4));
        const step = ax && ay ? 1.4142 : 1;
        let s = 1, prev = h;
        for (; s < 15; s++) {
          const a = i + ax * s, b = j + ay * s;
          if (a < 0 || b < 0 || a >= W || b >= H) break;
          const v = sm[b * W + a];
          if (v < h * 0.5 || v > prev + 0.4) break;
          prev = v;
        }
        rs += (s - 0.5) * step;
      }
      const cr = Math.max(0.3, rs / 8);
      trees.push(box[0] + (i + 0.5) * cell, box[3] - (j + 0.5) * cell, dtm[j * W + i], h, cr);
      if (trees.length > 5 * 30000) break;
    }

    // Species community from LANDFIRE (30 m map), fetched over a 3x3-tile window so that trees
    // standing in cells mapped as non-vegetation (towns, fields, roads) take the nearest mapped
    // tree or shrub community instead of a made-up one.
    const forms = await evtForms();
    const bw = box[2] - box[0], bh = box[3] - box[1];
    const wbox = [box[0] - bw, box[1] - bh, box[2] + bw, box[3] + bh];
    const G = 72, eg = await evtGrid(wbox, G);
    const treeF = (f) => f && ((f[0] >= 1 && f[0] <= 7) || f[0] === 10), shrubF = (f) => f && (f[0] === 8 || f[0] === 9);
    // Urban forest classes give leaf habit only, not a community: prefer the nearest natural one.
    const isTree = (f) => treeF(f) && !f[4], isShrub = (f) => shrubF(f) && !f[4];
    const nearest = (test) => {
      // multi-source BFS over the grid: code of the nearest cell passing test, within ~0.9 km
      const out2 = new Int32Array(G * G).fill(-1), d = new Int32Array(G * G).fill(1e9), q = [];
      for (let i = 0; i < G * G; i++) if (test(forms[eg.data[i]])) { out2[i] = eg.data[i]; d[i] = 0; q.push(i); }
      for (let h2 = 0; h2 < q.length; h2++) {
        const i = q[h2], x = i % G, y = (i / G) | 0;
        if (d[i] >= 36) continue;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= G || yy >= G) continue;
          const k2 = yy * G + xx; if (d[k2] <= d[i] + 1) continue;
          d[k2] = d[i] + 1; out2[k2] = out2[i]; q.push(k2);
        }
      }
      return out2;
    };
    const nearTree = eg ? nearest(isTree) : null, nearShrub = eg ? nearest(isShrub) : null;
    const n = trees.length / 5;
    const out = new Float32Array(n * 7);
    const counts = {};
    let mapped = 0;
    for (let t = 0; t < n; t++) {
      const x = trees[t * 5], y = trees[t * 5 + 1], h = trees[t * 5 + 3], cr = trees[t * 5 + 4];
      let code = 0;
      if (eg) {
        const gi = Math.min(G - 1, Math.max(0, ((x - wbox[0]) / (wbox[2] - wbox[0]) * G) | 0));
        const gj = Math.min(G - 1, Math.max(0, ((wbox[3] - y) / (wbox[3] - wbox[1]) * G) | 0));
        const k2 = gj * G + gi;
        code = eg.data[k2];
        // measured height decides tree vs shrub; the map gives the community of that kind
        const tall = h >= 4;
        const f0 = forms[code];
        const keep = (f0 && f0[4]) ? code : 0; // urban class: fallback if nothing natural is near
        if (tall && !isTree(f0)) code = nearTree[k2] >= 0 ? nearTree[k2] : (treeF(f0) ? keep : 0);
        else if (h < 2.5 && !isShrub(f0)) code = nearShrub[k2] >= 0 ? nearShrub[k2] : (treeF(f0) || shrubF(f0) ? code : 0);
        else if (!isTree(f0) && !isShrub(f0)) { const c2 = h >= 2.5 ? nearTree[k2] : nearShrub[k2]; code = c2 >= 0 ? c2 : keep; }
      }
      const fm = forms[code];
      // no mapped community near this tree: neutral shape, no species invented
      let form = fm ? fm[0] : 11, ever = fm ? fm[1] : 1;
      if (fm) mapped++;
      if (h < 2.5 && ((form >= 1 && form <= 7) || form === 10)) form = form === 10 ? 10 : (ever ? 9 : 8);
      if (h >= 4 && (form === 8 || form === 9)) form = 11;
      // mixed conifer-hardwood stands: the measured crown decides (conifers are narrow for their height)
      if (fm && fm[3] && h >= 4) { if (cr < 0.2 * h) { form = 5; ever = 1; } else if (form === 4 || form === 5) { form = 1; ever = 0; } }
      counts[code] = (counts[code] || 0) + 1;
      out.set([x - cx, y - cy, trees[t * 5 + 2], h, cr, form, ever], t * 7);
    }
    let topCode = 0, topN = 0;
    for (const c2 in counts) if (counts[c2] > topN) { topN = counts[c2]; topCode = +c2; }

    // Data overlay: vegetation returns with their measured height above ground.
    const np = Math.min(seen, RES), step = 1;
    const P = new Float32Array(Math.ceil(np / step) * 4);
    let o = 0;
    for (let p = 0; p < np; p += step) {
      const x = pts[p * 3], y = pts[p * 3 + 1];
      const i = Math.min(W - 1, ((x - box[0]) / cell) | 0), j = Math.min(H - 1, ((box[3] - y) / cell) | 0);
      const hag = pts[p * 3 + 2] - dtm[j * W + i];
      if (hag < 0.3) continue;
      P[o++] = x - cx; P[o++] = y - cy; P[o++] = dtm[j * W + i]; P[o++] = hag;
    }
    // Ground samples so the main thread can line lidar heights up with the terrain's datum.
    const S = [];
    for (let a = 0; a < 5; a++) for (let b = 0; b < 5; b++) {
      const i = Math.round((a + 0.5) / 5 * (W - 1)), j = Math.round((b + 0.5) / 5 * (H - 1));
      if (gCnt[j * W + i]) S.push(box[0] + (i + 0.5) * cell - cx, box[3] - (j + 0.5) * cell - cy, dtm[j * W + i]);
    }
    return {
      kind: 'trees', trees: out, pts: P.subarray(0, o), samples: new Float32Array(S), cx, cy,
      survey: c.n, year: c.y, classified: useVeg, species: forms[topCode] ? forms[topCode][2] : null, evtOk: !!eg, mapped, count: n,
    };
  }
  return { kind: 'trees', none: true, reason: 'lidar survey has no points here' };
}
