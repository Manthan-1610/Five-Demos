/**
 * QA (spike task 1): regression tests for the VFS skip-unchanged cache in
 * loadSpikeScene(). Since Engineering's fix, a file whose bytes already sit in
 * the Emscripten FS is not rewritten, so MuJoCo's per-file mesh cache is
 * reused across loads. The risk is a stale cache: a later load with changed
 * bytes must see the new bytes, and a load with the original bytes afterwards
 * must give exactly the original model again. Everything here goes through the
 * public src/sim contract (loadSpikeScene with a files map); changed files are
 * built in memory only, nothing under assets/ is written.
 *
 * Variant: the derived "web" scene (SPIKE_SCENE_PATHS.web, the default of
 * readSpikeSceneFiles()), passed explicitly to loadSpikeScene() so the test is
 * explicit about which scene it edits. Its physics is identical to the original
 * scene, so the goldens are the same.
 *
 * Timing: the first (cold) load in this file compiles all 17 web meshes (13
 * simplified visual OBJs + 4 unchanged physics STLs); later loads with
 * unchanged files reuse the mesh cache. Timeouts stay generous for slow CI
 * runners.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SPIKE_SCENE_PATHS, loadMujoco, loadSpikeScene, type MujocoModule, type SpikeScene } from "../../src/sim/index.js";
import { readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";

/**
 * The same goldens and protocol as determinism.test.ts: fresh loadSpikeScene(),
 * no setCtrl (ctrl at its default of zero), stateHash() at load and after
 * step(1000). Recorded with Node 22.17 on Windows 11 x64, @mujoco/mujoco 4.2.0.
 */
const GOLDEN_LOAD_HASH = "5ead5bac00f8a5a2";
const GOLDEN_1000_STEP_HASH = "d6c4008b2c70fca5";

/** The scene this file loads and edits (the derived web scene). */
const SCENE_PATH = SPIKE_SCENE_PATHS.web;

/**
 * The block body's start tag in assets/scenes/so101_block_web.xml (identical to
 * so101_block.xml apart from the include and meshdir lines).
 */
const BLOCK_TAG = '<body name="block" pos="0.25 0 0.066">';
const MOVED_BLOCK_TAG = '<body name="block" pos="0.22 0 0.066">';

/**
 * A gripper collision mesh (class collision_gripper_mesh: contype 1, mass 0) on
 * the fixed jaw. Its geom collides, so a change to its shape can change the
 * dynamics; visual meshes cannot (contype 0, and every arm body has an
 * explicit <inertial>). In the web variant this VFS entry is the gunzipped
 * assets/so101_web/assets/wrist_roll_follower_so101_gripper_part0_v1.stl.gz,
 * byte-identical to the original binary STL.
 */
const MESH_KEY = "assets/so101_web/assets/wrist_roll_follower_so101_gripper_part0_v1.stl";
/** Scale applied to every vertex of MESH_KEY (see scaledBinaryStl). */
const MESH_SCALE = 20;

const TIMEOUT_MS = 60_000;

let mj: MujocoModule;
let files: Map<string, Uint8Array>;

beforeAll(async () => {
  mj = await loadMujoco();
  files = readSpikeSceneFiles("web");
}, TIMEOUT_MS);

afterAll(() => {
  files.clear();
});

/** Loads one scene from `map`, runs `body`, and deletes the scene even on failure. */
function withScene<T>(map: ReadonlyMap<string, Uint8Array>, body: (scene: SpikeScene) => T): T {
  const scene = loadSpikeScene(mj, map, SCENE_PATH);
  try {
    return body(scene);
  } finally {
    scene.delete();
  }
}

/** Copy of `files` with one entry replaced (the original map is not touched). */
function withReplaced(key: string, bytes: Uint8Array): Map<string, Uint8Array> {
  expect(files.has(key)).toBe(true);
  const copy = new Map(files);
  copy.set(key, bytes);
  return copy;
}

/**
 * A copy of a binary STL with every vertex coordinate multiplied by `scale`.
 * Layout: 80-byte header, uint32 triangle count, then per triangle 50 bytes:
 * normal (3 x float32), 3 vertices (9 x float32), uint16 attribute; all
 * little-endian. A positive uniform scale keeps every triangle's orientation,
 * so the mesh stays a valid closed STL with positive volume; normals are left
 * as they are (unit normals of a uniformly scaled mesh are unchanged).
 */
