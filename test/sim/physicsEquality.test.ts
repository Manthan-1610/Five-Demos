/**
 * QA ("Shrink the meshes"): INDEPENDENT bitwise compiled-physics equality
 * between the original scene (assets/scenes/so101_block.xml) and the derived
 * web scene (assets/scenes/so101_block_web.xml). Written without
 * scripts/lib/physics-check.ts on purpose, so the generator's self-check and
 * this test do not share a bug.
 *
 * Both scenes are compiled with @mujoco/mujoco directly in ONE module, each
 * under its own VFS root ("/orig/", "/web/", "/neg/"), so MuJoCo's per-file
 * mesh cache can never hand one scene's mesh to another. Model fields are
 * live views into wasm memory: every field is copied (.slice()) before it is
 * compared, and comparisons are byte-level on the copies, so -0 vs +0 and
 * NaN payloads count as differences.
 *
 * A negative control nudges one vertex coordinate of the collision mesh
 * wrist_roll_follower_so101_gripper_part0_v1 by one float32 ULP (in memory
 * only; nothing under assets/ is written) and checks that the comparison
 * reports it. A sanity test checks that visual geoms DO differ, which proves
 * the test is looking at the derived model and not the original twice.
 *
 * A second block ("accepted differences ...") pins the compiled fields that
 * DO differ outside that set, as documented in src/sim/README.md, section
 * "Compiled fields that differ between variants (accepted)": dof_length on
 * DOFs 0, 1, 3, 4, 5 only, stat.meansize/extent/center, and visual-mesh
 * bookkeeping. It enumerates every MjModel/MjOption/MjStatistic getter of the
 * binding, so any OTHER field that starts to differ fails the test. It also
 * checks the precondition that makes dof_length harmless (island sleeping
 * off) and runs a 2,000-step driven comparison of the two variants.
 *
 * Never reads mj.HEAPU8 or mj.wasmMemory. Every MjModel, MjData and embind
 * handle (opt, stat, vis) is deleted.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MjModel } from "@mujoco/mujoco";
import { BLOCK_BODY_NAME, SPIKE_SCENE_PATHS, loadMujoco, type MujocoModule } from "../../src/sim/index.js";
import { readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";
import { hashFloat64 } from "../../src/core/hash.js";

const TIMEOUT_MS = 60_000;

/** The meshes that carry physics and must compile bitwise-identically (see the CTO brief). */
const PHYSICS_MESHES = [
  "wrist_roll_follower_so101_gripper_part0_v1",
  "moving_jaw_so101_gripper_part0_v1",
  "moving_jaw_so101_gripper_part1_v1",
  "wrist_roll_follower_so101_camera_mount",
] as const;

const COUNTS = ["nq", "nv", "nu", "nbody", "ngeom", "njnt"] as const;
/** Required body fields, then extras compared too when the binding exposes them. */
const BODY_FIELDS = ["body_mass", "body_inertia", "body_ipos", "body_iquat"] as const;
const BODY_EXTRA_FIELDS = ["body_pos", "body_quat", "body_subtreemass"] as const;
/** Per-geom fields (with width) compared for every contact-enabled geom. */
const CONTACT_GEOM_FIELDS: readonly (readonly [string, number])[] = [
  ["geom_type", 1],
  ["geom_size", 3],
  ["geom_pos", 3],
  ["geom_quat", 4],
  ["geom_friction", 3],
];

const NEG_MESH_KEY = "assets/so101_web/assets/wrist_roll_follower_so101_gripper_part0_v1.stl";

type Typed = Float64Array | Float32Array | Int32Array | Uint8Array;

let mj: MujocoModule;
let original: MjModel;
let web: MjModel;

/** Writes files under root + key and compiles root + scenePath. */
function compile(root: string, files: ReadonlyMap<string, Uint8Array>, scenePath: string): MjModel {
  for (const key of Array.from(files.keys()).sort()) {
    const path = root + key;
    mj.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")), 0o777);
    mj.FS.writeFile(path, files.get(key)!);
  }
  return mj.MjModel.from_xml_path(root + scenePath);
}

beforeAll(async () => {
  mj = await loadMujoco();
  original = compile("/orig/", readSpikeSceneFiles("original"), SPIKE_SCENE_PATHS.original);
  web = compile("/web/", readSpikeSceneFiles("web"), SPIKE_SCENE_PATHS.web);
}, TIMEOUT_MS);

afterAll(() => {
  original?.delete();
  web?.delete();
});

