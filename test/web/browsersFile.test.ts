import { describe, expect, it } from "vitest";
import { ENGINES, LOAD_LABEL, scrub, validateBrowsersFile, type EngineResult } from "../../bench/web/browsersFile.js";
import { DETEXP_CASES } from "../../src/web/selfcheck/expected.js";
import { GOLDEN_IDS, type FramesData, type RolloutRun, type Stats } from "../../src/web/selfcheck/report.js";
import { readBrowsersFile, withValue } from "./sample.js";

/**
 * The committed bench/results/browsers.json. Only completeness and consistency
 * are checked, never a timing, so a new run of `npm run bench:browsers` stays
 * green. The statistics are recomputed here without the repo's own helper.
 */

const file = readBrowsersFile();
const MIN_SAMPLES = 5;

function expectStats(stats: Stats, samples: readonly number[], name: string): void {
  expect(samples.length, `${name}: samples`).toBeGreaterThanOrEqual(MIN_SAMPLES);
  const s = Float64Array.from(samples).sort();
  const n = s.length;
  expect(stats, name).toEqual({ n, min: s[0], median: s[Math.floor(n / 2)], p95: s[Math.ceil(0.95 * n) - 1], max: s[n - 1] });
}

function expectBudget(run: { stats: Stats; budgetMs: number; medianWithinBudget: boolean; p95WithinBudget: boolean }, budgetMs: number, name: string): void {
  expect(run.budgetMs, name).toBe(budgetMs);
  expect(run.medianWithinBudget, name).toBe(run.stats.median <= budgetMs);
  expect(run.p95WithinBudget, name).toBe(run.stats.p95 <= budgetMs);
}

function expectNoVerdict(frames: FramesData, name: string): void {
  expect(frames.renderer, `${name}: renderer`).not.toBe("");
  expect(frames.label, `${name}: label`).toContain("not a 60 fps verdict");
}

function checkRollouts(run: RolloutRun, name: string): void {
  expectStats(run.stats, run.timesMs, name);
  expectBudget(run, 10_000, name);
  expect(run.warmupMs, `${name}: warm-up, stored apart from the samples`).toBeGreaterThan(0);
  expect(run.sameHashEveryRun, name).toBe(true);
  expect([run.rollouts, run.ticksPerRollout, run.setup.length], name).toEqual([20, 500, run.workers]);
  expect(run.rows.map((r) => r.index), name).toEqual(Array.from({ length: 20 }, (_, i) => i));
  for (const s of run.setup) expect(s.wasmHeapBytes, `${name}: heap`).toBeGreaterThan(0);
  for (const r of run.rows) {
    expect([r.ticks, typeof r.grasped, r.demoHashMatches], `${name}, rollout ${r.index}`).toEqual([500, "boolean", run.workload === "C" ? true : null]);
  }
  if (run.workload === "C") {
    const demos = ["sample-same", "sample-3left2right"].flatMap((f) => Array.from({ length: 5 }, (_, i) => `${f}:${i}`));
    expect(run.rows.map((r) => r.demo), name).toEqual([...demos, ...demos]);
    expect(run.rows.some((r) => r.grasped), `${name}: contact cost included`).toBe(true);
  }
}

function checkDoneEngine(e: EngineResult): void {
  const r = e.report!;
  expect(e.failures).toEqual([]);

  const goldens = r.goldens.data!;
  expect(goldens.inWorker).toBe(true);
  expect(goldens.results).toHaveLength(32);
  expect(goldens.results.map((g) => g.id)).toEqual(GOLDEN_IDS);
  expect(goldens.results.filter((g) => g.status !== "pass" || g.actual !== g.expected)).toEqual([]);
  expect(goldens.results.slice(0, 10).map((g) => g.actual)).toEqual(DETEXP_CASES.map(([, bits]) => bits));

  expect(r.gzip.data!.fixtureBytesEqual).toBe(true);
  expect(r.load.data!.wasmHeapAfterLoadBytes).toBeGreaterThan(0);
  expectNoVerdict(r.frames.data!, `${e.browser} frames`);

  const t = r.training.data!;
  expect([t.samples, t.epochs, t.batchSize, t.learningRate, t.seed]).toEqual([2_500, 100, 64, 2e-3, 11]);
  expect(t.layers).toEqual([9, 64, 64, 3]);
  expect(t.warmupMs).toBeGreaterThan(0);
  expectStats(t.stats, t.timesMs, "training");
  expectBudget(t, 5_000, "training");

  const many = Math.min(4, r.env.hardwareConcurrency);
  const runs = r.rollouts.data!.runs;
  const wanted = (many > 1 ? [1, many] : [1]).flatMap((n) => [`P, ${n}`, `C, ${n}`]);
  expect(runs.map((x) => `${x.workload}, ${x.workers}`)).toEqual(wanted);
  for (const run of runs) checkRollouts(run, `rollouts ${run.workload}, ${run.workers} worker(s)`);
  for (const w of ["P", "C"]) expect(new Set(runs.filter((x) => x.workload === w).map((x) => x.combinedHash)).size, `${w}: one hash for any worker count`).toBe(1);

  const load = e.loadToReady.data!;
  expect(load.label).toBe(LOAD_LABEL);
  expectStats(load.stats, load.timesMs, "load to Ready");
  expectStats(load.sceneMs, load.loadTimings.map((x) => x.sceneMs), "scene compile time");
}

