/**
 * QA (spike task 2, employee A): IK acceptance criteria, tested against the
 * 'Prototype API' contract in src/sim/README.md.
 *
 * - every grid point bench:proto marks reachable converges to <= 2 mm within
 *   IK_MAX_ITERS (and the committed map is reproduced point for point);
 * - joint targets never leave the joint ranges or ctrlranges, for hostile
 *   targets, hostile warm starts, and at the session level;
 * - the per-tick change of every ctrl target is <= MAX_CTRL_STEP (exact);
 * - repeat runs are bit-identical (same scene and a freshly loaded scene);
 * - IK never changes the live simulation state.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GRASP_Z,
  HOVER_Z,
  IK_JOINTS,
  IK_MAX_ITERS,
  MAX_CTRL_STEP,
  MAX_EE_STEP,
  REACH_ORI_TOL,
  REACH_POS_TOL,
  clampToReachRegion,
  createPrototypeSession,
  inReachRegion,
  loadMujoco,
  loadPrototypeScene,
  readActuatorLimits,
  type MujocoModule,
  type PrototypeSceneExt,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import {
  TIMEOUT_MS,
  compileRawPrototypeModel,
  firstLimitViolation,
  readRawLimits,
  regionViolation,
  repoPath,
  sameBits,
  type RawLimits,
} from "./helpersSim.js";

interface MapPoint {
  x: number;
  y: number;
  inRegion: boolean;
  reachable: boolean;
  iterations: number;
  posError: number;
  oriError: number;
  tiltDeg: number;
}
interface ReachMap {
  label: string;
  z: number;
  points: MapPoint[];
}
interface Reachability {
  heights: { label: string; z: number; reachable: number; total: number }[];
  maps: ReachMap[];
}

const reach = (JSON.parse(readFileSync(repoPath("bench/results/prototype.json"), "utf8")) as { q1: { reachability: Reachability } }).q1
  .reachability;

/**
 * Physical joint positions (qpos) are NOT clamped by the controller: MuJoCo
 * joint limits are soft constraints, so a position actuator driving into a
 * limit (the gripper closing on nothing, wrist_flex held at its +1.65806 limit
 * by keyframe "home") sinks slightly past it. Measured overshoot during
 * development of this file: gripper 0.0239 rad, wrist_flex 0.0042 rad. The
 * TARGETS (ctrl) are checked exactly; positions get this tolerance.
 */
const QPOS_SOFT_LIMIT_TOL = 0.05;

/**
 * The actual end effector lags the commanded point (rate limit + physics), so
 * it is allowed this far outside the clamp region (the commanded xy itself is
 * checked exactly with inReachRegion).
 */
const EE_REGION_TOL = 0.01;

/**
 * clampToReachRegion puts clamped points ON the region boundary; the radial
 * step's rounding can leave them about 1e-17 m outside, where inReachRegion
 * (a closed-set test on r^2) returns false. Measured: r^2 - 0.27^2 = 2.8e-17
 * and r^2 - 0.15^2 = -1.0e-17. Reported as a nit; the commanded xy is checked
 * against this rounding tolerance instead of the strict predicate.
 */
const CLAMP_ROUNDING_TOL = 1e-12;

let mj: MujocoModule;
let files: Map<string, Uint8Array>;
let scene: PrototypeSceneExt;
let raw: RawLimits;

beforeAll(async () => {
  mj = await loadMujoco();
  files = readPrototypeSceneFiles();
  scene = loadPrototypeScene(mj, files);
  const model = compileRawPrototypeModel(mj);
  try {
    raw = readRawLimits(model);
  } finally {
    model.delete();
  }
}, TIMEOUT_MS);

afterAll(() => {
  scene?.delete();
});

function homeWarmStart(s: PrototypeSceneExt): number[] {
  s.reset();
  const c = s.ctrlTargets();
  return [c[0]!, c[1]!, c[2]!, c[3]!];
}

