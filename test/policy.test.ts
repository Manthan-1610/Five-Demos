import { describe, expect, it } from "vitest";
import { Policy, policyFromJson, policyHash, policyToJson, validatePolicyData } from "../src/core/policy.js";
import { Trainer, trainPolicy, type TrainConfig } from "../src/core/train.js";
import { clusteredScenes, recordDemos } from "./fixtures/planarTask.js";

const CFG: TrainConfig = { hidden: [16, 16], epochs: 5, batchSize: 32, learningRate: 2e-3, seed: 3 };
const data = recordDemos(clusteredScenes(3, 1), 100, 0, 2);

describe("Trainer", () => {
  it("gives the same result however the epochs are split into calls", () => {
    const whole = trainPolicy(data, CFG);
    const t = new Trainer(data, CFG);
    expect(t.runEpochs(2)).toBe(2);
    expect(t.runEpochs(1)).toBe(1);
    expect(t.runEpochs(10)).toBe(2); // capped at config.epochs
    expect(t.done).toBe(true);
    expect(t.runEpochs(1)).toBe(0);
    expect(policyHash(t.policy())).toBe(policyHash(whole.policy));
    expect(Array.from(t.epochLoss)).toEqual(Array.from(whole.epochLoss));
  });

  it("returns snapshots that later training does not change", () => {
    const t = new Trainer(data, CFG);
    t.runEpochs(1);
    const snap = t.policy();
    const h = policyHash(snap);
    t.runEpochs(1);
    expect(policyHash(snap)).toBe(h);
  });
});

describe("Policy data", () => {
  const p = trainPolicy(data, CFG).policy;

  it("round-trips bit-exactly through JSON text", () => {
    const back = policyFromJson(JSON.parse(JSON.stringify(policyToJson(p))));
    expect(policyHash(back)).toBe(policyHash(p));
  });

  it("copies its data, so mutating the source does not change behaviour", () => {
    const src = { ...p, params: p.params.slice() };
    const pi = new Policy(src);
    const before = Array.from(pi.act(data.inputs.subarray(0, 7)));
    src.params.fill(0);
    expect(Array.from(pi.act(data.inputs.subarray(0, 7)))).toEqual(before);
  });

  it("rejects a state of the wrong length", () => {
    expect(() => new Policy(p).act(new Float64Array(6))).toThrow(/length 7/);
  });

  it("rejects inconsistent policy data", () => {
    expect(() => validatePolicyData({ ...p, params: p.params.subarray(1) })).toThrow(/parameters/);
    expect(() => validatePolicyData({ ...p, binaryOutputs: [7] })).toThrow(/binaryOutputs/);
    expect(() => validatePolicyData({ ...p, input: { mean: p.input.mean, std: new Float64Array(7) } })).toThrow(/std/);
    const nan = p.params.slice();
    nan[0] = Number.NaN;
    expect(() => validatePolicyData({ ...p, params: nan })).toThrow(/non-finite/);
  });

  it("rejects malformed or hostile policy files", () => {
    const good = policyToJson(p);
    const bad: unknown[] = [
      null,
      "x",
      [],
      { ...good, format: "other" },
      { ...good, version: 2 },
      { ...good, sizes: [7, 1e9, 3] },
      { ...good, sizes: "7,16,16,3" },
      { ...good, params: good.params.map(String) },
      { ...good, params: good.params.slice(1) },
      { ...good, input: null },
    ];
    for (const v of bad) expect(() => policyFromJson(v)).toThrow(RangeError);
  });
});
