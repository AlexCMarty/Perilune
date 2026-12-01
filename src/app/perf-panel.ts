import { formatDistance } from '../format/readout';
import { BENCH_CONFIGS, BENCH_VIEWS, DEBUG_TOGGLES, OPT_LABEL, applyBenchLevel } from '../perf/bench';
import { diffImage, median, padCell } from '../perf/stats';
import { OPT_NAMES, applyOptPatch, type OptFlags } from '../render/frame-math';
import { STRIDES } from '../geo/constants';
import { writeStorage } from '../storage';
import { setView } from './navigation';
import { debugFlags, type PerfController, type Session } from './session';
import { invalidate } from './session';

interface Sample {
  wall: number;
  gs: number;
  gm: number;
  calls: number;
  tris: number;
}

interface BenchCell {
  ms: number;
  gs: number;
  gm: number;
  tris: number;
  calls: number;
  mean: number;
  p16: number;
}

interface BenchRun {
  vi: number;
  ci: number;
  cfgs: number[];
  phase: 'load' | 'warm' | 'meas';
  viewSet: boolean;
  quiet: number;
  warm: number;
  samples: Sample[];
  ref: Uint8Array | null;
  tView: number;
}

interface DiffRun {
  stage: number;
  saved: OptFlags;
  ref: Uint8Array | null;
}

