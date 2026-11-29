'use strict';
(() => {
/* ================= constants ================= */
const R = 1737400, N = 65, P_IMG = 384, G = 129, IMGL = 6, MAXL = 22;
const QP = Math.PI / 4, QR = Math.PI / 2 * R;
const FACES = [
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
  [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
  [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
  [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
];
const EYE = 0.02;            // lens height above the touched surface (m)
const MAX_ALT = 60e6;

/* ================= vector helpers (double) ================= */
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.sqrt(dot(a, a));
const scl = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const nrm = (a) => scl(a, 1 / len(a));
const crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function dirST(f, s, t) {
  const F = FACES[f], a = Math.tan(s * QP), b = Math.tan(t * QP);
  return nrm([F[0][0] + a * F[1][0] + b * F[2][0], F[0][1] + a * F[1][1] + b * F[2][1], F[0][2] + a * F[1][2] + b * F[2][2]]);
}
function faceOf(d) {
  let best = 0, bv = -2;
  for (let f = 0; f < 6; f++) { const v = dot(FACES[f][0], d); if (v > bv) { bv = v; best = f; } }
  const F = FACES[best];
  const s = Math.atan(dot(F[1], d) / bv) / QP, t = Math.atan(dot(F[2], d) / bv) / QP;
  return [best, s, t];
}
const latlonDir = (lat, lon) => { const a = lat * Math.PI / 180, b = lon * Math.PI / 180; return [Math.cos(a) * Math.cos(b), Math.cos(a) * Math.sin(b), Math.sin(a)]; };

/* ================= DOM ================= */
const $ = (id) => document.getElementById(id);
const canvas = $('gl');
const lab = $('labels');
const lctx = lab.getContext('2d');
/* ================= performance options (each optimisation can be switched off again for A/B tests) ================= */
let LS = null; try { LS = window.localStorage; } catch (e) { LS = null; }
const lsGet = (k) => { try { return LS && LS.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { if (LS) { if (v == null) LS.removeItem(k); else LS.setItem(k, v); } } catch (e) {} };
const QS = new URLSearchParams(location.search);
const LEGACY_CTX = QS.has('legacy') || lsGet('moon.legacy') === '1';   // original context: antialiased canvas, no own render target
const OPT_NAMES = ['demand', 'shCull', 'shCache', 'earlyZ', 'skipUnlit', 'octStart', 'texNoise', 'decim', 'horizon'];
const OPT = {}; for (const k of OPT_NAMES) OPT[k] = LEGACY_CTX ? 0 : 1;
const TUNE = { noiseK: 6, quad: 8.0, err: 2.0 };
const gl = canvas.getContext('webgl2', LEGACY_CTX
  ? { antialias: true, alpha: false, powerPreference: 'high-performance' }
  : { antialias: false, alpha: true, premultipliedAlpha: false, depth: false, stencil: false, powerPreference: 'high-performance' });
if (!gl) { $('nogl').hidden = false; return; }
const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
const maxAniso = aniso ? Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) : 0;

/* ================= shaders ================= */
/* The terrain program is compiled per optimisation combination (compile-time #defines), so the optimised variant carries no
   run-time branching for switches that are off, and every optimisation can be turned off again for A/B measurements. */
const NOISE_GLSL = `
uvec3 pcg3(uvec3 v){
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float hi(vec3 c, uint salt){ uvec3 h = pcg3(uvec3(ivec3(c)) + uvec3(salt, salt * 7u, salt * 13u)); return float(h.x) * (1.0 / 4294967296.0); }
vec3 hi3(vec3 c, uint salt){ uvec3 h = pcg3(uvec3(ivec3(c)) + uvec3(salt, salt * 7u, salt * 13u)); return vec3(h) * (1.0 / 4294967296.0); }
// periodic value noise with analytic gradient; returns (value, grad)
vec4 vn(vec3 x, float per){
  vec3 i = floor(x); vec3 f = x - i;
  vec3 u = f*f*f*(f*(f*6.0-15.0)+10.0); vec3 du = 30.0*f*f*(f*(f-2.0)+1.0);
  vec3 i0 = mod(i, per), i1 = mod(i + 1.0, per);
  float a=hi(i0,1u), b=hi(vec3(i1.x,i0.y,i0.z),1u), c=hi(vec3(i0.x,i1.y,i0.z),1u), d=hi(vec3(i1.x,i1.y,i0.z),1u);
  float e=hi(vec3(i0.x,i0.y,i1.z),1u), f2=hi(vec3(i1.x,i0.y,i1.z),1u), g=hi(vec3(i0.x,i1.y,i1.z),1u), h=hi(i1,1u);
  float k0=a, k1=b-a, k2=c-a, k3=e-a, k4=a-b-c+d, k5=a-c-e+g, k6=a-b-e+f2, k7=-a+b+c-d+e-f2-g+h;
  float v = k0 + k1*u.x + k2*u.y + k3*u.z + k4*u.x*u.y + k5*u.y*u.z + k6*u.z*u.x + k7*u.x*u.y*u.z;
  vec3 gr = du * vec3(k1 + k4*u.y + k6*u.z + k7*u.y*u.z, k2 + k5*u.z + k4*u.x + k7*u.z*u.x, k3 + k6*u.x + k5*u.y + k7*u.x*u.y);
  return vec4(v*2.0-1.0, gr*2.0);
}`;

// signed axis permutations (exact lattice symmetries): each octave reads the shared noise volume in a different orientation
const OCT_MATS = (() => {
  const P = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [0, 2, 1], [2, 1, 0], [1, 0, 2]], out = [];
  for (let k = 0; k < 8; k++) {
    const p = P[k % 6], s = [(k * 5 + 3) & 1 ? -1 : 1, (k * 5 + 3) & 2 ? -1 : 1, (k * 5 + 3) & 4 ? -1 : 1];
    const m = new Array(9).fill(0);                        // column-major; row i has its entry in column p[i]
    for (let i = 0; i < 3; i++) m[p[i] * 3 + i] = s[i];
    out.push('mat3(' + m.map(v => v.toFixed(1)).join(',') + ')');
  }
  return 'const mat3 OM[8] = mat3[8](' + out.join(',') + ');';
})();

function terVS(z) {
  return `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aMorph;
layout(location=2) in vec4 aN;
layout(location=3) in vec4 aMN;
layout(location=4) in vec2 aUV;
uniform mat4 uVP; uniform vec3 uOff; uniform vec2 uMorph; uniform vec4 uUVx; uniform float uLogCh;
uniform vec4 uUVxP;
out vec3 vN; out vec2 vTUV; out vec2 vTUVP; out vec3 vRel; out vec3 vLoc; out float vM;
${z ? '' : 'out float vDepth;'}
void main(){
  vec3 p0 = aPos + uOff;
  float m = clamp((length(p0) - uMorph.x) * uMorph.y, 0.0, 1.0);
  vM = m;
  vTUVP = uUVxP.zw + aUV * uUVxP.xy;
  vec3 lp = mix(aPos, aMorph, m);
  vec3 p = lp + uOff;
  vN = mix(aN.xyz, aMN.xyz, m);
  vTUV = uUVx.zw + aUV * uUVx.xy;
  vRel = p; vLoc = lp;
  gl_Position = uVP * vec4(p, 1.0);
${z
    // the same logarithmic depth as the fragment path, but computed per vertex: the fragment shader then no longer writes depth,
    // so the GPU can reject hidden fragments before running it (early-Z)
    ? '  gl_Position.z = (2.0 * log2(1.0 + max(gl_Position.w, 0.0)) * uLogCh - 1.0) * gl_Position.w;'
    : '  vDepth = 1.0 + gl_Position.w;'}
}`;
}

function terFS(f) {
  return `#version 300 es
precision highp float; precision highp int;
${f.z ? '' : '#define LOGZ'}
${f.sk ? '#define F_SK' : ''}
${f.oc ? '#define F_OC' : ''}
${f.tx ? '#define F_TX' : ''}
in vec3 vN; in vec2 vTUV; in vec2 vTUVP; in vec3 vRel; in vec3 vLoc; in float vM;
#ifdef LOGZ
in float vDepth;
#endif
uniform sampler2D uTex; uniform sampler2D uTexP; uniform vec3 uL; uniform float uLogCh; uniform float uExpo;
uniform int uDbg; uniform float uTexM; uniform vec3 uNO; uniform vec3 uNO2; uniform float uDetail; uniform vec3 uEye;
uniform float uSpacing; uniform float uNoiseK;
uniform highp sampler3D uNoise;
uniform highp sampler2DShadow uSh0; uniform highp sampler2DShadow uSh1;
uniform mat4 uLVP0; uniform mat4 uLVP1; uniform vec3 uShP; uniform vec2 uShB; // x: on(0..1), y: texel0 (m), z: texel1 (m)
out vec4 o;
vec2 shTap(highp sampler2DShadow s, mat4 M, vec3 p, float b){
  vec4 q = M * vec4(p, 1.0);
  vec3 c = q.xyz * 0.5 + 0.5;
  float e = min(min(c.x, 1.0 - c.x), min(c.y, 1.0 - c.y));
  if (e <= 0.0 || c.z > 1.0) return vec2(1.0, 0.0);
  float t = 1.0 / 2048.0;
  float v = texture(s, vec3(c.xy + vec2(-0.6, -0.6) * t, c.z - b)) + texture(s, vec3(c.xy + vec2(0.6, -0.6) * t, c.z - b))
          + texture(s, vec3(c.xy + vec2(-0.6, 0.6) * t, c.z - b)) + texture(s, vec3(c.xy + vec2(0.6, 0.6) * t, c.z - b));
  return vec2(v * 0.25, smoothstep(0.0, 0.15, e));
}
float shadowAt(vec3 p, vec3 n){
  if (uShP.x <= 0.0) return 1.0;
  float nl = clamp(dot(n, uL), 0.05, 1.0);
  float k = clamp(1.0 + 2.5 * sqrt(1.0 - nl * nl) / nl, 1.0, 14.0);   // slope-scaled receiver bias
  vec2 a = shTap(uSh0, uLVP0, p + n * uShP.y * (1.0 + 1.5 * (1.0 - nl)) * 2.0, uShB.x * k);
  float s;
  if (a.y >= 1.0) s = a.x;
  else {
    vec2 b = shTap(uSh1, uLVP1, p + n * uShP.z * (1.0 + 1.5 * (1.0 - nl)) * 2.0, uShB.y * k);
    float s1 = mix(1.0, b.x, b.y);
    s = mix(s1, a.x, a.y);
  }
  return mix(1.0, s, uShP.x);
}
${NOISE_GLSL}
${OCT_MATS}
#ifdef F_TX
// the same value noise, pre-baked (value + gradient) into a tiling 128^3 volume: one filtered fetch per octave instead of 8 hashes
vec4 vnT(vec3 x, float lam, int k){
  mat3 m = OM[k & 7];
  vec3 xc = m * (x / lam) + float(k) * vec3(5.0, 3.0, 7.0);
  vec4 s = textureLod(uNoise, fract(xc * (1.0 / 16.0)), 0.0);
  return vec4(s.x * 2.0 - 1.0, transpose(m) * ((s.yzw - 0.5) * 8.0));
}
#endif
// pebbles: nearest feature point in a periodic cell grid
#ifdef F_TX
// a feature's radius is < 0.48 cells, so only the 2 cells per axis nearest to the point can contribute (8 instead of 27; exact)
vec4 peb(vec3 x, float per, float dens){
  vec3 i = floor(x); vec3 f = x - i; float best = 9.0; vec3 bv = vec3(0); float bs = 0.0;
  vec3 lo = vec3(f.x < 0.5 ? -1.0 : 0.0, f.y < 0.5 ? -1.0 : 0.0, f.z < 0.5 ? -1.0 : 0.0);
  for(int z=0; z<2; z++) for(int y=0; y<2; y++) for(int xx=0; xx<2; xx++){
    vec3 c = lo + vec3(float(xx), float(y), float(z));
    vec3 id = mod(i + c, per);
    vec3 r3 = hi3(id, 5u);
    if (r3.x > dens) continue;
    vec3 pt = c + hi3(id, 9u) - f;
    float rad = 0.18 + 0.3 * r3.y;
    float d = length(pt) / rad;
    if (d < best) { best = d; bv = -pt / rad; bs = r3.z; }
  }
  return vec4(bv, best < 1.0 ? (1.0 - best) * (0.6 + bs) : 0.0);
}
#else
vec4 peb(vec3 x, float per, float dens){
  vec3 i = floor(x); vec3 f = x - i; float best = 9.0; vec3 bv = vec3(0); float bs = 0.0;
  for(int z=-1; z<=1; z++) for(int y=-1; y<=1; y++) for(int xx=-1; xx<=1; xx++){
    vec3 c = vec3(float(xx), float(y), float(z));
    vec3 id = mod(i + c, per);
    vec3 r3 = hi3(id, 5u);
    if (r3.x > dens) continue;
    vec3 pt = c + hi3(id, 9u) - f;
    float rad = 0.18 + 0.3 * r3.y;
    float d = length(pt) / rad;
    if (d < best) { best = d; bv = -pt / rad; bs = r3.z; }
  }
  return vec4(bv, best < 1.0 ? (1.0 - best) * (0.6 + bs) : 0.0);
}
#endif
float bil(sampler2D t, vec2 uv, int lod){
  vec2 ts = vec2(textureSize(t, lod));
  vec2 p = uv * ts - 0.5; vec2 i = floor(p); vec2 f = p - i;
  ivec2 a = ivec2(clamp(i, vec2(0.0), ts - 1.0)), b = ivec2(clamp(i + 1.0, vec2(0.0), ts - 1.0));
  float v00 = texelFetch(t, a, lod).r, v10 = texelFetch(t, ivec2(b.x, a.y), lod).r;
  float v01 = texelFetch(t, ivec2(a.x, b.y), lod).r, v11 = texelFetch(t, b, lod).r;
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}
void main(){
#ifdef LOGZ
  gl_FragDepth = log2(vDepth) * uLogCh;
#endif
  const float P = 384.0;
  vec2 tuv = (0.5 + vTUV * (P - 1.0)) / P;
  float fpm = length(fwidth(vLoc)) + 1e-7;            // metres per pixel
  float mag = log2(111.0 / fpm);                      // magnification beyond the real data
  int blod = int(clamp(floor(log2(1800.0 / uTexM) + 0.5), 0.0, 8.0));
  float a, ab;
  if (mag > 3.0) { a = bil(uTex, tuv, 0); ab = bil(uTex, tuv, blod); }   // full-precision filtering when hugely magnified
  else { a = texture(uTex, tuv).r; ab = textureLod(uTex, tuv, float(blod)).r; }
  if (vM > 0.0) a = mix(a, texture(uTexP, (0.5 + vTUVP * (P - 1.0)) / P).r, vM);
  a = mix(a, ab, 0.78 * smoothstep(1.0, 4.5, mag));
  vec3 n0 = normalize(vN);
  vec3 n = n0;
  float alb = pow(a, 2.2);
  bool sOn = (uDbg & 1) == 0;
  float shv = 1.0;
  bool skipD = false;
#ifdef F_SK
  // decide the lighting first: a pixel that cannot receive sun light does not need the (expensive) detail normal
  float mu00 = dot(n0, uL);
  if (mu00 > -0.5 && sOn) shv = shadowAt(vRel, n0);
  skipD = (mu00 <= -0.5) || (shv < 0.015);
#endif
  if (uDetail > 0.5 && (uDbg & 2) == 0 && !skipD) {
    vec3 q = uNO + vLoc;          // period 4096 m domain
    vec3 q2 = uNO2 + vLoc;        // period 64 m domain (high precision for fine detail)
    float fp = fpm;
    vec3 g = vec3(0); float av = 0.0;
    float lamMax = min(128.0, fp * 4000.0);
    float lamTop = 1e9;
#ifdef F_OC
    lamTop = uSpacing * uNoiseK;   // octaves coarser than the mesh spacing are already in the geometry
#endif
    float lam = 128.0;
    for (int k = 0; k < 22; k++) {
      if (lam < fp * 4.0) break;
      if (lam <= lamMax && lam <= lamTop && (uDbg & 16) == 0) {
        float w = smoothstep(fp * 4.0, fp * 12.0, lam);
#ifdef F_TX
        vec4 v = vnT(lam < 0.5 ? q2 : q, lam, k);
#else
        vec4 v = lam < 0.5 ? vn(q2 / lam, 64.0 / lam) : vn(q / lam, 4096.0 / lam);
#endif
        float amp = lam < 0.05 ? 0.04 : 0.032;
        g += w * amp * v.yzw;
        av += w * amp * v.x;
      }
      lam *= 0.5;
    }
    // pebbles and grains at four scales
    float pl = 0.25;
    for (int k = 0; k < 4; k++) {
      float w = smoothstep(fp * 3.0, fp * 9.0, pl);
      if (w > 0.0 && (uDbg & 8) == 0) {
        vec4 pb = pl < 0.5 ? peb(q2 / pl, 64.0 / pl, k < 2 ? 0.22 : 0.4) : peb(q / pl, 4096.0 / pl, 0.22);
        g += w * pb.xyz * pb.w * (k < 2 ? 0.9 : 0.6);
        av += w * pb.w * (k < 2 ? 0.25 : 0.15) * (fract(pb.w * 7.3) - 0.3);
      }
      pl *= 0.25;
    }
    g -= n * dot(g, n);
    n = normalize(n - g);
    alb *= clamp(1.0 + av * 1.2, 0.4, 1.8);
  }
  float mu0 = max(dot(n, uL), 0.0);
  vec3 V = normalize(-vRel);
  float mu = max(dot(n, V), 0.0);
  float ll = 0.72 * 2.0 * mu0 / (mu0 + mu + 1e-3) + 0.28 * mu0;
  if (mu0 > 0.0 && sOn) {
#ifdef F_SK
    ll *= shv;
#else
    ll *= shadowAt(vRel, n0);
#endif
  }
  if ((uDbg & 4) != 0) alb = 0.2;
  vec3 up = normalize(uNO * 0.0 + vRel + uEye);
  float fill = 0.085 * (0.5 + 0.5 * dot(n, up));
  vec3 col = alb * vec3(1.0, 0.972, 0.935) * (ll * uExpo + fill);
  col = (col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14);
  float dz = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  o = vec4(pow(clamp(col, 0.0, 1.0), vec3(1.0 / 2.2)) + (dz - 0.5) / 255.0, 1.0);
}`;
}

const NOISE_GEN_VS = `#version 300 es
void main(){ vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); gl_Position = vec4(p, 0.0, 1.0); }`;
const NOISE_GEN_FS = `#version 300 es
precision highp float; precision highp int;
uniform float uZ; out vec4 o;
${NOISE_GLSL}
void main(){
  // texel centres of a 128^3 volume covering 16 lattice cells (8 texels per cell); value in .x, gradient (cell units) in .yzw
  vec3 x = vec3(gl_FragCoord.xy, uZ + 0.5) / 8.0;
  vec4 v = vn(x, 16.0);
  o = vec4(v.x * 0.5 + 0.5, v.yzw / 8.0 + 0.5);
}`;
const STAR_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aD; layout(location=1) in vec2 aM;
uniform mat4 uVP; uniform float uScale;
out vec3 vC; out float vA;
vec3 bv(float c){ c = clamp(c, -0.4, 2.0);
  float t = 4600.0 * (1.0 / (0.92 * c + 1.7) + 1.0 / (0.92 * c + 0.62));
  vec3 col;
  col.r = t < 6600.0 ? 1.0 : clamp(1.29 * pow(t / 100.0 - 60.0, -0.133), 0.0, 1.0);
  col.g = t < 6600.0 ? clamp(0.39 * log(t / 100.0) - 0.63, 0.0, 1.0) : clamp(1.13 * pow(t / 100.0 - 60.0, -0.0755), 0.0, 1.0);
  col.b = t >= 6600.0 ? 1.0 : (t < 1900.0 ? 0.0 : clamp(0.54 * log(t / 100.0 - 10.0) - 1.19, 0.0, 1.0));
  return mix(vec3(1.0), col, 0.75); }
void main(){
  vec4 p = uVP * vec4(aD, 0.0);
  gl_Position = vec4(p.xy, p.w * 0.99999, p.w);
  float m = aM.x;
  float flux = pow(10.0, -0.4 * (m - 1.0));
  gl_PointSize = clamp(1.6 + sqrt(flux) * 2.6, 1.4, 7.0) * uScale;
  vA = clamp(flux * 1.6, 0.05, 1.0);
  vC = bv(aM.y);
}`;
const STAR_FS = `#version 300 es
precision mediump float;
in vec3 vC; in float vA; out vec4 o;
void main(){ vec2 c = gl_PointCoord * 2.0 - 1.0; float r = dot(c, c); float g = exp(-r * 4.0) * vA; o = vec4(vC * g, 1.0); }`;

const SH_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aMorph;
uniform mat4 uLVP; uniform vec3 uOff; uniform vec2 uMorph;
void main(){ vec3 p0 = aPos + uOff; float m = clamp((length(p0) - uMorph.x) * uMorph.y, 0.0, 1.0);
  gl_Position = uLVP * vec4(mix(aPos, aMorph, m) + uOff, 1.0); }`;
const SH_FS = `#version 300 es
precision mediump float; void main(){}`;
function prog(vs, fs) {
  const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const nm = gl.getActiveUniform(p, i).name; u[nm] = gl.getUniformLocation(p, nm); }
  return { p, u };
}
const terCache = new Map();
function terProg(f) {
  const key = (f.z ? 1 : 0) | (f.sk ? 2 : 0) | (f.oc ? 4 : 0) | (f.tx ? 8 : 0);
  let p = terCache.get(key);
  if (!p) { p = prog(terVS(f.z), terFS(f)); terCache.set(key, p); }
  return p;
}
const useRT = !LEGACY_CTX;
const curTer = () => terProg({ z: useRT && !!OPT.earlyZ, sk: !!OPT.skipUnlit, oc: !!OPT.octStart, tx: !!OPT.texNoise });
const STAR = prog(STAR_VS, STAR_FS);
const SHP = prog(SH_VS, SH_FS);

/* own multisampled render target (colour + 32-bit float depth), resolved to the canvas */
const MSAA = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
const rt = { fbo: null, col: null, dep: null, w: 0, h: 0 };
function ensureRT() {
  if (!useRT || (rt.fbo && rt.w === W && rt.h === H)) return;
  if (rt.fbo) { gl.deleteFramebuffer(rt.fbo); gl.deleteRenderbuffer(rt.col); gl.deleteRenderbuffer(rt.dep); }
  rt.fbo = gl.createFramebuffer(); rt.col = gl.createRenderbuffer(); rt.dep = gl.createRenderbuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo);
  gl.bindRenderbuffer(gl.RENDERBUFFER, rt.col); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, MSAA, gl.RGBA8, W, H);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rt.col);
  gl.bindRenderbuffer(gl.RENDERBUFFER, rt.dep); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, MSAA, gl.DEPTH_COMPONENT32F, W, H);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rt.dep);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  rt.w = W; rt.h = H;
}

