import { describe, expect, it } from "vitest";
import { hashFloat64 } from "../src/core/hash.js";
import { Policy, policyHash } from "../src/core/policy.js";
import { trainPolicy, type Dataset, type TrainConfig } from "../src/core/train.js";
import { clusteredScenes, MAX_STEP, norm2d, recordDemos, rollout } from "./fixtures/planarTask.js";

const STEPS = 300;
const CFG: TrainConfig = { hidden: [64, 64], epochs: 100, batchSize: 64, learningRate: 2e-3, seed: 11 };

function fiveDemos(): Dataset {
  return recordDemos(clusteredScenes(5, 3), STEPS, 0, 4);
}

describe("training determinism", () => {
  it("same demos and seed give the same weight hash", () => {
    const d = fiveDemos();
    const a = trainPolicy(d, { ...CFG, epochs: 5 });
    const b = trainPolicy(d, { ...CFG, epochs: 5 });
    expect(policyHash(a.policy)).toBe(policyHash(b.policy));
    expect(Array.from(a.epochLoss)).toEqual(Array.from(b.epochLoss));
  });

  it("a different seed gives a different hash", () => {
    const d = fiveDemos();
    const a = trainPolicy(d, { ...CFG, epochs: 2 });
    const b = trainPolicy(d, { ...CFG, epochs: 2, seed: CFG.seed + 1 });
    expect(policyHash(a.policy)).not.toBe(policyHash(b.policy));
  });

  it("generates the golden dataset (separates fixture changes from trainer changes)", () => {
    const d = fiveDemos();
    expect(hashFloat64(d.inputs, d.targets)).toBe(GOLDEN_DATASET_HASH);
  });

  it("matches the golden weight hash", () => {
    // If this fails after an intentional change to training maths, update the
    // value and say why in the commit. An unintentional failure means results
    // (and every shared experiment) silently changed.
    const r = trainPolicy(fiveDemos(), { ...CFG, epochs: 3 });
    expect(policyHash(r.policy)).toBe(GOLDEN_WEIGHT_HASH);
  });

  it("does not mutate the dataset", () => {
    const d = fiveDemos();
    const before = [d.inputs.slice(), d.targets.slice()];
    trainPolicy(d, { ...CFG, epochs: 1 });
    expect(d.inputs).toEqual(before[0]);
    expect(d.targets).toEqual(before[1]);
  });
});

describe("policy sanity (toy task)", () => {
  const d = fiveDemos();
  const { policy, epochLoss } = trainPolicy(d, CFG);
  const pi = new Policy(policy);

  it("training loss falls substantially", () => {
    expect(epochLoss[epochLoss.length - 1]!).toBeLessThan(epochLoss[0]! * 0.2);
  });

  it("reproduces its own demo actions on demo states", () => {
    let motionErr = 0;
    let gripWrong = 0;
    const out = new Float64Array(3);
    for (let r = 0; r < d.count; r++) {
      pi.act(d.inputs.subarray(r * 7, r * 7 + 7), out);
      motionErr += norm2d(out[0]! - d.targets[r * 3]!, out[1]! - d.targets[r * 3 + 1]!);
      // out[2] is the probability of "close"; targets are 0 or 1.
      if (out[2]! > 0.5 !== d.targets[r * 3 + 2]! > 0.5) gripWrong++;
    }
    // Mean motion error under 15% of a full step; grip command right >= 98% of the time.
    expect(motionErr / d.count).toBeLessThan(0.15 * MAX_STEP);
    expect(gripWrong / d.count).toBeLessThan(0.02);
  });

  it("completes the task closed-loop from the demonstrated starts, across seeds", () => {
    // Asserted over several seeds so one unlucky initialisation cannot trip it.
    // Measured: seeds 11, 12, 14, 15 succeed 5/5 and seed 13 fails 0/5 (see README).
    const scenes = clusteredScenes(5, 3);
    let total = 0;
    for (const seed of [11, 12, 13, 14, 15]) {
      const p = seed === CFG.seed ? pi : new Policy(trainPolicy(d, { ...CFG, seed }).policy);
      total += scenes.filter((s) => rollout(s, 400, (st) => p.act(st))).length;
    }
    expect(total).toBeGreaterThanOrEqual(15);
  }, 60_000);

  it("returns a probability for the binary gripper output", () => {
    const out = pi.act(d.inputs.subarray(0, 7));
    expect(out[2]).toBeGreaterThanOrEqual(0);
    expect(out[2]).toBeLessThanOrEqual(1);
  });
});

describe("input validation", () => {
  it("rejects malformed datasets and configs", () => {
    const d = fiveDemos();
    expect(() => trainPolicy({ ...d, count: d.count + 1 }, CFG)).toThrow(RangeError);
    const bad = d.inputs.slice();
    bad[3] = Number.NaN;
    expect(() => trainPolicy({ ...d, inputs: bad }, CFG)).toThrow(/non-finite/);
    expect(() => trainPolicy(d, { ...CFG, batchSize: 0 })).toThrow(RangeError);
    expect(() => trainPolicy(d, { ...CFG, learningRate: 0 })).toThrow(RangeError);
    const halfGrip = d.targets.slice();
    halfGrip[2] = 0.5;
    expect(() => trainPolicy({ ...d, targets: halfGrip }, CFG)).toThrow(/expected 0 or 1/);
    expect(() => trainPolicy({ ...d, binaryOutputs: [3] }, CFG)).toThrow(/out of range/);
  });

  it("stops early when the callback returns false", () => {
    const seen: number[] = [];
    const r = trainPolicy(fiveDemos(), CFG, (e) => {
      seen.push(e);
      return e < 3;
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(r.epochLoss.length).toBe(3);
  });
});

// Recorded in Node 22 (V8).
const GOLDEN_WEIGHT_HASH = "f4248fb528d709b3";
const GOLDEN_DATASET_HASH = "1b0700036b1e2ba1";
