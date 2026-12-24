import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BLOCK_START_XY,
  CARRY_TIE_M,
  STATE_SIZE,
  SUCCESS_RADIUS,
  TARGET_XY,
  THRESHOLD_M,
  createPrototypeSession,
  demoPhasePaths,
  discountedPhaseDistance,
  divergenceReport,
  divergenceReportFromPaths,
  loadMujoco,
  loadPrototypeScene,
  phaseDistance,
  type PrototypeSceneExt,
  type RecordedDemo,
  type XyPath,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { mulberry32 } from "./helpersDivergence.js";
import {
  PROBE_BASE_SEEDS,
  closedRunsOf,
  finalReleaseSplit,
  gripperTransitions,
  probeBuilders,
  samePath,
  xyLength,
  xySlice,
  type ReplaceNote,
} from "./helpersProbes.js";
import { TIMEOUT_MS } from "./helpersSim.js";

/**
 * QA round 3 (spike task 2, employee A): Engineering's fix round 2 of the
 * divergence phase split. The carry is now the released closed run with the
 * LONGEST gripperframe xy path (runs within CARRY_TIE_M = 1 nm of the longest
 * are tied, the latest tied run wins); approach = states[0..C], carry =
 * states[C..R]. Code Review's round-2 finding: the final-release rule turned a
 * re-place correction (release short of the target, re-grasp, nudge in) into a
 * divergent demo.
 *
 * Expected values come from the documented rule (src/sim/divergence.ts module
 * header and src/sim/README.md "Route divergence") and from the brief (a
 * same-route set plus one re-place demo gives 0/10), never from the bench JSON.
 */

const T = TARGET_XY;
const B = BLOCK_START_XY;
const LX = T[0] - B[0];
const LY = T[1] - B[1];
const LL = Math.sqrt(LX * LX + LY * LY);

/** Re-place layouts: the first release aim, off the target. The first three are Engineering's bench probes; the last two are new. */
const LAYOUTS: readonly { readonly name: string; readonly aim: readonly [number, number] }[] = [
  { name: "2.8 cm short along the block-to-target line", aim: [T[0] - (0.028 * LX) / LL, T[1] - (0.028 * LY) / LL] },
  { name: "target + (0, -0.028)", aim: [T[0], T[1] - 0.028] },
  { name: "target + (0, -0.035) (Code Review's cr2-a/replace-set layout)", aim: [T[0], T[1] - 0.035] },
  { name: "target + (+0.025, 0) (new, not in the bench)", aim: [T[0] + 0.025, T[1]] },
  { name: "target + (0, +0.03) (new, not in the bench)", aim: [T[0], T[1] + 0.03] },
];

interface ReplaceCase {
  readonly name: string;
  readonly demo: RecordedDemo;
  readonly note: ReplaceNote;
}

/** Measurements for the QA report (printed once). */
const measured: Record<string, unknown> = {};

afterAll(() => {
  // Informational only, for the QA report.
  console.info(`[qa3-a divergenceReplace] ${JSON.stringify(measured)}`);
});

