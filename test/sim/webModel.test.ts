/**
 * QA ("Shrink the meshes"): the derived web model loads, keeps the golden
 * physics, and ships/loads exactly 17 meshes.
 *
 * - The web scene (default) and the original scene both load through the
 *   public src/sim contract and give the golden stateHash values.
 * - readSpikeSceneFiles("web") / listShippedSceneFiles("web") hold exactly the
 *   scene, so101.xml and 17 decoded meshes; the unused
 *   moving_jaw_so101_gripper_v1 mesh is never shipped or loaded.
 * - The compiled models are inspected with @mujoco/mujoco directly (own code,
 *   not scripts/lib): nmesh 17 (web) vs 18 (original), mesh names unchanged.
 *
 * One MuJoCo module for the whole file. The VFS files are written by this
 * file's own writeVfs() under "/" (the same paths loadSpikeScene() uses), the
 * model is compiled with MjModel.from_xml_path, and loadSpikeScene() then finds
 * every file unchanged and reuses MuJoCo's mesh cache, so the 18 original
 * meshes are compiled only once in this file.
 *
 * Never reads mj.HEAPU8 or mj.wasmMemory (not exported; reading aborts the
 * module). Every MjModel, MjData and SpikeScene is deleted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MjModel } from "@mujoco/mujoco";
import {
  SPIKE_SCENE_PATH,
  SPIKE_SCENE_PATHS,
  loadMujoco,
  loadSpikeScene,
  type MujocoModule,
  type SceneVariant,
  type SpikeScene,
} from "../../src/sim/index.js";
import { listShippedSceneFiles, readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";

/** The same goldens and protocol as determinism.test.ts (never edited). */
const GOLDEN_LOAD_HASH = "5ead5bac00f8a5a2";
const GOLDEN_1000_STEP_HASH = "d6c4008b2c70fca5";

const UNUSED_MESH = "moving_jaw_so101_gripper_v1";
/** Exact file-name prefix of the unused mesh; "moving_jaw_so101_gripper_part0_v1." must not match. */
const UNUSED_MESH_FILE_PREFIX = `${UNUSED_MESH}.`;

const WEB_MESH_DIR = "assets/so101_web/assets/";
const WEB_MODEL_XML = "assets/so101_web/so101.xml";

const TIMEOUT_MS = 60_000;

let mj: MujocoModule;
let webFiles: Map<string, Uint8Array>;
let originalFiles: Map<string, Uint8Array>;

beforeAll(async () => {
  mj = await loadMujoco();
  webFiles = readSpikeSceneFiles("web");
  originalFiles = readSpikeSceneFiles("original");
}, TIMEOUT_MS);

afterAll(() => {
  webFiles.clear();
  originalFiles.clear();
});

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Writes files under "/" by key, skipping files whose VFS copy already has identical bytes. */
function writeVfs(files: ReadonlyMap<string, Uint8Array>): void {
  for (const key of Array.from(files.keys()).sort()) {
    const path = "/" + key;
    const bytes = files.get(key)!;
    const info = mj.FS.analyzePath(path, false) as { exists: boolean };
    if (info.exists && sameBytes(mj.FS.readFile(path), bytes)) continue;
    mj.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")), 0o777);
    mj.FS.writeFile(path, bytes);
  }
}

interface CompiledFacts {
  readonly nmesh: number;
  readonly meshNames: string[];
}

/** Compiles the variant's scene with MjModel.from_xml_path and reads mesh count and names. */
function compiledFacts(variant: SceneVariant, files: ReadonlyMap<string, Uint8Array>): CompiledFacts {
  writeVfs(files);
  const model: MjModel = mj.MjModel.from_xml_path("/" + SPIKE_SCENE_PATHS[variant]);
  try {
    const meshNames: string[] = [];
    for (let i = 0; i < model.nmesh; i++) meshNames.push(mj.mj_id2name(model, mj.mjtObj.mjOBJ_MESH.value, i));
    return { nmesh: model.nmesh, meshNames };
  } finally {
    model.delete();
  }
}

/** Golden protocol: load, hash; reset, hash; step(1000) with ctrl zero, hash. Always deletes the scene. */
function goldenRun(files: ReadonlyMap<string, Uint8Array>, scenePath: string): { load: string; reset: string; after1000: string } {
  const scene: SpikeScene = loadSpikeScene(mj, files, scenePath);
  try {
    const load = scene.stateHash();
    scene.step(37);
    scene.reset();
    const reset = scene.stateHash();
    scene.step(1000);
    return { load, reset, after1000: scene.stateHash() };
  } finally {
    scene.delete();
  }
}

