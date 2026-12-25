/**
 * Physics spike (task 1): the official @mujoco/mujoco single-threaded
 * WebAssembly build driving the SO-101 + table + block scene.
 *
 * Deterministic and platform-neutral: no node:* imports, no clock, no
 * Math.random and no engine-dependent Math functions (the determinism lint
 * rules for src/core also cover src/sim). Reading files from disk, and
 * decompressing the pre-gzipped meshes of the "web" variant, lives in
 * nodeAssets.ts; a browser build passes fetched, already-decoded bytes to
 * loadSpikeScene() instead. This module never decompresses anything.
 *
 * Only the default (single-threaded) entry point is imported. The
 * "@mujoco/mujoco/mt" build needs SharedArrayBuffer and cross-origin
 * isolation and is out of scope.
 */
import loadMujocoFactory from "@mujoco/mujoco";
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import { hashFloat64 } from "../core/hash.js";

export type MujocoModule = MainModule;

/**
 * Which copy of the SO-101 model the spike scene uses:
 * - "web": the derived, web-ready copy in assets/so101_web/ (visual meshes
 *   simplified, unused mesh declaration removed, every mesh shipped as a
 *   pre-gzipped <name>.<ext>.gz; physics unchanged). The default.
 * - "original": the vendored, unmodified Menagerie model in assets/so101/.
 */
export type SceneVariant = "web" | "original";

/**
 * Repo-relative path of each variant's scene XML; also its path under the
 * VFS root.
 */
export const SPIKE_SCENE_PATHS: Readonly<Record<SceneVariant, string>> = Object.freeze({
  web: "assets/scenes/so101_block_web.xml",
  original: "assets/scenes/so101_block.xml",
});

/**
 * Repo-relative path of the DEFAULT spike scene (the "web" variant); also its
 * path under the VFS root.
 *
 * Changed in the mesh-shrinking task: this used to be the original scene,
 * "assets/scenes/so101_block.xml" (now SPIKE_SCENE_PATHS.original). The web
 * scene has the same bodies, joints, actuators, inertials and collision
 * geometry, so the golden state hashes are unchanged.
 */
export const SPIKE_SCENE_PATH: string = SPIKE_SCENE_PATHS.web;

/** Name of the free-jointed block body (and its geom) in the spike scene. */
export const BLOCK_BODY_NAME = "block";

export interface SpikeScene {
  /** Physics timestep in seconds, read from the model (SO-101: 0.005). */
  readonly timestep: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly nbody: number;
  /** Calls mj_step n times (n a non-negative integer). */
  step(n: number): void;
  /** mj_resetData, then mj_forward. Same state as straight after loading. */
  reset(): void;
  /** Copies values into data.ctrl. Throws unless values.length === nu. */
  setCtrl(values: ArrayLike<number>): void;
  /** Copy of the block body's world position (xpos), length 3, metres. */
  blockPosition(): Float64Array;
  /**
   * hashFloat64(qpos, qvel, act, [time]): four arguments in that order, each
   * a copy, so the hash also covers the length of each array.
   */
  stateHash(): string;
  /** Frees MjData and MjModel. Idempotent; later calls to other methods throw. */
  delete(): void;
}

// ---------------------------------------------------------------------------
// Loading the module and capturing its WebAssembly.Memory.
//
// The glue does not export HEAPU8 or wasmMemory: reading mj.HEAPU8 or
// mj.wasmMemory calls abort("... was not exported") and kills the module. To
// measure the linear-memory size, loadMujoco() wraps
// WebAssembly.instantiate / instantiateStreaming while the module
// instantiates and keeps the exported Memory it sees. The WebAssembly global
// is typed locally because tsconfig uses lib ES2022 without DOM.

interface WasmMemoryLike {
  readonly buffer: ArrayBuffer;
}

type InstantiateFn = (...args: unknown[]) => Promise<unknown>;

interface WasmGlobal {
  instantiate: InstantiateFn;
  instantiateStreaming?: InstantiateFn;
  Memory: abstract new (...args: never[]) => WasmMemoryLike;
  Instance: abstract new (...args: never[]) => { readonly exports: Record<string, unknown> };
}

