import { orbitAltitude, splitFactor, verticalFov } from '../geo/camera';
import type { Session } from './session';
import { invalidate } from './session';

export function resize(session: Session): void {
  const cssW = innerWidth;
  const cssH = innerHeight;
  session.dpr = Math.min(window.devicePixelRatio || 1, 2);
  session.width = Math.round(cssW * session.dpr);
  session.height = Math.round(cssH * session.dpr);
  session.canvas.width = session.width;
  session.canvas.height = session.height;
  session.labelCanvas.width = session.width;
  session.labelCanvas.height = session.height;
  session.fovY = verticalFov(cssW / cssH);
  session.splitK = splitFactor(session.height);
}

export function placeInitialCamera(session: Session): void {
  session.cam.h = orbitAltitude(session.fovY, session.width / session.height);
}

export function onResize(session: Session): void {
  resize(session);
  invalidate(session);
}
