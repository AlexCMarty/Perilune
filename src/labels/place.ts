import { MOON_RADIUS_M, type Vec3 } from '../geo/constants';
import { clamp, dot, len, scl, sub } from '../geo/vec';
import type { ViewBasis } from '../geo/matrices';

export interface LabelFeature {
  name: string;
  d: number;
  dir: Vec3;
}

export interface PlacedLabel {
  name: string;
  x: number;
  y: number;
  font: string;
  size: number;
  big: boolean;
  alpha: number;
  fill: string;
  letterSpacing: string;
}

export function placeLabels(args: {
  features: readonly LabelFeature[];
  eye: Vec3;
  cameraDir: Vec3;
  basis: ViewBasis;
  ground: number;
  fovY: number;
  width: number;
  height: number;
  measure: (name: string, font: string) => number;
}): PlacedLabel[] {
  const { features, eye, cameraDir, basis, ground, fovY, width, height, measure } = args;
  const focal = (height / 2) / Math.tan(fovY / 2);
  const placed: { rect: [number, number, number, number]; label: PlacedLabel }[] = [];
  const eyeRadius = len(eye);
  const rho = Math.min(MOON_RADIUS_M + ground, MOON_RADIUS_M) - 1500;
  const horizon = Math.acos(clamp(rho / eyeRadius, -1, 1)) + Math.acos(clamp(rho / (rho + 3000), -1, 1));
  const cosHorizon = Math.cos(Math.min(Math.PI, horizon));
  const out: PlacedLabel[] = [];
  for (const feature of features) {
    if (out.length >= 70) break;
    if (dot(feature.dir, cameraDir) < cosHorizon) continue;
    const point = scl(feature.dir, MOON_RADIUS_M);
    const rel = sub(point, eye);
    const z = dot(rel, basis.fwd);
    if (z <= 1) continue;
    const dist = len(rel);
    const pixels = (feature.d * 1000 / dist) * focal;
    if (pixels < 34 || pixels > 2.6 * Math.max(width, height)) continue;
    const sx = width / 2 + (dot(rel, basis.right) / z) * focal;
    const sy = height / 2 - (dot(rel, basis.up) / z) * focal;
    if (sx < -50 || sx > width + 50 || sy < -20 || sy > height + 20) continue;
    const big = feature.d > 300;
    const size = big ? 15 : feature.d > 60 ? 14 : 13;
    const font = `${big ? 'italic 500' : '500'} ${size}px "EB Garamond", Georgia, serif`;
    const textWidth = measure(feature.name, font) + (big ? feature.name.length * 1.6 : 0);
    const rect: [number, number, number, number] = [
      sx - textWidth / 2 - 4,
      sy - size / 2 - 3,
      sx + textWidth / 2 + 4,
      sy + size / 2 + 3,
    ];
    let hit = false;
    for (const previous of placed) {
      const r = previous.rect;
      if (rect[0] < r[2] && rect[2] > r[0] && rect[1] < r[3] && rect[3] > r[1]) {
        hit = true;
        break;
      }
    }
    if (hit) continue;
    const alpha = clamp((pixels - 34) / 40, 0, 1) * clamp((2.6 * Math.max(width, height) - pixels) / 400, 0, 1);
    const label: PlacedLabel = {
      name: feature.name,
      x: sx,
      y: sy,
      font,
      size,
      big,
      alpha,
      fill: big ? '#fff6e3' : '#ffffff',
      letterSpacing: big ? '1.6px' : '0px',
    };
    placed.push({ rect, label });
    out.push(label);
  }
  return out;
}
