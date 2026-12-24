import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BLOCK_START_XY,
  ENDPOINT_TOLERANCE_M,
  GRIPPER_ACTION_INDEX,
  TARGET_XY,
  THRESHOLD_M,
  createPrototypeSession,
  divergenceReport,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  runScriptedDemo,
  serializeDemoFile,
  type PrototypeSessionExt,
  type RecordedDemo,
  type VerticalScheme,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";

/**
 * QA round 3 (spike task 2, employee B): the divergence CLI on probe demo
 * sets that exercise Engineering's fix round 2 (carry = the released closed
 * run with the longest xy path; endpoint-discounted Frechet with offsets
 * capped at ENDPOINT_TOLERANCE_M = 0.04 m; THRESHOLD_M = 0.03 m).
 *
 * The probe demos are built here, in Node, through the REAL session input
 * path (setCursorTarget / toggleGripper / advance), with builder code local
 * to this file (nothing imported from bench/ or other QA helpers):
 *   (i)   4 same-route demos (seeds 500-503) + 1 re-place demo released at
 *         target + (0, -0.035) m, re-grasped where the block lies and nudged
 *         to the target (Code Review's cr2-a/replace-set layout);
 *   (ii)  the same with the first release 2.8 cm short of the target along
 *         the block-to-target line;
 *   (iii) a pair released at target + (0, +0.018) and target + (0, -0.018) m
 *         (Code Review's cr2-a/offset-pair layout);
 *   (iv)  4 same-route demos + 1 grasp-retry demo (close, open, close at the
 *         block, then carry and release).
 * Each set is written as a demo file (serializeDemoFile, the function behind
 * the session's exportDemos) to a temp dir, and `tsx scripts/divergence.ts`
 * is spawned on it. Expected: all four sets are same-route, so 0 divergent
 * pairs, nobody outside the largest group and no missing phase, and every
 * printed number equals divergenceReport(parseDemoFile(file).demos) in
 * process. One negative file (a gripper action of 0.5) must exit 1 with one
 * line and no stack trace.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSX_CLI = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SCRIPT = "scripts/divergence.ts";
const SPAWN_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 120_000;
const G = GRIPPER_ACTION_INDEX;
const BASE_SEEDS = [500, 501, 502, 503] as const;

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(file: string): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [TSX_CLI, SCRIPT, file], { cwd: REPO_ROOT, shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out: divergence CLI on ${file}`));
    }, SPAWN_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// Probe builders (session input path only).

class ProbeDriver {
  constructor(private readonly s: PrototypeSessionExt) {}

  /** Up to n ticks, stopping when the demo ends (success / cap). */
  tick(n = 1): void {
    for (let i = 0; i < n && this.s.recording; i++) this.s.advance(1);
  }

  /** Steers the cursor to (x, y) and ticks until the clamped commanded target is within 0.5 mm (at most 200 ticks). */
  moveTo(x: number, y: number): void {
    for (let k = 0; k < 200 && this.s.recording; k++) {
      this.s.setCursorTarget(x, y);
      const c = this.s.commandedTarget();
      const ex = c[0]! - x;
      const ey = c[1]! - y;
      if (ex * ex + ey * ey <= 0.0005 * 0.0005) break;
      this.s.advance(1);
    }
  }

  /** One gripper toggle, then waits for the automatic descend / actuate / lift (hover-auto) to finish. */
  click(): void {
    if (!this.s.recording) return;
    this.s.toggleGripper();
    this.s.advance(1);
    for (let k = 0; k < 200 && this.s.recording && this.s.autoSequenceActive; k++) this.s.advance(1);
  }

  /** Lets the block settle (success detection may end the demo), then finishes if still recording. */
  end(): RecordedDemo {
    this.tick(150);
    if (this.s.recording) this.s.finishDemo();
    const list = this.s.demos();
    return list[list.length - 1]!;
  }

  /** First release at (rx, ry); re-grasp the block where it lies; carry it to the target centre and release. */
  replace(rx: number, ry: number): { demo: RecordedDemo; firstReleaseOffsetM: number; recordingAfterFirstRelease: boolean } {
    const B = BLOCK_START_XY;
    const T = TARGET_XY;
    this.s.startDemo();
    this.tick(5);
    this.moveTo(B[0], B[1]);
    this.tick(5);
    this.click();
    this.tick(10);
    this.moveTo(rx, ry);
    this.tick(5);
    this.click();
    this.tick(20);
    const recordingAfterFirstRelease = this.s.recording;
    const b = this.s.scene.blockPosition();
    const firstReleaseOffsetM = Math.hypot(b[0]! - T[0], b[1]! - T[1]);
    this.moveTo(b[0]!, b[1]!);
    this.tick(5);
    this.click();
    this.tick(10);
    this.moveTo(T[0], T[1]);
    this.tick(5);
    this.click();
    return { demo: this.end(), firstReleaseOffsetM, recordingAfterFirstRelease };
  }

  /** A straight same-route demo released at target + (dx, dy). */
  offsetRelease(dx: number, dy: number): RecordedDemo {
    const B = BLOCK_START_XY;
    const T = TARGET_XY;
    this.s.startDemo();
    this.tick(5);
    this.moveTo(B[0], B[1]);
    this.tick(5);
    this.click();
    this.tick(10);
    this.moveTo(T[0] + dx, T[1] + dy);
    this.tick(5);
    this.click();
    return this.end();
  }

  /** Close, open, close again at the block, then carry and release at the target. */
  retry(): RecordedDemo {
    const B = BLOCK_START_XY;
    const T = TARGET_XY;
    this.s.startDemo();
    this.tick(5);
    this.moveTo(B[0], B[1]);
    this.tick(5);
    this.click();
    this.tick(5);
    this.click();
    this.tick(5);
    this.click();
    this.tick(10);
    this.moveTo(T[0], T[1]);
    this.tick(5);
    this.click();
    return this.end();
  }
}

