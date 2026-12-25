import { describe, expect, it } from "vitest";
import { DEFAULT_TRAIN_CONFIG, validateTrainConfig } from "../src/core/train.js";

describe("default training settings", () => {
  it("are pinned: changing one changes every policy trained without explicit settings", () => {
    expect(DEFAULT_TRAIN_CONFIG).toStrictEqual({ hidden: [64, 64], epochs: 100, batchSize: 64, learningRate: 0.002, seed: 1 });
    expect(() => validateTrainConfig(DEFAULT_TRAIN_CONFIG)).not.toThrow();
  });
});
