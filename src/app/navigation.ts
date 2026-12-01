import { northOf, planFlight, type Camera } from '../geo/camera';
import { latLonToDir } from '../geo/cube';
import type { LunarFeature } from '../search/features';
import type { Session } from './session';
import { invalidate } from './session';

export function setView(session: Session, altitude: number): void {
  session.cam.u = latLonToDir(-43.31, -11.36);
  session.cam.f = northOf(session.cam.u);
  session.cam.h = altitude;
  session.cam.pitchOff = 0;
  session.flying = null;
  session.groundSmoothed = null;
  session.lightDir = null;
  invalidate(session);
}

export function goToFeature(session: Session, feature: LunarFeature): void {
  session.ui.closeSearch();
  session.flying = planFlight(session.cam, feature.dir, feature.d);
}

export function resetHeading(cam: Camera): void {
  cam.pitchOff = 0;
  cam.f = northOf(cam.u);
}
