/** Copy the red byte of each tightly packed RGBA pixel into `out`. */
export function copyRedChannel(rgba: Uint8ClampedArray, out: Uint8Array): void {
  if (rgba.length < out.length * 4) throw new Error(`rgba short for ${out.length} pixels`);
  for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4] ?? 0;
}