/* tiling 3D noise volume (value + gradient), baked once on the GPU */
let noiseTex = null;
function ensureNoise() {
  if (noiseTex) return noiseTex;
  const P = prog(NOISE_GEN_VS, NOISE_GEN_FS);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, tex);
  gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 128, 128, 128);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.REPEAT);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, 128, 128);
  gl.useProgram(P.p);
  gl.disable(gl.DEPTH_TEST);
  for (let z = 0; z < 128; z++) {
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, z);
    gl.uniform1f(P.u.uZ, z);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fbo);
  noiseTex = tex;
  return tex;
}

const SHRES = 2048;
const shadow = [0, 1].map(() => {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, SHRES, SHRES);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, M: new Float32Array(16), texel: 1, lx: [1, 0, 0], ly: [0, 1, 0], c: [0, 0, 0], r: 1, D: 1 };
});
function lightMatrix(sh, r) {
  // ortho light-space matrix centred (texel-snapped) under the camera, camera-relative coords
  const L = lightDir;
  let lx = crs(L, cam.u); if (len(lx) < 1e-6) lx = crs(L, [1, 0, 0]); lx = nrm(lx);
  const ly = crs(L, lx);
  const g = scl(cam.u, -(cam.h + EYE));                 // eye -> ground point
  const gw = add(cam.eye, g);
  const texel = 2 * r / SHRES;
  const cx = dot(gw, lx), cy = dot(gw, ly);
  const dx = Math.floor(cx / texel) * texel - cx, dy = Math.floor(cy / texel) * texel - cy;
  const c = add(g, add(scl(lx, dx), scl(ly, dy)));
  const D = Math.max(4 * r, 1500);
  sh.bias = texel * 1.2 / (2 * D);
  const M = sh.M;
  // column-major: x' = (lx.(p-c))/r, y' = (ly.(p-c))/r, z' = -(L.(p-c))/D
  M[0] = lx[0] / r; M[4] = lx[1] / r; M[8] = lx[2] / r; M[12] = -dot(lx, c) / r;
  M[1] = ly[0] / r; M[5] = ly[1] / r; M[9] = ly[2] / r; M[13] = -dot(ly, c) / r;
  M[2] = -L[0] / D; M[6] = -L[1] / D; M[10] = -L[2] / D; M[14] = dot(L, c) / D;
  M[3] = 0; M[7] = 0; M[11] = 0; M[15] = 1;
  sh.texel = texel; sh.lx = lx; sh.ly = ly; sh.c = c; sh.r = r; sh.D = D;
}
/* does a tile's bounding sphere touch the light-space box of a shadow map? (tiles outside cannot change the map) */
function shHit(sh, t, eye) {
  const bs = t.bs, c = bs[0], r = bs[1];
  const dx = c[0] - eye[0] - sh.c[0], dy = c[1] - eye[1] - sh.c[1], dz = c[2] - eye[2] - sh.c[2];
  const q = sh.r + r;
  return Math.abs(sh.lx[0] * dx + sh.lx[1] * dy + sh.lx[2] * dz) <= q &&
         Math.abs(sh.ly[0] * dx + sh.ly[1] * dy + sh.ly[2] * dz) <= q &&
         Math.abs(lightDir[0] * dx + lightDir[1] * dy + lightDir[2] * dz) <= sh.D + r;
}
// a caster tile needs no more vertices than the shadow map has texels
function shadowStride(t, texel) {
  const sp = t.sizeM / (N - 1);
  let i = 0; while (i < 6 && STR[i + 1] * sp <= texel * 0.5) i++;
  return i;
}
const shLists = [[], []], shStr = [[], []];
const shCache = { valid: false, M: [new Float32Array(16), new Float32Array(16)], lists: [[], []], str: [[], []] };
const eqArr = (a, b) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
function renderShadows(on) {
  stat.shTiles = 0; stat.shCulled = 0; stat.shSkip = 0;
  if (on <= 0) { shCache.valid = false; return; }
  const r0 = clamp(cam.h * 6 + 5, 5, 6000);
  lightMatrix(shadow[0], r0);
  lightMatrix(shadow[1], r0 * 10);
  const eye = cam.eye;
  for (let m = 0; m < 2; m++) {
    const sh = shadow[m], lst = shLists[m], st = shStr[m];
    lst.length = 0; st.length = 0;
    for (const t of drawList) {
      if (t.L < 5) continue;
      if (OPT.shCull && !shHit(sh, t, eye)) { stat.shCulled++; continue; }
      lst.push(t); st.push(OPT.decim ? shadowStride(t, sh.texel) : 0);
    }
  }
  // nothing changed since the maps were last drawn (camera moved less than a texel, same casters)? keep them
  if (OPT.shCache && !perf.noCache && shCache.valid &&
      eqArr(shadow[0].M, shCache.M[0]) && eqArr(shadow[1].M, shCache.M[1]) &&
      eqArr(shLists[0], shCache.lists[0]) && eqArr(shLists[1], shCache.lists[1]) &&
      eqArr(shStr[0], shCache.str[0]) && eqArr(shStr[1], shCache.str[1])) { stat.shSkip = 1; return; }
  gl.useProgram(SHP.p);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.clearDepth(1);
  gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(2.5, 6.0);
  gl.colorMask(false, false, false, false);
  for (let m = 0; m < 2; m++) {
    const sh = shadow[m], lst = shLists[m], st = shStr[m];
    gl.bindFramebuffer(gl.FRAMEBUFFER, sh.fbo);
    gl.viewport(0, 0, SHRES, SHRES);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(SHP.u.uLVP, false, sh.M);
    for (let k = 0; k < lst.length; k++) {
      const t = lst[k];
      gl.uniform3f(SHP.u.uOff, t.c[0] - eye[0], t.c[1] - eye[1], t.c[2] - eye[2]);
      if (t.L === 0) gl.uniform2f(SHP.u.uMorph, 1e12, 1);
      else { const end = splitK * t.sizeM * 2 * 0.92, stt = end * 0.62; gl.uniform2f(SHP.u.uMorph, stt, 1 / (end - stt)); }
      gl.bindVertexArray(t.vao);
      const iv = IDXV[st[k]][st[k]];
      gl.drawElements(gl.TRIANGLES, iv.count, gl.UNSIGNED_SHORT, iv.off);
      stat.calls++; stat.tris += iv.count / 3; stat.shTiles++;
    }
  }
  gl.bindVertexArray(null);
  gl.colorMask(true, true, true, true);
  gl.disable(gl.POLYGON_OFFSET_FILL);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  shCache.M[0].set(shadow[0].M); shCache.M[1].set(shadow[1].M);
  for (let m = 0; m < 2; m++) { shCache.lists[m] = shLists[m].slice(); shCache.str[m] = shStr[m].slice(); }
  shCache.valid = true;
}

