import { DEM_SIDE, FACE_ARC_M, MESH_SIDE, MOON_RADIUS_M, type Vec3 } from '../geo/constants';
import { dirSTInto } from '../geo/cube';
import { demSample, type DemGrid } from './dem';
import { gatherCandidates, octWeights, proceduralHeight } from './procedural';

export interface TileJob {
  L: number;
  f: number;
  x: number;
  y: number;
  dem: DemGrid;
  demP: DemGrid;
}

export interface TileMesh {
  buf: ArrayBuffer;
  H: Float32Array;
  hmin: number;
  hmax: number;
  center: Vec3;
}

const VERTEX_FLOATS = 11;
const VERTEX_BYTES = 44;

function normalAt(positions: Float64Array, stride: number, i: number, j: number, out: Float64Array): void {
  const left = (j * stride + i - 1) * 3;
  const right = (j * stride + i + 1) * 3;
  const up = ((j - 1) * stride + i) * 3;
  const down = ((j + 1) * stride + i) * 3;
  const ax = (positions[right] ?? 0) - (positions[left] ?? 0);
  const ay = (positions[right + 1] ?? 0) - (positions[left + 1] ?? 0);
  const az = (positions[right + 2] ?? 0) - (positions[left + 2] ?? 0);
  const bx = (positions[up] ?? 0) - (positions[down] ?? 0);
  const by = (positions[up + 1] ?? 0) - (positions[down + 1] ?? 0);
  const bz = (positions[up + 2] ?? 0) - (positions[down + 2] ?? 0);
  let nx = ay * bz - az * by;
  let ny = az * bx - ax * bz;
  let nz = ax * by - ay * bx;
  const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
  out[0] = nx * inv;
  out[1] = ny * inv;
  out[2] = nz * inv;
}

/**
 * Build one terrain tile: real elevations (bicubic) plus procedural craters,
 * with a coarser morph target for CDLOD. The returned buffer is interleaved
 * position, morph position, two packed normals, and a uv. Skirts follow the grid.
 */