describe("IK converges to <= 2 mm on every bench-reachable grid point", () => {
  it("committed JSON has two 21 x 31 maps at GRASP_Z and HOVER_Z", () => {
    expect(reach.maps.length).toBe(2);
    expect(reach.maps.map((m) => m.z)).toEqual([GRASP_Z, HOVER_Z]);
    for (const m of reach.maps) expect(m.points.length).toBe(21 * 31);
  });

  it(
    "re-solving every grid point from the home warm start reproduces the map; reachable points meet the tolerances",
    () => {
      const warm = homeWarmStart(scene);
      for (let h = 0; h < reach.maps.length; h++) {
        const m = reach.maps[h]!;
        let reachable = 0;
        const failures: string[] = [];
        for (const p of m.points) {
          const r = scene.ik.solve([p.x, p.y, m.z], warm);
          const ok = r.posError <= REACH_POS_TOL && r.oriError <= REACH_ORI_TOL;
          if (ok !== p.reachable || r.iterations !== p.iterations) {
            failures.push(`(${p.x}, ${p.y}, ${m.z}): ok ${ok} vs json ${p.reachable}, iterations ${r.iterations} vs json ${p.iterations}`);
          }
          if (p.reachable) {
            reachable++;
            if (!(r.posError <= 0.002) || !(r.iterations <= IK_MAX_ITERS) || !(r.oriError <= REACH_ORI_TOL) || !r.converged) {
              failures.push(`(${p.x}, ${p.y}, ${m.z}): posError ${r.posError}, oriError ${r.oriError}, iterations ${r.iterations}`);
            }
          }
          if (p.inRegion && !p.reachable) failures.push(`(${p.x}, ${p.y}, ${m.z}): in the clamp region but not reachable`);
          if (p.inRegion !== inReachRegion(p.x, p.y)) failures.push(`(${p.x}, ${p.y}): inRegion differs from inReachRegion`);
        }
        expect(failures).toEqual([]);
        const heights = reach.heights[h]!;
        expect(heights.z).toBe(m.z);
        expect(reachable).toBe(heights.reachable);
        expect(m.points.filter((p) => p.reachable).length).toBe(heights.reachable);
        expect(m.points.filter((p) => p.inRegion).length).toBeGreaterThan(0);
      }
    },
    TIMEOUT_MS,
  );
});

