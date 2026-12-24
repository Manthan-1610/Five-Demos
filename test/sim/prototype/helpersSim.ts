/**
 * QA (spike task 2): shared helpers for the deterministic prototype unit tests
 * (ik, recorder, replay, demoFile). Not a test file itself.
 *
 * Everything here is test scaffolding: paths into the repo, the committed
 * sample demo files, an independent copy of the compiled prototype model (for
 * raw joint ranges / ctrlranges and a raw MjData that re-runs physics), and
 * small comparison utilities.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MjData, MjModel } from "@mujoco/mujoco";
import {
  PROTOTYPE_SCENE_PATH,
  REGION_CENTER_X,
  REGION_R_MAX,
  REGION_R_MIN,
  REGION_X_MIN,
  REGION_Y_MAX,
  inReachRegion,
  type MujocoModule,
} from "../../../src/sim/index.js";

/** Absolute path of a repo-relative file. */
export function repoPath(repoRelative: string): string {
  return fileURLToPath(new URL(`../../../${repoRelative}`, import.meta.url));
}

export function readRepoText(repoRelative: string): string {
  return readFileSync(repoPath(repoRelative), "utf8");
}

/** The two sample demo files committed by `npm run bench:proto`. */
export const SAMPLE_FILES: readonly string[] = Object.freeze([
  "bench/prototype/sample-same.demos.json",
  "bench/prototype/sample-3left2right.demos.json",
]);

/** Tick-0 stateHash of keyframe "home", as documented in src/sim/README.md (Prototype API, Scene table). */
export const DOCUMENTED_HOME_HASH = "1808baf5708e8723";

/** Generous per-test timeout for slow CI runners (local runs are far below). */
export const TIMEOUT_MS = 120_000;

/**
 * Compiles the prototype scene a second time from the MuJoCo VFS (the files
 * loadPrototypeScene already wrote), independent of the scene object under
 * test. Caller must delete() the model.
 */
export function compileRawPrototypeModel(mj: MujocoModule): MjModel {
  return mj.MjModel.from_xml_path("/" + PROTOTYPE_SCENE_PATH);
}

/** Raw (unintersected) limits of the 6 actuated joints, read directly from a compiled model. */
export interface RawLimits {
  /** jnt_range of the joint driven by actuator i. */
  readonly jointLo: Float64Array;
  readonly jointHi: Float64Array;
  /** actuator_ctrlrange of actuator i. */
  readonly ctrlLo: Float64Array;
  readonly ctrlHi: Float64Array;
}

export function readRawLimits(model: MjModel): RawLimits {
  const nu = model.nu;
  const jntRange = model.jnt_range as Float64Array;
  const ctrlRange = model.actuator_ctrlrange as Float64Array;
  const trnid = model.actuator_trnid as Int32Array;
  const jointLo = new Float64Array(nu);
  const jointHi = new Float64Array(nu);
  const ctrlLo = new Float64Array(nu);
  const ctrlHi = new Float64Array(nu);
  for (let i = 0; i < nu; i++) {
    const j = trnid[2 * i]!;
    jointLo[i] = jntRange[2 * j]!;
    jointHi[i] = jntRange[2 * j + 1]!;
    ctrlLo[i] = ctrlRange[2 * i]!;
    ctrlHi[i] = ctrlRange[2 * i + 1]!;
  }
  return { jointLo, jointHi, ctrlLo, ctrlHi };
}

/** Index of the first value outside both [jointLo, jointHi] and [ctrlLo, ctrlHi] (or non-finite), or -1. */
export function firstLimitViolation(values: ArrayLike<number>, lim: RawLimits, count: number, tol = 0): number {
  for (let i = 0; i < count; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) return i;
    if (v < lim.jointLo[i]! - tol || v > lim.jointHi[i]! + tol) return i;
    if (v < lim.ctrlLo[i]! - tol || v > lim.ctrlHi[i]! + tol) return i;
  }
  return -1;
}

/**
 * Upper bound on the distance from (x, y) to the clamp region: 0 inside it,
 * else the largest violation of any of its four constraints (box x, box |y|,
 * inner radius, outer radius). Used for the ACTUAL end-effector position,
 * which lags the commanded one.
 */
export function regionViolation(x: number, y: number): number {
  if (inReachRegion(x, y)) return 0;
  const dx = x - REGION_CENTER_X;
  const r = Math.sqrt(dx * dx + y * y);
  return Math.max(0, REGION_X_MIN - x, Math.abs(y) - REGION_Y_MAX, REGION_R_MIN - r, r - REGION_R_MAX);
}

/** Bitwise identity of two float arrays (distinguishes -0 / 0 and NaN payloads at the byte level). */
export function sameBits(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) return false;
  const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
}

/** A raw MjData of an independently compiled model, reset to keyframe "home". Caller deletes both. */
export function rawHomeData(mj: MujocoModule, model: MjModel): MjData {
  const data = new mj.MjData(model);
  const key = mj.mj_name2id(model, mj.mjtObj.mjOBJ_KEY.value, "home");
  if (key < 0) {
    data.delete();
    throw new Error("raw model has no keyframe 'home'");
  }
  mj.mj_resetDataKeyframe(model, data, key);
  mj.mj_forward(model, data);
  return data;
}
