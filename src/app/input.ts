import { applyLookDrag, applyWheelZoom, pinchAltitude } from '../geo/camera';
import { joystickOffset, registerTap } from '../input/intent';
import { resetHeading } from './navigation';
import type { Session } from './session';

const MOVE_CODES = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

function typing(): boolean {
  return document.activeElement instanceof HTMLInputElement;
}

export function installInput(session: Session): void {
  const { canvas, dom } = session;

  addEventListener('keydown', (event) => {
    if (event.code === 'Backquote') {
      session.perf.toggle();
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape') {
      if (session.ui.searchOpen()) session.ui.closeSearch();
      else session.ui.togglePause();
      event.preventDefault();
      return;
    }
    if (typing() || session.paused) return;
    if (MOVE_CODES.includes(event.code)) {
      session.keys.add(event.code);
      event.preventDefault();
      session.flying = null;
    }
    if (event.code === 'KeyR') resetHeading(session.cam);
  });
  addEventListener('keyup', (event) => session.keys.delete(event.code));
  addEventListener('blur', () => session.keys.clear());

  canvas.addEventListener('pointerdown', (event) => {
    if (session.paused) return;
    canvas.setPointerCapture(event.pointerId);
    session.pointers.set(event.pointerId, {
      x: event.clientX, y: event.clientY, x0: event.clientX, y0: event.clientY, t0: performance.now(),
    });
    if (session.pointers.size === 2) {
      const [a, b] = [...session.pointers.values()];
      if (a && b) session.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), h: session.cam.h };
    }
    session.flying = null;
  });
  canvas.addEventListener('pointermove', (event) => {
    const pointer = session.pointers.get(event.pointerId);
    if (!pointer || session.paused) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    if (session.pointers.size === 1) {
      applyLookDrag(session.cam, dx, dy, session.fovY, session.height / session.dpr, session.invertY);
    } else if (session.pointers.size === 2 && session.pinch) {
      const [a, b] = [...session.pointers.values()];
      if (!a || !b) return;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      session.cam.h = pinchAltitude(session.pinch.h, session.pinch.d, distance);
    }
  });
  const endPointer = (event: PointerEvent): void => {
    const pointer = session.pointers.get(event.pointerId);
    session.pointers.delete(event.pointerId);
    if (session.pointers.size < 2) session.pinch = null;
    if (pointer && event.type === 'pointerup' && event.pointerType !== 'mouse') {
      const tap = registerTap(
        session.taps,
        performance.now(),
        event.clientX,
        event.clientY,
        performance.now() - pointer.t0,
        Math.hypot(event.clientX - pointer.x0, event.clientY - pointer.y0),
      );
      session.taps = tap.state;
      if (tap.reset) resetHeading(session.cam);
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('dblclick', () => {
    if (!session.paused) resetHeading(session.cam);
  });
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    if (session.paused) return;
    session.flying = null;
    applyWheelZoom(session.cam, event.deltaY, event.deltaMode);
  }, { passive: false });
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  const showJoystick = (): void => document.body.classList.add('touch');
  addEventListener('touchstart', showJoystick, { once: true, passive: true });
  if (matchMedia('(pointer: coarse)').matches) showJoystick();
  dom.joy.addEventListener('pointerdown', (event) => {
    if (session.paused) return;
    session.joyId = event.pointerId;
    dom.joy.setPointerCapture(event.pointerId);
    const rect = dom.joy.getBoundingClientRect();
    session.joyCenter = [rect.left + rect.width / 2, rect.top + rect.height / 2];
    moveJoystick(event);
    session.flying = null;
    event.preventDefault();
  });
  const moveJoystick = (event: PointerEvent): void => {
    if (event.pointerId !== session.joyId || !session.joyCenter) return;
    const max = dom.joy.clientWidth * 0.36;
    const moved = joystickOffset(event.clientX - session.joyCenter[0], event.clientY - session.joyCenter[1], max);
    dom.knob.style.transform = `translate(${moved.x}px, ${moved.y}px)`;
    session.joy = [moved.nx, moved.ny];
  };
  dom.joy.addEventListener('pointermove', moveJoystick);
  const endJoystick = (event: PointerEvent): void => {
    if (event.pointerId !== session.joyId) return;
    session.joyId = null;
    session.joy = [0, 0];
    dom.knob.style.transform = '';
  };
  dom.joy.addEventListener('pointerup', endJoystick);
  dom.joy.addEventListener('pointercancel', endJoystick);
}