const memories = new WeakMap<MujocoModule, WasmMemoryLike>();
let loadQueue: Promise<unknown> = Promise.resolve();

function wasmGlobal(): WasmGlobal {
  const wasm = (globalThis as unknown as { WebAssembly?: WasmGlobal }).WebAssembly;
  if (wasm === undefined) throw new Error("WebAssembly is not available in this environment.");
  return wasm;
}

function findExportedMemory(wasm: WasmGlobal, result: unknown): WasmMemoryLike | undefined {
  let instance: unknown = result;
  if (!(result instanceof wasm.Instance) && typeof result === "object" && result !== null && "instance" in result) {
    instance = (result as { instance: unknown }).instance;
  }
  if (!(instance instanceof wasm.Instance)) return undefined;
  const exports = instance.exports;
  const names = Object.keys(exports).sort();
  for (let i = 0; i < names.length; i++) {
    const value = exports[names[i]!];
    if (value instanceof wasm.Memory) return value;
  }
  return undefined;
}

async function loadMujocoOnce(): Promise<MujocoModule> {
  const wasm = wasmGlobal();
  const originalInstantiate = wasm.instantiate;
  const originalStreaming = wasm.instantiateStreaming;
  let captured: WasmMemoryLike | undefined;
  const wrap =
    (original: InstantiateFn): InstantiateFn =>
    async (...args: unknown[]) => {
      const result = await original.apply(wasm, args);
      if (captured === undefined) captured = findExportedMemory(wasm, result);
      return result;
    };
  wasm.instantiate = wrap(originalInstantiate);
  if (originalStreaming !== undefined) wasm.instantiateStreaming = wrap(originalStreaming);
  let mj: MujocoModule;
  try {
    mj = await loadMujocoFactory();
  } finally {
    wasm.instantiate = originalInstantiate;
    if (originalStreaming !== undefined) wasm.instantiateStreaming = originalStreaming;
  }
  if (captured === undefined) {
    throw new Error("loadMujoco: could not capture the WebAssembly.Memory exported by the MuJoCo module.");
  }
  memories.set(mj, captured);
  return mj;
}

/**
 * Loads the official single-threaded MuJoCo module. Loads are serialised so
 * each one captures its own WebAssembly.Memory.
 */
export function loadMujoco(): Promise<MujocoModule> {
  const next = loadQueue.then(loadMujocoOnce, loadMujocoOnce);
  loadQueue = next.catch(() => undefined);
  return next;
}

/** Current size of the module's WebAssembly linear memory, in bytes. */
export function wasmHeapBytes(mj: MujocoModule): number {
  const memory = memories.get(mj);
  if (memory === undefined) throw new Error("wasmHeapBytes: this module was not created by loadMujoco().");
  return memory.buffer.byteLength;
}

// ---------------------------------------------------------------------------
// Virtual file system.

function checkKey(key: string): void {
  const parts = key.split("/");
  if (key.length === 0 || key.startsWith("/") || key.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`loadSpikeScene: file key must be a forward-slash repo-relative path, got "${key}".`);
  }
}

/**
 * Exact byte equality. Compares 32-bit words when both views are 4-byte
 * aligned (about 6x faster than a byte loop on the 17 MB of meshes), then
 * the tail bytes. Integer compares only, so every bit pattern is exact.
 */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let i = 0;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const words = Math.floor(a.length / 4);
    const wa = new Int32Array(a.buffer, a.byteOffset, words);
    const wb = new Int32Array(b.buffer, b.byteOffset, words);
    for (let j = 0; j < words; j++) if (wa[j] !== wb[j]) return false;
    i = words * 4;
  }
  for (; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * True if path already holds exactly these bytes. MuJoCo caches compiled
 * meshes per VFS file; rewriting an unchanged file invalidates that cache and
 * costs about 0.6 s of mesh recompilation per load (measured by QA), so
 * unchanged files are left alone.
 */
function fileUnchanged(mj: MujocoModule, path: string, bytes: Uint8Array): boolean {
  const info = mj.FS.analyzePath(path, false) as { exists: boolean; object?: { isFolder?: boolean } | null };
  if (!info.exists || info.object?.isFolder === true) return false;
  return sameBytes(mj.FS.readFile(path), bytes);
}

function writeFiles(mj: MujocoModule, files: ReadonlyMap<string, Uint8Array>): void {
  const keys = Array.from(files.keys()).sort();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    checkKey(key);
    const path = "/" + key;
    const bytes = files.get(key)!;
    if (fileUnchanged(mj, path, bytes)) continue;
    const slash = key.lastIndexOf("/");
    if (slash > 0) mj.FS.mkdirTree("/" + key.slice(0, slash), 0o777);
    mj.FS.writeFile(path, bytes);
  }
}

