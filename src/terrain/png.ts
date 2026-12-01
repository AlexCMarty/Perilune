import { inflateZlib } from './dem';

export interface GrayImage {
  w: number;
  h: number;
  out: Uint8Array;
}

/**
 * Decode an 8-bit greyscale PNG whose rows use filter type 0 (None).
 * That is the encoding `pipeline/pack2.py` writes. Other filter types are not reconstructed.
 */
export async function decodeGrayPng(bytes: ArrayBuffer): Promise<GrayImage> {
  const u = new Uint8Array(bytes);
  const view = new DataView(bytes);
  let offset = 8;
  let w = 0;
  let h = 0;
  const parts: Uint8Array[] = [];
  while (offset < u.length) {
    const n = view.getUint32(offset);
    const type = String.fromCharCode(u[offset + 4] ?? 0, u[offset + 5] ?? 0, u[offset + 6] ?? 0, u[offset + 7] ?? 0);
    if (type === 'IHDR') {
      w = view.getUint32(offset + 8);
      h = view.getUint32(offset + 12);
    } else if (type === 'IDAT') {
      parts.push(u.subarray(offset + 8, offset + 8 + n));
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + n;
  }
  const raw = await inflateZlib(concatBytes(parts));
  const out = new Uint8Array(w * h);
  for (let row = 0; row < h; row++) {
    out.set(raw.subarray(row * (w + 1) + 1, row * (w + 1) + 1 + w), row * w);
  }
  return { w, h, out };
}

function concatBytes(parts: Uint8Array[]): ArrayBuffer {
  let n = 0;
  for (const part of parts) n += part.byteLength;
  const out = new Uint8Array(n);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out.buffer;
}
