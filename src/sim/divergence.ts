/**
 * Spike task 2, Q4: route divergence between demos.
 *
 * Each demo is split into two phases by its gripper ACTION column (a level
 * per tick: 0 = open, 1 = closed), anchored on the LONGEST carry so that a
 * grasp retry (close, open, close again) or a re-place correction (release
 * short of the target, re-grasp, nudge it in) does not move the split:
 *   closed run:  a maximal run of ticks with gripper 1, starting at tick C
 *                (C = 0 or gripper C-1 = 0); it is released at tick R if
 *                gripper R = 0 and R-1 = 1 (a run still closed at the last
 *                tick is never released);
 *   carry run:   the released closed run whose gripperframe xy path over
 *                states C .. R inclusive is the longest (sum of segment
 *                lengths in tick order); runs within CARRY_TIE_M (1 nm)
 *                of the longest count as tied, and the LATEST tied run
 *                wins (the final release, as in the round-2 rule);
 *   phase 0 "approach": states 0 .. C inclusive (home to the grasp);
 *   phase 1 "carry":    states C .. R inclusive (grasp to release).
 * All other closed runs are ignored. A phase is missing if the demo never
 * closes (both phases) or no closed run is ever released (phase 1; the
 * approach then ends at the start of the last closed run). A missing phase
 * gives the pair distance null and divergent = true; the report counts such
 * demos (demosWithMissingPhase).
 *
 * Each phase's gripperframe xy path (state columns ee_x, ee_y) is resampled
 * by arc length to RESAMPLE_POINTS points, so pauses (zero-length segments)
 * and speed changes vanish: the metric is invariant to timing. Two phases
 * are compared with endpointDiscountedFrechet: the start and end offsets
 * between the two resampled paths are each capped at ENDPOINT_TOLERANCE_M,
 * blended linearly along the normalised arc length and split half-and-half
 * between the two paths, then the discrete Frechet distance is taken. So a
 * release spread allowed by the success test does not count, while the
 * lateral route shape (a detour to one side) does. The pair distance is the
 * maximum over the two phases; a pair is divergent when that distance
 * exceeds THRESHOLD_M.
 *
 * Deterministic: sqrt and basic arithmetic only, fixed loop order.
 */
import { GRIPPER_ACTION_INDEX, type RecordedDemo } from "./demo.js";
import type { DivergencePair, DivergenceReport } from "./prototypeApi.js";

/**
 * Divergence threshold, metres: one block width (3 cm). With endpoint
 * offsets discounted up to ENDPOINT_TOLERANCE_M (4 cm), same-route demos
 * from the same block start differ only by their lateral wobble (at most
 * 1 cm each, so at most about 2 cm apart); routes that pass at least 5 cm to
 * one side stay at least about 4 cm from a wobbly straight demo and about
 * 10 cm from the opposite side. Demos from distant block starts can exceed
 * the threshold on the same route. 3 cm sits between the two, and is also
 * the size at which a policy averaging two routes would visibly miss the
 * 3 cm block on a 20 x 30 cm table.
 */
export const THRESHOLD_M = 0.03;
/**
 * Endpoint tolerance, metres: 4 cm = 2 x SUCCESS_RADIUS (0.02 m, control.ts),
 * the largest distance between the release points of two demos that both
 * pass the success test (block within 2 cm of the target). Start and end
 * offsets between two phase paths up to this length are discounted before
 * the Frechet distance; any excess still counts. A literal, not
 * computed from SUCCESS_RADIUS: change the two together.
 */
export const ENDPOINT_TOLERANCE_M = 0.04;
/**
 * Tie window for the carry choice, metres (1 nm). Released closed runs whose
 * xy path length is within this of the longest count as equally long, and
 * the latest of them is the carry, so rounding noise in the summed lengths
 * never decides between two nominally equal runs. Far below any physical
 * difference (a 50 Hz tick at 1 mm/s moves 20 um).
 */