describe("re-place and offset-release probes through the real session", () => {
  let scene: PrototypeSceneExt | undefined;
  let base: RecordedDemo[] = [];
  const cases: ReplaceCase[] = [];
  let pair: [RecordedDemo, RecordedDemo] | undefined;

  beforeAll(async () => {
    const mj = await loadMujoco();
    scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
    const session = createPrototypeSession(scene);
    const probes = probeBuilders(session);
    base = PROBE_BASE_SEEDS.map((seed) => probes.sameRoute(seed));
    for (const layout of LAYOUTS) {
      const { demo, note } = probes.replace(layout.aim[0], layout.aim[1]);
      cases.push({ name: layout.name, demo, note });
    }
    pair = [probes.offsetRelease(0, 0.018), probes.offsetRelease(0, -0.018)];
  }, TIMEOUT_MS);

  afterAll(() => {
    scene?.delete();
  });

  it("the 4 base same-route demos (seeds 500-503) each end in success with one closed run", () => {
    expect(base.length).toBe(4);
    for (const d of base) {
      expect(d.endReason).toBe("success");
      expect(closedRunsOf(d).length).toBe(1);
      expect(d.states[0]!.length).toBe(STATE_SIZE);
    }
    const r = divergenceReport(base);
    expect(r.divergentPairs).toBe(0);
  });

  it("each re-place demo is a genuine correction: first release outside the success radius, 2 released closed runs, 4 gripper transitions, endReason success", () => {
    expect(cases.length).toBe(LAYOUTS.length);
    for (const c of cases) {
      // The first release did not end the demo and left the block outside the success radius.
      expect(c.note.stillRecording, c.name).toBe(true);
      expect(c.note.firstReleaseBlockToTargetM, c.name).toBeGreaterThan(SUCCESS_RADIUS);
      expect(gripperTransitions(c.demo), c.name).toBe(4);
      const runs = closedRunsOf(c.demo);
      expect(runs.length, c.name).toBe(2);
      expect(runs.every((r) => r.release > r.start), c.name).toBe(true);
      expect(c.demo.endReason, c.name).toBe("success");
    }
    measured.firstReleaseBlockToTargetM = cases.map((c) => Number(c.note.firstReleaseBlockToTargetM.toFixed(5)));
  });

  // (a) Code Review's required regression test.
  it("4 same-route demos + 1 re-place demo: 0/10 divergent, 0 outside, 0 missing phase, for every layout", () => {
    const perLayout: Record<string, unknown> = {};
    for (const c of cases) {
      const report = divergenceReport([...base, c.demo]);
      expect(report.totalPairs, c.name).toBe(10);
      for (const p of report.pairs) {
        expect(p.distance, c.name).not.toBeNull();
        expect(p.distance!, c.name).toBeLessThanOrEqual(THRESHOLD_M);
      }
      expect(report.divergentPairs, c.name).toBe(0);
      expect(report.divergentFraction, c.name).toBe(0);
      expect(report.demosOutsideLargestGroup, c.name).toBe(0);
      expect(report.largestConsistentGroup, c.name).toEqual([0, 1, 2, 3, 4]);
      expect(report.demosWithMissingPhase, c.name).toBe(0);
      expect(report.missingPhaseDemos, c.name).toEqual([]);
      perLayout[c.name] = {
        divergent: report.divergentPairs,
        maxToReplace: Number(Math.max(...report.pairs.filter((p) => p.b === 4).map((p) => p.distance!)).toFixed(5)),
      };
    }
    measured.newRule = perLayout;
  });

  // (b) Control with teeth: the round-2 final-release split, combined with the SAME
  // endpoint-discounted distance (via divergenceReportFromPaths), so only the split differs.
  it("control: the round-2 final-release split WOULD flag the re-place demo (every layout, including 3.5 cm), so test (a) has teeth", () => {
    const perLayout: Record<string, unknown> = {};
    for (const c of cases) {
      const demos = [...base, c.demo];
      const old = divergenceReportFromPaths(demos.map((d) => finalReleaseSplit(d)));
      // Measured, round 3: with the endpoint discount the old split flags the
      // re-place demo by a thin margin for the -y layouts (about 0.032 m against
      // 0.03 m; Code Review measured 0.065-0.069 m with the plain Frechet
      // distance), and widely for the +x / +y layouts (about 0.06 m).
      expect(old.divergentPairs, c.name).toBeGreaterThan(0);
      expect(old.demosOutsideLargestGroup, c.name).toBeGreaterThanOrEqual(1);
      // Every flagged pair involves the re-place demo (index 4): the base demos agree.
      for (const p of old.pairs) if (p.divergent) expect(p.b, c.name).toBe(4);
      perLayout[c.name] = {
        divergent: old.divergentPairs,
        outside: old.demosOutsideLargestGroup,
        distancesTo4: old.pairs.filter((p) => p.b === 4).map((p) => Number(p.distance!.toFixed(5))),
      };
    }
    measured.oldRuleWithDiscount = perLayout;
  });

  it("control (reproduces Code Review round 2): the final-release split with the PLAIN Frechet distance flags the 3.5 cm re-place demo against every base demo", () => {
    const c = cases[2]!;
    const [ra, rc] = finalReleaseSplit(c.demo);
    const ds: number[] = [];
    for (const d of base) {
      const [ba, bc] = finalReleaseSplit(d);
      const dist = Math.max(phaseDistance(ba!, ra!), phaseDistance(bc!, rc!));
      ds.push(dist);
      expect(dist).toBeGreaterThan(THRESHOLD_M);
    }
    measured.oldRulePlainFrechet35 = ds.map((d) => Number(d.toFixed(5)));
  });

  // (c) The chosen carry for a re-place demo is the long carry from the block.
  it("the re-place demo's carry is the FIRST closed run (close at the block .. first release), not the nudge", () => {
    for (const c of cases) {
      const runs = closedRunsOf(c.demo);
      const [first, second] = [runs[0]!, runs[1]!];
      const l1 = xyLength(c.demo, first.start, first.release);
      const l2 = xyLength(c.demo, second.start, second.release);
      // Precondition, computed test-side: the carry from the block is longer by far more than the tie window.
      expect(l1 - l2, c.name).toBeGreaterThan(CARRY_TIE_M);
      const [approach, carry] = demoPhasePaths(c.demo);
      expect(samePath(approach, xySlice(c.demo, 0, first.start)), c.name).toBe(true);
      expect(samePath(carry, xySlice(c.demo, first.start, first.release)), c.name).toBe(true);
      // Slice indices: carry starts at the first close and ends at the first release, before the re-grasp.
      expect(carry!.length / 2, c.name).toBe(first.release - first.start + 1);
      expect(first.release, c.name).toBeLessThan(second.start);
    }
    measured.runLengths = cases.map((c) => closedRunsOf(c.demo).map((r) => Number(xyLength(c.demo, r.start, r.release).toFixed(4))));
  });

  // (e) Release spread inside the success radius.
  it("a +-1.8 cm release pair gives 0/1, while the PLAIN Frechet distance of the same carries exceeds the threshold", () => {
    const [a, b] = pair!;
    expect(a.endReason).toBe("success");
    expect(b.endReason).toBe("success");
    const report = divergenceReport([a, b]);
    expect(report.totalPairs).toBe(1);
    expect(report.divergentPairs).toBe(0);
    expect(report.demosOutsideLargestGroup).toBe(0);
    const [pa, pc] = demoPhasePaths(a);
    const [qa, qc] = demoPhasePaths(b);
    const plainCarry = phaseDistance(pc!, qc!);
    const discCarry = discountedPhaseDistance(pc!, qc!);
    expect(plainCarry).toBeGreaterThan(THRESHOLD_M);
    expect(discCarry).toBeLessThanOrEqual(THRESHOLD_M);
    expect(report.pairs[0]!.phaseDistances[1]).toBe(discCarry);
    expect(report.pairs[0]!.phaseDistances[0]).toBe(discountedPhaseDistance(pa!, qa!));
    measured.offsetPair = { plainCarry, discountedCarry: discCarry, approach: report.pairs[0]!.phaseDistances[0] };
  });
});

