import { describe, expect, it } from "vitest";
import { Policy, policyHash, type PolicyData } from "../../../src/core/policy.js";
import { DEFAULT_TRAIN_CONFIG, Trainer, trainPolicy, type TrainConfig } from "../../../src/core/train.js";
import {
  BLOCK_START_XY,
  DEMO_TRAIN_UPDATES,
  HOME_EE,
  STATE_STD_FLOORS,
  TARGET_XY,
  cleanDemos,
  demoTrainConfig,
  measureFit,
  parseDemoFile,
  trainOnDemos,
  type FitReport,
  type RecordedDemo,
} from "../../../src/sim/index.js";
import { SAMPLE_3L2R, SAMPLE_SAME, readRepoText } from "./helpersDivergence.js";

/**
 * The pipeline demos -> clean samples -> training -> fit report. Trains only on
 * the scripted sample files and on hand-made demos, never on a recording of a
 * person, and never runs a trained policy in the scene.
 */

const TIMEOUT_MS = 120_000;
const SHORT: TrainConfig = { ...DEFAULT_TRAIN_CONFIG, epochs: 6 };

function load(file: string): RecordedDemo[] {
  const parsed = parseDemoFile(readRepoText(file));
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.scheme).toBe("hover-auto");
  return parsed.demos;
}
const SAME = load(SAMPLE_SAME);
const BOTH = [...SAME, ...load(SAMPLE_3L2R)];

/** An open-gripper demo of `moves` moving ticks, each followed by an idle one. Row values differ, so a lost or repeated row shows. */
function movingDemo(moves: number): RecordedDemo {
  const actions: number[][] = [];
  const states: number[][] = [];
  for (let i = 0; i < moves; i++) {
    const state = [HOME_EE[0] + i * 0.001, HOME_EE[1], HOME_EE[2], 0, BLOCK_START_XY[0], BLOCK_START_XY[1], 0.02, TARGET_XY[0], TARGET_XY[1]];
    actions.push([0.001 + i * 0.00001, 0, 0], [0, 0, 0]);
    states.push(state, state);
  }
  return { actions, states, finalStateHash: "0000000000000000", endReason: "finish" };
}

/** Fit of a policy on the cleaned samples, put together from the parts. */
function fitOf(demos: readonly RecordedDemo[], policy: PolicyData): FitReport {
  const { dataset, isChange } = cleanDemos(demos, "hover-auto");
  const p = new Policy(policy);
  return measureFit(dataset, isChange, (state, out) => p.act(state, out));
}

describe("demoTrainConfig", () => {
  it("aims for 4,000 weight updates", () => {
    expect(DEMO_TRAIN_UPDATES).toBe(4000);
  });

  it.each([
    [1, 4000],
    [64, 4000],
    [65, 2000],
    [287, 800], // sample-same
    [551, 445], // sample-3left2right
    [838, 286], // both
    [2_500, 100], // the size DEFAULT_TRAIN_CONFIG was measured on
    [255_936, 2], // 3,999 updates per epoch: one epoch is not enough
    [256_000, 1],
    [10_000_000, 1], // never 0 epochs
  ])("%d samples: %d epochs, all else from the default settings", (samples, epochs) => {
    expect(demoTrainConfig(samples)).toStrictEqual({ ...DEFAULT_TRAIN_CONFIG, epochs });
    expect(demoTrainConfig(samples, -7)).toStrictEqual({ ...DEFAULT_TRAIN_CONFIG, epochs, seed: -7 });
    const perEpoch = Math.ceil(samples / DEFAULT_TRAIN_CONFIG.batchSize);
    expect(epochs * perEpoch).toBeGreaterThanOrEqual(DEMO_TRAIN_UPDATES);
    expect((epochs - 1) * perEpoch).toBeLessThan(DEMO_TRAIN_UPDATES);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses %d samples", (samples) => {
    expect(() => demoTrainConfig(samples)).toThrow(RangeError);
  });
});