/* shared index buffer: the full grid plus a family of decimated grids (stride sx x sy, powers of two up to 64).
   Skirts follow the same stride. Variant [0][0] is the original mesh, in the original order. */
const STR = [1, 2, 4, 8, 16, 32, 64];
const IDX = (() => {
  const all = [], tab = STR.map(() => []);
  const gi = (e, k) => e === 0 ? k : e === 1 ? (N - 1) * N + k : e === 2 ? k * N : k * N + N - 1;
  const order = [[0, 0]];
  for (let iy = 0; iy < 7; iy++) for (let ix = 0; ix < 7; ix++) if (ix || iy) order.push([ix, iy]);
  for (const [ix, iy] of order) {
    const sx = STR[ix], sy = STR[iy], start = all.length;
    for (let j = 0; j < N - 1; j += sy) for (let i = 0; i < N - 1; i += sx) {
      const p = j * N + i, b = p + sx, c = p + sy * N, d = c + sx;
      all.push(p, c, b, b, c, d);
    }
    for (let e = 0; e < 4; e++) {
      const st = e < 2 ? sx : sy;
      for (let k = 0; k < N - 1; k += st) {
        const g0 = gi(e, k), g1 = gi(e, k + st), s0 = N * N + e * N + k, s1 = s0 + st;
        all.push(g0, s0, g1, g1, s0, s1);
      }
    }
    tab[ix][iy] = { off: start * 2, count: all.length - start };
  }
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(all), gl.STATIC_DRAW);
  return { buf, tab, count: tab[0][0].count };
})();
const IDXV = IDX.tab;

/* ================= workers ================= */
const NW = clamp((navigator.hardwareConcurrency || 4) - 1, 2, 4);
const workers = [];
const pending = new Map();
let jobId = 1;
for (let i = 0; i < NW; i++) {
  const w = new Worker('js/worker.js');
  w.busy = 0;
  w.onmessage = (e) => {
    const m = e.data, cb = pending.get(m.id); pending.delete(m.id); w.busy--;
    if (cb) { if (m.type === 'err') { console.error(m.msg); cb.rej(new Error(m.msg)); } else cb.res(m); }
  };
  workers.push(w);
}
function work(msg, transfer) {
  return new Promise((res, rej) => {
    let w = workers[0]; for (const x of workers) if (x.busy < w.busy) w = x;
    w.busy++; msg.id = jobId++; pending.set(msg.id, { res, rej }); w.postMessage(msg, transfer || []);
  });
}

/* ================= bundles ================= */
const bundles = new Map();      // name -> Promise<{bytes, idx}>
let bundleBytes = 0;
function cellOf(L, f, x, y) {
  if (L === 0) return ['base', f, 0];
  if (L === 1) return ['base', f, 1 + x + 2 * y];
  if (L === 2) return [`l2/${f}`, x, 3 - y];
  if (L <= 4) {
    const s = L - 1, X = x >> s, Y = y >> s, n = `a/${f}_${X}_${Y}`;
    if (L === 4) return [n, x - (X << 3), 7 - (y - (Y << 3))];
    return [n, 8 + x - (X << 2), 3 - (y - (Y << 2))];
  }
  return [`${L === 5 ? 'b' : 'c'}/${f}_${x >> 3}_${y >> 3}`, x & 7, 7 - (y & 7)];
}
const MAP_ID = '282e3f7a4ee92cbbf2d269ec6f5b6305';
const mapReady = fetch('/_blob/' + MAP_ID).then(r => r.ok ? r.json() : {}).catch(() => ({}));
let fetchesInFlight = 0;
const fetchQueue = [];
function getBundle(name) {
  let p = bundles.get(name);
  if (p) { p.t = performance.now(); return p; }
  p = new Promise((res, rej) => fetchQueue.push({ name, res, rej }));
  p.t = performance.now();
  bundles.set(name, p);
  pumpFetch();
  return p;
}
function pumpFetch() {
  while (fetchesInFlight < 6 && fetchQueue.length) {
    const q = fetchQueue.shift();
    fetchesInFlight++;
    const get = (ext) => mapReady.then(m => { const k = `t/${q.name}.${ext}`; return fetch(m[k] || k); }).then(r => { if (!r.ok) throw new Error(r.status + ' ' + q.name); return ext === 'webp' ? r.blob() : r.arrayBuffer(); });
    Promise.all([get('webp'), get('png').then(ab => work({ type: 'png', bytes: ab }, [ab]))]).then(([blob, png]) => {
      const size = blob.size + png.data.length;
      bundleBytes += size;
      q.res({ blob, dem: png.data, dw: png.w, size, atlas: null, used: 0 });
    }).catch(e => { bundles.delete(q.name); q.rej(e); }).finally(() => { fetchesInFlight--; pumpFetch(); });
  }
}
const openAtlases = new Set();
function atlasOf(b) {
  b.used = performance.now();
  if (!b.atlas) {
    b.atlas = createImageBitmap(b.blob);
    openAtlases.add(b);
    if (openAtlases.size > 8) {
      const old = [...openAtlases].sort((p, q) => p.used - q.used).filter(x => x !== b && performance.now() - x.used > 4000);
      for (const x of old.slice(0, openAtlases.size - 8)) { const a = x.atlas; x.atlas = null; openAtlases.delete(x); a.then(bm => bm.close()); }
    }
  }
  return b.atlas;
}
function demOf(b, cx, cy) {
  const w = b.dw, src = b.dem, n = G * G, q = new Int32Array(n), out = new Float32Array(n);
  const r0 = cy * 2 * G, c0 = cx * G;
  for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
    const k = j * G + i;
    const z = (src[(r0 + j) * w + c0 + i] << 8) | src[(r0 + G + j) * w + c0 + i];
    const r = (z & 1) ? -((z + 1) >> 1) : (z >> 1);
    let pred;
    if (j === 0) pred = i === 0 ? 0 : q[k - 1];
    else if (i === 0) pred = q[k - G];
    else pred = q[k - 1] + q[k - G] - q[k - G - 1];
    q[k] = pred + r; out[k] = q[k];
  }
  return out;
}
function trimBundles() {
  if (bundleBytes < 160e6) return;
  const arr = [...bundles.entries()].filter(([k]) => k !== 'base').sort((a, b) => a[1].t - b[1].t);
  for (const [k, p] of arr) {
    if (bundleBytes < 110e6) break;
    p.then(b => { bundleBytes -= b.size; if (b.atlas) { openAtlases.delete(b); b.atlas.then(bm => bm.close()); b.atlas = null; } });
    bundles.delete(k);
  }
}