export const CARRY_TIE_M = 1e-9;
/** Points per resampled phase path (spacing = path length / (RESAMPLE_POINTS - 1); about 1.5 mm for a 15 cm phase). */
export const RESAMPLE_POINTS = 100;
/** Identifier printed in the report. */
export const DIVERGENCE_METRIC =
  "discrete Frechet distance of arc-length-resampled (N=100) gripperframe xy paths after a symmetric endpoint-offset discount (start and end offsets each capped at 0.04 m, blended linearly by arc-length fraction), per phase (approach = home to the start of the longest released closed run, carry = that run), max over phases";

/** An xy polyline: x0, y0, x1, y1, ... */
export type XyPath = Float64Array;

/** Pair entry with the per-phase distances (null = missing phase). */
export interface DivergencePairExt extends DivergencePair {
  readonly phaseDistances: readonly [number | null, number | null];
}

export interface DivergenceReportExt extends DivergenceReport {
  readonly pairs: readonly DivergencePairExt[];
  readonly resamplePoints: number;
  /** Number of demos whose approach or carry phase is missing (null). */
  readonly demosWithMissingPhase: number;
  /** Indices of those demos, ascending. */
  readonly missingPhaseDemos: readonly number[];
  /** ENDPOINT_TOLERANCE_M: cap of the start / end offset discounted before the Frechet distance, metres. */
  readonly endpointToleranceMetres: number;
}

/**
 * Resamples an xy polyline to n points equally spaced by arc length (first
 * and last points kept exactly). Zero-length segments contribute nothing. A
 * path of total length 0 (or a single point) gives n copies of its first
 * point. Throws for an empty path or n < 2.
 */
export function resampleByArcLength(path: XyPath, n: number = RESAMPLE_POINTS): XyPath {
  const m = Math.floor(path.length / 2);
  if (m < 1) throw new Error("resampleByArcLength: empty path");
  if (!Number.isInteger(n) || n < 2) throw new Error(`resampleByArcLength: n must be an integer >= 2, got ${n}`);
  const cum = new Float64Array(m);
  for (let i = 1; i < m; i++) {
    const dx = path[2 * i]! - path[2 * i - 2]!;
    const dy = path[2 * i + 1]! - path[2 * i - 1]!;
    cum[i] = cum[i - 1]! + Math.sqrt(dx * dx + dy * dy);
  }
  const total = cum[m - 1]!;
  const out = new Float64Array(2 * n);
  if (!(total > 0)) {
    for (let k = 0; k < n; k++) {
      out[2 * k] = path[0]!;
      out[2 * k + 1] = path[1]!;
    }
    return out;
  }
  let seg = 1; // current segment ends at point seg
  for (let k = 0; k < n; k++) {
    if (k === n - 1) {
      out[2 * k] = path[2 * m - 2]!;
      out[2 * k + 1] = path[2 * m - 1]!;
      break;
    }
    const s = (total * k) / (n - 1);
    while (seg < m - 1 && cum[seg]! < s) seg++;
    const s0 = cum[seg - 1]!;
    const len = cum[seg]! - s0;
    const t = len > 0 ? (s - s0) / len : 0;
    const tt = t < 0 ? 0 : t > 1 ? 1 : t;
    out[2 * k] = path[2 * seg - 2]! + tt * (path[2 * seg]! - path[2 * seg - 2]!);
    out[2 * k + 1] = path[2 * seg - 1]! + tt * (path[2 * seg + 1]! - path[2 * seg - 1]!);
  }
  return out;
}

/**
 * Discrete Frechet distance between two polylines (Eiter-Mannila dynamic
 * programme, O(n*m), row by row). Throws for an empty path.
 */