describe("IK joint targets never leave the joint ranges or ctrlranges", () => {
  it("readActuatorLimits equals the intersection of the raw joint range and ctrlrange", () => {
    const model = compileRawPrototypeModel(mj);
    try {
      const { limits } = readActuatorLimits(mj, model);
      for (let i = 0; i < 6; i++) {
        expect(limits.lo[i]).toBe(Math.max(raw.jointLo[i]!, raw.ctrlLo[i]!));
        expect(limits.hi[i]).toBe(Math.min(raw.jointHi[i]!, raw.ctrlHi[i]!));
      }
      expect(Array.from(scene.ik.limits.lo)).toEqual(Array.from(limits.lo));
      expect(Array.from(scene.ik.limits.hi)).toEqual(Array.from(limits.hi));
    } finally {
      model.delete();
    }
  });

  it(
    "hostile targets and hostile warm starts give finite q inside both ranges",
    () => {
      const home = homeWarmStart(scene);
      const corners: [number, number][] = [
        [0.15, -0.15],
        [0.35, -0.15],
        [0.35, 0.15],
        [0.15, 0.15],
      ];
      const targets: number[][] = [
        [5, 5, 5],
        [-1, 0, 0],
        [0, 0, -1],
        [0.0388, 0, 0.3],
        [1e9, -1e9, 0],
        [-1e300, 1e300, 1e300],
        [NaN, 0.2, 0.1],
        [0.2, NaN, 0.1],
        [0.2, 0, NaN],
        [Infinity, 0, 0.1],
        [0.2, -Infinity, 0.1],
        [0.2, 0, Infinity],
        [-Infinity, Infinity, NaN],
        [0, 0, 0],
        [0.0388, 0, 0.05],
      ];
      for (const [x, y] of corners) {
        targets.push([x, y, GRASP_Z], [x, y, HOVER_Z]);
      }
      const span = (i: number): number => scene.ik.limits.hi[i]! - scene.ik.limits.lo[i]!;
      const warmStarts: number[][] = [
        home,
        [NaN, NaN, NaN, NaN],
        [Infinity, -Infinity, NaN, 0],
        [1e9, -1e9, 1e9, -1e9],
        [scene.ik.limits.lo[0]!, scene.ik.limits.lo[1]!, scene.ik.limits.lo[2]!, scene.ik.limits.lo[3]!],
        [scene.ik.limits.hi[0]!, scene.ik.limits.hi[1]!, scene.ik.limits.hi[2]!, scene.ik.limits.hi[3]!],
        [span(0), -span(1), span(2), -span(3)],
      ];
      const failures: string[] = [];
      let solves = 0;
      for (const t of targets) {
        for (const w of warmStarts) {
          const r = scene.ik.solve(t, w);
          solves++;
          if (r.q.length !== IK_JOINTS) failures.push(`q length ${r.q.length}`);
          const bad = firstLimitViolation(r.q, raw, IK_JOINTS);
          if (bad >= 0) failures.push(`target ${t.join(",")} warm ${w.join(",")}: q[${bad}] = ${r.q[bad]}`);
          if (!(Number.isInteger(r.iterations) && r.iterations >= 0 && r.iterations <= IK_MAX_ITERS)) failures.push(`iterations ${r.iterations}`);
          if (Number.isNaN(r.posError) || Number.isNaN(r.oriError)) failures.push(`NaN error for target ${t.join(",")}`);
          const finiteTarget = t.every((v) => Number.isFinite(v));
          if (!finiteTarget) {
            // Documented: a non-finite target returns the clamped warm start, 0 iterations, errors Infinity.
            if (r.iterations !== 0 || r.posError !== Infinity || r.oriError !== Infinity || r.converged) {
              failures.push(`non-finite target ${t.join(",")}: iterations ${r.iterations}, posError ${r.posError}`);
            }
          }
        }
      }
      expect(failures).toEqual([]);
      expect(solves).toBe(targets.length * warmStarts.length);
    },
    TIMEOUT_MS,
  );

  it(
    "session level: ctrl targets inside both ranges after every tick; commanded xy inside the clamp region; recorded |dx|, |dy| <= MAX_EE_STEP",
    () => {
      const session = createPrototypeSession(scene);
      session.startDemo();
      const cursor: [number, number][] = [
        [0.15, -0.15],
        [0.35, 0.15],
        [0.35, -0.15],
        [0.15, 0.15],
        [5, 5],
        [-1, 0],
        [0.0388, 0],
        [1e9, -1e9],
        [NaN, 0.1],
        [0.2, Infinity],
        [0.21, 0],
        [-Infinity, -Infinity],
        [0.28, 0.04],
      ];
      const failures: string[] = [];
      let maxQposOver = 0;
      let maxEeOut = 0;
      const ticks = 400;
      for (let k = 0; k < ticks; k++) {
        if (k % 15 === 0) {
          const c = cursor[(k / 15) % cursor.length]!;
          session.setCursorTarget(c[0], c[1]);
        }
        if (k % 37 === 0) session.toggleGripper();
        session.advance(1);
        const ctrl = scene.ctrlTargets();
        const bad = firstLimitViolation(ctrl, raw, 6);
        if (bad >= 0) failures.push(`tick ${k}: ctrl[${bad}] = ${ctrl[bad]}`);
        const q = scene.jointPositions();
        for (let i = 0; i < 6; i++) {
          if (!Number.isFinite(q[i]!)) failures.push(`tick ${k}: qpos[${i}] not finite`);
          const lo = Math.max(raw.jointLo[i]!, raw.ctrlLo[i]!);
          const hi = Math.min(raw.jointHi[i]!, raw.ctrlHi[i]!);
          maxQposOver = Math.max(maxQposOver, lo - q[i]!, q[i]! - hi);
        }
        const cmd = scene.commandedPosition();
        if (!inReachRegion(cmd[0]!, cmd[1]!)) {
          if (regionViolation(cmd[0]!, cmd[1]!) > CLAMP_ROUNDING_TOL) failures.push(`tick ${k}: commanded (${cmd[0]}, ${cmd[1]}) outside the region`);
        }
        const ct = session.commandedTarget();
        if (regionViolation(ct[0]!, ct[1]!) > CLAMP_ROUNDING_TOL) failures.push(`tick ${k}: commandedTarget outside the region`);
        const ee = scene.eePosition();
        if (!ee.every((v) => Number.isFinite(v))) failures.push(`tick ${k}: ee not finite`);
        maxEeOut = Math.max(maxEeOut, regionViolation(ee[0]!, ee[1]!));
      }
      expect(failures).toEqual([]);
      expect(maxQposOver).toBeLessThanOrEqual(QPOS_SOFT_LIMIT_TOL);
      expect(maxEeOut).toBeLessThanOrEqual(EE_REGION_TOL);
      expect(session.recording).toBe(true);
      expect(session.finishDemo()).toBe(true);
      const demo = session.demos()[session.demos().length - 1]!;
      expect(demo.actions.length).toBe(ticks);
      for (const a of demo.actions) {
        expect(Math.abs(a[0]!)).toBeLessThanOrEqual(MAX_EE_STEP);
        expect(Math.abs(a[1]!)).toBeLessThanOrEqual(MAX_EE_STEP);
        expect(a[2] === 0 || a[2] === 1).toBe(true);
      }
    },
    TIMEOUT_MS,
  );
});