/* ================= tiles ================= */
let frameNo = 0;
let liveGeoms = 0;
let tileEpoch = 0;          // bumped whenever the set of loaded tiles (or the loader state) changes
class Tile {
  constructor(L, f, x, y, parent) {
    this.L = L; this.f = f; this.x = x; this.y = y; this.parent = parent;
    this.key = `${L}/${f}/${x}/${y}`;
    const size = 2 / (1 << L), s0 = -1 + x * size, t0 = -1 + y * size;
    this.s0 = s0; this.t0 = t0; this.sz = size;
    const cd = dirST(f, s0 + size / 2, t0 + size / 2);
    this.cdir = cd;
    this.c = scl(cd, R);
    let r = 0;
    for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0, 0.5], [1, 0.5], [0.5, 1]]) {
      r = Math.max(r, len(sub(scl(dirST(f, s0 + a * size, t0 + b * size), R), this.c)));
    }
    this.rr = r;
    { const P = (a, b) => scl(dirST(f, s0 + a * size, t0 + b * size), R);
      this.es = sub(P(1, 0.5), P(0, 0.5)); this.et = sub(P(0.5, 1), P(0.5, 0)); }   // edge vectors along the tile's two grid axes
    this.six = 0; this.siy = 0; this.errA = null; this.dd = 0; this._bsH0 = null; this._bsH1 = null;
    this.hmin = -9500; this.hmax = 11000;
    this.sizeM = QR / (1 << L);
    this.children = null;
    this.state = 0;          // 0 idle, 1 loading, 2 ready, -1 failed
    this.tex = null; this.dem = null; this.vao = null; this.vbo = null; this.H = null;
    this.seen = 0;
  }
  get bs() { // bounding sphere center & radius using height range (cached until the height range changes)
    if (this._bsH0 !== this.hmin || this._bsH1 !== this.hmax) {
      const mid = (this.hmin + this.hmax) / 2, half = (this.hmax - this.hmin) / 2;
      this._bs = [scl(this.cdir, R + mid), this.rr + half + 1]; this._bsH0 = this.hmin; this._bsH1 = this.hmax;
    }
    return this._bs;
  }
  /* largest deviation (m) of the full height grid from the grid decimated by strides STR[ix] x STR[iy] */
  strideErr(ix, iy) {
    const k = iy * 7 + ix;
    if (!this.errA) this.errA = new Float32Array(49).fill(-1);
    if (this.errA[k] >= 0) return this.errA[k];
    const sx = STR[ix], sy = STR[iy], Hh = this.H; let m = 0;
    for (let j = 0; j < N; j++) {
      const j0 = j - (j % sy), j1 = Math.min(N - 1, j0 + sy), fy = (j - j0) / sy;
      for (let i = 0; i < N; i++) {
        const i0 = i - (i % sx), i1 = Math.min(N - 1, i0 + sx), fx = (i - i0) / sx;
        const a = Hh[j0 * N + i0], b = Hh[j0 * N + i1], c = Hh[j1 * N + i0], d = Hh[j1 * N + i1];
        const v = fx + fy <= 1 ? a + (b - a) * fx + (c - a) * fy : d + (c - d) * (1 - fx) + (b - d) * (1 - fy);
        const e = Math.abs(Hh[j * N + i] - v); if (e > m) m = e;
      }
    }
    return (this.errA[k] = m);
  }
  anc6() { let t = this; while (t.L > IMGL) t = t.parent; return t; }
  async load() {
    this.state = 1;
    try {
      if (this.L <= IMGL) {
        const [name, cx, cy] = cellOf(this.L, this.f, this.x, this.y);
        const b = await getBundle(name);
        this.dem = demOf(b, cx, cy);
        const atlas = await atlasOf(b);
        this.bmp = await createImageBitmap(atlas, cx * P_IMG, cy * P_IMG, P_IMG, P_IMG);
      }
      const dOwn = this.L <= IMGL ? this : this.anc6();
      const dPar = this.L === 0 ? dOwn : (this.L <= IMGL ? this.parent : this.anc6());
      if (!dOwn.dem || !dPar.dem) throw new Error('dem not ready ' + this.key);
      const g = await work({ type: 'geom', L: this.L, f: this.f, x: this.x, y: this.y,
        dem: { L: dOwn.L, x: dOwn.x, y: dOwn.y, data: dOwn.dem }, demP: { L: dPar.L, x: dPar.x, y: dPar.y, data: dPar.dem } });
      if (this.dead) return;
      this.upload(g);
      this.state = 2; tileEpoch++;
    } catch (err) {
      console.warn(err);
      this.state = -1;
      setTimeout(() => { if (!this.dead) { this.state = 0; tileEpoch++; } }, 3000);
    }
  }
  upload(g) {
    if (this.bmp) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, this.bmp);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
      this.bmp.close(); this.bmp = null;
      this.tex = t;
    }
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, g.buf, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 44, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 44, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.SHORT, true, 44, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.SHORT, true, 44, 32);
    gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 2, gl.UNSIGNED_SHORT, true, 44, 40);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, IDX.buf);
    gl.bindVertexArray(null);
    this.vao = vao; this.vbo = vbo; this.H = g.H; this.hmin = g.hmin; this.hmax = g.hmax; this.c = g.center;
    liveGeoms++;
  }
  makeChildren() {
    if (this.children) return;
    const L = this.L + 1;
    this.children = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([i, j]) => new Tile(L, this.f, 2 * this.x + i, 2 * this.y + j, this));
    // children inherit a better height range guess
    for (const c of this.children) { c.hmin = this.hmin - 50; c.hmax = this.hmax + 50; }
  }
  childrenReady() { return this.children && this.children.every(c => c.state === 2); }
  freeChildren() {
    if (!this.children) return;
    for (const c of this.children) { c.freeChildren(); c.free(); }
    this.children = null;
  }
  free() {
    this.dead = true; tileEpoch++;
    if (this.vao) { gl.deleteVertexArray(this.vao); gl.deleteBuffer(this.vbo); liveGeoms--; }
    if (this.tex) gl.deleteTexture(this.tex);
    if (this.bmp) this.bmp.close();
    this.vao = this.vbo = this.tex = this.H = this.dem = null;
  }
  heightAt(s, t) { // bilinear in own grid
    const u = clamp((s - this.s0) / this.sz, 0, 1) * (N - 1), v = clamp(1 - (t - this.t0) / this.sz, 0, 1) * (N - 1);
    const i = Math.min(N - 2, Math.floor(u)), j = Math.min(N - 2, Math.floor(v)), fx = u - i, fy = v - j, H = this.H;
    const a = H[j * N + i], b = H[j * N + i + 1], c = H[(j + 1) * N + i], d = H[(j + 1) * N + i + 1];
    return (a + (b - a) * fx) + ((c + (d - c) * fx) - (a + (b - a) * fx)) * fy;
  }
}
const roots = [0, 1, 2, 3, 4, 5].map(f => new Tile(0, f, 0, 0, null));

/* ================= camera state ================= */
const cam = {
  u: [1, 0, 0],            // radial direction of the camera
  f: [0, 0, 1],            // heading (tangent)
  h: 4.6e6,                // altitude above local ground (m)
  pitchOff: 0,
  ground: 0,
  eye: [0, 0, 0],
};
let fovY = 60 * Math.PI / 180;
let paused = false, flying = null;
const keys = new Set();
let joy = [0, 0];
let lightDir = null;

function autoPitch(h) {
  const t = sstep(Math.log10(30), Math.log10(3e5), Math.log10(h + 1));
  return (-8 + (-90 + 8) * t) * Math.PI / 180;
}
function pitch() {
  const a = autoPitch(cam.h);
  return clamp(a + cam.pitchOff, -Math.PI / 2, 80 * Math.PI / 180);
}
function clampPitchOff() {
  const a = autoPitch(cam.h);
  cam.pitchOff = clamp(cam.pitchOff, -Math.PI / 2 - a, 80 * Math.PI / 180 - a);
}
function northOf(u) {
  let n = sub([0, 0, 1], scl(u, u[2]));
  if (len(n) < 1e-6) n = sub([1, 0, 0], scl(u, u[0]));
  return nrm(n);
}
function reorth() {
  cam.u = nrm(cam.u);
  cam.f = nrm(sub(cam.f, scl(cam.u, dot(cam.f, cam.u))));
}
function moveForward(ang) {
  const u = cam.u, f = cam.f, c = Math.cos(ang), s = Math.sin(ang);
  cam.u = add(scl(u, c), scl(f, s));
  cam.f = sub(scl(f, c), scl(u, s));
  reorth();
}
function moveRight(ang) {
  const r = crs(cam.f, cam.u);
  cam.u = add(scl(cam.u, Math.cos(ang)), scl(r, Math.sin(ang)));
  reorth();
}
function yaw(a) { // rotate heading about u
  const r = crs(cam.f, cam.u);
  cam.f = nrm(add(scl(cam.f, Math.cos(a)), scl(r, Math.sin(a))));
}
function resetView() { cam.pitchOff = 0; cam.f = northOf(cam.u); }

/* ================= ground query ================= */
function groundAt(d) {
  const [f, s, t] = faceOf(d);
  let tile = roots[f];
  if (tile.state !== 2) return null;
  while (tile.children && tile.childrenReady()) {
    const half = tile.sz / 2;
    const i = s >= tile.s0 + half ? 1 : 0, j = t >= tile.t0 + half ? 1 : 0;
    tile = tile.children[j * 2 + i];
  }
  return tile.heightAt(s, t);
}

/* ================= light ================= */
function updateLight(dt) {
  const u = cam.u;
  let east = crs([0, 0, 1], u);
  if (len(east) < 1e-6) east = crs([1, 0, 0], u);
  east = nrm(east);
  const t = sstep(Math.log10(2000), Math.log10(2.5e6), Math.log10(cam.h + 1));
  const el = (18 + (62 - 18) * t) * Math.PI / 180;
  const target = nrm(add(scl(east, -Math.cos(el)), scl(u, Math.sin(el))));   // sun in the west
  if (!lightDir) lightDir = target;
  else {
    const k = 1 - Math.exp(-dt * 4); lightDir = nrm(add(scl(lightDir, 1 - k), scl(target, k)));
    if (Math.abs(lightDir[0] - target[0]) + Math.abs(lightDir[1] - target[1]) + Math.abs(lightDir[2] - target[2]) < 5e-4) lightDir = target;   // settle (invisible: < 0.03 deg)
  }
  const mu0 = Math.sin(el);
  return 0.86 / Math.pow(0.72 * 2 * mu0 / (mu0 + 1) + 0.28 * mu0, 0.75);
}

/* ================= matrices ================= */
let W = 1, H = 1, DPR = 1;
function viewBasis() {
  const p = pitch();
  const fwd = add(scl(cam.f, Math.cos(p)), scl(cam.u, Math.sin(p)));
  const up = add(scl(cam.f, -Math.sin(p)), scl(cam.u, Math.cos(p)));
  const right = crs(fwd, up);
  return { fwd, up, right };
}
function makeVP(b) {
  const near = 0.004, far = 5e9;
  const fy = 1 / Math.tan(fovY / 2), asp = W / H;
  // view: rows right, up, -fwd
  const V = [b.right[0], b.up[0], -b.fwd[0], 0, b.right[1], b.up[1], -b.fwd[1], 0, b.right[2], b.up[2], -b.fwd[2], 0, 0, 0, 0, 1];
  const Pm = [fy / asp, 0, 0, 0, 0, fy, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0];
  const M = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += Pm[k * 4 + r] * V[c * 4 + k]; M[c * 4 + r] = s;
  }
  return M;
}
function planes(M) { // frustum planes from column-major VP
  const row = (i) => [M[i], M[4 + i], M[8 + i], M[12 + i]];
  const r0 = row(0), r1 = row(1), r3 = row(3);
  const pl = [];
  for (const [a, s] of [[r0, 1], [r0, -1], [r1, 1], [r1, -1]]) {
    const p = [r3[0] + s * a[0], r3[1] + s * a[1], r3[2] + s * a[2], r3[3] + s * a[3]];
    const l = Math.hypot(p[0], p[1], p[2]); pl.push(p.map(v => v / l));
  }
  return pl;
}

