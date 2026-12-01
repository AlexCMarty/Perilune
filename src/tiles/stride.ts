import { MESH_SIDE, strideAt, STRIDES } from '../geo/constants';
import type { Vec3 } from '../geo/constants';

export interface StrideTarget {
  center: Vec3;
  es: Vec3;
  et: Vec3;
  rr: number;
  six: number;
  siy: number;
}

const scratchA: [number, number] = [0, 0];
const scratchB: [number, number] = [0, 0];

function project(matrix: ArrayLike<number>, x: number, y: number, z: number, out: [number, number]): boolean {
  const w = (matrix[3] ?? 0) * x + (matrix[7] ?? 0) * y + (matrix[11] ?? 0) * z + (matrix[15] ?? 0);
  if (w <= 1e-3) return false;
  out[0] = ((matrix[0] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[8] ?? 0) * z + (matrix[12] ?? 0)) / w;
  out[1] = ((matrix[1] ?? 0) * x + (matrix[5] ?? 0) * y + (matrix[9] ?? 0) * z + (matrix[13] ?? 0)) / w;
  return true;
}

function edgePixels(matrix: ArrayLike<number>, cx: number, cy: number, cz: number, edge: Vec3, width: number, height: number): number {
  const okA = project(matrix, cx + edge[0] / 2, cy + edge[1] / 2, cz + edge[2] / 2, scratchA);
  const okB = project(matrix, cx - edge[0] / 2, cy - edge[1] / 2, cz - edge[2] / 2, scratchB);
  if (!okA || !okB) return 1e9;
  return Math.hypot((scratchA[0] - scratchB[0]) * width / 2, (scratchA[1] - scratchB[1]) * height / 2);
}

/** Largest absolute height error, in metres, of the grid decimated by STRIDES[ix] x STRIDES[iy]. */
export function strideError(heights: Float32Array, ix: number, iy: number): number {
  const sx = strideAt(ix);
  const sy = strideAt(iy);
  let max = 0;
  for (let j = 0; j < MESH_SIDE; j++) {
    const j0 = j - (j % sy);
    const j1 = Math.min(MESH_SIDE - 1, j0 + sy);
    const fy = (j - j0) / sy;
    for (let i = 0; i < MESH_SIDE; i++) {
      const i0 = i - (i % sx);
      const i1 = Math.min(MESH_SIDE - 1, i0 + sx);
      const fx = (i - i0) / sx;
      const a = heights[j0 * MESH_SIDE + i0] ?? 0;
      const b = heights[j0 * MESH_SIDE + i1] ?? 0;
      const c = heights[j1 * MESH_SIDE + i0] ?? 0;
      const d = heights[j1 * MESH_SIDE + i1] ?? 0;
      const predicted = fx + fy <= 1 ? a + (b - a) * fx + (c - a) * fy : d + (c - d) * (1 - fx) + (b - d) * (1 - fy);
      const err = Math.abs((heights[j * MESH_SIDE + i] ?? 0) - predicted);
      if (err > max) max = err;
    }
  }
  return max;
}

/**
 * Pick per-axis decimation so on-screen edges stay near `quadPx`, unless that
 * would move the surface by more than `errPx` pixels.
 */
export function chooseStride(
  tile: StrideTarget,
  matrix: ArrayLike<number>,
  eye: Vec3,
  focalPx: number,
  width: number,
  height: number,
  quadPx: number,
  errPx: number,
  errorAt: (ix: number, iy: number) => number = () => 0,
): { six: number; siy: number } {
  const cx = tile.center[0] - eye[0];
  const cy = tile.center[1] - eye[1];
  const cz = tile.center[2] - eye[2];
  const qs = edgePixels(matrix, cx, cy, cz, tile.es, width, height) / (MESH_SIDE - 1) * 1.4;
  const qt = edgePixels(matrix, cx, cy, cz, tile.et, width, height) / (MESH_SIDE - 1) * 1.4;
  const relax = (i: number, q: number): number => {
    while (i < 6 && strideAt(i + 1) * q <= quadPx * 0.85) i++;
    while (i > 0 && strideAt(i) * q > quadPx * 1.3) i--;
    return i;
  };
  let sx = relax(tile.six, qs);
  let sy = relax(tile.siy, qt);
  const dist = Math.max(1, Math.hypot(cx, cy, cz) - tile.rr);
  const pxPerMetre = focalPx / dist;
  const limit = errPx * ((sx === tile.six && sy === tile.siy) ? 1.4 : 1);
  while ((sx || sy) && errorAt(sx, sy) * pxPerMetre > limit) {
    if (sx >= sy) sx--;
    else sy--;
  }
  return { six: sx, siy: sy };
}

/** A shadow caster needs no more vertices than the shadow map has texels. */
export function shadowStride(sizeM: number, texel: number): number {
  const spacing = sizeM / (MESH_SIDE - 1);
  let i = 0;
  while (i < STRIDES.length - 1 && strideAt(i + 1) * spacing <= texel * 0.5) i++;
  return i;
}