export function buildTile(job: TileJob): TileMesh {
  const { L, f, x, y, dem, demP } = job;
  const size = 2 / (1 << L);
  const s0 = -1 + x * size;
  const t0 = -1 + y * size;
  const spacing = FACE_ARC_M / (1 << L) / (MESH_SIDE - 1);
  const demSpacing = FACE_ARC_M / (1 << dem.L) / (DEM_SIDE - 1);
  const parentSpacing = FACE_ARC_M / (1 << demP.L) / (DEM_SIDE - 1);
  const weights = octWeights(spacing, demSpacing);
  const parentWeights = L > 0 ? octWeights(spacing * 2, parentSpacing) : weights;
  const centreDir = new Float64Array(3);
  dirSTInto(f, s0 + size / 2, t0 + size / 2, centreDir);
  const centreHeight = demSample(dem, s0 + size / 2, t0 + size / 2);
  const ccx = centreDir[0]! * (MOON_RADIUS_M + centreHeight);
  const ccy = centreDir[1]! * (MOON_RADIUS_M + centreHeight);
  const ccz = centreDir[2]! * (MOON_RADIUS_M + centreHeight);
  const ext = (FACE_ARC_M / (1 << L)) * 1.5;
  const ownCandidates = gatherCandidates(
    centreDir[0]! * MOON_RADIUS_M,
    centreDir[1]! * MOON_RADIUS_M,
    centreDir[2]! * MOON_RADIUS_M,
    ext,
    weights,
  );
  const parentCandidates = L > 0
    ? gatherCandidates(centreDir[0]! * MOON_RADIUS_M, centreDir[1]! * MOON_RADIUS_M, centreDir[2]! * MOON_RADIUS_M, ext, parentWeights)
    : ownCandidates;

  const extended = MESH_SIDE + 2;
  const positions = new Float64Array(extended * extended * 3);
  const heights = new Float32Array(MESH_SIDE * MESH_SIDE);
  const radial = new Float64Array(3);
  for (let j = -1; j <= MESH_SIDE; j++) {
    for (let i = -1; i <= MESH_SIDE; i++) {
      const s = s0 + (size * i) / (MESH_SIDE - 1);
      const t = t0 + size * (1 - j / (MESH_SIDE - 1));
      dirSTInto(f, s, t, radial);
      let h = demSample(dem, s, t);
      h += proceduralHeight(radial[0]! * MOON_RADIUS_M, radial[1]! * MOON_RADIUS_M, radial[2]! * MOON_RADIUS_M, radial[0]!, radial[1]!, radial[2]!, weights, ownCandidates);
      const k = ((j + 1) * extended + (i + 1)) * 3;
      const radius = MOON_RADIUS_M + h;
      positions[k] = radial[0]! * radius - ccx;
      positions[k + 1] = radial[1]! * radius - ccy;
      positions[k + 2] = radial[2]! * radius - ccz;
      if (i >= 0 && j >= 0 && i < MESH_SIDE && j < MESH_SIDE) heights[j * MESH_SIDE + i] = h;
    }
  }

  const coarseSide = (MESH_SIDE + 1) / 2;
  const coarseExtended = coarseSide + 2;
  const coarsePositions = new Float64Array(coarseExtended * coarseExtended * 3);
  for (let j = -1; j <= coarseSide; j++) {
    for (let i = -1; i <= coarseSide; i++) {
      const s = s0 + (size * (2 * i)) / (MESH_SIDE - 1);
      const t = t0 + size * (1 - (2 * j) / (MESH_SIDE - 1));
      dirSTInto(f, s, t, radial);
      let h = demSample(L > 0 ? demP : dem, s, t);
      h += proceduralHeight(radial[0]! * MOON_RADIUS_M, radial[1]! * MOON_RADIUS_M, radial[2]! * MOON_RADIUS_M, radial[0]!, radial[1]!, radial[2]!, parentWeights, parentCandidates);
      const k = ((j + 1) * coarseExtended + (i + 1)) * 3;
      const radius = MOON_RADIUS_M + h;
      coarsePositions[k] = radial[0]! * radius - ccx;
      coarsePositions[k + 1] = radial[1]! * radius - ccy;
      coarsePositions[k + 2] = radial[2]! * radius - ccz;
    }
  }

  const coarseNormals = new Float32Array(coarseSide * coarseSide * 3);
  const coarseVerts = new Float64Array(coarseSide * coarseSide * 3);
  const tmpNormal = new Float64Array(3);
  for (let j = 0; j < coarseSide; j++) {
    for (let i = 0; i < coarseSide; i++) {
      normalAt(coarsePositions, coarseExtended, i + 1, j + 1, tmpNormal);
      const k = (j * coarseSide + i) * 3;
      const source = ((j + 1) * coarseExtended + (i + 1)) * 3;
      coarseNormals[k] = tmpNormal[0]!;
      coarseNormals[k + 1] = tmpNormal[1]!;
      coarseNormals[k + 2] = tmpNormal[2]!;
      coarseVerts[k] = coarsePositions[source]!;
      coarseVerts[k + 1] = coarsePositions[source + 1]!;
      coarseVerts[k + 2] = coarsePositions[source + 2]!;
    }
  }
  normalAt(positions, extended, 1 + (MESH_SIDE >> 1), 1 + (MESH_SIDE >> 1), tmpNormal);
  const outward = (tmpNormal[0]! * centreDir[0]! + tmpNormal[1]! * centreDir[1]! + tmpNormal[2]! * centreDir[2]!) < 0 ? -1 : 1;

  const vertexCount = MESH_SIDE * MESH_SIDE + 4 * MESH_SIDE;
  const buf = new ArrayBuffer(vertexCount * VERTEX_BYTES);
  const f32 = new Float32Array(buf);
  const i16 = new Int16Array(buf);
  const u16 = new Uint16Array(buf);
  const put = (
    vertex: number,
    px: number, py: number, pz: number,
    mx: number, my: number, mz: number,
    n0: number, n1: number, n2: number,
    m0: number, m1: number, m2: number,
    u: number, v: number,
  ): void => {
    const floatAt = vertex * VERTEX_FLOATS;
    f32[floatAt] = px;
    f32[floatAt + 1] = py;
    f32[floatAt + 2] = pz;
    f32[floatAt + 3] = mx;
    f32[floatAt + 4] = my;
    f32[floatAt + 5] = mz;
    const shortAt = vertex * 22 + 12;
    const pack = 32767 * outward;
    i16[shortAt] = Math.round(n0 * pack);
    i16[shortAt + 1] = Math.round(n1 * pack);
    i16[shortAt + 2] = Math.round(n2 * pack);
    i16[shortAt + 3] = 0;
    i16[shortAt + 4] = Math.round(m0 * pack);
    i16[shortAt + 5] = Math.round(m1 * pack);
    i16[shortAt + 6] = Math.round(m2 * pack);
    i16[shortAt + 7] = 0;
    u16[shortAt + 8] = Math.round(u * 65535);
    u16[shortAt + 9] = Math.round(v * 65535);
  };

  const morphPos = new Float64Array(3);
  const morphNrm = new Float64Array(3);
  const accumulate = (ci: number, cj: number): void => {
    const k = (cj * coarseSide + ci) * 3;
    morphPos[0] += coarseVerts[k] ?? 0;
    morphPos[1] += coarseVerts[k + 1] ?? 0;
    morphPos[2] += coarseVerts[k + 2] ?? 0;
    morphNrm[0] += coarseNormals[k] ?? 0;
    morphNrm[1] += coarseNormals[k + 1] ?? 0;
    morphNrm[2] += coarseNormals[k + 2] ?? 0;
  };
  const morphOf = (i: number, j: number): void => {
    morphPos[0] = morphPos[1] = morphPos[2] = 0;
    morphNrm[0] = morphNrm[1] = morphNrm[2] = 0;
    const oi = i & 1;
    const oj = j & 1;
    const ci = i >> 1;
    const cj = j >> 1;
    let n = 1;
    if (!oi && !oj) accumulate(ci, cj);
    else if (oi && !oj) { accumulate(ci, cj); accumulate(ci + 1, cj); n = 2; }
    else if (!oi && oj) { accumulate(ci, cj); accumulate(ci, cj + 1); n = 2; }
    else { accumulate(ci, cj + 1); accumulate(ci + 1, cj); n = 2; }
    morphPos[0] /= n;
    morphPos[1] /= n;
    morphPos[2] /= n;
    const inv = 1 / Math.hypot(morphNrm[0], morphNrm[1], morphNrm[2]);
    morphNrm[0] *= inv;
    morphNrm[1] *= inv;
    morphNrm[2] *= inv;
  };

  let hmin = 1e9;
  let hmax = -1e9;
  for (let j = 0; j < MESH_SIDE; j++) {
    for (let i = 0; i < MESH_SIDE; i++) {
      const source = ((j + 1) * extended + (i + 1)) * 3;
      normalAt(positions, extended, i + 1, j + 1, tmpNormal);
      morphOf(i, j);
      put(
        j * MESH_SIDE + i,
        positions[source]!, positions[source + 1]!, positions[source + 2]!,
        morphPos[0], morphPos[1], morphPos[2],
        tmpNormal[0]!, tmpNormal[1]!, tmpNormal[2]!,
        morphNrm[0], morphNrm[1], morphNrm[2],
        i / (MESH_SIDE - 1), j / (MESH_SIDE - 1),
      );
      const h = heights[j * MESH_SIDE + i] ?? 0;
      if (h < hmin) hmin = h;
      if (h > hmax) hmax = h;
    }
  }

  const skirt = Math.max(2, (FACE_ARC_M / (1 << L)) * 0.012);
  const edge = (e: number, k: number): [number, number] =>
    e === 0 ? [k, 0] : e === 1 ? [k, MESH_SIDE - 1] : e === 2 ? [0, k] : [MESH_SIDE - 1, k];
  for (let e = 0; e < 4; e++) {
    for (let k = 0; k < MESH_SIDE; k++) {
      const [i, j] = edge(e, k);
      const source = ((j + 1) * extended + (i + 1)) * 3;
      dirSTInto(f, s0 + (size * i) / (MESH_SIDE - 1), t0 + size * (1 - j / (MESH_SIDE - 1)), radial);
      normalAt(positions, extended, i + 1, j + 1, tmpNormal);
      morphOf(i, j);
      put(
        MESH_SIDE * MESH_SIDE + e * MESH_SIDE + k,
        positions[source]! - radial[0]! * skirt,
        positions[source + 1]! - radial[1]! * skirt,
        positions[source + 2]! - radial[2]! * skirt,
        morphPos[0] - radial[0]! * skirt,
        morphPos[1] - radial[1]! * skirt,
        morphPos[2] - radial[2]! * skirt,
        tmpNormal[0]!, tmpNormal[1]!, tmpNormal[2]!,
        morphNrm[0], morphNrm[1], morphNrm[2],
        i / (MESH_SIDE - 1), j / (MESH_SIDE - 1),
      );
    }
  }
  return { buf, H: heights, hmin, hmax, center: [ccx, ccy, ccz] };
}
