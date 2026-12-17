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

// Place search (OpenStreetMap Nominatim, US only). Runs on submit, not per keystroke.
export async function search(q) {
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=us&q=' + encodeURIComponent(q);
  const r = await fetch(url, { headers: { 'Accept-Language': 'en' } });
  if (!r.ok) throw new Error('Search failed');
  return (await r.json()).map((x) => ({ name: String(x.display_name), lat: +x.lat, lon: +x.lon }));
}
