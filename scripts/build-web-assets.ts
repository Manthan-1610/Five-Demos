/**
 * Generator for the derived, web-ready SO-101 model ("Shrink the meshes").
 *
 *   npm run assets:web              regenerate and write every output
 *   npm run assets:web -- --check   regenerate in memory, compare with disk:
 *                                   exit 0 identical, 1 different/missing/extra
 *   npm run assets:web -- --search  re-run the per-mesh targetError search and
 *                                   print the table (writes nothing)
 * Any error (bad input, failed quality bound, failed physics check) exits 2.
 *
 * Inputs (verified by SHA-256 before use, never modified):
 *   assets/so101/so101.xml, assets/so101/LICENSE, assets/so101/assets/*.stl
 *   (the 17 meshes so101.xml uses), assets/scenes/so101_block.xml.
 * Outputs:
 *   assets/so101_web/so101.xml        so101.xml minus the unused mesh line, visual meshes -> .obj
 *   assets/so101_web/assets/*.gz      13 simplified visual meshes (<name>.obj.gz) and the
 *                                     4 physics meshes, losslessly (<name>.stl.gz)
 *   assets/so101_web/LICENSE          byte copy of assets/so101/LICENSE
 *   assets/so101_web/SOURCE.md        provenance and per-file table (Apache-2.0 section 4(b))
 *   assets/scenes/so101_block_web.xml so101_block.xml with the include and meshdir pointed at so101_web
 *
 * Every output byte is deterministic: meshoptimizer (scalar wasm),
 * integer grid quantisation, integer-based number printing, and pako
 * gzip level 9 with a fixed header (MTIME 0, no FNAME, XFL 2, OS 3) rather
 * than node:zlib, whose bundled zlib (Chromium's fork) may produce
 * CPU-dependent deflate streams. Timing printouts go to stderr only.
 * The meshoptimizer and pako versions written into SOURCE.md are read from
 * node_modules and must equal exact pins in package.json, or the script exits 2.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gunzipSync, gzipSync } from "node:zlib";
import { MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import { gzip as pakoGzip } from "pako";
import { twoSidedDeviation, GRID_SPACING_M, type Deviation } from "./lib/deviation.js";
import { readToolVersions, ToolVersionError } from "./lib/toolVersions.js";
import {
  checkFaces,
  decodeObj,
  encodeBinaryStl,
  encodeObj,
  gridPositions,
  parseBinaryStl,
  quantise,
  remapGridMesh,
  weldSoup,
  type IndexedMesh,
} from "./lib/mesh.js";
import {
  compiledPhysicsEquality,
  goldenHashes,
  GOLDEN_1000_STEP_HASH,
  GOLDEN_LOAD_HASH,
  loadScene,
  meshData,
  meshNames,
  sameMeshData,
  type LoadedScene,
} from "./lib/physics-check.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Fixed configuration.

const UPSTREAM_COMMIT = "79a68d43c43bf2a2b281495be4c0fe7759506db2";
// Tool versions named in SOURCE.md are read from node_modules and must equal the
// exact pins in package.json (scripts/lib/toolVersions.ts); see readInputs.
const MESHOPTIMIZER_PKG = "meshoptimizer";
const PAKO_PKG = "pako";

const SRC_XML = "assets/so101/so101.xml";
const SRC_LICENSE = "assets/so101/LICENSE";
const SRC_MESH_DIR = "assets/so101/assets";
const SRC_SCENE = "assets/scenes/so101_block.xml";

const OUT_DIR = "assets/so101_web";
const OUT_XML = "assets/so101_web/so101.xml";
const OUT_LICENSE = "assets/so101_web/LICENSE";
const OUT_SOURCE = "assets/so101_web/SOURCE.md";
const OUT_MESH_DIR = "assets/so101_web/assets";
const OUT_SCENE = "assets/scenes/so101_block_web.xml";

/** Engine first-load wire bytes (mujoco.js + mujoco.wasm, gzip-9), measured in spike task 1. */
const ENGINE_WIRE_BYTES = 1_800_265;
const MUST_BYTES = 5_000_000;
const GO_BYTES = 4_000_000;

/** Acceptance bound per visual mesh, metres. */
const BOUND_MAX_M = 5e-4;
const BOUND_MEAN_M = 1e-4;
/** Safety margin used by --search when choosing targetError (80 % of the bound). */
const SEARCH_MAX_M = 4e-4;
const SEARCH_MEAN_M = 8e-5;
/** targetError candidates tried by --search, largest first (metres). */
const SEARCH_CANDIDATES = [4e-4, 3e-4, 2.5e-4, 2e-4, 1.75e-4, 1.5e-4, 1.25e-4, 1e-4, 7.5e-5, 5e-5, 2.5e-5];

/** Quantisation grid: 1e5 units per metre (10 micrometres), printed with 5 decimals. */
const UNITS_PER_METRE = 100_000;
const GRID_STEP = 1;
const DECIMALS = 5;

const UNUSED_MESH = "moving_jaw_so101_gripper_v1";

/**
 * The 13 visual-only meshes and the meshoptimizer targetError (metres) chosen
 * for each by `--search`: the largest candidate whose independent deviation
 * is <= 0.4 mm max and <= 0.08 mm mean in each direction.
 */
