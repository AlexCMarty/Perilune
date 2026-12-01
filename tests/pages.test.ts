import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('GitHub Pages entry', () => {
  it('loads a built JavaScript module that Pages can execute', () => {
    const html = readFileSync(path.join(root, 'index.html'), 'utf8');
    const match = html.match(/<script type="module" src="([^"]+)"><\/script>/);
    expect(match, 'index.html needs one module script').not.toBeNull();
    const src = match?.[1] ?? '';
    expect(src.endsWith('.ts'), 'Pages serves this file as-is and cannot compile TypeScript').toBe(false);
    expect(src.endsWith('.js')).toBe(true);

    const entry = path.join(root, src.replace(/^\//, ''));
    expect(existsSync(entry), `${src} is missing from the published tree`).toBe(true);
    const js = readFileSync(entry, 'utf8');
    expect(js).toContain('moon.legacy');
    expect(js).toContain('data/names.json');

    const worker = js.match(/new URL\("([^"]+\.js)"/);
    expect(worker, 'the geometry worker must be a published JavaScript file').not.toBeNull();
    const workerUrl = worker?.[1] ?? '';
    const workerFile = workerUrl.startsWith('/')
      ? path.join(root, workerUrl.slice(1))
      : path.resolve(path.dirname(entry), workerUrl);
    expect(existsSync(workerFile), workerUrl).toBe(true);
    expect(readFileSync(workerFile, 'utf8')).toContain('postMessage');
  });

  it('offers the six pin colours and undo controls in the HUD', () => {
    const html = readFileSync(path.join(root, 'index.html'), 'utf8');
    for (const color of ['red', 'green', 'yellow', 'orange', 'purple', 'blue']) {
      expect(html).toContain(`data-pin="${color}"`);
    }
    expect(html).toContain('id="pinUndo"');
    expect(html).toContain('id="pinClear"');
  });
});
