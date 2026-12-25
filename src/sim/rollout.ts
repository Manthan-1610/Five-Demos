/**
 * The shared rules for running and judging a rollout: the success rule, the
 * state row, the policy's gripper threshold, the grasped rule and the rollout
 * loop. session.ts, the scripted demos and the browser self-check use these
 * and keep no copy of their own.
 */
import { SUCCESS_RADIUS, quantize } from "./control.js";
import { GRIPPER_ACTION_INDEX, STATE_SIZE } from "./demo.js";
import type { PrototypeSceneExt } from "./prototype.js";

// ---------------------------------------------------------------------------
// Success. The radius (SUCCESS_RADIUS) is in control.ts.

/** Block centre z band while resting on the table (rest z is about 0.0649). */
export const SUCCESS_Z_MIN = 0.06;
export const SUCCESS_Z_MAX = 0.07;
/** Block linear speed at or below this, m/s. */
export const SUCCESS_MAX_SPEED = 0.01;
/** successNow() must hold this many consecutive ticks. */
export const SUCCESS_HOLD_TICKS = 5;

/**
 * The success conditions at this moment: gripper command and jaws open, no
 * automatic sequence running, and the block on the target, at rest height and
 * nearly still. All limits are inclusive.
 */
export function successNow(
  scene: Pick<PrototypeSceneExt, "gripperClosed" | "jawClosed" | "autoSequenceActive" | "blockPosition" | "targetPosition" | "blockVelocity">,
): boolean {
  if (scene.gripperClosed() || scene.jawClosed() || scene.autoSequenceActive()) return false;
  const b = scene.blockPosition();
  const t = scene.targetPosition();
  const ex = b[0]! - t[0]!;
  const ey = b[1]! - t[1]!;
  if (ex * ex + ey * ey > SUCCESS_RADIUS * SUCCESS_RADIUS) return false;
  if (b[2]! < SUCCESS_Z_MIN || b[2]! > SUCCESS_Z_MAX) return false;
  const v = scene.blockVelocity();
  return v[0]! * v[0]! + v[1]! * v[1]! + v[2]! * v[2]! <= SUCCESS_MAX_SPEED * SUCCESS_MAX_SPEED;
}

/** Counts consecutive ticks on which successNow() was true. */
export class SuccessHold {
  private run = 0;

  reset(): void {
    this.run = 0;
  }

  /** Call once after each tick. True when this and the ticks before it make SUCCESS_HOLD_TICKS or more in a row. */
  update(ok: boolean): boolean {
    this.run = ok ? this.run + 1 : 0;
    return this.run >= SUCCESS_HOLD_TICKS;
  }
}

// ---------------------------------------------------------------------------
// Grasped, state row, policy action.

/** Block counted as lifted above this z, metres (rest z is about 0.0649). */
export const LIFT_Z = 0.075;

/** True when the block is off the table while the gripper is commanded closed. */
export function isGrasped(blockZ: number, gripperClosed: boolean): boolean {
  return gripperClosed && blockZ > LIFT_Z;
}

/** Index of block_z in a state row (STATE_LAYOUT). */
const STATE_BLOCK_Z = 6;

/** The current state row: STATE_SIZE quantised values in STATE_LAYOUT order. */
export function observeState(
  scene: Pick<PrototypeSceneExt, "eePosition" | "jawClosed" | "blockPosition" | "targetPosition">,
): number[] {
  const ee = scene.eePosition();
  const block = scene.blockPosition();
  const target = scene.targetPosition();
  const row = new Array<number>(STATE_SIZE);
  row[0] = quantize(ee[0]!);
  row[1] = quantize(ee[1]!);
  row[2] = quantize(ee[2]!);
  row[3] = scene.jawClosed() ? 1 : 0;
  row[4] = quantize(block[0]!);
  row[5] = quantize(block[1]!);
  row[STATE_BLOCK_Z] = quantize(block[2]!);
  row[7] = quantize(target[0]!);
  row[8] = quantize(target[1]!);
  return row;
}

/** The policy's gripper output is the probability of "close"; strictly above this it closes. */
export const POLICY_CLOSE_THRESHOLD = 0.5;

/** Turns a policy output into an action for scene.tick(): [dx, dy, gripper 0 or 1]. */
export function policyAction(out: ArrayLike<number>): number[] {
  return [out[0]!, out[1]!, out[GRIPPER_ACTION_INDEX]! > POLICY_CLOSE_THRESHOLD ? 1 : 0];
}

// ---------------------------------------------------------------------------
// The rollout.

/**
 * "off": success is not judged. "report": judged after every tick, all ticks
 * run. "stop": as "report", but the rollout ends with the tick that completes
 * the hold, the tick on which a session recording would end.
 */
export type SuccessMode = "off" | "report" | "stop";

export interface RolloutOptions {
  /** Control ticks to run (non-negative integer); an upper limit in "stop" mode. */
  readonly ticks: number;
  /** See PrototypeScene.reset. Default BLOCK_START_XY. */
  readonly blockStart?: readonly [number, number];
  readonly success: SuccessMode;
  /** Returns the action of this tick. The caller evaluates its policy here. */
  readonly chooseAction: (state: readonly number[], tick: number) => ArrayLike<number>;
  /** Called at the end of every tick, the last one included. state is the row observed before the tick. */
  readonly afterTick?: (state: readonly number[], action: ArrayLike<number>, tick: number) => void;
}

export interface RolloutResult {
  /** True once the hold was reached, even if the block moved off the target later. null when not judged ("off"). */
  readonly success: boolean | null;
  /**
   * isGrasped() was true before some tick. Judged on the state row observed
   * before each tick, so a grasp that first shows after the last tick does not count.
   */
  readonly grasped: boolean;
  /** Ticks actually run. */
  readonly ticks: number;
  /** stateHash() after the last tick. */
  readonly finalHash: string;
}

/**
 * Resets the scene and runs one rollout. Order in each tick: observe, grasped
 * check, chooseAction, scene.tick, success check, afterTick. An invalid tick
 * count or block start throws before the scene has changed.
 */
export function runRollout(scene: PrototypeSceneExt, options: RolloutOptions): RolloutResult {
  const { ticks, success: mode, chooseAction, afterTick } = options;
  if (!Number.isInteger(ticks) || ticks < 0) throw new Error(`runRollout: ticks must be a non-negative integer, got ${ticks}.`);
  scene.reset(options.blockStart);
  const hold = new SuccessHold();
  let success = false;
  let grasped = false;
  let t = 0;
  while (t < ticks && !(mode === "stop" && success)) {
    const state = observeState(scene);
    if (isGrasped(state[STATE_BLOCK_Z]!, scene.gripperClosed())) grasped = true;
    const action = chooseAction(state, t);
    scene.tick(action);
    if (mode !== "off" && hold.update(successNow(scene))) success = true;
    afterTick?.(state, action, t);
    t++;
  }
  return { success: mode === "off" ? null : success, grasped, ticks: t, finalHash: scene.stateHash() };
}
