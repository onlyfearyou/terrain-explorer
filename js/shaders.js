// Stylised terrain shading: flat painterly land-cover colours, soft sun, aerial haze.
// Palette index = land cover class id (see data.js). 0 = unknown.
export const PALETTE = [
  0x93b45a, // 0 unknown → meadow
  0x4f7a3f, // 1 tree cover
  0x9c9a5a, // 2 shrubland
  0xa3bf5f, // 3 grassland
  0xbcb867, // 4 cropland
  0x98b763, // 5 built-up → shown as lawn (no infrastructure)
  0xcdb991, // 6 bare / sparse (sand, desert)
  0xf1f4f6, // 7 snow and ice
  0x3f7fa4, // 8 water
  0x6f9b70, // 9 herbaceous wetland
  0x41795a, // 10 mangroves
  0xaea983, // 11 moss and lichen
  0x5f8c45, // 12 deciduous forest
  0x3a6340, // 13 evergreen forest
  0x4f7944, // 14 mixed forest
  0xb4c169, // 15 pasture / hay
  0x587f5b, // 16 woody wetland
];

export const terrainVertex = /* glsl */`
attribute vec3 aGeo;
attribute float aSea;
attribute vec4 aMorph;
attribute float aPop;
uniform vec4 uEdge;
uniform float uAppear;
uniform vec3 uTileCenter;
varying vec3 vUp;
varying vec3 vN;
varying vec2 vUv;
varying vec3 vGeo;
varying vec3 vView;
varying float vSea;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vUv = uv; vGeo = aGeo; vN = normal; vSea = aSea;
  vUp = normalize(uTileCenter + position);
  vec3 p = position;
  float pz = aPop * (1.0 - uAppear);
  p += vUp * pz; vGeo.z += pz;
  if (aMorph.x >= 0.0) {
    int side = int(aMorph.x + 0.5);
    float k = side == 0 ? uEdge.x : side == 1 ? uEdge.y : side == 2 ? uEdge.z : uEdge.w;
    float d = k > 2.5 ? aMorph.w : k > 1.5 ? aMorph.z : k > 0.5 ? aMorph.y : 0.0;
    p += vUp * d;
    vGeo.z += d;
  }
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vView = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
  #include <logdepthbuf_vertex>
}`;

