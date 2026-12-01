import { FAR_CLIP_M, NEAR_CLIP_M, type Vec3 } from './constants';
import { pitchAngle, type Camera } from './camera';
import { add, crs, scl } from './vec';

export interface ViewBasis {
  fwd: Vec3;
  up: Vec3;
  right: Vec3;
}

export type Vec4 = [number, number, number, number];

export function viewBasis(cam: Camera): ViewBasis {
  const pitch = pitchAngle(cam);
  const fwd = add(scl(cam.f, Math.cos(pitch)), scl(cam.u, Math.sin(pitch)));
  const up = add(scl(cam.f, -Math.sin(pitch)), scl(cam.u, Math.cos(pitch)));
  const right = crs(fwd, up);
  return { fwd, up, right };
}

/** Column-major view-projection. The view origin is the eye, so positions are camera-relative. */
export function viewProjection(basis: ViewBasis, fovY: number, width: number, height: number): Float32Array {
  const near = NEAR_CLIP_M;
  const far = FAR_CLIP_M;
  const fy = 1 / Math.tan(fovY / 2);
  const aspect = width / height;
  const view = [
    basis.right[0], basis.up[0], -basis.fwd[0], 0,
    basis.right[1], basis.up[1], -basis.fwd[1], 0,
    basis.right[2], basis.up[2], -basis.fwd[2], 0,
    0, 0, 0, 1,
  ];
  const projection = [
    fy / aspect, 0, 0, 0,
    0, fy, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0,
  ];
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const p = projection[k * 4 + row];
        const v = view[col * 4 + k];
        if (p === undefined || v === undefined) throw new RangeError('matrix index');
        sum += p * v;
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function matRow(m: ArrayLike<number>, row: number): Vec4 {
  const a = m[row];
  const b = m[4 + row];
  const c = m[8 + row];
  const d = m[12 + row];
  if (a === undefined || b === undefined || c === undefined || d === undefined) {
    throw new RangeError('view-projection matrix is shorter than 16 elements');
  }
  return [a, b, c, d];
}

/** Left, right, bottom, and top frustum planes in camera-relative space. */
export function frustumPlanes(matrix: ArrayLike<number>): Vec4[] {
  const x = matRow(matrix, 0);
  const y = matRow(matrix, 1);
  const w = matRow(matrix, 3);
  const planes: Vec4[] = [];
  const terms: readonly (readonly [Vec4, number])[] = [
    [x, 1],
    [x, -1],
    [y, 1],
    [y, -1],
  ];
  for (const [axis, sign] of terms) {
    const raw: Vec4 = [
      w[0] + sign * axis[0],
      w[1] + sign * axis[1],
      w[2] + sign * axis[2],
      w[3] + sign * axis[3],
    ];
    const scale = Math.hypot(raw[0], raw[1], raw[2]);
    planes.push([raw[0] / scale, raw[1] / scale, raw[2] / scale, raw[3] / scale]);
  }
  return planes;
}

export function logDepthCoef(): number {
  return 2 / Math.log2(FAR_CLIP_M + 1) / 2;
}
