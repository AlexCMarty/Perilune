import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Connect, Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Imagery and elevation stay at the repo root (hundreds of megabytes) and are
 * fetched by URL. Vite only serves source and index.html, so dev and preview
 * read those trees directly instead of copying them into dist/.
 */
function serveRepoAssets(): Plugin {
  const mount = (middlewares: Connect.Server): void => {
    middlewares.use((req, res, next) => {
      const raw = req.url?.split('?')[0] ?? '';
      if (!raw.startsWith('/data/') && !raw.startsWith('/t/') && !raw.startsWith('/_blob/')) {
        next();
        return;
      }
      let rel: string;
      try {
        rel = decodeURIComponent(raw);
      } catch {
        next();
        return;
      }
      const file = path.resolve(root, `.${rel}`);
      if (file !== root && !file.startsWith(root + path.sep)) {
        res.statusCode = 403;
        res.end('forbidden');
        return;
      }
      fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) {
          next();
          return;
        }
        const type =
          file.endsWith('.json') ? 'application/json'
          : file.endsWith('.txt') ? 'text/plain; charset=utf-8'
          : file.endsWith('.webp') ? 'image/webp'
          : file.endsWith('.png') ? 'image/png'
          : 'application/octet-stream';
        res.setHeader('Content-Type', type);
        res.setHeader('Content-Length', String(stat.size));
        fs.createReadStream(file).pipe(res);
      });
    });
  };
  return {
    name: 'perilune-assets',
    configureServer(server) {
      mount(server.middlewares);
    },
    configurePreviewServer(server) {
      mount(server.middlewares);
    },
    closeBundle() {
      fs.cpSync(path.join(root, 'data'), path.join(root, 'dist/data'), { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [serveRepoAssets()],
  server: { port: 8000 },
  preview: { port: 8000 },
  build: {
    outDir: 'dist',
    sourcemap: true,
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