const VISUAL_TARGET_ERROR: ReadonlyMap<string, number> = new Map([
  ["base_motor_holder_so101_v1", 1.5e-4],
  ["base_so101_v2", 1e-4],
  ["motor_holder_so101_base_v1", 1.75e-4],
  ["motor_holder_so101_wrist_v1", 1.5e-4],
  ["moving_jaw_so101_v1", 1.5e-4],
  ["rotation_pitch_so101_v1", 1.25e-4],
  ["sts3215_03a_no_horn_v1", 1.25e-4],
  ["sts3215_03a_v1", 1.25e-4],
  ["under_arm_so101_v1", 1e-4],
  ["upper_arm_so101_v1", 1.25e-4],
  ["waveshare_mounting_plate_so101_v2", 1.5e-4],
  ["wrist_roll_follower_so101_v1", 1.25e-4],
  ["wrist_roll_pitch_so101_v2", 1.5e-4],
]);

/** Meshes that affect physics: shipped as gzip of the original bytes, never converted. */
const PHYSICS_MESHES = [
  "moving_jaw_so101_gripper_part0_v1",
  "moving_jaw_so101_gripper_part1_v1",
  "wrist_roll_follower_so101_camera_mount",
  "wrist_roll_follower_so101_gripper_part0_v1",
] as const;

/** SHA-256 of every input (from assets/so101/SOURCE.md; the scene from commit df28f4a). */
const INPUT_SHA256: ReadonlyMap<string, string> = new Map([
  [SRC_XML, "982c02c027ec0c62d3459d0a6eb00dfb7dc13a451992e72ce99addc71f209805"],
  [SRC_LICENSE, "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"],
  [SRC_SCENE, "5b01a9e19b9c552452c1df0db11ddc77faac90aaf3735480e657c570cdbe534a"],
  [`${SRC_MESH_DIR}/base_motor_holder_so101_v1.stl`, "8cd2f241037ea377af1191fffe0dd9d9006beea6dcc48543660ed41647072424"],
  [`${SRC_MESH_DIR}/base_so101_v2.stl`, "bb12b7026575e1f70ccc7240051f9d943553bf34e5128537de6cd86fae33924d"],
  [`${SRC_MESH_DIR}/motor_holder_so101_base_v1.stl`, "31242ae6fb59d8b15c66617b88ad8e9bded62d57c35d11c0c43a70d2f4caa95b"],
  [`${SRC_MESH_DIR}/motor_holder_so101_wrist_v1.stl`, "887f92e6013cb64ea3a1ab8675e92da1e0beacfd5e001f972523540545e08011"],
  [`${SRC_MESH_DIR}/moving_jaw_so101_gripper_part0_v1.stl`, "3a92e115d1934d4c45cff808c4eff2ea10361a137a7f89940033a1f8a821b88c"],
  [`${SRC_MESH_DIR}/moving_jaw_so101_gripper_part1_v1.stl`, "d10f6c671d26f62988ec95efee9370a0657b5833b3c5f8aad59fd69a87ef2aee"],
  [`${SRC_MESH_DIR}/moving_jaw_so101_v1.stl`, "785a9dded2f474bc1d869e0d3dae398a3dcd9c0c345640040472210d2861fa9d"],
  [`${SRC_MESH_DIR}/rotation_pitch_so101_v1.stl`, "9be900cc2a2bf718102841ef82ef8d2873842427648092c8ed2ca1e2ef4ffa34"],
  [`${SRC_MESH_DIR}/sts3215_03a_no_horn_v1.stl`, "75ef3781b752e4065891aea855e34dc161a38a549549cd0970cedd07eae6f887"],
  [`${SRC_MESH_DIR}/sts3215_03a_v1.stl`, "a37c871fb502483ab96c256baf457d36f2e97afc9205313d9c5ab275ef941cd0"],
  [`${SRC_MESH_DIR}/under_arm_so101_v1.stl`, "d01d1f2de365651dcad9d6669e94ff87ff7652b5bb2d10752a66a456a86dbc71"],
  [`${SRC_MESH_DIR}/upper_arm_so101_v1.stl`, "475056e03a17e71919b82fd88ab9a0b898ab50164f2a7943652a6b2941bb2d4f"],
  [`${SRC_MESH_DIR}/waveshare_mounting_plate_so101_v2.stl`, "e197e24005a07d01bbc06a8c42311664eaeda415bf859f68fa247884d0f1a6e9"],
  [`${SRC_MESH_DIR}/wrist_roll_follower_so101_camera_mount.stl`, "58c457b33a26d9c9bb337aa351173e7123f84719a93f486541adef6eba57ae21"],
  [`${SRC_MESH_DIR}/wrist_roll_follower_so101_gripper_part0_v1.stl`, "370eb470a6ab48b08febcaeb5274d2bcc91246692532ce12c795fb82977def72"],
  [`${SRC_MESH_DIR}/wrist_roll_follower_so101_v1.stl`, "4b17b410a12d64ec39554abc3e8054d8a97384b2dc4a8d95a5ecb2a93670f5f4"],
  [`${SRC_MESH_DIR}/wrist_roll_pitch_so101_v2.stl`, "6c7ec5525b4d8b9e397a30ab4bb0037156a5d5f38a4adf2c7d943d6c56eda5ae"],
]);

/** Header written by pako.gzip(level 9): ID1 ID2 CM FLG MTIME(4) XFL OS. */
const GZIP_HEADER = [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x03] as const;

