import { BundleCache } from './app/bundles';
import { frame } from './app/draw';
import { createGpu } from './app/gpu';
import { installInput } from './app/input';
import { createJobPool, workerCount } from './app/jobs';
import { createPerf } from './app/perf-panel';
import { debugFlags, failingUi, idlePerf, invalidate, type Session } from './app/session';
import { groundHeight, Tile, type TileHost } from './app/tile';
import { installUi } from './app/ui';
import { onResize, placeInitialCamera, resize } from './app/viewport';
import { createCamera, pitchAngle } from './geo/camera';
import { faceOf } from './geo/cube';
import { len } from './geo/vec';
import { anisotropy, createGl } from './gl/context';
import { requireCanvas, requireElement } from './dom';
import { goToFeature, setView } from './app/navigation';
import { defaultOpts } from './render/frame-math';
import { featuresFromCatalog, parseCatalog } from './search/features';
import { decodeStarCatalog } from './stars/catalog';
import { readStorage } from './storage';
import { MOON_RADIUS_M } from './geo/constants';

function start(): void {
const canvas = requireCanvas('gl');
const labelCanvas = requireCanvas('labels');
const labelCtx = labelCanvas.getContext('2d');
const noGl = requireElement('nogl', HTMLElement);
if (!labelCtx) throw new Error('2D label context is unavailable');

const legacy = new URLSearchParams(location.search).has('legacy') || readStorage('moon.legacy') === '1';
const gl = createGl(canvas, legacy);
if (!gl) {
  noGl.hidden = false;
  return;
}

const { ext, max } = anisotropy(gl);
const gpu = createGpu(gl, !legacy);
const jobs = createJobPool(workerCount());
const bundles = new BundleCache((bytes) => jobs.png(bytes));
const counters = { epoch: 0, liveGeoms: 0 };
const host: TileHost = {
  gl,
  aniso: ext,
  maxAniso: max,
  indexBuffer: gpu.indexBuffer,
  counters,
  bundles,
  jobs,
};

const session: Session = {
  gl,
  canvas,
  labelCanvas,
  labelCtx,
  aniso: ext,
  maxAniso: max,
  legacy,
  useRenderTarget: !legacy,
  opt: defaultOpts(legacy),
  tune: { noiseK: 6, quad: 8, err: 2 },
  cam: createCamera(4.6e6),
  fovY: Math.PI / 3,
  paused: false,
  flying: null,
  keys: new Set(),
  joy: [0, 0],
  invertY: false,
  lightDir: null,
  width: 1,
  height: 1,
  dpr: 1,
  splitK: 2.2,
  roots: [0, 1, 2, 3, 4, 5].map((face) => new Tile(host, 0, face, 0, 0, null)),
  drawList: [],
  wantList: [],
  frameNo: 0,
  counters,
  jobsInFlight: 0,
  showLabels: false,
  pins: [],
  pinColor: 'red',
  features: null,
  featureTypes: [],
  starVao: null,
  starCount: 0,
  gpu,
  invalid: true,
  seenEpoch: -1,
  lastDraw: [],
  sigNow: new Float64Array(24),
  sigLast: new Float64Array(24),
  stat: { calls: 0, tris: 0, tiles: 0, shTiles: 0, shCulled: 0, shSkip: 0, strides: [0, 0, 0, 0, 0, 0, 0] },
  groundSmoothed: null,
  started: false,
  lastTime: performance.now(),
  hudTime: 0,
  syncPx: new Uint8Array(4),
  bundles,
  jobs,
  dom: {
    alt: requireElement('alt', HTMLElement),
    pos: requireElement('pos', HTMLElement),
    pause: requireElement('pause', HTMLElement),
    pauseBtn: requireElement('pauseBtn', HTMLButtonElement),
    search: requireElement('search', HTMLElement),
    searchBtn: requireElement('searchBtn', HTMLButtonElement),
    query: requireElement('q', HTMLInputElement),
    suggestions: requireElement('sug', HTMLUListElement),
    ghost: requireElement('ghost', HTMLElement),
    joy: requireElement('joy', HTMLElement),
    knob: requireElement('knob', HTMLElement),
    resume: requireElement('resume', HTMLButtonElement),
    noGl,
  },
  ui: failingUi(),
  perf: idlePerf(),
  pointers: new Map(),
  pinch: null,
  taps: { lastTap: 0, tapPos: null },
  joyId: null,
  joyCenter: null,
  shadowPass: {
    lists: [[], []],
    strides: [[], []],
    cache: {
      valid: false,
      M: [new Float32Array(16), new Float32Array(16)],
      lists: [[], []],
      strides: [[], []],
    },
  },
  planes: [],
};

const suggestions = installUi(session);
session.perf = createPerf(session);
installInput(session);
resize(session);
placeInitialCamera(session);
addEventListener('resize', () => onResize(session));

void fetch('data/stars.txt').then((response) => response.text()).then((text) => {
  const data = decodeStarCatalog(text);
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  if (!vao || !buffer) return;
  session.starCount = data.length / 5;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
  gl.bindVertexArray(null);
  session.starVao = vao;
}).catch((error: unknown) => console.warn(error));

void fetch('data/names.json').then((response) => response.json()).then((body: unknown) => {
  const catalog = parseCatalog(body);
  session.featureTypes = catalog.types;
  session.features = featuresFromCatalog(catalog);
  suggestions.refresh();
}).catch((error: unknown) => console.warn(error));

window.__moon = {
  cam: session.cam,
  roots: session.roots,
  opt: session.opt,
  tune: session.tune,
  perf: session.perf,
  stat: session.stat,
  invalidate: () => invalidate(session),
  setView: (altitude) => setView(session, altitude),
  groundAt: (direction) => groundHeight(session.roots, direction),
  faceOf,
  dbg: () => {
    const [face, s, t] = faceOf(session.cam.u);
    let tile = session.roots[face];
    while (tile && tile.children && tile.childrenReady()) {
      const half = tile.sz / 2;
      const i = s >= tile.s0 + half ? 1 : 0;
      const j = t >= tile.t0 + half ? 1 : 0;
      tile = tile.children[j * 2 + i];
    }
    const height = tile && tile.state === 2 ? tile.heightAt(s, t) : null;
    return {
      L: tile?.L ?? -1,
      inDraw: tile ? session.drawList.includes(tile) : false,
      hAt: height,
      ground: session.cam.ground,
      eyeAbove: height === null ? null : len(session.cam.eye) - MOON_RADIUS_M - height,
      drawLevels: session.drawList.map((item) => item.L).sort((a, b) => b - a).slice(0, 12),
      pitch: pitchAngle(session.cam) * 180 / Math.PI,
    };
  },
  go: (name) => {
    const feature = session.features?.find((item) => item.name === name);
    if (feature) goToFeature(session, feature);
  },
  stats: () => ({
    frame: session.frameNo,
    draw: session.drawList.length,
    live: session.counters.liveGeoms,
    bundles: session.bundles.size,
    mb: (session.bundles.byteCount / 1e6).toFixed(1),
    jobs: session.jobsInFlight,
    debug: debugFlags(),
  }),
};

const loop = (now: number): void => {
  frame(session, now);
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);
}

start();
