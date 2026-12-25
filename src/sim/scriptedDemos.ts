/**
 * Spike task 2: seeded, human-like scripted demos.
 *
 * A plan is a per-tick cursor path (what a person's mouse would do) for the
 * two legs home -> block and block -> target, plus reaction delays. It is
 * made from the src/core Rng only, so the same seed always gives the same
 * plan. runScriptedDemo() drives a plan through the REAL session input path
 * (setCursorTarget / toggleGripper / advance(1)), so the region clamp, the
 * speed limit, IK and the vertical scheme are all exercised.
 * kinematicPhasePaths() gives the planned cursor polylines without any
 * physics, for cheap sweeps.
 *
 * Families:
 * - "same":  straight legs with lateral wobble of at most WOBBLE_MAX_M,
 *            speed factor 1 +- SPEED_JITTER per leg, random pauses and a
 *            random start delay;
 * - "left" / "right": the same jitter plus a detour of DETOUR_M to the left
 *            (right) of each leg's straight line (left = 90 degrees
 *            counter-clockwise from the leg direction, seen from above).
 *
 * Release spread (opt-in, fix round 2): planScriptedDemo(seed, family,
 * options) accepts options.graspOffset / options.releaseOffset, xy offsets
 * in metres added to the grasp / release aim AFTER the aim noise has been
 * drawn. They add no Rng draws, so the Rng stream and every other draw of
 * the plan stay the same; with no options (or with both offsets undefined)
 * a plan is bit-identical to the plan of earlier rounds.
 *
 * Block start (opt-in, week 2): options.blockStart moves the block and centres
 * the grasp aim on it. It adds no Rng draws either; without it the block starts
 * at BLOCK_START_XY. The start is not limited to places the grasp handles well
 * (E2 in docs/known-issues.md).
 *
 * Synthetic 5-demo set kinds (syntheticSetPlans / syntheticSetFamilies):
 * - "same", "3left2right" (SyntheticSetKind): the original kinds, unchanged;
 * - "same-spread", "3left2right-spread" (SpreadSetKind): the same plans
 *   (same families, same Rng seeds seed * 16 + i) with demo i's release aim
 *   moved by SPREAD_RELEASE_OFFSETS[i], five fixed points on the circle of
 *   radius SPREAD_RADIUS_M = 0.018 m (0.9 x SUCCESS_RADIUS, control.ts)
 *   around the target centre, on top of the 3 mm aim noise. The release aims
 *   of two demos are then up to about 3.6 cm apart: the spread that the 2 cm
 *   success radius allows between two successful demos.
 */
import { Rng } from "../core/rng.js";
import { ACTUATE_TICKS, BLOCK_START_XY, HOME_EE, TARGET_XY, checkBlockStart, inReachRegion } from "./control.js";
import { STATE_SIZE, type RecordedDemo } from "./demo.js";
import type { XyPath } from "./divergence.js";
import { LIFT_Z, isGrasped } from "./rollout.js";
import type { PrototypeSessionExt } from "./session.js";

export type ScriptedFamily = "same" | "left" | "right";
export const SCRIPTED_FAMILIES: readonly ScriptedFamily[] = Object.freeze(["same", "left", "right"]);

/** Detour amplitude of "left" / "right" at the middle of each leg, metres. */
export const DETOUR_M = 0.065;
/** Largest lateral wobble of any family, metres. */
export const WOBBLE_MAX_M = 0.01;
/** Aim noise on the grasp and release points, per axis, metres. */
export const AIM_NOISE_M = 0.003;
/** Nominal cursor speed, metres per tick (0.15 m/s); each leg scales it by 1 +- SPEED_JITTER. */
export const SPEED_NOMINAL = 0.003;
export const SPEED_JITTER = 0.3;
/** Start delay before the first move, ticks: 0..MAX_START_DELAY. */
export const MAX_START_DELAY = 25;
/** Each leg pauses once with probability 1/2, for 5..25 ticks, somewhere in its middle half. */
export const PAUSE_MIN_TICKS = 5;
export const PAUSE_MAX_TICKS = 25;
/** Block pushed: its xy moved more than this before the first close command, metres. */
export const PUSH_THRESHOLD_M = 0.005;
export { LIFT_Z };
/** A drop is a lifted block (above LIFT_Z, rollout.ts) back below this z while still commanded closed. */
export const DROP_Z = 0.07;
/** cos(5 degrees): a block axis this close to vertical counts as resting on a face. */
export const UPRIGHT_COS = 0.9961946980917455;

