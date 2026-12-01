export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[sorted.length >> 1] ?? 0;
}

export interface ImageDiff {
  mean: number;
  p16: number;
  p48: number;
}

export function diffImage(a: Uint8Array, b: Uint8Array, width: number, height: number): ImageDiff {
  let sum = 0;
  let n16 = 0;
  let n48 = 0;
  const pixels = width * height;
  for (let i = 0; i < a.length; i += 4) {
    const d = (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) + Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) + Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0))) / 3;
    sum += d;
    if (d > 16) n16++;
    if (d > 48) n48++;
  }
  return { mean: sum / pixels, p16: (100 * n16) / pixels, p48: (100 * n48) / pixels };
}

export function padCell(value: string, width: number): string {
  return value.padStart(width);
}
