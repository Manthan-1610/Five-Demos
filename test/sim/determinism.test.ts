/**
 * QA (spike task 1): determinism of the MuJoCo spike scene, tested against
 * the src/sim contract. stateHash() = hashFloat64(qpos, qvel, act, [time]).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMujoco, loadSpikeScene, type MujocoModule, type SpikeScene } from "../../src/sim/index.js";
import { readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";

/**
 * Golden stateHash values. Protocol: fresh loadSpikeScene(), no setCtrl (ctrl
 * at its default of zero), then stateHash() at load and after step(1000).
 * Recorded with Node 22.17 on Windows 11 x64 with @mujoco/mujoco 4.2.0;
 * cross-OS confirmation comes from the CI matrix (ubuntu/windows/macOS).
 * Confirmed in two separate fresh processes; they match Engineering's values.
 * Re-confirmed after loadSpikeScene() began reusing MuJoCo's mesh cache
 * (unchanged files are not rewritten): the golden test passes both on a cold
 * first load (run alone with -t golden) and on a warm reload (full file).
 */
const GOLDEN_LOAD_HASH = "5ead5bac00f8a5a2";
const GOLDEN_1000_STEP_HASH = "d6c4008b2c70fca5";

/**
 * Small fixed ctrl targets (rad), well inside each actuator's ctrlrange in
 * assets/so101/so101.xml (unchanged in assets/so101_web/so101.xml, the
 * default "web" model loaded here): shoulder_pan ±1.91986, shoulder_lift ±1.74533,
 * elbow_flex ±1.69, wrist_flex ±1.65806, wrist_roll [-2.74385, 2.84121],
 * gripper [-0.17453, 1.74533].
 */
const CTRL_A = [0.1, -0.1, 0.1, 0.1, 0.1, 0.2];
const CTRL_B = [-0.1, 0.1, -0.1, 0.2, -0.1, 0.4];

/**
 * Headroom for slow CI runners. Only the first scene load in this file is cold
 * (about 0.7-0.9 s for the 18 original meshes, about 0.13 s for the 17 web
 * meshes, the default here); the whole file ran in about 1.4 s on
 * the dev laptop.
 */
const LOAD_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 60_000;

let mj: MujocoModule;
let files: Map<string, Uint8Array>;

beforeAll(async () => {
  mj = await loadMujoco();
  files = readSpikeSceneFiles();
}, LOAD_TIMEOUT_MS);

afterAll(() => {
  files.clear();
});

/** Loads `count` scenes, runs `body`, then deletes every scene even on failure. */
function withScenes(count: number, body: (scenes: SpikeScene[]) => void): void {
  const scenes: SpikeScene[] = [];
  try {
    for (let i = 0; i < count; i++) scenes.push(loadSpikeScene(mj, files));
    body(scenes);
  } finally {
    for (const scene of scenes) scene.delete();
  }
}

describe("spike scene determinism", () => {
  it(
    "two scenes stepped identically in one process have equal stateHash",
    () => {
      withScenes(2, ([a, b]) => {
        expect(a!.stateHash()).toBe(b!.stateHash());

        a!.step(1000);
        b!.step(1000);
        expect(a!.stateHash()).toBe(b!.stateHash());

        expect(CTRL_A.length).toBe(a!.nu);
        a!.setCtrl(CTRL_A);
        b!.setCtrl(CTRL_A);
        a!.step(500);
        b!.step(500);
        expect(a!.stateHash()).toBe(b!.stateHash());
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reset() restores the stateHash recorded at load",
    () => {
      withScenes(1, ([scene]) => {
        const atLoad = scene!.stateHash();
        scene!.setCtrl(CTRL_A);
        scene!.step(300);
        expect(scene!.stateHash()).not.toBe(atLoad);
        scene!.reset();
        expect(scene!.stateHash()).toBe(atLoad);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "matches the golden stateHash at load and after 1,000 steps",
    () => {
      withScenes(1, ([scene]) => {
        expect(scene!.stateHash()).toBe(GOLDEN_LOAD_HASH);
        scene!.step(1000);
        expect(scene!.stateHash()).toBe(GOLDEN_1000_STEP_HASH);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a scene stepped with a different ctrl gives a different stateHash",
    () => {
      withScenes(2, ([a, b]) => {
        expect(CTRL_B.length).toBe(b!.nu);
        a!.setCtrl(CTRL_A);
        b!.setCtrl(CTRL_B);
        a!.step(200);
        b!.step(200);
        expect(a!.stateHash()).not.toBe(b!.stateHash());
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stateHash() throws after delete(), and delete() is idempotent",
    () => {
      const scene = loadSpikeScene(mj, files);
      scene.delete();
      expect(() => scene.stateHash()).toThrow();
      expect(() => scene.delete()).not.toThrow();
    },
    TEST_TIMEOUT_MS,
  );
});
