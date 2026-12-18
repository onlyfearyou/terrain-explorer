// Streaming of raster data tiles (elevation, land cover, water) with a priority queue,
// background decoding in Web Workers, and an LRU cache.
export { TERRARIUM_MAX_Z, USGS_Z, LC_MAX_Z, WATER_MIN_Z, WATER_MAX_Z, LC_NAMES } from './decode.js';

let lastLc = null;
export const lcProvider = () => lastLc;

// A small pool of module workers; falls back to decoding on the main thread if workers can't start.
class Pool {
  constructor(n) {
    this.workers = []; this.next = 0; this.jobs = new Map(); this.seq = 0;
    try {
      for (let i = 0; i < n; i++) {
        const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        w.onmessage = (e) => { const j = this.jobs.get(e.data.id); if (!j) return; this.jobs.delete(e.data.id); e.data.error ? j.reject(new Error(e.data.error)) : j.resolve(e.data.value); };
        w.onerror = (e) => { console.warn('worker error', e.message); this.broken = true; };
        this.workers.push(w);
      }
      // Lidar tree extraction is heavy: it gets its own worker so terrain decoding never waits on it.
      this.treeWorkers = [0, 1].map(() => {
        const t = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        t.onmessage = this.workers[0].onmessage; return t;
      });
      this.treeWorker = this.treeWorkers[0];
    } catch (e) { console.warn('workers unavailable', e); this.workers = []; }
  }
  async run(src, z, x, y) {
    if (!this.workers.length || this.broken) {
      const { LOADERS } = await import('./decode.js');
      return LOADERS[src](z, x, y);
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      // USGS tiles of one 4x4 block go to the same worker, which fetches the block once.
      const wi = src === 'u' ? (((x >> 2) * 7 + (y >> 2) * 13 + z) >>> 0) : this.next++;
      (src === 'v' && this.treeWorkers ? this.treeWorkers[wi % 2] : this.workers[wi % this.workers.length]).postMessage({ id, src, z, x, y });
      setTimeout(() => { if (this.jobs.has(id)) { this.jobs.delete(id); reject(new Error('timeout')); } }, src === 'v' ? 180000 : 60000);
    });
  }
}
const pool = new Pool(Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1)));

const blockKey = (q) => q.z + '/' + (q.x >> 2) + '/' + (q.y >> 2);

export class DataStore {
  constructor() {
    this.cache = new Map();     // key -> {state, value, used}
    this.queue = new Map();     // key -> {priority}
    this.active = 0;
    this.blocks = new Map(); // USGS block key -> tiles in flight
    this.water = 0; this.veg = 0; this.lcN = 0;          // water downloads in flight (optional data, capped so it can't hog slots)
    this.maxActive = 12;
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
    // Slots count downloads, not tiles: USGS tiles whose 4x4 block is already downloading ride along.
    for (;;) {
      let bk = null, bq = null;
      for (const [k, q] of this.queue) {
        // trees have their own lane (own workers, own downloads) so terrain never starves them
        const free = q.src === 'v' ? this.veg < 3 : (this.active < this.maxActive && (q.src !== 'w' || this.water < 3) && (q.src !== 'l' || this.lcN < 4)) || (q.src === 'u' && this.blocks.has(blockKey(q)));
        if (free && (!bq || q.priority > bq.priority)) { bk = k; bq = q; }
      }
      if (!bq) break;
      this.queue.delete(bk);
      this.start(bk, bq);
    }
    if (this.cache.size > 1400) this.evict(1100);
  }
  start(k, q) {
    const entry = { state: 'loading', value: null, used: this.frame, t0: performance.now() };
    this.cache.set(k, entry);
    const bkey = q.src === 'u' ? blockKey(q) : null;
    const rides = bkey && this.blocks.has(bkey);
    if (bkey) this.blocks.set(bkey, (this.blocks.get(bkey) || 0) + 1);
    if (!rides && q.src !== 'v') this.active++;
    if (q.src === 'w') this.water++;
    if (q.src === 'v') this.veg++;
    if (q.src === 'l') this.lcN = (this.lcN || 0) + 1;
    entry.slot = !rides && q.src !== 'v';
    pool.run(q.src, q.z, q.x, q.y).then((v) => {
      entry.value = v; entry.state = v ? 'ready' : 'failed';
      if (v?.provider) lastLc = v.provider;
      if (v) this.ok[q.src]++;
    }).catch((err) => {
      entry.state = 'failed'; this.failures[q.src]++;
      if (this.failures[q.src] <= 2) console.warn('tile load failed', k, err?.message || err);
    }).finally(() => {
      if (entry.slot) this.active--;
      if (q.src === 'w') this.water--;
      if (q.src === 'v') this.veg--;
      if (q.src === 'l') this.lcN--;
      if (bkey) { const c = this.blocks.get(bkey) - 1; c > 0 ? this.blocks.set(bkey, c) : this.blocks.delete(bkey); }
      this.onLoad?.();
    });
  }
  evict(target) {
    const arr = [...this.cache.entries()].filter(([, e]) => e.state !== 'loading').sort((a, b) => a[1].used - b[1].used);
    for (const [k] of arr) {
      if (this.cache.size <= target) break;
      if (/^t\/[0-3]\//.test(k)) continue; // keep coarse world tiles
      const v = this.cache.get(k).value;
      v?.tex?.dispose(); v?.reliefTex?.dispose(); v?.featTex?.dispose();
      this.cache.delete(k);
    }
  }
}
