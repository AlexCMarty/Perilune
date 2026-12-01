import { describe, expect, it } from 'vitest';
import { createCamera } from '../src/geo/camera';
import { MOON_RADIUS_M, type Vec3 } from '../src/geo/constants';
import { viewBasis } from '../src/geo/matrices';
import { nrm, sub } from '../src/geo/vec';
import { isPlaceClick, PLACE_CLICK_TRAVEL_PX } from '../src/input/intent';
import {
  appendPin,
  clearActivePins,
  clearLabel,
  countActivePins,
  measureLabelPoint,
  pinSegments,
  removeLastPin,
  segmentReadout,
  surfaceDistance,
  undoRecentPins,
  type PinState,
  type SurfacePin,
} from '../src/measure/pins';
import { pickSurface, pointerRay, projectSurface, raySphere } from '../src/measure/pick';

const R = MOON_RADIUS_M;

function pin(color: SurfacePin['color'], position: Vec3, placedAt: number): SurfacePin {
  return { color, position, placedAt };
}

function state(color: PinState['pinColor'], pins: SurfacePin[] = []): PinState {
  return { pinColor: color, pins };
}

describe('pin chains', () => {
  it('connects consecutive pins of one colour and leaves other colours alone', () => {
    const redA = pin('red', [R, 0, 0], 1);
    const green = pin('green', [0, R, 0], 2);
    const redB = pin('red', [0, 0, R], 3);
    const redC = pin('red', [0, 0, -R], 4);
    const segments = pinSegments([redA, green, redB, redC]);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ a: redA, b: redB });
    expect(segments[1]).toEqual({ a: redB, b: redC });
  });

  it('draws two lines for three pins and four lines for five', () => {
    const reds = [0, 1, 2, 3, 4].map((i) => pin('red', [R, i, 0], i));
    expect(pinSegments(reds.slice(0, 3))).toHaveLength(2);
    expect(pinSegments(reds)).toHaveLength(4);
    expect(pinSegments(reds.slice(0, 1))).toHaveLength(0);
  });

  it('removes and clears only the active colour', () => {
    const pins = state('red');
    appendPin(pins, [R, 0, 0], 1);
    appendPin(pins, [0, R, 0], 2);
    pins.pinColor = 'blue';
    appendPin(pins, [0, 0, R], 3);
    pins.pinColor = 'red';
    expect(removeLastPin(pins)).toBe(true);
    expect(pins.pins.map((item) => item.color)).toEqual(['red', 'blue']);
    expect(clearActivePins(pins)).toBe(true);
    expect(pins.pins.map((item) => item.color)).toEqual(['blue']);
    expect(countActivePins(pins)).toBe(0);
    expect(removeLastPin(pins)).toBe(false);
    expect(clearActivePins(pins)).toBe(false);
  });

  it('drops only the pins that belong to a double-click', () => {
    const pins = state('red', [
      pin('red', [R, 0, 0], 0),
      pin('red', [0, R, 0], 800),
      pin('blue', [0, -R, 0], 950),
      pin('red', [0, 0, R], 900),
    ]);
    expect(undoRecentPins(pins, 900, 500, 2)).toBe(2);
    expect(pins.pins.map((item) => item.placedAt)).toEqual([0, 950]);
    expect(undoRecentPins(pins, 900, 500, 2)).toBe(0);
  });
});

describe('surface distance', () => {
  it('measures the arc at the mean radius of the two pins', () => {
    const theta = 10_000 / R;
    const a: Vec3 = [R, 0, 0];
    const b: Vec3 = [Math.cos(theta) * R, Math.sin(theta) * R, 0];
    expect(surfaceDistance(a, b)).toBeCloseTo(10_000, 3);
    expect(segmentReadout(a, b)).toBe('10.0 km');

    const raised = R + 1000;
    const high: Vec3 = [Math.cos(theta) * raised, Math.sin(theta) * raised, 0];
    expect(surfaceDistance(a, high)).toBeCloseTo(theta * (R + raised) / 2, 3);
    expect(surfaceDistance(a, a)).toBe(0);
  });

  it('puts the distance label above the midpoint of the line', () => {
    const flat = measureLabelPoint(0, 100, 200, 100);
    expect(flat.x).toBeCloseTo(100, 5);
    expect(flat.y).toBeLessThan(100);

    const diagonal = measureLabelPoint(0, 0, 100, 40);
    expect(diagonal.y).toBeLessThan(20);

    const vertical = measureLabelPoint(40, 0, 40, 80);
    expect(vertical.y).toBeCloseTo(40, 5);
    expect(vertical.x).not.toBeCloseTo(40, 5);

    const wide = measureLabelPoint(40, 0, 40, 80, 8, { width: 70, height: 14 });
    expect(Math.abs(wide.x - 40)).toBeCloseTo(8 + 35, 5);
    expect(wide.y).toBeCloseTo(40, 5);
  });

  it('slides a later label off one that is already placed', () => {
    const first = { x: 100, y: 100, width: 60, height: 14 };
    const moved = clearLabel({ x: 100, y: 100 }, 60, 14, [first], { x: 0, y: -1 });
    expect(moved.y).toBeLessThan(100 - 14);
    expect(moved.x).toBeCloseTo(100, 5);
  });
});

