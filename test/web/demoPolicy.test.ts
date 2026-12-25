import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Policy } from "../../src/core/policy.js";
import type { Dataset } from "../../src/core/train.js";
import { STATE_SIZE, classifyDemos, measureFit, parseDemoFile, type FitReport } from "../../src/sim/index.js";
import { DEMO_WEIGHTS_HASH } from "../../src/web/selfcheck/expected.js";
import {
  DEMO_TRAIN,
  SAMPLE_FILE_NAMES,
  TRAINING_SAMPLES,
  sampleDemos,
  trainDemoPolicy,
  trainingSet,
  type SampleTexts,
} from "../../src/web/selfcheck/workloads.js";

/**
 * Policy sanity on the two sample demo files (10 scripted demos on the real
 * scene, 2,332 ticks, padded to 2,500 samples by repeating the first rows; none
 * recorded by a person): the training workload of the browser self-check and of
 * `npm run bench`, trained once. That workload is a frozen speed and
 * determinism reference on raw ticks; the learning pipeline, which trains on
 * cleaned samples, is trainOnDemos() (test/sim/prototype/trainOnDemos.test.ts).
 *
 * Most samples have no planar motion (the gripper waits or moves vertically),
 * so a low average error alone is weak evidence: a policy that never moves
 * also scores fairly low. Its error is therefore checked beside the policy's.
 *
 * Measured 2026-12-24, as fractions of MAX_EE_STEP: mean motion error 0.087,
 * against 0.206 for a policy that never moves; on the samples with planar
 * motion only, 0.145 against 0.592. 65.2% of the samples have no planar
 * motion.
 *
 * The gripper command is wrong on 0.88% of the samples (22). Those are the
 * ticks where the recorded command changes: the policy misses all 20 closes and
 * opens in the demos, plus 2 in the repeated rows. A rule that repeats the
 * previous command scores the same, so this check does not show that the policy
 * can start a grasp. Which ticks are changes comes from the controller's own
 * rule (classifyDemos), not from comparing neighbouring rows.
 *
 * A good fit is NOT task success. In closed loop this policy never lifted the
 * block: 0 of 20 rollouts, all identical because every self-check rollout uses
 * the default block start (workload P in src/web/selfcheck/workloads.ts;
 * recorded in bench/results/browsers.json).
 */

const TRAIN_TIMEOUT_MS = 120_000;
/** Largest accepted mean motion error, as a fraction of MAX_EE_STEP. */
const MOTION_LIMIT = 0.15;

/** Ticks in the two files, before padding. */
const RAW_TICKS = 2_332;

/** The report's value over at least one sample. */
function measured(x: number | "none"): number {
  if (x === "none") throw new Error("nothing was measured");
  return x;
}

const demoText = (name: string): string => readFileSync(new URL(`../../bench/prototype/${name}.demos.json`, import.meta.url), "utf8");

describe("policy sanity (scripted sample demos)", () => {
  let data: Dataset;
  let weightHash: string;
  /** One mark per raw tick of the two files: true where the gripper command changes. */
  let rawChanges: boolean[];
  let fit: FitReport;
  let zeroMotion: FitReport;

  beforeAll(() => {
    const texts = Object.fromEntries(SAMPLE_FILE_NAMES.map((name) => [name, demoText(name)])) as SampleTexts;
    data = trainingSet(sampleDemos(texts));
    const trained = trainDemoPolicy(data);
    weightHash = trained.weightHash;
    rawChanges = SAMPLE_FILE_NAMES.flatMap((name) => {
      const parsed = parseDemoFile(texts[name]);
      if (!parsed.ok) throw new Error(`${name}: ${parsed.error}`);
      return classifyDemos(parsed.demos, parsed.scheme).flat();
    }).map((kind) => kind === "change");
    // The padded rows repeat the raw ticks from the first one.
    const isChange = Array.from({ length: data.count }, (_, r) => rawChanges[r % rawChanges.length]!);
    const policy = new Policy(trained.policy);
    fit = measureFit(data, isChange, (state, out) => policy.act(state, out));
    zeroMotion = measureFit(data, isChange, (_state, out) => out.fill(0));
  }, TRAIN_TIMEOUT_MS);

  it("trains on 2,500 samples of the real 9-number state", () => {
    expect(data.inputSize).toBe(STATE_SIZE);
    expect(data.count).toBe(TRAINING_SAMPLES);
    // trainingSet() always pads to TRAINING_SAMPLES; the literal notices a changed constant.
    expect(data.count).toBe(2_500);
  });

  it("uses the frozen settings", () => {
    expect(DEMO_TRAIN).toStrictEqual({ hidden: [64, 64], epochs: 100, batchSize: 64, learningRate: 0.002, seed: 11 });
  });

  it("gives the weights the self-check and the benchmark expect", () => {
    expect(weightHash).toBe(DEMO_WEIGHTS_HASH);
  });

  it("reproduces the recorded motion", () => {
    expect(measured(fit.motion.error)).toBeLessThan(MOTION_LIMIT);
    expect(measured(fit.motion.error).toFixed(3)).toBe("0.087");
  });

  it("holds the recorded gripper command between changes", () => {
    expect(measured(fit.gripper.overall.wrongShare)).toBeLessThan(0.02);
    expect(fit.gripper.elsewhere.wrong).toBe(0);
  });

  it("is wrong at every gripper change: 20 in the demos and 2 in the repeated rows", () => {
    expect(rawChanges.length).toBe(RAW_TICKS);
    expect(rawChanges.filter(Boolean).length).toBe(20);
    expect(rawChanges.slice(0, TRAINING_SAMPLES - RAW_TICKS).filter(Boolean).length).toBe(2);
    expect(fit.gripper.changes).toStrictEqual({ count: 22, wrong: 22, wrongShare: 1 });
    expect(fit.gripper.closes.count).toBe(11);
    expect(fit.gripper.opens.count).toBe(11);
    expect(fit.gripper.elsewhere.count).toBe(2_478);
    expect(fit.gripper.overall).toStrictEqual({ count: 2_500, wrong: 22, wrongShare: 0.0088 });
  });

  it("a policy that never moves fails the motion limit", () => {
    expect(measured(zeroMotion.motion.error)).toBeGreaterThan(MOTION_LIMIT);
    expect(measured(zeroMotion.motion.error).toFixed(3)).toBe("0.206");
  });

  it("on moving samples, has under half the error of a policy that never moves", () => {
    expect(fit.motion.movingSamples).toBe(869); // so 65.2% of the 2,500 have no planar motion
    expect(measured(fit.motion.movingError)).toBeLessThan(0.5 * measured(zeroMotion.motion.movingError));
    expect(measured(fit.motion.movingError).toFixed(3)).toBe("0.145");
    expect(measured(zeroMotion.motion.movingError).toFixed(3)).toBe("0.592");
  });
});
