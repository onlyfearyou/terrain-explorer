// Map picker: searchable, pannable map; tap to drop a pin.
/* global maplibregl */
const MAINLAND = { s: 24.3, n: 49.5, w: -125.0, e: -66.8 };
export const inMainland = (lat, lon) => lat > MAINLAND.s && lat < MAINLAND.n && lon > MAINLAND.w && lon < MAINLAND.e;

export function createPicker(el, onPin) {
  const map = new maplibregl.Map({
    container: el,
    style: 'https://tiles.openfreemap.org/styles/liberty',
    center: [-98.6, 39.5],
    zoom: innerWidth < 600 ? 2.6 : 3.6,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  let marker = null;
  const setPin = (lng, lat, fly) => {
    if (!marker) {
      const dot = document.createElement('div');
      dot.className = 'pin';
      marker = new maplibregl.Marker({ element: dot, draggable: true, anchor: 'bottom' }).setLngLat([lng, lat]).addTo(map);
      marker.on('dragend', () => { const p = marker.getLngLat(); onPin(p.lat, p.lng); });
    } else marker.setLngLat([lng, lat]);
    if (fly) map.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 13), speed: 1.6 });
    onPin(lat, lng);
  };
  map.on('click', (e) => setPin(e.lngLat.lng, e.lngLat.lat, false));
  return { map, setPin };
}

// Place search, US only, run on submit (not per keystroke). Tries several free geocoders in turn.
const GEOCODERS = [
  async (q) => {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=us&q=' + encodeURIComponent(q));
    if (!r.ok) throw new Error('nominatim ' + r.status);
    return (await r.json()).map((x) => ({ name: String(x.display_name), lat: +x.lat, lon: +x.lon }));
  },
  async (q) => {
    const r = await fetch('https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?f=json&countryCode=USA&maxLocations=6&outFields=LongLabel&SingleLine=' + encodeURIComponent(q));
    if (!r.ok) throw new Error('esri ' + r.status);
    const j = await r.json();
    if (j.error) throw new Error('esri ' + j.error.code);
    return (j.candidates || []).map((c) => ({ name: String(c.attributes?.LongLabel || c.address), lat: +c.location.y, lon: +c.location.x }));
  },
  async (q) => {
    const r = await fetch('https://photon.komoot.io/api/?limit=8&q=' + encodeURIComponent(q));
    if (!r.ok) throw new Error('photon ' + r.status);
    return (await r.json()).features.filter((f) => f.properties.countrycode === 'US').slice(0, 6).map((f) => {
      const p = f.properties;
      return { name: [p.name, p.city, p.state].filter(Boolean).map(String).join(', '), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] };
    });
  },
];
let working = 0;
export async function search(q) {
  let lastErr; const errs = [];
  for (let k = 0; k < GEOCODERS.length; k++) {
    const i = (working + k) % GEOCODERS.length;
    try { const res = await GEOCODERS[i](q); working = i; return res; } catch (e) { lastErr = e; errs.push(e.message); }
  }
  lastErr.message = errs.join('; ');
  throw lastErr;
}
