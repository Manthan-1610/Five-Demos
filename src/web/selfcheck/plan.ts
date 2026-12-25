/**
 * Sizes and names of the self-check workloads, shared by the page and its
 * workers. Kept free of MuJoCo imports so the main thread does not load the
 * engine. What each workload does: workloads.ts.
 */
import { hashFloat64 } from "../../core/hash.js";
import type { TrainConfig } from "../../core/train.js";
import type { DEMO_FILE_NAMES } from "./report.js";

export type DemoFileName = (typeof DEMO_FILE_NAMES)[number];

/** The demo files used for training and workload C, in order. The founder's file is never trained on. */
export const SAMPLE_FILE_NAMES = ["sample-same", "sample-3left2right"] as const;

/**
 * Frozen speed and determinism reference: raw samples, idle and automatic ticks
 * included, padded to a fixed count. It is not the learning pipeline; learning
 * uses trainOnDemos() in src/sim/training.ts. Changing either constant changes
 * the expected hashes (expected.ts).
 */
export const TRAINING_SAMPLES = 2_500;
export const DEMO_TRAIN: Readonly<TrainConfig> = { hidden: [64, 64], epochs: 100, batchSize: 64, learningRate: 2e-3, seed: 11 };

export const ROLLOUTS = 20;
/** 500 ticks at 50 Hz = 10 s. */
export const TICKS = 500;

export type Workload = "P" | "C";
export const WORKLOADS: readonly Workload[] = ["P", "C"];
export const PROFILE_PARTS = ["physics only", "IK + physics", "policy inference only", "full"] as const;
export type ProfilePartName = (typeof PROFILE_PARTS)[number];

/** Hash over state hashes in the given order; each 16-digit hash counts as two 32-bit numbers. */
export function combinedHash(hashes: readonly string[]): string {
  const words = new Float64Array(2 * hashes.length);
  hashes.forEach((h, i) => {
    if (!/^[0-9a-f]{16}$/.test(h)) throw new Error(`combinedHash: "${h}" is not a state hash`);
    words[2 * i] = Number.parseInt(h.slice(0, 8), 16);
    words[2 * i + 1] = Number.parseInt(h.slice(8), 16);
  });
  return hashFloat64(words);
}

/** One line for a report; the name only when it says more than "Error". */
export const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  return err.name === "Error" ? err.message : `${err.name}: ${err.message}`;
};