// ---------------------------------------------------------------------------
// The scene.

class MujocoSpikeScene implements SpikeScene {
  readonly timestep: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly nbody: number;
  private readonly mj: MujocoModule;
  private model: MjModel | null;
  private data: MjData | null;
  private readonly blockBody: number;

  constructor(mj: MujocoModule, model: MjModel) {
    // Takes ownership of model; on any throw the caller frees it.
    this.mj = mj;
    this.model = model;
    this.data = null;
    const opt = model.opt; // embind handle: must be deleted
    try {
      this.timestep = opt.timestep;
    } finally {
      opt.delete();
    }
    this.nq = model.nq;
    this.nv = model.nv;
    this.nu = model.nu;
    this.nbody = model.nbody;
    this.blockBody = mj.mj_name2id(model, mj.mjtObj.mjOBJ_BODY.value, BLOCK_BODY_NAME);
    if (this.blockBody < 0) throw new Error(`loadSpikeScene: the scene has no body named "${BLOCK_BODY_NAME}".`);
    const data = new mj.MjData(model);
    this.data = data;
    try {
      this.resetLive();
    } catch (err) {
      // The caller frees model; free data here so a failed load leaks nothing.
      this.data = null;
      data.delete();
      throw err;
    }
  }

  private live(): { model: MjModel; data: MjData } {
    if (this.model === null || this.data === null) throw new Error("SpikeScene has been deleted.");
    return { model: this.model, data: this.data };
  }

  private resetLive(): void {
    const { model, data } = this.live();
    this.mj.mj_resetData(model, data);
    this.mj.mj_forward(model, data);
  }

  step(n: number): void {
    if (!Number.isInteger(n) || n < 0) throw new Error(`SpikeScene.step: n must be a non-negative integer, got ${n}.`);
    const { model, data } = this.live();
    for (let i = 0; i < n; i++) this.mj.mj_step(model, data);
  }

  reset(): void {
    this.resetLive();
  }

  setCtrl(values: ArrayLike<number>): void {
    const { data } = this.live();
    if (values.length !== this.nu) {
      throw new Error(`SpikeScene.setCtrl: expected ${this.nu} values, got ${values.length}.`);
    }
    const ctrl = data.ctrl as Float64Array; // live view into wasm memory
    for (let i = 0; i < this.nu; i++) ctrl[i] = values[i]!;
  }

  blockPosition(): Float64Array {
    const { data } = this.live();
    const xpos = data.xpos as Float64Array; // live view: copy before returning
    const k = 3 * this.blockBody;
    return Float64Array.of(xpos[k]!, xpos[k + 1]!, xpos[k + 2]!);
  }

  stateHash(): string {
    const { data } = this.live();
    // Each view is re-read and copied; order: qpos, qvel, act, [time].
    const qpos = Float64Array.from(data.qpos as Float64Array);
    const qvel = Float64Array.from(data.qvel as Float64Array);
    const act = Float64Array.from(data.act as Float64Array);
    const time = Float64Array.of(data.time);
    return hashFloat64(qpos, qvel, act, time);
  }

  delete(): void {
    const data = this.data;
    const model = this.model;
    this.data = null;
    this.model = null;
    try {
      if (data !== null) data.delete();
    } finally {
      if (model !== null) model.delete();
    }
  }
}

/**
 * The scene XML key loadSpikeScene() loads. An explicit scenePath must be a
 * key of files. Without one, exactly one of the two known scene paths
 * (SPIKE_SCENE_PATHS.web, SPIKE_SCENE_PATHS.original) must be a key of files.
 */