/** Largest accepted length of options.graspOffset / options.releaseOffset of planScriptedDemo, metres. */
export const MAX_AIM_OFFSET_M = 0.05;
/** Radius of the release-spread circle of the "-spread" set kinds, metres: 0.9 x SUCCESS_RADIUS (0.02 m, control.ts). */
export const SPREAD_RADIUS_M = 0.018;
/**
 * Release-aim offsets (metres, added to the release aim after the aim
 * noise) of demos 0..4 of a "-spread" synthetic set: four points of the
 * SPREAD_RADIUS_M circle on the axes and one on the diagonal
 * (0.0127 ~ 0.018 / sqrt 2). Demos 0 and 1 are 3.6 cm apart.
 */
export const SPREAD_RELEASE_OFFSETS: readonly (readonly [number, number])[] = Object.freeze([
  Object.freeze([0, 0.018] as const),
  Object.freeze([0, -0.018] as const),
  Object.freeze([0.018, 0] as const),
  Object.freeze([-0.018, 0] as const),
  Object.freeze([0.0127, 0.0127] as const),
]);

/** Opt-in options of planScriptedDemo. An omitted field (or no options at all) leaves the plan exactly as without options. */
export interface ScriptedPlanOptions {
  /** xy offset added to the grasp aim after the aim noise, metres; length at most MAX_AIM_OFFSET_M. */
  readonly graspOffset?: readonly [number, number];
  /** xy offset added to the release aim after the aim noise, metres; length at most MAX_AIM_OFFSET_M. */
  readonly releaseOffset?: readonly [number, number];
  /** Where the block starts, and the centre of the grasp aim; checked and rounded by checkBlockStart (control.ts). Default BLOCK_START_XY. */
  readonly blockStart?: readonly [number, number];
}

function checkOffset(name: string, o: readonly [number, number] | undefined): void {
  if (o === undefined) return;
  if (!Array.isArray(o) || o.length !== 2 || !Number.isFinite(o[0]) || !Number.isFinite(o[1])) {
    throw new Error(`planScriptedDemo: options.${name} must be two finite numbers`);
  }
  if (o[0] * o[0] + o[1] * o[1] > MAX_AIM_OFFSET_M * MAX_AIM_OFFSET_M) {
    throw new Error(`planScriptedDemo: options.${name} is longer than MAX_AIM_OFFSET_M (${MAX_AIM_OFFSET_M} m)`);
  }
}

/** Normalising constant of the 2-lobe wobble basis: max of s(1-s)(1-2s) on [0, 1], at s = (3 - sqrt 3) / 6. */
const B2_MAX = 0.09622504486493763;

export interface ScriptedPlan {
  readonly seed: number;
  readonly family: ScriptedFamily;
  /** Rounded block start of this plan (BLOCK_START_XY unless options.blockStart was given). */
  readonly blockStart: readonly [number, number];
  /** Ticks holding the cursor at home before moving. */
  readonly startDelay: number;
  /** Cursor xy per tick, home -> grasp aim (pauses included). */
  readonly leg1: XyPath;
  /** Cursor xy per tick, grasp aim -> release aim (pauses included). */
  readonly leg2: XyPath;
  /** Reaction ticks between arriving and clicking (close, open). */
  readonly closeDelay: number;
  readonly openDelay: number;
  /** Extra ticks after the gripper has closed before the carry starts. */
  readonly settleTicks: number;
  /**
   * Planned points outside the reachable region; the session clamp moves them.
   * 0 for every plan from the default block start without offsets; can be above
   * 0 for other starts, where the aim noise, wobble or detour crosses the edge.
   */
  readonly outsideRegion: number;
}

