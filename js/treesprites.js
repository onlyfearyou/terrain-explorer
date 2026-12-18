// Tree sprites painted once at start-up on a canvas: side views (camera-facing billboards) and
// top views (horizontal crown discs seen from the air). Colours follow the season.
import * as THREE from 'three';

export const CELLS = { bare: 0, broad: 1, fir: 2, pine: 3, juniper: 4, shrub: 5, bareShrub: 6, gold: 7,
  bareOak: 8, bareAspen: 9, mangrove: 10, tropical: 11, generic: 12 };
const CW = 256, CH = 512, COLS = 13;

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const rgb = (c, k = 1) => `rgb(${Math.round(c[0] * 255 * k)},${Math.round(c[1] * 255 * k)},${Math.round(c[2] * 255 * k)})`;

function branch(g, r, x, y, len, ang, w, depth, col) {
  const x2 = x + Math.cos(ang) * len, y2 = y - Math.sin(ang) * len;
  g.strokeStyle = col; g.lineWidth = w; g.lineCap = 'round';
  g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke();
  if (depth <= 0 || w < 0.6) return [[x2, y2]];
  const tips = [];
  const n = depth > 3 ? 2 + (r() < 0.4 ? 1 : 0) : 2;
  for (let i = 0; i < n; i++) {
    const a = ang + (i - (n - 1) / 2) * (0.5 + r() * 0.35) + (r() - 0.5) * 0.3;
    tips.push(...branch(g, r, x2, y2, len * (0.68 + r() * 0.16), a, w * 0.68, depth - 1, col));
  }
  return tips;
}

// Leafy crown: many small shaded clumps inside an envelope, lit from the upper left.
function clumps(g, r, cx, cy, rx, ry, base, n, size) {
  for (let i = 0; i < n; i++) {
    const a = r() * Math.PI * 2, d = Math.sqrt(r());
    const x = cx + Math.cos(a) * d * rx, y = cy + Math.sin(a) * d * ry;
    const light = 0.75 + 0.45 * ((cx - x) / rx * -0.3 + (cy - y) / ry * 0.6) * 0.5 + (r() - 0.5) * 0.15;
    const s = size * (0.6 + r() * 0.7);
    g.fillStyle = rgb(base, Math.max(0.45, Math.min(1.25, light)));
    g.beginPath(); g.ellipse(x, y, s, s * 0.85, r() * 3, 0, Math.PI * 2); g.fill();
  }
}

function paintSide(g, kind, seasonName, r) {
  const trunk = [0.36, 0.30, 0.25], twig = [0.52, 0.46, 0.40];
  const W = CW, H = CH, cx = W / 2;
  if (kind === 'bare' || kind === 'gold') {
    // spreading cottonwood-like form: short trunk, big forks, fine twigs
    const tips = branch(g, r, cx, H - 2, H * 0.26, Math.PI / 2 + (r() - 0.5) * 0.1, 14, 7, rgb(trunk));
    g.globalAlpha = 0.5;
    for (const [x, y] of tips) { g.strokeStyle = rgb(twig); g.lineWidth = 0.8; g.beginPath(); g.moveTo(x, y); g.lineTo(x + (r() - 0.5) * 14, y - r() * 12); g.stroke(); }
    g.globalAlpha = 1;
    if (kind === 'gold') clumps(g, r, cx, H * 0.38, W * 0.44, H * 0.3, seasonName === 'autumn' ? [0.80, 0.63, 0.22] : [0.34, 0.46, 0.21], 900, 7);
  } else if (kind === 'broad') {
    branch(g, r, cx, H - 2, H * 0.28, Math.PI / 2, 12, 4, rgb(trunk));
    const c = seasonName === 'autumn' ? [0.72, 0.45, 0.18] : seasonName === 'spring' ? [0.42, 0.55, 0.26] : [0.25, 0.38, 0.17];
    clumps(g, r, cx, H * 0.4, W * 0.45, H * 0.32, c, 1100, 8);
  } else if (kind === 'fir') {
    g.fillStyle = rgb(trunk); g.fillRect(cx - 5, H * 0.85, 10, H * 0.15);
    for (let i = 0; i < 26; i++) {
      const t = i / 25, y = H * 0.02 + t * H * 0.86, w = W * 0.47 * (0.08 + t * 0.92);
      g.fillStyle = rgb([0.12, 0.21, 0.12], 0.8 + r() * 0.35);
      g.beginPath(); g.moveTo(cx, y - H * 0.05); g.lineTo(cx - w, y + H * 0.03); g.lineTo(cx + w, y + H * 0.03); g.closePath(); g.fill();
    }
  } else if (kind === 'pine') {
    g.strokeStyle = rgb([0.42, 0.30, 0.22]); g.lineWidth = 10; g.beginPath(); g.moveTo(cx, H); g.lineTo(cx, H * 0.2); g.stroke();
    clumps(g, r, cx, H * 0.3, W * 0.4, H * 0.24, [0.20, 0.30, 0.16], 700, 9);
  } else if (kind === 'juniper') {
    g.fillStyle = rgb(trunk); g.fillRect(cx - 6, H * 0.8, 12, H * 0.2);
    clumps(g, r, cx, H * 0.5, W * 0.46, H * 0.42, [0.26, 0.32, 0.20], 900, 9);
  } else if (kind === 'shrub') {
    clumps(g, r, cx, H * 0.62, W * 0.47, H * 0.36, [0.40, 0.42, 0.32], 700, 10);
  } else if (kind === 'bareShrub') {
    for (let i = 0; i < 14; i++) branch(g, r, cx + (r() - 0.5) * 30, H - 2, H * 0.22, Math.PI / 2 + (r() - 0.5) * 1.2, 4, 4, rgb([0.48, 0.41, 0.34]));
  } else if (kind === 'bareOak') {
    // round-headed hardwood (oak, maple, beech, hickory): taller trunk, many upward forks, dense twig crown
    g.globalAlpha = 0.35;
    const grd = g.createRadialGradient(cx, H * 0.36, 0, cx, H * 0.36, W * 0.46);
    grd.addColorStop(0, 'rgba(110,98,86,0.8)'); grd.addColorStop(1, 'rgba(110,98,86,0)');
    g.fillStyle = grd; g.beginPath(); g.ellipse(cx, H * 0.36, W * 0.46, H * 0.3, 0, 0, Math.PI * 2); g.fill();
    g.globalAlpha = 1;
    branch(g, r, cx, H - 2, H * 0.3, Math.PI / 2, 12, 7, rgb([0.33, 0.29, 0.26]));
  } else if (kind === 'bareAspen') {
    // slender pale trunk, short side branches, narrow crown
    g.strokeStyle = rgb([0.86, 0.84, 0.78]); g.lineWidth = 8; g.beginPath(); g.moveTo(cx, H); g.lineTo(cx, H * 0.08); g.stroke();
    for (let i = 0; i < 22; i++) {
      const y = H * (0.1 + 0.55 * i / 22), sd = r() < 0.5 ? -1 : 1;
      branch(g, r, cx, y, W * (0.08 + r() * 0.12), Math.PI / 2 + sd * (0.6 + r() * 0.5), 3, 2, rgb([0.55, 0.50, 0.45]));
    }
  } else if (kind === 'mangrove') {
    // arching prop roots under a low, dense, dark crown
    for (let i = 0; i < 12; i++) {
      const x0 = cx + (r() - 0.5) * W * 0.8;
      g.strokeStyle = rgb([0.35, 0.30, 0.24]); g.lineWidth = 3;
      g.beginPath(); g.moveTo(x0, H); g.quadraticCurveTo((x0 + cx) / 2, H * 0.78, cx + (r() - 0.5) * 20, H * 0.66); g.stroke();
    }
    clumps(g, r, cx, H * 0.45, W * 0.48, H * 0.25, [0.16, 0.27, 0.13], 1100, 8);
  } else if (kind === 'tropical') {
    // evergreen broadleaf (live oak, hammock hardwoods): broad dense dark crown on a short trunk
    branch(g, r, cx, H - 2, H * 0.22, Math.PI / 2, 13, 4, rgb(trunk));
    clumps(g, r, cx, H * 0.4, W * 0.48, H * 0.3, [0.17, 0.29, 0.14], 1200, 8);
  } else if (kind === 'generic') {
    // no mapped community nearby: a plain rounded crown, no species features
    g.fillStyle = rgb(trunk); g.fillRect(cx - 5, H * 0.6, 10, H * 0.4);
    clumps(g, r, cx, H * 0.38, W * 0.44, H * 0.32, [0.26, 0.34, 0.19], 900, 9);
  }
}

