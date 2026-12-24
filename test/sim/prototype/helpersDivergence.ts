/**
 * QA (spike task 2, employee B): helpers shared by divergence.test.ts and
 * divergenceCli.test.ts. Not a test file (no *.test.ts suffix), so Vitest
 * does not collect it.
 *
 * Everything here is test-side geometry and file plumbing; the code under
 * test is imported from src/sim/index.js by the test files themselves.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecordedDemo, XyPath } from "../../../src/sim/index.js";

/** Repo root (test/sim/prototype -> ../../..). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Repo-relative paths of the two committed sample demo files written by `npm run bench:proto`. */
export const SAMPLE_SAME = "bench/prototype/sample-same.demos.json";
export const SAMPLE_3L2R = "bench/prototype/sample-3left2right.demos.json";

export function repoPath(repoRelative: string): string {
  return resolve(REPO_ROOT, ...repoRelative.split("/"));
}

export function readRepoText(repoRelative: string): string {
  return readFileSync(repoPath(repoRelative), "utf8");
}

/** Number of points of an xy path. */
export function pointCount(p: XyPath): number {
  return Math.floor(p.length / 2);
}

/**
 * Signed lateral offsets of every point of path from the infinite line
 * through `from` and `to` (positive = left of the direction from -> to, i.e.
 * 90 degrees counter-clockwise seen from above). Returns [min, max].
 */
export function lateralRange(path: XyPath, from: readonly [number, number], to: readonly [number, number]): [number, number] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.sqrt(dx * dx + dy * dy);
  if (!(len > 0)) throw new Error("lateralRange: degenerate line");
  const nx = -dy / len;
  const ny = dx / len;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < pointCount(path); i++) {
    const v = (path[2 * i]! - from[0]) * nx + (path[2 * i + 1]! - from[1]) * ny;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

/** Lengths of the consecutive steps of an xy path. */
export function stepLengths(path: XyPath): number[] {
  const out: number[] = [];
  for (let i = 1; i < pointCount(path); i++) {
    const dx = path[2 * i]! - path[2 * i - 2]!;
    const dy = path[2 * i + 1]! - path[2 * i - 1]!;
    out.push(Math.sqrt(dx * dx + dy * dy));
  }
  return out;
}

/** Runs of consecutive identical points (length = number of repeated copies after the first). */
export function pauseRuns(path: XyPath): number[] {
  const runs: number[] = [];
  let run = 0;
  for (let i = 1; i < pointCount(path); i++) {
    const same = path[2 * i] === path[2 * i - 2] && path[2 * i + 1] === path[2 * i - 1];
    if (same) run++;
    else if (run > 0) {
      runs.push(run);
      run = 0;
    }
  }
  if (run > 0) runs.push(run);
  return runs;
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error("median of nothing");
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Small deterministic PRNG for the time-warp tests (test-side only; mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Time warp 1: inserts pauses (1..maxRepeat extra copies) after roughly every `every`-th point. Geometry unchanged. */
export function insertPauses(path: XyPath, rand: () => number, every = 5, maxRepeat = 12): XyPath {
  const out: number[] = [];
  for (let i = 0; i < pointCount(path); i++) {
    const x = path[2 * i]!;
    const y = path[2 * i + 1]!;
    out.push(x, y);
    if (rand() < 1 / every) {
      const extra = 1 + Math.floor(rand() * maxRepeat);
      for (let k = 0; k < extra; k++) out.push(x, y);
    }
  }
  return Float64Array.from(out);
}

/** Time warp 2 (slower, uniform): every segment split into `parts` equal pieces. Geometry unchanged. */
export function subdivide(path: XyPath, parts = 3): XyPath {
  const n = pointCount(path);
  const out: number[] = [path[0]!, path[1]!];
  for (let i = 1; i < n; i++) {
    const x0 = path[2 * i - 2]!;
    const y0 = path[2 * i - 1]!;
    const x1 = path[2 * i]!;
    const y1 = path[2 * i + 1]!;
    for (let k = 1; k <= parts; k++) out.push(x0 + ((x1 - x0) * k) / parts, y0 + ((y1 - y0) * k) / parts);
  }
  return Float64Array.from(out);
}

/**
 * Time warp 3 (non-uniform speed): keeps every original vertex and adds
 * 0..3 extra points at random fractions inside each segment, so the sample
 * spacing along the path is irregular while the geometry is unchanged.
 */
export function nonUniformResample(path: XyPath, rand: () => number): XyPath {
  const n = pointCount(path);
  const out: number[] = [path[0]!, path[1]!];
  for (let i = 1; i < n; i++) {
    const x0 = path[2 * i - 2]!;
    const y0 = path[2 * i - 1]!;
    const x1 = path[2 * i]!;
    const y1 = path[2 * i + 1]!;
    const extra = Math.floor(rand() * 4);
    const ts: number[] = [];
    for (let k = 0; k < extra; k++) ts.push(rand());
    ts.sort((a, b) => a - b);
    for (const t of ts) out.push(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
    out.push(x1, y1);
  }
  return Float64Array.from(out);
}

/**
 * Time warp 4 (faster): drops every second interior point (endpoints kept).
 * This DOES change the geometry slightly (chords replace two-step arcs), so
 * distances may move by a fraction of a step; flags must not change.
 */
export function dropEverySecond(path: XyPath): XyPath {
  const n = pointCount(path);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1 || i % 2 === 0) out.push(path[2 * i]!, path[2 * i + 1]!);
  }
  return Float64Array.from(out);
}

/**
 * Inserts pauses into a recorded demo by duplicating whole (state, action)
 * rows. A row is only duplicated when its gripper action equals the previous
 * row's, so no gripper transition moves relative to the path and the phase
 * split is unchanged. finalStateHash and endReason are copied as they are
 * (the divergence metric does not read them).
 */
export function demoWithPauses(demo: RecordedDemo, rand: () => number, gripperIndex: number): RecordedDemo {
  const actions: number[][] = [];
  const states: number[][] = [];
  for (let k = 0; k < demo.actions.length; k++) {
    const a = demo.actions[k]!;
    const s = demo.states[k]!;
    actions.push([...a]);
    states.push([...s]);
    const prev = k > 0 ? demo.actions[k - 1]! : null;
    if (prev !== null && prev[gripperIndex] === a[gripperIndex] && rand() < 0.15) {
      const extra = 1 + Math.floor(rand() * 10);
      for (let j = 0; j < extra; j++) {
        actions.push([...a]);
        states.push([...s]);
      }
    }
  }
  return { actions, states, finalStateHash: demo.finalStateHash, endReason: demo.endReason };
}
