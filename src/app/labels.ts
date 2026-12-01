import { placeLabels } from '../labels/place';
import { viewBasis } from '../geo/matrices';
import type { Session } from './session';

export function drawLabels(session: Session): void {
  const ctx = session.labelCtx;
  const basis = viewBasis(session.cam);
  ctx.setTransform(session.dpr, 0, 0, session.dpr, 0, 0);
  ctx.clearRect(0, 0, session.width / session.dpr, session.height / session.dpr);
  if (!session.showLabels || !session.features) return;
  const labels = placeLabels({
    features: session.features,
    eye: session.cam.eye,
    cameraDir: session.cam.u,
    basis,
    ground: session.cam.ground,
    fovY: session.fovY,
    width: session.width / session.dpr,
    height: session.height / session.dpr,
    measure: (name, font) => {
      ctx.font = font;
      return ctx.measureText(name).width;
    },
  });
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const label of labels) {
    ctx.font = label.font;
    ctx.globalAlpha = label.alpha;
    ctx.letterSpacing = label.letterSpacing;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineJoin = 'round';
    ctx.strokeText(label.name, label.x, label.y);
    ctx.fillStyle = label.fill;
    ctx.fillText(label.name, label.x, label.y);
  }
  ctx.globalAlpha = 1;
  ctx.letterSpacing = '0px';
}
