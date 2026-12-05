import { CRATER_CELL0_M, CRATER_OCTAVES, MOON_RADIUS_M } from '../geo/constants';
import { clamp } from '../geo/vec';
import { hash4, rnd } from './hash';

/** 0 crater, 1 boulder. Components: x, y, z, radius, freshness, kind. */
export type SurfaceFeature = Float64Array;

export const FEATURE_CRATER = 0;
export const FEATURE_ROCK = 1;

function smooth(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Writes a crater or boulder that belongs to cell (ix, iy, iz) of octave k, or leaves `out` untouched.
 * `out` must have room for six numbers.
 */
export function craterIn(ix: number, iy: number, iz: number, k: number, cell: number, out: SurfaceFeature): boolean {
  const h = hash4(ix, iy, iz, k + 101);
  const rocky = cell < 3.2;
  const pCrater = rocky ? 0.42 : 0.5;
  const r0 = rnd(h, 0);
  if (r0 < pCrater) {
    const cx = (ix + rnd(h, 1)) * cell;
    const cy = (iy + rnd(h, 2)) * cell;
    const cz = (iz + rnd(h, 3)) * cell;
    const radius = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (Math.abs(radius - MOON_RADIUS_M) > cell * 0.5) return false;
    const u = rnd(h, 4);
    out[0] = cx;
    out[1] = cy;
    out[2] = cz;
    out[3] = cell * (0.1 + 0.34 * u * u);
    out[4] = rnd(h, 5);
    out[5] = FEATURE_CRATER;
    return true;
  }
  if (cell < 1.7 && cell > 0.08 && r0 > 0.9) {
    const cx = (ix + rnd(h, 1)) * cell;
    const cy = (iy + rnd(h, 2)) * cell;
    const cz = (iz + rnd(h, 3)) * cell;
    const radius = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (Math.abs(radius - MOON_RADIUS_M) > cell * 0.5) return false;
    const u = rnd(h, 4);
    out[0] = cx;
    out[1] = cy;
    out[2] = cz;
    out[3] = cell * (0.08 + 0.22 * u);
    out[4] = rnd(h, 5);
    out[5] = FEATURE_ROCK;
    return true;
  }
  return false;
}

/** Height contribution, in metres, of one crater or boulder at a surface point. */
export function craterHeight(px: number, py: number, pz: number, nx: number, ny: number, nz: number, feature: ArrayLike<number>): number {
  const cx = feature[0] ?? 0;
  const cy = feature[1] ?? 0;
  const cz = feature[2] ?? 0;
  let dx = px - cx;
  let dy = py - cy;
  let dz = pz - cz;
  const dn = dx * nx + dy * ny + dz * nz;
  dx -= dn * nx;
  dy -= dn * ny;
  dz -= dn * nz;
  const radius = feature[3] ?? 1;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz) / radius;
  if ((feature[5] ?? 0) === FEATURE_ROCK) {
    if (d >= 1) return 0;
    const q = 1 - d * d;
    const fresh = feature[4] ?? 0;
    return radius * (0.55 + 0.35 * fresh) * Math.sqrt(q) * (0.7 + 0.3 * q);
  }
  if (d >= 2.2) return 0;
  const fresh = feature[4] ?? 0;
  const depth = 2 * radius * (0.04 + 0.16 * fresh * fresh);
  const rim = 2 * radius * (0.008 + 0.035 * fresh);
  if (d < 1) {
    const bowl = d * d * (1.2 - 0.2 * d * d);
    return depth * (bowl - 1) + rim * d * d;
  }
  const w = d < 1.6 ? 1 : 1 - ((d - 1.6) / 0.6) * ((d - 1.6) / 0.6) * (3 - 2 * ((d - 1.6) / 0.6));
  return rim * Math.exp(-(d - 1) * 3.2) * w;
}

