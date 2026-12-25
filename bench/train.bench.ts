/**
 * Training-time benchmark for the design doc's budget:
 * "Training on five demos: under 5 seconds, for about 2,500 samples
 *  (5 demos of about 10 s at 50 Hz) at 100 epochs."
 *
 * Times the demo training of the browser self-check, with the same code. The
 * data is every tick of the two sample demo files (10 scripted demos, 2,332
 * ticks; none recorded by a person), padded to 2,500 samples by repeating the
 * first rows, on the real 9-number state (network 9-64-64-3). Each timed run is
 * one trainDemoPolicy() call, which includes hashing the trained weights, as on
 * the self-check page.
 *
 * This is a frozen speed and determinism reference on raw, padded samples, not
 * the learning pipeline: learning uses trainOnDemos() in src/sim/training.ts.
 *
 * Usage: npm run bench            the time is report-only
 *        npm run bench -- --check also exit 1 if the median exceeds budget + 20%
 *
 * Drift always fails, with or without --check: exit 1 and no report if the
 * input size, the sample count or the weight hash of any run is not the
 * expected one, because the time would then be for another workload.
 *
 * Wall-clock timing lives here, outside the core, on purpose: the core never
 * reads the clock.
 */
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { STATE_SIZE } from "../src/sim/index.js";
import { DEMO_WEIGHTS_HASH } from "../src/web/selfcheck/expected.js";
import { DEMO_TRAIN, SAMPLE_FILE_NAMES, TRAINING_SAMPLES } from "../src/web/selfcheck/plan.js";
import { sampleDemos, trainDemoPolicy, trainingSet, type SampleTexts } from "../src/web/selfcheck/workloads.js";

const BUDGET_MS = 5000;
const TOLERANCE = 1.2;
const RUNS = 5;

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const demoText = (name: string): string => readFileSync(new URL(`./prototype/${name}.demos.json`, import.meta.url), "utf8");
const data = trainingSet(sampleDemos(Object.fromEntries(SAMPLE_FILE_NAMES.map((name) => [name, demoText(name)])) as SampleTexts));
const network = [data.inputSize, ...DEMO_TRAIN.hidden, data.outputSize].join("-");

if (data.inputSize !== STATE_SIZE) fail(`workload drift: input size is ${data.inputSize}, expected ${STATE_SIZE} (STATE_SIZE)`);
if (data.count !== TRAINING_SAMPLES) fail(`workload drift: sample count is ${data.count}, expected ${TRAINING_SAMPLES} (TRAINING_SAMPLES)`);

const times: number[] = [];
for (let i = 0; i < RUNS; i++) {
  const t0 = performance.now();
  const { weightHash } = trainDemoPolicy(data);
  times.push(performance.now() - t0);
  // trainingSet() always pads to TRAINING_SAMPLES, so the count check above cannot notice a changed constant; this one does.
  if (weightHash !== DEMO_WEIGHTS_HASH) {
    fail(
      `workload drift: weight hash of run ${i + 1} is ${weightHash}, expected ${DEMO_WEIGHTS_HASH} (DEMO_WEIGHTS_HASH). ` +
        `The training data, the settings or the training code changed. ` +
        `Used: network ${network}, ${data.count} samples, settings ${JSON.stringify(DEMO_TRAIN)}`,
    );
  }
}
const sorted = [...times].sort((a, b) => a - b);
const median = sorted[Math.floor(RUNS / 2)]!;
const perEpoch = median / DEMO_TRAIN.epochs;

const report = {
  samples: data.count,
  network,
  epochs: DEMO_TRAIN.epochs,
  batchSize: DEMO_TRAIN.batchSize,
  weightHash: DEMO_WEIGHTS_HASH, // every run was compared with it above
  coldRunMs: Math.round(times[0]!),
  medianMs: Math.round(median),
  msPerEpoch: Number(perEpoch.toFixed(2)),
  epochsThatFitBudget: Math.floor(BUDGET_MS / perEpoch),
  budgetMs: BUDGET_MS,
  node: process.version,
};
console.log(JSON.stringify(report, null, 2));

if (process.argv.includes("--check") && median > BUDGET_MS * TOLERANCE) {
  fail(`median ${Math.round(median)} ms exceeds budget ${BUDGET_MS} ms by more than 20%`);
}