/* ================= traversal ================= */
let drawList = [], wantList = [];
let splitK = 2.2;
function visible(t, eye, hzA, Rh, pl) {
  const [c, r] = t.bs;
  const rel = sub(c, eye);
  for (const p of pl) if (p[0] * rel[0] + p[1] * rel[1] + p[2] * rel[2] + p[3] < -r) return false;
  // horizon: angle between tile centre dir and camera dir vs horizon angle + tile angular radius.
  // The far end of the sight line grazes the lowest possible terrain; the tile's own highest point (when known) replaces the global maximum.
  if (hzA !== null) {
    const ang = Math.acos(clamp(dot(t.cdir, cam.u), -1, 1));
    const hmx = OPT.horizon && t.state === 2 ? t.hmax + 50 : 11000;
    const hz = hzA + Math.acos(Math.min(1, Rh / (R + hmx)));
    if (ang - r / R > hz) return false;
  }
  return true;
}
function traverse(eye, pl) {
  drawList = []; wantList = [];
  const d = len(eye), Rh = R - 11000;
  const hzA = d > Rh ? Math.acos(Rh / d) : null;
  const visit = (t) => {
    t.seen = frameNo;
    if (!visible(t, eye, hzA, Rh, pl)) return;
    const [c, r] = t.bs;
    const dist = Math.max(0, len(sub(c, eye)) - r);
    t.dd = dist;
    const want = t.L < MAXL && dist < splitK * t.sizeM;
    if (want) {
      t.makeChildren();
      if (t.childrenReady()) { for (const ch of t.children) visit(ch); return; }
      for (const ch of t.children) if (ch.state === 0) wantList.push([ch, dist]);
    }
    drawList.push(t);
  };
  for (const r of roots) {
    if (r.state === 2) visit(r);
    else if (r.state === 0) wantList.push([r, 0]);
  }
}
let jobsInFlight = 0;
function dispatch() {
  wantList.sort((a, b) => a[0].L - b[0].L || a[1] - b[1]);
  for (const [t] of wantList) {
    if (jobsInFlight >= NW * 2 + 2) break;
    if (t.state !== 0) continue;
    if (t.L > 0 && t.L <= IMGL && !t.parent.dem) continue;
    jobsInFlight++;
    t.load().finally(() => { jobsInFlight--; tileEpoch++; });
  }
}
function evict() {
  if (frameNo % 30) return;
  const old = liveGeoms > 900 ? 20 : 240;
  const walk = (t) => {
    if (!t.children) return;
    if (frameNo - t.seen > old) { t.freeChildren(); return; }
    for (const c of t.children) walk(c);
  };
  for (const r of roots) walk(r);
  trimBundles();
}

/* ================= stars ================= */
let starVAO = null, starCount = 0;
fetch('data/stars.txt').then(r => r.text()).then(txt => {
  const bin = atob(txt.trim()), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const f = new Float32Array(u8.buffer), n = f.length / 5;
  starCount = n;
  starVAO = gl.createVertexArray(); gl.bindVertexArray(starVAO);
  const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, f, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
  gl.bindVertexArray(null);
});

/* ================= names ================= */
let feats = null;    // {name, ascii, lat, lon, d, type, dir}
let types = [];
fetch('data/names.json').then(r => r.json()).then(j => {
  types = j.types;
  feats = j.rows.map(r => ({ name: r[0], ascii: r[1], key: r[1].toLowerCase(), lat: r[2], lon: r[3], d: r[4], type: r[5], dir: latlonDir(r[2], r[3]) }));
  renderSuggestions();
});
const shortType = (i) => {
  const t = (types[i] || '').split(',')[0].trim();
  return t === 'Satellite Feature' ? 'Satellite crater' : t;
};

/* ================= labels ================= */
let showLabels = false;
function drawLabels(b) {
  lctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  lctx.clearRect(0, 0, W / DPR, H / DPR);
  if (!showLabels || !feats) return;
  const w = W / DPR, h = H / DPR, eye = cam.eye, fpx = (h / 2) / Math.tan(fovY / 2);
  const placed = [];
  const re = len(eye), rho = Math.min(R + cam.ground, R) - 1500;
  const hzAng = Math.acos(clamp(rho / re, -1, 1)) + Math.acos(clamp(rho / (rho + 3000), -1, 1));
  const cosHz = Math.cos(Math.min(Math.PI, hzAng));
  let count = 0;
  lctx.textAlign = 'center'; lctx.textBaseline = 'middle';
  for (const ft of feats) {
    if (count >= 70) break;
    if (dot(ft.dir, cam.u) < cosHz) continue;
    const p = scl(ft.dir, R);
    const rel = sub(p, eye);
    const z = dot(rel, b.fwd);
    if (z <= 1) continue;
    const dist = len(rel);
    const pd = ft.d * 1000 / dist * fpx;
    if (pd < 34 || pd > 2.6 * Math.max(w, h)) continue;
    const sx = w / 2 + dot(rel, b.right) / z * fpx, sy = h / 2 - dot(rel, b.up) / z * fpx;
    if (sx < -50 || sx > w + 50 || sy < -20 || sy > h + 20) continue;
    const big = ft.d > 300;
    const fs = big ? 15 : ft.d > 60 ? 14 : 13;
    lctx.font = `${big ? 'italic 500' : '500'} ${fs}px "EB Garamond", Georgia, serif`;
    const tw = lctx.measureText(ft.name).width + (big ? ft.name.length * 1.6 : 0);
    const rect = [sx - tw / 2 - 4, sy - fs / 2 - 3, sx + tw / 2 + 4, sy + fs / 2 + 3];
    let hit = false;
    for (const q of placed) if (rect[0] < q[2] && rect[2] > q[0] && rect[1] < q[3] && rect[3] > q[1]) { hit = true; break; }
    if (hit) continue;
    placed.push(rect); count++;
    const alpha = clamp((pd - 34) / 40, 0, 1) * clamp((2.6 * Math.max(w, h) - pd) / 400, 0, 1);
    lctx.globalAlpha = alpha;
    if (big) lctx.letterSpacing = '1.6px'; else lctx.letterSpacing = '0px';
    lctx.lineWidth = 3; lctx.strokeStyle = 'rgba(0,0,0,0.55)'; lctx.lineJoin = 'round';
    lctx.strokeText(ft.name, sx, sy);
    lctx.fillStyle = big ? '#fff6e3' : '#ffffff';
    lctx.fillText(ft.name, sx, sy);
  }
  lctx.globalAlpha = 1; lctx.letterSpacing = '0px';
}

/* ================= HUD ================= */
const altEl = $('alt'), posEl = $('pos');
function fmtDist(m) {
  if (m < 1) return m < 0.005 ? '0 m' : `${Math.round(m * 100)} cm`;
  if (m < 1000) return `${m < 10 ? m.toFixed(1) : Math.round(m)} m`;
  const km = m / 1000;
  if (km < 10) return `${km.toFixed(2)} km`;
  if (km < 1000) return `${km.toFixed(1)} km`;
  return `${Math.round(km).toLocaleString('en-US')} km`;
}
function fmtPos(u) {
  const lat = Math.asin(clamp(u[2], -1, 1)) * 180 / Math.PI, lon = Math.atan2(u[1], u[0]) * 180 / Math.PI;
  return `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? 'N' : 'S'}  ${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? 'E' : 'W'}`;
}
let hudT = 0;
function updateHud(now) {
  if (now - hudT < 90) return; hudT = now;
  const a = fmtDist(cam.h), p = fmtPos(cam.u);
  if (a !== altEl.textContent) altEl.textContent = a;
  if (p !== posEl.textContent) posEl.textContent = p;
}
$('labToggle').addEventListener('change', (e) => { showLabels = e.target.checked; invalidate(); });
let invertY = lsGet('moon.invertY') === '1';
$('invY').checked = invertY;
$('invY').addEventListener('change', (e) => { invertY = e.target.checked; lsSet('moon.invertY', invertY ? '1' : null); });

/* ================= input ================= */
const isTyping = () => document.activeElement && document.activeElement.tagName === 'INPUT';
addEventListener('keydown', (e) => {
  if (e.code === 'Backquote') { perf.toggle(); e.preventDefault(); return; }
  if (e.key === 'Escape') { if (!$('search').hidden) closeSearch(); else togglePause(); e.preventDefault(); return; }
  if (isTyping() || paused) return;
  const k = e.code;
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(k)) { keys.add(k); e.preventDefault(); flying = null; }
  if (k === 'KeyR') resetView();
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

const ptrs = new Map();
let pinch0 = null, lastTap = 0, tapPos = null;
canvas.addEventListener('pointerdown', (e) => {
  if (paused) return;
  canvas.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: performance.now() });
  if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = { d: Math.hypot(a.x - b.x, a.y - b.y), h: cam.h }; }
  flying = null;
});
canvas.addEventListener('pointermove', (e) => {
  const p = ptrs.get(e.pointerId); if (!p || paused) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  if (ptrs.size === 1) {
    const k = fovY / (H / DPR);
    yaw(-dx * k);
    cam.pitchOff += (invertY ? -dy : dy) * k; clampPitchOff();
  } else if (ptrs.size === 2 && pinch0) {
    const [a, b] = [...ptrs.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const hz = (pinch0.h + 1.5) * pinch0.d / Math.max(d, 1) - 1.5;
    cam.h = clamp(hz, 0, MAX_ALT);
  }
});
const endPtr = (e) => {
  const p = ptrs.get(e.pointerId);
  ptrs.delete(e.pointerId);
  if (ptrs.size < 2) pinch0 = null;
  if (ptrs.size === 1) { const q = [...ptrs.values()][0]; q.x = q.x; }
  if (p && e.type === 'pointerup' && e.pointerType !== 'mouse') {
    const now = performance.now();
    if (now - p.t0 < 250 && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) < 12) {
      if (now - lastTap < 320 && tapPos && Math.hypot(e.clientX - tapPos[0], e.clientY - tapPos[1]) < 40) { resetView(); lastTap = 0; }
      else { lastTap = now; tapPos = [e.clientX, e.clientY]; }
    }
  }
};
canvas.addEventListener('pointerup', endPtr);
canvas.addEventListener('pointercancel', endPtr);
canvas.addEventListener('dblclick', () => { if (!paused) resetView(); });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault(); if (paused) return; flying = null;
  const dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
  const k = Math.exp(clamp(dy, -400, 400) * 0.0065);
  cam.h = clamp((cam.h + 1.5) * k - 1.5, 0, MAX_ALT);
}, { passive: false });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

// joystick
const joyEl = $('joy'), knob = $('knob');
let joyId = null, joyC = null;
const showJoy = () => document.body.classList.add('touch');
addEventListener('touchstart', showJoy, { once: true, passive: true });
if (matchMedia('(pointer: coarse)').matches) showJoy();
joyEl.addEventListener('pointerdown', (e) => {
  if (paused) return;
  joyId = e.pointerId; joyEl.setPointerCapture(e.pointerId);
  const r = joyEl.getBoundingClientRect(); joyC = [r.left + r.width / 2, r.top + r.height / 2];
  joyMove(e); flying = null; e.preventDefault();
});
function joyMove(e) {
  if (e.pointerId !== joyId) return;
  const max = joyEl.clientWidth * 0.36;
  let dx = e.clientX - joyC[0], dy = e.clientY - joyC[1];
  const l = Math.hypot(dx, dy); if (l > max) { dx *= max / l; dy *= max / l; }
  knob.style.transform = `translate(${dx}px, ${dy}px)`;
  joy = [dx / max, -dy / max];
}
joyEl.addEventListener('pointermove', joyMove);
const joyEnd = (e) => { if (e.pointerId !== joyId) return; joyId = null; joy = [0, 0]; knob.style.transform = ''; };
joyEl.addEventListener('pointerup', joyEnd);
joyEl.addEventListener('pointercancel', joyEnd);

