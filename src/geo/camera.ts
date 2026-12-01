import { EYE_CLEARANCE_M, MAX_ALTITUDE_M, MOON_RADIUS_M, type Vec3 } from './constants';
import { add, clamp, cloneVec3, crs, dot, len, nrm, scl, slerp, sstep, sub } from './vec';

const PITCH_MIN = -Math.PI / 2;
const PITCH_MAX = (80 * Math.PI) / 180;

export interface Camera {
  /** Radial direction from the Moon's centre through the camera. */
  u: Vec3;
  /** Heading, tangent to the surface. */
  f: Vec3;
  /** Altitude above the local ground, in metres. */
  h: number;
  /** User pitch offset from the altitude-based auto pitch, in radians. */
  pitchOff: number;
  /** Smoothed terrain height under the camera, in metres above the mean radius. */
  ground: number;
  /** World-space eye position. */
  eye: Vec3;
}

export interface Flight {
  t: number;
  u0: Vec3;
  h0: number;
  uTarget: Vec3;
  hTarget: number;
  pitch0: number;
  dur: number;
}

export function createCamera(altitude: number): Camera {
  return {
    u: [1, 0, 0],
    f: [0, 0, 1],
    h: altitude,
    pitchOff: 0,
    ground: 0,
    eye: [0, 0, 0],
  };
}

/** Pitch that looks at the horizon from high orbit and toward the ground up close. */
export function autoPitch(altitude: number): number {
  const t = sstep(Math.log10(30), Math.log10(3e5), Math.log10(altitude + 1));
  return ((-8 + (-90 + 8) * t) * Math.PI) / 180;
}

export function pitchAngle(cam: Camera): number {
  return clamp(autoPitch(cam.h) + cam.pitchOff, PITCH_MIN, PITCH_MAX);
}

export function clampPitchOff(cam: Camera): void {
  const auto = autoPitch(cam.h);
  cam.pitchOff = clamp(cam.pitchOff, PITCH_MIN - auto, PITCH_MAX - auto);
}

/** Northward tangent. Falls back to an equatorial tangent exactly at a pole. */
export function northOf(up: Vec3): Vec3 {
  let north = sub([0, 0, 1], scl(up, up[2]));
  if (len(north) < 1e-6) north = sub([1, 0, 0], scl(up, up[0]));
  return nrm(north);
}

export function reorth(cam: Camera): void {
  cam.u = nrm(cam.u);
  cam.f = nrm(sub(cam.f, scl(cam.u, dot(cam.f, cam.u))));
}

export function moveForward(cam: Camera, angle: number): void {
  const up = cam.u;
  const heading = cam.f;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  cam.u = add(scl(up, c), scl(heading, s));
  cam.f = sub(scl(heading, c), scl(up, s));
  reorth(cam);
}

export function moveRight(cam: Camera, angle: number): void {
  const right = crs(cam.f, cam.u);
  cam.u = add(scl(cam.u, Math.cos(angle)), scl(right, Math.sin(angle)));
  reorth(cam);
}

export function yaw(cam: Camera, angle: number): void {
  const right = crs(cam.f, cam.u);
  cam.f = nrm(add(scl(cam.f, Math.cos(angle)), scl(right, Math.sin(angle))));
}

export function resetView(cam: Camera): void {
  cam.pitchOff = 0;
  cam.f = northOf(cam.u);
}

export function applyLookDrag(cam: Camera, dx: number, dy: number, fovY: number, cssHeight: number, invertY: boolean): void {
  const scale = fovY / cssHeight;
  yaw(cam, -dx * scale);
  cam.pitchOff += (invertY ? -dy : dy) * scale;
  clampPitchOff(cam);
}

export function placeEye(cam: Camera): void {
  cam.eye = scl(cam.u, MOON_RADIUS_M + cam.ground + cam.h + EYE_CLEARANCE_M);
}

export function applyTranslation(cam: Camera, forward: number, side: number, dt: number): void {
  if (!forward && !side) return;
  const speed = 0.9 * (cam.h + 1.2);
  const radius = MOON_RADIUS_M + cam.ground + cam.h;
  const angular = Math.min(speed / radius, 0.6);
  if (forward) moveForward(cam, angular * forward * dt);
  if (side) moveRight(cam, angular * side * dt);
}

export function applyKeyZoom(cam: Camera, zoom: number, dt: number): void {
  if (!zoom) return;
  const cushion = 0.6;
  cam.h = clamp((cam.h + cushion) * Math.exp(zoom * 1.25 * dt) - cushion, 0, MAX_ALTITUDE_M);
}

export function applyWheelZoom(cam: Camera, deltaY: number, deltaMode: number): void {
  const dy = deltaY * (deltaMode === 1 ? 33 : deltaMode === 2 ? 400 : 1);
  const factor = Math.exp(clamp(dy, -400, 400) * 0.0065);
  cam.h = clamp((cam.h + 1.5) * factor - 1.5, 0, MAX_ALTITUDE_M);
}

