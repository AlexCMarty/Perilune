import type { Camera, Flight } from '../geo/camera';
import type { Vec3 } from '../geo/constants';
import type { Vec4 } from '../geo/matrices';
import type { TapState } from '../input/intent';
import type { PinColorId, SurfacePin } from '../measure/pins';
import type { LunarFeature } from '../search/features';
import type { OptFlags, Tune } from '../render/frame-math';
import type { BundleCache } from './bundles';
import type { GpuKit } from './gpu';
import type { JobPool } from './jobs';
import type { Tile } from './tile';

export interface FrameStats {
  calls: number;
  tris: number;
  tiles: number;
  shTiles: number;
  shCulled: number;
  shSkip: number;
  strides: number[];
}

export interface PerfController {
  on: boolean;
  force: boolean;
  noCache: boolean;
  timing: boolean;
  bench: object | null;
  diff: object | null;
  rafs: number;
  rendered: number;
  skipped: number;
  cpu: number;
  lastGpu: { shadow: number; main: number };
  pre(): void;
  post(wallMs: number): void;
  gpuBegin(name: 'shadow' | 'main'): void;
  gpuEnd(): void;
  gpuPoll(): void;
  tickUi(now: number): void;
  show(on: boolean): void;
  toggle(): void;
}

export interface DomRefs {
  alt: HTMLElement;
  pos: HTMLElement;
  pause: HTMLElement;
  pauseBtn: HTMLButtonElement;
  search: HTMLElement;
  searchBtn: HTMLButtonElement;
  query: HTMLInputElement;
  suggestions: HTMLUListElement;
  ghost: HTMLElement;
  joy: HTMLElement;
  knob: HTMLElement;
  resume: HTMLButtonElement;
  noGl: HTMLElement;
}

export interface UiHooks {
  togglePause(force?: boolean): void;
  closeSearch(): void;
  openSearch(): void;
  searchOpen(): boolean;
  syncPins(): void;
}

export interface PointerSample {
  x: number;
  y: number;
  x0: number;
  y0: number;
  t0: number;
  drag: boolean;
}

export interface ShadowPassState {
  lists: [Tile[], Tile[]];
  strides: [number[], number[]];
  cache: {
    valid: boolean;
    M: [Float32Array, Float32Array];
    lists: [Tile[], Tile[]];
    strides: [number[], number[]];
  };
}

/** Mutable viewer state. Pure helpers read pieces of this; they do not own it. */
export interface Session {
  gl: WebGL2RenderingContext;
  canvas: HTMLCanvasElement;
  labelCanvas: HTMLCanvasElement;
  labelCtx: CanvasRenderingContext2D;
  aniso: EXT_texture_filter_anisotropic | null;
  maxAniso: number;
  legacy: boolean;
  useRenderTarget: boolean;
  opt: OptFlags;
  tune: Tune;
  cam: Camera;
  fovY: number;
  paused: boolean;
  flying: Flight | null;
  keys: Set<string>;
  joy: [number, number];
  invertY: boolean;
  lightDir: Vec3 | null;
  width: number;
  height: number;
  dpr: number;
  splitK: number;
  roots: Tile[];
  drawList: Tile[];
  wantList: [Tile, number][];
  frameNo: number;
  counters: { epoch: number; liveGeoms: number };
  jobsInFlight: number;
  showLabels: boolean;
  pins: SurfacePin[];
  pinColor: PinColorId;
  features: LunarFeature[] | null;
  featureTypes: string[];
  starVao: WebGLVertexArrayObject | null;
  starCount: number;
  gpu: GpuKit;
  invalid: boolean;
  seenEpoch: number;
  lastDraw: Tile[];
  sigNow: Float64Array;
  sigLast: Float64Array;
  stat: FrameStats;
  groundSmoothed: number | null;
  started: boolean;
  lastTime: number;
  hudTime: number;
  syncPx: Uint8Array;
  bundles: BundleCache;
  jobs: JobPool;
  dom: DomRefs;
  ui: UiHooks;
  perf: PerfController;
  pointers: Map<number, PointerSample>;
  pinch: { d: number; h: number } | null;
  taps: TapState;
  joyId: number | null;
  joyCenter: [number, number] | null;
  shadowPass: ShadowPassState;
  planes: Vec4[];
}

export function invalidate(session: Session): void {
  session.invalid = true;
}

export function debugFlags(): number {
  const value: unknown = window.__dbgFlags;
  return typeof value === 'number' ? value : 0;
}

export function failingUi(): UiHooks {
  const fail = (): never => {
    throw new Error('UI is not installed');
  };
  return { togglePause: fail, closeSearch: fail, openSearch: fail, searchOpen: () => false, syncPins(): void {} };
}

export function idlePerf(): PerfController {
  const fail = (): never => {
    throw new Error('performance panel is not installed');
  };
  return {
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
    pre: fail,
    post: fail,
    gpuBegin: fail,
    gpuEnd: fail,
    gpuPoll: fail,
    tickUi: fail,
    show: fail,
    toggle: fail,
  };
}
