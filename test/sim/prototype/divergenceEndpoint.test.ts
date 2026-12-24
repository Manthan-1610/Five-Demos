import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ENDPOINT_TOLERANCE_M,
  GRIPPER_ACTION_INDEX,
  RESAMPLE_POINTS,
  SPREAD_RADIUS_M,
  SPREAD_RELEASE_OFFSETS,
  SPREAD_SET_KINDS,
  SUCCESS_RADIUS,
  THRESHOLD_M,
  createPrototypeSession,
  discountedPhaseDistance,
  discreteFrechet,
  divergenceReport,
  divergenceReportFromPaths,
  endpointDiscountedFrechet,
  kinematicPhasePaths,
  loadMujoco,
  loadPrototypeScene,
  phaseDistance,
  resampleByArcLength,
  runScriptedDemo,
  syntheticSetFamilies,
  syntheticSetPlans,
  type AnySyntheticSetKind,
  type DivergenceReportExt,
  type PrototypeSceneExt,
  type RecordedDemo,
  type XyPath,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { demoWithPauses, insertPauses, mulberry32, nonUniformResample, subdivide } from "./helpersDivergence.js";
import { TIMEOUT_MS } from "./helpersSim.js";

/**
 * QA round 3 (spike task 2, employee A): the endpoint-discounted Frechet
 * distance (fix round 2) and the opt-in release-spread families.
 *
 * Documented formula (src/sim/divergence.ts, endpointDiscountedFrechet):
 *   d0 = rb[0] - ra[0], d1 = rb[N-1] - ra[N-1]; each capped at
 *   ENDPOINT_TOLERANCE_M (0.04 m); shift_i = (1 - s_i) c0 + s_i c1,
 *   s_i = i / (N - 1); a'_i = ra_i + shift_i / 2, b'_i = rb_i - shift_i / 2;
 *   result = discreteFrechet(a', b').
 * Expected values below come from that formula and the brief (same-route sets
 * 0/10, 3-left/2-right sets 6/10), never from the bench JSON.
 */

const EPS = 1e-12;

/** Measurements for the QA report (printed once). */
const measured: Record<string, unknown> = {};

afterAll(() => {
  console.info(`[qa3-a divergenceEndpoint] ${JSON.stringify(measured)}`);
});

/** A smooth curved path (resampled to RESAMPLE_POINTS) in the table area. */
function curvedPath(): XyPath {
  const raw: number[] = [];
  for (let i = 0; i <= 60; i++) {
    const s = i / 60;
    raw.push(0.2 + 0.08 * s, -0.04 + 0.08 * s + 0.02 * Math.sin(Math.PI * s));
  }
  return resampleByArcLength(Float64Array.from(raw), RESAMPLE_POINTS);
}

function shifted(p: XyPath, dx: number, dy: number): XyPath {
  const out = new Float64Array(p.length);
  for (let i = 0; i < p.length; i += 2) {
    out[i] = p[i]! + dx;
    out[i + 1] = p[i + 1]! + dy;
  }
  return out;
}

/** Straight path from (x0, y0) along unit u for `len` metres, N points, and a lateral profile g(s) along the normal. */
function lateralPair(n: number, len: number, theta: number, g: (s: number) => number): [XyPath, XyPath] {
  const ux = Math.cos(theta);
  const uy = Math.sin(theta);
  const nx = -uy;
  const ny = ux;
  const a = new Float64Array(2 * n);
  const b = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    const s = i / (n - 1);
    a[2 * i] = 0.2 + len * s * ux;
    a[2 * i + 1] = -0.05 + len * s * uy;
    b[2 * i] = a[2 * i]! + g(s) * nx;
    b[2 * i + 1] = a[2 * i + 1]! + g(s) * ny;
  }
  return [a, b];
}

function randomPath(rand: () => number, n: number): XyPath {
  const p = new Float64Array(2 * n);
  let x = 0.15 + rand() * 0.2;
  let y = -0.15 + rand() * 0.3;
  for (let i = 0; i < n; i++) {
    x += (rand() - 0.5) * 0.01;
    y += (rand() - 0.5) * 0.01;
    p[2 * i] = x;
    p[2 * i + 1] = y;
  }
  return p;
}

