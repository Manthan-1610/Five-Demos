import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GRIPPER_ACTION_INDEX,
  STATE_SIZE,
  THRESHOLD_M,
  createPrototypeSession,
  demoPhasePaths,
  divergenceReport,
  divergenceReportFromPaths,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  runScriptedDemo,
  syntheticSetPlans,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
  type RecordedDemo,
  type XyPath,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { SAMPLE_3L2R, SAMPLE_SAME, readRepoText } from "./helpersDivergence.js";

/**
 * QA round 2 (spike task 2, employee A): Code Review finding F1 and its fix.
 *
 * demoPhasePaths now anchors the phase split on the FINAL release (the last
 * 1 -> 0 transition of the gripper action column, R) and on the start C of
 * the closed run that ends at R - 1: approach = states[0..C], carry =
 * states[C..R]. A grasp retry (close, open at the block, close again) must
 * therefore not shorten the carry phase. The report also gained
 * demosWithMissingPhase / missingPhaseDemos, and totalPairs is +0 for n < 2.
 *
 * Expected values come from the documented rule in src/sim/divergence.ts and
 * src/sim/README.md, never from the implementation's output.
 */

const LOAD_TIMEOUT_MS = 120_000;
const G = GRIPPER_ACTION_INDEX;

// ---------------------------------------------------------------------------
// Test-side helpers.

/** Gripper action column of a demo. */
function gripperColumn(demo: RecordedDemo): number[] {
  return demo.actions.map((a) => a[G]!);
}

/** Number of maximal runs of 1 in a 0/1 column. */
function closedRuns(col: readonly number[]): number {
  let runs = 0;
  for (let k = 0; k < col.length; k++) if (col[k] === 1 && (k === 0 || col[k - 1] === 0)) runs++;
  return runs;
}

/** xy path of states[from..to] inclusive, built independently of the code under test. */
function xyPath(demo: RecordedDemo, from: number, to: number): XyPath {
  const out = new Float64Array(2 * (to - from + 1));
  for (let k = from; k <= to; k++) {
    out[2 * (k - from)] = demo.states[k]![0]!;
    out[2 * (k - from) + 1] = demo.states[k]![1]!;
  }
  return out;
}

/**
 * The OLD (round-1) reference split: first close C, first open R after it;
 * approach = states[0..C], carry = states[C..R]; no close gives [null, null],
 * no open after C gives carry null. Written here, independent of src/sim.
 */
function firstCloseFirstOpenSplit(demo: RecordedDemo): [XyPath | null, XyPath | null] {
  const col = gripperColumn(demo);
  let c = -1;
  for (let k = 0; k < col.length; k++) {
    if (col[k] === 1 && (k === 0 || col[k - 1] === 0)) {
      c = k;
      break;
    }
  }
  if (c < 0) return [null, null];
  let r = -1;
  for (let k = c + 1; k < col.length; k++) {
    if (col[k] === 0 && col[k - 1] === 1) {
      r = k;
      break;
    }
  }
  return [xyPath(demo, 0, c), r < 0 ? null : xyPath(demo, c, r)];
}