export function createPerf(session: Session): PerfController {
  const gl = session.gl;
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const pool: WebGLQuery[] = [];
  const pending: { query: WebGLQuery; name: 'shadow' | 'main' }[] = [];
  let current: { query: WebGLQuery; name: 'shadow' | 'main' } | null = null;
  let bench: BenchRun | null = null;
  let diff: DiffRun | null = null;
  let saved: OptFlags = { ...session.opt };
  let pixels: Uint8Array | null = null;
  let text = '';
  let uiAt = 0;

  const css = document.createElement('style');
  css.textContent = `#perf{position:fixed;left:12px;top:12px;z-index:30;width:min(680px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;background:rgba(243,242,238,.97);color:#1d2124;border:1px solid rgba(29,33,36,.2);border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.35);padding:10px 12px;font:12px/1.35 Barlow,system-ui,sans-serif;-webkit-user-select:text;user-select:text;touch-action:auto}
#perf[hidden]{display:none}#perf h4{margin:0 0 6px;font:600 13px Barlow,sans-serif;display:flex;justify-content:space-between;align-items:center}
#perf pre{margin:4px 0;font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;white-space:pre;overflow:auto}
#perf .opts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px 10px;margin:6px 0}#perf label{display:flex;gap:6px;align-items:center;cursor:pointer}
#perf button{font:600 12px Barlow,sans-serif;padding:5px 10px;border-radius:7px;border:1px solid rgba(29,33,36,.25);background:#fff;color:#1d2124;cursor:pointer;margin:2px 4px 2px 0}
#perf button.pri{background:#2f6c8a;color:#fff;border-color:#2f6c8a}#perf .mut{color:#5d666c}`;
  document.head.appendChild(css);
  const root = document.createElement('div');
  root.id = 'perf';
  root.hidden = true;
  root.innerHTML = `<h4><span>Performance <span class="mut">(toggle: \`)</span></span><button id="pfClose" aria-label="Close">Close</button></h4>
<pre id="pfStat"></pre><div class="opts" id="pfOpts"></div><div class="opts" id="pfDbg"></div>
<div id="pfView"><span class="mut">Go to:</span> </div>
<div id="pfTune"><span class="mut">Tuning:</span> </div>
<div><button class="pri" id="pfBench">Run benchmark</button><button id="pfDiff">Quality diff here</button><button id="pfOrig">All off</button><button id="pfAll">All on</button><button id="pfLegacy"></button><button id="pfCopy">Copy results</button></div>
<pre id="pfRes" class="mut">Benchmark: flies to six fixed viewpoints, waits for the terrain, then times each optimisation level.</pre>`;
  document.body.appendChild(root);
  const byId = (id: string): HTMLElement => {
    const el = root.querySelector<HTMLElement>(`#${id}`);
    if (!el) throw new Error(`performance panel is missing #${id}`);
    return el;
  };

  const boxes = {} as Record<(typeof OPT_NAMES)[number], HTMLInputElement>;
  const opts = byId('pfOpts');
  for (const name of OPT_NAMES) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = session.opt[name] === 1;
    boxes[name] = input;
    if (name === 'earlyZ' && !session.useRenderTarget) input.disabled = true;
    input.addEventListener('change', () => {
      session.opt[name] = input.checked ? 1 : 0;
      invalidate(session);
      input.blur();
    });
    label.append(input, OPT_LABEL[name]);
    opts.append(label);
  }
  const debugBoxes: [HTMLInputElement, number][] = [];
  for (const [bit, name] of DEBUG_TOGGLES) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = (debugFlags() & bit) !== 0;
    debugBoxes.push([input, bit]);
    input.addEventListener('change', () => {
      window.__dbgFlags = (debugFlags() & ~bit) | (input.checked ? bit : 0);
      invalidate(session);
      input.blur();
    });
    label.append(input, `debug: ${name}`);
    byId('pfDbg').append(label);
  }
  for (const [name, altitude] of BENCH_VIEWS) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = () => setView(session, altitude);
    byId('pfView').append(button);
  }
  for (const [key, labelText] of [['quad', 'quad px'], ['err', 'max error px'], ['noiseK', 'noise K']] as const) {
    const label = document.createElement('label');
    label.style.display = 'inline-flex';
    label.style.margin = '0 10px 0 4px';
    const input = document.createElement('input');
    input.type = 'number';
    input.step = 'any';
    input.value = String(session.tune[key]);
    input.style.width = '56px';
    input.addEventListener('change', () => {
      const value = Number.parseFloat(input.value);
      if (value > 0) session.tune[key] = value;
      invalidate(session);
    });
    input.addEventListener('keydown', (event) => event.stopPropagation());
    label.append(`${labelText} `, input);
    byId('pfTune').append(label);
  }

  const syncBoxes = (): void => {
    for (const name of OPT_NAMES) boxes[name].checked = session.opt[name] === 1;
  };
  const menu = document.getElementById('pause');
  const resume = document.getElementById('resume');
  let menuToggle: HTMLInputElement | null = null;
  if (menu && resume) {
    const label = document.createElement('label');
    label.style.cssText = 'display:flex;gap:8px;align-items:center;margin-top:10px;font-size:13px;color:#5d666c;cursor:pointer';
    label.innerHTML = '<input type="checkbox" id="perfToggle"> Performance panel <span>(also the <kbd>`</kbd> key)</span>';
    resume.insertAdjacentElement('beforebegin', label);
    const input = label.querySelector('input');
    if (input instanceof HTMLInputElement) {
      menuToggle = input;
      input.addEventListener('change', () => controller.show(input.checked));
    }
  }

  const grab = (): Uint8Array => {
    const count = session.width * session.height * 4;
    if (!pixels || pixels.length !== count) pixels = new Uint8Array(count);
    gl.readPixels(0, 0, session.width, session.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels.slice();
  };
  const idle = (): boolean => session.jobsInFlight === 0
    && session.bundles.queued === 0
    && session.bundles.fetching === 0
    && !session.wantList.some((entry) => entry[0].state === 0);

  const render = (): void => {
    const results = window.__perfResults;
    if (!results) return;
    const header = (title: string): string => title.padEnd(18) + BENCH_VIEWS.map((view) => padCell(view[0], 9)).join('');
    const table = (title: string, cell: (value: BenchCell) => string): string => `${title}\n${header('')}\n${results.rows.map((row) => row.cfg.padEnd(18) + BENCH_VIEWS.map((_, index) => {
      const value = row.cells[index];
      return padCell(value ? cell(value) : '·', 9);
    }).join('')).join('\n')}`;
    text = `${results.legacyContext ? 'ORIGINAL CONTEXT (antialias canvas, no FBO)' : `FBO ${session.gpu.msaa}x`}  ${results.w}×${results.h}\n\n`
      + `${table('ms per frame, GPU-synchronised (median of 24)', (c) => c.ms.toFixed(1))}\n\n`
      + `${table('GPU ms, shadow + main (timer query)', (c) => (c.gs + c.gm).toFixed(1))}\n\n`
      + `${table('triangles per frame (M)', (c) => (c.tris / 1e6).toFixed(2))}\n\n`
      + `${table('vs first row: mean |Δ| of 255', (c) => c.mean.toFixed(2))}\n\n`
      + `${table('vs first row: % pixels off by > 16', (c) => c.p16.toFixed(2))}`;
    const out = byId('pfRes');
    out.textContent = text;
    out.classList.remove('mut');
  };

  const controller: PerfController = {
    on: false,
    force: false,
    noCache: false,
    timing: false,
    bench: null,
    diff: null,
    rafs: 0,
    rendered: 0,
    skipped: 0,
    cpu: 0,
    lastGpu: { shadow: 0, main: 0 },
    show(on) {
      controller.on = on;
      root.hidden = !on;
      controller.timing = on || bench !== null;
      if (menuToggle) menuToggle.checked = on;
      invalidate(session);
    },
    toggle() {
      controller.show(!controller.on);
    },
    gpuBegin(name) {
      if (!controller.timing || !timer) return;
      const query = pool.pop() ?? gl.createQuery();
      if (!query) return;
      gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      current = { query, name };
    },
    gpuEnd() {
      if (!current || !timer) return;
      gl.endQuery(timer.TIME_ELAPSED_EXT);
      pending.push(current);
      current = null;
    },
    gpuPoll() {
      if (!timer || !pending.length) return;
      const disjoint: unknown = gl.getParameter(timer.GPU_DISJOINT_EXT);
      while (pending.length) {
        const item = pending[0];
        if (!item) break;
        const available: unknown = gl.getQueryParameter(item.query, gl.QUERY_RESULT_AVAILABLE);
        if (available !== true) break;
        const elapsed: unknown = gl.getQueryParameter(item.query, gl.QUERY_RESULT);
        pending.shift();
        pool.push(item.query);
        if (disjoint !== true && typeof elapsed === 'number') controller.lastGpu[item.name] = elapsed / 1e6;
      }
    },
    tickUi(now) {
      if (!controller.on || now - uiAt < 250) return;
      const dt = (now - uiAt) / 1000;
      uiAt = now;
      const fixed = (value: number): string => value.toFixed(1);
      const strides = session.stat.strides.map((count, index) => count ? `${STRIDES[index]}:${count}` : '').filter(Boolean).join(' ');
      byId('pfStat').textContent = `fps ${fixed(controller.rafs / dt)}  rendered ${fixed(controller.rendered / dt)}/s  skipped ${fixed(controller.skipped / dt)}/s  cpu ${fixed(controller.cpu)} ms/frame  gpu ${fixed(controller.lastGpu.shadow)} + ${fixed(controller.lastGpu.main)} ms (shadow + main)\n`
        + `tiles ${session.stat.tiles}  draw calls ${session.stat.calls}  triangles ${(session.stat.tris / 1e6).toFixed(2)} M  shadow tiles ${session.stat.shTiles}${session.stat.shSkip ? ' (cached)' : ''} culled ${session.stat.shCulled}\n`
        + `mesh strides (per axis max) ${strides || '1:all'}   altitude ${formatDistance(session.cam.h)}   jobs ${session.jobsInFlight} fetch ${session.bundles.queued + session.bundles.fetching}   ${session.useRenderTarget ? `FBO ${session.gpu.msaa}x` : 'default framebuffer'}`;
      controller.rafs = controller.rendered = controller.skipped = 0;
      for (const [input, bit] of debugBoxes) input.checked = (debugFlags() & bit) !== 0;
    },
    pre() {
      if (bench) {
        controller.force = true;
        controller.noCache = true;
        if (bench.phase === 'load' && !bench.viewSet) {
          applyBenchLevel(session.opt, BENCH_CONFIGS.length - 1);
          syncBoxes();
          const view = BENCH_VIEWS[bench.vi];
          if (view) setView(session, view[1]);
          bench.viewSet = true;
          bench.quiet = 0;
          bench.tView = performance.now();
        }
      } else if (diff) {
        controller.force = true;
        controller.noCache = true;
        if (diff.stage === 0) applyBenchLevel(session.opt, 0);
        else applyOptPatch(session.opt, diff.saved);
        syncBoxes();
      }
    },
    post(wallMs) {
      controller.gpuPoll();
      if (diff && !bench) {
        if (diff.stage === 0) {
          diff.ref = grab();
          diff.stage = 1;
        } else if (diff.stage === 1 && diff.ref) {
          const result = diffImage(diff.ref, grab(), session.width, session.height);
          byId('pfRes').textContent = `Quality diff at ${formatDistance(session.cam.h)} (current options vs all off): mean |Δ| ${result.mean.toFixed(2)} / 255, ${result.p16.toFixed(2)} % of pixels differ by > 16, ${result.p48.toFixed(2)} % by > 48`;
          applyOptPatch(session.opt, diff.saved);
          syncBoxes();
          diff = null;
          controller.diff = null;
          controller.force = false;
          controller.noCache = false;
        }
        return;
      }
      if (!bench) return;
      if (bench.phase === 'load') {
        bench.quiet = idle() ? bench.quiet + 1 : 0;
        const waited = performance.now() - bench.tView;
        const view = BENCH_VIEWS[bench.vi];
        byId('pfRes').textContent = `Loading terrain for ${view ? view[0] : 'view'} … ${(waited / 1000).toFixed(0)} s`;
        if (bench.quiet >= 25 || waited > 150000) {
          bench.phase = 'warm';
          bench.ci = 0;
          bench.warm = 0;
          const first = bench.cfgs[0] ?? 0;
          applyBenchLevel(session.opt, first);
          syncBoxes();
        }
        return;
      }
      if (bench.phase === 'warm') {
        if (++bench.warm >= 8) {
          bench.phase = 'meas';
          bench.samples = [];
        }
        return;
      }
      bench.samples.push({
        wall: wallMs,
        gs: controller.lastGpu.shadow,
        gm: controller.lastGpu.main,
        calls: session.stat.calls,
        tris: session.stat.tris,
      });
      if (bench.samples.length < 24) return;
      const cell: BenchCell = {
        ms: median(bench.samples.map((sample) => sample.wall)),
        gs: median(bench.samples.map((sample) => sample.gs)),
        gm: median(bench.samples.map((sample) => sample.gm)),
        tris: bench.samples[0]?.tris ?? 0,
        calls: bench.samples[0]?.calls ?? 0,
        mean: 0,
        p16: 0,
      };
      const image = grab();
      if (bench.ci === 0) bench.ref = image;
      else if (bench.ref) {
        const result = diffImage(bench.ref, image, session.width, session.height);
        cell.mean = result.mean;
        cell.p16 = result.p16;
      }
      const row = window.__perfResults?.rows[bench.ci];
      if (row) row.cells[bench.vi] = cell;
      const nextCfg = bench.cfgs[bench.ci + 1];
      if (bench.ci + 1 < bench.cfgs.length && nextCfg !== undefined) {
        bench.ci++;
        applyBenchLevel(session.opt, nextCfg);
        syncBoxes();
        bench.warm = 0;
        bench.phase = 'warm';
      } else if (bench.vi + 1 < BENCH_VIEWS.length) {
        bench.vi++;
        bench.phase = 'load';
        bench.viewSet = false;
        bench.ref = null;
      } else {
        finish();
        return;
      }
      render();
    },
  };
  // The live readout stores its last timestamp on the controller. The public
  // interface does not need it, so it lives as an own property.
  function finish(): void {
    applyOptPatch(session.opt, saved);
    syncBoxes();
    bench = null;
    controller.bench = null;
    controller.force = false;
    controller.noCache = false;
    controller.timing = controller.on;
    render();
    window.__perfDone = true;
  }

  byId('pfClose').onclick = () => controller.show(false);
  byId('pfOrig').onclick = () => {
    applyBenchLevel(session.opt, 0);
    syncBoxes();
    invalidate(session);
  };
  byId('pfAll').onclick = () => {
    for (const name of OPT_NAMES) session.opt[name] = 1;
    syncBoxes();
    invalidate(session);
  };
  const legacy = byId('pfLegacy');
  legacy.textContent = session.legacy ? 'Leave legacy context (reload)' : 'Original context (reload)';
  legacy.onclick = () => {
    writeStorage('moon.legacy', session.legacy ? null : '1');
    location.reload();
  };
  byId('pfBench').onclick = () => {
    if (bench) return;
    controller.show(true);
    saved = { ...session.opt };
    const cfgs = session.legacy ? [0] : BENCH_CONFIGS.map((_, index) => index);
    bench = { vi: 0, ci: 0, cfgs, phase: 'load', viewSet: false, quiet: 0, warm: 0, samples: [], ref: null, tView: performance.now() };
    controller.bench = bench;
    window.__perfResults = {
      legacyContext: session.legacy,
      w: session.width,
      h: session.height,
      rows: cfgs.map((index) => ({ cfg: BENCH_CONFIGS[index]?.[0] ?? '', cells: [] })),
    };
    controller.timing = true;
    byId('pfRes').textContent = 'Running…';
  };
  byId('pfDiff').onclick = () => {
    if (bench || diff) return;
    diff = { stage: 0, saved: { ...session.opt }, ref: null };
    controller.diff = diff;
  };
  byId('pfCopy').onclick = () => {
    const content = byId('pfRes').textContent ?? '';
    void navigator.clipboard.writeText(content).catch(() => {});
  };
  if (new URLSearchParams(location.search).has('perf')) controller.show(true);
  return controller;
}
