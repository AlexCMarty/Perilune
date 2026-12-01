import { DEM_SIDE } from '../geo/constants';

export interface DemGrid {
  L: number;
  x: number;
  y: number;
  data: Float32Array;
}

function at(data: Float32Array, index: number): number {
  const value = data[index];
  if (value === undefined) throw new RangeError(`elevation index ${index}`);
  return value;
}

/**
 * Point-reflection past the tile edge, so slopes stay continuous.
 * `sx` is the signed distance back into the grid; both signs take the same step.
 */
export function demGet(data: Float32Array, ix: number, iy: number): number {
  let sx = 0;
  let sy = 0;
  if (ix < 0) {
    sx = -ix;
    ix = 0;
  } else if (ix > DEM_SIDE - 1) {
    sx = -(ix - (DEM_SIDE - 1));
    ix = DEM_SIDE - 1;
  }
  if (iy < 0) {
    sy = -iy;
    iy = 0;
  } else if (iy > DEM_SIDE - 1) {
    sy = -(iy - (DEM_SIDE - 1));
    iy = DEM_SIDE - 1;
  }
  const v0 = at(data, iy * DEM_SIDE + ix);
  if (sx === 0 && sy === 0) return v0;
  let value = v0;
  if (sx !== 0) {
    const jx = Math.min(DEM_SIDE - 1, Math.max(0, ix + sx));
    value += v0 - at(data, iy * DEM_SIDE + jx);
  }
  if (sy !== 0) {
    const jy = Math.min(DEM_SIDE - 1, Math.max(0, iy + sy));
    value += v0 - at(data, jy * DEM_SIDE + ix);
  }
  return value;
}

export function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}

export function demSample(grid: DemGrid, s: number, t: number): number {
  const size = 2 / (1 << grid.L);
  const u = (s - (-1 + grid.x * size)) / size;
  const v = 1 - (t - (-1 + grid.y * size)) / size;
  const fx = u * (DEM_SIDE - 1);
  const fy = v * (DEM_SIDE - 1);
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const data = grid.data;
  if (tx < 1e-9 && ty < 1e-9 && ix >= 0 && iy >= 0 && ix < DEM_SIDE && iy < DEM_SIDE) {
    return at(data, iy * DEM_SIDE + ix);
  }
  const row = (j: number): number => cubic(demGet(data, ix - 1, j), demGet(data, ix, j), demGet(data, ix + 1, j), demGet(data, ix + 2, j), tx);
  return cubic(row(iy - 1), row(iy), row(iy + 1), row(iy + 2), ty);
}

/**
 * Undo the paired-row residual encoding used by both the packed atlas and the
 * standalone `.dem` blobs. `sample(i, j)` returns the raw 16-bit word.
 */
export function reconstructResiduals(sample: (i: number, j: number) => number): Float32Array {
  const n = DEM_SIDE * DEM_SIDE;
  const quant = new Int32Array(n);
  const out = new Float32Array(n);
  for (let j = 0; j < DEM_SIDE; j++) {
    for (let i = 0; i < DEM_SIDE; i++) {
      const k = j * DEM_SIDE + i;
      const word = sample(i, j);
      const residual = (word & 1) ? -((word + 1) >> 1) : (word >> 1);
      let predicted: number;
      if (j === 0) predicted = i === 0 ? 0 : (quant[k - 1] ?? 0);
      else if (i === 0) predicted = quant[k - DEM_SIDE] ?? 0;
      else predicted = (quant[k - 1] ?? 0) + (quant[k - DEM_SIDE] ?? 0) - (quant[k - DEM_SIDE - 1] ?? 0);
      quant[k] = predicted + residual;
      out[k] = quant[k] ?? 0;
    }
  }
  return out;
}

export async function inflateZlib(bytes: ArrayBuffer): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate');
  const buffer = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
  return new Uint8Array(buffer);
}

export async function decodeDem(bytes: ArrayBuffer): Promise<Float32Array> {
  const packed = await inflateZlib(bytes);
  const n = DEM_SIDE * DEM_SIDE;
  return reconstructResiduals((i, j) => {
    const k = j * DEM_SIDE + i;
    return ((packed[k] ?? 0) << 8) | (packed[n + k] ?? 0);
  });
}

/** Extract one DEM tile from a packed elevation atlas. `width` is the atlas width in pixels. */
export function demFromAtlas(src: Uint8Array, width: number, cx: number, cy: number): Float32Array {
  const r0 = cy * 2 * DEM_SIDE;
  const c0 = cx * DEM_SIDE;
  return reconstructResiduals((i, j) => {
    const hi = src[(r0 + j) * width + c0 + i] ?? 0;
    const lo = src[(r0 + DEM_SIDE + j) * width + c0 + i] ?? 0;
    return (hi << 8) | lo;
  });
}
