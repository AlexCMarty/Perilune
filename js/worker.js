/* Geometry + DEM decoding worker for the Moon viewer.
   Builds per-tile meshes: real LOLA heights (bicubic) + procedural craters/rocks
   for detail finer than the data, with CDLOD morph targets. */
'use strict';
const R = 1737400;
const N = 65;            // mesh vertices per side
const G = 129;           // dem samples per side
const C0 = 800;          // largest procedural crater cell (m)
const NOCT = 15;         // crater octaves: 800 m .. ~5 cm
const FACES = [
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
  [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
  [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
  [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
];
const QP = Math.PI / 4;

function dirST(f, s, t, out) {
  const F = FACES[f], a = Math.tan(s * QP), b = Math.tan(t * QP);
  const x = F[0][0] + a * F[1][0] + b * F[2][0];
  const y = F[0][1] + a * F[1][1] + b * F[2][1];
  const z = F[0][2] + a * F[1][2] + b * F[2][2];
  const l = 1 / Math.sqrt(x * x + y * y + z * z);
  out[0] = x * l; out[1] = y * l; out[2] = z * l;
}

/* ---------- hashing ---------- */
function hash4(a, b, c, d) {
  let h = Math.imul(a, 0x8da6b343) ^ Math.imul(b, 0xd8163841) ^ Math.imul(c, 0xcb1ab31f) ^ Math.imul(d, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}
function rnd(h, k) { // k-th float in [0,1) derived from h
  let x = Math.imul(h + Math.imul(k, 0x9e3779b9), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

/* ---------- procedural craters ---------- */
// crater record from a cell, or null
function craterIn(ix, iy, iz, k, c, out) {
  const h = hash4(ix, iy, iz, k + 101);
  const rocky = c < 3.2;
  const pCrater = rocky ? 0.42 : 0.5;
  const r0 = rnd(h, 0);
  if (r0 < pCrater) {
    const cx = (ix + rnd(h, 1)) * c, cy = (iy + rnd(h, 2)) * c, cz = (iz + rnd(h, 3)) * c;
    const rl = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (Math.abs(rl - R) > c * 0.5) return false;
    const u = rnd(h, 4);
    out[0] = cx; out[1] = cy; out[2] = cz;
    out[3] = c * (0.1 + 0.34 * u * u);            // radius
    const fresh = rnd(h, 5);
    out[4] = fresh;
    out[5] = 0; // crater
    return true;
  }
  // boulders at small scales
  if (c < 1.7 && c > 0.08 && r0 > 0.9) {
    const cx = (ix + rnd(h, 1)) * c, cy = (iy + rnd(h, 2)) * c, cz = (iz + rnd(h, 3)) * c;
    const rl = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (Math.abs(rl - R) > c * 0.5) return false;
    const u = rnd(h, 4);
    out[0] = cx; out[1] = cy; out[2] = cz;
    out[3] = c * (0.08 + 0.22 * u);
    out[4] = rnd(h, 5);
    out[5] = 1; // rock
    return true;
  }
  return false;
}

function craterHeight(px, py, pz, nx, ny, nz, cr) {
  let dx = px - cr[0], dy = py - cr[1], dz = pz - cr[2];
  const dn = dx * nx + dy * ny + dz * nz;
  dx -= dn * nx; dy -= dn * ny; dz -= dn * nz;
  const r = cr[3];
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz) / r;
  if (cr[5] === 1) { // rock: rounded block, slightly flattened
    if (d >= 1) return 0;
    const q = 1 - d * d;
    return r * (0.55 + 0.35 * cr[4]) * Math.sqrt(q) * (0.7 + 0.3 * q);
  }
  if (d >= 2.2) return 0;
  const fr = cr[4];
  const depth = 2 * r * (0.04 + 0.16 * fr * fr);
  const rim = 2 * r * (0.008 + 0.035 * fr);
  if (d < 1) {
    // flatter floor for larger depth-limited bowls
    const bowl = d * d * (1.2 - 0.2 * d * d);
    return depth * (bowl - 1) + rim * d * d;
  }
  const w = d < 1.6 ? 1 : 1 - (d - 1.6) / 0.6 * ((d - 1.6) / 0.6) * (3 - 2 * (d - 1.6) / 0.6);
  return rim * Math.exp(-(d - 1) * 3.2) * w;
}

/* smooth 3D value noise (period-free, double precision input) */
function vnoise(x, y, z, k) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let fx = x - ix, fy = y - iy, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
  const v = (a, b, c) => hash4(ix + a, iy + b, iz + c, k) / 4294967296;
  const x00 = v(0, 0, 0) + (v(1, 0, 0) - v(0, 0, 0)) * fx;
  const x10 = v(0, 1, 0) + (v(1, 1, 0) - v(0, 1, 0)) * fx;
  const x01 = v(0, 0, 1) + (v(1, 0, 1) - v(0, 0, 1)) * fx;
  const x11 = v(0, 1, 1) + (v(1, 1, 1) - v(0, 1, 1)) * fx;
  const y0 = x00 + (x10 - x00) * fy, y1 = x01 + (x11 - x01) * fy;
  return (y0 + (y1 - y0) * fz) * 2 - 1;
}

function sstep(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }

/* Build per-octave weights for a given vertex spacing */
function octWeights(spacing) {
  const w = new Float64Array(NOCT);
  for (let k = 0; k < NOCT; k++) {
    const c = C0 / (1 << k);
    w[k] = sstep(3 * spacing, 6 * spacing, c);
  }
  return w;
}

/* Per-tile candidate cache for large octaves */
function gatherCandidates(cx, cy, cz, ext, w) {
  const lists = [];
  const tmp = new Float64Array(6);
  for (let k = 0; k < NOCT; k++) {
    if (w[k] <= 0) { lists.push(null); continue; }
    const c = C0 / (1 << k);
    if (c < ext * 0.25) { lists.push(null); continue; } // per-vertex path
    const reach = ext * 0.5 + c * 1.05;
    const x0 = Math.floor((cx - reach) / c), x1 = Math.floor((cx + reach) / c);
    const y0 = Math.floor((cy - reach) / c), y1 = Math.floor((cy + reach) / c);
    const z0 = Math.floor((cz - reach) / c), z1 = Math.floor((cz + reach) / c);
    const arr = [];
    for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++) for (let iz = z0; iz <= z1; iz++) {
      if (craterIn(ix, iy, iz, k, c, tmp)) arr.push(Float64Array.from(tmp));
    }
    lists.push(arr);
  }
  return lists;
}

const _cr = new Float64Array(6);
function proc(px, py, pz, nx, ny, nz, w, cand) {
  let h = 0;
  for (let k = 0; k < NOCT; k++) {
    const wk = w[k];
    if (wk <= 0) continue;
    const c = C0 / (1 << k);
    let s = 0;
    const list = cand[k];
    if (list) {
      for (let i = 0; i < list.length; i++) s += craterHeight(px, py, pz, nx, ny, nz, list[i]);
    } else {
      const bx = Math.floor(px / c), by = Math.floor(py / c), bz = Math.floor(pz / c);
      for (let ix = bx - 1; ix <= bx + 1; ix++) for (let iy = by - 1; iy <= by + 1; iy++) for (let iz = bz - 1; iz <= bz + 1; iz++) {
        if (craterIn(ix, iy, iz, k, c, _cr)) s += craterHeight(px, py, pz, nx, ny, nz, _cr);
      }
    }
    // gentle undulation at this scale
    s += 0.018 * c * vnoise(px / c, py / c, pz / c, k + 7);
    h += wk * s;
  }
  return h;
}

/* ---------- DEM ---------- */
function demGet(d, ix, iy) {
  // point-reflection extrapolation beyond the edge keeps slopes continuous
  let sx = 0, sy = 0;
  if (ix < 0) { sx = -ix; ix = 0; } else if (ix > G - 1) { sx = -(ix - (G - 1)); ix = G - 1; }
  if (iy < 0) { sy = -iy; iy = 0; } else if (iy > G - 1) { sy = -(iy - (G - 1)); iy = G - 1; }
  const v0 = d[iy * G + ix];
  if (sx === 0 && sy === 0) return v0;
  let v = v0;
  if (sx !== 0) { const jx = Math.min(G - 1, Math.max(0, ix + (sx > 0 ? sx : sx))); v += v0 - d[iy * G + jx]; }
  if (sy !== 0) { const jy = Math.min(G - 1, Math.max(0, iy + (sy > 0 ? sy : sy))); v += v0 - d[jy * G + ix]; }
  return v;
}
function cr(p0, p1, p2, p3, t) {
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}
function demSample(dm, s, t) {
  const size = 2 / (1 << dm.L);
  const u = (s - (-1 + dm.x * size)) / size;
  const v = 1 - (t - (-1 + dm.y * size)) / size;
  const fx = u * (G - 1), fy = v * (G - 1);
  const ix = Math.floor(fx), iy = Math.floor(fy);
  const tx = fx - ix, ty = fy - iy;
  const d = dm.data;
  if (tx < 1e-9 && ty < 1e-9 && ix >= 0 && iy >= 0 && ix < G && iy < G) return d[iy * G + ix];
  const row = (j) => cr(demGet(d, ix - 1, j), demGet(d, ix, j), demGet(d, ix + 1, j), demGet(d, ix + 2, j), tx);
  return cr(row(iy - 1), row(iy), row(iy + 1), row(iy + 2), ty);
}

async function decodeDem(bytes) {
  const ds = new DecompressionStream('deflate');
  const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
  const p = new Uint8Array(buf);
  const n = G * G;
  const q = new Int32Array(n);
  for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
    const k = j * G + i;
    const z = (p[k] << 8) | p[n + k];
    const r = (z & 1) ? -((z + 1) >> 1) : (z >> 1);
    let pred;
    if (j === 0) pred = i === 0 ? 0 : q[k - 1];
    else if (i === 0) pred = q[k - G];
    else pred = q[k - 1] + q[k - G] - q[k - G - 1];
    q[k] = pred + r;
  }
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) out[k] = q[k];
  return out;
}

/* ---------- geometry ---------- */
const TWO_PI_R_QUARTER = Math.PI / 2 * R;

function buildTile(job) {
  const { L, f, x, y, dem, demP } = job;
  const size = 2 / (1 << L), s0 = -1 + x * size, t0 = -1 + y * size;
  const spacing = TWO_PI_R_QUARTER / (1 << L) / (N - 1);
  const wOwn = octWeights(spacing);
  const wPar = L > 0 ? octWeights(spacing * 2) : wOwn;
  const c = new Float64Array(3);
  dirST(f, s0 + size / 2, t0 + size / 2, c);
  const hc = demSample(dem, s0 + size / 2, t0 + size / 2);     // centre the tile on the real terrain (precision)
  const ccx = c[0] * (R + hc), ccy = c[1] * (R + hc), ccz = c[2] * (R + hc);
  const ext = TWO_PI_R_QUARTER / (1 << L) * 1.5;
  const candOwn = gatherCandidates(c[0] * R, c[1] * R, c[2] * R, ext, wOwn);
  const candPar = L > 0 ? gatherCandidates(c[0] * R, c[1] * R, c[2] * R, ext, wPar) : candOwn;

  // own heights on extended grid (N+2)^2
  const NE = N + 2;
  const P = new Float64Array(NE * NE * 3);
  const H = new Float32Array(N * N);
  const dv = new Float64Array(3);
  for (let j = -1; j <= N; j++) for (let i = -1; i <= N; i++) {
    const s = s0 + size * i / (N - 1), t = t0 + size * (1 - j / (N - 1));
    dirST(f, s, t, dv);
    let h = demSample(dem, s, t);
    h += proc(dv[0] * R, dv[1] * R, dv[2] * R, dv[0], dv[1], dv[2], wOwn, candOwn);
    const k = ((j + 1) * NE + (i + 1)) * 3, rr = R + h;
    P[k] = dv[0] * rr - ccx; P[k + 1] = dv[1] * rr - ccy; P[k + 2] = dv[2] * rr - ccz;
    if (i >= 0 && j >= 0 && i < N && j < N) H[j * N + i] = h;
  }
  // parent heights on coarse extended grid
  const NC = (N + 1) / 2, NCE = NC + 2;
  const PC = new Float64Array(NCE * NCE * 3);
  for (let j = -1; j <= NC; j++) for (let i = -1; i <= NC; i++) {
    const s = s0 + size * (2 * i) / (N - 1), t = t0 + size * (1 - (2 * j) / (N - 1));
    dirST(f, s, t, dv);
    let h = demSample(L > 0 ? demP : dem, s, t);
    h += proc(dv[0] * R, dv[1] * R, dv[2] * R, dv[0], dv[1], dv[2], wPar, candPar);
    const k = ((j + 1) * NCE + (i + 1)) * 3, rr = R + h;
    PC[k] = dv[0] * rr - ccx; PC[k + 1] = dv[1] * rr - ccy; PC[k + 2] = dv[2] * rr - ccz;
  }
  // normals
  const nrm = (A, W, i, j, out) => {
    const kl = (j * W + i - 1) * 3, kr = (j * W + i + 1) * 3, ku = ((j - 1) * W + i) * 3, kd = ((j + 1) * W + i) * 3;
    const ax = A[kr] - A[kl], ay = A[kr + 1] - A[kl + 1], az = A[kr + 2] - A[kl + 2];
    const bx = A[ku] - A[kd], by = A[ku + 1] - A[kd + 1], bz = A[ku + 2] - A[kd + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
    out[0] = nx * l; out[1] = ny * l; out[2] = nz * l;
  };
  const NC3 = new Float32Array(NC * NC * 3);
  const PCv = new Float64Array(NC * NC * 3);
  const tn = new Float64Array(3);
  for (let j = 0; j < NC; j++) for (let i = 0; i < NC; i++) {
    nrm(PC, NCE, i + 1, j + 1, tn);
    const k = (j * NC + i) * 3, ke = ((j + 1) * NCE + (i + 1)) * 3;
    NC3[k] = tn[0]; NC3[k + 1] = tn[1]; NC3[k + 2] = tn[2];
    PCv[k] = PC[ke]; PCv[k + 1] = PC[ke + 1]; PCv[k + 2] = PC[ke + 2];
  }
  // check outward orientation once (flip if needed)
  nrm(P, NE, 1 + (N >> 1), 1 + (N >> 1), tn);
  const sgn = (tn[0] * c[0] + tn[1] * c[1] + tn[2] * c[2]) < 0 ? -1 : 1;

  const NV = N * N + 4 * N;
  const buf = new ArrayBuffer(NV * 44);
  const F32 = new Float32Array(buf), I16 = new Int16Array(buf), U16 = new Uint16Array(buf);
  const put = (v, px, py, pz, mx, my, mz, n0, n1, n2, m0, m1, m2, u, vv) => {
    const fo = v * 11;
    F32[fo] = px; F32[fo + 1] = py; F32[fo + 2] = pz;
    F32[fo + 3] = mx; F32[fo + 4] = my; F32[fo + 5] = mz;
    const so = v * 22 + 12, k = 32767 * sgn;
    I16[so] = Math.round(n0 * k); I16[so + 1] = Math.round(n1 * k); I16[so + 2] = Math.round(n2 * k); I16[so + 3] = 0;
    I16[so + 4] = Math.round(m0 * k); I16[so + 5] = Math.round(m1 * k); I16[so + 6] = Math.round(m2 * k); I16[so + 7] = 0;
    U16[so + 8] = Math.round(u * 65535); U16[so + 9] = Math.round(vv * 65535);
  };
  const mp = new Float64Array(3), mn = new Float64Array(3);
  const coarse = (ci, cj, outP, outN) => {
    const k = (cj * NC + ci) * 3;
    outP[0] += PCv[k]; outP[1] += PCv[k + 1]; outP[2] += PCv[k + 2];
    outN[0] += NC3[k]; outN[1] += NC3[k + 1]; outN[2] += NC3[k + 2];
  };
  let hmin = 1e9, hmax = -1e9;
  const morphOf = (i, j) => {
    mp[0] = mp[1] = mp[2] = 0; mn[0] = mn[1] = mn[2] = 0;
    const oi = i & 1, oj = j & 1, ci = i >> 1, cj = j >> 1;
    let n = 1;
    if (!oi && !oj) coarse(ci, cj, mp, mn);
    else if (oi && !oj) { coarse(ci, cj, mp, mn); coarse(ci + 1, cj, mp, mn); n = 2; }
    else if (!oi && oj) { coarse(ci, cj, mp, mn); coarse(ci, cj + 1, mp, mn); n = 2; }
    else { coarse(ci, cj + 1, mp, mn); coarse(ci + 1, cj, mp, mn); n = 2; } // BL-TR diagonal
    mp[0] /= n; mp[1] /= n; mp[2] /= n;
    const l = 1 / Math.hypot(mn[0], mn[1], mn[2]); mn[0] *= l; mn[1] *= l; mn[2] *= l;
  };
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const ke = ((j + 1) * NE + (i + 1)) * 3;
    nrm(P, NE, i + 1, j + 1, tn);
    morphOf(i, j);
    put(j * N + i, P[ke], P[ke + 1], P[ke + 2], mp[0], mp[1], mp[2], tn[0], tn[1], tn[2], mn[0], mn[1], mn[2], i / (N - 1), j / (N - 1));
    const h = H[j * N + i]; if (h < hmin) hmin = h; if (h > hmax) hmax = h;
  }
  // skirts: edges in order top(j=0), bottom(j=N-1), left(i=0), right(i=N-1)
  const skirt = Math.max(2, TWO_PI_R_QUARTER / (1 << L) * 0.012);
  const edge = (e, k) => e === 0 ? [k, 0] : e === 1 ? [k, N - 1] : e === 2 ? [0, k] : [N - 1, k];
  for (let e = 0; e < 4; e++) for (let k = 0; k < N; k++) {
    const [i, j] = edge(e, k);
    const ke = ((j + 1) * NE + (i + 1)) * 3;
    dirST(f, s0 + size * i / (N - 1), t0 + size * (1 - j / (N - 1)), dv);
    nrm(P, NE, i + 1, j + 1, tn);
    morphOf(i, j);
    put(N * N + e * N + k,
      P[ke] - dv[0] * skirt, P[ke + 1] - dv[1] * skirt, P[ke + 2] - dv[2] * skirt,
      mp[0] - dv[0] * skirt, mp[1] - dv[1] * skirt, mp[2] - dv[2] * skirt,
      tn[0], tn[1], tn[2], mn[0], mn[1], mn[2], i / (N - 1), j / (N - 1));
  }
  return { buf, H, hmin, hmax, center: [ccx, ccy, ccz] };
}

async function decodePng(bytes) {
  const u = new Uint8Array(bytes), dv = new DataView(bytes);
  let o = 8, w = 0, h = 0; const parts = [];
  while (o < u.length) {
    const n = dv.getUint32(o), t = String.fromCharCode(u[o + 4], u[o + 5], u[o + 6], u[o + 7]);
    if (t === 'IHDR') { w = dv.getUint32(o + 8); h = dv.getUint32(o + 12); }
    else if (t === 'IDAT') parts.push(u.subarray(o + 8, o + 8 + n));
    else if (t === 'IEND') break;
    o += 12 + n;
  }
  const ds = new DecompressionStream('deflate');
  const raw = new Uint8Array(await new Response(new Blob(parts).stream().pipeThrough(ds)).arrayBuffer());
  const out = new Uint8Array(w * h);
  for (let r = 0; r < h; r++) out.set(raw.subarray(r * (w + 1) + 1, r * (w + 1) + 1 + w), r * w);
  return { w, h, out };
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'png') {
      const r = await decodePng(m.bytes);
      self.postMessage({ type: 'png', id: m.id, w: r.w, h: r.h, data: r.out }, [r.out.buffer]);
    } else if (m.type === 'dem') {
      const data = await decodeDem(m.bytes);
      self.postMessage({ type: 'dem', id: m.id, data }, [data.buffer]);
    } else if (m.type === 'geom') {
      const r = buildTile(m);
      self.postMessage({ type: 'geom', id: m.id, buf: r.buf, H: r.H, hmin: r.hmin, hmax: r.hmax, center: r.center }, [r.buf, r.H.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'err', id: m.id, msg: String(err && err.stack || err) });
  }
};
