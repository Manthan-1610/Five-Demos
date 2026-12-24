import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AIM_NOISE_M,
  BLOCK_START_XY,
  DETOUR_M,
  GRIPPER_ACTION_INDEX,
  HOME_EE,
  MAX_START_DELAY,
  PAUSE_MAX_TICKS,
  PAUSE_MIN_TICKS,
  RESAMPLE_POINTS,
  SPEED_JITTER,
  SPEED_NOMINAL,
  STATE_SIZE,
  TARGET_XY,
  THRESHOLD_M,
  WOBBLE_MAX_M,
  createPrototypeSession,
  demoPhasePaths,
  discreteFrechet,
  divergenceReport,
  divergenceReportFromPaths,
  inReachRegion,
  kinematicPhasePaths,
  largestConsistentGroup,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  phaseDistance,
  resampleByArcLength,
  runScriptedDemo,
  syntheticSetFamilies,
  syntheticSetPlans,
  type DivergenceReportExt,
  type PrototypeSceneExt,
  type RecordedDemo,
  type ScriptedFamily,
  type SyntheticSetKind,
  type XyPath,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import {
  SAMPLE_3L2R,
  SAMPLE_SAME,
  demoWithPauses,
  dropEverySecond,
  insertPauses,
  lateralRange,
  median,
  mulberry32,
  nonUniformResample,
  pauseRuns,
  readRepoText,
  repoPath,
  stepLengths,
  subdivide,
} from "./helpersDivergence.js";

/**
 * QA (spike task 2, employee B): the route-divergence metric (Q4) checked
 * against the brief's acceptance criteria and src/sim/README.md "Route
 * divergence (Q4)" / "Scripted demos".
 *
 * Wide seed sweeps use KINEMATIC phase paths (the planned cursor polylines,
 * about 30 us per plan); only a handful of sets are simulated through the
 * real session input path. Expected values come from the brief (0/10 for
 * same-route sets, 6/10 for 3-left/2-right sets), never from the bench JSON.
 */

const SEEDS = 60; // brief requires >= 20 per family
const SEED_LIST: number[] = Array.from({ length: SEEDS }, (_, i) => i);
const LOAD_TIMEOUT_MS = 60_000;

type Paths = [XyPath, XyPath];

function kinematicSet(seed: number, kind: SyntheticSetKind): Paths[] {
  return syntheticSetPlans(seed, kind).map((p) => kinematicPhasePaths(p));
}

function sideOf(family: ScriptedFamily): "L" | "R" | "S" {
  return family === "left" ? "L" : family === "right" ? "R" : "S";
}

/** Distances observed across all sweeps, for the QA report (printed once at the end). */
const observed = {
  sameFamilyMax: 0,
  sameFamilyMin: Number.POSITIVE_INFINITY,
  crossFamilyMin: Number.POSITIVE_INFINITY,
  crossFamilyMax: 0,
  simSameFamilyMax: 0,
  simCrossFamilyMin: Number.POSITIVE_INFINITY,
  wobbleOwnLineMax: 0,
  detourMinAbs: Number.POSITIVE_INFINITY,
  legMedianSpeedMin: Number.POSITIVE_INFINITY,
  legMedianSpeedMax: 0,
};

afterAll(() => {
  // Informational only (not asserted beyond the flags): ranges for the QA report.
  console.info(`[qa-b divergence ranges] ${JSON.stringify(observed)}`);
});

function expectPairStructure(report: DivergenceReportExt, n: number): void {
  expect(report.demoCount).toBe(n);
  expect(report.totalPairs).toBe((n * (n - 1)) / 2);
  expect(report.pairs.length).toBe(report.totalPairs);
  expect(report.thresholdMetres).toBe(THRESHOLD_M);
  expect(report.resamplePoints).toBe(RESAMPLE_POINTS);
  let k = 0;
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      const p = report.pairs[k++]!;
      expect([p.a, p.b]).toEqual([a, b]);
      // The divergent flag must follow the documented rule.
      expect(p.divergent).toBe(p.distance === null || p.distance > THRESHOLD_M);
    }
  }
  expect(report.divergentPairs).toBe(report.pairs.filter((p) => p.divergent).length);
  expect(report.divergentFraction).toBe(report.totalPairs === 0 ? 0 : report.divergentPairs / report.totalPairs);
  expect(report.demosOutsideLargestGroup).toBe(n - report.largestConsistentGroup.length);
}

