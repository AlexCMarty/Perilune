export interface ControlIntent {
  forward: number;
  side: number;
  zoom: number;
}

const held = (keys: ReadonlySet<string>, ...codes: string[]): boolean => codes.some((code) => keys.has(code));

export function controlIntent(keys: ReadonlySet<string>, joyX: number, joyY: number): ControlIntent {
  let forward = 0;
  let side = 0;
  let zoom = 0;
  if (held(keys, 'KeyW', 'ArrowUp')) forward += 1;
  if (held(keys, 'KeyS', 'ArrowDown')) forward -= 1;
  if (held(keys, 'KeyD', 'ArrowRight')) side += 1;
  if (held(keys, 'KeyA', 'ArrowLeft')) side -= 1;
  if (held(keys, 'ShiftLeft', 'ShiftRight')) zoom -= 1;
  if (keys.has('Space')) zoom += 1;
  forward += joyY;
  side += joyX;
  return { forward, side, zoom };
}

export interface TapState {
  lastTap: number;
  tapPos: [number, number] | null;
}

export function registerTap(
  state: TapState,
  now: number,
  x: number,
  y: number,
  durationMs: number,
  travelPx: number,
): { reset: boolean; state: TapState } {
  if (durationMs >= 250 || travelPx >= 12) return { reset: false, state };
  const closeInTime = now - state.lastTap < 320;
  const closeInSpace = state.tapPos !== null && Math.hypot(x - state.tapPos[0], y - state.tapPos[1]) < 40;
  if (state.lastTap !== 0 && closeInTime && closeInSpace) {
    return { reset: true, state: { lastTap: 0, tapPos: null } };
  }
  return { reset: false, state: { lastTap: now, tapPos: [x, y] } };
}

/** Movement below this, held briefly, is a pin click rather than a look drag. */
export const PLACE_CLICK_TRAVEL_PX = 8;
export const PLACE_CLICK_MAX_MS = 800;

export function isPlaceClick(durationMs: number, travelPx: number): boolean {
  return durationMs < PLACE_CLICK_MAX_MS && travelPx < PLACE_CLICK_TRAVEL_PX;
}

export function joystickOffset(dx: number, dy: number, max: number): { x: number; y: number; nx: number; ny: number } {
  let x = dx;
  let y = dy;
  const length = Math.hypot(x, y);
  if (length > max) {
    x *= max / length;
    y *= max / length;
  }
  return { x, y, nx: x / max, ny: -y / max };
}
