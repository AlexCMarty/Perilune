import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { copyRedChannel } from '../src/app/red-channel';

describe('imagery upload', () => {
  it('copies only the red byte of each pixel', () => {
    const rgba = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255, 7, 8, 9, 255]);
    const out = new Uint8Array(3);
    copyRedChannel(rgba, out);
    expect(Array.from(out)).toEqual([10, 40, 7]);
  });

  it('rejects a short rgba buffer', () => {
    expect(() => copyRedChannel(new Uint8ClampedArray(4), new Uint8Array(2))).toThrow(/rgba/);
  });

  it('does not hand a cropped ImageBitmap to texImage2D', () => {
    const tile = readFileSync(new URL('../src/app/tile.ts', import.meta.url), 'utf8');
    expect(tile).not.toContain('gl.UNSIGNED_BYTE, this.bitmap');
    expect(tile).toContain('copyRedChannel');
  });

  it('decodes Firefox imagery atlases without createImageBitmap on the blob', () => {
    const bundles = readFileSync(new URL('../src/app/bundles.ts', import.meta.url), 'utf8');
    expect(bundles).not.toContain('createImageBitmap(bundle.blob)');
    expect(bundles).toContain('decodeAtlas');
    const atlas = readFileSync(new URL('../src/app/atlas.ts', import.meta.url), 'utf8');
    expect(atlas).toContain('image.decode()');
    expect(atlas).toContain('createImageBitmap(image)');
    expect(atlas).toContain('createImageBitmap(blob)');
  });
});