/** Gripper level changes in the action column (tick k vs k - 1). */
function gripperTransitions(demo: RecordedDemo): number {
  let n = 0;
  for (let k = 1; k < demo.actions.length; k++) if (demo.actions[k]![G] !== demo.actions[k - 1]![G]) n++;
  return n;
}

// ---------------------------------------------------------------------------

type SetName = "replace-3.5cm-y" | "replace-2.8cm-short" | "offset-pair-pm1.8cm" | "grasp-retry";
const SET_NAMES: readonly SetName[] = ["replace-3.5cm-y", "replace-2.8cm-short", "offset-pair-pm1.8cm", "grasp-retry"];
/** The demo index in each set that is the probe (the others are plain same-route demos). */
const PROBE_INDEX: Record<SetName, readonly number[]> = {
  "replace-3.5cm-y": [4],
  "replace-2.8cm-short": [4],
  "offset-pair-pm1.8cm": [0, 1],
  "grasp-retry": [4],
};

interface ProbeSet {
  readonly name: SetName;
  readonly text: string;
  readonly file: string;
  readonly demos: readonly RecordedDemo[];
}

interface CliReport {
  pairs: { a: number; b: number; distance: number | null; divergent: boolean; phaseDistances: [number | null, number | null] }[];
  divergentPairs: number;
  totalPairs: number;
  divergentFraction: number;
  demosOutsideLargestGroup: number;
  demosWithMissingPhase: number;
  missingPhaseDemos: number[];
  thresholdMetres: number;
  endpointToleranceMetres: number;
}

let tmp = "";
let scheme: VerticalScheme | undefined;
const sets = new Map<SetName, ProbeSet>();
const results = new Map<string, RunResult>();
const firstRelease: Record<string, { offsetM: number; stillRecording: boolean }> = {};
let negativeFile = "";

