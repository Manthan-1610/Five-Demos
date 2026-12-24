/**
 * Spike task 2: PrototypeSession, the input path, the 50 Hz controller loop,
 * demo recording, import / export and the divergence report for one scene.
 *
 * Fixed timestep: input setters only store values. advance(n) runs n control
 * ticks; each tick samples the stored input at the tick boundary, turns it
 * into one action (quantised, clamped), records state + action if a demo is
 * being recorded, and applies the action with scene.tick(). So the action
 * recorded at tick k is exactly the action applied at tick k, and advance(a)
 * then advance(b) gives the same states as advance(a + b): how a caller
 * chunks ticks (rendering pace) cannot change results.
 *
 * Steering waits for the cursor: after the session is created, after every
 * startDemo() and after a discard (undoDemo() while recording), cursor targets
 * outside the reach region are ignored until one lands inside it (or a movement
 * key is held outside an automatic sequence). A pointer entering the
 * canvas from the page's controls first hits the table plane far beyond the
 * table; without this gate the clamp would send the gripper to a corner of the
 * region before the player reaches the block (founder demos, spike task 2).
 */
import {
  HOME_EE,
  KEY_STEP,
  MAX_EE_STEP,
  clampToReachRegion,
  inReachRegion,
  quantize,
} from "./control.js";
import { clampFinite } from "./ik.js";
import {
  STATE_SIZE,
  parseDemoFile,
  serializeDemoFile,
  type RecordedDemo,
} from "./demo.js";
import { divergenceReport, type DivergenceReportExt } from "./divergence.js";
import type { PrototypeSceneExt, VerticalScheme } from "./prototype.js";
import {
  KEY_NEG_X,
  KEY_NEG_Y,
  KEY_POS_X,
  KEY_POS_Y,
  MAX_DEMOS_PER_FILE,
  MAX_DEMO_TICKS,
  type DemoEndReason,
  type ImportResult,
  type PrototypeScene,
  type PrototypeSession,
} from "./prototypeApi.js";

// ---------------------------------------------------------------------------
// Automatic success detection (ends a demo with endReason "success").

/** Block centre within this horizontal distance of the target centre, metres (the marker radius). */
export const SUCCESS_RADIUS = 0.02;
/** Block centre z band while resting on the table (rest z is about 0.0649). */
export const SUCCESS_Z_MIN = 0.06;
export const SUCCESS_Z_MAX = 0.07;
/** Block linear speed below this, m/s. */
export const SUCCESS_MAX_SPEED = 0.01;
/** The conditions (plus jaws open and no automatic sequence running) must hold this many consecutive ticks. */
export const SUCCESS_HOLD_TICKS = 5;
/** Toggles queued between two ticks beyond this are dropped. */
export const MAX_PENDING_TOGGLES = 4;

/** Members of the session beyond the frozen contract. */
export interface PrototypeSessionExt extends PrototypeSession {
  readonly scene: PrototypeSceneExt;
  readonly scheme: VerticalScheme;
  /** True while an automatic descend / actuate / lift runs. Meanwhile held keys and toggles are ignored; a cursor target is stored and followed afterwards. */
  readonly autoSequenceActive: boolean;
  /**
   * False after creation, startDemo() and a discard until a cursor target inside
   * the reach region is set, or a movement key is held outside an automatic
   * sequence; until then cursor targets outside the region are ignored and the
   * gripper holds its place.
   */
  readonly steeringArmed: boolean;
  /** The raw cursor target last set (or moved by keys), before the region clamp. Copy. */
  cursorTarget(): Float64Array;
  /** The kept demos (read-only view; do not mutate). */
  demos(): readonly RecordedDemo[];
  /** The current state row (STATE_SIZE values, quantised), as it would be recorded now. */
  observe(): number[];
  divergenceReport(): DivergenceReportExt;
}

function isExtScene(scene: PrototypeScene): scene is PrototypeSceneExt {
  return typeof (scene as Partial<PrototypeSceneExt>).commandedPosition === "function";
}

