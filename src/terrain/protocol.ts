import type { Vec3 } from '../geo/constants';
import type { DemGrid } from './dem';

export interface PngRequest {
  type: 'png';
  id: number;
  bytes: ArrayBuffer;
}

export interface DemRequest {
  type: 'dem';
  id: number;
  bytes: ArrayBuffer;
}

export interface GeomRequest {
  type: 'geom';
  id: number;
  L: number;
  f: number;
  x: number;
  y: number;
  dem: DemGrid;
  demP: DemGrid;
}

export type WorkerRequest = PngRequest | DemRequest | GeomRequest;

export interface PngResponse {
  type: 'png';
  id: number;
  w: number;
  h: number;
  data: Uint8Array;
}

export interface DemResponse {
  type: 'dem';
  id: number;
  data: Float32Array;
}

export interface GeomResponse {
  type: 'geom';
  id: number;
  buf: ArrayBuffer;
  H: Float32Array;
  hmin: number;
  hmax: number;
  center: Vec3;
}

export interface ErrResponse {
  type: 'err';
  id: number;
  msg: string;
}

export type WorkerResponse = PngResponse | DemResponse | GeomResponse | ErrResponse;

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

function demGrid(value: unknown): DemGrid | null {
  const row = record(value);
  if (!row) return null;
  if (typeof row.L !== 'number' || typeof row.x !== 'number' || typeof row.y !== 'number') return null;
  if (!(row.data instanceof Float32Array)) return null;
  return { L: row.L, x: row.x, y: row.y, data: row.data };
}

function vec3(value: unknown): Vec3 | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [x, y, z] = value;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return null;
  return [x, y, z];
}

export function parseRequest(value: unknown): WorkerRequest | null {
  const row = record(value);
  if (!row || typeof row.type !== 'string' || typeof row.id !== 'number') return null;
  if (row.type === 'png' && row.bytes instanceof ArrayBuffer) return { type: 'png', id: row.id, bytes: row.bytes };
  if (row.type === 'dem' && row.bytes instanceof ArrayBuffer) return { type: 'dem', id: row.id, bytes: row.bytes };
  if (row.type === 'geom' && typeof row.L === 'number' && typeof row.f === 'number' && typeof row.x === 'number' && typeof row.y === 'number') {
    const dem = demGrid(row.dem);
    const demP = demGrid(row.demP);
    if (!dem || !demP) return null;
    return { type: 'geom', id: row.id, L: row.L, f: row.f, x: row.x, y: row.y, dem, demP };
  }
  return null;
}

export function parseResponse(value: unknown): WorkerResponse | null {
  const row = record(value);
  if (!row || typeof row.type !== 'string' || typeof row.id !== 'number') return null;
  if (row.type === 'err' && typeof row.msg === 'string') return { type: 'err', id: row.id, msg: row.msg };
  if (row.type === 'png' && typeof row.w === 'number' && typeof row.h === 'number' && row.data instanceof Uint8Array) {
    return { type: 'png', id: row.id, w: row.w, h: row.h, data: row.data };
  }
  if (row.type === 'dem' && row.data instanceof Float32Array) return { type: 'dem', id: row.id, data: row.data };
  if (row.type === 'geom' && row.buf instanceof ArrayBuffer && row.H instanceof Float32Array && typeof row.hmin === 'number' && typeof row.hmax === 'number') {
    const center = vec3(row.center);
    if (!center) return null;
    return { type: 'geom', id: row.id, buf: row.buf, H: row.H, hmin: row.hmin, hmax: row.hmax, center };
  }
  return null;
}
