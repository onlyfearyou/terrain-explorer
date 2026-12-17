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
uniform vec4 uEdge;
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
uniform vec4 uReliefXf;
uniform sampler2D uWater;
uniform vec4 uWaterXf;
uniform float uHasWater;
uniform sampler2DArray uMat;
uniform float uArid;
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
void classMat(float id, out float la, out float lb, out float mixB, out vec3 canopy, out float isForest) {
  float A = uArid;
  la = pick(GRASS, DRY); lb = la; mixB = 0.0; canopy = vec3(0.0); isForest = 0.0;
  if (id == 1.0 || id == 12.0 || id == 13.0 || id == 14.0 || id == 10.0 || id == 16.0) {
    isForest = 1.0; la = FOREST; lb = pick(GRASS, DRY); mixB = 0.25;
    canopy = id == 13.0 ? vec3(0.17, 0.27, 0.16) : id == 12.0 ? vec3(0.27, 0.38, 0.19) : id == 16.0 ? vec3(0.30, 0.38, 0.21) : vec3(0.22, 0.32, 0.18);
    canopy = mix(canopy, canopy * vec3(1.1, 1.0, 0.8), A);
  } else if (id == 2.0) { la = pick(DRY, DESERT); lb = DRY; mixB = 0.35; }
  else if (id == 3.0 || id == 11.0) { la = pick(GRASS, DRY); lb = DESERT; mixB = 0.2 * A; }
  else if (id == 4.0) { la = pick(GRASS, DRY); lb = GRAVEL; mixB = 0.15; }
  else if (id == 15.0) { la = GRASS; lb = DRY; mixB = 0.25 * A; }
  else if (id == 6.0) { la = pick(GRAVEL, SAND); lb = ROCK; mixB = 0.3; }
  else if (id == 7.0) { la = SNOW; lb = SNOW; }
  else if (id == 9.0) { la = GRASS; lb = GRAVEL; mixB = 0.3; }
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

  // ---- land cover class (dithered nearest, so boundaries are organic, not pixel squares) ----
  float id = 0.0;
  float far = smoothstep(300.0, 4000.0, dist);
  if (uHasLc > 0.5 && uUseLc > 0.5) {
    vec2 luv = vUv * uLcXf.zw + uLcXf.xy;
    vec2 jit = (vec2(fbm3(wp / 45.0), fbm3(wp / 45.0 + 17.3)) - 0.5) * 2.4 * (1.0 - smoothstep(3000.0, 9000.0, dist));
    jit += (vec2(fbm3(wp / 11.0), fbm3(wp / 11.0 + 7.1)) - 0.5) * (1.0 - smoothstep(800.0, 2500.0, dist));
    jit += (vec2(vnoise(wp / 2.3), vnoise(wp / 2.3 + 5.1)) - 0.5) * 0.35 * (1.0 - smoothstep(60.0, 200.0, dist));
    vec2 px = luv * uLcSize + jit * 1.1;
    id = floor(texture2D(uLc, (floor(px) + 0.5) / uLcSize).r * 255.0 + 0.5);
  }

  gSoft = mix(0.25, 2.0, smoothstep(30.0, 400.0, dist));
  float la, lb, mixB, isForest; vec3 canopy;
  classMat(id, la, lb, mixB, canopy, isForest);
  float sc = 2.2;
  vec4 A = mat(la, wp, sc, far);
  vec4 ground = A;
  if (mixB > 0.01 && lb != la) {
    vec4 B = mat(lb, wp, sc * 1.3, far);
    float t = clamp(mixB + (fbm3(wp / 25.0) - 0.5) * 0.9, 0.0, 1.0);
    ground = hblend(A, B, t);
  }

  // Snow above ~3500 m when no land cover says otherwise; rock on steep slopes and high ridges.
  float rockT = smoothstep(0.17, 0.30, slope + (fbm3(wp / 7.0) - 0.5) * 0.12);
  rockT = max(rockT, smoothstep(3500.0, 3900.0, elev) * 0.7);
  if (rockT > 0.001) ground = hblend(ground, mat(ROCK, wp, 3.5, far), rockT);
  vec3 alb = toLin(ground.rgb);

  // Forests: from eye level you see the floor; from a distance the canopy colour takes over.
  float canopyT = isForest * smoothstep(25.0, 250.0, dist) * (1.0 - rockT * 0.8);
  if (canopyT > 0.001) {
    float crown = mat(CANOPY, wp, 14.0, far).r;
    vec3 can = toLin(canopy) * mix(crown * 1.5, 0.9, smoothstep(2000.0, 8000.0, dist)) * (0.85 + 0.3 * fbm3(wp / 60.0));
    alb = mix(alb, can, canopyT);
  }

  // Larger-scale tonal variation so open ground isn't uniform from the air.
  alb *= 0.88 + 0.24 * fbm3(wp / 180.0);

  // ---- water: USGS hydrography where available, else land cover water, else sea ----
  float water = 0.0;
  if (uHasWater > 0.5) {
    float wm = texture2D(uWater, vUv * uWaterXf.zw + uWaterXf.xy).r;
    water = smoothstep(0.45, 0.6, wm + (vnoise(wp / 1.7) - 0.5) * 0.08);
    float bank = smoothstep(0.08, 0.45, wm) * (1.0 - water);
    if (bank > 0.001) alb = mix(alb, toLin(mat(GRAVEL, wp, 1.8, far).rgb) * 0.75, bank * 0.8); // wet bank
  } else if (id == 8.0) water = 1.0;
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
    vec3 body = vec3(0.035, 0.055, 0.05);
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
