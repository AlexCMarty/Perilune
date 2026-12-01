import { clamp } from '../geo/vec';
import { parseResponse, type GeomResponse, type PngResponse, type WorkerResponse } from '../terrain/protocol';
import type { TileJob } from '../terrain/mesh';

interface Slot {
  worker: Worker;
  busy: number;
}

interface Waiter {
  resolve: (message: WorkerResponse) => void;
  reject: (error: Error) => void;
}

export interface JobPool {
  readonly size: number;
  png(bytes: ArrayBuffer): Promise<PngResponse>;
  geom(job: TileJob): Promise<GeomResponse>;
}

export function workerCount(): number {
  const cores = navigator.hardwareConcurrency;
  return clamp((Number.isFinite(cores) ? cores : 4) - 1, 2, 4);
}

export function createJobPool(size: number): JobPool {
  const slots: Slot[] = [];
  const pending = new Map<number, Waiter>();
  let nextId = 1;
  for (let i = 0; i < size; i++) {
    const worker = new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });
    const slot: Slot = { worker, busy: 0 };
    worker.onmessage = (event: MessageEvent<unknown>) => {
      slot.busy = Math.max(0, slot.busy - 1);
      const message = parseResponse(event.data);
      if (!message) return;
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (!waiter) return;
      if (message.type === 'err') waiter.reject(new Error(message.msg));
      else waiter.resolve(message);
    };
    slots.push(slot);
  }

  function send(body: object, transfer: Transferable[]): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      let slot = slots[0];
      if (!slot) {
        reject(new Error('no geometry workers'));
        return;
      }
      for (const candidate of slots) if (candidate.busy < slot.busy) slot = candidate;
      slot.busy++;
      const id = nextId++;
      pending.set(id, { resolve, reject });
      slot.worker.postMessage({ ...body, id }, transfer);
    });
  }

  return {
    size,
    async png(bytes) {
      const message = await send({ type: 'png', bytes }, [bytes]);
      if (message.type !== 'png') throw new Error(`expected a png reply, received ${message.type}`);
      return message;
    },
    async geom(job) {
      const message = await send({ type: 'geom', ...job }, []);
      if (message.type !== 'geom') throw new Error(`expected a mesh reply, received ${message.type}`);
      return message;
    },
  };
}