export const terrainFragment = /* glsl */`
precision highp sampler2DArray;
uniform sampler2D uLc;
uniform vec4 uLcXf;
uniform vec2 uLcSize;
uniform float uHasLc;
uniform float uUseLc;
uniform sampler2D uRelief;
uniform sampler2D uFeat;
uniform float uLidar;
uniform vec4 uSkip; // quadrants of this tile already drawn by finer tiles
uniform vec4 uReliefXf;
uniform sampler2D uWater;
uniform vec4 uWaterXf;
uniform float uHasWater;
uniform sampler2DArray uMat;
uniform sampler2DArray uMatN;
uniform float uArid;
uniform vec4 uG[23];
uniform vec4 uGT[23];
uniform vec4 uGC[23];
uniform float uSeasonK;
uniform float uDorm;
uniform vec3 uSun;
uniform vec3 uHaze;
uniform float uFogDensity;
uniform vec3 uCamUp;
uniform vec3 uPal[17];
uniform float uDetail;
varying vec3 vUp;
varying vec3 vN;
varying vec2 vUv;
varying vec3 vGeo;
varying vec3 vView;
varying float vSea;
#include <common>
#include <logdepthbuf_pars_fragment>

// material layers
#define GRASS 0.0
#define DRY 1.0
#define SAND 2.0
#define ROCK 3.0
#define FOREST 4.0
#define DESERT 5.0
#define SNOW 6.0
#define GRAVEL 7.0
#define CANOPY 8.0
#define DIRT 9.0

float hash2(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2(i), hash2(i + vec2(1, 0)), u.x), mix(hash2(i + vec2(0, 1)), hash2(i + vec2(1, 1)), u.x), u.y);
}
float fbm3(vec2 p) { return vnoise(p) * 0.5 + vnoise(p * 2.03) * 0.3 + vnoise(p * 4.01) * 0.2; }
vec3 toLin(vec3 c) { return c * c; }

// Material sample, anti-tiled: two scales, the second rotated, blended by large-scale noise.
vec4 mat(float layer, vec2 wp, float scale, float far) {
  vec2 a = wp / scale;
  vec2 b = mat2(0.8, -0.6, 0.6, 0.8) * wp / (scale * 3.7) + 0.37;
  vec4 c1 = texture(uMat, vec3(a, layer));
  vec4 c2 = texture(uMat, vec3(b, layer));
  float m = smoothstep(0.3, 0.7, vnoise(wp / (scale * 9.0)));
  vec4 c = mix(c1, c2, mix(m * 0.6, 0.5, far));
  return c;
}

// Ground cover for a land cover class: two layers and their mix, plus the canopy colour seen from afar (forests).
float pick(float humid, float arid) { return uArid > 0.5 ? arid : humid; }
void classMat(float id, out float la, out float lb, out float mixB, out vec3 canopy, out float isForest, out vec4 tintD) {
  float A = uArid;
  la = pick(GRASS, DRY); lb = la; mixB = 0.0; canopy = vec3(0.0); isForest = 0.0; tintD = vec4(1.0, 1.0, 1.0, 0.0);
  if (id >= 20.0 && id < 43.0) {
    // LANDFIRE plant community -> ground class (table in data/ground-classes.json)
    int i = int(id) - 20;
    vec4 g = uG[i], t = uGT[i], c = uGC[i];
    la = g.x; lb = g.y; mixB = g.z; isForest = g.w; tintD = t;
    canopy = mix(c.rgb, vec3(0.36, 0.31, 0.26), c.w * uSeasonK * uDorm); // deciduous canopy is bare in winter
    return;
  }
  if (id == 3.0 || id == 15.0 || id == 4.0 || id == 9.0) tintD.w = 1.0;
  if (id == 12.0 || id == 14.0) tintD.w = 0.5;
  if (id == 1.0 || id == 12.0 || id == 13.0 || id == 14.0 || id == 10.0 || id == 16.0) {
    isForest = 1.0; la = FOREST; lb = pick(GRASS, DRY); mixB = 0.25;
    canopy = id == 13.0 ? vec3(0.17, 0.27, 0.16) : id == 12.0 ? vec3(0.27, 0.38, 0.19) : id == 16.0 ? vec3(0.30, 0.38, 0.21) : vec3(0.22, 0.32, 0.18);
    canopy = mix(canopy, canopy * vec3(1.1, 1.0, 0.8), A);
    float decid = id == 12.0 ? 1.0 : id == 14.0 ? 0.5 : id == 16.0 ? 0.7 : 0.0;
    canopy = mix(canopy, vec3(0.36, 0.31, 0.26), decid * uSeasonK * uDorm);
    if (id == 16.0) canopy = mix(canopy, vec3(0.40, 0.34, 0.17), A); // arid riparian woods (cottonwood bosque)
  } else if (id == 2.0) { la = pick(DRY, DESERT); lb = DRY; mixB = 0.35; }
  else if (id == 3.0 || id == 11.0) { la = pick(GRASS, DRY); lb = DESERT; mixB = 0.2 * A; }
  else if (id == 4.0) { la = pick(GRASS, DRY); lb = GRAVEL; mixB = 0.15; }
  else if (id == 15.0) { la = pick(GRASS, DRY); lb = pick(DRY, DESERT); mixB = 0.25; }
  else if (id == 6.0) { la = pick(GRAVEL, SAND); lb = ROCK; mixB = 0.3; }
  else if (id == 7.0) { la = SNOW; lb = SNOW; }
  else if (id == 9.0) { la = pick(GRASS, DESERT); lb = pick(GRAVEL, DRY); mixB = 0.35; }
  else if (id == 8.0) { la = GRAVEL; lb = SAND; mixB = 0.4; }
  else if (id == 0.0) { la = pick(GRASS, DRY); lb = DESERT; mixB = 0.3 * A; }
}

// Height-based blend: the layer whose texture "height" pokes through wins, giving natural edges.
float gSoft = 0.25;
vec4 hblend(vec4 a, vec4 b, float t) {
  float ha = a.a + (1.0 - t) , hb = b.a + t;
  float m = max(ha, hb) - gSoft;
  float wa = max(ha - m, 0.0), wb = max(hb - m, 0.0);
  return (a * wa + b * wb) / (wa + wb + 1e-4);
}

void main() {
  #include <logdepthbuf_fragment>
  {
    float qx = step(0.5, vUv.x), qy = step(0.5, vUv.y);
    float skip = mix(mix(uSkip.x, uSkip.y, qx), mix(uSkip.z, uSkip.w, qx), qy);
    if (skip > 0.5) discard;
  }
  float dist = length(vView);
  vec3 up = normalize(vUp);
  vec3 east = normalize(cross(vec3(0.0, 0.0, 1.0), up));
  vec3 north = cross(up, east);
  vec2 wp = vGeo.xy;
  float elev = vGeo.z;

  // ---- relief: normal from the full-resolution elevation data ----
  vec4 rel = texture2D(uRelief, vUv * uReliefXf.zw + uReliefXf.xy);
  vec3 rn = rel.xyz * 2.0 - 1.0;
  vec3 n = normalize(east * rn.x + north * rn.y + up * rn.z);
  vec3 gn = normalize(vN);
  if (dot(gn, up) < 0.0) gn = -gn;
  if (rel.z < 0.01) n = gn; // no relief map
  float slope = 1.0 - clamp(dot(n, up), 0.0, 1.0);
  float ao = mix(1.0, rel.a, 0.85);

  // ---- land cover: blend the 4 surrounding 30 m cells by weight (warped by noise so borders
  // wander organically), keep the two strongest classes, and mix them with a height blend. ----
  float far = smoothstep(300.0, 4000.0, dist);
  float id1 = 0.0, id2 = 0.0, w2 = 0.0;
  if (uHasLc > 0.5 && uUseLc > 0.5) {
    vec2 luv = vUv * uLcXf.zw + uLcXf.xy;
    float near = 1.0 - smoothstep(3000.0, 9000.0, dist);
    vec2 warp = (vec2(fbm3(wp / 60.0), fbm3(wp / 60.0 + 17.3)) - 0.5) * 1.6 * near
              + (vec2(fbm3(wp / 14.0), fbm3(wp / 14.0 + 7.1)) - 0.5) * 0.6 * (1.0 - smoothstep(600.0, 2000.0, dist));
    vec2 px = luv * uLcSize - 0.5 + warp;
    vec2 i0 = floor(px), f = px - i0;
    f = smoothstep(0.0, 1.0, f);
    float c00 = floor(texture2D(uLc, (i0 + vec2(0.5, 0.5)) / uLcSize).r * 255.0 + 0.5);
    float c10 = floor(texture2D(uLc, (i0 + vec2(1.5, 0.5)) / uLcSize).r * 255.0 + 0.5);
    float c01 = floor(texture2D(uLc, (i0 + vec2(0.5, 1.5)) / uLcSize).r * 255.0 + 0.5);
    float c11 = floor(texture2D(uLc, (i0 + vec2(1.5, 1.5)) / uLcSize).r * 255.0 + 0.5);
    float k00 = (1.0 - f.x) * (1.0 - f.y), k10 = f.x * (1.0 - f.y), k01 = (1.0 - f.x) * f.y, k11 = f.x * f.y;
    // total weight per distinct class
    float s00 = k00 + (c10 == c00 ? k10 : 0.0) + (c01 == c00 ? k01 : 0.0) + (c11 == c00 ? k11 : 0.0);
    float s10 = k10 + (c00 == c10 ? k00 : 0.0) + (c01 == c10 ? k01 : 0.0) + (c11 == c10 ? k11 : 0.0);
    float s01 = k01 + (c00 == c01 ? k00 : 0.0) + (c10 == c01 ? k10 : 0.0) + (c11 == c01 ? k11 : 0.0);
    float s11 = k11 + (c00 == c11 ? k00 : 0.0) + (c10 == c11 ? k10 : 0.0) + (c01 == c11 ? k01 : 0.0);
    float w1 = s00; id1 = c00;
    if (s10 > w1) { w1 = s10; id1 = c10; }
    if (s01 > w1) { w1 = s01; id1 = c01; }
    if (s11 > w1) { w1 = s11; id1 = c11; }
    id2 = id1;
    if (c00 != id1 && s00 > w2) { w2 = s00; id2 = c00; }
    if (c10 != id1 && s10 > w2) { w2 = s10; id2 = c10; }
    if (c01 != id1 && s01 > w2) { w2 = s01; id2 = c01; }
    if (c11 != id1 && s11 > w2) { w2 = s11; id2 = c11; }
    w2 = w2 / max(w1 + w2, 1e-4);
  }
  float id = id1;

  gSoft = mix(0.35, 2.0, smoothstep(30.0, 400.0, dist));
  float sc = 2.2;
  float la, lb, mixB, isForest; vec3 canopy; vec4 tintD;
  classMat(id1, la, lb, mixB, canopy, isForest, tintD);
  vec4 ground = mat(la, wp, sc, far);
  if (mixB > 0.01 && lb != la)
    ground = hblend(ground, mat(lb, wp, sc * 1.3, far), clamp(mixB + (fbm3(wp / 25.0) - 0.5) * 0.9, 0.0, 1.0));
  if (w2 > 0.01 && id2 != id1) {
    float la2, lb2, mixB2, isF2; vec3 can2; vec4 tint2;
    classMat(id2, la2, lb2, mixB2, can2, isF2, tint2);
    vec4 g2 = mat(la2, wp, sc * 1.15, far);
    if (mixB2 > 0.01 && lb2 != la2)
      g2 = hblend(g2, mat(lb2, wp, sc * 1.3, far), clamp(mixB2 + (fbm3(wp / 25.0) - 0.5) * 0.9, 0.0, 1.0));
    float t = clamp(w2 + (fbm3(wp / 6.0) - 0.5) * 0.35, 0.0, 1.0);
    ground = hblend(ground, g2, t);
    isForest = mix(isForest, isF2, t);
    canopy = mix(canopy, can2, t);
    tintD = mix(tintD, tint2, t);
  }

  // ---- ground engine: terrain features from the 1 m elevation decide the local material,
  // land cover above only sets the regional base. Each rule is height-blended in. ----
  vec4 F = texture2D(uFeat, vUv * uReliefXf.zw + uReliefXf.xy);
  float slopeDeg = F.r * 70.0;
  float tpiS = (F.g - 0.5) * 6.0;     // metres, ~4 m scale: banks, rills, rock steps
  float tpiL = (F.b - 0.5) * 40.0;    // metres, ~40 m scale: ridges (+) vs gullies (-)
  float wa = F.a;
  float nz = fbm3(wp / 9.0) - 0.5;
  float concave = smoothstep(1.0, 6.0, -tpiL + nz * 2.0);
  float convex = smoothstep(1.5, 8.0, tpiL + nz * 2.0);

  // gullies and hollows: darker, damper soil and more vegetation
  if (concave > 0.01) {
    float gl = pick(FOREST, GRASS);
    ground = hblend(ground, mat(gl, wp, 2.4, far), concave * 0.55);
  }
  // ridges and spurs: thin soil, gravel
  if (convex > 0.01) ground = hblend(ground, mat(GRAVEL, wp, 2.0, far), convex * mix(0.35, 0.6, uArid));
  // talus: moderate slopes below steep ground collect loose rock
  float talus = smoothstep(20.0, 30.0, slopeDeg + nz * 6.0) * smoothstep(0.0, 2.0, -tpiS + 0.5);
  if (talus > 0.01) ground = hblend(ground, mat(GRAVEL, wp, 1.6, far), talus * 0.7);
  // cliffs and rock steps
  float rockT = max(smoothstep(32.0, 42.0, slopeDeg + nz * 8.0),
                    smoothstep(22.0, 32.0, slopeDeg + nz * 8.0) * max(convex, smoothstep(0.4, 1.5, tpiS)));
  if (F.r < 0.001 && F.g == 0.5) rockT = smoothstep(0.17, 0.30, slope + nz * 0.12); // no feature data
  rockT = max(rockT, smoothstep(3500.0, 3900.0, elev) * 0.7);
  if (rockT > 0.001) ground = hblend(ground, mat(ROCK, wp, 3.5, far), rockT);

  // shores: wet sand right at the water, sand bars on low flat ground, then riparian soil
  float prox = wa < 0.85 ? wa / 0.79 : 0.0;   // 1 at the waterline, 0 at 30 m
  if (prox > 0.01) {
    // sand within a few metres of the waterline on low, gentle ground (bars, beaches); steep cut banks stay soil
    float bar = smoothstep(0.72, 0.9, prox + nz * 0.15) * (1.0 - smoothstep(6.0, 14.0, slopeDeg)) * (1.0 - smoothstep(0.3, 1.5, tpiL));
    ground = hblend(ground, mat(SAND, wp, 1.6, far), bar);
    isForest *= 1.0 - smoothstep(0.8, 0.95, prox);
  }
  // class tint, then winter dormancy: living grass and herbs turn to straw
  vec3 gc = ground.rgb * tintD.rgb;
  float dormT = tintD.w * uDorm * uSeasonK * (1.0 - rockT);
  if (dormT > 0.001) {
    float lum = dot(gc, vec3(0.3, 0.5, 0.2));
    gc = mix(gc, vec3(lum * 1.18 + 0.05, lum * 1.02 + 0.035, lum * 0.72), dormT * 0.85);
  }
  vec3 alb = toLin(gc);
  // surface relief of the photo-scanned material up close (pebbles, leaves, grass clumps)
  float dnK = 1.0 - smoothstep(15.0, 120.0, dist);
  if (dnK > 0.01) {
    float dl = rockT > 0.5 ? ROCK : la;
    vec2 dn = texture(uMatN, vec3(wp / (dl == ROCK ? 3.5 : sc), dl)).rg * 2.0 - 1.0;
    n = normalize(n + (east * dn.x + north * dn.y) * 0.9 * dnK);
  }
  float wet = smoothstep(0.9, 0.99, prox + nz * 0.05);
  alb *= 1.0 - wet * 0.35;

  // Forests: from eye level you see the floor; from a distance the canopy colour takes over.
  float canopyT = isForest * smoothstep(25.0, 250.0, dist) * (1.0 - rockT * 0.8) * (1.0 - convex * 0.4);
  if (canopyT > 0.001) {
    float crown = mat(CANOPY, wp, 14.0, far).r;
    vec3 can = toLin(canopy) * mix(crown * 1.5, 0.9, smoothstep(2000.0, 8000.0, dist)) * (0.85 + 0.3 * fbm3(wp / 60.0));
    alb = mix(alb, can, canopyT);
  }

  // Larger-scale tonal variation so open ground isn't uniform from the air.
  alb *= 0.88 + 0.24 * fbm3(wp / 180.0);

  // ---- water: the lidar's hydro-flattened sheet gives the exact shoreline near the viewer;
  // far tiles (no lidar) use hydrography / land cover. ----
  float lcWater = (id1 == 8.0 ? 1.0 - w2 : 0.0) + (id2 == 8.0 && id1 != 8.0 ? w2 : 0.0);
  float water = 0.0;
  if (uLidar > 0.5) water = smoothstep(0.86, 0.97, wa);
  else {
    float maybe = lcWater;
    if (uHasWater > 0.5) maybe = max(maybe, texture2D(uWater, vUv * uWaterXf.zw + uWaterXf.xy).r);
    water = smoothstep(0.35, 0.65, maybe);
  }
  water = max(water, smoothstep(0.3, 0.7, vSea));

  // ---- lighting (linear) ----
  vec3 sunCol = vec3(1.0, 0.94, 0.84) * 2.0;
  vec3 skyCol = vec3(0.50, 0.62, 0.80) * 0.6;
  float ndl = max(dot(n, uSun), 0.0);
  float hemi = 0.5 + 0.5 * dot(n, up);
  vec3 col = alb * (sunCol * ndl * mix(1.0, ao, 0.4) + skyCol * hemi * ao + vec3(0.05, 0.045, 0.04) * (1.0 - hemi));

  if (water > 0.001) {
    vec3 V = normalize(-vView);
    vec3 wn = normalize(up + (east * (vnoise(wp / 1.3) - 0.5) + north * (vnoise(wp / 1.3 + 9.0) - 0.5)) * 0.06 * (1.0 - smoothstep(30.0, 300.0, dist)));
    float fres = 0.02 + 0.98 * pow(1.0 - clamp(dot(V, wn), 0.0, 1.0), 5.0);
    vec3 body = mix(vec3(0.035, 0.055, 0.05), vec3(0.15, 0.11, 0.065), uArid); // silty brown rivers in the arid West
    vec3 skyR = mix(toLin(uHaze), vec3(0.25, 0.40, 0.65), 0.4);
    vec3 wc = mix(body * (0.6 + 0.4 * max(dot(up, uSun), 0.0)) * 2.0, skyR, fres);
    vec3 Rv = reflect(-V, wn);
    wc += sunCol * pow(max(dot(Rv, uSun), 0.0), 400.0) * 3.0;
    col = mix(col, wc, water);
  }

  // ---- aerial perspective ----
  float fog = 1.0 - exp(-dist * uFogDensity);
  col = mix(col, toLin(uHaze) * 1.15, clamp(fog, 0.0, 1.0));

  // tone map + gamma
  col = col / (1.0 + col * 0.35);
  gl_FragColor = vec4(sqrt(max(col, 0.0)), 1.0);
}`;

export const skyVertex = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
}`;

export const skyFragment = /* glsl */`
uniform vec3 uCamUp;
uniform vec3 uHaze;
uniform float uSpace;
uniform vec3 uSun;
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  float h = dot(d, uCamUp);
  vec3 zen = mix(vec3(0.33, 0.58, 0.86), vec3(0.02, 0.04, 0.10), uSpace);
  vec3 hor = mix(uHaze, vec3(0.45, 0.62, 0.85), uSpace * 0.6);
  vec3 c = mix(hor, zen, pow(clamp(h, 0.0, 1.0), 0.45));
  c = mix(c, hor * 0.92, (1.0 - smoothstep(-0.2, 0.0, h)) * (1.0 - uSpace));
  c += vec3(1.0, 0.92, 0.75) * pow(max(dot(d, uSun), 0.0), 600.0) * 2.0;
  gl_FragColor = vec4(c, 1.0);
}`;