// ---------------------------------------------------------------------------
// (d) The longest-run rule on hand-built demos (no MuJoCo).

type Tick = readonly [g: number, x: number, y: number];

/** RecordedDemo from (gripper action, ee x, ee y) per tick; other columns are fixed, realistic values. */
function buildDemo(ticks: readonly Tick[]): RecordedDemo {
  return {
    actions: ticks.map(([g]) => [0, 0, g]),
    states: ticks.map(([g, x, y]) => [x, y, 0.1, g, 0.21, 0, 0.066, 0.28, 0.04]),
    finalStateHash: "0000000000000000",
    endReason: "finish",
  };
}

/** Builder for hand-made demos: open moves (never part of a run) and closed runs of a given xy length. */
class DemoBuilder {
  readonly ticks: Tick[] = [];
  private x = 0.2;
  private y = -0.05;

  /** n open ticks, moving (dx, dy) in total (spread evenly over the ticks). */
  open(n: number, dx = 0, dy = 0): this {
    for (let k = 1; k <= n; k++) this.ticks.push([0, this.x + (dx * k) / n, this.y + (dy * k) / n]);
    this.x += dx;
    this.y += dy;
    return this;
  }

  /**
   * A closed run of `steps` segments of equal length moving (dx, dy) in
   * total. The close tick C stays at the current point; ticks C+1 .. C+steps-1
   * are closed; with release = true the release tick R = C + steps is open at
   * the end point, so states[C..R] cover exactly (dx, dy).
   */
  closed(steps: number, dx: number, dy: number, release = true): this {
    this.ticks.push([1, this.x, this.y]);
    for (let k = 1; k < steps; k++) this.ticks.push([1, this.x + (dx * k) / steps, this.y + (dy * k) / steps]);
    this.x += dx;
    this.y += dy;
    this.ticks.push([release ? 0 : 1, this.x, this.y]);
    return this;
  }

  demo(): RecordedDemo {
    return buildDemo(this.ticks);
  }
}