describe("endpointDiscountedFrechet properties", () => {
  it("identical paths give exactly 0", () => {
    const p = curvedPath();
    expect(Object.is(endpointDiscountedFrechet(p, Float64Array.from(p)), 0)).toBe(true);
    const rand = mulberry32(5);
    for (let t = 0; t < 20; t++) {
      const q = randomPath(rand, 2 + Math.floor(rand() * 120));
      expect(endpointDiscountedFrechet(q, Float64Array.from(q))).toBe(0);
    }
  });

  it("is symmetric bit for bit: f(a, b) === f(b, a) on 300 random path pairs (offsets below and above the cap)", () => {
    const rand = mulberry32(2026);
    for (let t = 0; t < 300; t++) {
      const n = 2 + Math.floor(rand() * 80);
      const a = randomPath(rand, n);
      const b = randomPath(rand, n);
      const ab = endpointDiscountedFrechet(a, b);
      const ba = endpointDiscountedFrechet(b, a);
      expect(Object.is(ab, ba)).toBe(true);
      expect(Number.isFinite(ab)).toBe(true);
      expect(ab).toBeGreaterThanOrEqual(0);
    }
  });

  it("throws on paths of unequal length, fewer than 2 points, or an odd number of coordinates", () => {
    const p2 = Float64Array.from([0, 0, 1, 1]);
    const p3 = Float64Array.from([0, 0, 1, 1, 2, 2]);
    expect(() => endpointDiscountedFrechet(p2, p3)).toThrow(/same N >= 2/);
    expect(() => endpointDiscountedFrechet(p3, p2)).toThrow(/same N >= 2/);
    expect(() => endpointDiscountedFrechet(Float64Array.from([0, 0]), Float64Array.from([1, 1]))).toThrow(/same N >= 2/);
    expect(() => endpointDiscountedFrechet(new Float64Array(0), new Float64Array(0))).toThrow(/same N >= 2/);
    expect(() => endpointDiscountedFrechet(Float64Array.from([0, 0, 1, 1, 2]), Float64Array.from([0, 0, 1, 1, 2]))).toThrow(/same N >= 2/);
  });

  it("documented limitation: a rigid shift of the whole route by |d| <= 0.04 m gives (about) 0, so parallel routes up to 4 cm apart are NOT distinguished", () => {
    const p = curvedPath();
    for (const mag of [0.005, 0.02, 0.03, 0.035, 0.0399, 0.04]) {
      for (let k = 0; k < 8; k++) {
        const ang = (k * Math.PI) / 4;
        const q = shifted(p, mag * Math.cos(ang), mag * Math.sin(ang));
        const d = endpointDiscountedFrechet(p, q);
        expect(d).toBeLessThan(EPS);
        // The plain distance does see the shift.
        expect(Math.abs(discreteFrechet(p, q) - mag)).toBeLessThan(EPS);
      }
    }
    // A 3.5 cm parallel route is above the threshold for plain Frechet but discounted to ~0.
    const q35 = shifted(p, 0, 0.035);
    expect(discreteFrechet(p, q35)).toBeGreaterThan(THRESHOLD_M);
    expect(endpointDiscountedFrechet(p, q35)).toBeLessThan(EPS);
  });

  it("a rigid shift with |d| > 0.04 m counts by its excess: |d| = 0.06 gives 0.02 (and 0.05 -> 0.01, 0.1 -> 0.06)", () => {
    const p = curvedPath();
    for (const mag of [0.05, 0.06, 0.1]) {
      for (let k = 0; k < 8; k++) {
        const ang = (k * Math.PI) / 4 + 0.3;
        const q = shifted(p, mag * Math.cos(ang), mag * Math.sin(ang));
        expect(Math.abs(endpointDiscountedFrechet(p, q) - (mag - ENDPOINT_TOLERANCE_M))).toBeLessThan(EPS);
      }
    }
    // README "Route divergence": a 6 cm parallel shift gives 0.0200 m.
    const q6 = shifted(p, 0, 0.06);
    expect(endpointDiscountedFrechet(p, q6)).toBeCloseTo(0.02, 10);
  });

  it("a 5 cm lateral mid-path detour with equal endpoints is kept in full (= plain Frechet, about 0.0495 m, > THRESHOLD_M)", () => {
    // Raw paths: straight 12 cm leg and the same leg with a 4s(1-s) bump of 5 cm along the normal.
    const straight: number[] = [];
    const detour: number[] = [];
    const L = 0.12;
    for (let i = 0; i <= 200; i++) {
      const s = i / 200;
      straight.push(0.2 + L * s, -0.04);
      detour.push(0.2 + L * s, -0.04 + 0.05 * 4 * s * (1 - s));
    }
    const a = Float64Array.from(straight);
    const b = Float64Array.from(detour);
    const disc = discountedPhaseDistance(a, b);
    const plain = phaseDistance(a, b);
    // Equal endpoints: the offsets are exactly 0, so the discount changes nothing, bit for bit.
    expect(disc).toBe(plain);
    expect(disc).toBeGreaterThan(THRESHOLD_M);
    expect(disc).toBeGreaterThan(0.049);
    expect(disc).toBeLessThanOrEqual(0.05);
    measured.detour5cm = disc;
  });

  it("aligned case (straight path, lateral profile g >= linear endpoint profile, all on one side): discounted <= plain on 500 sampled pairs", () => {
    const rand = mulberry32(99);
    let maxRatio = 0;
    for (let t = 0; t < 500; t++) {
      const g0 = rand() * 0.07;
      const g1 = rand() * 0.07;
      const bump = rand() * 0.06;
      const n = 2 + Math.floor(rand() * 120);
      const [a, b] = lateralPair(n, 0.05 + rand() * 0.15, rand() * 2 * Math.PI, (s) => (1 - s) * g0 + s * g1 + bump * 4 * s * (1 - s));
      const disc = endpointDiscountedFrechet(a, b);
      const plain = discreteFrechet(a, b);
      expect(disc).toBeLessThanOrEqual(plain + EPS);
      if (plain > 0) maxRatio = Math.max(maxRatio, disc / plain);
    }
    measured.alignedMaxRatio = maxRatio;
  });

  it("NOT a general bound (so not asserted in general): a middle deviation opposite to equal endpoint offsets makes the discounted distance LARGER than the plain one", () => {
    // Both endpoints offset +3 cm along the normal, the middle 3 cm to the other side.
    const [a, b] = lateralPair(RESAMPLE_POINTS, 0.15, 0, (s) => 0.03 - 0.24 * s * (1 - s));
    const plain = discreteFrechet(a, b);
    const disc = endpointDiscountedFrechet(a, b);
    expect(plain).toBeCloseTo(0.03, 6);
    expect(disc).toBeGreaterThan(plain);
    expect(disc).toBeGreaterThan(0.059);
    measured.counterexample = { plain, disc };
  });
});

