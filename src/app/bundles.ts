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
  resolve: (bundle: DecodedBundle) => void;
  reject: (error: unknown) => void;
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
    const existing = this.entries.get(name);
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
    this.entries.set(name, { touchedAt: performance.now(), promise });
    this.queue.push({ name, resolve, reject });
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
      const located = (ext: 'webp' | 'png'): Promise<Response> => this.mapReady.then((map) => {
        const key = `t/${job.name}.${ext}`;
        return fetch(map[key] ?? key);
      }).then((response) => {
        if (!response.ok) throw new Error(`${response.status} ${job.name}`);
        return response;
      });
      Promise.all([located('webp').then((response) => response.blob()), located('png').then((response) => response.arrayBuffer())]).then(async ([blob, buffer]) => {
        const png = await this.decodePng(buffer);
        const size = blob.size + png.data.length;
        this.bytes += size;
        job.resolve({ blob, dem: png.data, width: png.w, size, atlas: null, usedAt: 0 });
      }).catch((error: unknown) => {
        this.entries.delete(job.name);
        job.reject(error);
      }).finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item;
  }
  return out;
}
