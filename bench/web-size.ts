/**
 * `npm run size:web [-- --check]` (run after `npm run build`): size of every
 * file in dist/ and of the first-load subset, written to
 * bench/results/web-size.json.
 *
 * - rawBytes: bytes on disk in dist/.
 * - wireBytes: gzip-9 (node:zlib level 9) for text-like files (.html, .js,
 *   .mjs, .css, .wasm, .xml, .json, .md, .txt, .svg and the extension-less
 *   LICENSE / NOTICE), which a static host such as GitHub Pages gzips; the
 *   file size for pre-compressed .gz files, which are served as-is; the file
 *   size for anything else.
 * - First-load subset: everything fetched until the arm renders, derived
 *   deterministically from dist/.vite/manifest.json and
 *   PROTOTYPE_SHIPPED_PATHS: index.html, the entry chunk with its static
 *   imports and CSS, its assets (the module worker), the worker chunk with
 *   its static imports and assets (mujoco.wasm), and the 19 shipped scene
 *   files. Dynamic imports are excluded: the only one is Vite's empty
 *   stand-in for Node's "module", which MuJoCo's glue imports only under Node.
 * - Verdict: GO if first-load wire bytes <= 4,000,000; within budget if
 *   <= 5,000,000; else over budget.
 * - Also checks that the 19 shipped scene files in dist/ are byte-identical
 *   (SHA-256) to the repo copies.
 *
 * --check exits 1 if first-load wire bytes exceed 5,000,000, a shipped file
 * differs or a first-load file is missing. Exit 2: dist/ or its manifest is
 * missing (run `npm run build` first) or a bad argument.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PROTOTYPE_SHIPPED_PATHS } from "../src/sim/prototypeApi.js";
import { provenance } from "./web/provenance.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const OUT = "bench/results/web-size.json";
const BUDGET_BYTES = 5_000_000;
const GO_BYTES = 4_000_000;
const TEXT_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".wasm", ".xml", ".json", ".md", ".txt", ".svg"]);
const TEXT_BASENAMES = new Set(["LICENSE", "NOTICE"]);

export const WIRE_RULE =
  "wireBytes = gzip-9 (node:zlib level 9) for .html/.js/.mjs/.css/.wasm/.xml/.json/.md/.txt/.svg files and the extension-less LICENSE/NOTICE text files, which a static host such as GitHub Pages gzips; the file size for pre-compressed .gz files, which are served as-is; the file size for any other file.";

type WireEncoding = "gzip-9 by the host" | "pre-compressed .gz, served as-is" | "none: the host serves it uncompressed";

interface FileRow {
  path: string;
  rawBytes: number;
  wireBytes: number;
  wireEncoding: WireEncoding;
  firstLoad: boolean;
}

interface ManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isWorkerEntry?: boolean;
  isWorker?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}

function fail(code: number, message: string): never {
  process.stderr.write(`size:web: ${message}\n`);
  process.exit(code);
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(relative(DIST, full).split("\\").join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

function wireOf(path: string, bytes: Buffer): { wireBytes: number; wireEncoding: WireEncoding } {
  const ext = extOf(path);
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (ext === ".gz") return { wireBytes: bytes.length, wireEncoding: "pre-compressed .gz, served as-is" };
  if (TEXT_EXTENSIONS.has(ext) || (ext === "" && TEXT_BASENAMES.has(base))) {
    return { wireBytes: gzipSync(bytes, { level: 9 }).length, wireEncoding: "gzip-9 by the host" };
  }
  return { wireBytes: bytes.length, wireEncoding: "none: the host serves it uncompressed" };
}

/** First-load paths from the Vite manifest (see the module comment). */
export function firstLoadFromManifest(manifest: Record<string, ManifestChunk>, shipped: readonly string[]): string[] {
  const byFile = new Map<string, string>();
  for (const [key, chunk] of Object.entries(manifest)) byFile.set(chunk.file, key);
  const out = new Set<string>(["index.html"]);
  const seen = new Set<string>();
  const visit = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (chunk === undefined) throw new Error(`manifest has no chunk "${key}"`);
    out.add(chunk.file);
    for (const c of chunk.css ?? []) out.add(c);
    for (const imp of chunk.imports ?? []) visit(imp);
    for (const asset of chunk.assets ?? []) {
      out.add(asset);
      const workerKey = byFile.get(asset);
      if (workerKey !== undefined) visit(workerKey); // a worker entry: follow its imports and assets
    }
  };
  const entries = Object.keys(manifest)
    .filter((k) => manifest[k]!.isEntry === true)
    .sort();
  if (entries.length === 0) throw new Error("manifest has no entry chunk");
  for (const k of entries) visit(k);
  for (const p of shipped) out.add(p);
  return Array.from(out).sort();
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function main(): void {
  const args = process.argv.slice(2);
  for (const a of args) if (a !== "--check") fail(2, `unknown argument "${a}" (only --check is accepted).`);
  const check = args.includes("--check");
  const manifestPath = join(DIST, ".vite", "manifest.json");
  if (!existsSync(join(DIST, "index.html")) || !existsSync(manifestPath)) {
    fail(2, "dist/index.html or dist/.vite/manifest.json is missing; run `npm run build` first.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, ManifestChunk>;
  const firstLoad = firstLoadFromManifest(manifest, PROTOTYPE_SHIPPED_PATHS);
  const files = listFiles(DIST);
  const fileSet = new Set(files);
  const missingFirstLoad = firstLoad.filter((p) => !fileSet.has(p));
  const firstLoadSet = new Set(firstLoad);

  const rows: FileRow[] = files.map((path) => {
    const bytes = readFileSync(join(DIST, ...path.split("/")));
    return { path, rawBytes: bytes.length, ...wireOf(path, bytes), firstLoad: firstLoadSet.has(path) };
  });

  const shippedCheck = PROTOTYPE_SHIPPED_PATHS.map((path) => {
    const repo = join(ROOT, ...path.split("/"));
    const dist = join(DIST, ...path.split("/"));
    const repoHash = existsSync(repo) ? sha256(readFileSync(repo)) : null;
    const distHash = existsSync(dist) ? sha256(readFileSync(dist)) : null;
    return { path, sha256: distHash, identical: repoHash !== null && repoHash === distHash };
  });
  const shippedMismatches = shippedCheck.filter((s) => !s.identical).map((s) => s.path);

  const fl = rows.filter((r) => r.firstLoad);
  const flRaw = fl.reduce((s, r) => s + r.rawBytes, 0);
  const flWire = fl.reduce((s, r) => s + r.wireBytes, 0);
  const verdict = flWire <= GO_BYTES ? "GO" : flWire <= BUDGET_BYTES ? "within budget (above the GO line)" : "over budget";

  const sumBy = (pred: (r: FileRow) => boolean) => {
    const sel = rows.filter(pred);
    return { files: sel.length, rawBytes: sel.reduce((s, r) => s + r.rawBytes, 0), wireBytes: sel.reduce((s, r) => s + r.wireBytes, 0) };
  };

  const result = {
    env: provenance("bench/web-size.ts", "size:web", args, OUT),
    units: "bytes; MB means decimal megabytes (1 MB = 1,000,000 bytes)",
    wireRule: WIRE_RULE,
    firstLoadRule:
      "index.html + the manifest entry chunk, its static imports, CSS and assets (the module worker) + the worker chunk's static imports and assets (mujoco.wasm) + PROTOTYPE_SHIPPED_PATHS (19 scene files). Dynamic imports excluded (Vite's empty stand-in for Node's 'module', fetched only under Node). Not counted: favicon request (404), the HTTP overhead.",
    files: rows,
    totals: {
      all: sumBy(() => true),
      byGroup: {
        bundle: sumBy((r) => r.path.startsWith("bundle/")),
        sceneFiles: sumBy((r) => PROTOTYPE_SHIPPED_PATHS.includes(r.path)),
        other: sumBy((r) => !r.path.startsWith("bundle/") && !PROTOTYPE_SHIPPED_PATHS.includes(r.path)),
      },
    },
    firstLoad: {
      files: firstLoad,
      missing: missingFirstLoad,
      fileCount: fl.length,
      rawBytes: flRaw,
      wireBytes: flWire,
      budgetBytes: BUDGET_BYTES,
      goBytes: GO_BYTES,
      verdict,
      withinBudget: flWire <= BUDGET_BYTES,
      go: flWire <= GO_BYTES,
    },
    shippedSceneFiles: {
      rule: "SHA-256 of each PROTOTYPE_SHIPPED_PATHS file in dist/ equals the repo copy",
      allIdentical: shippedMismatches.length === 0,
      mismatches: shippedMismatches,
      files: shippedCheck,
    },
  };

  mkdirSync(join(ROOT, "bench", "results"), { recursive: true });
  writeFileSync(join(ROOT, ...OUT.split("/")), JSON.stringify(result, null, 2) + "\n");
  process.stdout.write(
    `size:web: ${rows.length} files in dist/, ${result.totals.all.wireBytes} B wire total; first load ${fl.length} files, ` +
      `${flRaw} B raw, ${flWire} B wire -> ${verdict} (budget ${BUDGET_BYTES} B, GO ${GO_BYTES} B); ` +
      `shipped scene files identical: ${shippedMismatches.length === 0}. Wrote ${OUT}.\n`,
  );
  if (check) {
    const problems: string[] = [];
    if (flWire > BUDGET_BYTES) problems.push(`first-load wire bytes ${flWire} > ${BUDGET_BYTES}`);
    if (shippedMismatches.length > 0) problems.push(`shipped files differ from the repo: ${shippedMismatches.join(", ")}`);
    if (missingFirstLoad.length > 0) problems.push(`first-load files missing from dist/: ${missingFirstLoad.join(", ")}`);
    if (problems.length > 0) fail(1, `--check failed: ${problems.join("; ")}`);
    process.stdout.write("size:web: --check passed.\n");
  }
}

main();
