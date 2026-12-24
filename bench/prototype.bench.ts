/**
 * Spike task 2 measurements: IK reach and smoothness (Q1), vertical
 * behaviour schemes (Q2), Node-side tick cost (part of Q3) and the
 * route-divergence validation (Q4).
 *
 *   npm run bench:proto              # writes bench/results/prototype.json (about a minute)
 *   npm run bench:proto -- --check   # also exits 1 if a gate fails (see GATES below)
 *
 * Q4 also covers the release-spread set kinds ("same-spread",
 * "3left2right-spread": releases spread to 1.8 cm around the target) and a
 * deterministic probe block (grasp retry, re-place corrections, a pair of
 * releases at +-1.8 cm) built through the real session input path.
 *
 * Also writes two seeded 5-demo sample files for the CLI:
 * bench/prototype/sample-same.demos.json and
 * bench/prototype/sample-3left2right.demos.json.
 *
 * Uses the clock (performance.now) and node:*; that is why it lives in
 * bench/, outside the determinism lint scope. Everything it measures is the
 * deterministic src/sim code.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROL_HZ,
  DEFAULT_VERTICAL_SCHEME,
  DETOUR_M,
  GRASP_Z,
  HOVER_Z,
  IK_DAMPING,
  IK_MAX_ITERS,
  IK_ORI_WEIGHT,
  MAX_CTRL_STEP,
  MAX_DEMOS_PER_FILE,
  MAX_DEMO_FILE_BYTES,
  MAX_DEMO_TICKS,
  REACH_ORI_TOL,
  REACH_POS_TOL,
  REGION_CENTER_X,
  REGION_R_MAX,
  REGION_R_MIN,
  REGION_X_MIN,
  REGION_Y_MAX,
  BLOCK_START_XY,
  ENDPOINT_TOLERANCE_M,
  SPREAD_RADIUS_M,
  SPREAD_RELEASE_OFFSETS,
  SUCCESS_RADIUS,
  TARGET_XY,
  THRESHOLD_M,
  VERTICAL_SCHEMES,
  WOBBLE_MAX_M,
  createPrototypeSession,
  divergenceReport,
  divergenceReportFromPaths,
  inReachRegion,
  isSpreadSetKind,
  kinematicPhasePaths,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  replayDemo,
  runScriptedDemo,
  serializeDemoFile,
  syntheticSetFamilies,
  syntheticSetPlans,
  type AnySyntheticSetKind,
  type DivergenceReportExt,
  type MujocoModule,
  type PrototypeSessionExt,
  type RecordedDemo,
  type ScriptedFamily,
  type VerticalScheme,
  type XyPath,
} from "../src/sim/index.js";
import { readPrototypeSceneFiles } from "../src/sim/nodeAssets.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_FILE = "bench/results/prototype.json";
const SAMPLE_DIR = "bench/prototype";

/** Q2: seeded scripted demos per scheme (same seeds for every scheme). */
const Q2_DEMOS = 30;
const Q2_SEED_BASE = 2000;
/** Q4: seeds per synthetic set kind, simulated and kinematic. */
const DIV_SEEDS_SIM = 20;
const DIV_SEEDS_KINEMATIC = 200;
const TICK_PERIOD_US = 1000000 / CONTROL_HZ;

/** Gates for --check. */
const GATES = {
  everyInRegionPointReachable: "every 1 cm grid point inside the clamp region is reachable at GRASP_Z and HOVER_Z",
  tickP95BelowPeriod: `worker-equivalent tick cost p95 < ${TICK_PERIOD_US} us`,
  divergenceValidation: "same and same-spread sets: 0 of 10 pairs divergent for every seed; 3-left/2-right and 3left2right-spread sets: exactly 6 of 10 with 2 demos outside the largest group for every seed (kinematic and simulated); time-warped kinematic sets give identical flags",
  divergenceProbes: "probe sets built through the session: 4 same-route demos plus a grasp-retry demo, plus a re-place demo (released 2.8 cm or 3.5 cm off the target, re-grasped, nudged in): 0 of 10 divergent; two same-route demos released at +-1.8 cm: 0 of 1",
  chosenSchemeSuccess: `the chosen scheme succeeds in at least 90% of the ${Q2_DEMOS} seeded demos`,
  replayDeterminism: "every scripted demo replays to its finalStateHash",
  rateLimit: `no per-tick ctrl change exceeds MAX_CTRL_STEP (${MAX_CTRL_STEP} rad)`,
};

const progress = (msg: string): void => {
  process.stderr.write(`[bench:proto] ${msg}\n`);
};

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}

function stats(values: readonly number[], digits = 6): { n: number; median: number; p95: number; max: number; min: number } {
  const s = [...values].sort((a, b) => a - b);
  const r = (x: number): number => Number(x.toPrecision(digits));
  return { n: s.length, min: r(s[0] ?? NaN), median: r(quantile(s, 0.5)), p95: r(quantile(s, 0.95)), max: r(s[s.length - 1] ?? NaN) };
}