function legPath(rng: Rng, from: readonly [number, number], to: readonly [number, number], side: number): number[] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.sqrt(dx * dx + dy * dy);
  const nx = len > 0 ? -dy / len : 0;
  const ny = len > 0 ? dx / len : 0;
  // Wobble: a1 * b1(s) + a2 * b2(s), |a1| + |a2| <= WOBBLE_MAX_M, so |wobble| <= WOBBLE_MAX_M.
  const a1 = rng.uniform(-0.6 * WOBBLE_MAX_M, 0.6 * WOBBLE_MAX_M);
  const a2 = rng.uniform(-0.4 * WOBBLE_MAX_M, 0.4 * WOBBLE_MAX_M);
  const speed = SPEED_NOMINAL * rng.uniform(1 - SPEED_JITTER, 1 + SPEED_JITTER);
  const pause = rng.nextFloat() < 0.5;
  const pauseAt = rng.uniform(0.25, 0.75);
  const pauseTicks = PAUSE_MIN_TICKS + rng.nextInt(PAUSE_MAX_TICKS - PAUSE_MIN_TICKS + 1);
  // Dense geometric samples of the curve, then march along its arc length.
  const SAMPLES = 200;
  const px = new Float64Array(SAMPLES + 1);
  const py = new Float64Array(SAMPLES + 1);
  const cum = new Float64Array(SAMPLES + 1);
  for (let i = 0; i <= SAMPLES; i++) {
    const s = i / SAMPLES;
    const b1 = 4 * s * (1 - s);
    const b2 = (s * (1 - s) * (1 - 2 * s)) / B2_MAX;
    const lat = side * DETOUR_M * b1 + a1 * b1 + a2 * b2;
    px[i] = from[0] + s * dx + lat * nx;
    py[i] = from[1] + s * dy + lat * ny;
    if (i > 0) {
      const ex = px[i]! - px[i - 1]!;
      const ey = py[i]! - py[i - 1]!;
      cum[i] = cum[i - 1]! + Math.sqrt(ex * ex + ey * ey);
    }
  }
  const total = cum[SAMPLES]!;
  const at = (dist: number): [number, number] => {
    let seg = 1;
    while (seg < SAMPLES && cum[seg]! < dist) seg++;
    const s0 = cum[seg - 1]!;
    const l = cum[seg]! - s0;
    const t = l > 0 ? (dist - s0) / l : 0;
    return [px[seg - 1]! + t * (px[seg]! - px[seg - 1]!), py[seg - 1]! + t * (py[seg]! - py[seg - 1]!)];
  };
  const out: number[] = [];
  let travelled = 0;
  let pauseDone = !pause;
  // Fixed bound: a leg is at most ~0.5 m long and speed >= 0.0021 m/tick.
  for (let guard = 0; guard < 10000; guard++) {
    travelled += speed;
    if (!pauseDone && travelled >= pauseAt * total) {
      pauseDone = true;
      travelled = pauseAt * total;
      const p = at(travelled);
      for (let k = 0; k < pauseTicks; k++) out.push(p[0], p[1]);
      continue;
    }
    if (travelled >= total) {
      out.push(to[0], to[1]);
      break;
    }
    const p = at(travelled);
    out.push(p[0], p[1]);
  }
  return out;
}

/**
 * Deterministic plan for one scripted demo of the prototype layout.
 * options (opt-in) sets the block start, and moves the grasp / release aim by
 * a fixed xy offset after the aim noise; it adds no Rng draws, and without it
 * the plan is bit-identical to earlier rounds. Throws for an unknown family,
 * for an offset that is not two finite numbers or is longer than
 * MAX_AIM_OFFSET_M, or for a block start that checkBlockStart rejects.
 * Planned points outside the reach region are counted in outsideRegion (the
 * session clamp would move them).
 */
export function planScriptedDemo(seed: number, family: ScriptedFamily, options?: ScriptedPlanOptions): ScriptedPlan {
  if (!SCRIPTED_FAMILIES.includes(family)) throw new Error(`planScriptedDemo: unknown family "${String(family)}"`);
  const graspOffset = options?.graspOffset;
  const releaseOffset = options?.releaseOffset;
  checkOffset("graspOffset", graspOffset);
  checkOffset("releaseOffset", releaseOffset);
  const blockStart = checkBlockStart(options?.blockStart === undefined ? BLOCK_START_XY : options.blockStart);
  const rng = new Rng(seed);
  const side = family === "left" ? 1 : family === "right" ? -1 : 0;
  const startDelay = rng.nextInt(MAX_START_DELAY + 1);
  const home: [number, number] = [HOME_EE[0], HOME_EE[1]];
  const grasp: [number, number] = [
    blockStart[0] + rng.uniform(-AIM_NOISE_M, AIM_NOISE_M),
    blockStart[1] + rng.uniform(-AIM_NOISE_M, AIM_NOISE_M),
  ];
  const release: [number, number] = [
    TARGET_XY[0] + rng.uniform(-AIM_NOISE_M, AIM_NOISE_M),
    TARGET_XY[1] + rng.uniform(-AIM_NOISE_M, AIM_NOISE_M),
  ];
  // Offsets come after every aim draw and draw nothing, so the Rng stream is unchanged.
  if (graspOffset !== undefined) {
    grasp[0] += graspOffset[0];
    grasp[1] += graspOffset[1];
  }
  if (releaseOffset !== undefined) {
    release[0] += releaseOffset[0];
    release[1] += releaseOffset[1];
  }
  const leg1 = legPath(rng, home, grasp, side);
  const leg2 = legPath(rng, grasp, release, side);
  const closeDelay = 3 + rng.nextInt(10);
  const openDelay = 3 + rng.nextInt(10);
  const settleTicks = 3 + rng.nextInt(8);
  let outside = 0;
  for (const leg of [leg1, leg2]) {
    for (let i = 0; i + 1 < leg.length; i += 2) if (!inReachRegion(leg[i]!, leg[i + 1]!)) outside++;
  }
  return {
    seed,
    family,
    blockStart,
    startDelay,
    leg1: Float64Array.from(leg1),
    leg2: Float64Array.from(leg2),
    closeDelay,
    openDelay,
    settleTicks,
    outsideRegion: outside,
  };
}