/* ================= pause & search UI ================= */
function togglePause(force) {
  paused = force !== undefined ? force : !paused;
  $('pause').hidden = !paused;
  $('pauseBtn').setAttribute('aria-expanded', String(paused));
  keys.clear(); joy = [0, 0]; knob.style.transform = '';
  if (paused) { closeSearch(); $('resume').focus({ preventScroll: true }); } else canvas.focus();
}
$('pauseBtn').addEventListener('click', () => togglePause());
$('resume').addEventListener('click', () => togglePause(false));
$('pause').addEventListener('click', (e) => { if (e.target.id === 'pause') togglePause(false); });

const qEl = $('q'), sugEl = $('sug'), ghostEl = $('ghost');
let sugs = [], sel = 0;
const FEATURED = ['Tycho', 'Copernicus', 'Mare Imbrium', 'Mons Huygens', 'Aristarchus', 'Clavius', 'Plato', 'Oceanus Procellarum'];
const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
function search(q) {
  q = fold(q.trim());
  if (!feats) return [];
  if (!q) return FEATURED.map(n => feats.find(f => f.name === n)).filter(Boolean);
  const out = [];
  for (const f of feats) {
    const k = f.key;
    let s = -1;
    if (k === q) s = 0;
    else if (k.startsWith(q)) s = 1;
    else if (k.includes(' ' + q)) s = 2;
    else if (k.includes(q)) s = 3;
    if (s >= 0) out.push([s, f]);
  }
  out.sort((a, b) => a[0] - b[0] || b[1].d - a[1].d);
  return out.slice(0, 8).map(x => x[1]);
}
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function renderSuggestions() {
  sugs = search(qEl.value); sel = 0;
  sugEl.innerHTML = sugs.map((f, i) => `<li role="option" id="s${i}" aria-selected="${i === sel}" data-i="${i}"><span class="nm">${esc(f.name)}</span><span class="mt">${esc(shortType(f.type))} · ${f.d >= 10 ? Math.round(f.d) : f.d.toFixed(1)} km</span></li>`).join('');
  updateGhost();
}
function updateGhost() {
  const v = qEl.value, top = sugs[sel];
  if (v && top && fold(top.name).startsWith(fold(v))) ghostEl.textContent = v + top.name.slice(v.length);
  else ghostEl.textContent = '';
  [...sugEl.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === sel)));
  qEl.setAttribute('aria-activedescendant', sugs.length ? 's' + sel : '');
}
function openSearch() { if (paused) return; $('search').hidden = false; $('searchBtn').setAttribute('aria-expanded', 'true'); qEl.focus(); qEl.select(); renderSuggestions(); }
function closeSearch() { $('search').hidden = true; $('searchBtn').setAttribute('aria-expanded', 'false'); qEl.blur(); }
$('searchBtn').addEventListener('click', () => ($('search').hidden ? openSearch() : closeSearch()));
qEl.addEventListener('input', renderSuggestions);
qEl.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { sel = Math.min(sugs.length - 1, sel + 1); updateGhost(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); updateGhost(); e.preventDefault(); }
  else if ((e.key === 'Tab' || e.key === 'ArrowRight') && ghostEl.textContent && qEl.selectionStart === qEl.value.length) { qEl.value = sugs[sel].name; renderSuggestions(); e.preventDefault(); }
  else if (e.key === 'Enter') { if (sugs[sel]) go(sugs[sel]); e.preventDefault(); }
});
sugEl.addEventListener('pointerdown', (e) => { const li = e.target.closest('li'); if (li) { e.preventDefault(); go(sugs[+li.dataset.i]); } });

function go(ft) {
  closeSearch();
  const hT = clamp(ft.d * 1000 * 1.7, 2500, 9e6);
  const pT = autoPitch(hT);
  // stand back (south) so the tilted view looks at the feature
  const back = Math.abs(pT) > 1.45 ? 0 : hT / Math.tan(Math.abs(pT)) / R;
  const nf = northOf(ft.dir);
  const uT = nrm(sub(scl(ft.dir, Math.cos(back)), scl(nf, Math.sin(back))));
  flying = { t: 0, u0: cam.u, h0: cam.h, f0: cam.f, uT, hT, p0: cam.pitchOff, fT: northOf(uT),
    dur: clamp(1.6 + Math.acos(clamp(dot(cam.u, uT), -1, 1)) * 1.1, 1.6, 4.5) };
}
function slerp(a, b, t) {
  const c = clamp(dot(a, b), -1, 1), th = Math.acos(c);
  if (th < 1e-9) return a;
  const s = Math.sin(th);
  return nrm(add(scl(a, Math.sin((1 - t) * th) / s), scl(b, Math.sin(t * th) / s)));
}
function stepFly(dt) {
  const F = flying; F.t = Math.min(1, F.t + dt / F.dur);
  const e = F.t < 0.5 ? 4 * F.t ** 3 : 1 - (-2 * F.t + 2) ** 3 / 2;
  cam.u = slerp(F.u0, F.uT, e);
  const ang = Math.acos(clamp(dot(F.u0, F.uT), -1, 1));
  const peak = Math.log(Math.max(F.h0, F.hT, ang * R * 0.7 + 1));
  const l0 = Math.log(F.h0 + 1), l1 = Math.log(F.hT + 1);
  const lin = l0 + (l1 - l0) * e;
  const bump = Math.max(0, peak - Math.max(l0, l1)) * Math.sin(Math.PI * e);
  cam.h = Math.exp(lin + bump) - 1;
  const fT = northOf(cam.u);
  cam.f = nrm(add(scl(cam.f, 1 - e), scl(fT, e)));
  cam.pitchOff = F.p0 * (1 - e);
  reorth();
  if (F.t >= 1) flying = null;
}

/* ================= resize ================= */
function resize() {
  DPR = Math.min(devicePixelRatio || 1, 2);
  const w = innerWidth, h = innerHeight;
  W = Math.round(w * DPR); H = Math.round(h * DPR);
  canvas.width = W; canvas.height = H; lab.width = W; lab.height = H;
  const asp = w / h;
  fovY = asp < 1 ? 2 * Math.atan(Math.tan(56 * Math.PI / 360) / asp) : 60 * Math.PI / 180;
  fovY = Math.min(fovY, 100 * Math.PI / 180);
  splitK = clamp(2.2 * (H / 1000), 1.6, 3.4);
}
addEventListener('resize', () => { resize(); invalidate(); });
resize();
{ // start far enough out that the whole Moon fills a comfortable part of the narrower field of view
  const hf = 2 * Math.atan(Math.tan(fovY / 2) * (W / H)), a = 0.56 * Math.min(fovY, hf) / 2;
  cam.h = R / Math.sin(a) - R;
}

/* ================= mesh decimation by projected size ================= */
/* Every tile has a 64x64 quad grid. Quads are chosen so their edges stay about as long on screen as the ones at the far edge
   of a normal LOD ring (>= ~3 px): a tile that is foreshortened (grazing view, horizon) or far gets stride 2..64 per axis,
   unless that would move the surface by more than TUNE.err pixels (checked against the real height grid). */
const _a = [0, 0], _b = [0, 0];
function prj(M, x, y, z, o) {
  const w = M[3] * x + M[7] * y + M[11] * z + M[15];
  if (w <= 1e-3) return false;
  o[0] = (M[0] * x + M[4] * y + M[8] * z + M[12]) / w; o[1] = (M[1] * x + M[5] * y + M[9] * z + M[13]) / w;
  return true;
}
function edgePx(M, cx, cy, cz, e) {
  if (!prj(M, cx + e[0] / 2, cy + e[1] / 2, cz + e[2] / 2, _a) || !prj(M, cx - e[0] / 2, cy - e[1] / 2, cz - e[2] / 2, _b)) return 1e9;
  return Math.hypot((_a[0] - _b[0]) * W / 2, (_a[1] - _b[1]) * H / 2);
}
function chooseStride(t, M, eye, fpx) {
  const cx = t.c[0] - eye[0], cy = t.c[1] - eye[1], cz = t.c[2] - eye[2];
  const qs = edgePx(M, cx, cy, cz, t.es) / (N - 1) * 1.4, qt = edgePx(M, cx, cy, cz, t.et) / (N - 1) * 1.4;
  const Q = TUNE.quad;
  const up = (i, q) => { while (i < 6 && STR[i + 1] * q <= Q * 0.85) i++; while (i > 0 && STR[i] * q > Q * 1.3) i--; return i; };
  const px = t.six, py = t.siy;
  let sx = up(px, qs), sy = up(py, qt);
  const dist = Math.max(1, Math.hypot(cx, cy, cz) - t.rr), kpx = fpx / dist;
  const lim = TUNE.err * ((sx === px && sy === py) ? 1.4 : 1);
  while ((sx | sy) && t.strideErr(sx, sy) * kpx > lim) { if (sx >= sy) sx--; else sy--; }
  t.six = sx; t.siy = sy;
}

/* ================= frame state ================= */
const stat = { calls: 0, tris: 0, tiles: 0, shTiles: 0, shCulled: 0, shSkip: 0, strides: [0, 0, 0, 0, 0, 0, 0] };
let last = performance.now(), started = false, groundS = null;
let invalid = true, seenEpoch = -1, lastDraw = [];
const invalidate = () => { invalid = true; };
const sigNow = new Float64Array(24), sigLast = new Float64Array(24);
const optBits = () => { let b = 0; OPT_NAMES.forEach((k, i) => { if (OPT[k]) b |= 1 << i; }); return b; };

/* ================= performance panel + benchmark =================
   Toggle with the ` key, ?perf in the address, or the checkbox on the pause card. Nothing here runs per frame while it is off
   (apart from reading two flags). The benchmark flies to fixed viewpoints, waits for the tiles, then times each optimisation
   level with a synchronised readback (so wall time includes the GPU), GPU timer queries, and a pixel diff against the original. */