describe("web model: shipped and loaded files", () => {
  it("the default scene path is the web scene", () => {
    expect(SPIKE_SCENE_PATH).toBe(SPIKE_SCENE_PATHS.web);
    expect(SPIKE_SCENE_PATHS.web).toBe("assets/scenes/so101_block_web.xml");
    expect(SPIKE_SCENE_PATHS.original).toBe("assets/scenes/so101_block.xml");
  });

  it("readSpikeSceneFiles('web') has exactly 19 keys: the scene, so101.xml and 17 meshes", () => {
    const keys = Array.from(webFiles.keys());
    expect(keys).toHaveLength(19);
    expect(keys).toContain(SPIKE_SCENE_PATHS.web);
    expect(keys).toContain(WEB_MODEL_XML);
    const meshKeys = keys.filter((k) => k.startsWith(WEB_MESH_DIR));
    expect(meshKeys).toHaveLength(17);
    for (const k of meshKeys) expect(k.endsWith(".obj") || k.endsWith(".stl"), k).toBe(true);
    // Only the scene, the model XML and meshes: no LICENSE, SOURCE.md or .gz key.
    expect(keys.filter((k) => !k.startsWith(WEB_MESH_DIR)).sort()).toEqual([SPIKE_SCENE_PATHS.web, WEB_MODEL_XML].sort());
    for (const k of keys) expect(k.endsWith(".gz"), k).toBe(false);
    // The default variant is web.
    expect(Array.from(readSpikeSceneFiles().keys())).toEqual(keys);
  });

  it("the unused moving_jaw_so101_gripper_v1 mesh is neither a VFS key nor a shipped file", () => {
    const shipped = listShippedSceneFiles("web");
    const names = [...Array.from(webFiles.keys()), ...shipped.map((f) => f.path), ...shipped.map((f) => f.key)].map(baseName);
    expect(names.filter((n) => n.startsWith(UNUSED_MESH_FILE_PREFIX))).toEqual([]);
    // The prefix check is exact: the legitimate part0/part1 collision meshes are present.
    expect(names).toContain("moving_jaw_so101_gripper_part0_v1.stl");
    expect(names).toContain("moving_jaw_so101_gripper_part1_v1.stl");
    // Positive control: the original variant does ship it.
    expect(Array.from(originalFiles.keys()).map(baseName)).toContain(`${UNUSED_MESH}.stl`);
    // And the derived XML does not reference it.
    const xml = new TextDecoder().decode(webFiles.get(WEB_MODEL_XML)!);
    expect(xml.includes(`"${UNUSED_MESH}"`)).toBe(false);
    expect(xml.includes(`${UNUSED_MESH_FILE_PREFIX}`)).toBe(false);
  });

  it("every shipped web mesh is a .gz whose decoded bytes differ from the shipped bytes", () => {
    const shipped = listShippedSceneFiles("web");
    const meshes = shipped.filter((f) => f.path.startsWith(WEB_MESH_DIR));
    expect(meshes).toHaveLength(17);
    for (const f of meshes) {
      expect(f.path.endsWith(".gz"), f.path).toBe(true);
      expect(f.precompressed).toBe(true);
      expect(f.key).toBe(f.path.slice(0, -3));
      expect(sameBytes(f.shipped, f.decoded), f.path).toBe(false);
      expect(sameBytes(webFiles.get(f.key)!, f.decoded), f.key).toBe(true);
      // gzip magic on the wire bytes.
      expect([f.shipped[0], f.shipped[1]]).toEqual([0x1f, 0x8b]);
    }
    for (const f of shipped.filter((s) => !s.path.startsWith(WEB_MESH_DIR))) {
      expect(f.precompressed).toBe(false);
      expect(f.key).toBe(f.path);
    }
  });
});

describe("web model: compiled meshes and goldens", () => {
  it(
    "derived scene: goldens at load, after reset and after 1,000 steps; nmesh = 17",
    () => {
      const facts = compiledFacts("web", webFiles);
      expect(facts.nmesh).toBe(17);
      expect(facts.meshNames).not.toContain(UNUSED_MESH);
      const run = goldenRun(webFiles, SPIKE_SCENE_PATHS.web);
      expect(run.load).toBe(GOLDEN_LOAD_HASH);
      expect(run.reset).toBe(GOLDEN_LOAD_HASH);
      expect(run.after1000).toBe(GOLDEN_1000_STEP_HASH);
    },
    TIMEOUT_MS,
  );

  it(
    "original scene still loads: same goldens, nmesh = 18, web mesh names = original minus the unused mesh",
    () => {
      // The only original compile in this file (loadSpikeScene below reuses the mesh cache).
      const original = compiledFacts("original", originalFiles);
      expect(original.nmesh).toBe(18);
      expect(original.meshNames).toContain(UNUSED_MESH);
      expect(new Set(original.meshNames).size).toBe(18);

      const web = compiledFacts("web", webFiles);
      expect(new Set(web.meshNames).size).toBe(17);
      const expected = original.meshNames.filter((n) => n !== UNUSED_MESH).sort();
      expect([...web.meshNames].sort()).toEqual(expected);

      const run = goldenRun(originalFiles, SPIKE_SCENE_PATHS.original);
      expect(run.load).toBe(GOLDEN_LOAD_HASH);
      expect(run.reset).toBe(GOLDEN_LOAD_HASH);
      expect(run.after1000).toBe(GOLDEN_1000_STEP_HASH);
    },
    TIMEOUT_MS,
  );
});
