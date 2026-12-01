import { applyOptPatch, OPT_NAMES, type OptFlags } from '../render/frame-math';

export const BENCH_VIEWS = [
  ['orbit', 4.6e6],
  ['145 km', 145e3],
  ['10.8 km', 10.8e3],
  ['800 m', 800],
  ['58 m', 58],
  ['3 m', 3],
] as const;

export const BENCH_CONFIGS: readonly (readonly [string, Partial<OptFlags>])[] = [
  ['orig (all off)', { demand: 0, shCull: 0, shCache: 0, earlyZ: 0, skipUnlit: 0, octStart: 0, texNoise: 0, decim: 0, horizon: 0 }],
  ['+2 shadow culling', { shCull: 1 }],
  ['+4 early-Z', { earlyZ: 1 }],
  ['+5,6,7 shader', { skipUnlit: 1, octStart: 1, texNoise: 1 }],
  ['+3 mesh+horizon', { decim: 1, horizon: 1 }],
];

export const OPT_LABEL: Record<(typeof OPT_NAMES)[number], string> = {
  demand: '1 render on demand',
  shCull: '2a shadow culling',
  shCache: '2b shadow cache',
  earlyZ: '4 early-Z',
  skipUnlit: '5 skip unlit detail',
  octStart: '6 octaves from mesh res.',
  texNoise: '7 noise texture',
  decim: '3a mesh decimation',
  horizon: '3b tight horizon',
};

export const DEBUG_TOGGLES: readonly (readonly [number, string])[] = [
  [1, 'no shadows (lookup)'],
  [2, 'no detail'],
  [4, 'flat albedo'],
  [8, 'no pebbles'],
  [16, 'no octaves'],
  [32, 'vertex stage only'],
  [64, 'no shadow pass'],
];

/** Optimisation level `index` is the stack of every config up to and including that row. */
export function benchPatch(index: number): Partial<OptFlags> {
  const patch: Partial<OptFlags> = {};
  for (let k = 0; k <= index; k++) Object.assign(patch, BENCH_CONFIGS[k]?.[1]);
  return patch;
}

export function applyBenchLevel(opt: OptFlags, index: number): void {
  applyOptPatch(opt, benchPatch(index));
}