describe('surface picking', () => {
  it('intersects a ray with a sphere', () => {
    expect(raySphere([0, 0, 0], [1, 0, 0], R)).toBeCloseTo(R, 3);
    expect(raySphere([R + 100, 0, 0], [-1, 0, 0], R)).toBeCloseTo(100, 3);
    expect(raySphere([R + 100, 0, 0], [1, 0, 0], R)).toBeNull();
  });

  it('plants a pin on the terrain the ray actually meets', () => {
    const down = pickSurface([R + 10_000, 0, 0], [-1, 0, 0], () => 2500);
    expect(down?.[0]).toBeCloseTo(R + 2500, 0);
    expect(Math.abs(down?.[1] ?? 1)).toBeLessThan(1);
    expect(Math.abs(down?.[2] ?? 1)).toBeLessThan(1);

    const theta = (20 * Math.PI) / 180;
    const surface: Vec3 = [Math.cos(theta) * R, Math.sin(theta) * R, 0];
    const eye: Vec3 = [R + 500_000, 0, 0];
    const hit = pickSurface(eye, nrm(sub(surface, eye)), () => 0);
    expect(hit).not.toBeNull();
    if (!hit) return;
    const miss = Math.hypot(hit[0] - surface[0], hit[1] - surface[1], hit[2] - surface[2]);
    expect(miss).toBeLessThan(2);

    const unloaded = pickSurface([R + 10_000, 0, 0], [-1, 0, 0], () => null);
    expect(unloaded?.[0]).toBeCloseTo(R, 0);

    const low = pickSurface([R + 200, 0, 0], [-1, 0, 0], () => -500);
    expect(low?.[0]).toBeCloseTo(R - 500, 0);
  });

  it('ignores clicks that miss the Moon', () => {
    expect(pickSurface([R + 10_000, 0, 0], [1, 0, 0], () => 0)).toBeNull();
    expect(pickSurface([R + 50_000, R + 50_000, 0], [0, 1, 0], () => 0)).toBeNull();
  });

  it('projects visible surface points and hides the far side', () => {
    const eye: Vec3 = [R + 1000, 0, 0];
    const basis = { fwd: [-1, 0, 0] as Vec3, up: [0, 0, 1] as Vec3, right: [0, 1, 0] as Vec3 };
    const center = projectSurface([R, 0, 0], eye, basis, Math.PI / 3, 800, 600);
    expect(center).toEqual({ x: 400, y: 300 });

    const side = projectSurface([R, 1000, 0], eye, basis, Math.PI / 3, 800, 600);
    expect(side).not.toBeNull();
    expect(side?.y).toBeCloseTo(300, 4);
    expect((side?.x ?? 0) > 400).toBe(true);

    expect(projectSurface([R + 5000, 0, 0], eye, basis, Math.PI / 3, 800, 600)).toBeNull();
    expect(projectSurface([-R, 0, 0], eye, basis, Math.PI / 3, 800, 600)).toBeNull();
  });

  it('aims a screen-centre click along the view direction', () => {
    const cam = createCamera(1000);
    cam.u = [1, 0, 0];
    cam.f = [0, 1, 0];
    cam.pitchOff = 0;
    const ray = pointerRay(400, 300, { left: 0, top: 0, width: 800, height: 600 }, viewBasis(cam), Math.PI / 3);
    const forward = viewBasis(cam).fwd;
    expect(ray[0]).toBeCloseTo(forward[0], 6);
    expect(ray[1]).toBeCloseTo(forward[1], 6);
    expect(ray[2]).toBeCloseTo(forward[2], 6);
  });
});

describe('pin clicks', () => {
  it('accepts a short still click and rejects a drag', () => {
    expect(isPlaceClick(120, 2)).toBe(true);
    expect(isPlaceClick(120, PLACE_CLICK_TRAVEL_PX)).toBe(false);
    expect(isPlaceClick(120, 30)).toBe(false);
    expect(isPlaceClick(2000, 1)).toBe(false);
  });
});