function hasField(model: MjModel, name: string): boolean {
  const value = (model as unknown as Record<string, unknown>)[name];
  return ArrayBuffer.isView(value);
}

/** Copy of a typed-array model field (the binding returns live views into wasm memory). */
function field(model: MjModel, name: string): Typed {
  const value = (model as unknown as Record<string, unknown>)[name];
  if (
    !(value instanceof Float64Array || value instanceof Float32Array || value instanceof Int32Array || value instanceof Uint8Array)
  ) {
    throw new Error(`MjModel.${name} is not a typed array (got ${Object.prototype.toString.call(value)}).`);
  }
  return value.slice();
}

/** Byte-level equality of two typed arrays of the same element type. */
function sameBits(a: Typed, b: Typed): boolean {
  if (a.constructor !== b.constructor || a.length !== b.length) return false;
  const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function meshId(model: MjModel, name: string): number {
  const id = mj.mj_name2id(model, mj.mjtObj.mjOBJ_MESH.value, name);
  if (id < 0) throw new Error(`mesh "${name}" not found`);
  return id;
}

interface CompiledMesh {
  readonly vertnum: number;
  readonly facenum: number;
  readonly vert: Typed;
  readonly face: Typed;
}

function compiledMesh(model: MjModel, name: string): CompiledMesh {
  const id = meshId(model, name);
  const vertadr = field(model, "mesh_vertadr")[id]!;
  const vertnum = field(model, "mesh_vertnum")[id]!;
  const faceadr = field(model, "mesh_faceadr")[id]!;
  const facenum = field(model, "mesh_facenum")[id]!;
  return {
    vertnum,
    facenum,
    vert: field(model, "mesh_vert").slice(3 * vertadr, 3 * (vertadr + vertnum)),
    face: field(model, "mesh_face").slice(3 * faceadr, 3 * (faceadr + facenum)),
  };
}

/** Names of compiled-mesh parts that differ between a and b (empty = bitwise equal). */
function meshDiffs(a: MjModel, b: MjModel, name: string): string[] {
  const x = compiledMesh(a, name);
  const y = compiledMesh(b, name);
  const diffs: string[] = [];
  if (x.vertnum !== y.vertnum) diffs.push(`vertnum ${x.vertnum} vs ${y.vertnum}`);
  if (x.facenum !== y.facenum) diffs.push(`facenum ${x.facenum} vs ${y.facenum}`);
  if (!sameBits(x.vert, y.vert)) diffs.push("vert");
  if (!sameBits(x.face, y.face)) diffs.push("face");
  return diffs;
}

function contactGeoms(model: MjModel): number[] {
  const contype = field(model, "geom_contype");
  const conaffinity = field(model, "geom_conaffinity");
  const out: number[] = [];
  for (let g = 0; g < model.ngeom; g++) if (contype[g] !== 0 || conaffinity[g] !== 0) out.push(g);
  return out;
}

describe("compiled physics: original vs derived web scene (bitwise)", () => {
  it("counts nq, nv, nu, nbody, ngeom, njnt are equal; nmesh is 18 vs 17", () => {
    for (const key of COUNTS) expect(web[key], key).toBe(original[key]);
    expect([original.nq, original.nv, original.nu, original.nbody, original.njnt]).toEqual([13, 12, 6, 10, 7]);
    expect(original.nmesh).toBe(18);
    expect(web.nmesh).toBe(17);
  });

  it("body inertials are bitwise equal (body_mass/inertia/ipos/iquat, plus pos/quat/subtreemass)", () => {
    const compared: string[] = [];
    for (const name of [...BODY_FIELDS, ...BODY_EXTRA_FIELDS]) {
      const required = (BODY_FIELDS as readonly string[]).includes(name);
      if (!required && !(hasField(original, name) && hasField(web, name))) continue;
      const a = field(original, name);
      const b = field(web, name);
      expect(a.length, name).toBeGreaterThan(0);
      expect(sameBits(a, b), name).toBe(true);
      compared.push(name);
    }
    expect(compared).toEqual(expect.arrayContaining([...BODY_FIELDS]));
  });

  it("the contact-enabled geom set is identical and each geom's type/size/pos/quat/friction is bitwise equal", () => {
    const ca = contactGeoms(original);
    const cb = contactGeoms(web);
    expect(cb).toEqual(ca);
    expect(ca.length).toBe(33); // measured here; Engineering also reported 33
    for (const g of ca) {
      for (const [name, width] of CONTACT_GEOM_FIELDS) {
        const a = field(original, name).slice(width * g, width * (g + 1));
        const b = field(web, name).slice(width * g, width * (g + 1));
        expect(a.length).toBe(width);
        expect(sameBits(a, b), `geom ${g} ${name}`).toBe(true);
      }
    }
    // A contact geom that is a mesh references the same mesh by NAME (ids shift by one).
    const meshType = mj.mjtGeom.mjGEOM_MESH.value;
    const types = field(original, "geom_type");
    const dataA = field(original, "geom_dataid");
    const dataB = field(web, "geom_dataid");
    const contactMeshNames = new Set<string>();
    for (const g of ca) {
      if (types[g] !== meshType) continue;
      const na = mj.mj_id2name(original, mj.mjtObj.mjOBJ_MESH.value, dataA[g]!);
      const nb = mj.mj_id2name(web, mj.mjtObj.mjOBJ_MESH.value, dataB[g]!);
      expect(nb, `geom ${g}`).toBe(na);
      contactMeshNames.add(na);
    }
    // The contact meshes are exactly the 3 gripper collision meshes.
    expect([...contactMeshNames].sort()).toEqual([PHYSICS_MESHES[0], PHYSICS_MESHES[1], PHYSICS_MESHES[2]].sort());
  });

  it("the 4 physics meshes have bitwise-equal compiled vertex and face data", () => {
    for (const name of PHYSICS_MESHES) {
      // Mesh ids differ by the deleted declaration, so look up by name.
      expect(meshId(original, name)).toBeGreaterThanOrEqual(0);
      expect(meshId(web, name)).toBeGreaterThanOrEqual(0);
      expect(meshDiffs(original, web, name), name).toEqual([]);
      const m = compiledMesh(web, name);
      expect(m.vertnum).toBeGreaterThan(0);
      expect(m.facenum).toBeGreaterThan(0);
      expect(m.vert.length).toBe(3 * m.vertnum);
      expect(m.face.length).toBe(3 * m.facenum);
    }
  });

  it("visual geoms are allowed to differ, and every difference lies outside the compared set", () => {
    const contype = field(original, "geom_contype");
    const conaffinity = field(original, "geom_conaffinity");
    const types = field(original, "geom_type");
    const meshType = mj.mjtGeom.mjGEOM_MESH.value;
    const differing: number[] = [];
    for (let g = 0; g < original.ngeom; g++) {
      let differs = false;
      for (const [name, width] of [...CONTACT_GEOM_FIELDS, ["geom_rbound", 1] as const]) {
        const a = field(original, name).slice(width * g, width * (g + 1));
        const b = field(web, name).slice(width * g, width * (g + 1));
        if (!sameBits(a, b)) differs = true;
      }
      if (differs) differing.push(g);
    }
    // The derived model really is different...
    expect(differing.length).toBeGreaterThan(0);
    // ...but only on visual (contype = conaffinity = 0) mesh geoms.
    for (const g of differing) {
      expect(contype[g], `geom ${g}`).toBe(0);
      expect(conaffinity[g], `geom ${g}`).toBe(0);
      expect(types[g], `geom ${g}`).toBe(meshType);
    }
    // And at least one simplified visual mesh has fewer compiled vertices.
    const visualNames: string[] = [];
    for (let i = 0; i < web.nmesh; i++) {
      const name = mj.mj_id2name(web, mj.mjtObj.mjOBJ_MESH.value, i);
      if (!(PHYSICS_MESHES as readonly string[]).includes(name)) visualNames.push(name);
    }
    expect(visualNames).toHaveLength(13);
    const fewer = visualNames.filter((n) => compiledMesh(web, n).vertnum < compiledMesh(original, n).vertnum);
    expect(fewer.length).toBeGreaterThan(0);
  });

  it(
    "negative control: a one-ULP nudge of one collision-mesh vertex is detected",
    () => {
      const files = readSpikeSceneFiles("web");
      const stl = files.get(NEG_MESH_KEY);
      expect(stl).toBeDefined();
      const nudged = Uint8Array.from(stl!);
      const view = new DataView(nudged.buffer, nudged.byteOffset, nudged.byteLength);
      const off = 84 + 12; // first triangle, first vertex, x (after the 80-byte header, count and normal)
      const bits = view.getUint32(off, true);
      expect(bits & 0x7fffffff).not.toBe(0); // not +-0, so +1 on the bit pattern is exactly one ULP away
      view.setUint32(off, bits + 1, true);
      expect(view.getFloat32(off, true)).not.toBe(new DataView(stl!.buffer, stl!.byteOffset).getFloat32(off, true));
      files.set(NEG_MESH_KEY, nudged);

      const neg = compile("/neg/", files, SPIKE_SCENE_PATHS.web);
      try {
        const diffs = meshDiffs(original, neg, PHYSICS_MESHES[0]);
        expect(diffs.length).toBeGreaterThan(0);
        // The other physics meshes are untouched in the negative model.
        for (const name of PHYSICS_MESHES.slice(1)) expect(meshDiffs(original, neg, name), name).toEqual([]);
      } finally {
        neg.delete();
        files.clear();
      }
    },
    TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Accepted differences outside the physics set (src/sim/README.md, section
// "Compiled fields that differ between variants (accepted)").
// ---------------------------------------------------------------------------

/**
 * DOFs whose dof_length may differ: shoulder_pan (0), shoulder_lift (1),
 * wrist_flex (3), wrist_roll (4), gripper (5). elbow_flex (2) and the 6 block
 * free-joint DOFs (6-11) must stay bitwise equal.
 */
const DOF_LENGTH_ACCEPTED: readonly number[] = [0, 1, 3, 4, 5];
/**
 * Bounds on each accepted dof_length difference. Measured (Node 22.17.1,
 * 2026-12-23), original -> web, |delta| and |delta|/original:
 *   0 shoulder_pan  0.10118023949130611 -> 0.10107483354526207  1.054e-4 m  1.042e-3
 *   1 shoulder_lift 0.11276760100035259 -> 0.11270540743258638  6.22e-5 m   5.515e-4
 *   3 wrist_flex    0.078803612313541826 -> 0.078790289688231346 1.33e-5 m   1.691e-4
 *   4 wrist_roll    0.094832182975342877 -> 0.094799077875798693 3.31e-5 m   3.491e-4
 *   5 gripper       0.068880319840091991 -> 0.069021429477805665 1.411e-4 m  2.0486e-3
 * Equal: 2 elbow_flex 0.12499085169903718, 6-8 = 1, 9-11 = 0.025980762113533160.
 * Relative bound 2.5e-3 = measured max (2.05e-3) plus about 20 % headroom.
 * Absolute bound 5e-4 m = the visual-mesh deviation acceptance bound (0.5 mm):
 * a rotational dof_length is a body size built from visual-geom extents, and
 * the simplified surfaces move by at most that much.
 */
const DOF_LENGTH_MAX_REL = 2.5e-3;
const DOF_LENGTH_MAX_ABS = 5e-4;

/** Problems with a dof_length pair (empty = within the documented acceptance). */
function dofLengthProblems(a: Float64Array, b: Float64Array): string[] {
  if (a.length !== b.length) return [`length ${a.length} vs ${b.length}`];
  const problems: string[] = [];
  const differing: number[] = [];
  for (let i = 0; i < a.length; i++) if (!sameBits(a.subarray(i, i + 1), b.subarray(i, i + 1))) differing.push(i);
  if (differing.join(",") !== DOF_LENGTH_ACCEPTED.join(",")) {
    problems.push(`differing DOFs [${differing.join(",")}], accepted exactly [${DOF_LENGTH_ACCEPTED.join(",")}]`);
  }
  for (const i of DOF_LENGTH_ACCEPTED) {
    const x = a[i]!;
    const y = b[i]!;
    if (!(Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0)) {
      problems.push(`DOF ${i}: not finite and positive (${x}, ${y})`);
      continue;
    }
    const abs = Math.abs(y - x);
    if (abs > DOF_LENGTH_MAX_ABS) problems.push(`DOF ${i}: |delta| ${abs} > ${DOF_LENGTH_MAX_ABS}`);
    if (abs / x > DOF_LENGTH_MAX_REL) problems.push(`DOF ${i}: relative ${abs / x} > ${DOF_LENGTH_MAX_REL}`);
  }
  return problems;
}

/** Copy of x with element i moved up by exactly one float64 ULP (x[i] finite, > 0). */
function nudgeUlp(x: Float64Array, i: number): Float64Array {
  const y = x.slice();
  const bits = new BigUint64Array(y.buffer, y.byteOffset, y.length);
  bits[i] = bits[i]! + 1n;
  return y;
}

/**
 * Byte snapshot of every getter-backed value field of an embind handle
 * (MjModel, MjOption, MjStatistic), keyed by getter name. Typed arrays are
 * stored as copies of their bytes, numbers as their float64 bytes (so -0 and
 * NaN payloads count), bigint/boolean as strings. Nested embind handles are
 * deleted at once and listed in `handles`; they are compared separately.
 */
interface Snapshot {
  readonly values: ReadonlyMap<string, string | Uint8Array>;
  readonly typedArrays: number;
  readonly handles: readonly string[];
}

/** MjModel getters not compared field-by-field: the raw arena (its size, nbuffer, is compared). */
const SNAPSHOT_SKIP: ReadonlySet<string> = new Set(["buffer"]);

function snapshot(handle: object): Snapshot {
  const proto = Object.getPrototypeOf(handle) as object;
  const record = handle as unknown as Record<string, unknown>;
  const values = new Map<string, string | Uint8Array>();
  const handles: string[] = [];
  let typedArrays = 0;
  for (const name of Object.getOwnPropertyNames(proto).sort()) {
    if (SNAPSHOT_SKIP.has(name)) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (desc?.get === undefined) continue;
    const value = record[name];
    if (ArrayBuffer.isView(value)) {
      typedArrays++;
      values.set(name, new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice());
    } else if (typeof value === "number") {
      values.set(name, new Uint8Array(Float64Array.of(value).buffer));
    } else if (typeof value === "bigint" || typeof value === "boolean") {
      values.set(name, `${typeof value}:${String(value)}`);
    } else if (value !== null && typeof value === "object" && typeof (value as { delete?: unknown }).delete === "function") {
      (value as { delete(): void }).delete();
      handles.push(name);
    } else {
      throw new Error(`snapshot: getter "${name}" has unexpected type ${typeof value}`);
    }
  }
  return { values, typedArrays, handles };
}

function sameValue(a: string | Uint8Array | undefined, b: string | Uint8Array | undefined): boolean {
  if (typeof a === "string" || typeof b === "string" || a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Sorted names whose snapshot values differ (or exist on one side only). */
function diffSnapshots(a: Snapshot, b: Snapshot): string[] {
  const names = new Set([...a.values.keys(), ...b.values.keys()]);
  return [...names].sort().filter((n) => !sameValue(a.values.get(n), b.values.get(n)));
}

/**
 * Every MjModel field allowed to differ between the variants (measured
 * 2026-12-23 by enumerating all 504 typed-array and 102 number getters).
 * Apart from dof_length, all of them follow from the 13 simplified visual
 * meshes or from the removed mesh declaration (ids and name offsets shift).
 */
const ACCEPTED_MODEL_DIFFS: ReadonlySet<string> = new Set([
  "dof_length",
  // Visual geoms re-centred on their simplified meshes; geom_dataid shifts because one mesh id is gone.
  "geom_aabb", "geom_dataid", "geom_pos", "geom_quat", "geom_rbound", "geom_size",
  // Mesh data and its BVH.
  "bvh_aabb", "bvh_child", "bvh_depth", "bvh_nodeid",
  "mesh_bvhadr", "mesh_bvhnum", "mesh_extrema", "mesh_face", "mesh_faceadr", "mesh_facenormal", "mesh_facenum",
  "mesh_facetexcoord", "mesh_graphadr", "mesh_hullvertadr", "mesh_normal", "mesh_normaladr", "mesh_normalnum",
  "mesh_octadr", "mesh_octnum", "mesh_pathadr", "mesh_polyadr", "mesh_polymapadr", "mesh_polymapnum", "mesh_polynum",
  "mesh_pos", "mesh_quat", "mesh_scale", "mesh_texcoordadr", "mesh_texcoordnum", "mesh_vert", "mesh_vertadr",
  "mesh_vertnum",
  // Names and paths (one mesh name and file path fewer).
  "name_actuatoradr", "name_matadr", "name_meshadr", "names", "names_map", "paths",
  // Sizes.
  "nbuffer", "nbvh", "nbvhstatic", "nmesh", "nmeshface", "nmeshnormal", "nmeshvert", "nnames", "nnames_map", "npaths",
  // Compilation signature (bigint). Measured: deterministic (two compiles of the
  // original give 16174875854919675633, the web model 2268041273541921445), and
  // different because the compiled model differs. It identifies the model an
  // MjData was made for; each variant only ever steps its own MjData. Not listed
  // in src/sim/README.md's table at the time of writing.
  "signature",
]);

/** Field-name prefixes of DOF/body/joint/actuator-level data: only dof_length may differ among them. */
const DYNAMICS_PREFIX = /^(body|dof|jnt|actuator|tendon|tree|eq|equality|site|sensor|exclude|pair|key)_/;

/** The visual geoms (contype = conaffinity = 0) that use a simplified mesh (src/sim/README.md). */
const DIFFERING_VISUAL_GEOMS: readonly number[] = [2, 3, 4, 5, 6, 8, 10, 11, 13, 15, 17, 19, 20, 22, 24, 25, 43];

let modelSnapshots: { original: Snapshot; web: Snapshot } | undefined;
function modelSnaps(): { original: Snapshot; web: Snapshot } {
  modelSnapshots ??= { original: snapshot(original), web: snapshot(web) };
  return modelSnapshots;
}

interface StatValues {
  readonly meansize: number;
  readonly extent: number;
  readonly center: Float64Array;
  readonly meaninertia: number;
  readonly meanmass: number;
}

function statValues(model: MjModel): StatValues {
  const stat = model.stat; // embind handle: must be deleted
  try {
    return {
      meansize: stat.meansize,
      extent: stat.extent,
      center: Float64Array.from(stat.center as ArrayLike<number>),
      meaninertia: stat.meaninertia,
      meanmass: stat.meanmass,
    };
  } finally {
    stat.delete();
  }
}

function withOpt<T>(model: MjModel, fn: (opt: MjModel["opt"]) => T): T {
  const opt = model.opt; // embind handle: must be deleted
  try {
    return fn(opt);
  } finally {
    opt.delete();
  }
}

/** Bitwise equality of two numbers (so -0 vs +0 and NaN payloads differ). */
function sameNumber(a: number, b: number): boolean {
  return sameBits(Float64Array.of(a), Float64Array.of(b));
}

describe("accepted differences outside the physics set (documented in src/sim/README.md)", () => {
  it("dof_length differs at exactly DOFs 0, 1, 3, 4, 5, each by at most 2.5e-3 relative and 0.5 mm", () => {
    const a = field(original, "dof_length") as Float64Array;
    const b = field(web, "dof_length") as Float64Array;
    expect(a).toBeInstanceOf(Float64Array);
    expect(a.length).toBe(original.nv);
    expect(a.length).toBe(12);
    // elbow_flex and the 6 block DOFs are bitwise equal.
    for (const i of [2, 6, 7, 8, 9, 10, 11]) expect(sameBits(a.subarray(i, i + 1), b.subarray(i, i + 1)), `DOF ${i}`).toBe(true);
    expect(dofLengthProblems(a, b)).toEqual([]);
  });

  it("negative control: one extra differing DOF (one ULP) or a difference over the bound is reported", () => {
    const a = field(original, "dof_length") as Float64Array;
    const b = field(web, "dof_length") as Float64Array;
    expect(dofLengthProblems(a, b)).toEqual([]);
    for (const i of [2, 6, 11]) {
      const nudged = nudgeUlp(b, i);
      expect(nudged[i]).not.toBe(b[i]);
      const problems = dofLengthProblems(a, nudged);
      expect(problems.length, `DOF ${i}`).toBeGreaterThan(0);
      expect(problems[0]).toContain("differing DOFs");
    }
    // An accepted DOF that stops differing is also reported (the documented list would be stale).
    const healed = b.slice();
    healed[5] = a[5]!;
    expect(dofLengthProblems(a, healed).length).toBeGreaterThan(0);
    // An accepted DOF whose difference grows past the bound is reported.
    const grown = b.slice();
    grown[5] = a[5]! * (1 + 2 * DOF_LENGTH_MAX_REL);
    expect(dofLengthProblems(a, grown).join("; ")).toContain("DOF 5: relative");
  });

  it("island sleeping is OFF in both models (the precondition that makes dof_length harmless)", () => {
    // dof_length is read only by island sleeping (engine_sleep.c scales qvel by
    // it before comparing with sleep_tolerance). Sleeping runs only when
    // mjENBL_SLEEP is set in opt.enableflags. IF SLEEPING IS EVER ENABLED, THIS
    // ACCEPTANCE NO LONGER HOLDS: the two variants could fall asleep at
    // different steps and their trajectories could diverge.
    const sleepBit = mj.mjtEnableBit.mjENBL_SLEEP.value;
    expect(sleepBit).toBe(16); // @mujoco/mujoco 4.2.0 mujoco.d.ts: mjENBL_SLEEP: mjtEnableBitValue<16>
    for (const [label, model] of [["original", original], ["web", web]] as const) {
      const [enableflags, sleepTolerance] = withOpt(model, (opt) => [opt.enableflags, opt.sleep_tolerance] as const);
      expect(enableflags & sleepBit, `${label} enableflags & mjENBL_SLEEP`).toBe(0);
      expect(enableflags, `${label} enableflags`).toBe(0); // measured: 0 in both
      expect(sleepTolerance, `${label} sleep_tolerance`).toBe(0.001); // measured, equal in both
    }
  });

  it("stat.meansize/extent/center are finite and differ slightly; meaninertia and meanmass are bitwise equal", () => {
    // Measured (Node 22.17.1, 2026-12-23):
    //   meansize original 0.084725711330635917, web 0.084710172847257612
    //   extent   original 0.51385167082783600,  web 0.51381015134903907
    //   center   original (0.17507691181809495, 0, 0.079838592143678916)
    //            web      (0.17509767155749337, 0, 0.079866578041512898)
    //   meaninertia 0.024454363893321517 and meanmass 0.074716666666666667 in both.
    // meansize/extent/center are read only by visualisation code (free-camera
    // defaults, clip planes, decoration scale), so they are allowed to differ.
    // meanmass scales mouse perturbation forces, so it must stay equal.
    const a = statValues(original);
    const b = statValues(web);
    for (const s of [a, b]) {
      expect(Number.isFinite(s.meansize) && s.meansize > 0).toBe(true);
      expect(Number.isFinite(s.extent) && s.extent > 0).toBe(true);
      expect(s.center.length).toBe(3);
      for (const c of s.center) expect(Number.isFinite(c)).toBe(true);
    }
    expect(sameNumber(a.meansize, b.meansize), "meansize differs").toBe(false);
    expect(sameNumber(a.extent, b.extent), "extent differs").toBe(false);
    expect(sameBits(a.center, b.center), "center differs").toBe(false);
    // Regression guard: each moves by far less than the 0.5 mm visual-mesh bound
    // (measured |delta|: meansize 1.55e-5, extent 4.15e-5, center <= 2.80e-5).
    expect(Math.abs(a.meansize - b.meansize)).toBeLessThanOrEqual(5e-4);
    expect(Math.abs(a.extent - b.extent)).toBeLessThanOrEqual(5e-4);
    for (let k = 0; k < 3; k++) expect(Math.abs(a.center[k]! - b.center[k]!), `center[${k}]`).toBeLessThanOrEqual(5e-4);
    expect(sameNumber(a.meaninertia, b.meaninertia), "meaninertia").toBe(true);
    expect(sameNumber(a.meanmass, b.meanmass), "meanmass").toBe(true);
  });

  it("completeness guard: of all MjModel/MjOption/MjStatistic fields, only the documented ones differ", () => {
    const { original: so, web: sw } = modelSnaps();
    // The enumeration really sees the binding's fields.
    expect(so.typedArrays).toBeGreaterThanOrEqual(500); // measured 504
    expect(so.values.size).toBeGreaterThanOrEqual(600); // measured 504 typed + 102 number + 4 others
    for (const name of ["dof_length", "body_mass", "jnt_range", "actuator_gainprm", "geom_friction", "nq", "nv"]) {
      expect(so.values.has(name), name).toBe(true);
    }
    expect([...so.handles].sort()).toEqual(["opt", "stat", "vis"]);
    expect([...sw.values.keys()]).toEqual([...so.values.keys()]);

    const differing = diffSnapshots(so, sw);
    const unexpected = differing.filter((n) => !ACCEPTED_MODEL_DIFFS.has(n));
    expect(unexpected, "MjModel fields that differ but are not documented as accepted").toEqual([]);
    expect(differing.filter((n) => DYNAMICS_PREFIX.test(n))).toEqual(["dof_length"]);
    expect(differing).toContain("dof_length");

    // Per-geom: the size/rbound/aabb/pos/quat differences sit on exactly the
    // 17 visual geoms that use a simplified mesh.
    const contype = field(original, "geom_contype");
    const conaffinity = field(original, "geom_conaffinity");
    const geoms: number[] = [];
    for (let g = 0; g < original.ngeom; g++) {
      let differs = false;
      for (const [name, width] of [["geom_size", 3], ["geom_rbound", 1], ["geom_aabb", 6], ["geom_pos", 3], ["geom_quat", 4]] as const) {
        if (!sameBits(field(original, name).slice(width * g, width * (g + 1)), field(web, name).slice(width * g, width * (g + 1)))) differs = true;
      }
      if (differs) geoms.push(g);
    }
    expect(geoms).toEqual(DIFFERING_VISUAL_GEOMS);
    for (const g of geoms) expect([contype[g], conaffinity[g]], `geom ${g}`).toEqual([0, 0]);

    // MjOption: every field bitwise equal (timestep, solver, flags, gravity, ...).
    const optA = withOpt(original, (opt) => snapshot(opt));
    const optB = withOpt(web, (opt) => snapshot(opt));
    expect(optA.values.size).toBeGreaterThanOrEqual(25); // measured 31 getters
    expect(diffSnapshots(optA, optB)).toEqual([]);

    // MjStatistic: exactly the three visualisation fields differ.
    const statA = (() => { const s = original.stat; try { return snapshot(s); } finally { s.delete(); } })();
    const statB = (() => { const s = web.stat; try { return snapshot(s); } finally { s.delete(); } })();
    expect([...statA.values.keys()]).toEqual(["center", "extent", "meaninertia", "meanmass", "meansize"]);
    expect(diffSnapshots(statA, statB)).toEqual(["center", "extent", "meansize"]);
  });

  it("negative control: the completeness guard reports a one-bit change in a physics field", () => {
    const { original: so, web: sw } = modelSnaps();
    expect(diffSnapshots(so, sw).filter((n) => !ACCEPTED_MODEL_DIFFS.has(n))).toEqual([]);
    for (const name of ["jnt_range", "dof_damping", "nq"]) {
      const bytes = sw.values.get(name);
      expect(bytes, name).toBeInstanceOf(Uint8Array);
      const flipped = (bytes as Uint8Array).slice();
      flipped[0] = flipped[0]! ^ 1;
      const tampered: Snapshot = { ...sw, values: new Map([...sw.values, [name, flipped]]) };
      const unexpected = diffSnapshots(so, tampered).filter((n) => !ACCEPTED_MODEL_DIFFS.has(n));
      expect(unexpected, name).toEqual([name]);
    }
  });

  it("a 2,000-step driven run gives bitwise-identical states in both variants (no randomness)", () => {
    // Same control law as the empirical check in src/sim/README.md: per
    // actuator a, a triangle wave of period 400 + 70a steps, phase offset 37a,
    // 60 % of the half ctrlrange around its midpoint, set before every step.
    // The two variants are compared with each other; no golden literal.
    const run = (model: MjModel): { hashes: string[]; block: Float64Array; start: Float64Array } => {
      const data = new mj.MjData(model);
      try {
        mj.mj_resetData(model, data);
        mj.mj_forward(model, data);
        const blockId = mj.mj_name2id(model, mj.mjtObj.mjOBJ_BODY.value, BLOCK_BODY_NAME);
        expect(blockId).toBeGreaterThanOrEqual(0);
        const blockPos = (): Float64Array => (data.xpos as Float64Array).slice(3 * blockId, 3 * blockId + 3);
        const start = blockPos();
        const range = field(model, "actuator_ctrlrange") as Float64Array;
        const hashes: string[] = [];
        for (let s = 0; s < 2000; s++) {
          const ctrl = data.ctrl as Float64Array; // live view: re-read every step
          for (let a = 0; a < model.nu; a++) {
            const period = 400 + 70 * a;
            const phase = (s + 37 * a) % period;
            const tri = phase < period / 2 ? (4 * phase) / period - 1 : 3 - (4 * phase) / period;
            const lo = range[2 * a]!;
            const hi = range[2 * a + 1]!;
            ctrl[a] = (lo + hi) / 2 + (0.6 * tri * (hi - lo)) / 2;
          }
          mj.mj_step(model, data);
          if ((s + 1) % 500 === 0) {
            hashes.push(
              hashFloat64(
                Float64Array.from(data.qpos as Float64Array),
                Float64Array.from(data.qvel as Float64Array),
                Float64Array.from(data.act as Float64Array),
                Float64Array.of(data.time),
              ),
            );
          }
        }
        return { hashes, block: blockPos(), start };
      } finally {
        data.delete();
      }
    };
    const a = run(original);
    const b = run(web);
    expect(a.hashes).toHaveLength(4); // steps 500, 1000, 1500, 2000
    expect(b.hashes).toEqual(a.hashes);
    expect(sameBits(b.block, a.block)).toBe(true);
    // The run exercises arm-block contact: the block is pushed far from its
    // start (measured: from (0.25, 0, 0.066) to about (0.3959, 0.0474, 0.0149)).
    const dx = a.block[0]! - a.start[0]!;
    const dy = a.block[1]! - a.start[1]!;
    const dz = a.block[2]! - a.start[2]!;
    expect(Math.sqrt(dx * dx + dy * dy + dz * dz)).toBeGreaterThan(0.05);
  });
});
