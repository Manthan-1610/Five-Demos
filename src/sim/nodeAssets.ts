/**
 * Node-only glue: reads the files the spike scene needs from the repo's
 * assets/ directory and DECODES them. Keys are forward-slash repo-relative
 * paths, the same paths the scene XML expects under the MuJoCo VFS root (see
 * index.ts). Browser code must not import this module.
 *
 * Two variants (SceneVariant in index.ts):
 * - "original": assets/scenes/so101_block.xml, assets/so101/so101.xml and
 *   every file in assets/so101/assets/ (18 binary STL), read as they are.
 * - "web" (default): assets/scenes/so101_block_web.xml,
 *   assets/so101_web/so101.xml and every file in assets/so101_web/assets/.
 *   Every mesh there is shipped pre-compressed as <name>.<ext>.gz; it is
 *   gunzipped here (node:zlib) and its VFS key is its path without ".gz",
 *   which is exactly the path the derived XML references. LICENSE and
 *   SOURCE.md in assets/so101_web/ are never read.
 *
 * The gunzip step is the ONLY difference between the variants in this glue.
 * A future browser glue would fetch the same files and decode each .gz with
 * `new Response(blob.stream().pipeThrough(new DecompressionStream("gzip")))`
 * (DecompressionStream('gzip')) before handing the decoded bytes to
 * loadSpikeScene(); src/sim/index.ts stays platform-neutral and only ever
 * sees decoded bytes.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { SPIKE_SCENE_PATHS, type SceneVariant } from "./index.js";
import { PROTOTYPE_SCENE_PATH, PROTOTYPE_SHIPPED_PATHS } from "./prototypeApi.js";

/** Repo root, resolved from this file's location (src/sim/ -> ../..). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const GZ_SUFFIX = ".gz";

interface VariantLayout {
  /** Scene XML (plain text). */
  readonly scene: string;
  /** SO-101 model XML the scene includes (plain text). */
  readonly modelXml: string;
  /** Directory whose every file is a mesh the model references. */
  readonly meshDir: string;
  /** True if every file in meshDir is a pre-compressed <name>.<ext>.gz. */
  readonly gzippedMeshes: boolean;
}

const LAYOUTS: Readonly<Record<SceneVariant, VariantLayout>> = {
  original: {
    scene: SPIKE_SCENE_PATHS.original,
    modelXml: "assets/so101/so101.xml",
    meshDir: "assets/so101/assets",
    gzippedMeshes: false,
  },
  web: {
    scene: SPIKE_SCENE_PATHS.web,
    modelXml: "assets/so101_web/so101.xml",
    meshDir: "assets/so101_web/assets",
    gzippedMeshes: true,
  },
};

/** One file as shipped (on disk / on the wire) and as loaded into the VFS. */
export interface ShippedSceneFile {
  /** Forward-slash repo-relative path of the file on disk (what a web server serves). */
  readonly path: string;
  /** VFS key: path, minus the ".gz" suffix for pre-compressed files. */
  readonly key: string;
  /** Bytes on disk. */
  readonly shipped: Uint8Array;
  /** Bytes loaded into the VFS (gunzipped if precompressed, else === shipped). */
  readonly decoded: Uint8Array;
  /** True for a pre-compressed .gz file (served as-is, decoded by the glue). */
  readonly precompressed: boolean;
}

function layoutOf(variant: SceneVariant): VariantLayout {
  // Own-property check so a JS caller passing e.g. "toString" gets a clear error.
  if (!Object.hasOwn(LAYOUTS, variant)) {
    throw new Error(`Unknown scene variant "${String(variant)}"; expected "web" or "original".`);
  }
  return LAYOUTS[variant];
}

