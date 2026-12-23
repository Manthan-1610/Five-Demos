/**
 * Self-verification for scripts/build-web-assets.ts: loads the original and
 * the derived SO-101 scenes with @mujoco/mujoco directly (not src/sim), each
 * on a fresh module, and checks that the compiled physics is bitwise equal
 * and that the golden state hashes are unchanged.
 *
 * Never reads mj.HEAPU8 or mj.wasmMemory (not exported; reading them aborts
 * the module). Every MjModel, MjData and struct handle is deleted.
 */
import loadMujocoFactory from "@mujoco/mujoco";
import type { MainModule, MjModel } from "@mujoco/mujoco";
import { hashFloat64 } from "../../src/core/hash.js";

/** Golden stateHash values from test/sim/determinism.test.ts (never edited). */
export const GOLDEN_LOAD_HASH = "5ead5bac00f8a5a2";
export const GOLDEN_1000_STEP_HASH = "d6c4008b2c70fca5";

type Typed = Float64Array | Float32Array | Int32Array | Uint8Array;

function bytesOf(a: Typed): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
}

function sameBits(a: Typed, b: Typed): boolean {
  if (a.constructor !== b.constructor || a.length !== b.length) return false;
  const x = bytesOf(a);
  const y = bytesOf(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** Copy of a typed-array model field (embind returns live views into wasm memory). */
function field(model: MjModel, name: string): Typed {
  const value = (model as unknown as Record<string, unknown>)[name];
  if (
    !(value instanceof Float64Array || value instanceof Float32Array || value instanceof Int32Array || value instanceof Uint8Array)
  ) {
    throw new Error(`MjModel.${name} is not a typed array.`);
  }
  return value.slice();
}

function slice(a: Typed, start: number, end: number): Typed {
  return a.slice(start, end);
}

export interface LoadedScene {
  readonly mj: MainModule;
  readonly model: MjModel;
}

/** Fresh module, files written under "/" by key, then MjModel.from_xml_path("/" + scenePath). */
export async function loadScene(files: ReadonlyMap<string, Uint8Array>, scenePath: string): Promise<LoadedScene> {
  const mj = await loadMujocoFactory();
  const keys = Array.from(files.keys()).sort();
  for (const key of keys) {
    const slash = key.lastIndexOf("/");
    if (slash > 0) mj.FS.mkdirTree("/" + key.slice(0, slash), 0o777);
    mj.FS.writeFile("/" + key, files.get(key)!);
  }
  const model = mj.MjModel.from_xml_path("/" + scenePath);
  return { mj, model };
}

export function meshNames(scene: LoadedScene): string[] {
  const { mj, model } = scene;
  const names: string[] = [];
  for (let i = 0; i < model.nmesh; i++) names.push(mj.mj_id2name(model, mj.mjtObj.mjOBJ_MESH.value, i));
  return names;
}

export interface MeshData {
  readonly vert: Typed;
  readonly face: Typed;
  readonly pos: Typed;
  readonly quat: Typed;
  readonly graph: Typed;
}

/** Compiled vertex, face, frame and convex-graph data of one mesh, by name. */
export function meshData(scene: LoadedScene, name: string): MeshData {
  const { mj, model } = scene;
  const id = mj.mj_name2id(model, mj.mjtObj.mjOBJ_MESH.value, name);
  if (id < 0) throw new Error(`mesh "${name}" not found.`);
  const vadr = field(model, "mesh_vertadr")[id]!;
  const vnum = field(model, "mesh_vertnum")[id]!;
  const fadr = field(model, "mesh_faceadr")[id]!;
  const fnum = field(model, "mesh_facenum")[id]!;
  const gadr = field(model, "mesh_graphadr")[id]!;
  const graphAll = field(model, "mesh_graph");
  // Graph layout: numvert, numface, vert_edgeadr[nv], vert_globalid[nv],
  // edge_localid[nv + 3 nf], face_globalid[3 nf]; adr -1 = no graph.
  let graph: Typed = new Int32Array(0);
  if (gadr >= 0) {
    const gnv = graphAll[gadr]!;
    const gnf = graphAll[gadr + 1]!;
    graph = slice(graphAll, gadr, gadr + 2 + 3 * gnv + 6 * gnf);
  }
  return {
    vert: slice(field(model, "mesh_vert"), 3 * vadr, 3 * (vadr + vnum)),
    face: slice(field(model, "mesh_face"), 3 * fadr, 3 * (fadr + fnum)),
    pos: slice(field(model, "mesh_pos"), 3 * id, 3 * id + 3),
    quat: slice(field(model, "mesh_quat"), 4 * id, 4 * id + 4),
    graph,
  };
}

export function sameMeshData(a: MeshData, b: MeshData): string[] {
  const diffs: string[] = [];
  if (!sameBits(a.vert, b.vert)) diffs.push("vert");
  if (!sameBits(a.face, b.face)) diffs.push("face");
  if (!sameBits(a.pos, b.pos)) diffs.push("pos");
  if (!sameBits(a.quat, b.quat)) diffs.push("quat");
  if (!sameBits(a.graph, b.graph)) diffs.push("graph");
  return diffs;
}

/** Whole-array fields compared bitwise between the original and derived model. */
const WHOLE_FIELDS = [
  "body_mass", "body_inertia", "body_ipos", "body_iquat", "body_pos", "body_quat", "body_subtreemass", "body_invweight0",
  "jnt_type", "jnt_axis", "jnt_pos", "jnt_range", "dof_damping", "dof_armature", "dof_frictionloss", "dof_invweight0",
  "actuator_gainprm", "actuator_biasprm", "actuator_ctrlrange", "actuator_forcerange",
  "geom_contype", "geom_conaffinity", "geom_bodyid",
] as const;

/** Per-geom fields compared for every geom with contype or conaffinity non-zero (with their widths). */
const CONTACT_GEOM_FIELDS: readonly (readonly [string, number])[] = [
  ["geom_type", 1], ["geom_size", 3], ["geom_pos", 3], ["geom_quat", 4], ["geom_friction", 3],
  ["geom_margin", 1], ["geom_gap", 1], ["geom_solref", 2], ["geom_solimp", 5],
  ["geom_condim", 1], ["geom_priority", 1], ["geom_rbound", 1], ["geom_aabb", 6],
];

export interface EqualityReport {
  readonly counts: Record<string, [number, number]>;
  readonly wholeFields: number;
  readonly contactGeoms: number;
  readonly contactGeomFields: number;
  readonly physicsMeshes: number;
  readonly failures: string[];
}

/** Compiled-physics equality between the original and derived model (bitwise). */
export function compiledPhysicsEquality(orig: LoadedScene, derived: LoadedScene, physicsMeshes: readonly string[]): EqualityReport {
  const failures: string[] = [];
  const counts: Record<string, [number, number]> = {};
  const a = orig.model;
  const b = derived.model;
  for (const key of ["nq", "nv", "nu", "nbody", "ngeom", "njnt"] as const) {
    counts[key] = [a[key], b[key]];
    if (a[key] !== b[key]) failures.push(`${key}: ${a[key]} vs ${b[key]}`);
  }
  if (failures.length > 0) return { counts, wholeFields: 0, contactGeoms: 0, contactGeomFields: 0, physicsMeshes: 0, failures };
  for (const name of WHOLE_FIELDS) {
    if (!sameBits(field(a, name), field(b, name))) failures.push(`${name} differs`);
  }
  const contype = field(a, "geom_contype");
  const conaffinity = field(a, "geom_conaffinity");
  const typeA = field(a, "geom_type");
  const dataA = field(a, "geom_dataid");
  const dataB = field(b, "geom_dataid");
  const meshType = orig.mj.mjtGeom.mjGEOM_MESH.value;
  let contactGeoms = 0;
  for (let g = 0; g < a.ngeom; g++) {
    if (contype[g] === 0 && conaffinity[g] === 0) continue;
    contactGeoms++;
    for (const [name, width] of CONTACT_GEOM_FIELDS) {
      const fa = slice(field(a, name), width * g, width * (g + 1));
      const fb = slice(field(b, name), width * g, width * (g + 1));
      if (!sameBits(fa, fb)) failures.push(`geom ${g} ${name} differs`);
    }
    if (typeA[g] === meshType) {
      // Mesh ids shift because one mesh declaration was removed: compare names.
      const na = orig.mj.mj_id2name(a, orig.mj.mjtObj.mjOBJ_MESH.value, dataA[g]!);
      const nb = derived.mj.mj_id2name(b, derived.mj.mjtObj.mjOBJ_MESH.value, dataB[g]!);
      if (na !== nb) failures.push(`geom ${g} mesh ${na} vs ${nb}`);
    }
  }
  for (const name of physicsMeshes) {
    const diffs = sameMeshData(meshData(orig, name), meshData(derived, name));
    if (diffs.length > 0) failures.push(`physics mesh ${name}: ${diffs.join(", ")} differ`);
  }
  return {
    counts,
    wholeFields: WHOLE_FIELDS.length,
    contactGeoms,
    contactGeomFields: CONTACT_GEOM_FIELDS.length,
    physicsMeshes: physicsMeshes.length,
    failures,
  };
}

/**
 * Golden protocol of test/sim/determinism.test.ts: new MjData, mj_resetData,
 * mj_forward, ctrl left at zero, hash = hashFloat64(qpos, qvel, act, [time]);
 * then 1,000 mj_step and hash again.
 */
export function goldenHashes(scene: LoadedScene): { load: string; after1000: string } {
  const { mj, model } = scene;
  const data = new mj.MjData(model);
  try {
    mj.mj_resetData(model, data);
    mj.mj_forward(model, data);
    const hash = (): string =>
      hashFloat64(
        Float64Array.from(data.qpos as Float64Array),
        Float64Array.from(data.qvel as Float64Array),
        Float64Array.from(data.act as Float64Array),
        Float64Array.of(data.time),
      );
    const load = hash();
    for (let i = 0; i < 1000; i++) mj.mj_step(model, data);
    return { load, after1000: hash() };
  } finally {
    data.delete();
  }
}