/** Bitwise equality of two optional paths. */
function samePath(a: XyPath | null, b: XyPath | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/**
 * Hand-built demo from a gripper column: actions [dx, dy, g] with a small
 * planar delta; states with distinct, realistic xy per tick (so slice
 * boundaries are visible in the first / last points).
 */
function handDemo(col: readonly number[]): RecordedDemo {
  const actions = col.map((g) => [0.001, -0.0005, g]);
  const states = col.map((g, k) => [0.2 + 0.001 * k, -0.05 + 0.0007 * k, 0.1, g, 0.21, 0, 0.066, 0.28, 0.04]);
  for (const s of states) if (s.length !== STATE_SIZE) throw new Error("state width");
  return { actions, states, finalStateHash: "0000000000000000", endReason: "finish" };
}

/** Asserts a phase path is exactly states[from..to] of the demo (length, first and last xy, and every point). */
function expectSlice(path: XyPath | null, demo: RecordedDemo, from: number, to: number): void {
  expect(path).not.toBeNull();
  const p = path!;
  expect(p.length / 2).toBe(to - from + 1);
  expect([p[0], p[1]]).toEqual([demo.states[from]![0], demo.states[from]![1]]);
  expect([p[p.length - 2], p[p.length - 1]]).toEqual([demo.states[to]![0], demo.states[to]![1]]);
  expect(samePath(p, xyPath(demo, from, to))).toBe(true);
}

/**
 * Drives one same-route demo by hand through the session's real input path,
 * with a grasp retry at the block: close, open again, close again, carry,
 * release. Adapted from Code Review's probe (scratchpad cr-a/probe2.mts,
 * section "grasp retry"); logic copied, nothing imported from scratch.
 */
function runRetryDemo(session: PrototypeSessionExt, seed: number): RecordedDemo {
  const plan = planScriptedDemo(seed, "same");
  session.startDemo();
  const tick = (n = 1): void => {
    for (let k = 0; k < n && session.recording; k++) session.advance(1);
  };
  const follow = (leg: XyPath): void => {
    for (let i = 0; i + 1 < leg.length && session.recording; i += 2) {
      session.setCursorTarget(leg[i]!, leg[i + 1]!);
      tick();
    }
  };
  const waitIdle = (): void => {
    for (let k = 0; k < 300 && session.recording && session.autoSequenceActive; k++) tick();
  };
  follow(plan.leg1);
  tick(30);
  session.toggleGripper(); // close
  tick();
  waitIdle();
  tick(10);
  session.toggleGripper(); // open again at the block: the retry
  tick();
  waitIdle();
  tick(10);
  session.toggleGripper(); // close again
  tick();
  waitIdle();
  tick(10);
  follow(plan.leg2);
  tick(30);
  session.toggleGripper(); // release
  tick();
  waitIdle();
  tick(100);
  if (session.recording) session.finishDemo();
  const demos = session.demos();
  return demos[demos.length - 1]!;
}

function parseSample(repoRelative: string): RecordedDemo[] {
  const parsed = parseDemoFile(readRepoText(repoRelative));
  if (!parsed.ok) throw new Error(`${repoRelative}: ${parsed.error}`);
  return parsed.demos.slice();
}

// ---------------------------------------------------------------------------
// 1a. Retry regression (simulated through the real session).

/** Seed sets: 4 same-route plan seeds + 1 retry seed. The first is Code Review's original repro. */
const RETRY_SETS: readonly { readonly normal: readonly number[]; readonly retry: number }[] = [
  { normal: [500, 501, 502, 503], retry: 504 },
  { normal: [610, 611, 612, 613], retry: 614 },
];

describe("F1 grasp-retry regression (simulated demos through the real session)", () => {
  let scene: PrototypeSceneExt | undefined;
  const sets: { normal: RecordedDemo[]; retry: RecordedDemo }[] = [];
  const singleRunDemos: RecordedDemo[] = [];

  beforeAll(async () => {
    const mj = await loadMujoco();
    scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
    for (const s of RETRY_SETS) {
      const session = createPrototypeSession(scene);
      const normal = s.normal.map((seed) => runScriptedDemo(session, planScriptedDemo(seed, "same")).demo);
      const retry = runRetryDemo(session, s.retry);
      sets.push({ normal, retry });
      singleRunDemos.push(...normal);
    }
    // A simulated 3-left/2-right set as well, for the equivalence check (1c).
    const session = createPrototypeSession(scene);
    for (const plan of syntheticSetPlans(3, "3left2right")) singleRunDemos.push(runScriptedDemo(session, plan).demo);
  }, LOAD_TIMEOUT_MS);

  afterAll(() => {
    scene?.delete();
  });

  it("each retry demo ends in success and its gripper action column has exactly two closed runs", () => {
    expect(sets.length).toBe(RETRY_SETS.length);
    for (const { retry } of sets) {
      expect(retry.endReason).toBe("success");
      const col = gripperColumn(retry);
      expect(col.every((g) => g === 0 || g === 1)).toBe(true);
      expect(closedRuns(col)).toBe(2);
      // It ends open (released), so the final release exists.
      expect(col[col.length - 1]).toBe(0);
    }
  });

  it("4 same-route demos + 1 retry demo: 0/10 divergent, 0 outside, 0 missing phase", () => {
    for (const { normal, retry } of sets) {
      const report = divergenceReport([...normal, retry]);
      expect(report.demoCount).toBe(5);
      expect(report.totalPairs).toBe(10);
      for (const p of report.pairs) {
        expect(p.distance).not.toBeNull();
        expect(p.distance!).toBeLessThanOrEqual(THRESHOLD_M);
      }
      expect(report.divergentPairs).toBe(0);
      expect(report.divergentFraction).toBe(0);
      expect(report.demosOutsideLargestGroup).toBe(0);
      expect(report.largestConsistentGroup).toEqual([0, 1, 2, 3, 4]);
      expect(report.demosWithMissingPhase).toBe(0);
      expect(report.missingPhaseDemos).toEqual([]);
    }
  });

  it("the retry demo's carry starts at the RE-close (second closed run) and ends at the final release", () => {
    for (const { retry } of sets) {
      const col = gripperColumn(retry);
      let r = -1;
      for (let k = 1; k < col.length; k++) if (col[k] === 0 && col[k - 1] === 1) r = k;
      let c = r - 1;
      while (c > 0 && col[c - 1] === 1) c--;
      // c is the start of the second closed run, not the first.
      let firstClose = -1;
      for (let k = 0; k < col.length; k++) {
        if (col[k] === 1) {
          firstClose = k;
          break;
        }
      }
      expect(c).toBeGreaterThan(firstClose);
      const [approach, carry] = demoPhasePaths(retry);
      expectSlice(approach, retry, 0, c);
      expectSlice(carry, retry, c, r);
    }
  });

  it("control: the old first-close/first-open split WOULD flag the retry demo (the regression test has teeth)", () => {
    for (const { normal, retry } of sets) {
      const old = divergenceReportFromPaths([...normal, retry].map((d) => firstCloseFirstOpenSplit(d)));
      expect(old.divergentPairs).toBeGreaterThan(0);
      expect(old.demosOutsideLargestGroup).toBeGreaterThan(0);
    }
  });

  // 1c (simulated part): single close / single open demos split identically under both rules.
  it("equivalence: for simulated demos with one close and one later open, new split === first-close/first-open split, bit for bit", () => {
    expect(singleRunDemos.length).toBe(4 * RETRY_SETS.length + 5);
    for (const d of singleRunDemos) {
      const col = gripperColumn(d);
      expect(closedRuns(col)).toBe(1);
      const [a1, c1] = demoPhasePaths(d);
      const [a0, c0] = firstCloseFirstOpenSplit(d);
      expect(a1).not.toBeNull();
      expect(c1).not.toBeNull();
      expect(samePath(a1, a0)).toBe(true);
      expect(samePath(c1, c0)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 1b. Phase-split rule on hand-built RecordedDemo objects.

describe("demoPhasePaths split rule on hand-built demos", () => {
  it("single close then open: approach 0..C, carry C..R", () => {
    const d = handDemo([0, 0, 0, 1, 1, 1, 0, 0]);
    const [a, c] = demoPhasePaths(d);
    expectSlice(a, d, 0, 3);
    expectSlice(c, d, 3, 6);
  });

  it("retry (close, open, close, open): carry runs from the second close to the final open", () => {
    const d = handDemo([0, 0, 1, 1, 0, 0, 1, 1, 1, 0, 0]);
    const [a, c] = demoPhasePaths(d);
    expectSlice(a, d, 0, 6);
    expectSlice(c, d, 6, 9);
  });

  it("three closed runs: carry is the last run that ends in a release", () => {
    const d = handDemo([0, 1, 0, 1, 1, 0, 0, 1, 1, 0]);
    const [a, c] = demoPhasePaths(d);
    expectSlice(a, d, 0, 7);
    expectSlice(c, d, 7, 9);
  });

  it("close at tick 0: approach is the single tick-0 point, carry 0..R", () => {
    const d = handDemo([1, 1, 1, 0, 0]);
    const [a, c] = demoPhasePaths(d);
    expectSlice(a, d, 0, 0);
    expectSlice(c, d, 0, 3);
  });

  it("never closes: [null, null]", () => {
    expect(demoPhasePaths(handDemo([0, 0, 0, 0, 0]))).toEqual([null, null]);
    expect(demoPhasePaths(handDemo([0]))).toEqual([null, null]);
  });

  it("closes and never releases: approach ends at the start of the (last) closed run, carry null", () => {
    const d = handDemo([0, 0, 0, 1, 1, 1]);
    const [a, c] = demoPhasePaths(d);
    expectSlice(a, d, 0, 3);
    expect(c).toBeNull();
    // Closed from tick 0 to the end: approach is the single tick-0 point.
    const d0 = handDemo([1, 1, 1]);
    const [a0, c0] = demoPhasePaths(d0);
    expectSlice(a0, d0, 0, 0);
    expect(c0).toBeNull();
  });

  it("release followed by a trailing re-close that never opens: the trailing run is ignored", () => {
    const d = handDemo([0, 1, 1, 0, 0, 1, 1]);
    const [a, c] = demoPhasePaths(d);
    expectSlice(a, d, 0, 1);
    expectSlice(c, d, 1, 3);
    // Retry plus trailing re-close.
    const e = handDemo([0, 1, 0, 0, 1, 1, 0, 1, 1]);
    const [ea, ec] = demoPhasePaths(e);
    expectSlice(ea, e, 0, 4);
    expectSlice(ec, e, 4, 6);
  });

  it("the split depends only on the gripper ACTION column, not on the state gripper column", () => {
    const d = handDemo([0, 0, 1, 1, 0, 0]);
    const flipped: RecordedDemo = { ...d, states: d.states.map((s) => [...s.slice(0, 3), 1 - s[3]!, ...s.slice(4)]) };
    const [a, c] = demoPhasePaths(flipped);
    expectSlice(a, flipped, 0, 2);
    expectSlice(c, flipped, 2, 4);
  });
});

// ---------------------------------------------------------------------------
// 1c (file / kinematic part). Equivalence with the first-close/first-open split.

describe("equivalence with the first-close/first-open split for single-close demos", () => {
  it("committed sample files (10 recorded demos): bit-identical phase paths", () => {
    const demos = [...parseSample(SAMPLE_SAME), ...parseSample(SAMPLE_3L2R)];
    expect(demos.length).toBe(10);
    for (const d of demos) {
      expect(closedRuns(gripperColumn(d))).toBe(1);
      const [a1, c1] = demoPhasePaths(d);
      const [a0, c0] = firstCloseFirstOpenSplit(d);
      expect(a1).not.toBeNull();
      expect(c1).not.toBeNull();
      expect(samePath(a1, a0)).toBe(true);
      expect(samePath(c1, c0)).toBe(true);
    }
  });

  it("kinematic scripted plans turned into demos (40 seeds x 2 kinds): bit-identical phase paths", () => {
    let checked = 0;
    for (let seed = 0; seed < 40; seed++) {
      for (const kind of ["same", "3left2right"] as const) {
        for (const plan of syntheticSetPlans(seed, kind)) {
          // leg1 ticks open, then leg2 ticks closed, then a few open ticks after the release.
          const xy: number[] = [];
          const col: number[] = [];
          for (let i = 0; i + 1 < plan.leg1.length; i += 2) {
            xy.push(plan.leg1[i]!, plan.leg1[i + 1]!);
            col.push(0);
          }
          for (let i = 0; i + 1 < plan.leg2.length; i += 2) {
            xy.push(plan.leg2[i]!, plan.leg2[i + 1]!);
            col.push(1);
          }
          for (let k = 0; k < 5; k++) {
            xy.push(plan.leg2[plan.leg2.length - 2]!, plan.leg2[plan.leg2.length - 1]!);
            col.push(0);
          }
          const demo: RecordedDemo = {
            actions: col.map((g) => [0, 0, g]),
            states: col.map((g, k) => [xy[2 * k]!, xy[2 * k + 1]!, 0.1, g, 0.21, 0, 0.066, 0.28, 0.04]),
            finalStateHash: "0000000000000000",
            endReason: "finish",
          };
          const [a1, c1] = demoPhasePaths(demo);
          const [a0, c0] = firstCloseFirstOpenSplit(demo);
          expect(samePath(a1, a0)).toBe(true);
          expect(samePath(c1, c0)).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBe(40 * 2 * 5);
  });
});

// ---------------------------------------------------------------------------
// 1d. Missing-phase reporting.

describe("missing-phase reporting", () => {
  /** Sample-same demos with demo 1 never closing and demo 3 never releasing. */
  function missingSet(): RecordedDemo[] {
    const base = parseSample(SAMPLE_SAME);
    expect(base.length).toBe(5);
    const neverCloses: RecordedDemo = { ...base[1]!, actions: base[1]!.actions.map((a) => [a[0]!, a[1]!, 0]) };
    // Demo 3 truncated just before its release: it closes and never opens again.
    const col3 = gripperColumn(base[3]!);
    let r = -1;
    for (let k = 1; k < col3.length; k++) if (col3[k] === 0 && col3[k - 1] === 1) r = k;
    expect(r).toBeGreaterThan(0);
    const neverReleases: RecordedDemo = { ...base[3]!, actions: base[3]!.actions.slice(0, r), states: base[3]!.states.slice(0, r) };
    expect(demoPhasePaths(neverCloses)).toEqual([null, null]);
    const [ap, carry] = demoPhasePaths(neverReleases);
    expect(ap).not.toBeNull();
    expect(carry).toBeNull();
    return [base[0]!, neverCloses, base[2]!, neverReleases, base[4]!];
  }

  it("indices [1, 3] missing a phase: listed, counted, every pair with them null + divergent, arithmetic consistent", () => {
    const report = divergenceReport(missingSet());
    expect(report.missingPhaseDemos).toEqual([1, 3]);
    expect(report.demosWithMissingPhase).toBe(2);
    expect(report.totalPairs).toBe(10);
    expect(report.pairs.length).toBe(10);
    for (const p of report.pairs) {
      const involvesMissing = [1, 3].includes(p.a) || [1, 3].includes(p.b);
      if (involvesMissing) {
        expect(p.distance).toBeNull();
        expect(p.divergent).toBe(true);
      } else {
        expect(p.distance).not.toBeNull();
        expect(p.divergent).toBe(p.distance! > THRESHOLD_M);
      }
    }
    // Pair 0-3: approach compared, carry missing.
    const p03 = report.pairs.find((p) => p.a === 0 && p.b === 3)!;
    expect(typeof p03.phaseDistances[0]).toBe("number");
    expect(p03.phaseDistances[1]).toBeNull();
    // Pair 0-1: neither phase compared.
    const p01 = report.pairs.find((p) => p.a === 0 && p.b === 1)!;
    expect(p01.phaseDistances).toEqual([null, null]);
    // Arithmetic.
    expect(report.divergentPairs).toBe(report.pairs.filter((p) => p.divergent).length);
    expect(report.divergentFraction).toBe(report.divergentPairs / report.totalPairs);
    // Sample-same demos 0, 2, 4 agree, so exactly the 7 pairs touching 1 or 3 diverge.
    expect(report.divergentPairs).toBe(7);
    expect(report.divergentFraction).toBe(0.7);
    expect(report.largestConsistentGroup).toEqual([0, 2, 4]);
    expect(report.demosOutsideLargestGroup).toBe(2);
  });

  it("field order: demosWithMissingPhase and missingPhaseDemos come right after demosOutsideLargestGroup", () => {
    const keys = Object.keys(divergenceReport(missingSet()));
    const i = keys.indexOf("demosOutsideLargestGroup");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(keys.slice(i, i + 3)).toEqual(["demosOutsideLargestGroup", "demosWithMissingPhase", "missingPhaseDemos"]);
  });

  it("divergenceReportFromPaths: a missing approach alone, or a missing carry alone, counts as missing", () => {
    const p = Float64Array.from([0.2, 0, 0.21, 0.01]);
    const q = Float64Array.from([0.21, 0.01, 0.28, 0.04]);
    const report = divergenceReportFromPaths([
      [p, q],
      [null, q],
      [p, q],
      [p, null],
      [null, null],
    ]);
    expect(report.missingPhaseDemos).toEqual([1, 3, 4]);
    expect(report.demosWithMissingPhase).toBe(3);
    expect(report.divergentPairs).toBe(9); // every pair except 0-2
    expect(report.divergentFraction).toBe(0.9);
    expect(report.largestConsistentGroup).toEqual([0, 2]);
  });

  it("a full set reports no missing phases", () => {
    const report = divergenceReport(parseSample(SAMPLE_3L2R));
    expect(report.demosWithMissingPhase).toBe(0);
    expect(report.missingPhaseDemos).toEqual([]);
    expect(report.divergentPairs).toBe(6);
    expect(report.demosOutsideLargestGroup).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 1e. totalPairs is +0 for n < 2.

describe("totalPairs for small sets", () => {
  it("is exactly +0 (not -0) for 0 and 1 demos, and n(n-1)/2 otherwise", () => {
    expect(Object.is(divergenceReportFromPaths([]).totalPairs, 0)).toBe(true);
    const p = Float64Array.from([0.2, 0, 0.21, 0.01]);
    expect(Object.is(divergenceReportFromPaths([[p, p]]).totalPairs, 0)).toBe(true);
    expect(Object.is(divergenceReportFromPaths([]).divergentFraction, 0)).toBe(true);
    expect(divergenceReportFromPaths([[p, p], [p, p]]).totalPairs).toBe(1);
    expect(divergenceReportFromPaths([[p, p], [p, p], [p, p]]).totalPairs).toBe(3);
    expect(divergenceReport([]).missingPhaseDemos).toEqual([]);
    expect(divergenceReport([]).demosWithMissingPhase).toBe(0);
  });
});
