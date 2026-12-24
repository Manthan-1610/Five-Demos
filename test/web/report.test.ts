import { describe, expect, it } from "vitest";
import { parseParams } from "../../src/web/selfcheck/params.js";
import {
  FULL_SECTIONS, GOLDENS_SECTIONS, classifyRenderer, frameLabel, reportFailures, statsOf, validateReport,
  type RendererKind,
} from "../../src/web/selfcheck/report.js";
import { sampleReport, withValue } from "./sample.js";

const valid = sampleReport();
const results = valid.goldens.data!.results;
/** The same hash with its last digit changed. */
const altered = (hash: string): string => hash.slice(0, -1) + (hash.endsWith("0") ? "1" : "0");

describe("validateReport", () => {
  it("accepts a report written by the page", () => {
    expect(validateReport(valid)).toEqual([]);
    expect(reportFailures(valid)).toEqual([]);
  });

  const training = valid.training.data!;
  const rejected: readonly (readonly [name: string, path: string, value: unknown, error: string])[] = [
    ["another format", "format", "something-else", "report.format"],
    ["another version", "version", 2, "report.version"],
    ["a missing key", "repeats", undefined, "report.repeats"],
    ["a missing section", "gzip", undefined, "report.gzip"],
    ["a missing nested key", "env.features.webgl2", undefined, "report.env.features.webgl2"],
    ["an unknown key", "extra", 1, "report.extra: unknown key"],
    ["an unknown nested key", "training.data.extra", 1, "report.training.data.extra: unknown key"],
    ["a median that does not match the samples", "training.data.stats.median", training.stats.median + 1, "training.data.stats.median"],
    ["a changed raw sample", "training.data.timesMs.0", training.stats.max + 1, "training.data.stats.max"],
    ["a rollout p95 that does not match the samples", "rollouts.data.runs.0.stats.p95", 1, "runs[0].stats.p95"],
    ["a wrong budget verdict", "training.data.p95WithinBudget", !training.p95WithinBudget, "p95WithinBudget"],
    ["a missing golden", "goldens.data.results", results.slice(0, -1), "must list exactly GOLDEN_IDS"],
    ["goldens in another order", "goldens.data.results", [...results].reverse(), "must list exactly GOLDEN_IDS"],
    ["a golden marked pass with another actual value", "goldens.data.results.12.actual", altered(results[12]!.expected), "contradicts expected / actual"],
    ["a golden marked pass without a value", "goldens.data.results.12.actual", null, "contradicts expected / actual"],
    ["a done section without data", "gzip.data", null, "report.gzip.data"],
    ["a done section with a reason", "gzip.reason", "why", "report.gzip.reason"],
    ["a not-run section without a reason", "load", { status: "not run", reason: null, data: null }, "report.load.reason"],
    ["a not-run section with an empty reason", "load", { status: "not run", reason: "", data: null }, "report.load.reason"],
    ["a done section that was not requested", "requested", ["goldens"], "done but not requested"],
    ["a negative time", "load.data.sceneMs", -1, "report.load.data.sceneMs"],
    ["a frame label that claims more", "frames.data.label", "meets 60 fps", "report.frames.data.label"],
    ["a renderer of another kind", "frames.data.rendererKind", "none", "report.frames.data.rendererKind"],
    ["a missing rollout row", "rollouts.data.runs.0.rows", valid.rollouts.data!.runs[0]!.rows.slice(1), "one row per rollout"],
  ];
  it.each(rejected)("rejects %s", (_name, path, value, error) => {
    expect(validateReport(withValue(valid, path, value)).join("\n")).toContain(error);
  });

  it.each([null, undefined, [], "text", 1])("rejects %j", (value) => {
    expect(validateReport(value)).not.toEqual([]);
  });
});