/**
 * The planned cursor polylines as the two divergence phases, without
 * physics: [home x startDelay + leg1, leg2]. Cheap (microseconds).
 */
export function kinematicPhasePaths(plan: ScriptedPlan): [XyPath, XyPath] {
  const p0 = new Float64Array(2 * plan.startDelay + plan.leg1.length + 2);
  p0[0] = HOME_EE[0];
  p0[1] = HOME_EE[1];
  for (let k = 0; k < plan.startDelay; k++) {
    p0[2 + 2 * k] = HOME_EE[0];
    p0[3 + 2 * k] = HOME_EE[1];
  }
  p0.set(plan.leg1, 2 + 2 * plan.startDelay);
  return [p0, Float64Array.from(plan.leg2)];
}

export interface ScriptedRunResult {
  readonly demo: RecordedDemo;
  /** Largest horizontal displacement of the block from its start before the first close command, metres. */
  readonly maxPushM: number;
  readonly pushed: boolean;
  /** The block rose above LIFT_Z while the gripper was commanded closed. */
  readonly lifted: boolean;
  /** A lifted block fell below DROP_Z before the open command. */
  readonly dropped: boolean;
  /** Final block distance to the target centre, metres. */
  readonly finalTargetDistanceM: number;
  /** At the end one block axis is within 5 degrees of vertical (it rests on a face). */
  readonly finalUpright: boolean;
}

/** Ticks to wait at most for the end effector to arrive / the demo to end before moving on. */
const ARRIVE_TIMEOUT = 60;
const END_TIMEOUT = 150;

/**
 * Runs one plan through the session's real input path: startDemo with the
 * block at plan.blockStart, then per tick setCursorTarget + advance(1),
 * toggleGripper at the planned moments, and finishDemo if the demo has not
 * ended by itself (success or cap). Returns the recorded demo and push / drop
 * statistics.
 */
