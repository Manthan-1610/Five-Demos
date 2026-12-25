/**
 * Reproduces the README's toy-task numbers: closed-loop success of a policy
 * trained on five clustered demos, by block shift, demo noise and gripper
 * loss, over several training seeds.
 *
 * Usage: npm run lesson
 *
 * This runs the toy task (test/fixtures/planarTask.ts), not the real one, the
 * MuJoCo prototype scene in src/sim. The real scene can start the block at
 * different places, but the comparison also needs a policy that does the real
 * task, and none does so reliably yet. The toy numbers say whether the training
 * core can show the lesson at all, not how the real product will tune.
 */
import { Policy } from "../src/core/policy.js";
import { trainPolicy, type TrainConfig } from "../src/core/train.js";
import { clusteredScenes, recordDemos, rollout, type Scene } from "../test/fixtures/planarTask.js";

const SEEDS = [11, 12, 13, 14, 15];
const DEMO_STEPS = 300;
const ROLLOUT_STEPS = 400;
const NOISE = [0, 0.0005];
const SHIFTS: [string, number, number][] = [
  ["demo starts", 0, 0],
  ["3 cm +x", 0.03, 0],
  ["3 cm -x", -0.03, 0],
  ["3 cm +y", 0, 0.03],
  ["3 cm -y", 0, -0.03],
  ["6 cm +x", 0.06, 0],
  ["6 cm -y", 0, -0.06],
];
const BASE: TrainConfig = { hidden: [64, 64], epochs: 100, batchSize: 64, learningRate: 2e-3, seed: 0 };

const scenes = clusteredScenes(5, 3);
const shifted = (dx: number, dy: number): Scene[] =>
  scenes.map((s) => ({ block: [s.block[0] + dx, s.block[1] + dy], target: s.target }));

function evaluate(noise: number, logisticGripper: boolean): string[] {
  const data = recordDemos(scenes, DEMO_STEPS, noise, 4);
  if (!logisticGripper) data.binaryOutputs = [];
  const perSeed = SEEDS.map((seed) => new Policy(trainPolicy(data, { ...BASE, seed }).policy));
  return SHIFTS.map(([, dx, dy]) => {
    const counts = perSeed.map((pi) => shifted(dx, dy).filter((s) => rollout(s, ROLLOUT_STEPS, (st) => pi.act(st))).length);
    const total = counts.reduce((a, b) => a + b, 0);
    return `${total}/${counts.length * scenes.length} (${counts.join(" ")})`;
  });
}

const columns: [string, number, boolean][] = [
  ["clean, logistic gripper", 0, true],
  ["clean, squared-error gripper", 0, false],
  ["noise 0.5 mm/step, logistic", NOISE[1]!, true],
];
const results = columns.map(([, noise, logistic]) => evaluate(noise, logistic));

console.log(`Five clustered demos, ${DEMO_STEPS} steps each; seeds ${SEEDS.join(", ")}; per-seed counts in brackets.\n`);
console.log(`| Block position | ${columns.map((c) => c[0]).join(" | ")} |`);
console.log(`| --- | ${columns.map(() => "---").join(" | ")} |`);
SHIFTS.forEach(([name], i) => console.log(`| ${name} | ${results.map((r) => r[i]).join(" | ")} |`));
