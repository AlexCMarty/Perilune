/**
 * Cube-sphere and terrain constants shared by the renderer and the geometry
 * worker. The face axes, radius, and tile sizes must match `pipeline/cube.py`.
 */

export const MOON_RADIUS_M = 1_737_400;
export const MESH_SIDE = 65;
export const IMAGE_TILE_PX = 384;
export const DEM_SIDE = 129;
/**
 * Finest level with its own imagery. Levels 0–6 are the local WAC atlas.
 * Levels 7–10 are the Kaguya TC ortho (gaps filled with WAC) fetched from
 * `REMOTE_TILE_BASE`.
 */
export const IMAGE_LEVELS = 10;
/** Finest imagery level stored in the git tree. */
export const PACKED_IMAGE_LEVELS = 6;
/**
 * Finest level with real elevation. Levels 7 and 8 are SLDEM2015 (LOLA poleward
 * of 60°) and are fetched from `REMOTE_TILE_BASE`, not from the git tree.
 */
export const ELEVATION_LEVELS = 8;
/** Public R2 bucket on a custom domain. There is no Worker and no r2.dev host. */
export const REMOTE_TILE_BASE = 'https://tiles.alexmarty.dev';
/** Raise this after replacing remote atlases: browsers keep the imagery for a year under one URL. */
export const REMOTE_TILE_VERSION = 2;
export const MAX_LEVEL = 22;
export const QUARTER_TURN = Math.PI / 4;
/** Arc length, in metres, of one cube-face edge at the mean radius. */
export const FACE_ARC_M = (Math.PI / 2) * MOON_RADIUS_M;
/** Lens clearance above the touched surface. */
export const EYE_CLEARANCE_M = 0.02;
export const MAX_ALTITUDE_M = 60e6;
export const CRATER_CELL0_M = 800;
export const CRATER_OCTAVES = 15;
export const SHADOW_MAP_PX = 2048;
export const NEAR_CLIP_M = 0.004;
export const FAR_CLIP_M = 5e9;

/** Decimation strides. Index i corresponds to a 2^i step across the 65-vertex grid. */
export const STRIDES = [1, 2, 4, 8, 16, 32, 64] as const;

export type Vec3 = [number, number, number];

/** Face basis (outward axis, s axis, t axis), in the same order as the tiler. */
export const FACES: readonly (readonly [Vec3, Vec3, Vec3])[] = [
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
  [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
  [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
  [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
];

export function faceBasis(face: number): readonly [Vec3, Vec3, Vec3] {
  const basis = FACES[face];
  if (!basis) throw new RangeError(`cube face ${face} is outside 0..5`);
  return basis;
}

export function strideAt(index: number): number {
  const stride = STRIDES[index];
  if (stride === undefined) throw new RangeError(`stride ${index} is outside 0..${STRIDES.length - 1}`);
  return stride;
}
