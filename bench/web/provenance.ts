/**
 * Provenance and statistics helpers for the web benches (bench/web-size.ts,
 * bench/frames.ts, bench/browsers.ts). Git is only READ (rev-parse,
 * status --porcelain).
 */
import { execFileSync } from "node:child_process";
import os from "node:os";

export interface Provenance {
  readonly date: string;
  readonly commit: string | null;
  /** True if the working tree had uncommitted changes when the bench ran (git status --porcelain non-empty). */
  readonly dirty: boolean | null;
  readonly node: string;
  readonly os: string;
  readonly osVersion: string;
  readonly cpu: string;
  readonly cpuCount: number;
  readonly totalMemoryBytes: number;
  readonly bench: string;
  readonly command: string;
  readonly outFile: string;
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function provenance(bench: string, script: string, args: readonly string[], outFile: string): Provenance {
  const status = git(["status", "--porcelain"]);
  return {
    date: new Date().toISOString(),
    commit: git(["rev-parse", "HEAD"]),
    dirty: status === null ? null : status.length > 0,
    node: process.version,
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    osVersion: os.version(),
    cpu: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    bench,
    command: `npm run ${script}${args.length > 0 ? ` -- ${args.join(" ")}` : ""}`,
    outFile,
  };
}

export const round = (x: number, digits: number): number => Number(x.toFixed(digits));

/** Nearest-rank percentile (p in (0, 1]); null for an empty list. p = 0.5 is the median rule of bench/sim.bench.ts for odd n. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * s.length));
  return s[rank - 1]!;
}

/** Median as in bench/sim.bench.ts: sorted[floor(n / 2)]; null for an empty list. */
export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

export function maxOf(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let m = xs[0]!;
  for (const x of xs) if (x > m) m = x;
  return m;
}

export interface Summary {
  readonly count: number;
  readonly median: number | null;
  readonly p95: number | null;
  readonly max: number | null;
}

export function summarize(xs: readonly number[], digits: number): Summary {
  const r = (x: number | null): number | null => (x === null ? null : round(x, digits));
  return { count: xs.length, median: r(median(xs)), p95: r(percentile(xs, 0.95)), max: r(maxOf(xs)) };
}
