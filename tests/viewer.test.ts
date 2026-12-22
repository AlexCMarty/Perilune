import { describe, expect, it } from 'vitest';
import { controlIntent, joystickOffset, registerTap } from '../src/input/intent';
import { placeLabels } from '../src/labels/place';
import { applyBenchLevel, BENCH_CONFIGS } from '../src/perf/bench';
import { diffImage, median } from '../src/perf/stats';
import { octaveMatrixGlsl, terrainFragmentSource, terrainVertexSource } from '../src/gl/shaders';
import {
  compareLoad,
  loadEligible,
  loadsSaturated,
  defaultOpts,
  evictionAge,
  imageryUv,
  morphRange,
  noiseOrigin,
  optBits,
  shadowStrength,
  signatureDirty,
  writeFrameSignature,
} from '../src/render/frame-math';
import { createShadowFrame, shadowHits, writeLightMatrix } from '../src/render/shadow';
import { tileVisible } from '../src/render/visibility';
import { createCamera } from '../src/geo/camera';
import { MOON_RADIUS_M, STRIDES, type Vec3 } from '../src/geo/constants';
import {
  diameterLabel,
  escapeHtml,
  featuresFromCatalog,
  foldName,
  ghostCompletion,
  parseCatalog,
  searchFeatures,
  shortType,
} from '../src/search/features';
import { decodeStarCatalog } from '../src/stars/catalog';
import { cellOf } from '../src/tiles/cell';
import { buildGridMesh } from '../src/tiles/indexes';
import { chooseStride, shadowStride, strideError } from '../src/tiles/stride';
import { MESH_SIDE } from '../src/geo/constants';

describe('bundles, indexes, and strides', () => {
  it('addresses packed atlas cells the way the packer lays them out', () => {
    expect(cellOf(0, 3, 0, 0)).toEqual(['base', 3, 0]);
    expect(cellOf(1, 2, 1, 0)).toEqual(['base', 2, 2]);
    expect(cellOf(2, 1, 3, 1)).toEqual(['l2/1', 3, 2]);
    expect(cellOf(3, 0, 5, 6)).toEqual(['a/0_1_1', 9, 1]);
    expect(cellOf(4, 4, 20, 8)).toEqual(['a/4_2_1', 4, 7]);
    expect(cellOf(5, 0, 10, 9)).toEqual(['b/0_1_1', 2, 6]);
    expect(cellOf(6, 1, 8, 0)).toEqual(['c/1_1_0', 0, 7]);
    expect(cellOf(7, 1, 8, 0)).toEqual(['d/1_1_0', 0, 7]);
    expect(cellOf(8, 2, 9, 3)).toEqual(['e/2_1_0', 1, 4]);
    expect(cellOf(9, 3, 20, 8)).toEqual(['f/3_2_1', 4, 7]);
    expect(cellOf(10, 1, 8, 0)).toEqual(['g/1_1_0', 0, 7]);
  });

  it('builds a complete grid whose full variant matches the unindexed quad count', () => {
    const mesh = buildGridMesh();
    const full = mesh.variants[0]?.[0];
    expect(full?.off).toBe(0);
    expect(full?.count).toBe(64 * 64 * 6 + 4 * 64 * 6);
    const limit = MESH_SIDE * MESH_SIDE + 4 * MESH_SIDE;
    expect(Math.max(...mesh.indices)).toBeLessThan(limit);
    expect(mesh.variants).toHaveLength(STRIDES.length);
  });

  it('reports no error on a flat grid and coarsens a distant edge', () => {
    const flat = new Float32Array(MESH_SIDE * MESH_SIDE);
    expect(strideError(flat, 3, 3)).toBe(0);
    const spiked = new Float32Array(flat);
    spiked[10] = 50;
    expect(strideError(spiked, 2, 2)).toBeGreaterThan(0);
    const matrix = new Float32Array(16);
    matrix[0] = 1;
    matrix[5] = 1;
    matrix[15] = 1;
    const chosen = chooseStride(
      { center: [0, 0, 0], es: [2, 0, 0], et: [0, 2, 0], rr: 0, six: 0, siy: 0 },
      matrix,
      [0, 0, 0],
      800,
      64,
      64,
      8,
      2,
      (ix, iy) => strideError(flat, ix, iy),
    );
    expect(chosen.six).toBeGreaterThan(0);
    expect(shadowStride(64, 100)).toBeGreaterThan(0);
    expect(shadowStride(1, 0.0001)).toBe(0);
  });
});