// ---------------------------------------------------------------------------
// Small helpers.

class GeneratorError extends Error {}

function fail(message: string): never {
  throw new GeneratorError(message);
}

function log(message: string): void {
  process.stderr.write(message + "\n");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function repoPath(key: string): string {
  return resolve(REPO_ROOT, ...key.split("/"));
}

function readRepo(key: string): Uint8Array {
  const buf = readFileSync(repoPath(key));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Replaces exactly one occurrence of from; fails if it occurs 0 or 2+ times. */
function replaceOnce(text: string, from: string, to: string, label: string): string {
  const parts = text.split(from);
  if (parts.length !== 2) fail(`${label}: expected exactly one occurrence of ${JSON.stringify(from)}, found ${parts.length - 1}.`);
  return parts[0]! + to + parts[1]!;
}

/** pako gzip level 9 with the fixed header asserted, and a node:zlib round trip. */
function gzipFixed(bytes: Uint8Array, label: string): Uint8Array {
  const out = pakoGzip(bytes, { level: 9 });
  for (let i = 0; i < GZIP_HEADER.length; i++) {
    if (out[i] !== GZIP_HEADER[i]) fail(`${label}: unexpected gzip header byte ${i}: ${out[i]}.`);
  }
  if (!sameBytes(new Uint8Array(gunzipSync(out)), bytes)) fail(`${label}: gzip round trip failed.`);
  return out;
}

/**
 * toFixed for SOURCE.md, with a value that rounds to zero always printed
 * unsigned: (-0.00001).toFixed(4) is "-0.0000", fixed() gives "0.0000".
 * Formatting only; the number itself is not changed.
 */
function fixed(x: number, digits: number): string {
  const s = x.toFixed(digits);
  return /^-0\.?0*$/.test(s) ? s.slice(1) : s;
}

function mm(metres: number): string {
  return fixed(metres * 1000, 4);
}

// ---------------------------------------------------------------------------
// Inputs and mesh classification.

interface Inputs {
  readonly xml: string;
  readonly license: Uint8Array;
  readonly scene: string;
  readonly meshes: ReadonlyMap<string, Uint8Array>;
  /** Installed, exact-pinned versions of the simplifier and the gzip encoder. */
  readonly meshoptimizerVersion: string;
  readonly pakoVersion: string;
}

function readInputs(): Inputs {
  let tools: ReadonlyMap<string, string>;
  try {
    tools = readToolVersions(REPO_ROOT, [MESHOPTIMIZER_PKG, PAKO_PKG]);
  } catch (err) {
    if (err instanceof ToolVersionError) fail(`tool version check failed: ${err.message}`);
    throw err;
  }
  const files = new Map<string, Uint8Array>();
  const keys = Array.from(INPUT_SHA256.keys()).sort();
  for (const key of keys) {
    if (!existsSync(repoPath(key))) fail(`input ${key} is missing.`);
    const bytes = readRepo(key);
    const got = sha256(bytes);
    if (got !== INPUT_SHA256.get(key)) fail(`input ${key} has SHA-256 ${got}, expected ${INPUT_SHA256.get(key)} (modified?).`);
    files.set(key, bytes);
  }
  const meshes = new Map<string, Uint8Array>();
  for (const [key, bytes] of files) {
    if (key.startsWith(SRC_MESH_DIR + "/")) meshes.set(key.slice(SRC_MESH_DIR.length + 1, -".stl".length), bytes);
  }
  return {
    xml: utf8Decoder.decode(files.get(SRC_XML)!),
    license: files.get(SRC_LICENSE)!,
    scene: utf8Decoder.decode(files.get(SRC_SCENE)!),
    meshes,
    meshoptimizerVersion: tools.get(MESHOPTIMIZER_PKG)!,
    pakoVersion: tools.get(PAKO_PKG)!,
  };
}

function attr(attrs: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];
}

/**
 * Re-derives the mesh classes from so101.xml and fails unless they match the
 * hard-coded lists: visual = every geom using the mesh has class="visual" and
 * no mass attribute; unused = declared but used by no geom; physics = the rest.
 */
function verifyClassification(xml: string): void {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const asset = /<asset>([\s\S]*?)<\/asset>/.exec(text)?.[1] ?? fail("so101.xml has no <asset> block.");
  const declared = Array.from(asset.matchAll(/<mesh\b([^>]*)\/>/g), (m) => {
    const file = attr(m[1]!, "file");
    if (file === undefined || !file.endsWith(".stl") || attr(m[1]!, "name") !== undefined) fail(`unexpected <mesh${m[1]}/>.`);
    return file.slice(0, -4);
  }).sort();
  const uses = new Map<string, { cls: string; mass: boolean }[]>();
  for (const m of text.matchAll(/<geom\b([^>]*)\/>/g)) {
    const mesh = attr(m[1]!, "mesh");
    if (mesh === undefined) continue;
    const list = uses.get(mesh) ?? [];
    list.push({ cls: attr(m[1]!, "class") ?? "", mass: attr(m[1]!, "mass") !== undefined });
    uses.set(mesh, list);
  }
  const visual: string[] = [];
  const physics: string[] = [];
  const unused: string[] = [];
  for (const name of declared) {
    const list = uses.get(name);
    if (list === undefined) unused.push(name);
    else if (list.every((u) => u.cls === "visual" && !u.mass)) visual.push(name);
    else physics.push(name);
  }
  const expectVisual = Array.from(VISUAL_TARGET_ERROR.keys()).sort();
  const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
  if (!same(visual, expectVisual)) fail(`visual meshes in so101.xml: ${visual.join(", ")}; expected ${expectVisual.join(", ")}.`);
  if (!same(physics, [...PHYSICS_MESHES].sort())) fail(`physics meshes in so101.xml: ${physics.join(", ")}.`);
  if (!same(unused, [UNUSED_MESH])) fail(`unused meshes in so101.xml: ${unused.join(", ")}.`);
  log(`classification: ${visual.length} visual, ${physics.length} physics (${physics.join(", ")}), unused ${unused.join(", ")}`);
}

// ---------------------------------------------------------------------------
// Visual meshes.

interface VisualResult {
  readonly name: string;
  readonly targetError: number;
  readonly original: IndexedMesh;
  readonly decoded: IndexedMesh;
  readonly obj: Uint8Array;
  readonly deviation: Deviation;
  readonly bbox: { min: number[]; max: number[] };
}

function deriveVisual(name: string, stl: Uint8Array, targetError: number, original?: IndexedMesh): VisualResult {
  const orig = original ?? weldSoup(parseBinaryStl(stl, name));
  const [simplified] = MeshoptSimplifier.simplify(orig.indices, orig.positions, 3, 0, targetError, ["ErrorAbsolute"]);
  const q = quantise({ positions: orig.positions, indices: simplified }, UNITS_PER_METRE, GRID_STEP);
  for (let i = 0; i < q.grid.length; i++) if (Math.abs(q.grid[i]!) >= 1 << 26) fail(`${name}: coordinate out of grid range.`);
  const indices = q.indices.slice();
  const [remap] = MeshoptEncoder.reorderMesh(indices, true, false);
  const reordered = remapGridMesh(q, remap, indices);
  const text = encodeObj(reordered, DECIMALS);
  const obj = utf8.encode(text);
  const decoded = decodeObj(text, name);
  const expected = gridPositions(reordered);
  if (!sameBytes(new Uint8Array(expected.buffer), new Uint8Array(decoded.positions.buffer))) fail(`${name}: OBJ decode differs from the grid.`);
  const faces = checkFaces(decoded);
  if (faces.nonFinite !== 0 || faces.degenerate !== 0) {
    fail(`${name}: ${faces.nonFinite} non-finite coordinates, ${faces.degenerate} zero-area faces.`);
  }
  const deviation = twoSidedDeviation(orig, decoded);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < orig.positions.length; i++) {
    const c = i % 3;
    min[c] = Math.min(min[c]!, orig.positions[i]!);
    max[c] = Math.max(max[c]!, orig.positions[i]!);
  }
  return { name, targetError, original: orig, decoded, obj, deviation, bbox: { min, max } };
}

