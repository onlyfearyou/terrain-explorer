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
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vView = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
  #include <logdepthbuf_vertex>
}`;

export const terrainFragment = /* glsl */`
uniform sampler2D uLc;
uniform vec4 uLcXf;
uniform vec2 uLcSize;
uniform float uHasLc;
uniform float uUseLc;
uniform vec3 uSun;
uniform vec3 uHaze;
uniform float uFogDensity;
uniform vec3 uCamUp;
varying vec3 vUp;
uniform vec3 uPal[17];
uniform float uDetail;
varying vec3 vN;
varying vec2 vUv;
varying vec3 vGeo;
varying vec3 vView;
varying float vSea;
#include <common>
#include <logdepthbuf_pars_fragment>

float hash2(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2(i), hash2(i + vec2(1, 0)), u.x), mix(hash2(i + vec2(0, 1)), hash2(i + vec2(1, 1)), u.x), u.y);
}
// Fades a noise octave out once its features shrink below a pixel or so.
float octave(vec2 p, float size, float dist) {
  float fade = 1.0 - smoothstep(size * 150.0, size * 600.0, dist);
  return (vnoise(p / size) - 0.5) * fade;
}
vec3 pal(float id) {
  int i = int(id + 0.5);
  vec3 c = uPal[0];
  for (int k = 0; k < 17; k++) if (k == i) c = uPal[k];
  return c;
}
float cls(vec2 texel) { return floor(texture2D(uLc, (texel + 0.5) / uLcSize).r * 255.0 + 0.5); }

void main() {
  #include <logdepthbuf_fragment>
  float dist = length(vView);
  vec3 up = normalize(vUp);
  vec3 n = normalize(vN);
  if (!gl_FrontFacing && dot(n, up) < 0.0) n = -n;
  float slope = 1.0 - dot(n, up);
  float elev = vGeo.z;
  vec2 wp = vGeo.xy;

  // ---- surface type ----
  vec3 base;
  float water = 0.0;
  float bareW = 0.0;
  if (uHasLc > 0.5 && uUseLc > 0.5) {
    vec2 luv = vUv * uLcXf.zw + uLcXf.xy;
    vec2 jit = vec2(vnoise(wp / 9.0), vnoise(wp / 9.0 + 17.3)) - 0.5;
    vec2 px = luv * uLcSize - 0.5 + jit * 0.9 * (1.0 - smoothstep(800.0, 3000.0, dist));
    vec2 i0 = floor(px), f = fract(px);
    f = smoothstep(0.15, 0.85, f);
    float c00 = cls(i0), c10 = cls(i0 + vec2(1, 0)), c01 = cls(i0 + vec2(0, 1)), c11 = cls(i0 + vec2(1, 1));
    float w00 = (1.0 - f.x) * (1.0 - f.y), w10 = f.x * (1.0 - f.y), w01 = (1.0 - f.x) * f.y, w11 = f.x * f.y;
    base = pal(c00) * w00 + pal(c10) * w10 + pal(c01) * w01 + pal(c11) * w11;
    water = (c00 == 8.0 ? w00 : 0.0) + (c10 == 8.0 ? w10 : 0.0) + (c01 == 8.0 ? w01 : 0.0) + (c11 == 8.0 ? w11 : 0.0);
    bareW = (c00 == 6.0 ? w00 : 0.0) + (c10 == 6.0 ? w10 : 0.0) + (c01 == 6.0 ? w01 : 0.0) + (c11 == 6.0 ? w11 : 0.0);
  } else {
    // No land-cover data: meadow with altitude-driven snow.
    base = mix(uPal[3], uPal[1], smoothstep(0.35, 0.75, 0.5 + octave(wp, 700.0, dist)));
    base = mix(base, uPal[7], smoothstep(3300.0, 3700.0, elev) * (1.0 - smoothstep(0.15, 0.3, slope)));
  }
  water = max(water, smoothstep(0.3, 0.7, vSea));

  // ---- micro variation (grass tufts, sand ripples, field patches) ----
  float v = octave(wp, 220.0, dist) * 0.10 + octave(wp, 40.0, dist) * 0.09 + octave(wp, 7.0, dist) * 0.08
          + octave(wp, 1.3, dist) * 0.10 * uDetail + octave(wp, 0.25, dist) * 0.07 * uDetail;
  base *= 1.0 + v;

  // Steep ground shows rock; sand-coloured rock in deserts.
  float rock = smoothstep(0.16, 0.30, slope + octave(wp, 5.0, dist) * 0.12);
  vec3 rockCol = mix(vec3(0.53, 0.51, 0.49), vec3(0.66, 0.55, 0.43), bareW);
  rockCol *= 1.0 + octave(wp, 2.0, dist) * 0.25 + octave(wp, 12.0, dist) * 0.15;
  base = mix(base, rockCol, rock);

  // ---- lighting ----
  float ndl = dot(n, uSun);
  float sun = smoothstep(-0.05, 0.9, ndl);
  float hemi = 0.5 + 0.5 * dot(n, up);
  vec3 amb = mix(vec3(0.42, 0.40, 0.36), vec3(0.62, 0.72, 0.86), hemi);
  vec3 col = base * (amb * 0.55 + vec3(1.0, 0.95, 0.86) * sun * 0.85);

  // ---- water: flat level surface with sky reflection ----
  if (water > 0.001) {
    vec3 V = normalize(-vView);
    float wr = vnoise(wp / 3.0) * 0.6 + vnoise(wp / 0.7) * 0.4;
    vec3 wn = normalize(up + (vec3(vnoise(wp / 2.0 + 3.1), vnoise(wp / 2.0 + 7.7), 0.0) - 0.5) * 0.04 * (1.0 - smoothstep(50.0, 400.0, dist)));
    float fres = 0.04 + 0.96 * pow(1.0 - clamp(dot(V, wn), 0.0, 1.0), 5.0);
    vec3 deep = vec3(0.16, 0.39, 0.52) * (0.55 + 0.45 * max(dot(up, uSun), 0.0));
    vec3 skyc = mix(uHaze, vec3(0.55, 0.72, 0.9), 0.5);
    vec3 wc = mix(deep, skyc, fres);
    vec3 R = reflect(-V, wn);
    wc += vec3(1.0, 0.95, 0.85) * pow(max(dot(R, uSun), 0.0), 180.0) * 1.2;
    wc *= 0.97 + wr * 0.06;
    col = mix(col, wc, water);
  }

  // ---- aerial perspective ----
  float fog = 1.0 - exp(-dist * uFogDensity);
  col = mix(col, uHaze, clamp(fog, 0.0, 1.0));
  gl_FragColor = vec4(col, 1.0);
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
