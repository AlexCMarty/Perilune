import { EYE_CLEARANCE_M, SHADOW_MAP_PX, type Vec3 } from '../geo/constants';
import type { Camera } from '../geo/camera';
import { add, crs, dot, len, nrm, scl } from '../geo/vec';

export interface ShadowFrame {
  M: Float32Array;
  texel: number;
  bias: number;
  lx: Vec3;
  ly: Vec3;
  c: Vec3;
  r: number;
  D: number;
}

export function createShadowFrame(): ShadowFrame {
  return {
    M: new Float32Array(16),
    texel: 1,
    bias: 0,
    lx: [1, 0, 0],
    ly: [0, 1, 0],
    c: [0, 0, 0],
    r: 1,
    D: 1,
  };
}

/** Orthographic light matrix, texel-snapped under the camera, in camera-relative coordinates. */
export function writeLightMatrix(sh: ShadowFrame, lightDir: Vec3, cam: Camera, radius: number, resolution = SHADOW_MAP_PX): void {
  let lx = crs(lightDir, cam.u);
  if (len(lx) < 1e-6) lx = crs(lightDir, [1, 0, 0]);
  lx = nrm(lx);
  const ly = crs(lightDir, lx);
  const ground = scl(cam.u, -(cam.h + EYE_CLEARANCE_M));
  const worldGround = add(cam.eye, ground);
  const texel = (2 * radius) / resolution;
  const cx = dot(worldGround, lx);
  const cy = dot(worldGround, ly);
  const dx = Math.floor(cx / texel) * texel - cx;
  const dy = Math.floor(cy / texel) * texel - cy;
  const c = add(ground, add(scl(lx, dx), scl(ly, dy)));
  const depth = Math.max(4 * radius, 1500);
  sh.bias = (texel * 1.2) / (2 * depth);
  const m = sh.M;
  m[0] = lx[0] / radius; m[4] = lx[1] / radius; m[8] = lx[2] / radius; m[12] = -dot(lx, c) / radius;
  m[1] = ly[0] / radius; m[5] = ly[1] / radius; m[9] = ly[2] / radius; m[13] = -dot(ly, c) / radius;
  m[2] = -lightDir[0] / depth; m[6] = -lightDir[1] / depth; m[10] = -lightDir[2] / depth; m[14] = dot(lightDir, c) / depth;
  m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1;
  sh.texel = texel;
  sh.lx = lx;
  sh.ly = ly;
  sh.c = c;
  sh.r = radius;
  sh.D = depth;
}

export function shadowHits(sh: ShadowFrame, lightDir: Vec3, bounds: readonly [Vec3, number], eye: Vec3): boolean {
  const [center, radius] = bounds;
  const dx = center[0] - eye[0] - sh.c[0];
  const dy = center[1] - eye[1] - sh.c[1];
  const dz = center[2] - eye[2] - sh.c[2];
  const reach = sh.r + radius;
  return Math.abs(sh.lx[0] * dx + sh.lx[1] * dy + sh.lx[2] * dz) <= reach
    && Math.abs(sh.ly[0] * dx + sh.ly[1] * dy + sh.ly[2] * dz) <= reach
    && Math.abs(lightDir[0] * dx + lightDir[1] * dy + lightDir[2] * dz) <= sh.D + radius;
}

export function sameSequence<T>(a: ArrayLike<T>, b: ArrayLike<T>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
