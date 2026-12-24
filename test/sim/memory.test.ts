/**
 * QA: the .delete() memory bound for both MuJoCo scenes.
 *
 * - Spike scene (spike task 1): one MjModel and one MjData, stepped with an
 *   idle arm.
 * - Prototype scene (added in the week-1 close-out): the scene the app uses.
 *   On top of its MjModel and MjData it owns the IK solver's allocations, a
 *   second (scratch) MjData and two small Jacobian buffers. Each cycle replays
 *   a scripted sample demo that grasps and lifts the block, so IK and
 *   arm-block contacts run, and must reproduce the demo's finalStateHash.
 *
 * The wasm linear memory never shrinks, so growth is measured between
 * iteration 10 (after the heap has reached its working size) and iteration
 * 100. A leak of MjModel/MjData (for the prototype scene about 15 MB of heap
 * growth per leaked MjData and 7 MB per leaked MjModel) would show up as steady
 * growth across 90 cycles.
 *
 * Limits of this high-water-mark method: because the heap never shrinks, it
 * detects sustained leaks (in QA's scratch experiment on the spike scene one
 * leaked MjData per cycle grew the heap by about 1.28 GB from cycle 10 to 100,
 * and never deleting the scene exhausted the 2 GiB wasm limit and threw at
 * cycle 25), but it cannot detect a leak smaller than the free space already
 * below the high-water mark.
 *
 * Measured for the prototype scene on 2026-12-24 (Node 22.17, scratch copies):
 * - As shipped: growth 0 B from cycle 10 to 100.
 * - IkSolver.delete() without the scratch MjData's delete(): growth about
 *   1.3 to 1.4 GB, so the growth assertion fails.
 * - IkSolver.delete() without the two Jacobian buffers' delete(): NOT
 *   detected, growth 0 B. They hold 576 B per scene, about 52 kB in 90 cycles.
 * - An artificial leak of 50 or 100 kB per cycle is NOT detected either;
 *   200 kB per cycle is.
 * All cases in this file share one wasm heap, so free space left by an earlier
 * case could hide a leak in a later one. Each check above passed or failed the
 * same way with the prototype case run alone and after the spike-scene cases.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  LIFT_Z,
  STATE_LAYOUT,
  loadMujoco,
  loadPrototypeScene,
  loadSpikeScene,
  parseDemoFile,
  replayDemo,
  wasmHeapBytes,
  type MujocoModule,
} from "../../src/sim/index.js";
import { readPrototypeSceneFiles, readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";

/**
 * Growth bound in bytes. Matches MEMORY_GROWTH_LIMIT_BYTES in
 * bench/sim.bench.ts and the brief's "1 MB" (decimal: 1,000,000 bytes).
 */
const GROWTH_LIMIT_BYTES = 1_000_000;
/** WebAssembly page size: linear memory always grows in whole pages. */
const WASM_PAGE_BYTES = 65_536;

/** Cycles, as in the brief and bench/sim.bench.ts MEMORY_CYCLES. */
const CYCLES = 100;
/**
 * Steps per cycle, matching STEPS_PER_CYCLE in bench/sim.bench.ts. 500 steps
 * = 2.5 s simulated at the model's 0.005 s timestep: the block starts 1 mm
 * above the table and lands within a few steps, so most steps run with
 * table-block contacts active (exercising the contact buffers in MjData).
 */
const STEPS_PER_CYCLE = 500;

/** Scripted sample demos for the prototype case; the first one is replayed in every cycle. */
const DEMO_FILE = "bench/prototype/sample-same.demos.json";

const LOAD_TIMEOUT_MS = 60_000;
/**
 * loadSpikeScene() leaves unchanged files alone in the Emscripten FS, so
 * MuJoCo's per-file mesh cache is reused: only the first load in this file is
 * cold (about 0.7-0.9 s for the 18 original meshes, about 0.13 s for the 17
 * web meshes, the default here); later loads are warm (tens of
 * ms). 100 load/step/delete cycles at 500 steps took about 6 s on the dev
 * laptop (i7-11800H, Node 22). 120 s is headroom for slow CI runners, not an
 * expected duration.
 */
