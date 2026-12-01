import { decodeDem } from './terrain/dem';
import { buildTile } from './terrain/mesh';
import { decodeGrayPng } from './terrain/png';
import { parseRequest, type WorkerResponse } from './terrain/protocol';

interface WorkerScope {
  onmessage: ((this: WorkerScope, ev: MessageEvent<unknown>) => void) | null;
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
}

function scope(): WorkerScope {
  return globalThis as unknown as WorkerScope;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

const host = scope();
host.onmessage = (event) => {
  void handle(event.data);
};

async function handle(data: unknown): Promise<void> {
  const message = parseRequest(data);
  if (!message) {
    host.postMessage({ type: 'err', id: -1, msg: 'unrecognised worker message' });
    return;
  }
  try {
    if (message.type === 'png') {
      const image = await decodeGrayPng(message.bytes);
      host.postMessage({ type: 'png', id: message.id, w: image.w, h: image.h, data: image.out }, [image.out.buffer]);
      return;
    }
    if (message.type === 'dem') {
      const elevations = await decodeDem(message.bytes);
      host.postMessage({ type: 'dem', id: message.id, data: elevations }, [elevations.buffer]);
      return;
    }
    const mesh = buildTile(message);
    host.postMessage({
      type: 'geom',
      id: message.id,
      buf: mesh.buf,
      H: mesh.H,
      hmin: mesh.hmin,
      hmax: mesh.hmax,
      center: mesh.center,
    }, [mesh.buf, mesh.H.buffer]);
  } catch (err) {
    host.postMessage({ type: 'err', id: message.id, msg: errorText(err) });
  }
}