export function vnoise(x: number, y: number, z: number, salt: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  let fx = x - ix;
  let fy = y - iy;
  let fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);
  const v = (a: number, b: number, c: number): number => hash4(ix + a, iy + b, iz + c, salt) / 4294967296;
  const x00 = v(0, 0, 0) + (v(1, 0, 0) - v(0, 0, 0)) * fx;
  const x10 = v(0, 1, 0) + (v(1, 1, 0) - v(0, 1, 0)) * fx;
  const x01 = v(0, 0, 1) + (v(1, 0, 1) - v(0, 0, 1)) * fx;
  const x11 = v(0, 1, 1) + (v(1, 1, 1) - v(0, 1, 1)) * fx;
  const y0 = x00 + (x10 - x00) * fy;
  const y1 = x01 + (x11 - x01) * fy;
  return (y0 + (y1 - y0) * fz) * 2 - 1;
}

/**
 * Octave weights for one mesh spacing.
 * `demSpacing` is the posted elevation sample size. Craters the elevation already
 * resolves drop out; a missing fine tile passes the coarser spacing and they return.
 */
export function octWeights(spacing: number, demSpacing = Number.POSITIVE_INFINITY): Float64Array {
  const weights = new Float64Array(CRATER_OCTAVES);
  const dem = Number.isFinite(demSpacing) ? demSpacing : 1e12;
  for (let k = 0; k < CRATER_OCTAVES; k++) {
    const cell = CRATER_CELL0_M / (1 << k);
    const onMesh = smooth(3 * spacing, 6 * spacing, cell);
    const inDem = smooth(2 * dem, 8 * dem, cell);
    weights[k] = onMesh * (1 - inDem);
  }
  return weights;
}

export function gatherCandidates(cx: number, cy: number, cz: number, ext: number, weights: ArrayLike<number>): (SurfaceFeature[] | null)[] {
  const lists: (SurfaceFeature[] | null)[] = [];
  const tmp = new Float64Array(6);
  for (let k = 0; k < CRATER_OCTAVES; k++) {
    const weight = weights[k] ?? 0;
    if (weight <= 0) {
      lists.push(null);
      continue;
    }
    const cell = CRATER_CELL0_M / (1 << k);
    if (cell < ext * 0.25) {
      lists.push(null);
      continue;
    }
    const reach = ext * 0.5 + cell * 1.05;
    const x0 = Math.floor((cx - reach) / cell);
    const x1 = Math.floor((cx + reach) / cell);
    const y0 = Math.floor((cy - reach) / cell);
    const y1 = Math.floor((cy + reach) / cell);
    const z0 = Math.floor((cz - reach) / cell);
    const z1 = Math.floor((cz + reach) / cell);
    const found: SurfaceFeature[] = [];
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let iz = z0; iz <= z1; iz++) {
          if (craterIn(ix, iy, iz, k, cell, tmp)) found.push(Float64Array.from(tmp));
        }
      }
    }
    lists.push(found);
  }
  return lists;
}

const scratchFeature = new Float64Array(6);

export function proceduralHeight(
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  weights: ArrayLike<number>,
  candidates: readonly (readonly SurfaceFeature[] | null)[],
): number {
  let height = 0;
  for (let k = 0; k < CRATER_OCTAVES; k++) {
    const weight = weights[k] ?? 0;
    if (weight <= 0) continue;
    const cell = CRATER_CELL0_M / (1 << k);
    let sum = 0;
    const list = candidates[k];
    if (list) {
      for (let i = 0; i < list.length; i++) {
        const feature = list[i];
        if (feature) sum += craterHeight(px, py, pz, nx, ny, nz, feature);
      }
    } else {
      const bx = Math.floor(px / cell);
      const by = Math.floor(py / cell);
      const bz = Math.floor(pz / cell);
      for (let ix = bx - 1; ix <= bx + 1; ix++) {
        for (let iy = by - 1; iy <= by + 1; iy++) {
          for (let iz = bz - 1; iz <= bz + 1; iz++) {
            if (craterIn(ix, iy, iz, k, cell, scratchFeature)) {
              sum += craterHeight(px, py, pz, nx, ny, nz, scratchFeature);
            }
          }
        }
      }
    }
    sum += 0.018 * cell * vnoise(px / cell, py / cell, pz / cell, k + 7);
    height += weight * sum;
  }
  return height;
}