function passes(d: Deviation, maxBound: number, meanBound: number): boolean {
  return d.max <= maxBound && d.originalToDerived.mean <= meanBound && d.derivedToOriginal.mean <= meanBound;
}

function runSearch(inputs: Inputs): void {
  log(`search: candidates ${SEARCH_CANDIDATES.map((e) => mm(e)).join(", ")} mm; accept max <= ${mm(SEARCH_MAX_M)} mm, mean <= ${mm(SEARCH_MEAN_M)} mm per direction`);
  const chosen: string[] = [];
  for (const name of VISUAL_TARGET_ERROR.keys()) {
    const original = weldSoup(parseBinaryStl(inputs.meshes.get(name)!, name));
    let pick: number | undefined;
    for (const e of SEARCH_CANDIDATES) {
      const r = deriveVisual(name, inputs.meshes.get(name)!, e, original);
      const ok = passes(r.deviation, SEARCH_MAX_M, SEARCH_MEAN_M);
      log(
        `  ${name} e=${mm(e)} tris=${r.decoded.indices.length / 3} objgz=${gzipFixed(r.obj, name).length} max=${mm(r.deviation.max)} ` +
          `mean o->d ${mm(r.deviation.originalToDerived.mean)} d->o ${mm(r.deviation.derivedToOriginal.mean)} ${ok ? "PASS" : "fail"}`,
      );
      if (ok) {
        pick = e;
        break;
      }
    }
    if (pick === undefined) fail(`search: no candidate passes for ${name}.`);
    chosen.push(`  ["${name}", ${pick}],`);
  }
  process.stdout.write(chosen.join("\n") + "\n");
}

// ---------------------------------------------------------------------------
// Building every output in memory.

interface Build {
  /** Repo-relative path -> bytes, every output including SOURCE.md. */
  readonly outputs: Map<string, Uint8Array>;
  /** Decoded VFS for the derived scene: key = path without .gz. */
  readonly vfs: Map<string, Uint8Array>;
  readonly visual: VisualResult[];
}

