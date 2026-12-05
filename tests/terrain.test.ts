import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DEM_SIDE, MESH_SIDE, MOON_RADIUS_M } from '../src/geo/constants';
import { cubic, decodeDem, demGet, demSample, reconstructResiduals } from '../src/terrain/dem';
import { hash4, rnd } from '../src/terrain/hash';
import { buildTile } from '../src/terrain/mesh';
import { decodeGrayPng } from '../src/terrain/png';
import { parseRequest, parseResponse } from '../src/terrain/protocol';
import { craterHeight, octWeights, proceduralHeight, vnoise } from '../src/terrain/procedural';

describe('hashing', () => {
  it('matches the independently computed 32-bit mix', () => {
    expect(hash4(1, 2, 3, 4)).toBe(1083287569);
    const h = hash4(0, 0, 0, 101);
    expect(h).toBe(1995846574);
    expect(rnd(h, 0)).toBeCloseTo(0.019511021440848708, 12);
    expect(rnd(h, 4)).toBeCloseTo(0.6585041226353496, 12);
  });
});

describe('craters and noise', () => {
  it('depresses a crater bowl and rounds a boulder', () => {
    const crater = Float64Array.from([0, 0, 0, 10, 0, 0]);
    expect(craterHeight(0, 0, 0, 0, 0, 1, crater)).toBeCloseTo(-0.8, 8);
    expect(craterHeight(30, 0, 0, 0, 0, 1, crater)).toBe(0);
    const rock = Float64Array.from([0, 0, 0, 10, 0, 1]);
    expect(craterHeight(0, 0, 0, 0, 0, 1, rock)).toBeCloseTo(5.5, 8);
    expect(craterHeight(10, 0, 0, 0, 0, 1, rock)).toBe(0);
  });

  it('keeps value noise inside [-1, 1] and weights octaves by spacing', () => {
    const sample = vnoise(1.2, 3.4, 5.6, 9);
    expect(sample).toBeGreaterThanOrEqual(-1);
    expect(sample).toBeLessThanOrEqual(1);
    expect(vnoise(1.2, 3.4, 5.6, 9)).toBe(sample);
    const coarse = octWeights(1e7);
    const fine = octWeights(1e-4);
    const faded = octWeights(0.05);
    expect(coarse[0]).toBe(0);
    expect(fine[0]).toBeCloseTo(1, 6);
    expect(faded[faded.length - 1]).toBe(0);
    const covered = octWeights(1e-4, 10);
    expect(covered[0]).toBe(0);
    expect(covered[covered.length - 1]).toBeCloseTo(1, 5);
  });

  it('returns a finite height for a surface point', () => {
    const weights = octWeights(40);
    const candidates = Array.from({ length: weights.length }, () => null);
    const height = proceduralHeight(MOON_RADIUS_M, 0, 0, 1, 0, 0, weights, candidates);
    expect(Number.isFinite(height)).toBe(true);
  });
});

describe('elevation', () => {
  it('reflects samples past the edge and interpolates a constant field exactly', () => {
    const data = new Float32Array(DEM_SIDE * DEM_SIDE);
    for (let i = 0; i < data.length; i++) data[i] = i;
    expect(demGet(data, -1, 0)).toBe(-data[1]!);
    expect(cubic(1, 2, 3, 4, 0)).toBe(2);
    data.fill(42);
    const grid = { L: 0, x: 0, y: 0, data };
    expect(demSample(grid, -1, 1)).toBe(42);
    expect(demSample(grid, 0.25, 0.25)).toBeCloseTo(42, 5);
  });

  it('spreads a single residual across the predictor', () => {
    const heights = reconstructResiduals((i, j) => (i === 0 && j === 0 ? 2 : 0));
    expect(heights[0]).toBe(1);
    expect(heights[DEM_SIDE + 1]).toBe(1);
    expect(heights.every((v) => v === 1)).toBe(true);
  });

  it('round-trips a zlib residual blob', async () => {
    const n = DEM_SIDE * DEM_SIDE;
    const packed = new Uint8Array(n * 2);
    packed[0] = 0;
    packed[n] = 4;
    const compressed = deflateSync(packed);
    const decoded = await decodeDem(compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength));
    expect(decoded[0]).toBe(2);
  });
});

describe('png and worker messages', () => {
  it('decodes an 8-bit greyscale PNG with filter 0', async () => {
    const { crc32 } = await import('node:zlib');
    const w = 2;
    const h = 2;
    const raw = Buffer.from([0, 10, 20, 0, 30, 40]);
    const chunk = (type: string, data: Buffer): Buffer => {
      const t = Buffer.from(type);
      const body = Buffer.concat([t, data]);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(data.length);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body) >>> 0);
      return Buffer.concat([header, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const image = await decodeGrayPng(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength));
    expect(image.w).toBe(2);
    expect(image.h).toBe(2);
    expect(Array.from(image.out)).toEqual([10, 20, 30, 40]);
  });

  it('accepts a geometry request and rejects a malformed one', () => {
    const dem = { L: 6, x: 1, y: 2, data: new Float32Array([1, 2, 3]) };
    const request = { type: 'geom', id: 4, L: 6, f: 1, x: 3, y: 4, dem, demP: dem };
    expect(parseRequest(request)?.type).toBe('geom');
    expect(parseRequest({ type: 'geom', id: 1 })).toBeNull();
    const response = parseResponse({
      type: 'geom', id: 4, buf: new ArrayBuffer(8), H: new Float32Array(4), hmin: 1, hmax: 2, center: [1, 2, 3],
    });
    expect(response?.type).toBe('geom');
    expect(parseResponse({ type: 'err', id: 4, msg: 'boom' })).toEqual({ type: 'err', id: 4, msg: 'boom' });
  });
});

describe('tile mesh', () => {
  it('builds a skirted grid centred on the real elevation', () => {
    const data = new Float32Array(DEM_SIDE * DEM_SIDE);
    data.fill(100);
    const dem = { L: 6, x: 0, y: 0, data };
    const parent = { L: 5, x: 0, y: 0, data };
    const mesh = buildTile({ L: 6, f: 0, x: 0, y: 0, dem, demP: parent });
    const vertices = MESH_SIDE * MESH_SIDE + 4 * MESH_SIDE;
    expect(mesh.buf.byteLength).toBe(vertices * 44);
    expect(mesh.H).toHaveLength(MESH_SIDE * MESH_SIDE);
    expect(mesh.hmin).toBeLessThanOrEqual(mesh.hmax);
    expect(Math.hypot(...mesh.center)).toBeCloseTo(MOON_RADIUS_M + 100, 3);
    const view = new DataView(mesh.buf);
    const mid = 32 * MESH_SIDE + 32;
    const nx = view.getInt16(mid * 44 + 24, true) / 32767;
    const ny = view.getInt16(mid * 44 + 26, true) / 32767;
    const nz = view.getInt16(mid * 44 + 28, true) / 32767;
    const outward = nx * mesh.center[0] + ny * mesh.center[1] + nz * mesh.center[2];
    expect(outward).toBeGreaterThan(0);
  });
});
