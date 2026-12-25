import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Policy } from "../../src/core/policy.js";
import type { Dataset } from "../../src/core/train.js";
import { GRIPPER_ACTION_INDEX, MAX_EE_STEP, POLICY_CLOSE_THRESHOLD, STATE_SIZE } from "../../src/sim/index.js";
import { DEMO_WEIGHTS_HASH } from "../../src/web/selfcheck/expected.js";
import { SAMPLE_FILE_NAMES, TRAINING_SAMPLES, sampleDemos, trainDemoPolicy, trainingSet, type SampleTexts } from "../../src/web/selfcheck/workloads.js";

/**
 * Policy sanity on the two sample demo files (10 scripted demos on the real
 * scene, 2,332 ticks, padded to 2,500 samples by repeating the first rows; none
 * recorded by a person): the training workload of the browser self-check and of
 * `npm run bench`, trained once.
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
 * can start a grasp.
 *
 * A good fit is NOT task success. In closed loop this policy never lifted the
 * block: 0 of 20 rollouts, all identical because every self-check rollout uses
 * the default block start (workload P in src/web/selfcheck/workloads.ts;
 * recorded in bench/results/browsers.json).
 */

const TRAIN_TIMEOUT_MS = 120_000;
/** Largest accepted mean motion error, as a fraction of MAX_EE_STEP. */
const MOTION_LIMIT = 0.15;

type Act = (state: Float64Array, out: Float64Array) => void;

interface Fit {
  /** Mean length of (dx, dy) predicted minus recorded over all samples, as a fraction of MAX_EE_STEP. */
  readonly motionError: number;
  /** The same over the samples whose recorded (dx, dy) is not zero. */
  readonly movingError: number;
  readonly movingSamples: number;
  /** Share of samples with the wrong gripper command. */
  readonly gripperWrong: number;
}

function measureFit(d: Dataset, act: Act): Fit {
  const out = new Float64Array(d.outputSize);
  let error = 0;
  let movingError = 0;
  let movingSamples = 0;
  let gripperWrong = 0;
  for (let r = 0; r < d.count; r++) {
    act(d.inputs.subarray(r * d.inputSize, (r + 1) * d.inputSize), out);
    const target = d.targets.subarray(r * d.outputSize, (r + 1) * d.outputSize);
    const e = Math.hypot(out[0]! - target[0]!, out[1]! - target[1]!) / MAX_EE_STEP;
    error += e;
    if (target[0] !== 0 || target[1] !== 0) {
      movingError += e;
      movingSamples++;
    }
    // The gripper output is the probability of "close", judged by the same threshold as in a rollout.
    // The recorded target is exactly 0 or 1, so 0.5 only tells the two apart; it is not that threshold.
    if (out[GRIPPER_ACTION_INDEX]! > POLICY_CLOSE_THRESHOLD !== target[GRIPPER_ACTION_INDEX]! > 0.5) gripperWrong++;
  }
  return { motionError: error / d.count, movingError: movingError / movingSamples, movingSamples, gripperWrong: gripperWrong / d.count };
}

const demoText = (name: string): string => readFileSync(new URL(`../../bench/prototype/${name}.demos.json`, import.meta.url), "utf8");

describe("policy sanity (scripted sample demos)", () => {
  let data: Dataset;
  let weightHash: string;
  let fit: Fit;
  let zeroMotion: Fit;

  beforeAll(() => {
    const texts = Object.fromEntries(SAMPLE_FILE_NAMES.map((name) => [name, demoText(name)])) as SampleTexts;
    data = trainingSet(sampleDemos(texts));
    const trained = trainDemoPolicy(data);
    weightHash = trained.weightHash;
    const policy = new Policy(trained.policy);
    fit = measureFit(data, (state, out) => policy.act(state, out));
    zeroMotion = measureFit(data, (_state, out) => out.fill(0));
  }, TRAIN_TIMEOUT_MS);

  it("trains on 2,500 samples of the real 9-number state", () => {
    expect(data.inputSize).toBe(STATE_SIZE);
    expect(data.count).toBe(TRAINING_SAMPLES);
    // trainingSet() always pads to TRAINING_SAMPLES; the literal notices a changed constant.
    expect(data.count).toBe(2_500);
  });

  it("gives the weights the self-check and the benchmark expect", () => {
    expect(weightHash).toBe(DEMO_WEIGHTS_HASH);
  });

  it("reproduces the recorded motion", () => {
    expect(fit.motionError).toBeLessThan(MOTION_LIMIT);
  });

  it("holds the recorded gripper command between changes", () => {
    expect(fit.gripperWrong).toBeLessThan(0.02);
  });

  it("a policy that never moves fails the motion limit", () => {
    expect(zeroMotion.motionError).toBeGreaterThan(MOTION_LIMIT);
  });

  it("on moving samples, has under half the error of a policy that never moves", () => {
    expect(fit.movingSamples).toBeGreaterThan(0);
    expect(fit.movingError).toBeLessThan(0.5 * zeroMotion.movingError);
  });
});