// ---------------------------------------------------------------------------

describe("synthetic 5-demo sets on kinematic paths (60 seeds per family)", () => {
  it("same-route sets: 0 of 10 pairs divergent, fraction 0, nobody outside the group, for every seed", () => {
    expect(syntheticSetFamilies("same")).toEqual(["same", "same", "same", "same", "same"]);
    const failures: string[] = [];
    for (const seed of SEED_LIST) {
      const report = divergenceReportFromPaths(kinematicSet(seed, "same"));
      expectPairStructure(report, 5);
      for (const p of report.pairs) {
        expect(p.distance).not.toBeNull();
        expect(Number.isFinite(p.distance)).toBe(true);
        observed.sameFamilyMax = Math.max(observed.sameFamilyMax, p.distance!);
        observed.sameFamilyMin = Math.min(observed.sameFamilyMin, p.distance!);
      }
      if (report.divergentPairs !== 0 || report.divergentFraction !== 0 || report.demosOutsideLargestGroup !== 0) {
        failures.push(`seed ${seed}: ${report.divergentPairs}/10, outside ${report.demosOutsideLargestGroup}`);
      }
      expect(report.largestConsistentGroup).toEqual([0, 1, 2, 3, 4]);
    }
    expect(failures).toEqual([]);
  });

  it("3-left/2-right sets: exactly 6 of 10 divergent (every left-right pair, no same-side pair), group = the 3 left demos", () => {
    const families = syntheticSetFamilies("3left2right");
    expect(families.filter((f) => f === "left").length).toBe(3);
    expect(families.filter((f) => f === "right").length).toBe(2);
    const side = families.map(sideOf);
    const leftIdx = side.flatMap((s, i) => (s === "L" ? [i] : []));
    const failures: string[] = [];
    for (const seed of SEED_LIST) {
      const plans = syntheticSetPlans(seed, "3left2right");
      expect(plans.map((p) => p.family)).toEqual(families);
      const report = divergenceReportFromPaths(plans.map((p) => kinematicPhasePaths(p)));
      expectPairStructure(report, 5);
      for (const p of report.pairs) {
        expect(p.distance).not.toBeNull();
        expect(Number.isFinite(p.distance)).toBe(true);
        const cross = side[p.a] !== side[p.b];
        if (p.divergent !== cross) failures.push(`seed ${seed} pair ${p.a}-${p.b}: divergent=${p.divergent}, d=${p.distance}`);
        if (cross) {
          observed.crossFamilyMin = Math.min(observed.crossFamilyMin, p.distance!);
          observed.crossFamilyMax = Math.max(observed.crossFamilyMax, p.distance!);
        } else {
          observed.sameFamilyMax = Math.max(observed.sameFamilyMax, p.distance!);
          observed.sameFamilyMin = Math.min(observed.sameFamilyMin, p.distance!);
        }
      }
      expect(report.divergentPairs).toBe(6);
      expect(report.divergentFraction).toBe(0.6);
      expect(report.demosOutsideLargestGroup).toBe(2);
      expect(report.largestConsistentGroup).toEqual(leftIdx);
    }
    expect(failures).toEqual([]);
  });

  it("is deterministic: the same seed gives bit-identical plans and reports", () => {
    for (const seed of [0, 7, 59]) {
      for (const kind of ["same", "3left2right"] as const) {
        const a = divergenceReportFromPaths(kinematicSet(seed, kind));
        const b = divergenceReportFromPaths(kinematicSet(seed, kind));
        expect(b).toEqual(a);
      }
    }
  });
});

// ---------------------------------------------------------------------------

