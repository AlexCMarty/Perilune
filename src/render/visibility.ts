import { MOON_RADIUS_M, type Vec3 } from '../geo/constants';
import type { Vec4 } from '../geo/matrices';
import { clamp, dot, len, sub } from '../geo/vec';

export interface CullSphere {
  bounds: readonly [Vec3, number];
  /** Unit direction of the tile centre. */
  cdir: Vec3;
  hmax: number;
  /** 2 once the tile's own height range is known. */
  state: number;
}

/**
 * Frustum test plus a horizon test. The sight line grazes the lowest plausible
 * terrain; a loaded tile may extend that with its own height range.
 */
export function tileVisible(
  tile: CullSphere,
  eye: Vec3,
  cameraDir: Vec3,
  horizonAngle: number | null,
  horizonRadius: number,
  planes: readonly Vec4[],
  tightHorizon: boolean,
): boolean {
  const [center, radius] = tile.bounds;
  const rel = sub(center, eye);
  for (const plane of planes) {
    if (plane[0] * rel[0] + plane[1] * rel[1] + plane[2] * rel[2] + plane[3] < -radius) return false;
  }
  if (horizonAngle !== null) {
    const ang = Math.acos(clamp(dot(tile.cdir, cameraDir), -1, 1));
    const hmx = tightHorizon && tile.state === 2 ? tile.hmax + 50 : 11000;
    const horizon = horizonAngle + Math.acos(Math.min(1, horizonRadius / (MOON_RADIUS_M + hmx)));
    if (ang - radius / MOON_RADIUS_M > horizon) return false;
  }
  return true;
}

export function horizonAngle(eye: Vec3): { angle: number | null; radius: number } {
  const distance = len(eye);
  const radius = MOON_RADIUS_M - 11000;
  return { angle: distance > radius ? Math.acos(radius / distance) : null, radius };
}
