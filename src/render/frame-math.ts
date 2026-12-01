import { IMAGE_LEVELS, type Vec3 } from '../geo/constants';
import type { Camera } from '../geo/camera';
import { sstep } from '../geo/vec';

export interface Tune {
  noiseK: number;
  quad: number;
  err: number;
}

export const OPT_NAMES = [
  'demand',
  'shCull',
  'shCache',
  'earlyZ',
  'skipUnlit',
  'octStart',
  'texNoise',
  'decim',
  'horizon',
] as const;

export type OptName = (typeof OPT_NAMES)[number];
export type OptFlags = Record<OptName, 0 | 1>;

export function defaultOpts(legacy: boolean): OptFlags {
  const value: 0 | 1 = legacy ? 0 : 1;
  return {
    demand: value,
    shCull: value,
    shCache: value,
    earlyZ: value,
    skipUnlit: value,
    octStart: value,
    texNoise: value,
    decim: value,
    horizon: value,
  };
}

export function optBits(opt: OptFlags): number {
  let bits = 0;
  OPT_NAMES.forEach((name, index) => {
    if (opt[name]) bits |= 1 << index;
  });
  return bits;
}

export function applyOptPatch(opt: OptFlags, patch: Partial<OptFlags>): void {
  for (const name of OPT_NAMES) {
    const value = patch[name];
    if (value !== undefined) opt[name] = value;
  }
}

export function writeFrameSignature(out: Float64Array, parts: {
  cam: Camera;
  lightDir: Vec3;
  width: number;
  height: number;
  bits: number;
  debugFlags: number;
  showLabels: boolean;
  starCount: number;
  featuresReady: boolean;
  tune: Tune;
}): void {
  const { cam } = parts;
  out[0] = cam.u[0]; out[1] = cam.u[1]; out[2] = cam.u[2];
  out[3] = cam.f[0]; out[4] = cam.f[1]; out[5] = cam.f[2];
  out[6] = cam.h; out[7] = cam.pitchOff; out[8] = cam.ground;
  out[9] = parts.lightDir[0]; out[10] = parts.lightDir[1]; out[11] = parts.lightDir[2];
  out[12] = parts.width; out[13] = parts.height; out[14] = parts.bits;
  out[15] = parts.debugFlags; out[16] = parts.showLabels ? 1 : 0;
  out[17] = parts.starCount; out[18] = parts.featuresReady ? 1 : 0;
  out[19] = parts.tune.noiseK * 1000 + parts.tune.quad * 10 + parts.tune.err * 100;
}

export function signatureDirty(now: Float64Array, last: Float64Array, invalid: boolean, forced: boolean): boolean {
  if (invalid || forced) return true;
  for (let i = 0; i < 20; i++) if (now[i] !== last[i]) return true;
  return false;
}

export function morphRange(level: number, sizeM: number, splitK: number): [number, number] {
  if (level === 0) return [1e12, 1];
  const end = splitK * sizeM * 2 * 0.92;
  const start = end * 0.62;
  return [start, 1 / (end - start)];
}

/** Imagery uv scale and offset for a tile that may be finer than the real texture. */
export function imageryUv(level: number, x: number, y: number, anchorX: number, anchorY: number): [number, number, number, number] {
  if (level > IMAGE_LEVELS) {
    const k = level - IMAGE_LEVELS;
    const n = 1 << k;
    const dx = x - (anchorX << k);
    const dy = y - (anchorY << k);
    return [1 / n, 1 / n, dx / n, (n - 1 - dy) / n];
  }
  return [1, 1, 0, 0];
}

export function parentImageryUv(x: number, y: number): [number, number, number, number] {
  return [0.5, 0.5, (x & 1) * 0.5, (1 - (y & 1)) * 0.5];
}

export function noiseOrigin(center: Vec3): { coarse: Vec3; fine: Vec3 } {
  const wrap = (v: number, m: number): number => ((v % m) + m) % m;
  return {
    coarse: [wrap(center[0], 4096), wrap(center[1], 4096), wrap(center[2], 4096)],
    fine: [wrap(center[0], 64), wrap(center[1], 64), wrap(center[2], 64)],
  };
}

export function shadowStrength(altitude: number, suppressed: boolean): number {
  if (suppressed) return 0;
  return 1 - sstep(9000, 25000, altitude);
}

export function compareLoad(a: readonly [{ L: number }, number], b: readonly [{ L: number }, number]): number {
  return a[0].L - b[0].L || a[1] - b[1];
}

/** The pool is full; stop scanning the want-list. */
export function loadsSaturated(inFlight: number, workerCount: number): boolean {
  return inFlight >= workerCount * 2 + 2;
}

/** This tile cannot start a job yet. Later tiles in the want-list still can. */
export function loadEligible(tile: { L: number; state: number; parentDemReady: boolean }): boolean {
  if (tile.state !== 0) return false;
  if (tile.L > 0 && tile.L <= IMAGE_LEVELS && !tile.parentDemReady) return false;
  return true;
}

export function evictionAge(liveGeoms: number): number {
  return liveGeoms > 900 ? 20 : 240;
}

export function shouldEvict(frameNo: number): boolean {
  return frameNo % 30 === 0;
}