/**
 * Reference implementation of the DOCUMENTED rule, two-pass and test-side:
 * lengths of every released run, longest L, tied = length >= L - CARRY_TIE_M,
 * latest tied run is the carry; no close -> [null, null]; no release ->
 * approach to the start of the last closed run, carry null.
 */
function referenceSplit(demo: RecordedDemo): [XyPath | null, XyPath | null] {
  const runs = closedRunsOf(demo);
  if (runs.length === 0) return [null, null];
  const released = runs.filter((r) => r.release >= 0);
  if (released.length === 0) return [xySlice(demo, 0, runs[runs.length - 1]!.start), null];
  const lengths = released.map((r) => xyLength(demo, r.start, r.release));
  let longest = -1;
  for (const l of lengths) if (l > longest) longest = l;
  let chosen = -1;
  for (let i = 0; i < released.length; i++) if (lengths[i]! >= longest - CARRY_TIE_M) chosen = i;
  const r = released[chosen]!;
  return [xySlice(demo, 0, r.start), xySlice(demo, r.start, r.release)];
}

/** Asserts demoPhasePaths gives approach states[0..C] and carry states[C..R] of the given run. */
function expectCarry(demo: RecordedDemo, run: { start: number; release: number }): void {
  const [a, c] = demoPhasePaths(demo);
  expect(samePath(a, xySlice(demo, 0, run.start))).toBe(true);
  expect(samePath(c, xySlice(demo, run.start, run.release))).toBe(true);
}