class Session implements PrototypeSessionExt {
  readonly scene: PrototypeSceneExt;
  private cursorX = HOME_EE[0];
  private cursorY = HOME_EE[1];
  private keys = 0;
  private armed = false;
  private pendingToggles = 0;
  private rec = false;
  private recActions: number[][] = [];
  private recStates: number[][] = [];
  private successRun = 0;
  private list: RecordedDemo[] = [];
  private endReason: DemoEndReason | null = null;
  private readonly clampOut = new Float64Array(2);

  constructor(scene: PrototypeSceneExt) {
    this.scene = scene;
  }

  get scheme(): VerticalScheme {
    return this.scene.scheme;
  }

  get tickCount(): number {
    return this.scene.ticks;
  }

  get recording(): boolean {
    return this.rec;
  }

  get demoCount(): number {
    return this.list.length;
  }

  get lastEndReason(): DemoEndReason | null {
    return this.endReason;
  }

  get steeringArmed(): boolean {
    return this.armed;
  }

  get autoSequenceActive(): boolean {
    return this.scene.autoSequenceActive();
  }

  setCursorTarget(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (!this.armed) {
      if (!inReachRegion(x, y)) return;
      this.armed = true;
    }
    this.cursorX = x;
    this.cursorY = y;
  }

  setKeys(mask: number): void {
    this.keys = Number.isInteger(mask) ? mask & (KEY_POS_X | KEY_NEG_X | KEY_POS_Y | KEY_NEG_Y) : 0;
  }

  toggleGripper(): void {
    if (this.pendingToggles < MAX_PENDING_TOGGLES) this.pendingToggles++;
  }

  cursorTarget(): Float64Array {
    return Float64Array.of(this.cursorX, this.cursorY);
  }

  commandedTarget(): Float64Array {
    const c = this.scene.commandedPosition();
    return Float64Array.of(c[0]!, c[1]!);
  }

  observe(): number[] {
    const ee = this.scene.eePosition();
    const block = this.scene.blockPosition();
    const target = this.scene.targetPosition();
    const row = new Array<number>(STATE_SIZE);
    row[0] = quantize(ee[0]!);
    row[1] = quantize(ee[1]!);
    row[2] = quantize(ee[2]!);
    row[3] = this.scene.jawClosed() ? 1 : 0;
    row[4] = quantize(block[0]!);
    row[5] = quantize(block[1]!);
    row[6] = quantize(block[2]!);
    row[7] = quantize(target[0]!);
    row[8] = quantize(target[1]!);
    return row;
  }