const sig = (x: number, d = 6): number => Number(x.toPrecision(d));
const deg = (oriError: number): number => (Math.acos(Math.max(-1, Math.min(1, 1 - oriError))) * 180) / Math.PI;

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** Wraps a session so every advance() is timed and observed (bench-only; the sim API stays clock-free). */
function instrument(
  session: PrototypeSessionExt,
  onTick: (costUs: number) => void,
): PrototypeSessionExt {
  return new Proxy(session, {
    get(target, prop) {
      if (prop === "advance") {
        return (n: number): void => {
          for (let i = 0; i < n; i++) {
            const t0 = performance.now();
            target.advance(1);
            onTick((performance.now() - t0) * 1000);
          }
        };
      }
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

// ---------------------------------------------------------------------------
// Q1: reachability map and IK cost per solve.

interface MapEntry {
  x: number;
  y: number;
  inRegion: boolean;
  reachable: boolean;
  iterations: number;
  posError: number;
  oriError: number;
  tiltDeg: number;
}

function reachability(mj: MujocoModule, files: Map<string, Uint8Array>) {
  const scene = loadPrototypeScene(mj, files);
  try {
    const home = scene.ctrlTargets();
    const warm = [home[0]!, home[1]!, home[2]!, home[3]!];
    const hashBefore = scene.stateHash();
    const solveUs: number[] = [];
    const maps: { z: number; label: string; points: MapEntry[]; reachable: number; total: number; reachableFraction: number }[] = [];
    const iterations: number[] = [];
    const posErr: number[] = [];
    const oriErr: number[] = [];
    let unreachableInRegion = 0;
    let inRegionCount = 0;
    for (const [label, z] of [
      ["grasp", GRASP_Z],
      ["hover", HOVER_Z],
    ] as const) {
      const points: MapEntry[] = [];
      let reachable = 0;
      for (let iy = 0; iy <= 30; iy++) {
        for (let ix = 0; ix <= 20; ix++) {
          const x = (15 + ix) / 100;
          const y = (-15 + iy) / 100;
          const t0 = performance.now();
          const r = scene.ik.solve([x, y, z], warm);
          solveUs.push((performance.now() - t0) * 1000);
          const ok = r.posError <= REACH_POS_TOL && r.oriError <= REACH_ORI_TOL;
          const inRegion = inReachRegion(x, y);
          if (ok) reachable++;
          if (inRegion) {
            inRegionCount++;
            if (!ok) unreachableInRegion++;
          }
          iterations.push(r.iterations);
          posErr.push(r.posError);
          oriErr.push(r.oriError);
          points.push({
            x,
            y,
            inRegion,
            reachable: ok,
            iterations: r.iterations,
            posError: sig(r.posError, 4),
            oriError: sig(r.oriError, 4),
            tiltDeg: sig(deg(r.oriError), 4),
          });
        }
      }
      maps.push({ z, label, points, reachable, total: points.length, reachableFraction: sig(reachable / points.length, 4) });
    }
    const hashAfter = scene.stateHash();
    return {
      maps,
      solveUs,
      grid: {
        solves: iterations.length,
        iterations: stats(iterations),
        posErrorM: stats(posErr, 4),
        oriError1MinusCos: stats(oriErr, 4),
        tiltDeg: stats(oriErr.map(deg), 4),
      },
      inRegionGridPoints: inRegionCount,
      unreachableInRegion,
      ikDoesNotMutateState: hashBefore === hashAfter,
      stateHash: hashBefore,
    };
  } finally {
    scene.delete();
  }
}

// ---------------------------------------------------------------------------
// Q2: vertical schemes; Q1 tracking / smoothness; Q3 tick cost.

interface SchemeResult {
  scheme: VerticalScheme;
  demos: number;
  success: number;
  pushed: number;
  dropped: number;
  lifted: number;
  notUpright: number;
  capped: number;
  replayMismatches: number;
  finalTargetDistanceM: ReturnType<typeof stats>;
  ticksPerDemo: ReturnType<typeof stats>;
  maxPushM: number;
  perDemo: { seed: number; family: ScriptedFamily; endReason: string; ticks: number; maxPushM: number; dropped: boolean; finalTargetDistanceM: number }[];
}

function runSchemes(mj: MujocoModule, files: Map<string, Uint8Array>) {
  const results: SchemeResult[] = [];
  const tickCost: Record<string, number[]> = {};
  const ikIters: number[] = [];
  const ikPos: number[] = [];
  const ikOri: number[] = [];
  let maxDq = 0;
  let maxArmDq = 0;
  const armSteps: number[] = [];
  let rateLimitedTicks = 0;
  let trackedTicks = 0;
  let demoMs: number[] = [];
  for (const scheme of VERTICAL_SCHEMES) {
    const scene = loadPrototypeScene(mj, files, { scheme });
    try {
      const costs: number[] = [];
      let prevCtrl: Float64Array | null = null;
      const raw = createPrototypeSession(scene);
      const session = instrument(raw, (us) => {
        costs.push(us);
        const c = scene.ctrlTargets();
        if (prevCtrl !== null && scheme === DEFAULT_VERTICAL_SCHEME) {
          for (let i = 0; i < c.length; i++) {
            const d = Math.abs(c[i]! - prevCtrl[i]!);
            maxDq = Math.max(maxDq, d);
            if (i < 4) {
              maxArmDq = Math.max(maxArmDq, d);
              armSteps.push(d);
            }
            if (d >= MAX_CTRL_STEP) rateLimitedTicks++;
          }
          trackedTicks++;
          const ik = scene.lastIk();
          if (ik !== null) {
            ikIters.push(ik.iterations);
            ikPos.push(ik.posError);
            ikOri.push(ik.oriError);
          }
        }
        prevCtrl = c;
      });
      const r: SchemeResult = {
        scheme,
        demos: 0,
        success: 0,
        pushed: 0,
        dropped: 0,
        lifted: 0,
        notUpright: 0,
        capped: 0,
        replayMismatches: 0,
        finalTargetDistanceM: stats([]),
        ticksPerDemo: stats([]),
        maxPushM: 0,
        perDemo: [],
      };
      const dist: number[] = [];
      const ticks: number[] = [];
      for (let i = 0; i < Q2_DEMOS; i++) {
        const family = (["same", "left", "right"] as const)[i % 3]!;
        const seed = Q2_SEED_BASE + i;
        const plan = planScriptedDemo(seed, family);
        prevCtrl = null;
        const t0 = performance.now();
        const run = runScriptedDemo(session, plan);
        if (scheme === DEFAULT_VERTICAL_SCHEME) demoMs.push(performance.now() - t0);
        const replayed = replayDemo(scene, run.demo);
        if (replayed !== run.demo.finalStateHash) r.replayMismatches++;
        raw.undoDemo();
        r.demos++;
        if (run.demo.endReason === "success") r.success++;
        if (run.demo.endReason === "cap") r.capped++;
        if (run.pushed) r.pushed++;
        if (run.dropped) r.dropped++;
        if (run.lifted) r.lifted++;
        if (!run.finalUpright) r.notUpright++;
        r.maxPushM = Math.max(r.maxPushM, run.maxPushM);
        dist.push(run.finalTargetDistanceM);
        ticks.push(run.demo.actions.length);
        r.perDemo.push({
          seed,
          family,
          endReason: run.demo.endReason,
          ticks: run.demo.actions.length,
          maxPushM: sig(run.maxPushM, 4),
          dropped: run.dropped,
          finalTargetDistanceM: sig(run.finalTargetDistanceM, 4),
        });
      }
      r.finalTargetDistanceM = stats(dist, 4);
      r.ticksPerDemo = stats(ticks);
      r.maxPushM = sig(r.maxPushM, 4);
      results.push(r);
      tickCost[scheme] = costs;
    } finally {
      scene.delete();
    }
  }
  // Decision rule: most successes, then fewest pushes, then fewest drops, then
  // fewest blocks not resting on a face; a remaining tie goes to the scheme
  // listed first in VERTICAL_SCHEMES ("hover-auto": it sets the block down
  // instead of dropping it).
  const ranked = [...results].sort(
    (a, b) =>
      b.success - a.success ||
      a.pushed - b.pushed ||
      a.dropped - b.dropped ||
      a.notUpright - b.notUpright ||
      VERTICAL_SCHEMES.indexOf(a.scheme) - VERTICAL_SCHEMES.indexOf(b.scheme),
  );
  demoMs = demoMs.sort((a, b) => a - b);
  return { results, ranked, tickCost, ikIters, ikPos, ikOri, maxDq, maxArmDq, armSteps, rateLimitedTicks, trackedTicks, demoMs };
}

// ---------------------------------------------------------------------------
// Q4: divergence validation.

/** Time warp of a polyline: every point repeated (pauses) or linearly subdivided (slower) in a fixed pattern. */
function warp(path: XyPath, mode: "pauses" | "slower" | "faster"): XyPath {
  const n = path.length / 2;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = path[2 * i]!;
    const y = path[2 * i + 1]!;
    if (mode === "faster") {
      if (i % 2 === 0 || i === n - 1) out.push(x, y);
      continue;
    }
    out.push(x, y);
    if (mode === "pauses" && i % 7 === 3) for (let k = 0; k < 12; k++) out.push(x, y);
    if (mode === "slower" && i + 1 < n) {
      const nx = path[2 * i + 2]!;
      const ny = path[2 * i + 3]!;
      out.push(x + (nx - x) / 3, y + (ny - y) / 3, x + (2 * (nx - x)) / 3, y + (2 * (ny - y)) / 3);
    }
  }
  return Float64Array.from(out);
}

interface DivRow {
  seed: number;
  divergentPairs: number;
  demosOutsideLargestGroup: number;
  maxSameFamilyDistanceM: number;
  minCrossFamilyDistanceM: number | null;
}

function summarise(seed: number, kind: AnySyntheticSetKind, rep: DivergenceReportExt): DivRow {
  const fam = syntheticSetFamilies(kind);
  let maxSame = 0;
  let minCross: number | null = null;
  for (const p of rep.pairs) {
    const d = p.distance ?? Infinity;
    if (fam[p.a] === fam[p.b]) maxSame = Math.max(maxSame, d);
    else minCross = minCross === null ? d : Math.min(minCross, d);
  }
  return {
    seed,
    divergentPairs: rep.divergentPairs,
    demosOutsideLargestGroup: rep.demosOutsideLargestGroup,
    maxSameFamilyDistanceM: sig(maxSame, 4),
    minCrossFamilyDistanceM: minCross === null ? null : sig(minCross, 4),
  };
}

function divergenceValidation(mj: MujocoModule, files: Map<string, Uint8Array>) {
  const expected: Record<AnySyntheticSetKind, { divergentPairs: number; outside: number }> = {
    same: { divergentPairs: 0, outside: 0 },
    "3left2right": { divergentPairs: 6, outside: 2 },
    "same-spread": { divergentPairs: 0, outside: 0 },
    "3left2right-spread": { divergentPairs: 6, outside: 2 },
  };
  const kinds: AnySyntheticSetKind[] = ["same", "3left2right", "same-spread", "3left2right-spread"];
  // Kinematic (no physics): many seeds, plus time-warped copies.
  const kinematic: Record<string, unknown> = {};
  let kinematicPass = true;
  let warpPass = true;
  const planUs: number[] = [];
  for (const kind of kinds) {
    const rows: DivRow[] = [];
    let outsideRegionPoints = 0;
    for (let seed = 0; seed < DIV_SEEDS_KINEMATIC; seed++) {
      const t0 = performance.now();
      const plans = syntheticSetPlans(seed, kind);
      planUs.push(((performance.now() - t0) * 1000) / plans.length);
      for (const p of plans) outsideRegionPoints += p.outsideRegion;
      const paths = plans.map((p) => kinematicPhasePaths(p));
      const rep = divergenceReportFromPaths(paths);
      const row = summarise(seed, kind, rep);
      rows.push(row);
      if (row.divergentPairs !== expected[kind].divergentPairs || row.demosOutsideLargestGroup !== expected[kind].outside) kinematicPass = false;
      for (const mode of ["pauses", "slower", "faster"] as const) {
        const warped = paths.map((ph, i) => (i % 2 === 0 ? ([warp(ph[0], mode), warp(ph[1], mode)] as const) : ph));
        const w = divergenceReportFromPaths(warped);
        const same = w.pairs.every((p, i) => p.divergent === rep.pairs[i]!.divergent) && w.demosOutsideLargestGroup === rep.demosOutsideLargestGroup;
        if (!same) warpPass = false;
      }
    }
    const allMaxSame = Math.max(...rows.map((r) => r.maxSameFamilyDistanceM));
    const cross = rows.map((r) => r.minCrossFamilyDistanceM).filter((v): v is number => v !== null);
    kinematic[kind] = {
      seeds: DIV_SEEDS_KINEMATIC,
      releaseSpread: isSpreadSetKind(kind),
      expectedDivergentPairs: expected[kind].divergentPairs,
      expectedDemosOutsideLargestGroup: expected[kind].outside,
      divergentPairsHistogram: histogram(rows.map((r) => r.divergentPairs)),
      seedsMatchingExpected: rows.filter((r) => r.divergentPairs === expected[kind].divergentPairs && r.demosOutsideLargestGroup === expected[kind].outside).length,
      maxSameFamilyDistanceM: sig(allMaxSame, 4),
      minCrossFamilyDistanceM: cross.length > 0 ? sig(Math.min(...cross), 4) : null,
      plannedPointsOutsideRegion: outsideRegionPoints,
    };
  }
  // Simulated: every demo through the real session, scene and physics.
  const scene = loadPrototypeScene(mj, files);
  const simulated: Record<string, unknown> = {};
  let simulatedPass = true;
  const samples: Record<string, string> = {};
  try {
    const session = createPrototypeSession(scene);
    for (const kind of kinds) {
      const rows: DivRow[] = [];
      let successes = 0;
      const finalDist: number[] = [];
      for (let seed = 0; seed < DIV_SEEDS_SIM; seed++) {
        while (session.demoCount > 0) session.undoDemo();
        for (const plan of syntheticSetPlans(seed, kind)) {
          const run = runScriptedDemo(session, plan);
          if (run.demo.endReason === "success") successes++;
          finalDist.push(run.finalTargetDistanceM);
        }
        const rep = session.divergenceReport();
        // Committed CLI samples: the original kinds only (the file names and contents stay as before).
        if (seed === 0 && !isSpreadSetKind(kind)) samples[kind] = session.exportDemos();
        const row = summarise(seed, kind, rep);
        rows.push(row);
        if (row.divergentPairs !== expected[kind].divergentPairs || row.demosOutsideLargestGroup !== expected[kind].outside) simulatedPass = false;
      }
      const cross = rows.map((r) => r.minCrossFamilyDistanceM).filter((v): v is number => v !== null);
      simulated[kind] = {
        seeds: DIV_SEEDS_SIM,
        demos: DIV_SEEDS_SIM * 5,
        releaseSpread: isSpreadSetKind(kind),
        successfulDemos: successes,
        finalBlockToTargetM: stats(finalDist, 4),
        divergentPairsHistogram: histogram(rows.map((r) => r.divergentPairs)),
        expectedDivergentPairs: expected[kind].divergentPairs,
        expectedDemosOutsideLargestGroup: expected[kind].outside,
        seedsMatchingExpected: rows.filter((r) => r.divergentPairs === expected[kind].divergentPairs && r.demosOutsideLargestGroup === expected[kind].outside).length,
        maxSameFamilyDistanceM: sig(Math.max(...rows.map((r) => r.maxSameFamilyDistanceM)), 4),
        minCrossFamilyDistanceM: cross.length > 0 ? sig(Math.min(...cross), 4) : null,
        perSeed: rows,
      };
    }
    while (session.demoCount > 0) session.undoDemo();
  } finally {
    scene.delete();
  }
  return {
    pass: kinematicPass && simulatedPass && warpPass,
    kinematicPass,
    simulatedPass,
    timeWarpPass: warpPass,
    kinematic,
    simulated,
    samples,
    planUs,
  };
}

/** Count of each value, keys in ascending numeric order. */
function histogram(values: readonly number[]): Record<string, number> {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort((a, b) => a[0] - b[0]).map(([k, n]) => [String(k), n]));
}

// ---------------------------------------------------------------------------
// Q4 probes: grasp retry, re-place corrections and release spread, built
// deterministically through the real session input path (fix round 2;
// equivalents of Code Review's cr2-a probe files, so the committed JSON does
// not depend on files outside the repo).

/** Same-route demos the probe sets are built around (seeds as in Code Review's probes and QA's retry test). */
const PROBE_BASE_SEEDS = [500, 501, 502, 503];

interface ProbeResult {
  name: string;
  description: string;
  demos: number;
  endReasons: string[];
  gripperTransitions: number[];
  expectedDivergentPairs: number | null;
  divergentPairs: number;
  totalPairs: number;
  demosOutsideLargestGroup: number;
  demosWithMissingPhase: number;
  maxDistanceM: number | null;
  distancesM: (number | null)[];
  pass: boolean | null;
}

function divergenceProbes(mj: MujocoModule, files: Map<string, Uint8Array>) {
  const scene = loadPrototypeScene(mj, files);
  const results: ProbeResult[] = [];
  const notes: string[] = [];
  try {
    const s = createPrototypeSession(scene);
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
    const last = (): RecordedDemo => s.demos()[s.demoCount - 1]!;
    const end = (): RecordedDemo => {
      tick(150);
      if (s.recording) s.finishDemo();
      return last();
    };
    const B = BLOCK_START_XY;
    const T = TARGET_XY;
    const base = PROBE_BASE_SEEDS.map((seed) => runScriptedDemo(s, planScriptedDemo(seed, "same")).demo);
    const retry = (): RecordedDemo => {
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
    };
    /** First release at (rx, ry), off the target; re-grasp the block where it lies; carry it to the target centre. */
    const replace = (rx: number, ry: number, label: string): RecordedDemo => {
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
      const b = scene.blockPosition();
      notes.push(`${label}: first release left the block ${sig(Math.hypot(b[0]! - T[0], b[1]! - T[1]), 4)} m from the target centre (${s.recording ? "demo still recording" : `demo ended: ${String(s.lastEndReason)}`})`);
      moveTo(b[0]!, b[1]!);
      tick(5);
      click();
      tick(10);
      moveTo(T[0], T[1]);
      tick(5);
      click();
      return end();
    };
    /** One same-route demo released at the target + (dx, dy). */
    const offsetRelease = (dx: number, dy: number): RecordedDemo => {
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
    };
    // Unit vector of the straight block -> target line ("short" = back along it).
    const lx = T[0] - B[0];
    const ly = T[1] - B[1];
    const ll = Math.sqrt(lx * lx + ly * ly);
    const record = (name: string, description: string, demos: RecordedDemo[], expectedDivergentPairs: number | null): void => {
      const rep = divergenceReport(demos);
      const ds = rep.pairs.map((p) => (p.distance === null ? null : sig(p.distance, 4)));
      const finite = rep.pairs.map((p) => p.distance).filter((d): d is number => d !== null);
      results.push({
        name,
        description,
        demos: demos.length,
        endReasons: demos.map((d) => d.endReason),
        gripperTransitions: demos.map((d) => d.actions.filter((a, k) => k > 0 && a[2] !== d.actions[k - 1]![2]).length),
        expectedDivergentPairs,
        divergentPairs: rep.divergentPairs,
        totalPairs: rep.totalPairs,
        demosOutsideLargestGroup: rep.demosOutsideLargestGroup,
        demosWithMissingPhase: rep.demosWithMissingPhase,
        maxDistanceM: finite.length === rep.pairs.length && finite.length > 0 ? sig(Math.max(...finite), 4) : null,
        distancesM: ds,
        pass: expectedDivergentPairs === null ? null : rep.divergentPairs === expectedDivergentPairs,
      });
    };
    record("grasp-retry", "4 same-route demos (seeds 500-503) + 1 demo that closes, opens and closes again at the block, then carries and releases at the target", [...base, retry()], 0);
    record(
      "re-place-2.8cm-short",
      "4 same-route demos + 1 demo released 2.8 cm short of the target along the block-to-target line, re-grasped where the block lies and nudged to the target",
      [...base, replace(T[0] - (0.028 * lx) / ll, T[1] - (0.028 * ly) / ll, "re-place-2.8cm-short")],
      0,
    );
    record(
      "re-place-2.8cm-y",
      "4 same-route demos + 1 demo released at target + (0, -0.028) m, re-grasped and nudged to the target",
      [...base, replace(T[0], T[1] - 0.028, "re-place-2.8cm-y")],
      0,
    );
    record(
      "re-place-3.5cm-y",
      "4 same-route demos + 1 demo released at target + (0, -0.035) m (the layout of Code Review's cr2-a/replace-set), re-grasped and nudged to the target",
      [...base, replace(T[0], T[1] - 0.035, "re-place-3.5cm-y")],
      0,
    );
    record(
      "release-pair-pm1.8cm",
      "2 same-route demos released at target + (0, +0.018) and target + (0, -0.018) m (Code Review's cr2-a/offset-pair layout)",
      [offsetRelease(0, 0.018), offsetRelease(0, -0.018)],
      0,
    );
    while (s.demoCount > 0) s.undoDemo();
  } finally {
    scene.delete();
  }
  return { pass: results.every((r) => r.pass !== false), sets: results, notes };
}

// ---------------------------------------------------------------------------
// Demo file worst case.

function demoFileWorstCase() {
  const longest = -9.999999;
  const states = Array.from({ length: MAX_DEMO_TICKS }, () => [longest, longest, longest, 1, longest, longest, longest, longest, longest]);
  const actions = Array.from({ length: MAX_DEMO_TICKS }, () => [-0.004999, -0.004999, 1]);
  const demo: RecordedDemo = { actions, states, finalStateHash: "0123456789abcdef", endReason: "cap" };
  const demos = Array.from({ length: MAX_DEMOS_PER_FILE }, () => demo);
  const text = serializeDemoFile(demos, DEFAULT_VERTICAL_SCHEME);
  const t0 = performance.now();
  const parsed = parseDemoFile(text);
  const parseMs = performance.now() - t0;
  const again = parsed.ok ? serializeDemoFile(parsed.demos, parsed.scheme) : "";
  return {
    demos: MAX_DEMOS_PER_FILE,
    ticksPerDemo: MAX_DEMO_TICKS,
    bytes: text.length,
    limitBytes: MAX_DEMO_FILE_BYTES,
    withinLimit: text.length <= MAX_DEMO_FILE_BYTES,
    parsesOk: parsed.ok,
    parseMs: sig(parseMs, 3),
    roundTripByteIdentical: again === text,
  };
}

// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--check");
  if (unknown.length > 0) {
    console.error(`unknown argument(s): ${unknown.join(" ")} (known: --check)`);
    return 2;
  }
  const check = args.includes("--check");
  const req = createRequire(import.meta.url);
  const mujocoPkg = JSON.parse(readFileSync(join(dirname(req.resolve("@mujoco/mujoco")), "package.json"), "utf8")) as { version: string };
  const porcelain = git(["status", "--porcelain"]);
  const env = {
    node: process.version,
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    osVersion: os.version(),
    cpu: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    date: new Date().toISOString(),
    commit: git(["rev-parse", "HEAD"]),
    dirty: porcelain === null ? null : porcelain.length > 0,
    mujocoVersion: mujocoPkg.version,
    v8: process.versions.v8,
    bench: "bench/prototype.bench.ts",
    command: `npm run bench:proto${args.length > 0 ? ` -- ${args.join(" ")}` : ""}`,
    outFile: OUT_FILE,
  };

  const mj = await loadMujoco();
  const files = readPrototypeSceneFiles();

  progress("Q1: reachability maps (2 x 651 IK solves from home)");
  const reach = reachability(mj, files);
  const solveUs = stats(reach.solveUs, 4);

  progress(`Q2: ${VERTICAL_SCHEMES.length} schemes x ${Q2_DEMOS} seeded scripted demos (with replay)`);
  const q2 = runSchemes(mj, files);
  const chosen = q2.ranked[0]!;

  progress(`Q4: divergence validation (${DIV_SEEDS_KINEMATIC} kinematic seeds, ${DIV_SEEDS_SIM} simulated seeds per kind)`);
  const div = divergenceValidation(mj, files);

  progress("Q4: probe sets (grasp retry, re-place, release spread) through the session");
  const probes = divergenceProbes(mj, files);

  progress("demo file worst case (20 x 3,000 ticks)");
  const worst = demoFileWorstCase();

  // Sample files for the CLI and docs.
  const sampleInfo: Record<string, unknown> = {};
  mkdirSync(resolve(REPO_ROOT, SAMPLE_DIR), { recursive: true });
  for (const [kind, text] of Object.entries(div.samples)) {
    const rel = `${SAMPLE_DIR}/sample-${kind}.demos.json`;
    const parsed = parseDemoFile(text);
    const rep = parsed.ok ? divergenceReport(parsed.demos) : null;
    if (text.length <= 300000) {
      writeFileSync(resolve(REPO_ROOT, rel), text, "utf8");
      sampleInfo[kind] = {
        file: rel,
        seed: 0,
        bytes: text.length,
        divergentPairs: rep?.divergentPairs ?? null,
        demosOutsideLargestGroup: rep?.demosOutsideLargestGroup ?? null,
      };
    } else {
      sampleInfo[kind] = { file: null, skipped: `export is ${text.length} bytes, over the 300,000 B limit for committed samples` };
    }
  }

  const tickAll = q2.tickCost[DEFAULT_VERTICAL_SCHEME] ?? [];
  const tickStats = stats(tickAll, 4);
  const planUs = stats(div.planUs, 4);
  const demoMsStats = stats(q2.demoMs, 4);

  const passed = {
    everyInRegionPointReachable: reach.unreachableInRegion === 0,
    tickP95BelowPeriod: tickStats.p95 < TICK_PERIOD_US,
    divergenceValidation: div.pass,
    divergenceProbes: probes.pass,
    chosenSchemeSuccess: chosen.success >= Math.ceil(0.9 * Q2_DEMOS) && chosen.scheme === DEFAULT_VERTICAL_SCHEME,
    replayDeterminism: q2.results.every((r) => r.replayMismatches === 0),
    rateLimit: q2.maxDq <= MAX_CTRL_STEP,
  };

  const result = {
    env,
    q1: {
      ik: {
        method: "damped least squares on mj_jacSite('gripperframe'): 3 position rows + 2 tilt rows (jacr x, y), 4 joints (pan, lift, elbow, flex); wrist_roll fixed at 0; scratch MjData",
        constants: { IK_MAX_ITERS, IK_DAMPING, IK_ORI_WEIGHT, REACH_POS_TOL, REACH_ORI_TOL, reachTiltToleranceDeg: 15 },
        gridSolvesFromHome: reach.grid,
        trackingSolves: {
          scheme: DEFAULT_VERTICAL_SCHEME,
          solves: q2.ikIters.length,
          iterations: stats(q2.ikIters),
          posErrorM: stats(q2.ikPos, 4),
          oriError1MinusCos: stats(q2.ikOri, 4),
          tiltDeg: stats(q2.ikOri.map(deg), 4),
        },
        costPerSolveUs: { source: "grid solves from the home warm start (worst case: far targets)", ...solveUs },
        ikDoesNotMutateState: reach.ikDoesNotMutateState,
      },
      reachability: {
        gridSpacingM: 0.01,
        gridX: [0.15, 0.35],
        gridY: [-0.15, 0.15],
        reachableRule: `posError <= ${REACH_POS_TOL} m and 1 - cos(tilt) <= ${REACH_ORI_TOL} (15 degrees), solved from the home joint targets`,
        heights: reach.maps.map((m) => ({ label: m.label, z: m.z, reachable: m.reachable, total: m.total, reachableFraction: m.reachableFraction })),
        clampRegion: {
          shape: "annulus sector around the pan axis: REGION_R_MIN <= |(x - REGION_CENTER_X, y)| <= REGION_R_MAX, x >= REGION_X_MIN, |y| <= REGION_Y_MAX",
          REGION_CENTER_X,
          REGION_R_MIN,
          REGION_R_MAX,
          REGION_X_MIN,
          REGION_Y_MAX,
          gridPointsInRegion: reach.inRegionGridPoints / 2,
          unreachableInRegionPoints: reach.unreachableInRegion,
          everyInRegionPointReachable: reach.unreachableInRegion === 0,
        },
        maps: reach.maps.map((m) => ({ label: m.label, z: m.z, points: m.points })),
      },
      smoothness: {
        scheme: DEFAULT_VERTICAL_SCHEME,
        ticks: q2.trackedTicks,
        maxCtrlStepRad: sig(q2.maxDq, 6),
        rateLimitRad: MAX_CTRL_STEP,
        ctrlChangesAtRateLimit: q2.rateLimitedTicks,
        armJoints: {
          note: "per-tick |change| of the 4 IK joint targets (pan, lift, elbow, flex); the gripper target is excluded",
          maxStepRad: sig(q2.maxArmDq, 6),
          stepRad: stats(q2.armSteps, 4),
        },
      },
    },
    q2: {
      demosPerScheme: Q2_DEMOS,
      seeds: `${Q2_SEED_BASE}..${Q2_SEED_BASE + Q2_DEMOS - 1}, families same/left/right in turn, identical for every scheme`,
      definitions: {
        success: "the demo ended by automatic success detection (block within 2 cm of the target, resting, jaws open)",
        pushed: "block xy moved more than 5 mm from its start before the first close command",
        dropped: "block lifted above z 0.075 and back below z 0.07 while still commanded closed",
        notUpright: "at the end no block axis is within 5 degrees of vertical",
      },
      schemes: q2.results,
      ranking: q2.ranked.map((r) => r.scheme),
      chosen: chosen.scheme,
      decisionRule: "most successes, then fewest pushes, then fewest drops, then fewest blocks not resting on a face; a remaining tie goes to hover-auto (sets the block down rather than dropping it)",
      defaultSchemeInCode: DEFAULT_VERTICAL_SCHEME,
    },
    q3NodeSide: {
      note: "Node-side worker-equivalent cost of one 50 Hz tick (input sampling, state extraction while recording, IK on the scratch data, 4 mj_step, mj_kinematics), timed around session.advance(1) during the Q2 demos of the default scheme. Not a browser number.",
      tickCostUs: tickStats,
      tickPeriodUs: TICK_PERIOD_US,
      p95ShareOfPeriod: sig(tickStats.p95 / TICK_PERIOD_US, 3),
    },
    q4: {
      thresholdM: THRESHOLD_M,
      detourM: DETOUR_M,
      wobbleMaxM: WOBBLE_MAX_M,
      endpointToleranceM: ENDPOINT_TOLERANCE_M,
      successRadiusM: SUCCESS_RADIUS,
      releaseSpread: {
        kinds: ["same-spread", "3left2right-spread"],
        radiusM: SPREAD_RADIUS_M,
        releaseOffsetsM: SPREAD_RELEASE_OFFSETS.map((o) => [o[0], o[1]]),
        note: "same plans (seeds, families, jitter) as the base kind; demo i's release aim moved by releaseOffsetsM[i] after the 3 mm aim noise",
      },
      pass: div.pass,
      kinematicPass: div.kinematicPass,
      simulatedPass: div.simulatedPass,
      timeWarpPass: div.timeWarpPass,
      kinematic: div.kinematic,
      simulated: div.simulated,
      samples: sampleInfo,
      probes,
    },
    costsForQa: {
      simulatedDemoMs: { source: `one scripted demo through the session (${DEFAULT_VERTICAL_SCHEME}), excluding replay`, ...demoMsStats },
      kinematicPlanUs: { source: "planScriptedDemo, per plan", ...planUs },
    },
    demoFile: worst,
    gates: Object.fromEntries(Object.entries(GATES).map(([k, text]) => [k, { rule: text, pass: passed[k as keyof typeof passed] }])),
  };

  // Innermost flat objects (map points, per-seed rows, stats) on one line each.
  const json = JSON.stringify(result, null, 2).replace(/\{\n([^{}[\]]*?)\n\s*\}/g, (_m, inner: string) =>
    "{ " + inner.split("\n").map((l) => l.trim()).join(" ") + " }",
  );
  const target = resolve(REPO_ROOT, OUT_FILE);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, json + "\n", "utf8");
  progress(`wrote ${OUT_FILE}`);
  const summary = {
    reachableFraction: reach.maps.map((m) => `${m.label} z=${m.z}: ${m.reachable}/${m.total}`),
    everyInRegionPointReachable: passed.everyInRegionPointReachable,
    ikGridIterations: reach.grid.iterations,
    ikCostPerSolveUs: solveUs,
    tickCostUs: tickStats,
    maxCtrlStepRad: sig(q2.maxDq, 6),
    q2: q2.results.map((r) => `${r.scheme}: success ${r.success}/${r.demos}, pushed ${r.pushed}, dropped ${r.dropped}, notUpright ${r.notUpright}`),
    chosen: chosen.scheme,
    q4: {
      pass: div.pass,
      kinematic: div.kinematicPass,
      simulated: div.simulatedPass,
      timeWarp: div.timeWarpPass,
      simulatedSuccess: Object.fromEntries(Object.entries(div.simulated).map(([k, v]) => [k, `${(v as { successfulDemos: number }).successfulDemos}/${(v as { demos: number }).demos}`])),
      probes: probes.sets.map((r) => `${r.name}: ${r.divergentPairs}/${r.totalPairs} (expected ${String(r.expectedDivergentPairs)})`),
    },
    simulatedDemoMs: demoMsStats,
    demoFileWorstCaseBytes: worst.bytes,
    gates: passed,
  };
  console.log(JSON.stringify(summary, null, 2));
  const failed = Object.entries(passed).filter(([, ok]) => !ok);
  if (check && failed.length > 0) {
    for (const [k] of failed) console.error(`FAIL: ${GATES[k as keyof typeof GATES]}`);
    return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(2);
  },
);