export function runScriptedDemo(session: PrototypeSessionExt, plan: ScriptedPlan): ScriptedRunResult {
  session.startDemo(plan.blockStart);
  if (!session.recording) throw new Error("runScriptedDemo: the session is not recording (demo list full?)");
  const scene = session.scene;
  const start = scene.blockPosition();
  let maxPush = 0;
  let closed = false;
  let lifted = false;
  let dropped = false;
  const tick = (): void => {
    session.advance(1);
    const b = scene.blockPosition();
    if (!closed) {
      const ex = b[0]! - start[0]!;
      const ey = b[1]! - start[1]!;
      maxPush = Math.max(maxPush, Math.sqrt(ex * ex + ey * ey));
    } else if (scene.gripperClosed()) {
      // Raw z AFTER the tick; the shared rollout (rollout.ts) checks the quantised z observed BEFORE it.
      if (isGrasped(b[2]!, true)) lifted = true;
      if (lifted && b[2]! < DROP_Z) dropped = true;
    }
  };
  const follow = (leg: XyPath): void => {
    for (let i = 0; i + 1 < leg.length && session.recording; i += 2) {
      session.setCursorTarget(leg[i]!, leg[i + 1]!);
      tick();
    }
  };
  const arrive = (x: number, y: number): void => {
    for (let k = 0; k < ARRIVE_TIMEOUT && session.recording; k++) {
      const c = session.commandedTarget();
      const ex = c[0]! - x;
      const ey = c[1]! - y;
      if (ex * ex + ey * ey <= 0.0005 * 0.0005) break;
      tick();
    }
  };
  const wait = (n: number): void => {
    for (let k = 0; k < n && session.recording; k++) tick();
  };
  session.setCursorTarget(HOME_EE[0], HOME_EE[1]);
  wait(plan.startDelay);
  follow(plan.leg1);
  const n1 = plan.leg1.length;
  arrive(plan.leg1[n1 - 2]!, plan.leg1[n1 - 1]!);
  wait(plan.closeDelay);
  if (session.recording) {
    session.toggleGripper();
    tick();
    closed = true;
  }
  for (let k = 0; k < 200 && session.recording && session.autoSequenceActive; k++) tick();
  wait(Math.max(0, ACTUATE_TICKS - 1) + plan.settleTicks);
  follow(plan.leg2);
  const n2 = plan.leg2.length;
  arrive(plan.leg2[n2 - 2]!, plan.leg2[n2 - 1]!);
  wait(plan.openDelay);
  if (session.recording) {
    session.toggleGripper();
    tick();
  }
  wait(END_TIMEOUT);
  if (session.recording) session.finishDemo();
  const demos = session.demos();
  const demo = demos[demos.length - 1]!;
  const fin = demo.states[demo.states.length - 1]!;
  if (fin.length !== STATE_SIZE) throw new Error("runScriptedDemo: unexpected state width");
  const b = scene.blockPosition();
  const t = scene.targetPosition();
  const dx = b[0]! - t[0]!;
  const dy = b[1]! - t[1]!;
  const m = scene.blockXmat();
  return {
    demo,
    maxPushM: maxPush,
    pushed: maxPush > PUSH_THRESHOLD_M,
    lifted,
    dropped,
    finalTargetDistanceM: Math.sqrt(dx * dx + dy * dy),
    finalUpright: Math.max(Math.abs(m[6]!), Math.abs(m[7]!), Math.abs(m[8]!)) >= UPRIGHT_COS,
  };
}

/** Kinds of 5-demo synthetic sets used to validate the divergence metric (the original two, unchanged). */
export type SyntheticSetKind = "same" | "3left2right";
/** Release-spread variants of the original kinds: demo i is released at SPREAD_RELEASE_OFFSETS[i] from the target. */
export type SpreadSetKind = "same-spread" | "3left2right-spread";
/** Every synthetic set kind. */
export type AnySyntheticSetKind = SyntheticSetKind | SpreadSetKind;
export const SPREAD_SET_KINDS: readonly SpreadSetKind[] = Object.freeze(["same-spread", "3left2right-spread"]);

/** True for the "-spread" kinds. */
export function isSpreadSetKind(kind: AnySyntheticSetKind): kind is SpreadSetKind {
  return kind === "same-spread" || kind === "3left2right-spread";
}

/** The families of a 5-demo synthetic set, in order (a "-spread" kind has the families of its base kind). */
export function syntheticSetFamilies(kind: AnySyntheticSetKind): ScriptedFamily[] {
  if (kind === "same" || kind === "same-spread") return ["same", "same", "same", "same", "same"];
  if (kind === "3left2right" || kind === "3left2right-spread") return ["left", "left", "left", "right", "right"];
  throw new Error(`syntheticSetFamilies: unknown kind "${String(kind)}"`);
}

/**
 * Plans of a 5-demo synthetic set for a seed: demo i uses Rng seed
 * (seed * 16 + i). For a "-spread" kind demo i also gets
 * { releaseOffset: SPREAD_RELEASE_OFFSETS[i] }; the original kinds pass no
 * options, so their plans are unchanged.
 */
export function syntheticSetPlans(seed: number, kind: AnySyntheticSetKind): ScriptedPlan[] {
  if (!Number.isInteger(seed) || seed < 0 || seed > 100000000) throw new Error(`syntheticSetPlans: seed must be an integer in [0, 1e8], got ${seed}`);
  const spread = isSpreadSetKind(kind);
  return syntheticSetFamilies(kind).map((family, i) =>
    spread ? planScriptedDemo(seed * 16 + i, family, { releaseOffset: SPREAD_RELEASE_OFFSETS[i]! }) : planScriptedDemo(seed * 16 + i, family),
  );
}