function scaledBinaryStl(original: Uint8Array, scale: number): Uint8Array {
  const out = Uint8Array.from(original);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const count = view.getUint32(80, true);
  expect(out.byteLength).toBe(84 + 50 * count);
  for (let t = 0; t < count; t++) {
    const base = 84 + 50 * t + 12; // skip the normal
    for (let k = 0; k < 9; k++) {
      const off = base + 4 * k;
      view.setFloat32(off, view.getFloat32(off, true) * scale, true);
    }
  }
  return out;
}

describe("loadSpikeScene VFS cache: changed bytes are picked up, original bytes restore the golden model", () => {
  it(
    "a changed scene XML moves the block; reloading the original map restores the golden load state",
    () => {
      const original = withScene(files, (scene) => ({ hash: scene.stateHash(), pos: scene.blockPosition() }));
      expect(original.hash).toBe(GOLDEN_LOAD_HASH);
      expect(original.pos[0]).toBeCloseTo(0.25, 9);

      // Edit the scene XML text in memory only: block start x 0.25 -> 0.22.
      const sceneXml = new TextDecoder().decode(files.get(SCENE_PATH)!);
      expect(sceneXml.split(BLOCK_TAG)).toHaveLength(2); // exactly one occurrence
      const moved = withReplaced(SCENE_PATH, new TextEncoder().encode(sceneXml.replace(BLOCK_TAG, MOVED_BLOCK_TAG)));

      const changed = withScene(moved, (scene) => ({ hash: scene.stateHash(), pos: scene.blockPosition() }));
      expect(Math.abs(changed.pos[0]! - 0.22)).toBeLessThanOrEqual(1e-9);
      expect(changed.pos[1]).toBe(original.pos[1]);
      expect(changed.pos[2]).toBe(original.pos[2]);
      expect(changed.hash).not.toBe(GOLDEN_LOAD_HASH);

      // Back to the original bytes: the VFS copy must be overwritten again.
      const restored = withScene(files, (scene) => ({ hash: scene.stateHash(), pos: scene.blockPosition() }));
      expect(restored.hash).toBe(GOLDEN_LOAD_HASH);
      expect(restored.pos).toEqual(original.pos);
    },
    TIMEOUT_MS,
  );

  it(
    "a warm reload (mesh cache already populated) matches the golden stateHash after 1,000 steps",
    () => {
      // Earlier loads in this file have already populated the cache; load twice
      // more so at least one of these is a reload with every file unchanged.
      for (let i = 0; i < 2; i++) {
        withScene(files, (scene) => {
          expect(scene.stateHash()).toBe(GOLDEN_LOAD_HASH);
          scene.step(1000);
          expect(scene.stateHash()).toBe(GOLDEN_1000_STEP_HASH);
        });
      }
    },
    TIMEOUT_MS,
  );

  it(
    "a changed collision mesh changes the dynamics; reloading the original map restores the golden",
    () => {
      const scaled = scaledBinaryStl(files.get(MESH_KEY)!, MESH_SCALE);
      const changedMap = withReplaced(MESH_KEY, scaled);

      const changed = withScene(changedMap, (scene) => {
        // qpos/qvel/time at load do not depend on collision geometry.
        expect(scene.stateHash()).toBe(GOLDEN_LOAD_HASH);
        scene.step(1000);
        const p = scene.blockPosition();
        for (const c of p) expect(Number.isFinite(c)).toBe(true);
        return scene.stateHash();
      });
      // The 20x jaw hull reaches the table/block, so contacts differ from the
      // original scene, where the arm touches nothing at ctrl zero.
      expect(changed).not.toBe(GOLDEN_1000_STEP_HASH);

      withScene(files, (scene) => {
        expect(scene.stateHash()).toBe(GOLDEN_LOAD_HASH);
        scene.step(1000);
        expect(scene.stateHash()).toBe(GOLDEN_1000_STEP_HASH);
      });
    },
    TIMEOUT_MS,
  );
});