describe("cursor clamp: clampToReachRegion output vs inReachRegion", () => {
  const probes: [number, number][] = [
    [5, 5],
    [-1, 0],
    [0.0388, 0],
    [1e9, -1e9],
    [0.35, 0.15],
    [0.35, -0.15],
    [0.15, 0.15],
    [0.4, 0.02],
    [0.1, -0.001],
  ];

  it("clamped points are within 1e-12 m of the region (finite input), fallback for non-finite input", () => {
    const out = new Float64Array(2);
    for (const [x, y] of probes) {
      clampToReachRegion(x, y, out, 0.25, 0);
      expect(regionViolation(out[0]!, out[1]!)).toBeLessThanOrEqual(CLAMP_ROUNDING_TOL);
    }
    clampToReachRegion(NaN, 0.1, out, 0.25, 0.01);
    expect([out[0], out[1]]).toEqual([0.25, 0.01]);
  });

  // DEFECT (nit, reported to the QA lead): src/sim/control.ts clampToReachRegion
  // decides 'outside the annulus' with sqrt(r^2) > REGION_R_MAX, while
  // inReachRegion tests r^2 <= REGION_R_MAX^2. For points whose r^2 exceeds
  // 0.27^2 by about 1 ulp, sqrt rounds to exactly 0.27, the clamp returns the
  // point unchanged, and inReachRegion(clamped) is false (about 1e-17 m outside).
  // Repro: clampToReachRegion(0.28959872407968906, -0.1, out, 0.25, 0) returns the
  // input; inReachRegion of it is false. The session hits this too (commanded
  // xy at tick 72 of the session-level test above). Marked it.fails so npm test
  // stays green; it will start failing (then remove .fails) once fixed.
  it.fails("every clamped point satisfies inReachRegion exactly", () => {
    const out = new Float64Array(2);
    const boundary: [number, number][] = [
      [0.28959872407968906, -0.1],
      [0.28967837690801496, -0.0998],
    ];
    for (const [x, y] of boundary) {
      clampToReachRegion(x, y, out, 0.25, 0);
      expect(inReachRegion(out[0]!, out[1]!)).toBe(true);
    }
  });
});

