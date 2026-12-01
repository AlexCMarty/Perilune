import { viewBasis } from '../geo/matrices';
import {
  appendPin,
  clearActivePins,
  clearLabel,
  measureLabelPoint,
  pinColorById,
  pinSegments,
  removeLastPin,
  segmentReadout,
  undoRecentPins,
  type LabelBox,
} from '../measure/pins';
import { pickSurface, pointerRay, projectSurface } from '../measure/pick';
import { groundHeight } from './tile';
import { invalidate, type Session } from './session';

/** How long after a click it still counts as part of a double-click reset. */
export const DOUBLE_CLICK_UNDO_MS = 500;

export function placePin(session: Session, clientX: number, clientY: number): boolean {
  const rect = session.canvas.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;
  const position = pickSurface(
    session.cam.eye,
    pointerRay(clientX, clientY, rect, viewBasis(session.cam), session.fovY),
    (direction) => groundHeight(session.roots, direction),
  );
  if (!position) return false;
  appendPin(session, position, performance.now());
  session.canvas.focus({ preventScroll: true });
  invalidate(session);
  session.ui.syncPins();
  return true;
}

export function removeActivePin(session: Session): boolean {
  if (!removeLastPin(session)) return false;
  invalidate(session);
  session.ui.syncPins();
  return true;
}

export function clearActiveColor(session: Session): boolean {
  if (!clearActivePins(session)) return false;
  invalidate(session);
  session.ui.syncPins();
  return true;
}

export function undoDoubleClickPins(session: Session, now: number): number {
  const removed = undoRecentPins(session, now, DOUBLE_CLICK_UNDO_MS, 2);
  if (removed === 0) return 0;
  invalidate(session);
  session.ui.syncPins();
  return removed;
}

/** Dots, connecting lines, and the distance above each segment. The label canvas is already cleared. */
export function drawMeasure(session: Session): void {
  if (session.pins.length === 0) return;
  const ctx = session.labelCtx;
  const width = session.width / session.dpr;
  const height = session.height / session.dpr;
  const basis = viewBasis(session.cam);
  const eye = session.cam.eye;
  ctx.setTransform(session.dpr, 0, 0, session.dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '600 13px Barlow, system-ui, sans-serif';
  ctx.letterSpacing = '0px';

  const projected = session.pins.map((pin) => (
    projectSurface(pin.position, eye, basis, session.fovY, width, height)
  ));
  const segments = pinSegments(session.pins);

  for (const segment of segments) {
    const a = projected[session.pins.indexOf(segment.a)];
    const b = projected[session.pins.indexOf(segment.b)];
    if (!a || !b) continue;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineWidth = 4.5;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = pinColorById(segment.a.color).hex;
    ctx.stroke();
  }

  session.pins.forEach((pin, index) => {
    const point = projected[index];
    if (!point) return;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = pinColorById(pin.color).hex;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.stroke();
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  });

  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.72)';
  ctx.fillStyle = '#ffffff';
  const placed: LabelBox[] = [];
  const textHeight = 14;
  for (const segment of segments) {
    const a = projected[session.pins.indexOf(segment.a)];
    const b = projected[session.pins.indexOf(segment.b)];
    if (!a || !b) continue;
    const text = segmentReadout(segment.a.position, segment.b.position);
    const textWidth = ctx.measureText(text).width;
    const anchor = measureLabelPoint(a.x, a.y, b.x, b.y, 8, { width: textWidth, height: textHeight });
    const label = clearLabel(
      anchor,
      textWidth,
      textHeight,
      placed,
      { x: anchor.x - (a.x + b.x) / 2, y: anchor.y - (a.y + b.y) / 2 },
    );
    placed.push({ x: label.x, y: label.y, width: textWidth, height: textHeight });
    ctx.strokeText(text, label.x, label.y);
    ctx.fillText(text, label.x, label.y);
  }
}