function buildOutputs(inputs: Inputs): Build {
  verifyClassification(inputs.xml);

  // so101.xml: delete the unused mesh line, point visual meshes at .obj.
  let xml = replaceOnce(inputs.xml, `    <mesh file="${UNUSED_MESH}.stl"/>\n`, "", "so101.xml");
  for (const name of VISUAL_TARGET_ERROR.keys()) {
    xml = replaceOnce(xml, `<mesh file="${name}.stl"/>`, `<mesh file="${name}.obj"/>`, "so101.xml");
  }
  let scene = replaceOnce(inputs.scene, `file="../so101/so101.xml"`, `file="../so101_web/so101.xml"`, "so101_block.xml");
  scene = replaceOnce(scene, `meshdir="../so101/assets"`, `meshdir="../so101_web/assets"`, "so101_block.xml");
  // The comment describes the original scene; say plainly that this one uses
  // the modified copy (Apache-2.0 section 4(b)). Comments do not reach MuJoCo.
  scene = replaceOnce(scene, "Spike scene (task 1): the unmodified MuJoCo Menagerie SO-101 arm,", "Spike scene (task 1), web variant: the MODIFIED SO-101 web copy,", "so101_block.xml");
  scene = replaceOnce(
    scene,
    "The SO-101 model is included as-is from ../so101/so101.xml. Its own",
    "Generated by npm run assets:web. The model is the modified copy in\n  ../so101_web/so101.xml (simplified visual meshes; see\n  ../so101_web/SOURCE.md). Its own",
    "so101_block.xml",
  );
  scene = replaceOnce(scene, "points meshdir at the\n  vendored meshes.", "points meshdir at the\n  derived meshes.", "so101_block.xml");

  const outputs = new Map<string, Uint8Array>();
  const vfs = new Map<string, Uint8Array>();
  outputs.set(OUT_XML, utf8.encode(xml));
  outputs.set(OUT_LICENSE, inputs.license);
  outputs.set(OUT_SCENE, utf8.encode(scene));
  vfs.set(OUT_XML, outputs.get(OUT_XML)!);
  vfs.set(OUT_SCENE, outputs.get(OUT_SCENE)!);

  const visual: VisualResult[] = [];
  for (const [name, targetError] of VISUAL_TARGET_ERROR) {
    const t0 = performance.now();
    const r = deriveVisual(name, inputs.meshes.get(name)!, targetError);
    const d = r.deviation;
    if (!passes(d, BOUND_MAX_M, BOUND_MEAN_M)) {
      fail(
        `${name}: deviation max ${mm(d.max)} mm, mean o->d ${mm(d.originalToDerived.mean)} / d->o ${mm(d.derivedToOriginal.mean)} mm ` +
          `exceeds the bound (max ${mm(BOUND_MAX_M)}, mean ${mm(BOUND_MEAN_M)} per direction).`,
      );
    }
    const key = `${OUT_MESH_DIR}/${name}.obj`;
    outputs.set(key + ".gz", gzipFixed(r.obj, name));
    vfs.set(key, r.obj);
    visual.push(r);
    log(
      `  ${name}: ${r.original.indices.length / 3} -> ${r.decoded.indices.length / 3} tris, max ${mm(d.max)} mm, ` +
        `mean ${mm(d.originalToDerived.mean)}/${mm(d.derivedToOriginal.mean)} mm, ${(performance.now() - t0).toFixed(0)} ms`,
    );
  }
  for (const name of PHYSICS_MESHES) {
    const bytes = inputs.meshes.get(name)!;
    const key = `${OUT_MESH_DIR}/${name}.stl`;
    const gz = gzipFixed(bytes, name);
    if (sha256(new Uint8Array(gunzipSync(gz))) !== INPUT_SHA256.get(`${SRC_MESH_DIR}/${name}.stl`)) fail(`${name}: lossless check failed.`);
    outputs.set(key + ".gz", gz);
    vfs.set(key, bytes);
  }
  outputs.set(OUT_SOURCE, utf8.encode(sourceMd(outputs, visual, inputs)));
  return { outputs, vfs, visual };
}

// ---------------------------------------------------------------------------
// SOURCE.md.

const TABLE_HEADER =
  "| File | Shipped bytes | Shipped SHA-256 | Decoded bytes | Decoded SHA-256 | Original triangles | Derived triangles | Max deviation (mm) | Mean deviation (mm) |";