describe('culling, shadows, and frame signature', () => {
  it('rejects a sphere that sits outside a plane', () => {
    const tile = {
      bounds: [[-5, 0, 0], 1] as [Vec3, number],
      cdir: [-1, 0, 0] as Vec3,
      hmax: 0,
      state: 2,
    };
    const planes = [[1, 0, 0, 0] as [number, number, number, number]];
    expect(tileVisible(tile, [0, 0, 0], [1, 0, 0], null, MOON_RADIUS_M, planes, false)).toBe(false);
    tile.bounds = [[0, 0, 0], 1];
    expect(tileVisible(tile, [0, 0, 0], [1, 0, 0], null, MOON_RADIUS_M, planes, false)).toBe(true);
  });

  it('snaps the light matrix onto the camera-relative centre', () => {
    const cam = createCamera(1000);
    cam.u = [1, 0, 0];
    cam.eye = [MOON_RADIUS_M + 1000, 0, 0];
    const frame = createShadowFrame();
    const light: Vec3 = nrmSafe([0, -1, 1]);
    writeLightMatrix(frame, light, cam, 500);
    expect(frame.M[15]).toBe(1);
    expect(frame.M[3]).toBe(0);
    expect(frame.bias).toBeGreaterThan(0);
    const c = frame.c;
    const x = frame.M[0]! * c[0] + frame.M[4]! * c[1] + frame.M[8]! * c[2] + frame.M[12]!;
    const y = frame.M[1]! * c[0] + frame.M[5]! * c[1] + frame.M[9]! * c[2] + frame.M[13]!;
    expect(x).toBeCloseTo(0, 6);
    expect(y).toBeCloseTo(0, 6);
    expect(shadowHits(frame, light, [[cam.eye[0] + c[0], c[1], c[2]], 10], cam.eye)).toBe(true);
  });

  it('tracks the inputs that change a frame', () => {
    const cam = createCamera(10);
    const now = new Float64Array(24);
    const last = new Float64Array(24);
    const tune = { noiseK: 6, quad: 8, err: 2 };
    const parts = {
      cam, lightDir: [1, 0, 0] as Vec3, width: 10, height: 10, bits: 3, debugFlags: 0,
      showLabels: false, starCount: 4, featuresReady: true, tune,
    };
    writeFrameSignature(now, parts);
    writeFrameSignature(last, parts);
    expect(signatureDirty(now, last, false, false)).toBe(false);
    cam.h = 11;
    writeFrameSignature(now, parts);
    expect(signatureDirty(now, last, false, false)).toBe(true);
    expect(optBits(defaultOpts(false))).toBe(0x1ff);
    expect(optBits(defaultOpts(true))).toBe(0);
    expect(morphRange(0, 100, 2)).toEqual([1e12, 1]);
    expect(imageryUv(8, 5, 6, 6, 1, 1)).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect(imageryUv(3, 1, 0, 2, 0, 0)).toEqual([0.5, 0.5, 0.5, 0.5]);
    expect(imageryUv(7, 9, 4, 7, 9, 4)).toEqual([1, 1, 0, 0]);
    expect(noiseOrigin([-1, 4096, 63]) .fine[2]).toBe(63);
    expect(noiseOrigin([-1, 0, 0]).coarse[0]).toBe(4095);
    expect(shadowStrength(1000, false)).toBe(1);
    expect(shadowStrength(30_000, false)).toBe(0);
    expect(shadowStrength(1000, true)).toBe(0);
  });

  it('orders loads and refuses work the parent elevation cannot support', () => {
    expect(compareLoad([{ L: 2 }, 5], [{ L: 1 }, 9])).toBeGreaterThan(0);
    expect(loadsSaturated(6, 2)).toBe(true);
    expect(loadsSaturated(5, 2)).toBe(false);
    expect(loadEligible({ L: 3, state: 0, parentDemReady: false })).toBe(false);
    expect(loadEligible({ L: 3, state: 0, parentDemReady: true })).toBe(true);
    expect(loadEligible({ L: 7, state: 0, parentDemReady: false })).toBe(false);
    expect(loadEligible({ L: 8, state: 0, parentDemReady: true })).toBe(true);
    expect(evictionAge(1000)).toBe(20);
    expect(evictionAge(10)).toBe(240);
  });
});

