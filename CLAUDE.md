# Perilune Agent Guide

## Project overview

Perilune is a static WebGL 2 Moon viewer. The runtime has no dependencies. TypeScript,
Vite, and Vitest are development dependencies. Imagery and elevation stay as
prebuilt files under `t/` and are fetched by URL; the bundler does not copy
them into `dist/`.

## Repository map

- `index.html` contains the page structure and all UI styling. Its module script is `js/main.js`.
- `js/` is the browser bundle GitHub Pages serves. `npm run build` refreshes it from `src/`; commit that output when viewer source changes.
- `src/main.ts` is the composition root. Dev and `vite build` compile it; Pages does not.
- `src/app/` contains the frame loop, tile streaming, GPU resources, input, and UI.
- `src/geo/`, `src/terrain/`, `src/render/`, `src/search/`, and `src/tiles/` hold the pure, tested modules.
- `src/gl/` contains shaders and program linking.
- `src/worker.ts` decodes elevation data and builds terrain meshes off-thread.
- `tests/` is the Vitest suite. `tests/source.test.ts` rejects `any` and TypeScript suppression comments in `src/`.
- `data/` contains lunar feature names and the star catalogue.
- `t/` contains generated imagery and elevation bundles used at runtime.
- `pipeline/` contains Python scripts for generating `t/` from NASA source data.
- `build/` is local pipeline scratch space and is intentionally ignored.

## Development

```sh
npm install
npm run dev       # http://localhost:8000
npm test
npm run typecheck
npm run build
```

WebGL 2 is required. GitHub Pages serves the repository root as static files, so `index.html` must keep loading `js/main.js`. `npm run dev` rewrites that tag to `src/main.ts` in memory. A static server executes the committed bundle and does not compile TypeScript.

For browser-facing changes, manually verify startup, rendering, keyboard and
touch controls where relevant, pause/search UI, labels, and the browser
console. Check both desktop and narrow layouts for UI changes.

## Implementation constraints

- Keep the runtime dependency-free. TypeScript, Vite, and Vitest stay in
  `devDependencies`.
- Do not use `any`, `@ts-ignore`, `@ts-expect-error`, or `@ts-nocheck`. The one
  allowed `as unknown as` is the worker global in `src/worker.ts`.
- Preserve compatibility between cube-sphere constants and face orientation in
  `pipeline/cube.py` and `src/geo/constants.ts`. `tests/geo.test.ts` reads the
  Python constants.
- Treat rendering and terrain code as performance-sensitive. Avoid per-frame or
  per-vertex allocations and measure meaningful performance changes.
- Keep worker message formats and transferable-buffer ownership synchronized
  between `src/app/jobs.ts`, `src/terrain/protocol.ts`, and `src/worker.ts`.
- Preserve keyboard, pointer, and touch behavior when changing input handling.
- Maintain accessible names, focus behavior, and reduced-motion support in UI
  changes.
- Do not hand-edit generated files under `t/`. Regenerate them with the
  pipeline when source data or tile formats change.
- Do not run the tile pipeline casually: it requires NumPy, Pillow, about 8 GB
  of external NASA source data, and substantial compute/storage.
- Update `README.md` when controls, setup, data requirements, or repository
  layout change.

## Tile pipeline

Set `PERILUNE_BUILD` to the build workspace (defaults to `./build`) and place
the source datasets in `$PERILUNE_BUILD/src/`. From `pipeline/`:

```sh
python3 tiler.py 0 1 2 3 4 5
python3 pack2.py
```

The packed output is written to `$PERILUNE_BUILD/out/t`; review it before
replacing the checked-in runtime assets.

## Git conventions

Use Conventional Commits for every commit:

```text
<type>(optional-scope): <imperative summary>
```

Common types are `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`,
`ci`, and `chore`. Examples: `feat(search): add feature type filters` and
`perf(renderer): reduce terrain buffer uploads`. Mark breaking changes with
`!` and explain them in the commit body. Keep each commit focused, and do not
commit generated or unrelated changes unless the task requires them.