const VIEWS = [['orbit', 4.6e6], ['145 km', 145e3], ['10.8 km', 10.8e3], ['800 m', 800], ['58 m', 58], ['3 m', 3]];
const CFGS = [
  ['orig (all off)', { demand: 0, shCull: 0, shCache: 0, earlyZ: 0, skipUnlit: 0, octStart: 0, texNoise: 0, decim: 0, horizon: 0 }],
  ['+2 shadow culling', { shCull: 1 }],
  ['+4 early-Z', { earlyZ: 1 }],
  ['+5,6,7 shader', { skipUnlit: 1, octStart: 1, texNoise: 1 }],
  ['+3 mesh+horizon', { decim: 1, horizon: 1 }],
];
const cfgOpts = (i) => { const o = {}; for (let k = 0; k <= i; k++) Object.assign(o, CFGS[k][1]); return o; };
const OPT_LABEL = { demand: '1 render on demand', shCull: '2a shadow culling', shCache: '2b shadow cache', earlyZ: '4 early-Z', skipUnlit: '5 skip unlit detail', octStart: '6 octaves from mesh res.', texNoise: '7 noise texture', decim: '3a mesh decimation', horizon: '3b tight horizon' };
const DBG_LABEL = [[1, 'no shadows (lookup)'], [2, 'no detail'], [4, 'flat albedo'], [8, 'no pebbles'], [16, 'no octaves'], [32, 'vertex stage only'], [64, 'no shadow pass']];
function setView(h) {
  cam.u = latlonDir(-43.31, -11.36); cam.f = northOf(cam.u); cam.h = h; cam.pitchOff = 0;
  flying = null; groundS = null; lightDir = null; invalidate();
}
const perf = (() => {
  const P = { on: false, force: false, noCache: false, timing: false, bench: null, diff: null, results: null,
    rafs: 0, rendered: 0, skipped: 0, cpu: 0, lastGpu: { shadow: 0, main: 0 }, ui: 0, t0: performance.now() };
  const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const qPool = [], qPend = []; let cq = null;
  P.gpuBegin = (name) => { if (!P.timing || !tq) return; const q = qPool.pop() || gl.createQuery(); gl.beginQuery(tq.TIME_ELAPSED_EXT, q); cq = { q, name }; };
  P.gpuEnd = () => { if (!cq) return; gl.endQuery(tq.TIME_ELAPSED_EXT); qPend.push(cq); cq = null; };
  P.gpuPoll = () => {
    if (!tq || !qPend.length) return;
    const dis = gl.getParameter(tq.GPU_DISJOINT_EXT);
    while (qPend.length) {
      const c = qPend[0];
      if (!gl.getQueryParameter(c.q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(c.q, gl.QUERY_RESULT);
      qPend.shift(); qPool.push(c.q);
      if (!dis) P.lastGpu[c.name] = ns / 1e6;
    }
  };

  /* ---- panel ---- */
  const css = document.createElement('style');
  css.textContent = `#perf{position:fixed;left:12px;top:12px;z-index:30;width:min(680px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;background:rgba(243,242,238,.97);color:#1d2124;border:1px solid rgba(29,33,36,.2);border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.35);padding:10px 12px;font:12px/1.35 Barlow,system-ui,sans-serif;-webkit-user-select:text;user-select:text;touch-action:auto}
#perf[hidden]{display:none}#perf h4{margin:0 0 6px;font:600 13px Barlow,sans-serif;display:flex;justify-content:space-between;align-items:center}
#perf pre{margin:4px 0;font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;white-space:pre;overflow:auto}
#perf .opts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px 10px;margin:6px 0}#perf label{display:flex;gap:6px;align-items:center;cursor:pointer}
#perf button{font:600 12px Barlow,sans-serif;padding:5px 10px;border-radius:7px;border:1px solid rgba(29,33,36,.25);background:#fff;color:#1d2124;cursor:pointer;margin:2px 4px 2px 0}
#perf button.pri{background:#2f6c8a;color:#fff;border-color:#2f6c8a}#perf .mut{color:#5d666c}`;
  document.head.appendChild(css);
  const el = document.createElement('div'); el.id = 'perf'; el.hidden = true;
  el.innerHTML = `<h4><span>Performance <span class="mut">(toggle: \`)</span></span><button id="pfClose" aria-label="Close">Close</button></h4>
<pre id="pfStat"></pre><div class="opts" id="pfOpts"></div><div class="opts" id="pfDbg"></div>
<div id="pfView"><span class="mut">Go to:</span> </div>
<div id="pfTune"><span class="mut">Tuning:</span> </div>
<div><button class="pri" id="pfBench">Run benchmark</button><button id="pfDiff">Quality diff here</button><button id="pfOrig">All off</button><button id="pfAll">All on</button><button id="pfLegacy"></button><button id="pfCopy">Copy results</button></div>
<pre id="pfRes" class="mut">Benchmark: flies to six fixed viewpoints, waits for the terrain, then times each optimisation level.</pre>`;
  document.body.appendChild(el);
  const $p = (id) => el.querySelector('#' + id);
  const optsEl = $p('pfOpts');
  const boxes = {};
  for (const k of OPT_NAMES) {
    const l = document.createElement('label'), c = document.createElement('input');
    c.type = 'checkbox'; c.checked = !!OPT[k]; boxes[k] = c;
    if (k === 'earlyZ' && !useRT) c.disabled = true;
    c.addEventListener('change', () => { OPT[k] = c.checked ? 1 : 0; invalidate(); c.blur(); });
    l.append(c, OPT_LABEL[k]); optsEl.appendChild(l);
  }
  const dbgBoxes = [];
  for (const [bit, name] of DBG_LABEL) {
    const l = document.createElement('label'), c = document.createElement('input');
    c.type = 'checkbox'; c.checked = !!((window.__dbgFlags | 0) & bit); dbgBoxes.push([c, bit]);
    c.addEventListener('change', () => { window.__dbgFlags = ((window.__dbgFlags | 0) & ~bit) | (c.checked ? bit : 0); invalidate(); c.blur(); });
    l.append(c, 'debug: ' + name); $p('pfDbg').appendChild(l);
  }
  for (const [name, h] of VIEWS) { const b = document.createElement('button'); b.textContent = name; b.onclick = () => setView(h); $p('pfView').appendChild(b); }
  for (const [k, lab] of [['quad', 'quad px'], ['err', 'max error px'], ['noiseK', 'noise K']]) {
    const l = document.createElement('label'), c = document.createElement('input');
    l.style.display = 'inline-flex'; l.style.margin = '0 10px 0 4px';
    c.type = 'number'; c.step = 'any'; c.value = TUNE[k]; c.style.width = '56px';
    c.addEventListener('change', () => { const v = parseFloat(c.value); if (v > 0) TUNE[k] = v; invalidate(); });
    c.addEventListener('keydown', (e) => e.stopPropagation());
    l.append(lab + ' ', c); $p('pfTune').appendChild(l);
  }
  const syncBoxes = () => { for (const k of OPT_NAMES) boxes[k].checked = !!OPT[k]; };
  const applyOpts = (o) => { for (const k of OPT_NAMES) if (k in o) OPT[k] = o[k]; syncBoxes(); invalidate(); };
  P.applyOpts = applyOpts;
  const toggle = $('pause') && (() => {
    const l = document.createElement('label');
    l.style.cssText = 'display:flex;gap:8px;align-items:center;margin-top:10px;font-size:13px;color:#5d666c;cursor:pointer';
    l.innerHTML = '<input type="checkbox" id="perfToggle"> Performance panel <span>(also the <kbd>`</kbd> key)</span>';
    $('resume').insertAdjacentElement('beforebegin', l);
    l.querySelector('input').addEventListener('change', (e) => P.show(e.target.checked));
    return l.querySelector('input');
  })();
  P.show = (v) => { P.on = v; el.hidden = !v; P.timing = v || !!P.bench; if (toggle) toggle.checked = v; invalidate(); };
  P.toggle = () => P.show(!P.on);
  $p('pfClose').onclick = () => P.show(false);
  $p('pfOrig').onclick = () => applyOpts(cfgOpts(0));
  $p('pfAll').onclick = () => applyOpts(Object.fromEntries(OPT_NAMES.map(k => [k, 1])));
  $p('pfLegacy').textContent = LEGACY_CTX ? 'Leave legacy context (reload)' : 'Original context (reload)';
  $p('pfLegacy').onclick = () => { lsSet('moon.legacy', LEGACY_CTX ? null : '1'); location.reload(); };
  $p('pfBench').onclick = () => P.start();
  $p('pfDiff').onclick = () => P.startDiff();
  $p('pfCopy').onclick = () => { const t = $p('pfRes').textContent; try { navigator.clipboard.writeText(t); } catch (e) {} };
  if (QS.has('perf')) P.show(true);

  /* ---- live statistics ---- */
  P.tickUi = (now) => {
    if (!P.on || now - P.ui < 250) return;
    const dtS = (now - P.ui) / 1000; P.ui = now;
    const f = (x) => x.toFixed(1);
    const sd = stat.strides.map((n, i) => n ? `${STR[i]}:${n}` : '').filter(Boolean).join(' ');
    $p('pfStat').textContent =
      `fps ${f(P.rafs / dtS)}  rendered ${f(P.rendered / dtS)}/s  skipped ${f(P.skipped / dtS)}/s  cpu ${f(P.cpu)} ms/frame  gpu ${f(P.lastGpu.shadow)} + ${f(P.lastGpu.main)} ms (shadow + main)\n` +
      `tiles ${stat.tiles}  draw calls ${stat.calls}  triangles ${(stat.tris / 1e6).toFixed(2)} M  shadow tiles ${stat.shTiles}${stat.shSkip ? ' (cached)' : ''} culled ${stat.shCulled}\n` +
      `mesh strides (per axis max) ${sd || '1:all'}   altitude ${fmtDist(cam.h)}   jobs ${jobsInFlight} fetch ${fetchQueue.length + fetchesInFlight}   ${useRT ? 'FBO ' + MSAA + 'x' : 'default framebuffer'}`;
    P.rafs = P.rendered = P.skipped = 0;
    for (const [c, bit] of dbgBoxes) c.checked = !!((window.__dbgFlags | 0) & bit);
  };

  /* ---- benchmark ---- */
  const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
  let img = null;
  const grab = () => { if (!img || img.length !== W * H * 4) img = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, img); return img.slice(); };
  const diffImg = (a, b) => {
    let sum = 0, n16 = 0, n48 = 0; const n = W * H;
    for (let i = 0; i < a.length; i += 4) {
      const d = (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3;
      sum += d; if (d > 16) n16++; if (d > 48) n48++;
    }
    return { mean: sum / n, p16: 100 * n16 / n, p48: 100 * n48 / n };
  };
  P.start = () => {
    if (P.bench) return;
    P.show(true);
    P.saved = Object.assign({}, OPT);
    const cfgs = LEGACY_CTX ? [0] : CFGS.map((_, i) => i);
    P.bench = { vi: 0, ci: 0, cfgs, phase: 'load', viewSet: false, quiet: 0, warm: 0, samples: [], ref: null, tView: performance.now() };
    P.results = { legacyContext: LEGACY_CTX, w: W, h: H, rows: cfgs.map(i => ({ cfg: CFGS[i][0], cells: [] })) };
    P.timing = true;
    $p('pfRes').textContent = 'Running…';
  };
  P.startDiff = () => { if (P.bench || P.diff) return; P.diff = { stage: 0, saved: Object.assign({}, OPT) }; };
  const idleNow = () => jobsInFlight === 0 && fetchQueue.length === 0 && fetchesInFlight === 0 && !wantList.some(w => w[0].state === 0);
  P.pre = () => {
    const B = P.bench, D = P.diff;
    if (B) {
      P.force = true; P.noCache = true;
      if (B.phase === 'load' && !B.viewSet) { applyOpts(cfgOpts(CFGS.length - 1)); setView(VIEWS[B.vi][1]); B.viewSet = true; B.quiet = 0; B.tView = performance.now(); }
    } else if (D) {
      P.force = true; P.noCache = true;
      if (D.stage === 0) applyOpts(cfgOpts(0)); else applyOpts(D.saved);
    }
  };
  P.post = (wall) => {
    P.gpuPoll();
    const B = P.bench, D = P.diff;
    if (D && !B) {
      if (D.stage === 0) { D.ref = grab(); D.stage = 1; }
      else if (D.stage === 1) {
        const r = diffImg(D.ref, grab());
        $p('pfRes').textContent = `Quality diff at ${fmtDist(cam.h)} (current options vs all off): mean |Δ| ${r.mean.toFixed(2)} / 255, ${r.p16.toFixed(2)} % of pixels differ by > 16, ${r.p48.toFixed(2)} % by > 48`;
        applyOpts(D.saved); P.diff = null; P.force = false; P.noCache = false;
      }
      return;
    }
    if (!B) return;
    if (B.phase === 'load') {
      B.quiet = idleNow() ? B.quiet + 1 : 0;
      const waited = performance.now() - B.tView;
      $p('pfRes').textContent = `Loading terrain for ${VIEWS[B.vi][0]} … ${(waited / 1000).toFixed(0)} s`;
      if (B.quiet >= 25 || waited > 150000) { B.phase = 'warm'; B.ci = 0; B.warm = 0; applyOpts(cfgOpts(B.cfgs[0])); }
      return;
    }
    if (B.phase === 'warm') { if (++B.warm >= 8) { B.phase = 'meas'; B.samples = []; } return; }
    B.samples.push({ wall, gs: P.lastGpu.shadow, gm: P.lastGpu.main, calls: stat.calls, tris: stat.tris });
    if (B.samples.length < 24) return;
    const cell = { ms: med(B.samples.map(s => s.wall)), gs: med(B.samples.map(s => s.gs)), gm: med(B.samples.map(s => s.gm)), tris: B.samples[0].tris, calls: B.samples[0].calls, mean: 0, p16: 0 };
    const im = grab();
    if (B.ci === 0) B.ref = im; else Object.assign(cell, (({ mean, p16 }) => ({ mean, p16 }))(diffImg(B.ref, im)));
    P.results.rows[B.ci].cells[B.vi] = cell;
    if (++B.ci < B.cfgs.length) { applyOpts(cfgOpts(B.cfgs[B.ci])); B.warm = 0; B.phase = 'warm'; }
    else if (++B.vi < VIEWS.length) { B.phase = 'load'; B.viewSet = false; B.ref = null; }
    else { P.finish(); return; }
    render();
  };
  const pad = (s, w) => String(s).padStart(w);
  function render() {
    const R_ = P.results, rows = R_.rows;
    const hdr = (t) => t.padEnd(18) + VIEWS.map(v => pad(v[0], 9)).join('');
    const tab = (title, f) => title + '\n' + hdr('') + '\n' + rows.map(r => r.cfg.padEnd(18) + VIEWS.map((_, vi) => pad(r.cells[vi] ? f(r.cells[vi]) : '·', 9)).join('')).join('\n');
    P.text = `${LEGACY_CTX ? 'ORIGINAL CONTEXT (antialias canvas, no FBO)' : 'FBO ' + MSAA + 'x'}  ${R_.w}×${R_.h}\n\n` +
      tab('ms per frame, GPU-synchronised (median of 24)', c => c.ms.toFixed(1)) + '\n\n' +
      tab('GPU ms, shadow + main (timer query)', c => (c.gs + c.gm).toFixed(1)) + '\n\n' +
      tab('triangles per frame (M)', c => (c.tris / 1e6).toFixed(2)) + '\n\n' +
      tab('vs first row: mean |Δ| of 255', c => c.mean.toFixed(2)) + '\n\n' +
      tab('vs first row: % pixels off by > 16', c => c.p16.toFixed(2));
    $p('pfRes').textContent = P.text; $p('pfRes').classList.remove('mut');
    window.__perfResults = R_;
  }
  P.render = render;
  P.finish = () => {
    applyOpts(P.saved); P.bench = null; P.force = false; P.noCache = false; P.timing = P.on; render();
    window.__perfDone = true;
  };
  return P;
})();

/* ================= frame ================= */
function frame(now) {
  requestAnimationFrame(frame);
  const tf0 = performance.now();
  perf.rafs++;
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  perf.pre();

  // ---- movement ----
  if (!paused) {
    if (flying) stepFly(dt);
    let fwd = 0, side = 0, zoom = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) fwd += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) fwd -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) side += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) side -= 1;
    if (keys.has('ShiftLeft') || keys.has('ShiftRight')) zoom -= 1;
    if (keys.has('Space')) zoom += 1;
    fwd += joy[1]; side += joy[0];
    if (fwd || side) {
      const v = 0.9 * (cam.h + 1.2);                       // ground speed (m/s)
      const rad = R + cam.ground + cam.h;
      const w = Math.min(v / rad, 0.6);                    // angular speed cap
      if (fwd) moveForward(w * fwd * dt);
      if (side) moveRight(w * side * dt);
    }
    if (zoom) {
      const h0 = 0.6;
      cam.h = clamp((cam.h + h0) * Math.exp(zoom * 1.25 * dt) - h0, 0, MAX_ALT);
    }
    clampPitchOff();
  }

  // ---- ground under camera ----
  const g = groundAt(cam.u);
  if (g !== null) {
    if (groundS === null) groundS = g;
    groundS += (g - groundS) * (1 - Math.exp(-dt * 10));
    if (Math.abs(g - groundS) < 1e-4) groundS = g;        // settle, so a still camera really is still
    cam.ground = Math.max(groundS, g);
  }
  cam.eye = scl(cam.u, R + cam.ground + cam.h + EYE);

  const expo = updateLight(dt);

  // ---- has anything that shows on screen changed? (render on demand) ----
  const S = sigNow;
  S[0] = cam.u[0]; S[1] = cam.u[1]; S[2] = cam.u[2]; S[3] = cam.f[0]; S[4] = cam.f[1]; S[5] = cam.f[2];
  S[6] = cam.h; S[7] = cam.pitchOff; S[8] = cam.ground; S[9] = lightDir[0]; S[10] = lightDir[1]; S[11] = lightDir[2];
  S[12] = W; S[13] = H; S[14] = optBits(); S[15] = window.__dbgFlags | 0; S[16] = showLabels ? 1 : 0; S[17] = starCount; S[18] = feats ? 1 : 0;
  S[19] = TUNE.noiseK * 1000 + TUNE.quad * 10 + TUNE.err * 100;
  let dirty = invalid || perf.force;
  if (!dirty) for (let i = 0; i < 20; i++) if (S[i] !== sigLast[i]) { dirty = true; break; }
  if (OPT.demand && !dirty && tileEpoch === seenEpoch) { perf.skipped++; tail(now, tf0); return; }

  frameNo++;
  seenEpoch = tileEpoch;
  const b = viewBasis();
  const VP = makeVP(b);
  traverse(cam.eye, planes(VP));
  dispatch();
  evict();
  const ez = useRT && !!OPT.earlyZ;
  if (ez) drawList.sort((p, q) => p.dd - q.dd);          // front to back, so hidden tiles die in the depth test
  if (OPT.demand && !dirty) {
    let same = drawList.length === lastDraw.length;
    for (let i = 0; same && i < drawList.length; i++) if (drawList[i] !== lastDraw[i]) same = false;
    if (same) { perf.skipped++; tail(now, tf0); return; }
  }
  lastDraw = drawList.slice();
  sigLast.set(S); invalid = false;
  perf.rendered++;
  stat.calls = 0; stat.tris = 0; stat.tiles = drawList.length; stat.strides.fill(0);

  // ---- draw ----
  const dbgF = window.__dbgFlags | 0;
  const shOn = (dbgF & 64) ? 0 : 1 - sstep(9000, 25000, cam.h);
  if (perf.timing) perf.lastGpu.shadow = 0;
  perf.gpuBegin('shadow');
  renderShadows(shOn);
  perf.gpuEnd();
  perf.gpuBegin('main');
  if (useRT) { ensureRT(); gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo); }
  gl.viewport(0, 0, W, H);
  gl.clearColor(0, 0, 0, 1);
  gl.clearDepth(1);
  gl.depthMask(true);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (starVAO) {
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    gl.useProgram(STAR.p);
    gl.uniformMatrix4fv(STAR.u.uVP, false, VP);
    gl.uniform1f(STAR.u.uScale, DPR * 0.85);
    gl.bindVertexArray(starVAO); gl.drawArrays(gl.POINTS, 0, starCount);
    gl.disable(gl.BLEND);
  }
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS);
  const TP = curTer();
  gl.useProgram(TP.p);
  const U = TP.u;
  gl.uniformMatrix4fv(U.uVP, false, VP);
  const lc = 2 / Math.log2(5e9 + 1);
  gl.uniform1f(U.uLogCh, lc / 2);
  gl.uniform3fv(U.uL, lightDir);
  gl.uniform1f(U.uExpo, expo);
  gl.uniform1i(U.uDbg, window.__dbgFlags | 0);
  gl.uniform3f(U.uEye, cam.eye[0], cam.eye[1], cam.eye[2]);
  gl.uniform3f(U.uShP, shOn, shadow[0].texel, shadow[1].texel);
  gl.uniform2f(U.uShB, shadow[0].bias || 0, shadow[1].bias || 0);
  gl.uniformMatrix4fv(U.uLVP0, false, shadow[0].M);
  gl.uniformMatrix4fv(U.uLVP1, false, shadow[1].M);
  gl.uniform1f(U.uNoiseK, TUNE.noiseK);
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, shadow[0].tex); gl.uniform1i(U.uSh0, 1);
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, shadow[1].tex); gl.uniform1i(U.uSh1, 2);
  if (OPT.texNoise) { gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_3D, ensureNoise()); gl.uniform1i(U.uNoise, 4); }
  gl.uniform1i(U.uTexP, 3);
  gl.activeTexture(gl.TEXTURE0); gl.uniform1i(U.uTex, 0);
  const eye = cam.eye, fpx = (H / 2) / Math.tan(fovY / 2);
  if (dbgF & 32) gl.enable(gl.RASTERIZER_DISCARD);
  for (const t of drawList) {
    const a6 = t.L > IMGL ? t.anc6() : t;
    if (!a6.tex) continue;
    gl.bindTexture(gl.TEXTURE_2D, a6.tex);
    const pt = t.L > 0 && t.L <= IMGL && t.parent.tex ? t.parent : null;
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, pt ? pt.tex : a6.tex); gl.activeTexture(gl.TEXTURE0);
    if (pt) gl.uniform4f(U.uUVxP, 0.5, 0.5, (t.x & 1) * 0.5, (1 - (t.y & 1)) * 0.5);
    if (t.L > IMGL) {
      const k = t.L - IMGL, n = 1 << k, dx = t.x - (a6.x << k), dy = t.y - (a6.y << k);
      gl.uniform4f(U.uUVx, 1 / n, 1 / n, dx / n, (n - 1 - dy) / n);
      gl.uniform4f(U.uUVxP, 1 / n, 1 / n, dx / n, (n - 1 - dy) / n);
    } else { gl.uniform4f(U.uUVx, 1, 1, 0, 0); if (!pt) gl.uniform4f(U.uUVxP, 1, 1, 0, 0); }
    gl.uniform1f(U.uTexM, a6.sizeM / (P_IMG - 1));
    gl.uniform1f(U.uSpacing, t.sizeM / (N - 1));
    gl.uniform3f(U.uOff, t.c[0] - eye[0], t.c[1] - eye[1], t.c[2] - eye[2]);
    if (t.L === 0) gl.uniform2f(U.uMorph, 1e12, 1);
    else { const end = splitK * t.sizeM * 2 * 0.92, st = end * 0.62; gl.uniform2f(U.uMorph, st, 1 / (end - st)); }
    const det = t.L >= 9;
    gl.uniform1f(U.uDetail, det ? 1 : 0);
    if (det) {
      gl.uniform3f(U.uNO, ((t.c[0] % 4096) + 4096) % 4096, ((t.c[1] % 4096) + 4096) % 4096, ((t.c[2] % 4096) + 4096) % 4096);
      gl.uniform3f(U.uNO2, ((t.c[0] % 64) + 64) % 64, ((t.c[1] % 64) + 64) % 64, ((t.c[2] % 64) + 64) % 64);
    }
    let ix = 0, iy = 0;
    if (OPT.decim) { chooseStride(t, VP, eye, fpx); ix = t.six; iy = t.siy; }
    const iv = IDXV[ix][iy];
    gl.bindVertexArray(t.vao);
    gl.drawElements(gl.TRIANGLES, iv.count, gl.UNSIGNED_SHORT, iv.off);
    stat.calls++; stat.tris += iv.count / 3; stat.strides[Math.max(ix, iy)]++;
  }
  gl.bindVertexArray(null);
  if (dbgF & 32) gl.disable(gl.RASTERIZER_DISCARD);
  if (useRT) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, rt.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.DEPTH_ATTACHMENT, gl.COLOR_ATTACHMENT0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  perf.gpuEnd();

  drawLabels(b);
  if (window.__dbg) window.__dbg.drawn = drawList.length;
  if (perf.bench || perf.diff) {                           // synchronise so the wall time includes the GPU
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, syncPx);
    perf.post(performance.now() - tf0);
  } else perf.gpuPoll();
  tail(now, tf0);
}
const syncPx = new Uint8Array(4);
function tail(now, tf0) {
  updateHud(now);
  if (!started && roots.every(r => r.state === 2)) { started = true; document.body.classList.add('ready'); }
  perf.cpu += (performance.now() - tf0 - perf.cpu) * 0.1;
  if (perf.timing) perf.gpuPoll();
  perf.tickUi(now);
}
window.__moon = { cam, roots, OPT, TUNE, perf, stat, invalidate, setView, groundAt, faceOf, dbg: () => { const d = cam.u; const [f, s, t] = faceOf(d); let tile = roots[f]; const path=[]; while (tile.children && tile.childrenReady()) { const half = tile.sz / 2; const i = s >= tile.s0 + half ? 1 : 0, j = t >= tile.t0 + half ? 1 : 0; tile = tile.children[j * 2 + i]; } const inDraw = drawList.includes(tile); const eyeR = len(cam.eye) - R; return { L: tile.L, inDraw, hAt: tile.heightAt(s,t), ground: cam.ground, eyeAbove: eyeR - tile.heightAt(s,t), drawLevels: drawList.map(x=>x.L).sort((a,b)=>b-a).slice(0,12), pitch: pitch()*180/Math.PI }; }, go: (n) => { const f = feats && feats.find(x => x.name === n); if (f) go(f); }, stats: () => ({ frame: frameNo, draw: drawList.length, live: liveGeoms, bundles: bundles.size, mb: (bundleBytes / 1e6).toFixed(1), jobs: jobsInFlight }) };
requestAnimationFrame(frame);
})();