function paintTop(g, kind, seasonName, r) {
  const W = CW, cx = W / 2, cy = W / 2, R = W * 0.47;
  if (kind === 'bare' || kind === 'bareShrub' || kind === 'bareOak' || kind === 'bareAspen') {
    // seen from above, a bare crown is a dense grey-brown mesh of twigs
    const grd = g.createRadialGradient(cx, cy, 0, cx, cy, R);
    grd.addColorStop(0, 'rgba(92,80,68,0.75)'); grd.addColorStop(0.7, 'rgba(100,88,75,0.5)'); grd.addColorStop(1, 'rgba(100,88,75,0)');
    g.fillStyle = grd; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
    g.globalAlpha = 0.9;
    for (let i = 0; i < 11; i++) branch(g, r, cx, cy, R * 0.3, r() * Math.PI * 2, 7, 5, rgb([0.36, 0.31, 0.26]));
    g.globalAlpha = 1;
  } else {
    const c = kind === 'fir' ? [0.12, 0.21, 0.12] : kind === 'pine' ? [0.20, 0.30, 0.16] : kind === 'juniper' ? [0.26, 0.32, 0.20]
      : kind === 'shrub' ? [0.40, 0.42, 0.32] : kind === 'gold' ? (seasonName === 'autumn' ? [0.80, 0.63, 0.22] : [0.34, 0.46, 0.21])
      : kind === 'mangrove' ? [0.16, 0.27, 0.13] : kind === 'tropical' ? [0.17, 0.29, 0.14] : kind === 'generic' ? [0.26, 0.34, 0.19]
      : seasonName === 'autumn' ? [0.72, 0.45, 0.18] : [0.25, 0.38, 0.17];
    clumps(g, r, cx, cy, R, R, c, 700, 9);
  }
}

export function makeAtlas(seasonName) {
  const cv = document.createElement('canvas');
  cv.width = CW * COLS; cv.height = CH + CW; // row 0: side views, row 1: top views
  const g = cv.getContext('2d');
  for (const [kind, i] of Object.entries(CELLS)) {
    const r = rng(1000 + i * 77);
    g.save(); g.beginPath(); g.rect(i * CW, 0, CW, CH); g.clip(); g.translate(i * CW, 0);
    paintSide(g, kind, seasonName, r); g.restore();
    g.save(); g.beginPath(); g.rect(i * CW, CH, CW, CW); g.clip(); g.translate(i * CW, CH);
    paintTop(g, kind, seasonName, rng(5000 + i * 31)); g.restore();
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.NoColorSpace; // painted in display colours; the renderer outputs them as is
  t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.anisotropy = 4;
  return { tex: t, cols: COLS, sideV: CH / (CH + CW) };
}
