// Background decoding of data tiles so the render loop never stalls.
import { LOADERS } from './decode.js';
self.onmessage = async (e) => {
  const { id, src, z, x, y } = e.data;
  try {
    const v = await LOADERS[src](z, x, y);
    const transfer = [];
    if (v) for (const k of ['data', 'relief', 'feat', 'trees', 'pts', 'samples']) if (v[k]?.buffer) transfer.push(v[k].buffer);
    self.postMessage({ id, value: v }, transfer);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
