/**
 * QA (spike task 1): the .delete() memory bound for the MuJoCo spike scene.
 *
 * The wasm linear memory never shrinks, so growth is measured between
 * iteration 10 (after the heap has reached its working size) and iteration
 * 100. A leak of MjModel/MjData (hundreds of KB each for this scene, plus the
 * compiled meshes) would show up as steady growth across 90 cycles.
 *
 * Limits of this high-water-mark method: because the heap never shrinks, it
 * detects sustained leaks (in QA's scratch experiment one leaked MjData per
 * cycle grew the heap by about 1.28 GB from cycle 10 to 100, and never
 * deleting the scene exhausted the 2 GiB wasm limit and threw at cycle 25),
 * but it cannot detect a leak smaller than the free space already below the
 * high-water mark.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { loadMujoco, loadSpikeScene, wasmHeapBytes, type MujocoModule } from "../../src/sim/index.js";
import { readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";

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