describe("reportFailures", () => {
  it("names an altered golden with its expected and actual value", () => {
    const { id, expected } = results[13]!;
    const actual = altered(expected);
    const bad = withValue(valid, "goldens.data.results.13", { ...results[13]!, actual, status: "fail", reason: "the values differ" });
    expect(validateReport(bad)).toEqual([]);
    expect(reportFailures(bad)).toEqual([`golden ${id}: fail, expected ${expected}, actual ${actual} (the values differ)`]);
  });

  const failing: readonly (readonly [name: string, path: string, value: unknown, failure: string])[] = [
    ["a golden that did not run", "goldens.data.results.13", { ...results[13]!, actual: null, status: "not run", reason: "no file" }, "not run"],
    ["a requested section that did not run", "load", { status: "not run", reason: "no iframe", data: null }, "load: not run (no iframe)"],
    ["goldens computed outside a worker", "goldens.data.inWorker", false, "not computed in a worker"],
    ["a gzip fixture that decodes to other bytes", "gzip.data.fixtureBytesEqual", false, "gzip"],
    ["another weight hash in the timed runs", "training.data.weightHash", "0".repeat(16), "training: weight hash"],
    ["a weight hash that changes between runs", "training.data.sameHashEveryRun", false, "training: weight hash changed"],
    ["another rollout hash", "rollouts.data.runs.0.combinedHash", "0".repeat(16), "rollouts P, 1 worker(s): hash"],
    ["a replay that misses its demo's hash", "rollouts.data.runs.1.rows.4.demoHashMatches", false, "rollout 4 misses"],
  ];
  it.each(failing)("reports %s", (_name, path, value, failure) => {
    expect(reportFailures(withValue(valid, path, value)).join("\n")).toContain(failure);
  });
});

describe("statsOf", () => {
  it("gives n, min, median, p95 and max without changing its input", () => {
    const samples = [5, 1, 4, 2, 3];
    expect(statsOf(samples)).toEqual({ n: 5, min: 1, median: 3, p95: 5, max: 5 });
    expect(samples).toEqual([5, 1, 4, 2, 3]);
    expect(statsOf([7])).toEqual({ n: 1, min: 7, median: 7, p95: 7, max: 7 });
    expect(statsOf([10, 9, 2, 1]).median).toBe(9); // sorted[floor(n / 2)], numeric order
    expect(statsOf(Array.from({ length: 20 }, (_, i) => i + 1)).p95).toBe(19);
    expect(() => statsOf([])).toThrow(RangeError);
  });
});

describe("frame-rate labels", () => {
  it.each([
    ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", "software"],
    ["llvmpipe (LLVM 15.0.7, 256 bits)", "software"],
    ["ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)", "software"],
    ["Apple GPU", "masked"],
    ["ANGLE (Intel, Intel(R) UHD Graphics (0x00009A60) Direct3D11 vs_5_0 ps_5_0, D3D11)", "hardware"],
    ["", "none"],
    [null, "none"],
  ] as const)("classifyRenderer(%j) is %s", (renderer, kind) => {
    expect(classifyRenderer(renderer)).toBe(kind);
  });

  it("only a GPU in a browser that is not automated gets a verdict", () => {
    for (const kind of ["hardware", "software", "masked", "none"] as const satisfies readonly RendererKind[]) {
      for (const automated of [true, false]) {
        for (const met of [true, false]) {
          const label = frameLabel(kind, automated, met);
          const name = `${kind}, automated ${automated}, criteria met ${met}`;
          if (kind === "hardware" && !automated) expect(label, name).toBe(met ? "meets 60 fps" : "does not meet 60 fps");
          else expect(label, name).toMatch(/: not a 60 fps verdict$/);
        }
      }
    }
  });
});

describe("parseParams", () => {
  it("reads the documented parameters", () => {
    expect(parseParams("")).toEqual({ mode: "full", requested: FULL_SECTIONS, repeats: 5, error: null });
    expect(parseParams("?mode=goldens")).toEqual({ mode: "goldens", requested: GOLDENS_SECTIONS, repeats: 5, error: null });
    expect(parseParams("?sections=training,gzip&repeats=50")).toEqual({ mode: "full", requested: ["gzip", "training"], repeats: 50, error: null });
  });

  it.each(["?mode=fast", "?mode=", "?sections=goldens,typo", "?sections=", "?repeats=0", "?repeats=51", "?repeats=5x", "?repeats=-1", "?repeat=3", "?mode=full&mode=goldens"])(
    "refuses %s",
    (search) => {
      expect(parseParams(search).error).not.toBeNull();
    },
  );
});
