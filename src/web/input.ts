/**
 * Mouse and keyboard input on the scene canvas. Both feed the same sink
 * (cursor target / key mask / gripper toggle), which main.ts forwards to the
 * worker with an increasing input seq.
 *
 * - Mouse: pointermove ray-casts onto the table-top plane (z = 0.05) and
 *   sends the hit xy. A primary-button press + release that moved less than
 *   CLICK_SLOP_PX toggles the gripper; a drag does not.
 * - Keyboard (canvas must have focus; it has tabindex=0): arrows set world
 *   KEY_* bits while held, matching the camera (renderer.ts), which looks
 *   along +y with +x to the right: ArrowRight = +x (away from the robot
 *   base), ArrowLeft = -x, ArrowUp = +y (away from the viewer), ArrowDown =
 *   -y. Space
 *   toggles the gripper (auto-repeat ignored). preventDefault on these keys
 *   stops page scrolling while the canvas has focus.
 */
import { KEY_NEG_X, KEY_NEG_Y, KEY_POS_X, KEY_POS_Y } from "../sim/prototypeApi.js";

export const CLICK_SLOP_PX = 5;

/** Arrow key (KeyboardEvent.key) -> world KEY_* bit for the default camera. */
export const ARROW_KEY_BITS: ReadonlyMap<string, number> = new Map([
  ["ArrowUp", KEY_POS_Y],
  ["ArrowDown", KEY_NEG_Y],
  ["ArrowLeft", KEY_NEG_X],
  ["ArrowRight", KEY_POS_X],
]);

export interface InputSink {
  /** t0 is the input time on the performance.now() clock. */
  cursor(x: number, y: number, t0: number): void;
  keys(mask: number, t0: number): void;
  toggle(t0: number): void;
  /** Handler time minus event.timeStamp (ms) for each input event that is forwarded. */
  dispatchDelay(ms: number): void;
}


export function attachInput(
  canvas: HTMLCanvasElement,
  rayToTable: (clientX: number, clientY: number) => [number, number] | null,
  sink: InputSink,
): void {
  /** Event time on the performance.now() clock (event.timeStamp when it is usable); records the dispatch delay. */
  const eventTime = (ev: Event): number => {
    const now = performance.now();
    const ts = ev.timeStamp;
    const t0 = Number.isFinite(ts) && ts > 0 && ts <= now ? ts : now;
    sink.dispatchDelay(now - t0);
    return t0;
  };
  let down: { x: number; y: number; id: number } | null = null;
  let mask = 0;

  canvas.addEventListener("pointermove", (ev) => {
    const hit = rayToTable(ev.clientX, ev.clientY);
    if (hit !== null) sink.cursor(hit[0], hit[1], eventTime(ev));
  });
  canvas.addEventListener("pointerdown", (ev) => {
    canvas.focus({ preventScroll: true });
    if (ev.button === 0) down = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
  });
  canvas.addEventListener("pointerup", (ev) => {
    const d = down;
    down = null;
    if (d === null || ev.button !== 0 || ev.pointerId !== d.id) return;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    if (dx * dx + dy * dy < CLICK_SLOP_PX * CLICK_SLOP_PX) sink.toggle(eventTime(ev));
  });
  canvas.addEventListener("pointercancel", () => {
    down = null;
  });

  canvas.addEventListener("keydown", (ev) => {
    const bit = ARROW_KEY_BITS.get(ev.key);
    if (bit !== undefined) {
      ev.preventDefault();
      if ((mask & bit) === 0) {
        mask |= bit;
        sink.keys(mask, eventTime(ev));
      }
      return;
    }
    if (ev.key === " " || ev.code === "Space") {
      ev.preventDefault();
      if (!ev.repeat) sink.toggle(eventTime(ev));
    }
  });
  canvas.addEventListener("keyup", (ev) => {
    const bit = ARROW_KEY_BITS.get(ev.key);
    if (bit !== undefined) {
      ev.preventDefault();
      if ((mask & bit) !== 0) {
        mask &= ~bit;
        sink.keys(mask, eventTime(ev));
      }
    } else if (ev.key === " " || ev.code === "Space") {
      ev.preventDefault();
    }
  });
  canvas.addEventListener("blur", () => {
    if (mask !== 0) {
      mask = 0;
      sink.keys(0, performance.now());
    }
  });
}
