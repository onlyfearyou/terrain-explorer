// WGS84 geodesy helpers. All math in doubles (JS numbers); radians unless noted.
export const A = 6378137.0;
export const F = 1 / 298.257223563;
export const E2 = F * (2 - F);
export const D2R = Math.PI / 180;

export function llhToEcef(lat, lon, h, out = [0, 0, 0]) {
  const sl = Math.sin(lat), cl = Math.cos(lat);
  const N = A / Math.sqrt(1 - E2 * sl * sl);
  out[0] = (N + h) * cl * Math.cos(lon);
  out[1] = (N + h) * cl * Math.sin(lon);
  out[2] = (N * (1 - E2) + h) * sl;
  return out;
}

export function ecefToLlh(x, y, z) {
  const lon = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - E2));
  let h = 0;
  for (let i = 0; i < 5; i++) {
    const sl = Math.sin(lat);
    const N = A / Math.sqrt(1 - E2 * sl * sl);
    h = p / Math.cos(lat) - N;
    lat = Math.atan2(z, p * (1 - E2 * N / (N + h)));
  }
  return { lat, lon, h };
}

// East, North, Up unit vectors at a geodetic position.
export function enu(lat, lon) {
  const sl = Math.sin(lat), cl = Math.cos(lat), so = Math.sin(lon), co = Math.cos(lon);
  return {
    e: [-so, co, 0],
    n: [-sl * co, -sl * so, cl],
    u: [cl * co, cl * so, sl],
  };
}

// Metres per radian of latitude / longitude at a latitude.
export function radiiAt(lat) {
  const sl = Math.sin(lat);
  const w = Math.sqrt(1 - E2 * sl * sl);
  const N = A / w;
  const M = A * (1 - E2) / (w * w * w);
  return { M, N, perLon: N * Math.cos(lat) };
}

// Web Mercator tile helpers.
export function tileLon(x, z) { return (x / 2 ** z) * 2 * Math.PI - Math.PI; }
export function tileLat(y, z) { return Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))); }
export function lonToTileX(lon, z) { return ((lon + Math.PI) / (2 * Math.PI)) * 2 ** z; }
export function latToTileY(lat, z) {
  return ((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * 2 ** z;
}
// Spherical-mercator metres (EPSG:3857) of a tile's bounds.
export function tileBounds3857(z, x, y) {
  const s = (2 * Math.PI * A) / 2 ** z;
  const o = Math.PI * A;
  return [x * s - o, o - (y + 1) * s, (x + 1) * s - o, o - y * s];
}

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const len = (a) => Math.hypot(a[0], a[1], a[2]);
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const norm = (a) => scale(a, 1 / len(a));
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
