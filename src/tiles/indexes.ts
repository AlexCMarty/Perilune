import { MESH_SIDE, STRIDES } from '../geo/constants';

export interface IndexRange {
  /** Byte offset into the shared Uint16 index buffer. */
  off: number;
  count: number;
}

export interface GridMesh {
  indices: Uint16Array;
  /** variants[strideX][strideY] */
  variants: IndexRange[][];
}

const gridIndex = (edge: number, k: number): number =>
  edge === 0 ? k
  : edge === 1 ? (MESH_SIDE - 1) * MESH_SIDE + k
  : edge === 2 ? k * MESH_SIDE
  : k * MESH_SIDE + MESH_SIDE - 1;

/**
 * Full grid plus every power-of-two decimation, including skirts.
 * Variant [0][0] is the original mesh, in the original order.
 */
export function buildGridMesh(): GridMesh {
  const all: number[] = [];
  const variants: IndexRange[][] = STRIDES.map(() => []);
  const order: [number, number][] = [[0, 0]];
  for (let iy = 0; iy < STRIDES.length; iy++) {
    for (let ix = 0; ix < STRIDES.length; ix++) {
      if (ix || iy) order.push([ix, iy]);
    }
  }
  for (const [ix, iy] of order) {
    const sx = STRIDES[ix];
    const sy = STRIDES[iy];
    if (sx === undefined || sy === undefined) throw new RangeError('stride table');
    const start = all.length;
    for (let j = 0; j < MESH_SIDE - 1; j += sy) {
      for (let i = 0; i < MESH_SIDE - 1; i += sx) {
        const p = j * MESH_SIDE + i;
        const b = p + sx;
        const c = p + sy * MESH_SIDE;
        const d = c + sx;
        all.push(p, c, b, b, c, d);
      }
    }
    for (let edge = 0; edge < 4; edge++) {
      const step = edge < 2 ? sx : sy;
      for (let k = 0; k < MESH_SIDE - 1; k += step) {
        const g0 = gridIndex(edge, k);
        const g1 = gridIndex(edge, k + step);
        const s0 = MESH_SIDE * MESH_SIDE + edge * MESH_SIDE + k;
        const s1 = s0 + step;
        all.push(g0, s0, g1, g1, s0, s1);
      }
    }
    const row = variants[ix];
    if (!row) throw new RangeError('variant row');
    row[iy] = { off: start * 2, count: all.length - start };
  }
  return { indices: new Uint16Array(all), variants };
}

export function indexRange(mesh: GridMesh, ix: number, iy: number): IndexRange {
  const range = mesh.variants[ix]?.[iy];
  if (!range) throw new RangeError(`missing index variant ${ix},${iy}`);
  return range;
}