const CYCLE_TEST_TIMEOUT_MS = 120_000;

let mj: MujocoModule;
let files: Map<string, Uint8Array>;

beforeAll(async () => {
  mj = await loadMujoco();
  files = readSpikeSceneFiles();
}, LOAD_TIMEOUT_MS);

describe("spike scene memory", () => {
  it("wasmHeapBytes is a positive whole number of wasm pages", () => {
    const bytes = wasmHeapBytes(mj);
    expect(Number.isInteger(bytes)).toBe(true);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes % WASM_PAGE_BYTES).toBe(0);
  });

  it(
    `${CYCLES} load/step/delete cycles grow the heap by <= ${GROWTH_LIMIT_BYTES} B between cycle 10 and ${CYCLES}`,
    () => {
      let after10 = -1;
      let after100 = -1;
      for (let i = 1; i <= CYCLES; i++) {
        const scene = loadSpikeScene(mj, files);
        try {
          scene.step(STEPS_PER_CYCLE);
        } finally {
          scene.delete();
        }
        if (i === 10) after10 = wasmHeapBytes(mj);
        if (i === CYCLES) after100 = wasmHeapBytes(mj);
      }
      expect(after10).toBeGreaterThan(0);
      expect(after100 - after10).toBeLessThanOrEqual(GROWTH_LIMIT_BYTES);
    },
    CYCLE_TEST_TIMEOUT_MS,
  );

  it(
    `${CYCLES} reset/step cycles on one scene grow the heap by <= ${GROWTH_LIMIT_BYTES} B between cycle 10 and ${CYCLES}`,
    () => {
      const scene = loadSpikeScene(mj, files);
      try {
        let after10 = -1;
        let after100 = -1;
        for (let i = 1; i <= CYCLES; i++) {
          scene.reset();
          scene.step(STEPS_PER_CYCLE);
          if (i === 10) after10 = wasmHeapBytes(mj);
          if (i === CYCLES) after100 = wasmHeapBytes(mj);
        }
        expect(after10).toBeGreaterThan(0);
        expect(after100 - after10).toBeLessThanOrEqual(GROWTH_LIMIT_BYTES);
      } finally {
        scene.delete();
      }
    },
    CYCLE_TEST_TIMEOUT_MS,
  );
});

describe("prototype scene memory", () => {
  it(
    `${CYCLES} load/replay/delete cycles grow the heap by <= ${GROWTH_LIMIT_BYTES} B between cycle 10 and ${CYCLES}`,
    () => {
      const parsed = parseDemoFile(readFileSync(new URL(`../../${DEMO_FILE}`, import.meta.url), "utf8"));
      if (!parsed.ok) throw new Error(parsed.error);
      const demo = parsed.demos[0]!;
      // The demo must be a real grasp, so that arm-block contacts are exercised.
      const blockZ = STATE_LAYOUT.indexOf("block_z");
      expect(blockZ).toBeGreaterThanOrEqual(0);
      expect(demo.endReason).toBe("success");
      expect(Math.max(...demo.states.map((row) => row[blockZ]!))).toBeGreaterThan(LIFT_Z);

      const prototypeFiles = readPrototypeSceneFiles();
      let after10 = -1;
      let after100 = -1;
      for (let i = 1; i <= CYCLES; i++) {
        const scene = loadPrototypeScene(mj, prototypeFiles, { scheme: parsed.scheme });
        try {
          expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
        } finally {
          scene.delete();
        }
        if (i === 10) after10 = wasmHeapBytes(mj);
        if (i === CYCLES) after100 = wasmHeapBytes(mj);
      }
      expect(after10).toBeGreaterThan(0);
      expect(after100 - after10).toBeLessThanOrEqual(GROWTH_LIMIT_BYTES);
    },
    CYCLE_TEST_TIMEOUT_MS,
  );
});
