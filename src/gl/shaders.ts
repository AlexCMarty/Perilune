/**
 * Terrain, star, shadow, and noise-bake shaders.
 * Defines are compiled in so a disabled optimisation does not leave a runtime branch.
 */

export interface TerrainDefines {
  earlyZ: boolean;
  skipUnlit: boolean;
  octStart: boolean;
  texNoise: boolean;
}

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

/** Signed axis permutations so each noise octave reads the shared volume in a different orientation. */
export function octaveMatrixGlsl(): string {
  const permutations = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [0, 2, 1], [2, 1, 0], [1, 0, 2]];
  const mats: string[] = [];
  for (let k = 0; k < 8; k++) {
    const p = permutations[k % 6];
    if (!p) throw new RangeError('octave permutation');
    const sign = [(k * 5 + 3) & 1 ? -1 : 1, (k * 5 + 3) & 2 ? -1 : 1, (k * 5 + 3) & 4 ? -1 : 1];
    const m = new Array<number>(9).fill(0);
    for (let i = 0; i < 3; i++) {
      const axis = p[i];
      const s = sign[i];
      if (axis === undefined || s === undefined) throw new RangeError('octave axis');
      m[axis * 3 + i] = s;
    }
    mats.push(`mat3(${m.map((v) => v.toFixed(1)).join(',')})`);
  }
  return `const mat3 OM[8] = mat3[8](${mats.join(',')});`;
}

export function terrainVertexSource(earlyZ: boolean): string {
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
${earlyZ ? '' : 'out float vDepth;'}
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
${earlyZ
    ? '  gl_Position.z = (2.0 * log2(1.0 + max(gl_Position.w, 0.0)) * uLogCh - 1.0) * gl_Position.w;'
    : '  vDepth = 1.0 + gl_Position.w;'}
}`;
}

export function terrainFragmentSource(flags: TerrainDefines): string {
  return `#version 300 es
precision highp float; precision highp int;
${flags.earlyZ ? '' : '#define LOGZ'}
${flags.skipUnlit ? '#define F_SK' : ''}
${flags.octStart ? '#define F_OC' : ''}
${flags.texNoise ? '#define F_TX' : ''}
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
${octaveMatrixGlsl()}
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
  float mag = log2(min(uTexM, 111.0) / fpm);          // magnification beyond the real data (111 m is the level-6 texel)
  int blod = int(clamp(floor(log2(1800.0 / uTexM) + 0.5), 0.0, 4.0));   // at most 16 texels, so a fine tile does not blur to its own average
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

export const NOISE_BAKE_VS = `#version 300 es
void main(){ vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); gl_Position = vec4(p, 0.0, 1.0); }`;

export const NOISE_BAKE_FS = `#version 300 es
precision highp float; precision highp int;
uniform float uZ; out vec4 o;
${NOISE_GLSL}
void main(){
  // texel centres of a 128^3 volume covering 16 lattice cells (8 texels per cell); value in .x, gradient (cell units) in .yzw
  vec3 x = vec3(gl_FragCoord.xy, uZ + 0.5) / 8.0;
  vec4 v = vn(x, 16.0);
  o = vec4(v.x * 0.5 + 0.5, v.yzw / 8.0 + 0.5);
}`;

export const STAR_VS = `#version 300 es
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

export const STAR_FS = `#version 300 es
precision mediump float;
in vec3 vC; in float vA; out vec4 o;
void main(){ vec2 c = gl_PointCoord * 2.0 - 1.0; float r = dot(c, c); float g = exp(-r * 4.0) * vA; o = vec4(vC * g, 1.0); }`;

export const SHADOW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aMorph;
uniform mat4 uLVP; uniform vec3 uOff; uniform vec2 uMorph;
void main(){ vec3 p0 = aPos + uOff; float m = clamp((length(p0) - uMorph.x) * uMorph.y, 0.0, 1.0);
  gl_Position = uLVP * vec4(mix(aPos, aMorph, m) + uOff, 1.0); }`;

export const SHADOW_FS = `#version 300 es
precision mediump float; void main(){}`;