describe("generator properties the brief requires (observable through the plans)", () => {
  const home: [number, number] = [HOME_EE[0], HOME_EE[1]];
  const block: [number, number] = [BLOCK_START_XY[0], BLOCK_START_XY[1]];
  const target: [number, number] = [TARGET_XY[0], TARGET_XY[1]];
  // The aim points are block/target +- AIM_NOISE_M per axis, so an aim point lies at
  // most AIM_NOISE_M * sqrt(2) from its nominal point. A leg's wobble is measured
  // from the leg's OWN straight line (from its start point to its aim point); against
  // the NOMINAL line (home/block/target without noise) the endpoints can add up to
  // AIM_NOISE_M * sqrt(2) of lateral offset.
  const AIM_RADIUS = AIM_NOISE_M * Math.SQRT2;
  const EPS = 1e-12;

  function legEnds(plan: { leg1: XyPath; leg2: XyPath }): { grasp: [number, number]; release: [number, number] } {
    const n1 = plan.leg1.length;
    const n2 = plan.leg2.length;
    return {
      grasp: [plan.leg1[n1 - 2]!, plan.leg1[n1 - 1]!],
      release: [plan.leg2[n2 - 2]!, plan.leg2[n2 - 1]!],
    };
  }

  it("same-route wobble: every planned point within WOBBLE_MAX_M = 1 cm of its leg's straight line (and 1 cm + aim noise of the nominal line)", () => {
    expect(WOBBLE_MAX_M).toBe(0.01);
    for (const seed of SEED_LIST) {
      for (const plan of syntheticSetPlans(seed, "same")) {
        const { grasp, release } = legEnds(plan);
        expect(Math.abs(grasp[0] - block[0])).toBeLessThanOrEqual(AIM_NOISE_M + EPS);
        expect(Math.abs(grasp[1] - block[1])).toBeLessThanOrEqual(AIM_NOISE_M + EPS);
        expect(Math.abs(release[0] - target[0])).toBeLessThanOrEqual(AIM_NOISE_M + EPS);
        expect(Math.abs(release[1] - target[1])).toBeLessThanOrEqual(AIM_NOISE_M + EPS);
        const own1 = lateralRange(plan.leg1, home, grasp);
        const own2 = lateralRange(plan.leg2, grasp, release);
        for (const v of [...own1, ...own2]) {
          expect(Math.abs(v)).toBeLessThanOrEqual(WOBBLE_MAX_M + EPS);
          observed.wobbleOwnLineMax = Math.max(observed.wobbleOwnLineMax, Math.abs(v));
        }
        const nom1 = lateralRange(plan.leg1, home, block);
        const nom2 = lateralRange(plan.leg2, block, target);
        for (const v of [...nom1, ...nom2]) expect(Math.abs(v)).toBeLessThanOrEqual(WOBBLE_MAX_M + AIM_RADIUS + EPS);
      }
    }
    // The bound is actually used (not a trivially straight generator).
    expect(observed.wobbleOwnLineMax).toBeGreaterThan(0.5 * WOBBLE_MAX_M);
  });

  it("left/right routes pass at least 5 cm to their side of the straight line on each leg", () => {
    for (const seed of SEED_LIST) {
      for (const plan of syntheticSetPlans(seed, "3left2right")) {
        const { grasp, release } = legEnds(plan);
        const sign = plan.family === "left" ? 1 : -1;
        for (const [leg, from, to, nomFrom, nomTo] of [
          [plan.leg1, home, grasp, home, block],
          [plan.leg2, grasp, release, block, target],
        ] as const) {
          // Against the nominal line (the "straight home-to-block-to-target line" of the brief).
          const [lo, hi] = lateralRange(leg, nomFrom, nomTo);
          const extreme = sign > 0 ? hi : -lo;
          expect(extreme).toBeGreaterThanOrEqual(0.05);
          observed.detourMinAbs = Math.min(observed.detourMinAbs, extreme);
          // Never crosses noticeably to the other side.
          const other = sign > 0 ? -lo : hi;
          expect(other).toBeLessThanOrEqual(WOBBLE_MAX_M + AIM_RADIUS);
          // And against the leg's own line: the documented DETOUR_M minus the wobble.
          const [olo, ohi] = lateralRange(leg, from, to);
          expect(sign > 0 ? ohi : -olo).toBeGreaterThanOrEqual(DETOUR_M - WOBBLE_MAX_M - EPS);
        }
      }
    }
  });

  it("speed varies within +-30% of nominal per leg, with pauses of 5..25 ticks and a start delay of 0..25 ticks", () => {
    expect(SPEED_JITTER).toBe(0.3);
    let pausedLegs = 0;
    let legs = 0;
    let delays = 0;
    for (const seed of SEED_LIST) {
      for (const kind of ["same", "3left2right"] as const) {
        for (const plan of syntheticSetPlans(seed, kind)) {
          expect(Number.isInteger(plan.startDelay)).toBe(true);
          expect(plan.startDelay).toBeGreaterThanOrEqual(0);
          expect(plan.startDelay).toBeLessThanOrEqual(MAX_START_DELAY);
          if (plan.startDelay > 0) delays++;
          expect(plan.outsideRegion).toBe(0);
          for (const leg of [plan.leg1, plan.leg2]) {
            legs++;
            for (let i = 0; i + 1 < leg.length; i += 2) expect(inReachRegion(leg[i]!, leg[i + 1]!)).toBe(true);
            const steps = stepLengths(leg);
            // A step never exceeds the leg's speed, which is at most 1.3 x nominal.
            for (const s of steps) expect(s).toBeLessThanOrEqual(SPEED_NOMINAL * (1 + SPEED_JITTER) + 1e-12);
            // The typical (median moving) step is the leg's speed: within [0.7, 1.3] x nominal.
            const moving = steps.filter((s) => s > 0);
            const m = median(moving);
            expect(m).toBeGreaterThanOrEqual(SPEED_NOMINAL * (1 - SPEED_JITTER) * 0.999);
            expect(m).toBeLessThanOrEqual(SPEED_NOMINAL * (1 + SPEED_JITTER) + 1e-12);
            observed.legMedianSpeedMin = Math.min(observed.legMedianSpeedMin, m);
            observed.legMedianSpeedMax = Math.max(observed.legMedianSpeedMax, m);
            const runs = pauseRuns(leg);
            expect(runs.length).toBeLessThanOrEqual(1);
            if (runs.length === 1) {
              pausedLegs++;
              // pauseTicks copies of the pause point are pushed after the point itself
              // was reached by a step, so the run of repeats is pauseTicks or pauseTicks - 1.
              expect(runs[0]!).toBeGreaterThanOrEqual(PAUSE_MIN_TICKS - 1);
              expect(runs[0]!).toBeLessThanOrEqual(PAUSE_MAX_TICKS);
            }
          }
        }
      }
    }
    // The jitter is actually exercised across the sweep (both ends of the band are approached).
    expect(observed.legMedianSpeedMin).toBeLessThan(SPEED_NOMINAL * 0.8);
    expect(observed.legMedianSpeedMax).toBeGreaterThan(SPEED_NOMINAL * 1.2);
    expect(pausedLegs).toBeGreaterThan(legs / 4);
    expect(pausedLegs).toBeLessThan(legs);
    expect(delays).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------

describe("time-warp invariance", () => {
  const GEOMETRY_TOL = 1e-9; // pauses / subdivision / extra in-segment points keep the polyline identical
  const DROP_TOL = 0.001; // dropping every second point replaces 2-step arcs with chords

  function warpSet(set: Paths[], warp: (p: XyPath, i: number) => XyPath): Paths[] {
    return set.map(([a, b], i) => [warp(a, 2 * i), warp(b, 2 * i + 1)]);
  }

  function compare(base: DivergenceReportExt, warped: DivergenceReportExt, tol: number): void {
    expect(warped.pairs.map((p) => p.divergent)).toEqual(base.pairs.map((p) => p.divergent));
    expect(warped.divergentPairs).toBe(base.divergentPairs);
    expect(warped.largestConsistentGroup).toEqual(base.largestConsistentGroup);
    for (let k = 0; k < base.pairs.length; k++) {
      expect(Math.abs(warped.pairs[k]!.distance! - base.pairs[k]!.distance!)).toBeLessThanOrEqual(tol);
    }
  }

  it("kinematic sets: inserted pauses, 3x subdivision, non-uniform resampling and every-second-point drop keep the flags", () => {
    let maxGeomDelta = 0;
    let maxDropDelta = 0;
    for (const seed of [0, 3, 11, 19, 27, 42]) {
      for (const kind of ["same", "3left2right"] as const) {
        const set = kinematicSet(seed, kind);
        const base = divergenceReportFromPaths(set);
        const rand = mulberry32(1000 + seed);
        const warps: [string, (p: XyPath, i: number) => XyPath, number][] = [
          ["pauses", (p) => insertPauses(p, rand), GEOMETRY_TOL],
          ["subdivide3", (p) => subdivide(p, 3), GEOMETRY_TOL],
          ["nonUniform", (p) => nonUniformResample(p, rand), GEOMETRY_TOL],
          // Mixed: different demos warped differently (some slow, some fast, some paused).
          ["mixed", (p, i) => (i % 3 === 0 ? subdivide(insertPauses(p, rand), 2) : i % 3 === 1 ? nonUniformResample(p, rand) : p), GEOMETRY_TOL],
          ["dropEverySecond", (p) => dropEverySecond(p), DROP_TOL],
        ];
        for (const [name, warp, tol] of warps) {
          const warped = divergenceReportFromPaths(warpSet(set, warp));
          compare(base, warped, tol);
          for (let k = 0; k < base.pairs.length; k++) {
            const d = Math.abs(warped.pairs[k]!.distance! - base.pairs[k]!.distance!);
            if (name === "dropEverySecond") maxDropDelta = Math.max(maxDropDelta, d);
            else maxGeomDelta = Math.max(maxGeomDelta, d);
          }
        }
      }
    }
    console.info(`[qa-b time-warp] max |delta distance|: geometry-preserving ${maxGeomDelta}, drop-every-second ${maxDropDelta}`);
  });

  it("phaseDistance of a path and its time-warped copy is ~0 (well under the threshold)", () => {
    const [a] = kinematicSet(5, "same")[0]!;
    const rand = mulberry32(77);
    for (const w of [insertPauses(a, rand), subdivide(a, 3), nonUniformResample(a, rand)]) {
      expect(phaseDistance(a, w)).toBeLessThanOrEqual(GEOMETRY_TOL);
    }
    expect(phaseDistance(a, dropEverySecond(a))).toBeLessThan(DROP_TOL);
  });
});

// ---------------------------------------------------------------------------

describe("building blocks and documented edge cases", () => {
  it("resampleByArcLength keeps the endpoints, spaces points equally, and collapses a zero-length path", () => {
    const p = Float64Array.from([0, 0, 0.1, 0, 0.1, 0, 0.1, 0.2]);
    const r = resampleByArcLength(p, 7);
    expect(r.length).toBe(14);
    expect([r[0], r[1]]).toEqual([0, 0]);
    expect([r[12], r[13]]).toEqual([0.1, 0.2]);
    const steps = stepLengths(r);
    for (const s of steps) expect(s).toBeCloseTo(0.05, 12);
    const still = resampleByArcLength(Float64Array.from([0.2, 0.1, 0.2, 0.1]), 5);
    expect(Array.from(still)).toEqual([0.2, 0.1, 0.2, 0.1, 0.2, 0.1, 0.2, 0.1, 0.2, 0.1]);
    expect(() => resampleByArcLength(new Float64Array(0), 5)).toThrow();
    expect(() => resampleByArcLength(p, 1)).toThrow();
  });

  it("discreteFrechet: 0 for identical paths, the offset for a parallel shift, symmetric", () => {
    const a = resampleByArcLength(Float64Array.from([0, 0, 0.1, 0]), 20);
    const b = resampleByArcLength(Float64Array.from([0, 0.02, 0.1, 0.02]), 20);
    expect(discreteFrechet(a, a)).toBe(0);
    expect(discreteFrechet(a, b)).toBeCloseTo(0.02, 12);
    expect(discreteFrechet(b, a)).toBe(discreteFrechet(a, b));
    // Reversed direction is a different route: distance = the path length.
    const rev = resampleByArcLength(Float64Array.from([0.1, 0, 0, 0]), 20);
    expect(discreteFrechet(a, rev)).toBeCloseTo(0.1, 12);
  });

  it("a demo that never closes the gripper has no phases: its pairs are distance null, divergent true", () => {
    const [p0, p1] = kinematicSet(1, "same")[0]!;
    const report = divergenceReportFromPaths([
      [p0, p1],
      [p0, p1],
      [null, null],
    ]);
    expect(report.pairs.map((p) => [p.a, p.b, p.distance, p.divergent])).toEqual([
      [0, 1, 0, false],
      [0, 2, null, true],
      [1, 2, null, true],
    ]);
    expect(report.largestConsistentGroup).toEqual([0, 1]);
    expect(report.demosOutsideLargestGroup).toBe(1);

    // The same through RecordedDemo: gripper action column always 0.
    const neverClose: RecordedDemo = {
      actions: [
        [0.001, 0, 0],
        [0.001, 0, 0],
        [0, 0, 0],
      ],
      states: [0, 1, 2].map((k) => [0.25 + 0.001 * k, 0, 0.1, 0, 0.21, 0, 0.065, 0.28, 0.04]),
      finalStateHash: "0000000000000000",
      endReason: "finish",
    };
    expect(neverClose.states[0]!.length).toBe(STATE_SIZE);
    expect(demoPhasePaths(neverClose)).toEqual([null, null]);
    // Closes but never reopens: approach phase only, no carry phase.
    const neverOpen: RecordedDemo = {
      ...neverClose,
      actions: [
        [0.001, 0, 0],
        [0, 0, 1],
        [0, 0, 1],
      ],
    };
    const [ap, carry] = demoPhasePaths(neverOpen);
    expect(ap).not.toBeNull();
    expect(Array.from(ap!)).toEqual([0.25, 0, 0.251, 0]);
    expect(carry).toBeNull();
    const r2 = divergenceReport([neverOpen, neverOpen]);
    expect(r2.pairs[0]!.distance).toBeNull();
    expect(r2.pairs[0]!.divergent).toBe(true);
    expect(r2.pairs[0]!.phaseDistances[0]).toBe(0);
    expect(r2.pairs[0]!.phaseDistances[1]).toBeNull();
  });

  it("largestConsistentGroup: lowest indices win ties; edge sizes", () => {
    expect(largestConsistentGroup(0, () => true)).toEqual([]);
    expect(largestConsistentGroup(1, () => false)).toEqual([0]);
    expect(largestConsistentGroup(3, () => false)).toEqual([0]);
    expect(largestConsistentGroup(5, () => true)).toEqual([0, 1, 2, 3, 4]);
    // Two disjoint consistent pairs {0,1} and {2,3}: the lower one wins.
    const pairs = new Set(["0-1", "2-3"]);
    expect(largestConsistentGroup(4, (a, b) => pairs.has(`${a}-${b}`))).toEqual([0, 1]);
    // {1,3} vs {2,4}: lexicographically smallest sorted list wins.
    const pairs2 = new Set(["2-4", "1-3"]);
    expect(largestConsistentGroup(5, (a, b) => pairs2.has(`${a}-${b}`))).toEqual([1, 3]);
    // Triangle {2,3,4} beats pair {0,1} by size.
    const pairs3 = new Set(["0-1", "2-3", "2-4", "3-4"]);
    expect(largestConsistentGroup(5, (a, b) => pairs3.has(`${a}-${b}`))).toEqual([2, 3, 4]);
    expect(() => largestConsistentGroup(21, () => true)).toThrow();
  });

  it("empty and single-demo reports have no pairs and fraction 0", () => {
    const r0 = divergenceReportFromPaths([]);
    expect(Object.is(r0.totalPairs, 0)).toBe(true);
    expect(r0.divergentFraction).toBe(0);
    expect(r0.demosOutsideLargestGroup).toBe(0);
    const r1 = divergenceReportFromPaths([kinematicSet(2, "same")[0]!]);
    expect(r1.totalPairs).toBe(0);
    expect(r1.pairs).toEqual([]);
    expect(r1.largestConsistentGroup).toEqual([0]);
  });
});

// ---------------------------------------------------------------------------

describe("threshold constant matches the docs", () => {
  it("THRESHOLD_M is 0.03 m and src/sim/README.md states it", () => {
    expect(THRESHOLD_M).toBe(0.03);
    const readme = readRepoText("src/sim/README.md");
    expect(readme).toMatch(/`THRESHOLD_M`\s*=\s*0\.03\s*m/);
  });

  const DOC = "docs/spike/task2-mouse-control.md";
  it.runIf(existsSync(repoPath(DOC)))(`${DOC} (when present) states the 0.03 m threshold`, () => {
    const doc = readRepoText(DOC);
    expect(doc).toMatch(/0\.03\s*m|3\s*cm/);
    expect(doc).toMatch(/0\.03/);
  });
});

// ---------------------------------------------------------------------------

describe("simulated demos through the real session (small) and the committed sample files", () => {
  let scene: PrototypeSceneExt | undefined;
  const simulated: Record<SyntheticSetKind, RecordedDemo[][]> = { same: [], "3left2right": [] };
  const SIM_SEEDS = [0, 1];

  beforeAll(async () => {
    const mj = await loadMujoco();
    scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
    for (const kind of ["same", "3left2right"] as const) {
      for (const seed of SIM_SEEDS) {
        const session = createPrototypeSession(scene);
        for (const plan of syntheticSetPlans(seed, kind)) runScriptedDemo(session, plan);
        simulated[kind].push(session.demos().slice());
      }
    }
  }, LOAD_TIMEOUT_MS);

  afterAll(() => {
    scene?.delete();
  });

  it("same-route simulated sets give 0 of 10 divergent pairs", () => {
    expect(simulated.same.length).toBe(SIM_SEEDS.length);
    for (const demos of simulated.same) {
      expect(demos.length).toBe(5);
      const report = divergenceReport(demos);
      expectPairStructure(report, 5);
      for (const p of report.pairs) observed.simSameFamilyMax = Math.max(observed.simSameFamilyMax, p.distance!);
      expect(report.divergentPairs).toBe(0);
      expect(report.demosOutsideLargestGroup).toBe(0);
    }
  });

  it("3-left/2-right simulated sets give 6 of 10 divergent pairs and 2 demos outside the group", () => {
    const side = syntheticSetFamilies("3left2right").map(sideOf);
    for (const demos of simulated["3left2right"]) {
      const report = divergenceReport(demos);
      expectPairStructure(report, 5);
      for (const p of report.pairs) {
        expect(p.divergent).toBe(side[p.a] !== side[p.b]);
        if (side[p.a] !== side[p.b]) observed.simCrossFamilyMin = Math.min(observed.simCrossFamilyMin, p.distance!);
        else observed.simSameFamilyMax = Math.max(observed.simSameFamilyMax, p.distance!);
      }
      expect(report.divergentPairs).toBe(6);
      expect(report.demosOutsideLargestGroup).toBe(2);
      expect(report.largestConsistentGroup).toEqual([0, 1, 2]);
    }
  });

  it("recorded demos with inserted pauses (duplicated rows) give identical flags", () => {
    for (const kind of ["same", "3left2right"] as const) {
      for (const demos of simulated[kind]) {
        const base = divergenceReport(demos);
        const rand = mulberry32(4242);
        const warped = demos.map((d) => demoWithPauses(d, rand, GRIPPER_ACTION_INDEX));
        // The warp really inserted rows.
        expect(warped.reduce((s, d) => s + d.actions.length, 0)).toBeGreaterThan(demos.reduce((s, d) => s + d.actions.length, 0));
        const report = divergenceReport(warped);
        expect(report.pairs.map((p) => p.divergent)).toEqual(base.pairs.map((p) => p.divergent));
        expect(report.largestConsistentGroup).toEqual(base.largestConsistentGroup);
        for (let k = 0; k < base.pairs.length; k++) {
          expect(Math.abs(report.pairs[k]!.distance! - base.pairs[k]!.distance!)).toBeLessThanOrEqual(1e-9);
        }
      }
    }
  });

  it("committed sample files: sample-same gives 0/10; sample-3left2right gives 6/10 with 2 demos outside", () => {
    const same = parseDemoFile(readRepoText(SAMPLE_SAME));
    expect(same.ok).toBe(true);
    if (!same.ok) return;
    expect(same.demos.length).toBe(5);
    const rs = divergenceReport(same.demos);
    expect(rs.divergentPairs).toBe(0);
    expect(rs.divergentFraction).toBe(0);
    expect(rs.demosOutsideLargestGroup).toBe(0);

    const lr = parseDemoFile(readRepoText(SAMPLE_3L2R));
    expect(lr.ok).toBe(true);
    if (!lr.ok) return;
    expect(lr.demos.length).toBe(5);
    const rl = divergenceReport(lr.demos);
    expect(rl.divergentPairs).toBe(6);
    expect(rl.divergentFraction).toBe(0.6);
    expect(rl.demosOutsideLargestGroup).toBe(2);
  });
});