export function pinchAltitude(startAltitude: number, startDistance: number, distance: number): number {
  return clamp((startAltitude + 1.5) * startDistance / Math.max(distance, 1) - 1.5, 0, MAX_ALTITUDE_M);
}

export function verticalFov(aspect: number): number {
  const fov = aspect < 1 ? 2 * Math.atan(Math.tan((56 * Math.PI) / 360) / aspect) : (60 * Math.PI) / 180;
  return Math.min(fov, (100 * Math.PI) / 180);
}

export function splitFactor(bufferHeight: number): number {
  return clamp(2.2 * (bufferHeight / 1000), 1.6, 3.4);
}

/** Altitude at which the whole Moon fills a comfortable part of the narrower field of view. */
export function orbitAltitude(fovY: number, aspect: number): number {
  const horizontal = 2 * Math.atan(Math.tan(fovY / 2) * aspect);
  const half = (0.56 * Math.min(fovY, horizontal)) / 2;
  return MOON_RADIUS_M / Math.sin(half) - MOON_RADIUS_M;
}

export function planFlight(cam: Camera, featureDir: Vec3, diameterKm: number): Flight {
  const hTarget = clamp(diameterKm * 1000 * 1.7, 2500, 9e6);
  const pitched = autoPitch(hTarget);
  const back = Math.abs(pitched) > 1.45 ? 0 : hTarget / Math.tan(Math.abs(pitched)) / MOON_RADIUS_M;
  const north = northOf(featureDir);
  const uTarget = nrm(sub(scl(featureDir, Math.cos(back)), scl(north, Math.sin(back))));
  const separation = Math.acos(clamp(dot(cam.u, uTarget), -1, 1));
  return {
    t: 0,
    u0: cloneVec3(cam.u),
    h0: cam.h,
    uTarget,
    hTarget,
    pitch0: cam.pitchOff,
    dur: clamp(1.6 + separation * 1.1, 1.6, 4.5),
  };
}

/** Advances the flight. Returns true once the flight has arrived and should be dropped. */
export function stepFlight(cam: Camera, flight: Flight, dt: number): boolean {
  flight.t = Math.min(1, flight.t + dt / flight.dur);
  const e = flight.t < 0.5 ? 4 * flight.t ** 3 : 1 - (-2 * flight.t + 2) ** 3 / 2;
  cam.u = slerp(flight.u0, flight.uTarget, e);
  const ang = Math.acos(clamp(dot(flight.u0, flight.uTarget), -1, 1));
  const peak = Math.log(Math.max(flight.h0, flight.hTarget, ang * MOON_RADIUS_M * 0.7 + 1));
  const start = Math.log(flight.h0 + 1);
  const end = Math.log(flight.hTarget + 1);
  const lin = start + (end - start) * e;
  const bump = Math.max(0, peak - Math.max(start, end)) * Math.sin(Math.PI * e);
  cam.h = Math.exp(lin + bump) - 1;
  const heading = northOf(cam.u);
  cam.f = nrm(add(scl(cam.f, 1 - e), scl(heading, e)));
  cam.pitchOff = flight.pitch0 * (1 - e);
  reorth(cam);
  return flight.t >= 1;
}

export function followGround(smoothed: number | null, sample: number, dt: number): { smoothed: number; ground: number } {
  let next = smoothed === null ? sample : smoothed + (sample - smoothed) * (1 - Math.exp(-dt * 10));
  if (Math.abs(sample - next) < 1e-4) next = sample;
  return { smoothed: next, ground: Math.max(next, sample) };
}

export interface SunSample {
  direction: Vec3;
  exposure: number;
}

export function sunTarget(cameraDir: Vec3, altitude: number): SunSample {
  let east = crs([0, 0, 1], cameraDir);
  if (len(east) < 1e-6) east = crs([1, 0, 0], cameraDir);
  east = nrm(east);
  const t = sstep(Math.log10(2000), Math.log10(2.5e6), Math.log10(altitude + 1));
  const elevation = ((18 + (62 - 18) * t) * Math.PI) / 180;
  const direction = nrm(add(scl(east, -Math.cos(elevation)), scl(cameraDir, Math.sin(elevation))));
  const mu0 = Math.sin(elevation);
  const exposure = 0.86 / Math.pow((0.72 * 2 * mu0) / (mu0 + 1) + 0.28 * mu0, 0.75);
  return { direction, exposure };
}

export function dampDirection(current: Vec3 | null, target: Vec3, dt: number): Vec3 {
  if (!current) return target;
  const k = 1 - Math.exp(-dt * 4);
  let next = nrm(add(scl(current, 1 - k), scl(target, k)));
  const settled =
    Math.abs(next[0] - target[0]) + Math.abs(next[1] - target[1]) + Math.abs(next[2] - target[2]) < 5e-4;
  if (settled) next = target;
  return next;
}