// ---------------------------------------------------------------------------
// Spread families (kinematic, many seeds).

type Paths = [XyPath, XyPath];

function kinematicSet(seed: number, kind: AnySyntheticSetKind): Paths[] {
  return syntheticSetPlans(seed, kind).map((p) => kinematicPhasePaths(p));
}

function expectSetFlags(report: DivergenceReportExt, kind: AnySyntheticSetKind, label: string): void {
  const fam = syntheticSetFamilies(kind);
  expect(report.totalPairs, label).toBe(10);
  for (const p of report.pairs) {
    expect(p.distance, label).not.toBeNull();
    expect(p.divergent, label).toBe(fam[p.a] !== fam[p.b]);
  }
  if (kind === "same" || kind === "same-spread") {
    expect(report.divergentPairs, label).toBe(0);
    expect(report.demosOutsideLargestGroup, label).toBe(0);
    expect(report.largestConsistentGroup, label).toEqual([0, 1, 2, 3, 4]);
  } else {
    expect(report.divergentPairs, label).toBe(6);
    expect(report.divergentFraction, label).toBe(0.6);
    expect(report.demosOutsideLargestGroup, label).toBe(2);
    expect(report.largestConsistentGroup, label).toEqual([0, 1, 2]);
  }
  expect(report.demosWithMissingPhase, label).toBe(0);
}

/** Largest same-family and smallest cross-family pair distance of a report. */
function familyRange(report: DivergenceReportExt, kind: AnySyntheticSetKind, acc: { sameMax: number; crossMin: number }): void {
  const fam = syntheticSetFamilies(kind);
  for (const p of report.pairs) {
    if (fam[p.a] === fam[p.b]) acc.sameMax = Math.max(acc.sameMax, p.distance!);
    else acc.crossMin = Math.min(acc.crossMin, p.distance!);
  }
}

