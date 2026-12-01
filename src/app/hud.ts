import { formatDistance, formatPosition } from '../format/readout';
import type { Session } from './session';

export function updateHud(session: Session, now: number): void {
  if (now - session.hudTime < 90) return;
  session.hudTime = now;
  const altitude = formatDistance(session.cam.h);
  const position = formatPosition(session.cam.u);
  if (altitude !== session.dom.alt.textContent) session.dom.alt.textContent = altitude;
  if (position !== session.dom.pos.textContent) session.dom.pos.textContent = position;
}
