/**
 * Node-only glue: reads the files the spike scene needs from the repo's
 * assets/ directory. Keys are forward-slash repo-relative paths, the same
 * paths the scene XML expects under the MuJoCo VFS root (see index.ts).
 * Browser code must not import this module.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SPIKE_SCENE_PATH } from "./index.js";

/** Repo root, resolved from this file's location (src/sim/ -> ../..). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const MODEL_XML = "assets/so101/so101.xml";
const MESH_DIR = "assets/so101/assets";

function readRepoFile(key: string): Uint8Array {
  const buf = readFileSync(resolve(REPO_ROOT, ...key.split("/")));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * The scene XML, the SO-101 XML and every file under assets/so101/assets/
 * (the meshes), in sorted key order. License/README files are not included.
 */
export function readSpikeSceneFiles(): Map<string, Uint8Array> {
  const keys = [SPIKE_SCENE_PATH, MODEL_XML];
  const meshes = readdirSync(resolve(REPO_ROOT, ...MESH_DIR.split("/")), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${MESH_DIR}/${entry.name}`)
    .sort();
  keys.push(...meshes);
  const files = new Map<string, Uint8Array>();
  for (const key of keys) files.set(key, readRepoFile(key));
  return files;
}