const KIN_SPREAD_SEEDS = 200;
const KIN_DEFAULT_SEEDS = 20;

describe("release-spread families on kinematic paths", () => {
  it("the spread constants: SPREAD_RADIUS_M = 0.9 x SUCCESS_RADIUS; five offsets, each within the radius (+-1e-4 m)", () => {
    expect(SPREAD_RADIUS_M).toBe(0.018);
    expect(Math.abs(SPREAD_RADIUS_M - 0.9 * SUCCESS_RADIUS)).toBeLessThan(1e-15);
    expect(SPREAD_SET_KINDS).toEqual(["same-spread", "3left2right-spread"]);
    expect(SPREAD_RELEASE_OFFSETS.length).toBe(5);
    for (const [x, y] of SPREAD_RELEASE_OFFSETS) expect(Math.abs(Math.hypot(x, y) - SPREAD_RADIUS_M)).toBeLessThan(1e-4);
  });

  it("spread plans are the base plans with only the release moved: identical start delay, leg 1 and delays; leg 2 ends at base end + offset", () => {
    for (let seed = 0; seed < 20; seed++) {
      for (const [kind, baseKind] of [
        ["same-spread", "same"],
        ["3left2right-spread", "3left2right"],
      ] as const) {
        const sp = syntheticSetPlans(seed, kind);
        const bp = syntheticSetPlans(seed, baseKind);
        for (let i = 0; i < 5; i++) {
          const s = sp[i]!;
          const b = bp[i]!;
          expect(s.family).toBe(b.family);
          expect(s.startDelay).toBe(b.startDelay);
          expect(s.closeDelay).toBe(b.closeDelay);
          expect(s.openDelay).toBe(b.openDelay);
          expect(s.settleTicks).toBe(b.settleTicks);
          expect(Array.from(s.leg1)).toEqual(Array.from(b.leg1));
          const [ox, oy] = SPREAD_RELEASE_OFFSETS[i]!;
          const ns = s.leg2.length;
          const nb = b.leg2.length;
          expect(Math.abs(s.leg2[ns - 2]! - (b.leg2[nb - 2]! + ox))).toBeLessThan(1e-15);
          expect(Math.abs(s.leg2[ns - 1]! - (b.leg2[nb - 1]! + oy))).toBeLessThan(1e-15);
        }
      }
    }
  });

  it(`same-spread: 0/10 divergent in every one of ${KIN_SPREAD_SEEDS} seeds; 3left2right-spread: 6/10 with 2 outside (group [0,1,2]) in every seed`, () => {
    const ranges: Record<string, { sameMax: number; crossMin: number; seedsMatching: number }> = {};
    for (const kind of SPREAD_SET_KINDS) {
      const acc = { sameMax: 0, crossMin: Number.POSITIVE_INFINITY };
      let matching = 0;
      for (let seed = 0; seed < KIN_SPREAD_SEEDS; seed++) {
        const report = divergenceReportFromPaths(kinematicSet(seed, kind));
        expectSetFlags(report, kind, `${kind} seed ${seed}`);
        familyRange(report, kind, acc);
        matching++;
      }
      ranges[kind] = { ...acc, seedsMatching: matching };
    }
    measured.kinematicSpread = ranges;
  });

  it(`default families unchanged under the new metric: same 0/10 and 3left2right 6/10 in ${KIN_DEFAULT_SEEDS} seeds`, () => {
    const ranges: Record<string, { sameMax: number; crossMin: number }> = {};
    for (const kind of ["same", "3left2right"] as const) {
      const acc = { sameMax: 0, crossMin: Number.POSITIVE_INFINITY };
      for (let seed = 0; seed < KIN_DEFAULT_SEEDS; seed++) {
        const report = divergenceReportFromPaths(kinematicSet(seed, kind));
        expectSetFlags(report, kind, `${kind} seed ${seed}`);
        familyRange(report, kind, acc);
      }
      ranges[kind] = acc;
    }
    measured.kinematicDefault = ranges;
  });

  it("time-warp invariance under the discount: pauses, 3x subdivision and non-uniform resampling keep flags and distances (1e-9) on spread sets", () => {
    let maxDelta = 0;
    for (const seed of [0, 7, 13, 21, 34, 55]) {
      for (const kind of SPREAD_SET_KINDS) {
        const set = kinematicSet(seed, kind);
        const base = divergenceReportFromPaths(set);
        const rand = mulberry32(700 + seed);
        const warps: ((p: XyPath, i: number) => XyPath)[] = [
          (p) => insertPauses(p, rand),
          (p) => subdivide(p, 3),
          (p) => nonUniformResample(p, rand),
          (p, i) => (i % 3 === 0 ? subdivide(insertPauses(p, rand), 2) : i % 3 === 1 ? nonUniformResample(p, rand) : p),
        ];
        for (const warp of warps) {
          const warped = divergenceReportFromPaths(set.map(([a, b], i) => [warp(a, 2 * i), warp(b, 2 * i + 1)] as Paths));
          expect(warped.pairs.map((p) => p.divergent)).toEqual(base.pairs.map((p) => p.divergent));
          expect(warped.largestConsistentGroup).toEqual(base.largestConsistentGroup);
          for (let k = 0; k < base.pairs.length; k++) {
            const d = Math.abs(warped.pairs[k]!.distance! - base.pairs[k]!.distance!);
            maxDelta = Math.max(maxDelta, d);
            expect(d).toBeLessThanOrEqual(1e-9);
          }
        }
      }
    }
    measured.timeWarpMaxDelta = maxDelta;
  });
});