describe("trainOnDemos", () => {
  it("is deterministic and uses demoTrainConfig for the kept samples when no settings are given", () => {
    const a = trainOnDemos(SAME, "hover-auto");
    const b = trainOnDemos(SAME, "hover-auto", demoTrainConfig(287));
    // Recorded in Node 22 (V8) on 2026-12-25, when the ee_z floor went from
    // 10 mm to 1 mm and the training from 100 epochs to about 4,000 updates.
    expect(policyHash(a.policy)).toBe("78ce97b20b0b218c");
    expect(policyHash(b.policy)).toBe(policyHash(a.policy));
    expect(b).toStrictEqual(a);
    expect(a.epochLoss.length).toBe(800);
    expect(a.counts.kept).toBe(287);
    expect(a.fit.gripper.closes.count).toBe(a.counts.closes);
    expect(a.fit.gripper.opens.count).toBe(a.counts.opens);
  }, TIMEOUT_MS);

  it("a different seed gives a different policy", () => {
    const hash = (seed: number): string => policyHash(trainOnDemos(SAME, "hover-auto", { ...SHORT, seed }).policy);
    expect(hash(2)).not.toBe(hash(1));
  }, TIMEOUT_MS);

  // 287 and 838 samples: neither is a multiple of the batch size, 64.
  it.each([
    ["sample-same", SAME, 287],
    ["both sample files", BOTH, 838],
  ] as const)("trains on exactly the cleaned samples: %s", (_name, demos, kept) => {
    const result = trainOnDemos(demos, "hover-auto", SHORT);
    const clean = cleanDemos(demos, "hover-auto");
    expect(clean.dataset.count).toBe(kept);
    const direct = trainPolicy(clean.dataset, SHORT);
    expect(policyHash(result.policy)).toBe(policyHash(direct.policy));
    expect(result.epochLoss).toStrictEqual(direct.epochLoss);
    expect(result.counts).toStrictEqual(clean.counts);
    expect(result.fit).toStrictEqual(fitOf(demos, direct.policy));
    expect(result.fit.motion.samples).toBe(kept);
    expect(result.policy.input.std[2]).toBe(STATE_STD_FLOORS[2]); // the floors are in use
  }, TIMEOUT_MS);

  it.each([1, 2, 63, 64, 65, 130])("works with %d samples left, none added", (kept) => {
    const demos = [movingDemo(kept)];
    const result = trainOnDemos(demos, "hover-auto", { ...SHORT, epochs: 2 });
    expect(result.counts).toStrictEqual({ total: 2 * kept, automatic: 0, idle: kept, moving: kept, closes: 0, opens: 0, kept });
    expect(result.fit.motion.samples).toBe(kept);
    expect(result.fit.gripper.changes).toStrictEqual({ count: 0, wrong: 0, wrongShare: "none" });
    const direct = trainPolicy(cleanDemos(demos, "hover-auto").dataset, { ...SHORT, epochs: 2 });
    expect(policyHash(result.policy)).toBe(policyHash(direct.policy));
  }, TIMEOUT_MS);

  it("tells closes from opens: a demo cut off just after its close has one close and no open", () => {
    const demo = SAME[0]!;
    const end = demo.actions.findIndex((a) => a[2] === 1) + 1;
    expect(end).toBeGreaterThan(1);
    const cut = { ...demo, actions: demo.actions.slice(0, end), states: demo.states.slice(0, end) };
    const { counts, fit } = trainOnDemos([cut], "hover-auto", { ...SHORT, epochs: 1 });
    expect([counts.closes, counts.opens]).toStrictEqual([1, 0]);
    expect(fit.gripper.closes.count).toBe(1);
    expect(fit.gripper.opens).toStrictEqual({ count: 0, wrong: 0, wrongShare: "none" });
  }, TIMEOUT_MS);

  it("equals a Trainer driven by the caller, however the epochs are split", () => {
    const whole = trainOnDemos(SAME, "hover-auto", SHORT);
    for (const parts of [[6], [1, 2, 3], [1, 1, 1, 1, 1, 1]]) {
      const trainer = new Trainer(cleanDemos(SAME, "hover-auto").dataset, SHORT);
      for (const n of parts) expect(trainer.runEpochs(n)).toBe(n);
      expect(trainer.done).toBe(true);
      expect(policyHash(trainer.policy())).toBe(policyHash(whole.policy));
      expect(trainer.epochLoss).toStrictEqual(whole.epochLoss);
    }
  }, TIMEOUT_MS);

  it("stops when the callback returns false and still reports the fit", () => {
    const calls: [number, number, number][] = [];
    const stopped = trainOnDemos(SAME, "hover-auto", SHORT, (epoch, epochs, loss) => {
      calls.push([epoch, epochs, loss]);
      return epoch < 3;
    });
    expect(stopped.epochLoss.length).toBe(3);
    expect(calls).toStrictEqual(Array.from(stopped.epochLoss, (loss, i) => [i + 1, 6, loss]));
    // Stopping after 3 epochs is the same as asking for 3.
    const three = trainOnDemos(SAME, "hover-auto", { ...SHORT, epochs: 3 });
    expect(stopped).toStrictEqual(three);
    expect(stopped.fit).toStrictEqual(fitOf(SAME, stopped.policy));
  }, TIMEOUT_MS);

  it("a callback that returns nothing does not stop or change the training", () => {
    let calls = 0;
    const watched = trainOnDemos(SAME, "hover-auto", SHORT, () => {
      calls++;
    });
    expect(calls).toBe(6);
    expect(watched).toStrictEqual(trainOnDemos(SAME, "hover-auto", SHORT));
  }, TIMEOUT_MS);
});
