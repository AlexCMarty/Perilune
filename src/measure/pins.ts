import { formatDistance } from '../format/readout';
import type { Vec3 } from '../geo/constants';
import { clamp, dot, len } from '../geo/vec';

export const PIN_COLORS = [
  { id: 'red', label: 'Red', hex: '#e23b3b' },
  { id: 'green', label: 'Green', hex: '#2ea85a' },
  { id: 'yellow', label: 'Yellow', hex: '#f0c400' },
  { id: 'orange', label: 'Orange', hex: '#f07a1a' },
  { id: 'purple', label: 'Purple', hex: '#8e4fd4' },
  { id: 'blue', label: 'Blue', hex: '#2f78e8' },
] as const;

export type PinColorId = (typeof PIN_COLORS)[number]['id'];

export interface SurfacePin {
  color: PinColorId;
  position: Vec3;
  placedAt: number;
}

export interface PinState {
  pins: SurfacePin[];
  pinColor: PinColorId;
}

export interface PinSegment {
  a: SurfacePin;
  b: SurfacePin;
}

/** Screen-space gap between a measurement line and its distance label. */
export const LABEL_GAP_PX = 16;

export function isPinColor(value: string | undefined): value is PinColorId {
  return PIN_COLORS.some((color) => color.id === value);
}

export function pinColorById(id: PinColorId): (typeof PIN_COLORS)[number] {
  const found = PIN_COLORS.find((color) => color.id === id);
  if (!found) throw new RangeError(`unknown pin colour ${id}`);
  return found;
}

/** Great-circle distance at the mean radial distance of the two surface points. */
export function surfaceDistance(a: Vec3, b: Vec3): number {
  const ra = len(a);
  const rb = len(b);
  if (ra < 1 || rb < 1) return 0;
  const cos = clamp(dot(a, b) / (ra * rb), -1, 1);
  return Math.acos(cos) * ((ra + rb) / 2);
}

export function segmentReadout(a: Vec3, b: Vec3): string {
  return formatDistance(surfaceDistance(a, b));
}

export interface LabelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Label position for the segment from (ax, ay) to (bx, by).
 * The label sits beside the midpoint, on the side that points up the screen,
 * far enough that an axis-aligned text box of `text` clears the line.
 */
export function measureLabelPoint(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  gap = LABEL_GAP_PX,
  text: { width: number; height: number } = { width: 0, height: 0 },
): { x: number; y: number } {
  const mx = (ax + bx) / 2;
  const my = (ay + by) / 2;
  const dx = bx - ax;
  const dy = by - ay;
  const span = Math.hypot(dx, dy);
  if (span < 1e-6) return { x: mx, y: my - gap - text.height / 2 };
  let px = -dy / span;
  let py = dx / span;
  if (py > 0) {
    px = -px;
    py = -py;
  }
  const reach = Math.abs(px) * text.width / 2 + Math.abs(py) * text.height / 2;
  const dist = gap + reach;
  return { x: mx + px * dist, y: my + py * dist };
}

function boxesOverlap(a: LabelBox, b: LabelBox, pad: number): boolean {
  return Math.abs(a.x - b.x) * 2 < a.width + b.width + pad
    && Math.abs(a.y - b.y) * 2 < a.height + b.height + pad;
}

/** Slides a label along `away` until it no longer covers labels already placed. */
export function clearLabel(
  point: { x: number; y: number },
  width: number,
  height: number,
  placed: readonly LabelBox[],
  away: { x: number; y: number },
): { x: number; y: number } {
  let x = point.x;
  let y = point.y;
  const span = Math.hypot(away.x, away.y) || 1;
  const ux = away.x / span;
  const uy = away.y / span;
  for (let step = 0; step < 6; step++) {
    const box: LabelBox = { x, y, width, height };
    if (!placed.some((other) => boxesOverlap(box, other, 6))) return { x, y };
    x += ux * (height + 6);
    y += uy * (height + 6);
  }
  return { x, y };
}

/** Consecutive pins of the same colour. Three red pins produce two segments. */
export function pinSegments(pins: readonly SurfacePin[]): PinSegment[] {
  const last = new Map<PinColorId, SurfacePin>();
  const segments: PinSegment[] = [];
  for (const pin of pins) {
    const previous = last.get(pin.color);
    if (previous) segments.push({ a: previous, b: pin });
    last.set(pin.color, pin);
  }
  return segments;
}

export function appendPin(state: PinState, position: Vec3, placedAt: number): void {
  state.pins.push({ color: state.pinColor, position, placedAt });
}

export function removeLastPin(state: PinState): boolean {
  for (let i = state.pins.length - 1; i >= 0; i--) {
    if (state.pins[i]?.color === state.pinColor) {
      state.pins.splice(i, 1);
      return true;
    }
  }
  return false;
}

export function clearActivePins(state: PinState): boolean {
  const next = state.pins.filter((pin) => pin.color !== state.pinColor);
  if (next.length === state.pins.length) return false;
  state.pins = next;
  return true;
}

export function countActivePins(state: PinState): number {
  let count = 0;
  for (const pin of state.pins) if (pin.color === state.pinColor) count++;
  return count;
}

/** Removes up to `max` newest pins of the active colour placed inside `windowMs`. */
export function undoRecentPins(state: PinState, now: number, windowMs: number, max: number): number {
  let removed = 0;
  while (removed < max) {
    let index = -1;
    for (let i = state.pins.length - 1; i >= 0; i--) {
      if (state.pins[i]?.color === state.pinColor) {
        index = i;
        break;
      }
    }
    const last = index >= 0 ? state.pins[index] : undefined;
    if (!last || now - last.placedAt > windowMs) break;
    state.pins.splice(index, 1);
    removed++;
  }
  return removed;
}