  /** Samples the input at a tick boundary and returns the action of this tick. */
  private sampleAction(): number[] {
    let g = this.scene.gripperClosed() ? 1 : 0;
    if (this.scene.autoSequenceActive()) {
      this.pendingToggles = 0; // clicks and held keys during an automatic sequence are ignored
      return [0, 0, g];
    }
    // Keyboard moves the cursor target itself (same path as the mouse), kept inside the region.
    const k = this.keys;
    if (k !== 0) {
      this.armed = true;
      let x = this.cursorX;
      let y = this.cursorY;
      if ((k & KEY_POS_X) !== 0) x += KEY_STEP;
      if ((k & KEY_NEG_X) !== 0) x -= KEY_STEP;
      if ((k & KEY_POS_Y) !== 0) y += KEY_STEP;
      if ((k & KEY_NEG_Y) !== 0) y -= KEY_STEP;
      clampToReachRegion(x, y, this.clampOut, this.cursorX, this.cursorY);
      this.cursorX = this.clampOut[0]!;
      this.cursorY = this.clampOut[1]!;
    }
    if (this.pendingToggles > 0) {
      g = 1 - g;
      this.pendingToggles--;
    }
    const cmd = this.scene.commandedPosition();
    clampToReachRegion(this.cursorX, this.cursorY, this.clampOut, cmd[0]!, cmd[1]!);
    let dx = this.clampOut[0]! - cmd[0]!;
    let dy = this.clampOut[1]! - cmd[1]!;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len > MAX_EE_STEP) {
      const s = MAX_EE_STEP / len;
      dx *= s;
      dy *= s;
    }
    dx = clampFinite(quantize(dx), -MAX_EE_STEP, MAX_EE_STEP, 0);
    dy = clampFinite(quantize(dy), -MAX_EE_STEP, MAX_EE_STEP, 0);
    return [dx, dy, g];
  }

  private successNow(): boolean {
    const s = this.scene;
    if (s.gripperClosed() || s.jawClosed() || s.autoSequenceActive()) return false;
    const b = s.blockPosition();
    const t = s.targetPosition();
    const ex = b[0]! - t[0]!;
    const ey = b[1]! - t[1]!;
    if (ex * ex + ey * ey > SUCCESS_RADIUS * SUCCESS_RADIUS) return false;
    if (b[2]! < SUCCESS_Z_MIN || b[2]! > SUCCESS_Z_MAX) return false;
    const v = s.blockVelocity();
    return v[0]! * v[0]! + v[1]! * v[1]! + v[2]! * v[2]! <= SUCCESS_MAX_SPEED * SUCCESS_MAX_SPEED;
  }

  private endDemo(reason: DemoEndReason): boolean {
    this.rec = false;
    if (this.recActions.length < 1) {
      this.recActions = [];
      this.recStates = [];
      return false;
    }
    this.list.push({
      actions: this.recActions,
      states: this.recStates,
      finalStateHash: this.scene.stateHash(),
      endReason: reason,
    });
    this.recActions = [];
    this.recStates = [];
    this.endReason = reason;
    return true;
  }

  advance(n: number): void {
    if (!Number.isInteger(n) || n < 0) throw new Error(`PrototypeSession.advance: n must be a non-negative integer, got ${n}.`);
    for (let i = 0; i < n; i++) {
      const action = this.sampleAction();
      if (this.rec) {
        this.recStates.push(this.observe());
        this.recActions.push(action);
      }
      this.scene.tick(action);
      if (this.rec) {
        this.successRun = this.successNow() ? this.successRun + 1 : 0;
        if (this.successRun >= SUCCESS_HOLD_TICKS) this.endDemo("success");
        else if (this.recActions.length >= MAX_DEMO_TICKS) this.endDemo("cap");
      }
    }
  }

  /** Back to home with nothing recorded or queued. Kept demos, lastEndReason and held keys stay. */
  private resetRecording(): void {
    this.scene.reset();
    this.cursorX = HOME_EE[0];
    this.cursorY = HOME_EE[1];
    this.armed = false;
    this.pendingToggles = 0;
    this.recActions = [];
    this.recStates = [];
    this.successRun = 0;
  }

  startDemo(): void {
    this.resetRecording();
    // A full list (MAX_DEMOS_PER_FILE) resets the scene but does not record.
    this.rec = this.list.length < MAX_DEMOS_PER_FILE;
  }

  finishDemo(): boolean {
    if (!this.rec) return false;
    return this.endDemo("finish");
  }

  undoDemo(): boolean {
    if (this.rec) {
      // Discards the current recording, not a kept demo.
      this.resetRecording();
      this.rec = false;
      return true;
    }
    if (this.list.length === 0) return false;
    this.list.pop();
    return true;
  }

  demos(): readonly RecordedDemo[] {
    return this.list;
  }

  exportDemos(): string {
    return serializeDemoFile(this.list, this.scene.scheme);
  }

  importDemos(text: string): ImportResult {
    try {
      if (this.rec) return { ok: false, error: "finish or discard the demo being recorded before importing" };
      const parsed = parseDemoFile(text);
      if (!parsed.ok) return parsed;
      if (parsed.scheme !== this.scene.scheme) {
        return { ok: false, error: `scheme: the file was recorded with "${parsed.scheme}", this scene uses "${this.scene.scheme}"` };
      }
      this.list = parsed.demos;
      return { ok: true, count: parsed.demos.length };
    } catch (err) {
      return { ok: false, error: `import failed (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  divergenceReport(): DivergenceReportExt {
    return divergenceReport(this.list);
  }
}

/**
 * Creates the input / recording session for a scene made by
 * loadPrototypeScene(). Resets the scene to home. One session per scene.
 */
export function createPrototypeSession(scene: PrototypeScene): PrototypeSessionExt {
  if (!isExtScene(scene)) throw new Error("createPrototypeSession: the scene must come from loadPrototypeScene().");
  scene.reset();
  return new Session(scene);
}

