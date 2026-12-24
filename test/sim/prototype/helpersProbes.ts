/**
 * QA round 3 (spike task 2, employee A): probe demos for the divergence split
 * rule, built through the REAL session input path. Not a test file (no
 * *.test.ts suffix), so Vitest does not collect it.
 *
 * The builders mirror the recipes Engineering uses in bench/prototype.bench.ts
 * (divergenceProbes), re-implemented here from the public src/sim API so the
 * tests do not depend on bench code:
 *   startDemo -> setCursorTarget + advance(1) until commandedTarget is within
 *   0.5 mm -> toggleGripper + advance(1), then advance while
 *   autoSequenceActive -> ... -> finishDemo if the demo has not ended itself.
 */
import {
  BLOCK_START_XY,
  GRIPPER_ACTION_INDEX,
  TARGET_XY,
  planScriptedDemo,
  runScriptedDemo,
  type DemoEndReason,
  type PrototypeSessionExt,
  type RecordedDemo,
} from "../../../src/sim/index.js";

/** Same-route demos the probe sets are built around (as in Code Review's probes and QA's retry test). */
export const PROBE_BASE_SEEDS: readonly number[] = Object.freeze([500, 501, 502, 503]);

/** What the re-place builder observed after the FIRST release. */
export interface ReplaceNote {
  /** Release aim of the first release. */
  readonly aim: readonly [number, number];
  /** Block xy distance to the target centre after the first release settled, metres. */
  readonly firstReleaseBlockToTargetM: number;
  /** True if the demo was still recording after the first release (it did not end in success early). */
  readonly stillRecording: boolean;
  /** End reason if the demo already ended after the first release, else null. */
  readonly endedEarly: DemoEndReason | null;
}

export interface ProbeBuilders {
  /** One same-route scripted demo (planScriptedDemo(seed, "same") through runScriptedDemo). */
  sameRoute(seed: number): RecordedDemo;
  /** Close, open, close again at the block, then carry and release at the target centre. */
  retry(): RecordedDemo;
  /** First release at (rx, ry), off the target; re-grasp the block where it lies; carry it to the target centre. */
  replace(rx: number, ry: number): { demo: RecordedDemo; note: ReplaceNote };
  /** One demo carried from the block and released at the target + (dx, dy). */
  offsetRelease(dx: number, dy: number): RecordedDemo;
}

/** Probe builders bound to one session (each call records one more demo into it). */
export function probeBuilders(s: PrototypeSessionExt): ProbeBuilders {
  const tick = (n = 1): void => {
    for (let i = 0; i < n && s.recording; i++) s.advance(1);
  };
  const moveTo = (x: number, y: number): void => {
    for (let k = 0; k < 200 && s.recording; k++) {
      s.setCursorTarget(x, y);
      const c = s.commandedTarget();
      const ex = c[0]! - x;
      const ey = c[1]! - y;
      if (ex * ex + ey * ey <= 0.0005 * 0.0005) break;
      s.advance(1);
    }
  };
  const click = (): void => {
    if (!s.recording) return;
    s.toggleGripper();
    s.advance(1);
    for (let k = 0; k < 200 && s.recording && s.autoSequenceActive; k++) s.advance(1);
  };
  const last = (): RecordedDemo => {
    const list = s.demos();
    if (list.length === 0) throw new Error("probe: no demo was kept");
    return list[list.length - 1]!;
  };
  const end = (): RecordedDemo => {
    tick(150);
    if (s.recording) s.finishDemo();
    return last();
  };
  const B = BLOCK_START_XY;
  const T = TARGET_XY;
  return {
    sameRoute(seed: number): RecordedDemo {
      return runScriptedDemo(s, planScriptedDemo(seed, "same")).demo;
    },
    retry(): RecordedDemo {
      s.startDemo();
      tick(5);
      moveTo(B[0], B[1]);
      tick(5);
      click();
      tick(5);
      click();
      tick(5);
      click();
      tick(10);
      moveTo(T[0], T[1]);
      tick(5);
      click();
      return end();
    },
    replace(rx: number, ry: number): { demo: RecordedDemo; note: ReplaceNote } {
      s.startDemo();
      tick(5);
      moveTo(B[0], B[1]);
      tick(5);
      click();
      tick(10);
      moveTo(rx, ry);
      tick(5);
      click();
      tick(20);
      const b = s.scene.blockPosition();
      const note: ReplaceNote = {
        aim: [rx, ry],
        firstReleaseBlockToTargetM: Math.hypot(b[0]! - T[0], b[1]! - T[1]),
        stillRecording: s.recording,
        endedEarly: s.recording ? null : s.lastEndReason,
      };
      moveTo(b[0]!, b[1]!);
      tick(5);
      click();
      tick(10);
      moveTo(T[0], T[1]);
      tick(5);
      click();
      return { demo: end(), note };
    },
    offsetRelease(dx: number, dy: number): RecordedDemo {
      s.startDemo();
      tick(5);
      moveTo(B[0], B[1]);
      tick(5);
      click();
      tick(10);
      moveTo(T[0] + dx, T[1] + dy);
      tick(5);
      click();
      return end();
    },
  };
}

