/**
 * Training-time benchmark for the design doc's budget:
 * "Training on five demos: under 5 seconds, for about 2,500 samples
 *  (5 demos of about 10 s at 50 Hz)."
 *
 * Usage: npm run bench            report only
 *        npm run bench -- --check exit 1 if the median exceeds budget + 20%
 *
 * Wall-clock timing lives here, outside the core, on purpose: the core never
 * reads the clock.
 */
import { performance } from "node:perf_hooks";
import { trainPolicy, type TrainConfig } from "../src/core/train.js";
import { clusteredScenes, recordDemos } from "../test/fixtures/planarTask.js";

const BUDGET_MS = 5000;
const TOLERANCE = 1.2;
const RUNS = 5;

const data = recordDemos(clusteredScenes(5, 3), 500, 0, 4); // 5 x 500 = 2,500 samples
const cfg: TrainConfig = { hidden: [64, 64], epochs: 100, batchSize: 64, learningRate: 2e-3, seed: 11 };

const times: number[] = [];
let finalLoss = 0;
for (let i = 0; i < RUNS; i++) {
  const t0 = performance.now();
  const r = trainPolicy(data, cfg);
  times.push(performance.now() - t0);
  finalLoss = r.epochLoss[r.epochLoss.length - 1]!;
}
const sorted = [...times].sort((a, b) => a - b);
const median = sorted[Math.floor(RUNS / 2)]!;
const perEpoch = median / cfg.epochs;

const report = {
  samples: data.count,
  network: [data.inputSize, ...cfg.hidden, data.outputSize].join("-"),
  epochs: cfg.epochs,
  batchSize: cfg.batchSize,
  coldRunMs: Math.round(times[0]!),
  medianMs: Math.round(median),
  msPerEpoch: Number(perEpoch.toFixed(2)),
  epochsThatFitBudget: Math.floor(BUDGET_MS / perEpoch),
  budgetMs: BUDGET_MS,
  finalLoss: Number(finalLoss.toExponential(3)),
  node: process.version,
};
console.log(JSON.stringify(report, null, 2));

if (process.argv.includes("--check") && median > BUDGET_MS * TOLERANCE) {
  console.error(`FAIL: median ${Math.round(median)} ms exceeds budget ${BUDGET_MS} ms by more than 20%`);
  process.exit(1);
}
