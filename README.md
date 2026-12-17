# Terrain Explorer

Pick a spot in the mainland US, drop in at eye level, and fly out to explore real terrain at true scale.
Static site, no build step: open `index.html` through any static web server.

- `js/terrain.js` quadtree globe terrain (Web Mercator tiles on the WGS84 ellipsoid, camera-relative rendering)
- `js/data.js` tile streaming: AWS Terrain Tiles, USGS 3DEP (about 1 m lidar near the ground), ESA WorldCover land cover
- `js/viewer.js` walk and fly modes, touch and keyboard controls
- `js/picker.js` MapLibre map (OpenFreeMap) with OpenStreetMap Nominatim search

Data credits: USGS 3D Elevation Program; Terrain Tiles on AWS (Mapzen and contributors);
© ESA WorldCover project 2021, contains modified Copernicus Sentinel data; © OpenStreetMap contributors; OpenFreeMap.
Bundled libraries: three.js (MIT), MapLibre GL JS (BSD-3), lerc (Apache-2.0).
