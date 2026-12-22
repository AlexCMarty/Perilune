import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyKeyZoom,
  applyTranslation,
  applyWheelZoom,
  autoPitch,
  createCamera,
  dampDirection,
  followGround,
  moveForward,
  northOf,
  orbitAltitude,
  pinchAltitude,
  pitchAngle,
  planFlight,
  resetView,
  splitFactor,
  stepFlight,
  sunTarget,
  verticalFov,
  yaw,
} from '../src/geo/camera';
import { DEM_SIDE, ELEVATION_LEVELS, FACE_ARC_M, FACES, IMAGE_LEVELS, IMAGE_TILE_PX, MOON_RADIUS_M, PACKED_IMAGE_LEVELS } from '../src/geo/constants';
import { dirST, faceOf, latLonToDir } from '../src/geo/cube';
import { frustumPlanes, viewBasis, viewProjection } from '../src/geo/matrices';
import { cellOf } from '../src/tiles/cell';
import { add, clamp, crs, dot, len, nrm, slerp, sub } from '../src/geo/vec';
import { formatDistance, formatPosition } from '../src/format/readout';

const unit = (v: [number, number, number]) => Math.abs(len(v) - 1) < 1e-9;

describe('vectors', () => {
  it('builds an orthonormal frame', () => {
    const x: [number, number, number] = [1, 0, 0];
    const y: [number, number, number] = [0, 1, 0];
    const z = crs(x, y);
    expect(z).toEqual([0, 0, 1]);
    expect(dot(x, y)).toBe(0);
    expect(len(nrm([3, 0, 4]))).toBeCloseTo(1, 12);
    expect(add(x, y)).toEqual([1, 1, 0]);
    expect(sub(y, x)).toEqual([-1, 1, 0]);
    expect(clamp(5, 0, 1)).toBe(1);
  });

  it('slerps endpoints', () => {
    const a: [number, number, number] = [1, 0, 0];
    const b: [number, number, number] = [0, 1, 0];
    expect(slerp(a, b, 0)).toEqual(a);
    expect(len(slerp(a, b, 0.5))).toBeCloseTo(1, 12);
    expect(slerp(a, a, 0.3)).toBe(a);
  });
});

describe('cube sphere', () => {
  it('matches the face table committed in the tiler', () => {
    const py = readFileSync(new URL('../pipeline/cube.py', import.meta.url), 'utf8');
    expect(py).toContain(`R_MOON = ${MOON_RADIUS_M}.0`);
    expect(py).toContain(`P_IMG = ${IMAGE_TILE_PX}`);
    expect(py).toContain(`G_DEM = ${DEM_SIDE}`);
    expect(py).toContain(`MAX_IMG_LEVEL = ${IMAGE_LEVELS}`);
    expect(py).toContain(`MAX_WAC_LEVEL = ${PACKED_IMAGE_LEVELS}`);
    expect(py).toContain(`MAX_DEM_LEVEL = ${ELEVATION_LEVELS}`);
    expect(IMAGE_LEVELS).toBeGreaterThan(PACKED_IMAGE_LEVELS);
    for (let level = 5; level <= IMAGE_LEVELS; level++) {
      expect(py).toContain(`${level}: '${cellOf(level, 0, 0, 0)[0].split('/')[0]}'`);
    }
    for (const face of FACES) {
      for (const axis of face) expect(py).toContain(`(${axis.join(', ')})`);
    }
    expect(FACE_ARC_M).toBeCloseTo((Math.PI / 2) * MOON_RADIUS_M, 6);
  });

  it('round-trips face coordinates', () => {
    for (let face = 0; face < 6; face++) {
      for (const s of [-0.8, -0.2, 0, 0.45]) {
        for (const t of [-0.6, 0, 0.7]) {
          const [f, ss, tt] = faceOf(dirST(face, s, t));
          expect(f).toBe(face);
          expect(ss).toBeCloseTo(s, 8);
          expect(tt).toBeCloseTo(t, 8);
        }
      }
    }
  });

  it('places the prime meridian on +X and the north pole on +Z', () => {
    expect(latLonToDir(0, 0)[0]).toBeCloseTo(1, 12);
    expect(latLonToDir(90, 0)[2]).toBeCloseTo(1, 12);
    expect(dirST(0, 0, 0)).toEqual([1, 0, 0]);
    expect(dirST(4, 0, 0)).toEqual([0, 0, 1]);
  });
});