describe("longest-released-run rule on hand-built demos", () => {
  it("a long first run plus a short later run: the FIRST run is the carry", () => {
    const d = new DemoBuilder().open(3, 0.01, 0).closed(5, 0.1, 0).open(3, 0, 0.02).closed(4, 0, 0.02).open(2).demo();
    const runs = closedRunsOf(d);
    expect(runs.length).toBe(2);
    expect(xyLength(d, runs[0]!.start, runs[0]!.release)).toBeCloseTo(0.1, 12);
    expect(xyLength(d, runs[1]!.start, runs[1]!.release)).toBeCloseTo(0.02, 12);
    expectCarry(d, runs[0]!);
  });

  it("a short first run plus a long later run: the LATER run is the carry", () => {
    const d = new DemoBuilder().open(3).closed(3, 0.005, 0).open(4, 0.05, 0.05).closed(6, 0.08, 0.02).open(3).demo();
    const runs = closedRunsOf(d);
    expect(runs.length).toBe(2);
    expectCarry(d, runs[1]!);
  });

  it("open-tick motion between runs never counts toward a run's length", () => {
    // Run 1 is short but followed by a long OPEN move; run 2 is longer than run 1 alone.
    const d = new DemoBuilder().open(2).closed(4, 0.02, 0).open(10, 0.2, 0).closed(4, 0.03, 0).open(2).demo();
    const runs = closedRunsOf(d);
    expectCarry(d, runs[1]!);
  });

  it("two runs whose lengths differ by less than CARRY_TIE_M (1e-9 m): the LATER run wins, even when it is the shorter one", () => {
    // Earlier run longer by about 5e-10 m.
    const d = new DemoBuilder().open(2).closed(5, 0.05, 0).open(3, 0, 0.03).closed(5, 0, 0.05 - 5e-10).open(2).demo();
    const runs = closedRunsOf(d);
    const l1 = xyLength(d, runs[0]!.start, runs[0]!.release);
    const l2 = xyLength(d, runs[1]!.start, runs[1]!.release);
    expect(l1 - l2).toBeGreaterThan(0);
    expect(l1 - l2).toBeLessThan(CARRY_TIE_M);
    expectCarry(d, runs[1]!);
    // Later run longer by about 5e-10 m: still the later run.
    const e = new DemoBuilder().open(2).closed(5, 0.05, 0).open(3, 0, 0.03).closed(5, 0, 0.05 + 5e-10).open(2).demo();
    const er = closedRunsOf(e);
    expect(xyLength(e, er[1]!.start, er[1]!.release) - xyLength(e, er[0]!.start, er[0]!.release)).toBeGreaterThan(0);
    expectCarry(e, er[1]!);
    // Exactly equal geometry (same steps, same direction): later run.
    const f = new DemoBuilder().open(2).closed(5, 0.05, 0).open(3, 0, 0.03).closed(5, 0.05, 0).open(2).demo();
    const fr = closedRunsOf(f);
    expectCarry(f, fr[1]!);
  });

  it("two runs differing by 1e-6 m: the LONGER run wins even when it is the earlier one", () => {
    const d = new DemoBuilder().open(2).closed(5, 0.05 + 1e-6, 0).open(3, 0, 0.03).closed(5, 0, 0.05).open(2).demo();
    const runs = closedRunsOf(d);
    const diff = xyLength(d, runs[0]!.start, runs[0]!.release) - xyLength(d, runs[1]!.start, runs[1]!.release);
    expect(diff).toBeGreaterThan(0.9e-6);
    expect(diff).toBeLessThan(1.1e-6);
    expectCarry(d, runs[0]!);
  });

  it("three runs with the middle one longest: the middle run is the carry", () => {
    const d = new DemoBuilder().open(2).closed(3, 0.01, 0).open(2).closed(6, 0.09, 0.03).open(2).closed(3, 0, 0.02).open(2).demo();
    expectCarry(d, closedRunsOf(d)[1]!);
  });

  it("a trailing closed run that is never released is ignored, even when it is the longest", () => {
    const d = new DemoBuilder().open(2).closed(4, 0.02, 0).open(3).closed(10, 0.15, 0.05, false).demo();
    const runs = closedRunsOf(d);
    expect(runs.length).toBe(2);
    expect(runs[1]!.release).toBe(-1);
    expectCarry(d, runs[0]!);
  });

  it("no close at all gives [null, null]", () => {
    expect(demoPhasePaths(new DemoBuilder().open(8, 0.05, 0.01).demo())).toEqual([null, null]);
  });

  it("closes but never releases: approach = states[0..start of the last closed run], carry null", () => {
    const d = new DemoBuilder().open(4, 0.03, 0).closed(5, 0.05, 0, false).demo();
    const runs = closedRunsOf(d);
    expect(runs.length).toBe(1);
    const [a, c] = demoPhasePaths(d);
    expect(samePath(a, xySlice(d, 0, runs[0]!.start))).toBe(true);
    expect(c).toBeNull();
  });

  it("a released run starting at tick 0: approach is the single tick-0 point", () => {
    const d = new DemoBuilder().closed(4, 0.04, 0).open(2).closed(2, 0.01, 0).open(1).demo();
    const runs = closedRunsOf(d);
    expect(runs[0]!.start).toBe(0);
    expectCarry(d, runs[0]!);
  });

  it("random hand-built demos (400, with near-ties around the 1 nm window) match a two-pass reference of the documented rule bit for bit", () => {
    const rand = mulberry32(31337);
    const deltas = [0, 3e-10, -3e-10, 7e-10, -7e-10, 1.5e-9, -1.5e-9, 1e-6, -1e-6, 0.004, -0.004];
    let nearTieCases = 0;
    for (let t = 0; t < 400; t++) {
      const b = new DemoBuilder().open(1 + Math.floor(rand() * 4), (rand() - 0.5) * 0.05, (rand() - 0.5) * 0.05);
      const nRuns = 1 + Math.floor(rand() * 4);
      const baseLen = 0.01 + rand() * 0.1;
      for (let r = 0; r < nRuns; r++) {
        const len = baseLen + deltas[Math.floor(rand() * deltas.length)]!;
        const ang = rand() * 2 * Math.PI;
        const steps = 1 + Math.floor(rand() * 6);
        const last = r === nRuns - 1;
        b.closed(steps, len * Math.cos(ang), len * Math.sin(ang), !(last && rand() < 0.25));
        if (!last || rand() < 0.5) b.open(1 + Math.floor(rand() * 3), (rand() - 0.5) * 0.08, (rand() - 0.5) * 0.08);
      }
      const d = b.demo();
      const released = closedRunsOf(d).filter((r) => r.release >= 0);
      if (released.length >= 2) {
        const ls = released.map((r) => xyLength(d, r.start, r.release));
        const max = Math.max(...ls);
        if (ls.some((l) => l !== max && Math.abs(max - l) < 2e-9)) nearTieCases++;
      }
      const [ra, rc] = referenceSplit(d);
      const [a, c] = demoPhasePaths(d);
      expect(samePath(a, ra)).toBe(true);
      expect(samePath(c, rc)).toBe(true);
    }
    // The sweep really exercised the tie window.
    expect(nearTieCases).toBeGreaterThan(20);
    measured.randomNearTieCases = nearTieCases;
  });
});