function resolveScenePath(files: ReadonlyMap<string, Uint8Array>, scenePath: string | undefined): string {
  if (scenePath !== undefined) {
    if (!files.has(scenePath)) throw new Error(`loadSpikeScene: files must include "${scenePath}".`);
    return scenePath;
  }
  const hasWeb = files.has(SPIKE_SCENE_PATHS.web);
  const hasOriginal = files.has(SPIKE_SCENE_PATHS.original);
  if (hasWeb && hasOriginal) {
    throw new Error(
      `loadSpikeScene: files include both "${SPIKE_SCENE_PATHS.web}" and "${SPIKE_SCENE_PATHS.original}"; ` +
        "pass scenePath to choose one.",
    );
  }
  if (hasWeb) return SPIKE_SCENE_PATHS.web;
  if (hasOriginal) return SPIKE_SCENE_PATHS.original;
  throw new Error(
    `loadSpikeScene: files must include "${SPIKE_SCENE_PATHS.web}" or "${SPIKE_SCENE_PATHS.original}" ` +
      "(or pass scenePath naming a scene XML in files).",
  );
}

/**
 * Writes every entry of files into the Emscripten virtual file system under
 * "/" (keys are repo-relative paths such as "assets/so101_web/so101.xml";
 * values are DECODED bytes, never .gz) and loads the scene XML at scenePath.
 *
 * scenePath defaults to whichever of SPIKE_SCENE_PATHS.web (preferred name:
 * SPIKE_SCENE_PATH) or SPIKE_SCENE_PATHS.original is in files; if both or
 * neither are, it throws. So readSpikeSceneFiles("original") followed by
 * loadSpikeScene(mj, files) loads the original scene, and the default
 * readSpikeSceneFiles() loads the web scene.
 *
 * A file whose VFS copy already has identical bytes is not rewritten, so
 * MuJoCo's mesh cache stays valid across repeat loads; a file with different
 * bytes is overwritten. Throws "MuJoCo Error: Loading error: ..." if the XML
 * does not compile.
 */
export function loadSpikeScene(
  mj: MujocoModule,
  files: ReadonlyMap<string, Uint8Array>,
  scenePath?: string,
): SpikeScene {
  const path = resolveScenePath(files, scenePath);
  writeFiles(mj, files);
  const model = mj.MjModel.from_xml_path("/" + path);
  let scene: MujocoSpikeScene | undefined;
  try {
    scene = new MujocoSpikeScene(mj, model);
    return scene;
  } finally {
    if (scene === undefined) model.delete();
  }
}

// ---------------------------------------------------------------------------
// Spike task 2: mouse-control prototype. Added below; nothing above changed.
// See src/sim/README.md, "Prototype API".

import { PROTOTYPE_SCENE_PATH as PROTOTYPE_SCENE_XML } from "./prototypeApi.js";
import {
  checkPrototypeLoad,
  prototypeSceneFromModel,
  type PrototypeSceneExt,
  type PrototypeSceneOptions,
} from "./prototype.js";

export * from "./prototypeApi.js";
export * from "./control.js";
export * from "./ik.js";
export * from "./vertical.js";
export * from "./prototype.js";
export * from "./rollout.js";
export * from "./session.js";
export * from "./demo.js";
export * from "./training.js";
export * from "./divergence.js";
export * from "./scriptedDemos.js";

/**
 * Loads the prototype scene (spike task 2). Same VFS rules as
 * loadSpikeScene: files holds DECODED bytes keyed by repo-relative path
 * (".gz" stripped) and must include PROTOTYPE_SCENE_PATH; files whose VFS
 * copy is already identical are not rewritten. options.scheme picks the
 * vertical behaviour (default DEFAULT_VERTICAL_SCHEME). The scene starts at
 * keyframe "home". Throws "MuJoCo Error: Loading error: ..." if the XML does
 * not compile.
 */
export function loadPrototypeScene(
  mj: MujocoModule,
  files: ReadonlyMap<string, Uint8Array>,
  options: PrototypeSceneOptions = {},
): PrototypeSceneExt {
  const scheme = checkPrototypeLoad(files, options);
  writeFiles(mj, files);
  const model = mj.MjModel.from_xml_path("/" + PROTOTYPE_SCENE_XML);
  return prototypeSceneFromModel(mj, model, scheme);
}
