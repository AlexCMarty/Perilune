import { MOON_RADIUS_M, type Vec3 } from '../geo/constants';
import type { ViewBasis } from '../geo/matrices';
import { add, dot, len, nrm, scl, sub } from '../geo/vec';

/** Highest and lowest terrain, in metres, that a pick is willing to search. */
const TERRAIN_HIGH_M = 12_000;
const TERRAIN_LOW_M = -15_000;

/**
 * Nearest positive intersection of a unit ray with a sphere at the origin.
 * Returns the exit hit when the origin is already inside the sphere.
 */
export function raySphere(origin: Vec3, dir: Vec3, radius: number): number | null {
  const b = dot(origin, dir);
  const c = dot(origin, origin) - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  const near = -b - s;
  const far = -b + s;
  if (near > 1e-4) return near;
  if (far > 1e-4) return far;
  return null;
}

/**
 * Point where the ray meets the radial height field, or null on a miss.
 * `heightAt` is metres above the mean radius; null means the mean sphere.
 */
export function pickSurface(
  eye: Vec3,
  dir: Vec3,
  heightAt: (direction: Vec3) => number | null,
): Vec3 | null {
  const unit = nrm(dir);
  const tStart = 0.25;
  const inner = raySphere(eye, unit, MOON_RADIUS_M + TERRAIN_LOW_M);
  let tEnd: number | null = inner !== null && inner > tStart ? inner : null;
  if (tEnd === null) {
    const tClosest = -dot(eye, unit);
    if (tClosest <= tStart) return null;
    if (len(add(eye, scl(unit, tClosest))) > MOON_RADIUS_M + TERRAIN_HIGH_M) return null;
    tEnd = tClosest;
  }

  const errorAt = (t: number): number => {
    const point = add(eye, scl(unit, t));
    const radial = len(point);
    if (radial < 1) return radial - MOON_RADIUS_M;
    const direction = scl(point, 1 / radial);
    return radial - (MOON_RADIUS_M + (heightAt(direction) ?? 0));
  };

  let lo = tStart;
  let hi = tEnd;
  if (errorAt(lo) <= 0 || errorAt(hi) > 0) return null;

  for (let i = 0; i < 28; i++) {
    const mid = (lo + hi) / 2;
    const error = errorAt(mid);
    if (error > 0) lo = mid;
    else hi = mid;
    if (Math.abs(error) < 0.02) break;
  }

  const point = add(eye, scl(unit, (lo + hi) / 2));
  const direction = nrm(point);
  return scl(direction, MOON_RADIUS_M + (heightAt(direction) ?? 0));
}

/** Unit ray through a client pixel. `rect` is the canvas bounds in client space. */
export function pointerRay(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  basis: ViewBasis,
  fovY: number,
): Vec3 {
  const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
  const tanHalf = Math.tan(fovY / 2);
  const aspect = rect.width / rect.height;
  const right = scl(basis.right, nx * aspect * tanHalf);
  const up = scl(basis.up, ny * tanHalf);
  return nrm(add(add(right, up), basis.fwd));
}

/**
 * CSS-pixel projection of a surface point. Far-side and behind-camera points are omitted
 * so a pin does not draw through the globe.
 */
export function projectSurface(
  position: Vec3,
  eye: Vec3,
  basis: ViewBasis,
  fovY: number,
  width: number,
  height: number,
): { x: number; y: number } | null {
  if (dot(nrm(position), sub(eye, position)) <= 0) return null;
  const rel = sub(position, eye);
  const depth = dot(rel, basis.fwd);
  if (depth <= 1) return null;
  const focal = (height / 2) / Math.tan(fovY / 2);
  return {
    x: width / 2 + (dot(rel, basis.right) / depth) * focal,
    y: height / 2 - (dot(rel, basis.up) / depth) * focal,
  };
}