function readRepoFile(path: string): Uint8Array {
  const buf = readFileSync(resolve(REPO_ROOT, ...path.split("/")));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function gunzip(path: string, bytes: Uint8Array): Uint8Array {
  let buf: Buffer;
  try {
    buf = gunzipSync(bytes);
  } catch (err) {
    throw new Error(`${path}: not a valid gzip file (${(err as Error).message}).`, { cause: err });
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Every file the variant's scene loads, as shipped and as decoded, sorted by
 * on-disk path (code-unit order). For "original", shipped === decoded and
 * precompressed is false for every file. For "web", the two XML files are
 * plain text (precompressed false) and every mesh is a .gz (precompressed
 * true; a mesh file without the .gz suffix throws). Throws if two files map
 * to the same VFS key.
 */
export function listShippedSceneFiles(variant: SceneVariant = "web"): ShippedSceneFile[] {
  const layout = layoutOf(variant);
  const paths = [layout.scene, layout.modelXml];
  const meshes = readdirSync(resolve(REPO_ROOT, ...layout.meshDir.split("/")), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${layout.meshDir}/${entry.name}`)
    .sort();
  paths.push(...meshes);
  paths.sort();

  const out: ShippedSceneFile[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const shipped = readRepoFile(path);
    const isMesh = path.startsWith(layout.meshDir + "/");
    let key = path;
    let decoded = shipped;
    let precompressed = false;
    if (isMesh && layout.gzippedMeshes) {
      if (!path.endsWith(GZ_SUFFIX) || path.length <= layout.meshDir.length + 1 + GZ_SUFFIX.length) {
        throw new Error(`${path}: every file in ${layout.meshDir}/ must be a pre-compressed <name>.<ext>.gz.`);
      }
      key = path.slice(0, -GZ_SUFFIX.length);
      decoded = gunzip(path, shipped);
      precompressed = true;
    }
    if (seen.has(key)) throw new Error(`${path}: duplicate VFS key "${key}".`);
    seen.add(key);
    out.push({ path, key, shipped, decoded, precompressed });
  }
  return out;
}

/**
 * The variant's scene files as the MuJoCo VFS needs them: DECODED bytes keyed
 * by VFS key, in sorted key order. Default "web": the derived scene, its
 * so101.xml and every gunzipped mesh of assets/so101_web/assets/ (keys
 * without ".gz"). "original": the original scene, assets/so101/so101.xml and
 * every file of assets/so101/assets/ (18 STL), unchanged. License/README/
 * SOURCE files are never included.
 */
export function readSpikeSceneFiles(variant: SceneVariant = "web"): Map<string, Uint8Array> {
  const entries = listShippedSceneFiles(variant)
    .map((f) => [f.key, f.decoded] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return new Map(entries);
}

// ---------------------------------------------------------------------------
// Spike task 2: the prototype scene (added; nothing above changed).

/**
 * The prototype scene's files as the MuJoCo VFS needs them: exactly the
 * paths of PROTOTYPE_SHIPPED_PATHS, read from disk, every ".gz" gunzipped
 * (node:zlib) and keyed by its path without ".gz"; plain files keyed by
 * their path. Returned in sorted key order.
 *
 * Throws if PROTOTYPE_SHIPPED_PATHS disagrees with the files on disk: the
 * mesh entries must be exactly the files of assets/so101_web/assets/, and
 * the list must contain the prototype scene and assets/so101_web/so101.xml,
 * so the constant the browser fetches from cannot drift.
 */
export function readPrototypeSceneFiles(): Map<string, Uint8Array> {
  const meshDir = LAYOUTS.web.meshDir;
  const onDisk = readdirSync(resolve(REPO_ROOT, ...meshDir.split("/")), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${meshDir}/${entry.name}`)
    .sort();
  const listed = PROTOTYPE_SHIPPED_PATHS.filter((p) => p.startsWith(meshDir + "/"));
  const sortedListed = [...listed].sort();
  if (onDisk.length !== sortedListed.length || onDisk.some((p, i) => p !== sortedListed[i])) {
    throw new Error(
      `PROTOTYPE_SHIPPED_PATHS lists ${sortedListed.length} mesh files, but ${meshDir}/ holds ${onDisk.length}: ` +
        `the constant in src/sim/prototypeApi.ts must list exactly the files on disk.`,
    );
  }
  const required = [PROTOTYPE_SCENE_PATH, LAYOUTS.web.modelXml];
  for (const path of required) {
    if (!PROTOTYPE_SHIPPED_PATHS.includes(path)) throw new Error(`PROTOTYPE_SHIPPED_PATHS must include "${path}".`);
  }
  if (PROTOTYPE_SHIPPED_PATHS.length !== required.length + listed.length) {
    throw new Error("PROTOTYPE_SHIPPED_PATHS contains entries outside the scene, the model XML and the mesh directory.");
  }
  const entries: [string, Uint8Array][] = [];
  const seen = new Set<string>();
  for (const path of PROTOTYPE_SHIPPED_PATHS) {
    const shipped = readRepoFile(path);
    let key = path;
    let decoded = shipped;
    if (path.endsWith(GZ_SUFFIX)) {
      key = path.slice(0, -GZ_SUFFIX.length);
      decoded = gunzip(path, shipped);
    }
    if (seen.has(key)) throw new Error(`${path}: duplicate VFS key "${key}".`);
    seen.add(key);
    entries.push([key, decoded]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return new Map(entries);
}
