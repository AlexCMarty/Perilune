import { REMOTE_TILE_BASE, REMOTE_TILE_VERSION } from '../geo/constants';
import { decodeAtlas } from './atlas';

const MAP_ID = '282e3f7a4ee92cbbf2d269ec6f5b6305';
const FETCH_LIMIT = 6;
const SOFT_CAP = 160e6;
const HARD_FLOOR = 110e6;

export interface DecodedBundle {
  blob: Blob;
  dem: Uint8Array;
  width: number;
  size: number;
  atlas: Promise<ImageBitmap> | null;
  usedAt: number;
}

interface Entry {
  touchedAt: number;
  promise: Promise<DecodedBundle>;
}

interface Queued {
  key: string;
  load: () => Promise<DecodedBundle>;
  resolve: (bundle: DecodedBundle) => void;
  reject: (error: unknown) => void;
}

/** The atlas is not in the bucket. The tile keeps its ancestor's elevation or imagery. */
export class MissingTile extends Error {
  constructor(name: string) {
    super(`missing atlas ${name}`);
    this.name = 'MissingTile';
  }
}

export interface PngDecode {
  (bytes: ArrayBuffer): Promise<{ w: number; h: number; data: Uint8Array }>;
}

/** Streaming imagery and elevation bundles, with a byte budget and a small atlas cache. */
export class BundleCache {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: Queued[] = [];
  private readonly openAtlases = new Set<DecodedBundle>();
  private readonly mapReady: Promise<Record<string, string>>;
  private bytes = 0;
  private inFlight = 0;

  constructor(private readonly decodePng: PngDecode) {
    this.mapReady = fetch(`/_blob/${MAP_ID}`).then(async (response) => {
      if (!response.ok) return {};
      const body: unknown = await response.json();
      return stringMap(body);
    }).catch(() => ({}));
  }

  get byteCount(): number {
    return this.bytes;
  }

  get queued(): number {
    return this.queue.length;
  }

  get fetching(): number {
    return this.inFlight;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Imagery and elevation from the local pack. */
  get(name: string): Promise<DecodedBundle> {
    return this.enqueue(name, () => this.loadLocal(name));
  }

  /** Elevation-only atlas for levels past the local imagery pack. A 404 rejects with `MissingTile`. */
  getElevation(name: string): Promise<DecodedBundle> {
    return this.enqueue(`elevation:${name}`, () => this.loadElevation(name));
  }

  /** Kaguya imagery atlas. A 404 rejects with `MissingTile` and the tile keeps its parent image. */
  getImagery(name: string): Promise<DecodedBundle> {
    return this.enqueue(`imagery:${name}`, () => this.loadImagery(name));
  }

  /** Levels 7–8 have an elevation PNG and an imagery WebP under one bundle name, so the key tells them apart. */
  private enqueue(key: string, load: Queued['load']): Promise<DecodedBundle> {
    const existing = this.entries.get(key);
    if (existing) {
      existing.touchedAt = performance.now();
      return existing.promise;
    }
    let resolve: (bundle: DecodedBundle) => void = () => {};
    let reject: (error: unknown) => void = () => {};
    const promise = new Promise<DecodedBundle>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.entries.set(key, { touchedAt: performance.now(), promise });
    this.queue.push({ key, load, resolve, reject });
    this.pump();
    return promise;
  }

  atlas(bundle: DecodedBundle): Promise<ImageBitmap> {
    bundle.usedAt = performance.now();
    if (!bundle.atlas) {
      bundle.atlas = decodeAtlas(bundle.blob);
      this.openAtlases.add(bundle);
      if (this.openAtlases.size > 8) {
        const stale = [...this.openAtlases]
          .filter((item) => item !== bundle && performance.now() - item.usedAt > 4000)
          .sort((a, b) => a.usedAt - b.usedAt);
        for (const item of stale.slice(0, this.openAtlases.size - 8)) {
          const pending = item.atlas;
          item.atlas = null;
          this.openAtlases.delete(item);
          if (pending) void pending.then((bitmap) => bitmap.close());
        }
      }
    }
    return bundle.atlas;
  }

  trim(): void {
    if (this.bytes < SOFT_CAP) return;
    const ranked = [...this.entries.entries()]
      .filter(([name]) => name !== 'base')
      .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
    for (const [name, entry] of ranked) {
      if (this.bytes < HARD_FLOOR) break;
      void entry.promise.then((bundle) => {
        this.bytes -= bundle.size;
        if (bundle.atlas) {
          this.openAtlases.delete(bundle);
          void bundle.atlas.then((bitmap) => bitmap.close());
          bundle.atlas = null;
        }
      });
      this.entries.delete(name);
    }
  }

  private pump(): void {
    while (this.inFlight < FETCH_LIMIT && this.queue.length) {
      const job = this.queue.shift();
      if (!job) break;
      this.inFlight++;
      job.load().then((bundle) => {
        this.bytes += bundle.size;
        job.resolve(bundle);
      }).catch((error: unknown) => {
        this.entries.delete(job.key);
        job.reject(error);
      }).finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }

  private async loadLocal(name: string): Promise<DecodedBundle> {
    const map = await this.mapReady;
    const located = async (ext: 'webp' | 'png'): Promise<Response> => {
      const key = `t/${name}.${ext}`;
      const response = await fetch(map[key] ?? key);
      if (!response.ok) throw new Error(`${response.status} ${name}`);
      return response;
    };
    const [blob, buffer] = await Promise.all([
      located('webp').then((response) => response.blob()),
      located('png').then((response) => response.arrayBuffer()),
    ]);
    const png = await this.decodePng(buffer);
    return { blob, dem: png.data, width: png.w, size: blob.size + png.data.length, atlas: null, usedAt: 0 };
  }

  private async loadImagery(name: string): Promise<DecodedBundle> {
    const blob = await (await fetchRemote(name, 'webp')).blob();
    return { blob, dem: new Uint8Array(), width: 0, size: blob.size, atlas: null, usedAt: 0 };
  }

  private async loadElevation(name: string): Promise<DecodedBundle> {
    const png = await this.decodePng(await (await fetchRemote(name, 'png')).arrayBuffer());
    return { blob: new Blob(), dem: png.data, width: png.w, size: png.data.length, atlas: null, usedAt: 0 };
  }
}

async function fetchRemote(name: string, ext: 'webp' | 'png'): Promise<Response> {
  const response = await fetch(`${REMOTE_TILE_BASE}/t/${name}.${ext}?v=${REMOTE_TILE_VERSION}`);
  if (response.status === 404) throw new MissingTile(name);
  if (!response.ok) throw new Error(`${response.status} ${name}`);
  return response;
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item;
  }
  return out;
}
