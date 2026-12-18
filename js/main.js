import { createPicker, search, inMainland } from './picker.js';

const $ = (id) => document.getElementById(id);
let pin = null, viewer = null;

const fmtFt = (m) => `${Math.round(m * 3.28084).toLocaleString()} ft`;
const fmtM = (m) => `${Math.round(m).toLocaleString()} m`;
const fmtDist = (m) => (m >= 1609 ? `${(m / 1609.34).toLocaleString(undefined, { maximumFractionDigits: m > 16000 ? 0 : 1 })} mi` : fmtFt(m));

let picker = null;
const onPin = (lat, lon) => {
  pin = { lat, lon };
  const ok = inMainland(lat, lon);
  $('pin-info').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  $('pin-note').textContent = ok ? '' : 'Pick a spot in the mainland US.';
  $('drop').disabled = !ok;
  $('sheet').classList.add('has-pin');
};
try { picker = createPicker($('map'), onPin); }
catch (err) {
  console.error(err);
  $('sheet').querySelector('.hint').textContent = 'This browser could not start the map (WebGL is needed).';
}

// ---- search ----
const results = $('results');
$('search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  results.hidden = false;
  results.innerHTML = '<li class="muted">Searching…</li>';
  try {
    const list = await search(q);
    results.innerHTML = '';
    if (!list.length) results.innerHTML = '<li class="muted">No places found in the US.</li>';
    for (const r of list) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = r.name;
      b.onclick = () => { results.hidden = true; $('q').blur(); picker?.setPin(r.lon, r.lat, true); };
      li.appendChild(b); results.appendChild(li);
    }
  } catch {
    results.innerHTML = '<li class="muted">Search is unavailable right now.</li>';
  }
});
$('q').addEventListener('input', () => { if (!$('q').value) results.hidden = true; });

// ---- viewer UI hooks ----
const ui = {
  loading(on, text) { $('loading').hidden = !on; if (text) $('loading-text').textContent = text; },
  fade() { const f = $('fade'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go'); },
  mode(m) {
    document.body.dataset.mode = m;
    $('btn-walk').setAttribute('aria-pressed', m === 'walk');
    $('btn-fly').setAttribute('aria-pressed', m === 'fly');
  },
  coords() {},
  hud(h) {
    $('hud-elev').textContent = h.elev == null ? 'Ground —' : `Ground ${fmtFt(h.elev)} · ${fmtM(h.elev)}`;
    $('hud-alt').textContent = h.agl == null ? '' : `You are ${fmtDist(h.agl)} above it`;
    $('hud-src').textContent = `${h.dem} · ${h.lc}${h.busy ? ' · loading' : ''}`;
    const t = h.trees, el = $('hud-trees');
    if (!t || (!t.count && !t.pending && !t.none)) el.textContent = '';
    else if (!t.count && t.pending) el.textContent = 'Trees: reading lidar…';
    else if (!t.count) el.textContent = 'Trees: no lidar survey here, so none shown';
    else {
      const sv = t.surveys.map(([n, y]) => `${n}${y ? ' (' + y + ')' : ''}`).join(', ');
      el.textContent = document.body.classList.contains('data-on')
        ? `${t.count.toLocaleString()} trees and shrubs measured by lidar · survey ${sv} · colours = height above ground (blue low, red 30 m+) · ${t.species.length ? 'type mapped by LANDFIRE 30 m: ' + t.species.slice(0, 2).join('; ') : 'LANDFIRE type map unavailable, shape from height only'}`
        : `${t.count.toLocaleString()} trees measured by lidar${t.pending ? ' · reading more…' : ''}`;
    }
  },
};

async function ensureViewer() {
  if (!viewer) {
    const { Viewer } = await import('./viewer.js');
    viewer = new Viewer($('view'), ui);
    setupTouch(viewer);
  }
  return viewer;
}
const openMap = () => {
  document.body.classList.remove('viewing');
  viewer?.stop();
  picker?.map.resize();
  // centre the map on where you are flying
  if (viewer && picker) {
    const f = viewer.fly, R = 57.29578;
    picker.map.jumpTo({ center: [f.lon * R, f.lat * R], zoom: Math.max(3, Math.min(15, Math.log2(4e7 / Math.max(f.dist, 50)) - 1)) });
  }
};
const closeMap = () => {
  document.body.classList.add('viewing');
  viewer?.resize(); viewer?.start();
};

// The app opens flying over the mainland US: no place to pick first, nothing to wait for.
(async () => {
  document.body.classList.add('viewing');
  await ensureViewer();
  viewer.resize();
  if (!new URLSearchParams(location.search).get('at')) viewer.startFly(39.0, -97.5, 4.2e6);
})();

// Street mode: pin a point on the map, then walk there on foot.
$('drop').addEventListener('click', async () => {
  if (!pin) return;
  document.body.classList.add('viewing');
  await ensureViewer();
  ui.loading(true, 'Loading terrain…');
  await new Promise((r) => setTimeout(r, 30));
  viewer.resize();
  viewer.dropIn(pin.lat, pin.lon);
});
$('back').addEventListener('click', openMap);
$('resume').addEventListener('click', closeMap);
$('btn-walk').addEventListener('click', () => { if (viewer?.mode !== 'walk') openMap(); });
$('btn-data').addEventListener('click', () => {
  const on = !document.body.classList.contains('data-on');
  document.body.classList.toggle('data-on', on);
  $('btn-data').setAttribute('aria-pressed', on);
  viewer?.trees.setShowData(on);
});
$('btn-fly').addEventListener('click', () => viewer?.setMode('fly'));

// ---- on-screen walking controls (thumbstick + jump) ----
function setupTouch(v) {
  const pad = $('stick-zone'), knob = $('stick-knob'), base = $('stick-base');
  let id = null, ox = 0, oy = 0;
  const R = 56;
  pad.addEventListener('pointerdown', (e) => {
    if (id !== null) return;
    id = e.pointerId; pad.setPointerCapture(id);
    ox = e.clientX; oy = e.clientY;
    base.style.left = ox + 'px'; base.style.top = oy + 'px';
    base.hidden = false; knob.style.transform = 'translate(-50%,-50%)';
  });
  pad.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    let dx = e.clientX - ox, dy = e.clientY - oy;
    const d = Math.hypot(dx, dy);
    if (d > R) { dx *= R / d; dy *= R / d; }
    knob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
    v.input.x = dx / R; v.input.y = -dy / R;
  });
  const end = (e) => { if (e.pointerId !== id) return; id = null; base.hidden = true; v.input.x = v.input.y = 0; };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
  $('jump').addEventListener('pointerdown', (e) => { e.preventDefault(); v.input.jump = true; });
}

// Dev hook: ?at=lat,lon drops straight in (used for testing).
const at = new URLSearchParams(location.search).get('at');
if (at) {
  const [la, lo] = at.split(',').map(Number);
  if (Number.isFinite(la) && Number.isFinite(lo)) { pin = { lat: la, lon: lo }; $('drop').disabled = false; $('drop').click(); }
}
window.__app = { get viewer() { return viewer; } };