beforeAll(async () => {
  expect(existsSync(TSX_CLI)).toBe(true);
  tmp = mkdtempSync(join(tmpdir(), "five-demos-qa3-b-cli-"));
  const mj = await loadMujoco();
  const scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
  try {
    const session = createPrototypeSession(scene);
    scheme = session.scheme;
    const drv = new ProbeDriver(session);
    const base = BASE_SEEDS.map((seed) => runScriptedDemo(session, planScriptedDemo(seed, "same")).demo);
    const r35 = drv.replace(TARGET_XY[0], TARGET_XY[1] - 0.035);
    firstRelease["replace-3.5cm-y"] = { offsetM: r35.firstReleaseOffsetM, stillRecording: r35.recordingAfterFirstRelease };
    const lx = TARGET_XY[0] - BLOCK_START_XY[0];
    const ly = TARGET_XY[1] - BLOCK_START_XY[1];
    const ll = Math.sqrt(lx * lx + ly * ly);
    const r28 = drv.replace(TARGET_XY[0] - (0.028 * lx) / ll, TARGET_XY[1] - (0.028 * ly) / ll);
    firstRelease["replace-2.8cm-short"] = { offsetM: r28.firstReleaseOffsetM, stillRecording: r28.recordingAfterFirstRelease };
    const plus = drv.offsetRelease(0, 0.018);
    const minus = drv.offsetRelease(0, -0.018);
    const retry = drv.retry();
    const raw: Record<SetName, RecordedDemo[]> = {
      "replace-3.5cm-y": [...base, r35.demo],
      "replace-2.8cm-short": [...base, r28.demo],
      "offset-pair-pm1.8cm": [plus, minus],
      "grasp-retry": [...base, retry],
    };
    for (const name of SET_NAMES) {
      // The same serializer exportDemos() uses (session.exportDemos() = serializeDemoFile(list, scheme)).
      const text = serializeDemoFile(raw[name], session.scheme);
      const file = join(tmp, `${name}.demos.json`);
      writeFileSync(file, text);
      sets.set(name, { name, text, file, demos: raw[name] });
    }
    // Sanity: the session's own exportDemos() is that serializer over its whole list.
    expect(session.exportDemos()).toBe(serializeDemoFile(session.demos(), session.scheme));
  } finally {
    scene.delete();
  }
  // Negative: one gripper action set to 0.5 in an otherwise valid probe file.
  const hostile = JSON.parse(sets.get("replace-3.5cm-y")!.text) as { demos: { actions: number[][] }[] };
  hostile.demos[4]!.actions[10]![G] = 0.5;
  negativeFile = join(tmp, "gripper-half.demos.json");
  writeFileSync(negativeFile, JSON.stringify(hostile));

  const jobs: [string, Promise<RunResult>][] = [
    ...SET_NAMES.map((n): [string, Promise<RunResult>] => [n, runCli(sets.get(n)!.file)]),
    ["negative", runCli(negativeFile)],
  ];
  const settled = await Promise.all(jobs.map(([, p]) => p));
  jobs.forEach(([name], i) => results.set(name, settled[i]!));
}, LOAD_TIMEOUT_MS + SPAWN_TIMEOUT_MS);

