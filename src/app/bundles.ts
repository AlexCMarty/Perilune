import { ELEVATION_TILE_BASE } from '../geo/constants';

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
  name: string;
  kind: 'local' | 'elevation' | 'imagery';
  resolve: (bundle: DecodedBundle) => void;
  reject: (error: unknown) => void;
}

/** The elevation atlas is not in the bucket. The tile keeps coarser elevation and procedural detail. */
export class MissingTile extends Error {
  constructor(name: string) {
    super(`missing elevation ${name}`);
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

  get(name: string): Promise<DecodedBundle> {
    return this.enqueue(name, 'local');
  }

  /** Elevation-only atlas for levels past the local imagery pack. A 404 rejects with `MissingTile`. */
  getElevation(name: string): Promise<DecodedBundle> {
    return this.enqueue(name, 'elevation');
  }

  /** Kaguya imagery atlas. A 404 rejects with `MissingTile` and the tile keeps its parent image. */
  getImagery(name: string): Promise<DecodedBundle> {
    return this.enqueue(name, 'imagery');
  }

  private enqueue(name: string, kind: Queued['kind']): Promise<DecodedBundle> {
    const key = cacheKey(kind, name);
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
    this.queue.push({ name, kind, resolve, reject });
    this.pump();
    return promise;
  }

  atlas(bundle: DecodedBundle): Promise<ImageBitmap> {
    bundle.usedAt = performance.now();
    if (!bundle.atlas) {
      bundle.atlas = createImageBitmap(bundle.blob);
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
      const finish = job.kind === 'elevation' ? this.fetchElevation(job)
        : job.kind === 'imagery' ? this.fetchRemoteImagery(job)
        : this.fetchImagery(job);
      finish.catch((error: unknown) => {
        this.entries.delete(cacheKey(job.kind, job.name));
        job.reject(error);
      }).finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }

  private async fetchImagery(job: Queued): Promise<void> {
    const located = (ext: 'webp' | 'png'): Promise<Response> => this.mapReady.then((map) => {
      const key = `t/${job.name}.${ext}`;
      return fetch(map[key] ?? key);
    }).then((response) => {
      if (!response.ok) throw new Error(`${response.status} ${job.name}`);
      return response;
    });
    const [blob, buffer] = await Promise.all([
      located('webp').then((response) => response.blob()),
      located('png').then((response) => response.arrayBuffer()),
    ]);
    const png = await this.decodePng(buffer);
    const size = blob.size + png.data.length;
    this.bytes += size;
    job.resolve({ blob, dem: png.data, width: png.w, size, atlas: null, usedAt: 0 });
  }

  private async fetchRemoteImagery(job: Queued): Promise<void> {
    const response = await fetch(`${ELEVATION_TILE_BASE}/t/${job.name}.webp`);
    if (response.status === 404) throw new MissingTile(job.name);
    if (!response.ok) throw new Error(`${response.status} ${job.name}`);
    const blob = await response.blob();
    this.bytes += blob.size;
    job.resolve({ blob, dem: new Uint8Array(), width: 0, size: blob.size, atlas: null, usedAt: 0 });
  }

  private async fetchElevation(job: Queued): Promise<void> {
    const response = await fetch(`${ELEVATION_TILE_BASE}/t/${job.name}.png`);
    if (response.status === 404) throw new MissingTile(job.name);
    if (!response.ok) throw new Error(`${response.status} ${job.name}`);
    const png = await this.decodePng(await response.arrayBuffer());
    const size = png.data.length;
    this.bytes += size;
    job.resolve({ blob: new Blob(), dem: png.data, width: png.w, size, atlas: null, usedAt: 0 });
  }
}

/** Levels 7–8 fetch an elevation PNG and a Kaguya WebP under the same bundle name. */
function cacheKey(kind: Queued['kind'], name: string): string {
  return kind === 'local' ? name : `${kind}:${name}`;
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item;
  }
  return out;
}
