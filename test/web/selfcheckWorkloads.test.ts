import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Policy } from "../../src/core/policy.js";
import { loadMujoco, runRollout, type PrototypeSceneExt, type RecordedDemo } from "../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../src/sim/nodeAssets.js";
import type { RolloutRow } from "../../src/web/selfcheck/report.js";
import {
  RolloutBench,
  SAMPLE_FILE_NAMES,
  combinedHash,
  sampleDemos,
  trainDemoPolicy,
  trainingSet,
  type SampleTexts,
  type Workload,
} from "../../src/web/selfcheck/workloads.js";

/**
 * The rollout workloads P and C of the browser self-check, run in Node.
 *
 * The expected hashes are literals on purpose. They are the values of
 * bench/results/browsers.json, recorded in three browsers before the rollout
 * loop moved to src/sim/rollout.ts. Never edit one to make a test pass.
 */

const TIMEOUT_MS = 120_000;

/** All 20 rollouts of P end in the same state. */
const P_FINAL_HASH = "1dc24380d1aea25e";
/** Final states of C after 500 ticks, one per demo; rollouts 10 to 19 repeat them. */
const C_FINAL_HASHES: readonly (readonly [demo: string, hash: string])[] = [
  ["sample-same:0", "a4f1afb6c18208a4"],
  ["sample-same:1", "fb1595508093d6c6"],
  ["sample-same:2", "43e7b7a376511e39"],
  ["sample-same:3", "ad9d075e5f82bc9c"],
  ["sample-same:4", "3164e386f234a970"],
  ["sample-3left2right:0", "d8e3b299bc6e340f"],
  ["sample-3left2right:1", "07c2c8fd275ca0c3"],
  ["sample-3left2right:2", "09ac73eca32896d2"],
  ["sample-3left2right:3", "dc060cacdaff919a"],
  ["sample-3left2right:4", "fe09cbd704126dc1"],
];

const demoText = (name: string): string => readFileSync(new URL(`../../bench/prototype/${name}.demos.json`, import.meta.url), "utf8");

describe("self-check rollout workloads", () => {
  let demos: RecordedDemo[];
  let weightHash: string;
  let bench: RolloutBench;
  let scene: PrototypeSceneExt;
  const rows: Record<Workload, RolloutRow[]> = { P: [], C: [] };
  const policyCalls: Record<Workload, number[]> = { P: [], C: [] };
  let velocityCallsInWorkloads: number;
  const act = vi.spyOn(Policy.prototype, "act");

  beforeAll(async () => {
    demos = sampleDemos(Object.fromEntries(SAMPLE_FILE_NAMES.map((name) => [name, demoText(name)])) as SampleTexts);
    const trained = trainDemoPolicy(trainingSet(demos));
    weightHash = trained.weightHash;
    bench = new RolloutBench(await loadMujoco(), readPrototypeSceneFiles(), trained.policy, demos);
    // The bench keeps its scene private; the spy needs that very object.
    scene = (bench as unknown as { scene: PrototypeSceneExt }).scene;
    const velocity = vi.spyOn(scene, "blockVelocity");
    for (const workload of ["P", "C"] as const) {
      for (let i = 0; i < 20; i++) {
        act.mockClear();
        rows[workload].push(...bench.run(workload, i, i + 1));
        policyCalls[workload].push(act.mock.calls.length);
      }
    }
    velocityCallsInWorkloads = velocity.mock.calls.length;
  }, TIMEOUT_MS);

  afterAll(() => {
    vi.restoreAllMocks();
    bench.delete();
  });

  it("the policy has the expected weights", () => {
    expect(weightHash).toBe("868d2a40951bbee2");
  });

  it("P: 20 identical rollouts of 500 ticks that never grasp", () => {
    expect(rows.P).toEqual(
      Array.from({ length: 20 }, (_, index) => ({
        index,
        blockStart: [0.21, 0],
        demo: null,
        ticks: 500,
        grasped: false,
        finalHash: P_FINAL_HASH,
        demoHashMatches: null,
      })),
    );
    expect(combinedHash(rows.P.map((r) => r.finalHash))).toBe("fb7ee9fdc84dd547");
  });

  it("C: the 10 demos twice, 500 ticks each; every one grasps and matches its recording", () => {
    expect(rows.C).toEqual(
      Array.from({ length: 20 }, (_, index) => {
        const [demo, finalHash] = C_FINAL_HASHES[index % 10]!;
        return { index, blockStart: [0.21, 0], demo, ticks: 500, grasped: true, finalHash, demoHashMatches: true };
      }),
    );
    expect(combinedHash(rows.C.map((r) => r.finalHash))).toBe("061793bd85466b27");
  });

  it("evaluates the policy exactly 500 times in every rollout", () => {
    const every500 = Array.from({ length: 20 }, () => 500);
    expect(policyCalls.P).toEqual(every500);
    expect(policyCalls.C).toEqual(every500);
  });

  it("does not judge success", () => {
    // Only the success rule reads the block's speed.
    expect(velocityCallsInWorkloads).toBe(0);
    // The spy does see a judged rollout: the same scene, demo 0 of C, success reported.
    const demo = demos[0]!;
    const judged = runRollout(scene, { ticks: demo.actions.length, success: "report", chooseAction: (_state, t) => demo.actions[t]! });
    expect(judged.success).toBe(true);
    expect(vi.mocked(scene.blockVelocity).mock.calls.length).toBeGreaterThan(0);
  });
});