describe("IK per-tick rate limit: |ctrl(k) - ctrl(k-1)| <= MAX_CTRL_STEP for every actuator", () => {
  function worstCase(s: PrototypeSceneExt, ticks: number): { maxStep: number; violations: string[]; maxAbsAction: number } {
    const session = createPrototypeSession(s);
    session.startDemo();
    const a: [number, number] = [0.16, -0.14];
    const b: [number, number] = [0.3, 0.13];
    let prev = s.ctrlTargets();
    let maxStep = 0;
    const violations: string[] = [];
    for (let k = 0; k < ticks; k++) {
      const c = k % 2 === 0 ? a : b;
      session.setCursorTarget(c[0], c[1]);
      session.toggleGripper();
      if (k % 5 === 0) session.toggleGripper();
      session.advance(1);
      const ctrl = s.ctrlTargets();
      for (let i = 0; i < s.nu; i++) {
        const d = Math.abs(ctrl[i]! - prev[i]!);
        if (d > maxStep) maxStep = d;
        if (!(d <= MAX_CTRL_STEP)) violations.push(`tick ${k} actuator ${i}: |step| ${d}`);
      }
      prev = ctrl;
    }
    let maxAbsAction = 0;
    if (session.recording) session.finishDemo();
    const demo = session.demos()[session.demos().length - 1];
    if (demo !== undefined) {
      for (const row of demo.actions) maxAbsAction = Math.max(maxAbsAction, Math.abs(row[0]!), Math.abs(row[1]!));
    }
    return { maxStep, violations, maxAbsAction };
  }

  it(
    "hover-auto (default scheme): opposite region corners every tick plus toggles every tick",
    () => {
      const r = worstCase(scene, 300);
      expect(r.violations).toEqual([]);
      expect(r.maxStep).toBeLessThanOrEqual(MAX_CTRL_STEP);
      expect(r.maxStep).toBeGreaterThan(0);
      expect(r.maxAbsAction).toBeLessThanOrEqual(MAX_EE_STEP);
    },
    TIMEOUT_MS,
  );

  it(
    "fixed-low (jaws follow every toggle at once): same worst-case input",
    () => {
      const low = loadPrototypeScene(mj, files, { scheme: "fixed-low" });
      try {
        const r = worstCase(low, 200);
        expect(r.violations).toEqual([]);
        expect(r.maxStep).toBeLessThanOrEqual(MAX_CTRL_STEP);
        expect(r.maxAbsAction).toBeLessThanOrEqual(MAX_EE_STEP);
      } finally {
        low.delete();
      }
    },
    TIMEOUT_MS,
  );

  it("raw scene.tick with oversized / non-finite deltas still respects the rate limit and the clamp", () => {
    scene.reset();
    let prev = scene.ctrlTargets();
    const actions: number[][] = [
      [1, 1, 1],
      [-1e9, 1e9, 0],
      [NaN, Infinity, 0.5],
      [0.005, -0.005, 1],
      [-Infinity, NaN, 0],
    ];
    for (let k = 0; k < 150; k++) {
      scene.tick(actions[k % actions.length]!);
      const ctrl = scene.ctrlTargets();
      for (let i = 0; i < scene.nu; i++) expect(Math.abs(ctrl[i]! - prev[i]!)).toBeLessThanOrEqual(MAX_CTRL_STEP);
      expect(firstLimitViolation(ctrl, raw, 6)).toBe(-1);
      const cmd = scene.commandedPosition();
      expect(regionViolation(cmd[0]!, cmd[1]!)).toBeLessThanOrEqual(CLAMP_ROUNDING_TOL);
      prev = ctrl;
    }
  });
});

