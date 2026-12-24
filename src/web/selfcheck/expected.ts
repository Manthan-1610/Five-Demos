/**
 * Expected values of the browser self-check (selfcheck.html). No DOM and no
 * node:* use, so a Node test can recompute every value.
 *
 * The finalStateHash values of the committed demos are NOT listed here: they
 * are read from the demo files at run time. All other values were recorded in
 * Node 22 (V8). A mismatch means an engine, or a code change, gives different
 * results; never edit a value just to make a check pass.
 */
import type { TrainConfig } from "../../core/train.js";
import { ROLLOUTS } from "./plan.js";
import type { GoldenResult } from "./report.js";

/** Spike scene (assets/scenes/so101_block_web.xml): stateHash() right after loading, ctrl at its default of zero. */
export const SPIKE_RESET_HASH = "5ead5bac00f8a5a2";
/** The same scene after step(SPIKE_STEPS), ctrl still zero. */
export const SPIKE_STEPS = 1000;
export const SPIKE_1000_HASH = "d6c4008b2c70fca5";
/** Prototype scene: tick-0 stateHash() of keyframe "home". */
export const HOME_HASH = "1808baf5708e8723";

/**
 * Toy task (test/fixtures/planarTask.ts):
 * recordDemos(clusteredScenes(scenes, sceneSeed), steps, noise, demoSeed).
 */
export const TOY_DATA = { scenes: 5, sceneSeed: 3, steps: 300, noise: 0, demoSeed: 4 } as const;
export const TOY_TRAIN: Readonly<TrainConfig> = { hidden: [64, 64], epochs: 3, batchSize: 64, learningRate: 2e-3, seed: 11 };
/** hashFloat64(inputs, targets) of the toy dataset. */
export const TOY_DATASET_HASH = "1b0700036b1e2ba1";
/** policyHash() after training on it with TOY_TRAIN. */
export const TOY_WEIGHTS_HASH = "f4248fb528d709b3";

/** detExp inputs and the IEEE 754 bit patterns of the results. */
export const DETEXP_CASES: readonly (readonly [x: number, bits: string])[] = [
  [-744, "0000000000000002"],
  [-740, "0000000000000055"],
  [-3.25, "3fa3da368521902d"],
  [-0.5, "3fe368b2fc6f960a"],
  [0.1, "3ff1aec7b35a00d4"],
  [1, "4005bf0a8b14576a"],
  [2.5, "40285d6fd931e0bb"],
  [10, "40d5829dcf950560"],
  [123.456, "4b11428e1cbc0143"],
  [709.7, "7fed75ae7a50ee14"],
];

/** policyHash() of the policy trained on the 2,500 demo samples (workloads.ts: trainingSet, DEMO_TRAIN). */
export const DEMO_WEIGHTS_HASH = "868d2a40951bbee2";
/** combinedHash() of the final states of the 20 policy rollouts (workloads.ts, workload P) with that policy. */
export const POLICY_ROLLOUTS_HASH = "fb7ee9fdc84dd547";

/** Label and expected value of a golden; the demos' values are known only once their file is read. */
export function goldenInfo(id: string): { label: string; expected: string | null } {
  if (id.startsWith("detexp:")) {
    const [x, bits] = DETEXP_CASES[Number(id.slice(7))]!;
    return { label: `detExp(${x}), bit pattern`, expected: bits };
  }
  if (id.startsWith("demo:")) {
    const [, name, i] = id.split(":");
    return { label: `replay of ${name} demo ${i}: final state hash`, expected: null };
  }
  switch (id) {
    case "dataset:toy":
      return { label: "toy training data hash", expected: TOY_DATASET_HASH };
    case "weights:toy":
      return { label: `toy weight hash after ${TOY_TRAIN.epochs} epochs`, expected: TOY_WEIGHTS_HASH };
    case "state:spike-reset":
      return { label: "spike scene state hash after loading", expected: SPIKE_RESET_HASH };
    case "state:spike-1000":
      return { label: `spike scene state hash after ${SPIKE_STEPS} steps`, expected: SPIKE_1000_HASH };
    case "state:home":
      return { label: "prototype scene state hash at home", expected: HOME_HASH };
    case "weights:demos":
      return { label: "weight hash after 100 epochs on 2,500 demo samples", expected: DEMO_WEIGHTS_HASH };
    case "rollouts:policy":
      return { label: `combined final state hash of ${ROLLOUTS} policy rollouts`, expected: POLICY_ROLLOUTS_HASH };
    default:
      throw new Error(`unknown golden "${id}"`);
  }
}

/** A golden without a computed value. */
export function notRunGolden(id: string, reason: string, expected?: string): GoldenResult {
  const d = goldenInfo(id);
  return { id, label: d.label, expected: expected ?? d.expected ?? "unknown: the demo file was not read", actual: null, status: "not run", reason };
}