// ---------------------------------------------------------------------------
// Spread families simulated through the real session (few seeds: time budget).

const SIM_SEEDS = [0, 1, 2, 3, 4];

describe("release-spread families simulated through the real session", () => {
  let scene: PrototypeSceneExt | undefined;
  const sets: Record<string, RecordedDemo[][]> = { "same-spread": [], "3left2right-spread": [] };

  beforeAll(async () => {
    const mj = await loadMujoco();
    scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
    for (const kind of SPREAD_SET_KINDS) {
      for (const seed of SIM_SEEDS) {
        const session = createPrototypeSession(scene);
        sets[kind]!.push(syntheticSetPlans(seed, kind).map((plan) => runScriptedDemo(session, plan).demo));
      }
    }
  }, TIMEOUT_MS);

  afterAll(() => {
    scene?.delete();
  });

  it(`same-spread gives 0/10 and 3left2right-spread gives 6/10 with 2 outside, in every one of ${SIM_SEEDS.length} seeds`, () => {
    const out: Record<string, unknown> = {};
    for (const kind of SPREAD_SET_KINDS) {
      expect(sets[kind]!.length).toBe(SIM_SEEDS.length);
      const acc = { sameMax: 0, crossMin: Number.POSITIVE_INFINITY };
      let success = 0;
      sets[kind]!.forEach((demos, i) => {
        expect(demos.length).toBe(5);
        const report = divergenceReport(demos);
        expectSetFlags(report, kind, `${kind} simulated seed ${SIM_SEEDS[i]}`);
        familyRange(report, kind, acc);
        success += demos.filter((d) => d.endReason === "success").length;
      });
      out[kind] = { ...acc, seedsMatching: SIM_SEEDS.length, successDemos: `${success}/${5 * SIM_SEEDS.length}` };
    }
    measured.simulatedSpread = out;
  });

  it("recorded spread demos with inserted pauses (duplicated rows) give identical flags and distances within 1e-9", () => {
    for (const kind of SPREAD_SET_KINDS) {
      for (const demos of sets[kind]!) {
        const base = divergenceReport(demos);
        const rand = mulberry32(4243);
        const warped = demos.map((d) => demoWithPauses(d, rand, GRIPPER_ACTION_INDEX));
        expect(warped.reduce((s, d) => s + d.actions.length, 0)).toBeGreaterThan(demos.reduce((s, d) => s + d.actions.length, 0));
        const report = divergenceReport(warped);
        expect(report.pairs.map((p) => p.divergent)).toEqual(base.pairs.map((p) => p.divergent));
        for (let k = 0; k < base.pairs.length; k++) {
          expect(Math.abs(report.pairs[k]!.distance! - base.pairs[k]!.distance!)).toBeLessThanOrEqual(1e-9);
        }
      }
    }
  });
});