export function discreteFrechet(a: XyPath, b: XyPath): number {
  const n = Math.floor(a.length / 2);
  const m = Math.floor(b.length / 2);
  if (n < 1 || m < 1) throw new Error("discreteFrechet: empty path");
  let prev = new Float64Array(m);
  let cur = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const dx = a[2 * i]! - b[2 * j]!;
      const dy = a[2 * i + 1]! - b[2 * j + 1]!;
      const d = Math.sqrt(dx * dx + dy * dy);
      let best: number;
      if (i === 0 && j === 0) best = d;
      else if (i === 0) best = Math.max(cur[j - 1]!, d);
      else if (j === 0) best = Math.max(prev[0]!, d);
      else best = Math.max(Math.min(prev[j]!, prev[j - 1]!, cur[j - 1]!), d);
      cur[j] = best;
    }
    const t = prev;
    prev = cur;
    cur = t;
  }
  return prev[m - 1]!;
}

/** Route distance of two phase paths: discrete Frechet of their arc-length resamplings (no endpoint discount). */
export function phaseDistance(a: XyPath, b: XyPath, n: number = RESAMPLE_POINTS): number {
  return discreteFrechet(resampleByArcLength(a, n), resampleByArcLength(b, n));
}

/**
 * Discrete Frechet distance of two already-resampled paths of the same
 * number of points N >= 2, after a symmetric, capped endpoint-offset
 * discount (the comparison the report uses for every phase):
 *
 *   d0 = rb[0] - ra[0],  d1 = rb[N-1] - ra[N-1]           (offset vectors)
 *   c  = d * min(1, ENDPOINT_TOLERANCE_M / |d|)          (cap each at 4 cm)
 *   shift_i = (1 - s_i) * c0 + s_i * c1,  s_i = i / (N-1)
 *   a'_i = ra_i + shift_i / 2,  b'_i = rb_i - shift_i / 2
 *   result = discreteFrechet(a', b')
 *
 * Endpoint differences up to 4 cm vanish and any excess still counts; the
 * shift is linear in the arc-length fraction, so lateral route shape (a 5 cm
 * detour) is kept and timing invariance is unchanged. Symmetric: swapping
 * ra and rb gives the same value. Identical paths give exactly 0. Throws if
 * the paths differ in length or have fewer than 2 points.
 */
export function endpointDiscountedFrechet(ra: XyPath, rb: XyPath): number {
  const n = Math.floor(ra.length / 2);
  if (n < 2 || ra.length !== 2 * n || rb.length !== ra.length) {
    throw new Error(`endpointDiscountedFrechet: need two paths of the same N >= 2 points, got ${ra.length / 2} and ${rb.length / 2}`);
  }
  const cap = (dx: number, dy: number): [number, number] => {
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len > ENDPOINT_TOLERANCE_M) {
      const k = ENDPOINT_TOLERANCE_M / len;
      return [dx * k, dy * k];
    }
    return [dx, dy];
  };
  const [c0x, c0y] = cap(rb[0]! - ra[0]!, rb[1]! - ra[1]!);
  const [c1x, c1y] = cap(rb[2 * n - 2]! - ra[2 * n - 2]!, rb[2 * n - 1]! - ra[2 * n - 1]!);
  const a2 = new Float64Array(2 * n);
  const b2 = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    const s = i / (n - 1);
    const hx = 0.5 * ((1 - s) * c0x + s * c1x);
    const hy = 0.5 * ((1 - s) * c0y + s * c1y);
    a2[2 * i] = ra[2 * i]! + hx;
    a2[2 * i + 1] = ra[2 * i + 1]! + hy;
    b2[2 * i] = rb[2 * i]! - hx;
    b2[2 * i + 1] = rb[2 * i + 1]! - hy;
  }
  return discreteFrechet(a2, b2);
}

/** Route distance of two raw phase paths as the report computes it: endpointDiscountedFrechet of their arc-length resamplings. */
export function discountedPhaseDistance(a: XyPath, b: XyPath, n: number = RESAMPLE_POINTS): number {
  return endpointDiscountedFrechet(resampleByArcLength(a, n), resampleByArcLength(b, n));
}

