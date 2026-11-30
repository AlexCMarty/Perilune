# Perilune Agent Guide

## Project overview

Perilune is a dependency-free, static WebGL 2 Moon viewer. It has no package
manager, bundler, or application server. The browser loads the source files and
prebuilt data assets directly.

## Repository map

- `index.html` contains the page structure and all UI styling.
- `js/main.js` contains rendering, shaders, camera/input handling, tile
  streaming, labels, and search.
- `js/worker.js` decodes elevation data and builds terrain meshes off-thread.
- `data/` contains lunar feature names and the star catalogue.
- `t/` contains generated imagery and elevation bundles used at runtime.
- `pipeline/` contains Python scripts for generating `t/` from NASA source data.
- `build/` is local pipeline scratch space and is intentionally ignored.

## Development

There is no build step and there are no automated tests or lint commands.
Serve the repository over HTTP because the viewer uses `fetch` and a Web
Worker:

```sh
python3 -m http.server 8000
```

Then open `http://localhost:8000`. WebGL 2 is required.

For browser-facing changes, manually verify startup, rendering, keyboard and
touch controls where relevant, pause/search UI, labels, and the browser
console. Check both desktop and narrow layouts for UI changes.

## Implementation constraints

- Keep the runtime dependency-free unless a change explicitly requires
  otherwise.
- Preserve compatibility between cube-sphere constants and face orientation in
  `pipeline/cube.py`, `js/main.js`, and `js/worker.js`.
- Treat rendering and terrain code as performance-sensitive. Avoid per-frame or
  per-vertex allocations and measure meaningful performance changes.
- Keep worker message formats and transferable-buffer ownership synchronized
  between `js/main.js` and `js/worker.js`.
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