describe('search, labels, and input', () => {
  const features = featuresFromCatalog(parseCatalog({
    types: ['Crater, craters', 'Satellite Feature', 'Mare, maria'],
    rows: [
      ['Tycho', 'Tycho', -43.3, -11.36, 85, 0],
      ['Copernicus', 'Copernicus', 9.6, -20.1, 93, 0],
      ['Mare Imbrium', 'Mare Imbrium', 32.8, -15.6, 1145, 2],
      ['Mons Huygens', 'Mons Huygens', 20, -2.9, 40, 0],
      ['Aristarchus', 'Aristarchus', 23.7, -47.4, 40, 0],
      ['Clavius', 'Clavius', -58.4, -14.4, 225, 0],
      ['Plato', 'Plato', 51.6, -9.3, 101, 0],
      ['Oceanus Procellarum', 'Oceanus Procellarum', 18.4, -57.4, 2568, 2],
      ['Tycho A', 'Tycho A', -39, -11, 20, 1],
      ['Alpha', 'Alpha', 1, 1, 12, 0],
      ['Beta', 'Beta', 1, 2, 11, 0],
      ['Gamma', 'Gamma', 1, 3, 10, 0],
      ['Delta', 'Delta', 1, 4, 9, 0],
      ['Epsilon', 'Epsilon', 1, 5, 8, 0],
      ['Zeta', 'Zeta', 1, 6, 7, 0],
      ['Eta', 'Eta', 1, 7, 6, 0],
    ],
  }));

  it('parses the catalogue and ranks matches', () => {
    expect(() => parseCatalog({ types: [], rows: [[1]] })).toThrow(/malformed/);
    expect(foldName('Ératosthène')).toBe('eratosthene');
    expect(shortType(['Satellite Feature'], 0)).toBe('Satellite crater');
    expect(diameterLabel(9.94)).toBe('9.9');
    expect(diameterLabel(10)).toBe('10');
    expect(escapeHtml(`<&>"'`)).toBe('&lt;&amp;&gt;&quot;&#39;');
    expect(searchFeatures(null, 'tycho')).toEqual([]);
    expect(searchFeatures(features, '').map((f) => f.name)).toEqual([
      'Tycho', 'Copernicus', 'Mare Imbrium', 'Mons Huygens', 'Aristarchus', 'Clavius', 'Plato', 'Oceanus Procellarum',
    ]);
    expect(searchFeatures(features, 'tycho').map((f) => f.name)[0]).toBe('Tycho');
    expect(searchFeatures(features, 'tycho').map((f) => f.name)).toContain('Tycho A');
    expect(searchFeatures(features, 'a')).toHaveLength(8);
    expect(ghostCompletion('Ty', 'Tycho')).toBe('Tycho');
    expect(ghostCompletion('zzz', 'Tycho')).toBe('');
  });

  it('places a feature ahead of the camera and drops an overlap', () => {
    const eye: Vec3 = [0, 0, 100_000];
    const basis = { fwd: [0, 0, 1] as Vec3, up: [0, 1, 0] as Vec3, right: [1, 0, 0] as Vec3 };
    const feature = { name: 'Tycho', d: 500, dir: [0, 0, 1] as Vec3 };
    const placed = placeLabels({
      features: [feature, { ...feature, name: 'Tycho B' }],
      eye,
      cameraDir: [0, 0, 1],
      basis,
      ground: 0,
      fovY: Math.PI / 3,
      width: 1000,
      height: 800,
      measure: (name) => name.length * 8,
    });
    expect(placed).toHaveLength(1);
    expect(placed[0]?.name).toBe('Tycho');
    const hidden = placeLabels({
      features: [{ name: 'Far', d: 500, dir: [0, 0, -1] }],
      eye,
      cameraDir: [0, 0, 1],
      basis,
      ground: 0,
      fovY: Math.PI / 3,
      width: 1000,
      height: 800,
      measure: () => 40,
    });
    expect(hidden).toHaveLength(0);
  });

  it('reads keys, taps, and the joystick', () => {
    const keys = new Set(['KeyW', 'KeyA', 'Space']);
    expect(controlIntent(keys, 0, 0)).toEqual({ forward: 1, side: -1, zoom: 1 });
    expect(controlIntent(keys, 0.5, 0).side).toBeCloseTo(-0.5, 8);
    const first = registerTap({ lastTap: 0, tapPos: null }, 1000, 10, 10, 40, 1);
    expect(first.reset).toBe(false);
    const second = registerTap(first.state, 1200, 12, 11, 30, 2);
    expect(second.reset).toBe(true);
    const stick = joystickOffset(300, 0, 100);
    expect(stick.x).toBeCloseTo(100, 6);
    expect(stick.nx).toBeCloseTo(1, 6);
  });
});

