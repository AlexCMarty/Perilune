import type { Vec3 } from './geo/constants';

export interface PerfResults {
  legacyContext: boolean;
  w: number;
  h: number;
  rows: { cfg: string; cells: ({
    ms: number;
    gs: number;
    gm: number;
    tris: number;
    calls: number;
    mean: number;
    p16: number;
  } | undefined)[] }[];
}

export interface MoonDebug {
  cam: unknown;
  roots: unknown;
  opt: unknown;
  tune: unknown;
  perf: unknown;
  stat: unknown;
  invalidate: () => void;
  setView: (altitude: number) => void;
  groundAt: (direction: Vec3) => number | null;
  faceOf: (direction: Vec3) => [number, number, number];
  dbg: () => unknown;
  go: (name: string) => void;
  stats: () => unknown;
}

declare global {
  interface Window {
    __dbgFlags?: number;
    __dbg?: { drawn: number };
    __moon?: MoonDebug;
    __perfResults?: PerfResults;
    __perfDone?: boolean;
  }
}