function sourceMd(outputs: ReadonlyMap<string, Uint8Array>, visual: readonly VisualResult[], inputs: Inputs): string {
  const byName = new Map(visual.map((v) => [v.name, v]));
  const rows: string[] = [];
  const keys = Array.from(outputs.keys()).sort();
  let shippedTotal = 0;
  for (const key of keys) {
    const bytes = outputs.get(key)!;
    shippedTotal += bytes.length;
    const decoded = key.endsWith(".gz") ? new Uint8Array(gunzipSync(bytes)) : bytes;
    let tris = ["-", "-", "-", "-"];
    if (key.startsWith(OUT_MESH_DIR + "/")) {
      const file = key.slice(OUT_MESH_DIR.length + 1);
      const name = file.slice(0, file.indexOf("."));
      const v = byName.get(name);
      if (v !== undefined) {
        tris = [String(v.original.indices.length / 3), String(v.decoded.indices.length / 3), mm(v.deviation.max), mm(v.deviation.mean)];
      } else {
        const n = String(parseBinaryStl(inputs.meshes.get(name)!, name).length / 9);
        tris = [n, n, "0.0000", "0.0000"];
      }
    }
    rows.push(`| \`${key}\` | ${bytes.length} | ${sha256(bytes)} | ${decoded.length} | ${sha256(decoded)} | ${tris.join(" | ")} |`);
  }
  const meshLines = visual.map((v) => {
    const d = v.deviation;
    return (
      `- \`${v.name}\`: ${v.original.indices.length / 3} triangles / ${v.original.positions.length / 3} vertices -> ` +
      `${v.decoded.indices.length / 3} triangles / ${v.decoded.positions.length / 3} vertices; targetError ${mm(v.targetError)} mm; ` +
      `bounding box (m) [${v.bbox.min.map((x) => fixed(x, 4)).join(", ")}] to [${v.bbox.max.map((x) => fixed(x, 4)).join(", ")}]; ` +
      `original->derived max ${mm(d.originalToDerived.max)} mm, mean ${mm(d.originalToDerived.mean)} mm (${d.originalToDerived.samples} samples); ` +
      `derived->original max ${mm(d.derivedToOriginal.max)} mm, mean ${mm(d.derivedToOriginal.mean)} mm (${d.derivedToOriginal.samples} samples)`
    );
  });
  const lines = [
    "# MODIFIED derivative of the MuJoCo Menagerie SO-101 model (web-ready copy)",
    "",
    "> **These files are MODIFIED.** They are derived from the MuJoCo Menagerie SO-101 model",
    `> (upstream https://github.com/google-deepmind/mujoco_menagerie, directory \`robotstudio_so101/\`,`,
    `> commit 79a68d4, \`${UPSTREAM_COMMIT}\`), which is vendored unmodified in \`assets/so101/\`.`,
    "> They are distributed under the Apache License 2.0; see `LICENSE` in this folder (a byte-identical copy of",
    "> the upstream license). This notice satisfies section 4(b) of that license: it states which files were",
    "> changed and how.",
    "",
    "Generated by `npm run assets:web` (scripts/build-web-assets.ts) from the unmodified files in `assets/so101/`",
    "and `assets/scenes/so101_block.xml`; do not edit by hand. `npm run assets:web -- --check` regenerates",
    "everything in memory and exits 1 if any file here differs, is missing or is unexpected.",
    "",
    "## What changed",
    "",
    "1. **13 visual-only meshes simplified, quantised and re-encoded as OBJ.** These meshes are used only by geoms",
    "   of class `visual` (contype 0, conaffinity 0) without a `mass` attribute, in bodies with an explicit",
    "   `<inertial>`, so they do not affect the physics.",
    `   - Simplifier: meshoptimizer ${inputs.meshoptimizerVersion} (npm, exact pin), \`MeshoptSimplifier.simplify(indices, positions, 3, 0, targetError, ["ErrorAbsolute"])\`,`,
    "     on the STL triangle soup welded by exact float32 position; targetError (metres) per mesh is listed below.",
    `   - Quantised to a ${1000 / UNITS_PER_METRE * GRID_STEP} mm grid (coordinates in metres with ${DECIMALS} decimals);`,
    "     vertices that land on the same grid point are merged and faces that become degenerate are dropped.",
    "   - Reordered with meshoptimizer `MeshoptEncoder.reorderMesh(indices, true, false)` (vertex cache + fetch order).",
    "   - Written as Wavefront OBJ text (`v x y z` / `f a b c`, LF), each vertex just before its first face,",
    "     with negative (relative) face indices. No normals, texture coordinates or materials.",
    "   - Independent quality bound, computed by our own deterministic code on the decoded shipped OBJ",
    "     (float32 values, checked to compile in MuJoCo to the same vertices and faces as an STL with those values):",
    "     the two-sided sampled deviation between the original and derived surfaces must be at most 0.5 mm (max",
    "     over both directions) and at most 0.1 mm mean in each direction. Samples: every vertex, plus on every face",
    "     the centroid, the three edge midpoints and the points (4,1,1)/6, (1,4,1)/6, (1,1,4)/6, plus a regular",
    `     barycentric grid with n = ceil(longest edge / ${GRID_SPACING_M * 1000} mm) on faces longer than that;`,
    "     distance = exact point-to-triangle distance to the nearest triangle of the other mesh, both directions.",
    "     The table's Max deviation is the max over both directions; Mean deviation is the mean over all samples",
    "     of both directions. No derived mesh has NaN coordinates or zero-area faces.",
    `   - targetError was chosen per mesh by \`npm run assets:web -- --search\`: the largest of a fixed candidate list`,
    `     whose deviation is at most ${mm(SEARCH_MAX_M)} mm max and ${mm(SEARCH_MEAN_M)} mm mean per direction (80 % of the bound).`,
    "2. **4 physics meshes unchanged.** The collision meshes `wrist_roll_follower_so101_gripper_part0_v1`,",
    "   `moving_jaw_so101_gripper_part0_v1`, `moving_jaw_so101_gripper_part1_v1` and",
    "   `wrist_roll_follower_so101_camera_mount` (which sets the camera_mount body's mass and inertia) are the original",
    "   STL bytes: gunzip of each `.stl.gz` is byte-identical (same SHA-256) to `assets/so101/assets/<name>.stl`.",
    `3. **All 17 meshes are gzip transport-encoded** (\`<name>.<ext>.gz\`) with pako ${inputs.pakoVersion}, level 9, MTIME 0, no FNAME,`,
    "   XFL 2, OS 3. Loaders gunzip them and use the path without `.gz` as the MuJoCo VFS key.",
    `4. **\`so101.xml\` edits:** the line \`<mesh file="${UNUSED_MESH}.stl"/>\` is deleted (that mesh is declared`,
    "   upstream but used by no geom, and its file is not shipped), and the `file` attribute of the 13 visual meshes",
    "   changes from `.stl` to `.obj`. Mesh names are unchanged (MuJoCo names a mesh after its file stem). Nothing else",
    "   changes.",
    "5. **`assets/scenes/so101_block_web.xml`** is `assets/scenes/so101_block.xml` with the include changed to",
    "   `../so101_web/so101.xml` and meshdir to `../so101_web/assets`, and its header comment reworded to say it uses",
    "   this modified copy. Comments do not reach MuJoCo.",
    "6. `LICENSE` is a byte-identical copy of `assets/so101/LICENSE`.",
    "",
    "The generator also loads the original and derived scenes in MuJoCo and checks that the compiled physics is",
    "bitwise identical (body masses and inertias, every contact geom, the 4 physics meshes) and that the golden",
    `state hashes (${GOLDEN_LOAD_HASH} at load, ${GOLDEN_1000_STEP_HASH} after 1,000 steps) are unchanged.`,
    "",
    "Third-party notices for the MuJoCo engine (mujoco.wasm) are out of scope here.",
    "",
    "## Visual meshes",
    "",
    ...meshLines,
    "",
    "## Files",
    "",
    `Every shipped file except this one. Shipped total: ${shippedTotal} bytes (SOURCE.md excluded).`,
    "This total is the sum of the on-disk file sizes in the table below, including `LICENSE` and the plain-text",
    "XML files. It is NOT the number of bytes on the wire: on GitHub Pages the `.gz` meshes are served as-is",
    "(wire bytes = file size), while the `.xml` files are gzip-compressed by the server, and `LICENSE` is not",
    "fetched by the loader. The wire bytes (engine + model) are measured by `npm run bench:sim`.",
    "",
    TABLE_HEADER,
    "|---|---:|---|---:|---|---:|---:|---:|---:|",
    ...rows,
    "",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Physics self-verification.

async function selfVerify(build: Build, inputs: Inputs): Promise<void> {
  const t0 = performance.now();
  const origFiles = new Map<string, Uint8Array>();
  origFiles.set(SRC_SCENE, utf8.encode(inputs.scene));
  origFiles.set(SRC_XML, utf8.encode(inputs.xml));
  // All 18 original meshes are needed: the original so101.xml declares the unused one too.
  for (const name of readdirSync(repoPath(SRC_MESH_DIR)).sort()) origFiles.set(`${SRC_MESH_DIR}/${name}`, readRepo(`${SRC_MESH_DIR}/${name}`));
  for (const key of build.vfs.keys()) if (key.includes(UNUSED_MESH)) fail(`derived VFS contains ${key}.`);

  const scenes: LoadedScene[] = [];
  try {
    const orig = await loadScene(origFiles, SRC_SCENE);
    scenes.push(orig);
    const derived = await loadScene(build.vfs, OUT_SCENE);
    scenes.push(derived);

    // (a) mesh count and names.
    const on = meshNames(orig);
    const dn = meshNames(derived);
    if (orig.model.nmesh !== 18 || derived.model.nmesh !== 17) fail(`nmesh ${orig.model.nmesh} / ${derived.model.nmesh}, expected 18 / 17.`);
    const expectNames = on.filter((n) => n !== UNUSED_MESH);
    if (dn.join(",") !== expectNames.join(",") || dn.includes(UNUSED_MESH)) fail(`derived mesh names differ: ${dn.join(", ")}.`);
    log(`verify: nmesh original ${orig.model.nmesh}, derived ${derived.model.nmesh}; names identical (minus ${UNUSED_MESH})`);

    // (b) compiled-physics equality.
    const eq = compiledPhysicsEquality(orig, derived, PHYSICS_MESHES);
    if (eq.failures.length > 0) fail(`compiled physics differs: ${eq.failures.join("; ")}`);
    log(
      `verify: compiled physics bitwise equal (${Object.entries(eq.counts).map(([k, v]) => `${k} ${v[0]}`).join(", ")}; ` +
        `${eq.wholeFields} whole fields, ${eq.contactGeoms} contact geoms x ${eq.contactGeomFields} fields, ${eq.physicsMeshes} physics meshes)`,
    );

    // (c) golden hashes on the derived scene (and the original, as a control).
    const gd = goldenHashes(derived);
    const go = goldenHashes(orig);
    if (gd.load !== GOLDEN_LOAD_HASH || gd.after1000 !== GOLDEN_1000_STEP_HASH) {
      fail(`golden hashes of the derived scene: ${gd.load} / ${gd.after1000}, expected ${GOLDEN_LOAD_HASH} / ${GOLDEN_1000_STEP_HASH}.`);
    }
    if (go.load !== GOLDEN_LOAD_HASH || go.after1000 !== GOLDEN_1000_STEP_HASH) fail(`golden hashes of the original scene: ${go.load} / ${go.after1000}.`);
    log(`verify: golden hashes derived ${gd.load} / ${gd.after1000}, original ${go.load} / ${go.after1000}`);

    // (d) MuJoCo reads each shipped OBJ exactly as the deviation code did:
    // same compiled vertices, faces, frame and graph as a binary STL holding
    // the decoded float32 values.
    const ref = new Map<string, Uint8Array>();
    let assets = "";
    let bodies = "";
    for (const v of build.visual) {
      ref.set(`ref/${v.name}.obj`, v.obj);
      ref.set(`ref/${v.name}.stl`, encodeBinaryStl(v.decoded.positions, v.decoded.indices));
      assets += `<mesh name="obj_${v.name}" file="${v.name}.obj"/><mesh name="stl_${v.name}" file="${v.name}.stl"/>`;
      bodies += `<body><geom type="mesh" mesh="obj_${v.name}"/></body><body><geom type="mesh" mesh="stl_${v.name}"/></body>`;
    }
    ref.set("ref/ref.xml", utf8.encode(`<mujoco><compiler meshdir="."/><asset>${assets}</asset><worldbody>${bodies}</worldbody></mujoco>`));
    const refScene = await loadScene(ref, "ref/ref.xml");
    scenes.push(refScene);
    for (const v of build.visual) {
      const diffs = sameMeshData(meshData(refScene, `obj_${v.name}`), meshData(refScene, `stl_${v.name}`));
      if (diffs.length > 0) fail(`${v.name}: MuJoCo compiles the OBJ differently from the decoded float32 STL (${diffs.join(", ")}).`);
    }
    log(`verify: 13 OBJ meshes compile identically to STL copies of the decoded float32 data`);
  } finally {
    for (const s of scenes) s.model.delete();
  }
  log(`verify: ${(performance.now() - t0).toFixed(0)} ms`);
}

// ---------------------------------------------------------------------------
// Writing and checking.

function listFiles(dirKey: string): string[] {
  const dir = repoPath(dirKey);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const key = `${dirKey}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(key));
    else out.push(key);
  }
  return out;
}

function check(outputs: ReadonlyMap<string, Uint8Array>): number {
  let differences = 0;
  for (const key of Array.from(outputs.keys()).sort()) {
    if (!existsSync(repoPath(key))) {
      log(`MISSING  ${key}`);
      differences++;
    } else if (!sameBytes(readRepo(key), outputs.get(key)!)) {
      log(`DIFFERS  ${key}`);
      differences++;
    } else {
      log(`ok       ${key}`);
    }
  }
  for (const key of listFiles(OUT_DIR)) {
    if (!outputs.has(key)) {
      log(`EXTRA    ${key}`);
      differences++;
    }
  }
  return differences;
}

function write(outputs: ReadonlyMap<string, Uint8Array>): void {
  for (const key of listFiles(OUT_DIR)) {
    if (!outputs.has(key)) {
      rmSync(repoPath(key));
      log(`removed  ${key}`);
    }
  }
  for (const key of Array.from(outputs.keys()).sort()) {
    mkdirSync(dirname(repoPath(key)), { recursive: true });
    writeFileSync(repoPath(key), outputs.get(key)!);
    log(`wrote    ${key}  ${outputs.get(key)!.length} B  sha256 ${sha256(outputs.get(key)!)}`);
  }
}

function wireSummary(outputs: ReadonlyMap<string, Uint8Array>): void {
  let gzFiles = 0;
  for (const [key, bytes] of outputs) if (key.endsWith(".gz")) gzFiles += bytes.length;
  const xmlGz = gzipSync(outputs.get(OUT_XML)!, { level: 9 }).length;
  const sceneGz = gzipSync(outputs.get(OUT_SCENE)!, { level: 9 }).length;
  const br = (b: Uint8Array): number => brotliCompressSync(b, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  const model = gzFiles + xmlGz + sceneGz;
  const total = ENGINE_WIRE_BYTES + model;
  log(
    `wire: meshes (.gz) ${gzFiles} B + so101.xml gzip-9 ${xmlGz} B + scene gzip-9 ${sceneGz} B = model ${model} B ` +
      `(XML brotli-11: ${br(outputs.get(OUT_XML)!)} + ${br(outputs.get(OUT_SCENE)!)} B)`,
  );
  log(
    `wire: engine ${ENGINE_WIRE_BYTES} + model ${model} = ${total} B; MUST <= ${MUST_BYTES}: ${total <= MUST_BYTES ? "yes" : "NO"}; ` +
      `GO <= ${GO_BYTES}: ${total <= GO_BYTES ? "yes" : "NO"}`,
  );
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  for (const a of args) if (a !== "--check" && a !== "--search") fail(`unknown argument ${a}.`);
  const checkMode = args.includes("--check");
  const t0 = performance.now();
  await MeshoptSimplifier.ready;
  await MeshoptEncoder.ready;
  const inputs = readInputs();
  if (args.includes("--search")) {
    runSearch(inputs);
    log(`search: ${(performance.now() - t0).toFixed(0)} ms`);
    return 0;
  }
  const build = buildOutputs(inputs);
  log(`build: ${(performance.now() - t0).toFixed(0)} ms`);
  await selfVerify(build, inputs);
  wireSummary(build.outputs);
  let code = 0;
  if (checkMode) {
    const differences = check(build.outputs);
    code = differences === 0 ? 0 : 1;
    log(differences === 0 ? "check: all outputs identical" : `check: ${differences} difference(s)`);
  } else {
    write(build.outputs);
  }
  log(`total: ${(performance.now() - t0).toFixed(0)} ms`);
  return code;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    log(`build-web-assets: ${err instanceof GeneratorError ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 2;
  },
);
