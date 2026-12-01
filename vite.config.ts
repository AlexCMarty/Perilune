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
/**
 * GitHub Pages publishes this repository as static files and does not run Vite.
 * index.html loads js/main.js. Dev and production builds still compile src/main.ts;
 * the finished bundle is copied back to js/ so the live site can execute it.
 */
function publishPagesBundle(): Plugin {
  return {
    name: 'perilune-pages-bundle',
    transformIndexHtml: {
      order: 'pre',
      handler(html: string): string {
        return html.replaceAll('src="js/main.js"', 'src="/src/main.ts"');
      },
    },
    writeBundle() {
      const builtDir = path.join(root, 'dist/js');
      const entry = path.join(builtDir, 'main.js');
      if (!fs.existsSync(entry)) throw new Error('Vite did not emit dist/js/main.js for GitHub Pages');
      const worker = fs.readFileSync(entry, 'utf8').match(/new URL\("([^"]+\.js)"/);
      if (!worker?.[1]) throw new Error('built js/main.js does not launch a JavaScript worker');
      const workerFile = path.join(root, 'dist', worker[1].replace(/^\//, ''));
      if (!fs.existsSync(workerFile)) throw new Error(`built worker is missing: ${worker[1]}`);
      const published = path.join(root, 'js');
      fs.rmSync(published, { recursive: true, force: true });
      fs.cpSync(builtDir, published, { recursive: true });
      const assets = path.join(root, 'dist/assets');
      const publishedAssets = path.join(root, 'assets');
      fs.rmSync(publishedAssets, { recursive: true, force: true });
      if (fs.existsSync(assets)) fs.cpSync(assets, publishedAssets, { recursive: true });
    },
  };
}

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
  plugins: [publishPagesBundle(), serveRepoAssets()],
  server: { port: 8000 },
  preview: { port: 8000 },
  build: {
    outDir: 'dist',
    sourcemap: true,
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        entryFileNames: 'js/main.js',
        chunkFileNames: 'js/[name].js',
        assetFileNames: 'js/[name][extname]',
      },
    },
  },
  worker: {
    rollupOptions: {
      output: {
        entryFileNames: 'js/worker.js',
        chunkFileNames: 'js/[name].js',
        assetFileNames: 'js/[name][extname]',
      },
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