describe('camera', () => {
  it('keeps heading tangent while moving and turning', () => {
    const cam = createCamera(10_000);
    moveForward(cam, 0.2);
    yaw(cam, 0.4);
    expect(unit(cam.u)).toBe(true);
    expect(unit(cam.f)).toBe(true);
    expect(dot(cam.u, cam.f)).toBeCloseTo(0, 10);
    resetView(cam);
    expect(dot(cam.f, northOf(cam.u))).toBeCloseTo(1, 8);
  });

  it('finds a tangent at the pole', () => {
    const north = northOf([0, 0, 1]);
    expect(unit(north)).toBe(true);
    expect(Math.abs(north[2])).toBeLessThan(1e-9);
  });

  it('looks further down as altitude increases', () => {
    expect(autoPitch(10)).toBeGreaterThan(autoPitch(1_000_000));
    const cam = createCamera(1_000_000);
    expect(pitchAngle(cam)).toBeGreaterThan(-Math.PI / 2 - 1e-9);
    expect(pitchAngle(cam)).toBeLessThanOrEqual((80 * Math.PI) / 180);
  });

  it('moves forward along the heading and zooms inside the altitude limits', () => {
    const cam = createCamera(1000);
    const before = cam.u[0];
    applyTranslation(cam, 1, 0, 1);
    expect(cam.u[0]).toBeLessThan(before);
    applyKeyZoom(cam, -1, 1);
    expect(cam.h).toBeLessThan(1000);
    applyWheelZoom(cam, -100, 0);
    expect(cam.h).toBeGreaterThanOrEqual(0);
    expect(pinchAltitude(100, 40, 20)).toBeGreaterThan(100);
  });

  it('flies to a feature and arrives', () => {
    const cam = createCamera(2_000_000);
    const flight = planFlight(cam, [0, 1, 0], 80);
    let done = false;
    for (let i = 0; i < 20 && !done; i++) done = stepFlight(cam, flight, flight.dur);
    expect(done).toBe(true);
    expect(cam.h).toBeCloseTo(flight.hTarget, 4);
    expect(dot(nrm(cam.u), flight.uTarget)).toBeCloseTo(1, 5);
  });

  it('smooths the ground sample and settles', () => {
    const first = followGround(null, 10, 0.016);
    expect(first.smoothed).toBe(10);
    const eased = followGround(0, 10, 0.001);
    expect(eased.smoothed).toBeGreaterThan(0);
    expect(eased.smoothed).toBeLessThan(10);
    expect(eased.ground).toBe(10);
  });

  it('puts the sun in the west and damps toward it', () => {
    const sun = sunTarget([1, 0, 0], 100_000);
    expect(len(sun.direction)).toBeCloseTo(1, 10);
    expect(sun.exposure).toBeGreaterThan(0);
    expect(sun.direction[1]).toBeLessThan(0);
    const settled = dampDirection(sun.direction, sun.direction, 1);
    expect(settled).toEqual(sun.direction);
    const moved = dampDirection([0, 0, 1], sun.direction, 0.01);
    expect(len(moved)).toBeCloseTo(1, 10);
  });

  it('widens the field of view on a portrait frame', () => {
    expect(verticalFov(1.5)).toBeCloseTo((60 * Math.PI) / 180, 8);
    expect(verticalFov(0.5)).toBeGreaterThan(verticalFov(1.5));
    expect(splitFactor(1000)).toBeCloseTo(2.2, 8);
    expect(splitFactor(100)).toBe(1.6);
    expect(splitFactor(5000)).toBe(3.4);
    expect(orbitAltitude(verticalFov(1), 1)).toBeGreaterThan(MOON_RADIUS_M);
  });
});

describe('matrices and readouts', () => {
  it('builds four unit frustum planes', () => {
    const cam = createCamera(4_000_000);
    const basis = viewBasis(cam);
    expect(len(basis.fwd)).toBeCloseTo(1, 8);
    expect(Math.abs(dot(basis.fwd, basis.up))).toBeLessThan(1e-8);
    const vp = viewProjection(basis, (60 * Math.PI) / 180, 800, 600);
    expect(vp).toHaveLength(16);
    const planes = frustumPlanes(vp);
    expect(planes).toHaveLength(4);
    for (const plane of planes) expect(Math.hypot(plane[0], plane[1], plane[2])).toBeCloseTo(1, 6);
  });

  it('formats distance and selenographic position', () => {
    expect(formatDistance(0)).toBe('0 m');
    expect(formatDistance(0.5)).toBe('50 cm');
    expect(formatDistance(1)).toBe('1.0 m');
    expect(formatDistance(10)).toBe('10 m');
    expect(formatDistance(1000)).toBe('1.00 km');
    expect(formatDistance(10_000)).toBe('10.0 km');
    expect(formatDistance(1_500_000)).toBe('1,500 km');
    expect(formatPosition([1, 0, 0])).toBe('0.00° N  0.00° E');
    expect(formatPosition([0, 0, 1])).toBe('90.00° N  0.00° E');
    expect(formatPosition([0, 0, -1])).toBe('90.00° S  0.00° E');
    expect(formatPosition([0, -1, 0])).toBe('0.00° N  90.00° W');
  });
});