describe("bench/results/browsers.json", () => {
  it("is valid and lists the three engines", () => {
    expect(validateBrowsersFile(file)).toEqual([]);
    expect(file.engines.map((e) => e.browser)).toEqual(ENGINES);
    expect(file.options.goldensOnly).toBe(false);
    expect(file.engines.some((e) => e.status === "done")).toBe(true);
  });

  it.each(file.engines.map((e) => [e.browser, e] as const))("%s: complete results, or the reason why it did not run", (_name, e) => {
    if (e.status === "done") checkDoneEngine(e);
    else {
      expect(e.status).toBe("not run");
      expect(e.reason).toMatch(/\S/);
    }
  });

  it("the frame rate from the GPU launch carries its renderer and is not a verdict", () => {
    if (file.gpuFrames.data === null) expect(file.gpuFrames.reason).toMatch(/\S/);
    else expectNoVerdict(file.gpuFrames.data.report.frames.data!, "GPU launch");
  });
});

describe("validateBrowsersFile", () => {
  const i = file.engines.findIndex((e) => e.status === "done");
  const skipped = { status: "not run", reason: "the self-check did not finish", data: null } as const;
  /** The entry bench/browsers.ts stores for an engine without a result. */
  const noResult = (changes: Partial<EngineResult>): EngineResult => ({
    ...file.engines[i]!,
    status: "failed",
    reason: "the self-check page did not start within 60 s; page error: boom",
    renderer: null,
    pageErrors: ["boom"],
    failures: [],
    report: null,
    loadToReady: skipped,
    profile: skipped,
    ...changes,
  });
  const rejected: readonly (readonly [name: string, path: string, value: unknown, error: string])[] = [
    ["another version", "version", 2, "file.version"],
    ["an unknown key", "extra", 1, "file.extra: unknown key"],
    ["a missing engine", "engines", file.engines.slice(1), "file.engines"],
    ["an engine that is not done without a reason", `engines.${i}`, { ...file.engines[i]!, status: "not run", reason: null, report: null }, "the exact error is missing"],
    ["a failed engine without a reason", `engines.${i}`, noResult({ reason: null }), "the exact error is missing"],
    ["a failed engine that holds a report", `engines.${i}`, noResult({ report: file.engines[i]!.report }), "report: must be null unless done"],
    ["an unknown engine status", `engines.${i}.status`, "skipped", "status: expected done, failed or not run"],
    ["a changed load sample", `engines.${i}.loadToReady.data.timesMs.0`, 1e9, "does not match the raw samples"],
    ["another load label", `engines.${i}.loadToReady.data.label`, "from the network", "label"],
    ["a report failure that is not listed", `engines.${i}.report.gzip.data.fixtureBytesEqual`, false, "does not list"],
  ];
  it.each(rejected)("rejects %s", (_name, path, value, error) => {
    expect(validateBrowsersFile(withValue(file, path, value)).join("\n")).toContain(error);
  });

  it.each([
    ["failed", noResult({})],
    ["not run", noResult({ status: "not run", reason: "the browser could not start", browserVersion: null, pageErrors: [] })],
  ])("accepts an engine with status %s, a reason and no report", (_status, engine) => {
    expect(validateBrowsersFile(withValue(file, `engines.${i}`, engine))).toEqual([]);
  });
});

describe("private names", () => {
  const privateNames = ["jdoe", "DEV-BOX"];
  const errorsFor = (note: string): string[] => validateBrowsersFile(withValue(file, "notes.0", note), privateNames);

  it.each(["C:\\Users\\someone\\x.json", "c:/users/someone", "/home/someone/x", "/Users/someone/x", "run by jdoe", "JDOE:", "on dev-box."])("rejects %j", (note) => {
    expect(errorsFor(note)).toEqual(["file.notes[0]: holds a user name, host name or home path"]);
  });

  it.each(["jdoesmith", "ajdoe", "dev-boxes", "users and homes"])("accepts %j", (note) => {
    expect(errorsFor(note)).toEqual([]);
  });

  it("scrub replaces names in nested strings, longest first, with either slash", () => {
    const names = [
      { text: "jdoe", replacement: "<user>" },
      { text: "C:\\Users\\jdoe", replacement: "<home>" },
    ];
    expect(scrub({ a: ["C:/Users/jdoe/x", "c:\\users\\JDOE\\y"], b: { c: "by jdoe, not jdoes" }, n: 1, z: null }, names)).toEqual({
      a: ["<home>/x", "<home>\\y"],
      b: { c: "by <user>, not jdoes" },
      n: 1,
      z: null,
    });
  });
});
