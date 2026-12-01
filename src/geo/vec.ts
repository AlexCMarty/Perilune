import type { Vec3 } from './constants';

export type { Vec3 };

export function cloneVec3(a: Vec3): Vec3 {
  return [a[0], a[1], a[2]];
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function len(a: Vec3): number {
  return Math.sqrt(dot(a, a));
}

export function scl(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function nrm(a: Vec3): Vec3 {
  return scl(a, 1 / len(a));
}

export function crs(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export function sstep(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

export function slerp(a: Vec3, b: Vec3, t: number): Vec3 {
  const c = clamp(dot(a, b), -1, 1);
  const th = Math.acos(c);
  if (th < 1e-9) return a;
  const s = Math.sin(th);
  return nrm(add(scl(a, Math.sin((1 - t) * th) / s), scl(b, Math.sin(t * th) / s)));
}