/**
 * The two phase paths of a demo (gripperframe xy from the state rows); null
 * for a missing phase. The gripper action column is a level per tick
 * (0 = open, 1 = closed). The split is anchored on the LONGEST carry:
 *
 * - A closed run is a maximal run of ticks with actions[k][G] === 1. It
 *   starts at tick C (C === 0 or actions[C-1][G] === 0) and is released at
 *   tick R if actions[R][G] === 0 and actions[R-1][G] === 1.
 * - The carry run is the released closed run whose gripperframe xy path
 *   over states[C..R] inclusive has the longest path length: the sum of
 *   sqrt(dx*dx + dy*dy) over consecutive state rows C..R in tick order.
 *   Ties: every released run whose length is >= (longest - CARRY_TIE_M)
 *   counts as tied, and the LATEST such run is the carry (the final
 *   release, as in the round-2 rule), so float rounding in the sums never
 *   picks between nominally equal runs.
 * - approach = states[0..C] inclusive; carry = states[C..R] inclusive. All
 *   other closed runs are ignored.
 *
 * Edge cases:
 * - no close at all: [null, null];
 * - closes but no closed run is ever released: approach = states[0..C']
 *   inclusive, where C' is the start of the LAST closed run; carry = null;
 * - a trailing closed run that is still closed at the last tick is never a
 *   carry candidate.
 *
 * So a grasp retry (close, open at the block, close again, carry, open at
 * the target) gives the real carry, since the run at the block barely moves
 * in xy; and a re-place correction (release short of the target, re-grasp,
 * nudge it in) keeps the long carry from the block, with the short nudge
 * ignored. For a demo with exactly one close and one later open the result
 * is the same as splitting at the first close and the first open after it.
 */
export function demoPhasePaths(demo: RecordedDemo): [XyPath | null, XyPath | null] {
  const acts = demo.actions;
  const states = demo.states;
  const ticks = acts.length;
  let runStart = -1; // start tick of the latest closed run seen so far
  let close = -1; // C: start of the chosen carry run
  let open = -1; // R: release tick of the chosen carry run
  let maxLength = -1; // longest released-run xy path length seen so far
  for (let k = 0; k < ticks; k++) {
    const g = acts[k]![GRIPPER_ACTION_INDEX];
    const prev = k === 0 ? undefined : acts[k - 1]![GRIPPER_ACTION_INDEX];
    if (g === 1 && (k === 0 || prev === 0)) runStart = k;
    if (k >= 1 && g === 0 && prev === 1) {
      // Released run runStart .. k: its xy path length over states[runStart..k].
      let length = 0;
      for (let j = runStart + 1; j <= k; j++) {
        const dx = states[j]![0]! - states[j - 1]![0]!;
        const dy = states[j]![1]! - states[j - 1]![1]!;
        length += Math.sqrt(dx * dx + dy * dy);
      }
      // Single pass: the run chosen last is the latest run within CARRY_TIE_M
      // of the global longest (a later longer run is always chosen itself).
      if (length > maxLength) maxLength = length;
      if (length >= maxLength - CARRY_TIE_M) {
        close = runStart;
        open = k;
      }
    }
  }
  if (open < 0) close = runStart;
  if (close < 0) return [null, null];
  const slice = (from: number, to: number): XyPath | null => {
    if (to <= from) return null;
    const p = new Float64Array(2 * (to - from));
    for (let k = from; k < to; k++) {
      const s = demo.states[k]!;
      p[2 * (k - from)] = s[0]!;
      p[2 * (k - from) + 1] = s[1]!;
    }
    return p;
  };
  // Phase 0 ends at the close tick inclusive (the state observed when the click was applied).
  const approach = slice(0, close + 1);
  const carry = open < 0 ? null : slice(close, open + 1);
  return [approach, carry];
}

/**
 * Largest set of indices whose every pair is consistent (adjacent), by
 * exhaustive search over all 2^n subsets in increasing mask order; among
 * sets of the largest size the lexicographically smallest sorted index list
 * wins ("lowest indices win ties"). n <= 20.
 */