/** Gripper action column of a demo. */
export function gripperColumn(demo: RecordedDemo): number[] {
  return demo.actions.map((a) => a[GRIPPER_ACTION_INDEX]!);
}

/** Number of value changes in the gripper action column. */
export function gripperTransitions(demo: RecordedDemo): number {
  const col = gripperColumn(demo);
  let n = 0;
  for (let k = 1; k < col.length; k++) if (col[k] !== col[k - 1]) n++;
  return n;
}

/** A closed run of the gripper action column: start tick C and release tick R (or -1 if never released). */
export interface ClosedRun {
  readonly start: number;
  readonly release: number;
}

/** Every maximal closed run (gripper action 1), in tick order; computed test-side from the documented rule. */
export function closedRunsOf(demo: RecordedDemo): ClosedRun[] {
  const col = gripperColumn(demo);
  const runs: ClosedRun[] = [];
  let start = -1;
  for (let k = 0; k < col.length; k++) {
    if (col[k] === 1 && (k === 0 || col[k - 1] === 0)) start = k;
    if (k >= 1 && col[k] === 0 && col[k - 1] === 1) {
      runs.push({ start, release: k });
      start = -1;
    }
  }
  if (start >= 0) runs.push({ start, release: -1 });
  return runs;
}

/** Gripperframe xy path length over states[from..to] inclusive: sum of sqrt(dx^2 + dy^2) in tick order. */
export function xyLength(demo: RecordedDemo, from: number, to: number): number {
  let length = 0;
  for (let j = from + 1; j <= to; j++) {
    const dx = demo.states[j]![0]! - demo.states[j - 1]![0]!;
    const dy = demo.states[j]![1]! - demo.states[j - 1]![1]!;
    length += Math.sqrt(dx * dx + dy * dy);
  }
  return length;
}

/** xy path of states[from..to] inclusive, built independently of the code under test. */
export function xySlice(demo: RecordedDemo, from: number, to: number): Float64Array {
  const out = new Float64Array(2 * (to - from + 1));
  for (let k = from; k <= to; k++) {
    out[2 * (k - from)] = demo.states[k]![0]!;
    out[2 * (k - from) + 1] = demo.states[k]![1]!;
  }
  return out;
}

/** Bitwise equality of two optional paths. */
export function samePath(a: Float64Array | null, b: Float64Array | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/**
 * The ROUND-2 reference split ("final release"): the carry is the closed run
 * released at the LAST 1 -> 0 transition; approach = states[0..C], carry =
 * states[C..R]. No close gives [null, null]; no release gives the approach to
 * the start of the last closed run and carry null. Written test-side.
 */
export function finalReleaseSplit(demo: RecordedDemo): [Float64Array | null, Float64Array | null] {
  const runs = closedRunsOf(demo);
  if (runs.length === 0) return [null, null];
  let chosen: ClosedRun | null = null;
  for (const r of runs) if (r.release >= 0) chosen = r;
  if (chosen === null) return [xySlice(demo, 0, runs[runs.length - 1]!.start), null];
  return [xySlice(demo, 0, chosen.start), xySlice(demo, chosen.start, chosen.release)];
}
