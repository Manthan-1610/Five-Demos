/**
 * A simplified toy pick-and-place task without physics: a point gripper on a
 * 2D table picks up a block and puts it on a target, at 50 Hz. Its state has 7
 * numbers and no heights. It is NOT the real layout in src/sim/demo.ts, which
 * has 9 numbers (it adds the gripper and block heights) in another order.
 *
 * Used by the training-core tests (test/train.test.ts, test/policy.test.ts),
 * bench/lesson.ts and the shipped self-check page
 * (src/web/selfcheck/goldens.ts; known issue D6 in docs/known-issues.md).
 * Its output feeds golden hashes, so its behaviour must not change.
 *
 * State (7):  gx, gy, bx, by, tx, ty, closed
 * Action (3): dx, dy (metres per step), grip (1 = close, 0 = open)
 */
import { Rng } from "../../src/core/rng.js";
import type { Dataset } from "../../src/core/train.js";

export const STATE_SIZE = 7;
export const ACTION_SIZE = 3;
export const HZ = 50;
/** Max end-effector speed: 0.1 m/s at 50 Hz. */
export const MAX_STEP = 0.1 / HZ;
/** Grasp and placement tolerance, metres. */
export const TOL = 0.01;
export const HOME: readonly [number, number] = [0, -0.2];
export const TARGET: readonly [number, number] = [0.15, 0.15];

/**
 * Euclidean length using only + * and sqrt. Math.hypot is not guaranteed to
 * give identical results across engines, and this fixture feeds golden-hash
 * tests that also run in Firefox and WebKit.
 */
export function norm2d(dx: number, dy: number): number {
  return Math.sqrt(dx * dx + dy * dy);
}

export interface Scene {
  block: [number, number];
  target: [number, number];
}

export function initialState(scene: Scene): Float64Array {
  return Float64Array.from([HOME[0], HOME[1], scene.block[0], scene.block[1], scene.target[0], scene.target[1], 0]);
}

function holding(s: Float64Array): boolean {
  return s[6]! > 0.5 && norm2d(s[0]! - s[2]!, s[1]! - s[3]!) < TOL;
}

/** Advances the toy world by one step. Returns the new state. */
export function step(s: Float64Array, a: ArrayLike<number>): Float64Array {
  const next = s.slice();
  let dx = a[0]!;
  let dy = a[1]!;
  const len = norm2d(dx, dy);
  if (len > MAX_STEP) {
    dx *= MAX_STEP / len;
    dy *= MAX_STEP / len;
  }
  const wasHolding = holding(s);
  next[0] = s[0]! + dx;
  next[1] = s[1]! + dy;
  const close = a[2]! > 0.5;
  next[6] = close ? 1 : 0;
  // Closing near the block grasps it; a held block moves with the gripper.
  if (close && (wasHolding || norm2d(s[0]! - s[2]!, s[1]! - s[3]!) < TOL)) {
    next[2] = next[0]!;
    next[3] = next[1]!;
  }
  return next;
}

export function placed(s: Float64Array): boolean {
  return s[6]! < 0.5 && norm2d(s[2]! - s[4]!, s[3]! - s[5]!) < TOL;
}

/** Scripted expert: move to block, close, carry to target, open, stay. */
export function expertAction(s: Float64Array): Float64Array {
  const toward = (x: number, y: number): [number, number] => {
    const dx = x - s[0]!;
    const dy = y - s[1]!;
    const d = norm2d(dx, dy);
    return d <= MAX_STEP ? [dx, dy] : [(dx * MAX_STEP) / d, (dy * MAX_STEP) / d];
  };
  if (placed(s)) return Float64Array.from([0, 0, 0]);
  if (holding(s)) {
    const atTarget = norm2d(s[0]! - s[4]!, s[1]! - s[5]!) < TOL / 2;
    if (atTarget) return Float64Array.from([0, 0, 0]);
    const [dx, dy] = toward(s[4]!, s[5]!);
    return Float64Array.from([dx, dy, 1]);
  }
  const atBlock = norm2d(s[0]! - s[2]!, s[1]! - s[3]!) < TOL / 2;
  if (atBlock) return Float64Array.from([0, 0, 1]);
  const [dx, dy] = toward(s[2]!, s[3]!);
  return Float64Array.from([dx, dy, 0]);
}

/**
 * Records `steps` (state, action) pairs per demo. `actionNoise` perturbs the
 * executed motion (not the recorded label), like a shaky hand that the
 * expert keeps correcting, which is the doc's "noise injected during demos".
 */
export function recordDemos(scenes: Scene[], steps: number, actionNoise: number, seed: number): Dataset {
  const rng = new Rng(seed);
  const count = scenes.length * steps;
  const inputs = new Float64Array(count * STATE_SIZE);
  const targets = new Float64Array(count * ACTION_SIZE);
  let row = 0;
  for (const scene of scenes) {
    let s = initialState(scene);
    for (let t = 0; t < steps; t++, row++) {
      const a = expertAction(s);
      inputs.set(s, row * STATE_SIZE);
      targets.set(a, row * ACTION_SIZE);
      const executed = a.slice();
      executed[0]! += rng.uniform(-actionNoise, actionNoise);
      executed[1]! += rng.uniform(-actionNoise, actionNoise);
      s = step(s, executed);
    }
  }
  return { inputs, targets, inputSize: STATE_SIZE, outputSize: ACTION_SIZE, count, binaryOutputs: [2] };
}

/** Block start positions clustered around one spot (the "five clustered demos"). */
export function clusteredScenes(n: number, seed: number): Scene[] {
  const rng = new Rng(seed);
  return Array.from({ length: n }, () => ({
    block: [-0.1 + rng.uniform(-0.02, 0.02), 0.05 + rng.uniform(-0.02, 0.02)],
    target: [TARGET[0], TARGET[1]],
  }));
}

/** Runs `act` closed-loop from a scene; true if the block ends on the target. */
export function rollout(scene: Scene, steps: number, act: (s: Float64Array) => ArrayLike<number>): boolean {
  let s = initialState(scene);
  for (let t = 0; t < steps; t++) {
    s = step(s, act(s));
    if (placed(s)) return true;
  }
  return placed(s);
}
