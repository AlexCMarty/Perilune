import { faceBasis, QUARTER_TURN, type Vec3 } from './constants';
import { clamp, dot } from './vec';

/** Unit direction of cube-face coordinates s,t in [-1, 1]. Writes into `out` when given. */
export function dirSTInto(face: number, s: number, t: number, out: Vec3 | Float64Array): void {
  const [normal, sAxis, tAxis] = faceBasis(face);
  const a = Math.tan(s * QUARTER_TURN);
  const b = Math.tan(t * QUARTER_TURN);
  const x = normal[0] + a * sAxis[0] + b * tAxis[0];
  const y = normal[1] + a * sAxis[1] + b * tAxis[1];
  const z = normal[2] + a * sAxis[2] + b * tAxis[2];
  const inv = 1 / Math.sqrt(x * x + y * y + z * z);
  out[0] = x * inv;
  out[1] = y * inv;
  out[2] = z * inv;
}

export function dirST(face: number, s: number, t: number): Vec3 {
  const out: Vec3 = [0, 0, 0];
  dirSTInto(face, s, t, out);
  return out;
}

/** Inverse of {@link dirST}: the face whose axis is closest to `direction`, plus s,t. */
export function faceOf(direction: Vec3): [number, number, number] {
  let best = 0;
  let bestDot = -2;
  for (let face = 0; face < 6; face++) {
    const along = dot(faceBasis(face)[0], direction);
    if (along > bestDot) {
      bestDot = along;
      best = face;
    }
  }
  const [, sAxis, tAxis] = faceBasis(best);
  const s = Math.atan(dot(sAxis, direction) / bestDot) / QUARTER_TURN;
  const t = Math.atan(dot(tAxis, direction) / bestDot) / QUARTER_TURN;
  return [best, s, t];
}

export function latLonToDir(latDeg: number, lonDeg: number): Vec3 {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}

export function dirToLatLon(direction: Vec3): { lat: number; lon: number } {
  return {
    lat: Math.asin(clamp(direction[2], -1, 1)) * 180 / Math.PI,
    lon: Math.atan2(direction[1], direction[0]) * 180 / Math.PI,
  };
}