afterAll(() => {
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

function getSet(name: SetName): ProbeSet {
  const s = sets.get(name);
  if (s === undefined) throw new Error(`no probe set ${name}`);
  return s;
}

function getRun(name: string): RunResult {
  const r = results.get(name);
  if (r === undefined) throw new Error(`no CLI result for ${name}`);
  return r;
}

function inProcess(text: string): CliReport {
  const parsed = parseDemoFile(text);
  if (!parsed.ok) throw new Error(`probe file did not parse: ${parsed.error}`);
  return JSON.parse(JSON.stringify(divergenceReport(parsed.demos))) as CliReport;
}

describe("probe demos are what they claim to be", () => {
  it.each(["replace-3.5cm-y", "replace-2.8cm-short"] as const)("%s: the re-place demo has 4 gripper transitions, ends in success, and its first release missed the 2 cm success radius", (name) => {
    const d = getSet(name).demos[4]!;
    expect(gripperTransitions(d)).toBe(4);
    expect(d.endReason).toBe("success");
    // The first release must leave the block outside the success radius, or the demo is not a re-place.
    expect(firstRelease[name]!.stillRecording).toBe(true);
    expect(firstRelease[name]!.offsetM).toBeGreaterThan(0.02);
  });

  it("grasp-retry: the retry demo has 4 gripper transitions and ends in success", () => {
    const d = getSet("grasp-retry").demos[4]!;
    expect(gripperTransitions(d)).toBe(4);
    expect(d.endReason).toBe("success");
  });

  it("the 4 base demos of each 5-demo set are single-grasp same-route demos (2 transitions) and identical across sets", () => {
    const ref = getSet("replace-3.5cm-y").demos.slice(0, 4);
    for (const name of ["replace-2.8cm-short", "grasp-retry"] as const) expect(getSet(name).demos.slice(0, 4)).toEqual(ref);
    for (const d of ref) expect(gripperTransitions(d)).toBe(2);
  });

  it("offset pair: both demos are single-grasp (2 transitions); end reasons recorded", () => {
    const [a, b] = getSet("offset-pair-pm1.8cm").demos;
    expect(gripperTransitions(a!)).toBe(2);
    expect(gripperTransitions(b!)).toBe(2);
    expect([a!.endReason, b!.endReason]).toEqual(["success", "success"]);
  });

  it.each(SET_NAMES)("%s: parseDemoFile then serializeDemoFile gives the exported bytes back", (name) => {
    const s = getSet(name);
    const parsed = parseDemoFile(s.text);
    expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.scheme).toBe(scheme);
    expect(parsed.demos.length).toBe(s.demos.length);
    expect(serializeDemoFile(parsed.demos, parsed.scheme) === s.text).toBe(true);
  });
});

describe("divergence CLI on the probe sets", () => {
  it.each(SET_NAMES)("%s: exit 0, one JSON document equal to the in-process report, 0 divergent pairs", (name) => {
    const s = getSet(name);
    const r = getRun(name);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as CliReport;
    const expected = inProcess(s.text);
    expect(out).toEqual(expected);
    const n = s.demos.length;
    expect(out.totalPairs).toBe((n * (n - 1)) / 2);
    expect(out.pairs.length).toBe(out.totalPairs);
    // Exact per-pair distances (doubles round-trip through JSON exactly).
    for (let i = 0; i < out.pairs.length; i++) {
      const p = out.pairs[i]!;
      const e = expected.pairs[i]!;
      expect([p.a, p.b]).toEqual([e.a, e.b]);
      expect(typeof p.distance === "number" && Number.isFinite(p.distance), `pair ${p.a}-${p.b} distance ${String(p.distance)}`).toBe(true);
      expect(Object.is(p.distance, e.distance)).toBe(true);
      expect(p.divergent).toBe(false);
      expect(p.distance!).toBeLessThanOrEqual(THRESHOLD_M);
    }
    expect(out.divergentPairs).toBe(0);
    expect(out.divergentFraction).toBe(0);
    expect(out.demosOutsideLargestGroup).toBe(0);
    expect(out.demosWithMissingPhase).toBe(0);
    expect(out.missingPhaseDemos).toEqual([]);
    expect(out.thresholdMetres).toBe(0.03);
    expect(out.endpointToleranceMetres).toBe(0.04);
    expect(THRESHOLD_M).toBe(0.03);
    expect(ENDPOINT_TOLERANCE_M).toBe(0.04);
  });

  it("records the probe distances (max pair distance per set, the probe demo's pairs)", () => {
    const lines: string[] = [];
    for (const name of SET_NAMES) {
      const out = JSON.parse(getRun(name).stdout) as CliReport;
      const probe = PROBE_INDEX[name];
      const ds = out.pairs.filter((p) => probe.includes(p.a) || probe.includes(p.b)).map((p) => `${p.a}-${p.b}:${p.distance!.toFixed(5)}`);
      const max = Math.max(...out.pairs.map((p) => p.distance!));
      const fr = firstRelease[name];
      const frText = fr === undefined ? "" : `, first release left the block ${fr.offsetM.toFixed(4)} m from the target`;
      lines.push(`${name}: ${out.divergentPairs}/${out.totalPairs}, max ${max.toFixed(5)} m, probe pairs ${ds.join(" ")}${frText}`);
    }
    // Visible with --reporter=verbose; the assertions above carry the verdict.
    console.log(lines.join("\n"));
    expect(lines.length).toBe(SET_NAMES.length);
  });
});

describe("divergence CLI on a hostile probe file", () => {
  it("a gripper action of 0.5: exit 1, exactly one 'divergence: ' line on stderr, empty stdout, no stack trace", () => {
    const r = getRun("negative");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    const lines = r.stderr.replace(/\r?\n$/, "").split(/\r?\n/);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/^divergence: /);
    expect(lines[0]).toMatch(/gripper/i);
    expect(r.stderr).not.toMatch(/^\s+at /m);
  });
});