describe("IK repeat runs are bit-identical", () => {
  function solveSequence(s: PrototypeSceneExt): { q: Float64Array; iters: number[]; pos: number[]; ori: number[] } {
    let warm: ArrayLike<number> = homeWarmStart(s);
    const targets: number[][] = [];
    for (let i = 0; i < 60; i++) {
      // A deterministic sweep through and beyond the table (fixed arithmetic, no Math.sin).
      const u = (i % 12) / 11;
      const v = Math.floor(i / 12) / 4;
      targets.push([0.12 + 0.26 * u, -0.17 + 0.34 * v, i % 2 === 0 ? GRASP_Z : HOVER_Z]);
    }
    targets.push([5, 5, 5], [NaN, 0, 0], [0.0388, 0, 0.3], [0.21, 0, 0.066]);
    const q = new Float64Array(targets.length * IK_JOINTS);
    const iters: number[] = [];
    const pos: number[] = [];
    const ori: number[] = [];
    for (let k = 0; k < targets.length; k++) {
      const r = s.ik.solve(targets[k]!, warm);
      q.set(r.q, k * IK_JOINTS);
      iters.push(r.iterations);
      pos.push(r.posError);
      ori.push(r.oriError);
      warm = r.q; // chained warm starts, as the controller does
    }
    return { q, iters, pos, ori };
  }

  it(
    "same scene twice, and a second freshly loaded scene, give the same bits",
    () => {
      const a = solveSequence(scene);
      const b = solveSequence(scene);
      const other = loadPrototypeScene(mj, files);
      let c: ReturnType<typeof solveSequence>;
      try {
        c = solveSequence(other);
      } finally {
        other.delete();
      }
      for (const x of [b, c]) {
        expect(sameBits(a.q, x.q)).toBe(true);
        expect(x.iters).toEqual(a.iters);
        expect(x.pos.every((v, i) => Object.is(v, a.pos[i]))).toBe(true);
        expect(x.ori.every((v, i) => Object.is(v, a.ori[i]))).toBe(true);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "a session tick sequence repeated after reset() gives identical ctrl targets and lastIk()",
    () => {
      const run = (): { ctrl: Float64Array; hash: string } => {
        scene.reset();
        const all = new Float64Array(120 * 6);
        for (let k = 0; k < 120; k++) {
          scene.tick([k % 3 === 0 ? -0.004 : 0.003, k % 4 === 0 ? 0.005 : -0.002, k === 40 ? 1 : k === 100 ? 0 : scene.gripperClosed() ? 1 : 0]);
          all.set(scene.ctrlTargets(), k * 6);
        }
        return { ctrl: all, hash: scene.stateHash() };
      };
      const r1 = run();
      const r2 = run();
      expect(sameBits(r1.ctrl, r2.ctrl)).toBe(true);
      expect(r2.hash).toBe(r1.hash);
    },
    TIMEOUT_MS,
  );
});

describe("IK does not change the simulation state", () => {
  function snapshot(s: PrototypeSceneExt): { hash: string; ee: Float64Array; q: Float64Array; ctrl: Float64Array; block: Float64Array; cmd: Float64Array } {
    return {
      hash: s.stateHash(),
      ee: s.eePosition(),
      q: s.jointPositions(),
      ctrl: s.ctrlTargets(),
      block: s.blockPosition(),
      cmd: s.commandedPosition(),
    };
  }

  function hostileSolves(s: PrototypeSceneExt, n: number): void {
    const warm = [0.1, 0.2, -0.3, 1.0];
    for (let i = 0; i < n; i++) {
      const k = i % 10;
      const t =
        k === 0
          ? [5, 5, 5]
          : k === 1
            ? [NaN, 0, 0.1]
            : k === 2
              ? [1e9, -1e9, 0]
              : k === 3
                ? [0.0388, 0, 0.3]
                : [0.15 + 0.02 * k, -0.15 + 0.001 * i, i % 2 === 0 ? GRASP_Z : HOVER_Z];
      s.ik.solve(t, i % 7 === 0 ? [NaN, Infinity, -Infinity, NaN] : warm);
      if (i % 50 === 0) s.ik.sitePosition([0.3, -0.2, 0.1, 0.5]);
    }
  }

  it(
    "at home: 250 solves (hostile included) leave stateHash, eePosition, jointPositions, ctrl, block and command unchanged",
    () => {
      scene.reset();
      const before = snapshot(scene);
      hostileSolves(scene, 250);
      const after = snapshot(scene);
      expect(after.hash).toBe(before.hash);
      for (const key of ["ee", "q", "ctrl", "block", "cmd"] as const) expect(sameBits(after[key], before[key])).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    "mid-motion (after 60 ticks with the block in hand pending): 250 solves change nothing, and the next tick is unaffected",
    () => {
      const drive = (): void => {
        scene.reset();
        for (let k = 0; k < 60; k++) scene.tick([-0.004, 0.002, k >= 20 ? 1 : 0]);
      };
      drive();
      const before = snapshot(scene);
      hostileSolves(scene, 250);
      const after = snapshot(scene);
      expect(after.hash).toBe(before.hash);
      for (const key of ["ee", "q", "ctrl", "block", "cmd"] as const) expect(sameBits(after[key], before[key])).toBe(true);
      scene.tick([0.001, 0.001, 1]);
      const withSolves = scene.stateHash();
      drive();
      scene.tick([0.001, 0.001, 1]);
      expect(scene.stateHash()).toBe(withSolves);
    },
    TIMEOUT_MS,
  );
});