describe('benchmarks, stars, and shaders', () => {
  it('stacks optimisation levels and summarises samples', () => {
    const opt = defaultOpts(true);
    applyBenchLevel(opt, BENCH_CONFIGS.length - 1);
    expect(opt.decim).toBe(1);
    expect(opt.earlyZ).toBe(1);
    expect(opt.shCull).toBe(1);
    expect(opt.demand).toBe(0);
    expect(median([])).toBe(0);
    expect(median([4, 1, 9])).toBe(4);
    const a = new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255]);
    const b = new Uint8Array([60, 0, 0, 255, 0, 0, 0, 255]);
    const diff = diffImage(a, b, 2, 1);
    expect(diff.mean).toBeCloseTo(10, 6);
    expect(diff.p16).toBeCloseTo(50, 6);
  });

  it('decodes a base64 float catalogue', () => {
    const bytes = new Uint8Array([0, 0, 128, 63]);
    let bin = '';
    for (const byte of bytes) bin += String.fromCharCode(byte);
    const decoded = decodeStarCatalog(btoa(bin));
    expect(decoded[0]).toBeCloseTo(1, 6);
  });

  it('compiles early-z and detail defines without leaving the other path in', () => {
    expect(terrainVertexSource(true)).toContain('gl_Position.z');
    expect(terrainVertexSource(true)).not.toContain('vDepth');
    expect(terrainVertexSource(false)).toContain('vDepth');
    const frag = terrainFragmentSource({ earlyZ: true, skipUnlit: true, octStart: false, texNoise: true });
    expect(frag).toContain('#define F_SK');
    expect(frag).toContain('#define F_TX');
    expect(frag).not.toContain('#define F_OC');
    expect(frag).not.toContain('#define LOGZ');
    const glsl = octaveMatrixGlsl();
    expect(glsl.startsWith('const mat3 OM[8]')).toBe(true);
    expect(glsl.match(/mat3\(/g)).toHaveLength(8);
  });
});

function nrmSafe(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}