export function largestConsistentGroup(n: number, consistent: (a: number, b: number) => boolean): number[] {
  if (!Number.isInteger(n) || n < 0 || n > 20) throw new Error(`largestConsistentGroup: n must be an integer in [0, 20], got ${n}`);
  if (n === 0) return [];
  const adj = new Int32Array(n);
  for (let a = 0; a < n; a++) {
    adj[a] = 1 << a;
    for (let b = 0; b < n; b++) if (b !== a && consistent(Math.min(a, b), Math.max(a, b))) adj[a] = adj[a]! | (1 << b);
  }
  let best: number[] = [0];
  const total = 1 << n;
  for (let mask = 1; mask < total; mask++) {
    let ok = true;
    let size = 0;
    for (let i = 0; i < n && ok; i++) {
      if ((mask & (1 << i)) !== 0) {
        size++;
        if ((adj[i]! & mask) !== mask) ok = false;
      }
    }
    if (!ok || size < best.length) continue;
    const members: number[] = [];
    for (let i = 0; i < n; i++) if ((mask & (1 << i)) !== 0) members.push(i);
    if (size > best.length) {
      best = members;
      continue;
    }
    for (let i = 0; i < size; i++) {
      if (members[i]! !== best[i]!) {
        if (members[i]! < best[i]!) best = members;
        break;
      }
    }
  }
  return best;
}

/**
 * Route distances between phase paths of several demos given directly as xy
 * paths (null = missing phase). The report the CLI and the browser print.
 * demoPaths[i] = [approach, carry].
 */
export function divergenceReportFromPaths(demoPaths: readonly (readonly [XyPath | null, XyPath | null])[]): DivergenceReportExt {
  const n = demoPaths.length;
  if (n > 20) throw new Error(`divergenceReport: at most 20 demos, got ${n}`);
  const resampled = demoPaths.map((phases) => phases.map((p) => (p === null ? null : resampleByArcLength(p, RESAMPLE_POINTS))));
  const pairs: DivergencePairExt[] = [];
  const divergentMatrix: boolean[] = new Array<boolean>(n * n).fill(true);
  let divergentPairs = 0;
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      const d: (number | null)[] = [null, null];
      let distance: number | null = 0;
      for (let ph = 0; ph < 2; ph++) {
        const pa = resampled[a]![ph]!;
        const pb = resampled[b]![ph]!;
        if (pa === null || pb === null) {
          distance = null;
          continue;
        }
        const dd = endpointDiscountedFrechet(pa, pb);
        d[ph] = dd;
        if (distance !== null) distance = Math.max(distance, dd);
      }
      const divergent = distance === null || distance > THRESHOLD_M;
      if (divergent) divergentPairs++;
      divergentMatrix[a * n + b] = divergent;
      pairs.push({ a, b, distance, divergent, phaseDistances: [d[0]!, d[1]!] });
    }
  }
  const group = largestConsistentGroup(n, (a, b) => !divergentMatrix[a * n + b]!);
  // n < 2 gives exactly +0 (the formula would give -0 for n = 0).
  const totalPairs = n < 2 ? 0 : (n * (n - 1)) / 2;
  const missingPhaseDemos: number[] = [];
  for (let i = 0; i < n; i++) {
    const phases = demoPaths[i]!;
    if (phases[0] === null || phases[1] === null) missingPhaseDemos.push(i);
  }
  return {
    metric: DIVERGENCE_METRIC,
    thresholdMetres: THRESHOLD_M,
    resamplePoints: RESAMPLE_POINTS,
    demoCount: n,
    pairs,
    divergentPairs,
    totalPairs,
    divergentFraction: totalPairs === 0 ? 0 : divergentPairs / totalPairs,
    largestConsistentGroup: group,
    demosOutsideLargestGroup: n - group.length,
    demosWithMissingPhase: missingPhaseDemos.length,
    missingPhaseDemos,
    endpointToleranceMetres: ENDPOINT_TOLERANCE_M,
  };
}

/** The divergence report over recorded demos (used by the browser and by `npm run divergence`). */
export function divergenceReport(demos: readonly RecordedDemo[]): DivergenceReportExt {
  return divergenceReportFromPaths(demos.map((d) => demoPhasePaths(d)));
}
