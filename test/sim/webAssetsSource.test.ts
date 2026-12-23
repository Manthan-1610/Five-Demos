import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * QA ("Shrink the meshes"): file-level checks of the generated web copy of the
 * SO-101 model (assets/so101_web/** and assets/scenes/so101_block_web.xml).
 * node:fs, node:crypto and node:zlib only: no MuJoCo load and no generator
 * code, so every check here is independent of scripts/build-web-assets.ts.
 * (node:module only resolves the installed @mujoco/mujoco directory, so the
 * first-load size gate can gzip the engine files live, as the bench does.)
 * The runtime and physics side (goldens, nmesh in MuJoCo, compiled-physics
 * equality) is covered by webModel.test.ts and physicsEquality.test.ts.
 */

function repoPath(repoRelative: string): string {
  return fileURLToPath(new URL(`../../${repoRelative}`, import.meta.url));
}

function readBytes(repoRelative: string): Buffer {
  return readFileSync(repoPath(repoRelative));
}

function readText(repoRelative: string): string {
  return readFileSync(repoPath(repoRelative), "utf8");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Repo-relative paths of every file under dir, recursively, sorted. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(repoPath(dir), { withFileTypes: true })) {
    const key = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(key));
    else out.push(key);
  }
  return out.sort();
}

const WEB_DIR = "assets/so101_web";
const WEB_MESH_DIR = "assets/so101_web/assets";
const WEB_XML = "assets/so101_web/so101.xml";
const WEB_SCENE = "assets/scenes/so101_block_web.xml";
const WEB_SOURCE = "assets/so101_web/SOURCE.md";
const ORIG_MESH_DIR = "assets/so101/assets";
const ORIG_XML = "assets/so101/so101.xml";
const ORIG_SCENE = "assets/scenes/so101_block.xml";

/** Mesh classes from the CTO brief (re-derived from so101.xml by the generator and by Engineering). */
const VISUAL_MESHES = [
  "base_motor_holder_so101_v1",
  "base_so101_v2",
  "motor_holder_so101_base_v1",
  "motor_holder_so101_wrist_v1",
  "moving_jaw_so101_v1",
  "rotation_pitch_so101_v1",
  "sts3215_03a_no_horn_v1",
  "sts3215_03a_v1",
  "under_arm_so101_v1",
  "upper_arm_so101_v1",
  "waveshare_mounting_plate_so101_v2",
  "wrist_roll_follower_so101_v1",
  "wrist_roll_pitch_so101_v2",
] as const;
const PHYSICS_MESHES = [
  "moving_jaw_so101_gripper_part0_v1",
  "moving_jaw_so101_gripper_part1_v1",
  "wrist_roll_follower_so101_camera_mount",
  "wrist_roll_follower_so101_gripper_part0_v1",
] as const;
const UNUSED_MESH = "moving_jaw_so101_gripper_v1";

/** Tools SOURCE.md names (simplifier, gzip writer) and their current exact pins. */
const TOOLS = [
  { name: "meshoptimizer", pinned: "1.3.0" },
  { name: "pako", pinned: "3.0.3" },
] as const;

/** `version` of node_modules/<name>/package.json, read by path (no generator code). */
function installedVersion(name: string): string {
  const pkg = JSON.parse(readText(`node_modules/${name}/package.json`)) as { name?: unknown; version?: unknown };
  expect(pkg.name, `node_modules/${name}/package.json name`).toBe(name);
  expect(typeof pkg.version, `node_modules/${name}/package.json version`).toBe("string");
  return pkg.version as string;
}

/**
 * Every version written as "<name> <version>" (optionally "v<version>") in text.
 * Matches dotted versions with optional prerelease/build suffix; a trailing
 * sentence period is not part of the match.
 */
function toolVersionsNamed(text: string, name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w-])${escaped}\\s+v?(\\d+(?:\\.\\d+)+(?:[-+][0-9A-Za-z.+-]*[0-9A-Za-z])?)`, "g");
  return [...text.matchAll(re)].map((m) => m[1] as string);
}

/** Acceptance bound per visual mesh (CTO brief, item 4), millimetres. */
const BOUND_MAX_MM = 0.5;
const BOUND_MEAN_MM = 0.1;

/**
 * First-load budget (design doc): engine + model WIRE bytes. MUST <= 5,000,000 B,
 * GO <= 4,000,000 B; stretch (not a gate): model <= 1,200,000 B.
 */
const FIRST_LOAD_BUDGET_BYTES = 5_000_000;
const GO_THRESHOLD_BYTES = 4_000_000;
const STRETCH_MODEL_WIRE_BYTES = 1_200_000;
/**
 * The engine's gzip-9 when the brief was written (@mujoco/mujoco 4.2.0) and the
 * model allowances it implied. Documentation only: the gates below use the
 * engine measured live from node_modules, so an engine change cannot slip past.
 */
const TASK1_ENGINE_WIRE_BYTES = 1_800_265;
const GO_MODEL_WIRE_BYTES = 2_199_735; // 4,000,000 - 1,800,265
const MUST_MODEL_WIRE_BYTES = 3_199_735; // 5,000,000 - 1,800,265

/** Files of the single-threaded engine build that a page loads (as bench/sim.bench.ts measures them). */
const ENGINE_FILES = ["mujoco.js", "mujoco.wasm"] as const;

interface EngineWire {
  readonly dir: string;
  readonly version: string;
  readonly files: ReadonlyArray<{ readonly file: string; readonly rawBytes: number; readonly gzip9: number }>;
  readonly total: number;
  readonly ms: number;
}

/**
 * gzip-9 (node:zlib level 9, the bench's wire rule for .js/.wasm) of the
 * installed @mujoco/mujoco engine files, resolved the way the bench does.
 */
function measureEngineWire(): EngineWire {
  const t0 = performance.now();
  const dir = dirname(createRequire(import.meta.url).resolve("@mujoco/mujoco"));
  const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;
  const files = ENGINE_FILES.map((file) => {
    const bytes = readFileSync(join(dir, file));
    return { file, rawBytes: bytes.length, gzip9: gzipSync(bytes, { level: 9 }).length };
  });
  const total = files.reduce((s, f) => s + f.gzip9, 0);
  return { dir, version, files, total, ms: performance.now() - t0 };
}

/** The exact 10-byte gzip member header of every shipped .gz (checked on disk: all 17 files). */
const EXPECTED_GZIP_HEADER = "1f8b0800000000000203"; // ID1 ID2 CM=8 FLG=0 MTIME=0 XFL=2 OS=3

// ---------------------------------------------------------------------------
// SOURCE.md parsing.

const TABLE_HEADER =
  "| File | Shipped bytes | Shipped SHA-256 | Decoded bytes | Decoded SHA-256 | Original triangles | Derived triangles | Max deviation (mm) | Mean deviation (mm) |";

interface Row {
  readonly file: string;
  readonly shippedBytes: number;
  readonly shippedSha: string;
  readonly decodedBytes: number;
  readonly decodedSha: string;
  readonly originalTriangles: string;
  readonly derivedTriangles: string;
  readonly maxMm: string;
  readonly meanMm: string;
}

function parseTable(md: string): Row[] {
  const lines = md.split("\n");
  const start = lines.indexOf(TABLE_HEADER);
  if (start < 0) throw new Error("SOURCE.md: table header not found.");
  if (!/^\|[-:|]+$/.test(lines[start + 1]!)) throw new Error("SOURCE.md: no separator row.");
  const rows: Row[] = [];
  for (let i = start + 2; i < lines.length && lines[i]!.startsWith("|"); i++) {
    const cells = lines[i]!.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length !== 9) throw new Error(`SOURCE.md line ${i + 1}: ${cells.length} cells.`);
    const file = /^`([^`]+)`$/.exec(cells[0]!)?.[1];
    if (file === undefined) throw new Error(`SOURCE.md line ${i + 1}: file cell ${cells[0]} not in backticks.`);
    rows.push({
      file,
      shippedBytes: Number(cells[1]),
      shippedSha: cells[2]!,
      decodedBytes: Number(cells[3]),
      decodedSha: cells[4]!,
      originalTriangles: cells[5]!,
      derivedTriangles: cells[6]!,
      maxMm: cells[7]!,
      meanMm: cells[8]!,
    });
  }
  return rows;
}

interface MeshLine {
  readonly name: string;
  readonly originalTriangles: number;
  readonly derivedTriangles: number;
  readonly o2dMaxMm: number;
  readonly o2dMeanMm: number;
  readonly d2oMaxMm: number;
  readonly d2oMeanMm: number;
}

/** The per-direction lines of the "## Visual meshes" section. */
function parseMeshLines(md: string): Map<string, MeshLine> {
  const out = new Map<string, MeshLine>();
  const re =
    /^- `([a-z0-9_]+)`: (\d+) triangles \/ \d+ vertices -> (\d+) triangles \/ \d+ vertices; .*original->derived max ([0-9.]+) mm, mean ([0-9.]+) mm \(\d+ samples\); derived->original max ([0-9.]+) mm, mean ([0-9.]+) mm \(\d+ samples\)$/;
  for (const line of md.split("\n")) {
    const m = re.exec(line);
    if (m === null) continue;
    out.set(m[1]!, {
      name: m[1]!,
      originalTriangles: Number(m[2]),
      derivedTriangles: Number(m[3]),
      o2dMaxMm: Number(m[4]),
      o2dMeanMm: Number(m[5]),
      d2oMaxMm: Number(m[6]),
      d2oMeanMm: Number(m[7]),
    });
  }
  return out;
}

const sourceMd = readText(WEB_SOURCE);
const table = parseTable(sourceMd);
const rowByFile = new Map(table.map((r) => [r.file, r]));

// ---------------------------------------------------------------------------
// XML helpers.

function stripComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

/** The file attribute of every <mesh> inside <asset> (comments removed). */
function declaredMeshFiles(xml: string): string[] {
  const asset = /<asset>([\s\S]*?)<\/asset>/.exec(stripComments(xml))?.[1];
  if (asset === undefined) throw new Error("no <asset> block");
  return Array.from(asset.matchAll(/<mesh\b([^>]*)\/?>/g), (m) => {
    const file = /\bfile="([^"]*)"/.exec(m[1]!)?.[1];
    if (file === undefined) throw new Error(`<mesh${m[1]}> has no file attribute`);
    return file;
  });
}

/** Mesh names: the name attribute if present, else the file stem (MuJoCo's rule). */
function declaredMeshNames(xml: string): string[] {
  const asset = /<asset>([\s\S]*?)<\/asset>/.exec(stripComments(xml))![1]!;
  return Array.from(asset.matchAll(/<mesh\b([^>]*)\/?>/g), (m) => {
    const name = /\bname="([^"]*)"/.exec(m[1]!)?.[1];
    if (name !== undefined) return name;
    const file = /\bfile="([^"]*)"/.exec(m[1]!)![1]!;
    return file.slice(0, file.lastIndexOf("."));
  }).sort();
}

// ---------------------------------------------------------------------------
// OBJ and STL helpers (own implementations, not scripts/lib/mesh.ts).

interface ObjMesh {
  readonly positions: Float32Array;
  readonly faces: Uint32Array;
}

/** Parses v/f records; OBJ spec: index k > 0 is vertex k (1-based), k < 0 is (vertices so far) + k. */
function parseObj(text: string, label: string): ObjMesh {
  const pos: number[] = [];
  const faces: number[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "") {
      if (i !== lines.length - 1) throw new Error(`${label}: empty line ${i + 1}`);
      continue;
    }
    const t = line.trim().split(/\s+/);
    if (t[0] === "v") {
      if (t.length !== 4) throw new Error(`${label}: line ${i + 1}: ${line}`);
      for (let c = 1; c <= 3; c++) {
        if (!/^-?\d+(\.\d+)?$/.test(t[c]!)) throw new Error(`${label}: line ${i + 1}: non-decimal coordinate ${t[c]}`);
        pos.push(Math.fround(Number(t[c])));
      }
    } else if (t[0] === "f") {
      if (t.length !== 4) throw new Error(`${label}: line ${i + 1}: non-triangle face ${line}`);
      const nv = pos.length / 3;
      for (let c = 1; c <= 3; c++) {
        if (!/^-?\d+$/.test(t[c]!)) throw new Error(`${label}: line ${i + 1}: bad index ${t[c]}`);
        const k = Number(t[c]);
        const v = k < 0 ? nv + k : k - 1;
        if (k === 0 || v < 0 || v >= nv) throw new Error(`${label}: line ${i + 1}: index ${k} out of range (${nv} vertices so far)`);
        faces.push(v);
      }
    } else {
      throw new Error(`${label}: line ${i + 1}: unexpected record ${t[0]}`);
    }
  }
  return { positions: Float32Array.from(pos), faces: Uint32Array.from(faces) };
}

function bbox(positions: ArrayLike<number>): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const c = i % 3;
    if (positions[i]! < min[c]!) min[c] = positions[i]!;
    if (positions[i]! > max[c]!) max[c] = positions[i]!;
  }
  return { min, max };
}

/** Vertex coordinates of a binary STL (normals skipped), after checking size = 84 + 50 n. */
function stlVertices(bytes: Buffer): { count: number; positions: Float32Array } {
  const count = bytes.readUInt32LE(80);
  expect(bytes.length).toBe(84 + 50 * count);
  const positions = new Float32Array(9 * count);
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 9; k++) positions[9 * t + k] = bytes.readFloatLE(84 + 50 * t + 12 + 4 * k);
  }
  return { count, positions };
}

const gzFiles = readdirSync(repoPath(WEB_MESH_DIR)).sort();

// ---------------------------------------------------------------------------

describe("web model: SOURCE.md table matches the files on disk", () => {
  it("the table has one row per shipped file, and every shipped file except SOURCE.md is listed", () => {
    // The generator writes SOURCE.md last and states "Every shipped file except this one":
    // the table cannot list its own hash, so SOURCE.md is the single exclusion.
    expect(sourceMd).toContain("Every shipped file except this one.");
    const listed = table.map((r) => r.file);
    expect(new Set(listed).size).toBe(listed.length);
    const onDisk = [...listFiles(WEB_DIR).filter((f) => f !== WEB_SOURCE), WEB_SCENE].sort();
    expect([...listed].sort()).toEqual(onDisk);
    // 17 meshes + so101.xml + LICENSE + the scene.
    expect(listed).toHaveLength(20);
  });

  it("every row's shipped size and SHA-256 match the file", () => {
    for (const r of table) {
      expect(existsSync(repoPath(r.file)), r.file).toBe(true);
      const bytes = readBytes(r.file);
      expect(bytes.length, `${r.file} size`).toBe(r.shippedBytes);
      expect(sha256(bytes), `${r.file} sha`).toBe(r.shippedSha);
    }
  });

  it("every row's decoded size and SHA-256 match (gunzip for .gz, identity otherwise)", () => {
    for (const r of table) {
      const bytes = readBytes(r.file);
      const decoded = r.file.endsWith(".gz") ? gunzipSync(bytes) : bytes;
      expect(decoded.length, `${r.file} decoded size`).toBe(r.decodedBytes);
      expect(sha256(decoded), `${r.file} decoded sha`).toBe(r.decodedSha);
      if (!r.file.endsWith(".gz")) expect(r.decodedSha).toBe(r.shippedSha);
    }
  });

  it("the stated shipped total equals the sum of the table", () => {
    const total = Number(/Shipped total: (\d+) bytes \(SOURCE\.md excluded\)/.exec(sourceMd)?.[1]);
    expect(total).toBe(table.reduce((s, r) => s + r.shippedBytes, 0));
  });

  it("SOURCE.md states prominently that the files are MODIFIED and names the upstream commit", () => {
    const head = sourceMd.split("\n").slice(0, 8).join("\n");
    expect(head).toMatch(/^# MODIFIED /);
    expect(head).toContain("**These files are MODIFIED.**");
    expect(head).toContain("79a68d4");
    expect(sourceMd).toContain(`<mesh file="${UNUSED_MESH}.stl"/>`);
  });

  // Tool provenance (Apache-2.0 section 4(b)): SOURCE.md must name exactly the
  // tool versions that are installed, read live from node_modules/<pkg>/package.json
  // (by path, independently of scripts/lib/toolVersions.ts). A version bump that
  // happens to leave every mesh byte unchanged but leaves SOURCE.md naming the
  // old version fails here.
  for (const tool of TOOLS) {
    it(`SOURCE.md names exactly the installed ${tool.name} version (currently pinned ${tool.pinned})`, () => {
      const installed = installedVersion(tool.name);
      // Literal sanity check: documents the current pin (also enforced by staticGuards.test.ts).
      expect(installed, `node_modules/${tool.name}/package.json version`).toBe(tool.pinned);
      const named = toolVersionsNamed(sourceMd, tool.name);
      expect(named.length, `SOURCE.md mentions "${tool.name} <version>"`).toBeGreaterThan(0);
      expect([...new Set(named)], `every "${tool.name} <version>" in SOURCE.md`).toEqual([installed]);
      expect(sourceMd).toContain(`${tool.name} ${installed}`);
    });

    it(`negative control: a SOURCE.md naming a stale ${tool.name} version is caught`, () => {
      const installed = installedVersion(tool.name);
      const parts = installed.split(".").map(Number);
      const stale = `${parts[0]}.${parts[1]}.${(parts[2] ?? 0) + 1}`;
      // In memory only: one mention rewritten (as if the installed tool changed and SOURCE.md did not).
      const staleText = sourceMd.replace(`${tool.name} ${installed}`, `${tool.name} ${stale}`);
      expect(staleText).not.toBe(sourceMd);
      expect([...new Set(toolVersionsNamed(staleText, tool.name))]).not.toEqual([installed]);
      // The mirror case: installed bumped, SOURCE.md unchanged.
      expect([...new Set(toolVersionsNamed(sourceMd, tool.name))]).not.toEqual([stale]);
    });
  }
});

describe("web model: LICENSE", () => {
  it("assets/so101_web/LICENSE is byte-identical to assets/so101/LICENSE", () => {
    expect(readBytes("assets/so101_web/LICENSE").equals(readBytes("assets/so101/LICENSE"))).toBe(true);
  });
});

describe("web model: gzip transport encoding", () => {
  it(`all 17 .gz files have the header ${EXPECTED_GZIP_HEADER} (MTIME 0, no FNAME/FEXTRA/FCOMMENT/FHCRC, XFL 2, OS 3)`, () => {
    expect(gzFiles).toHaveLength(17);
    const headers = new Set<string>();
    for (const f of gzFiles) {
      expect(f.endsWith(".gz"), f).toBe(true);
      const bytes = readBytes(`${WEB_MESH_DIR}/${f}`);
      const header = bytes.subarray(0, 10).toString("hex");
      headers.add(header);
      expect(bytes[0], f).toBe(0x1f);
      expect(bytes[1], f).toBe(0x8b);
      expect(bytes[2], `${f} CM`).toBe(0x08);
      expect(bytes[3], `${f} FLG`).toBe(0x00);
      expect(bytes.readUInt32LE(4), `${f} MTIME`).toBe(0);
      expect(header, f).toBe(EXPECTED_GZIP_HEADER);
    }
    expect([...headers]).toEqual([EXPECTED_GZIP_HEADER]);
  });

  it("every .gz gunzips (CRC checked by zlib) and its ISIZE trailer equals the decoded length", () => {
    for (const f of gzFiles) {
      const bytes = readBytes(`${WEB_MESH_DIR}/${f}`);
      const decoded = gunzipSync(bytes);
      expect(bytes.readUInt32LE(bytes.length - 4), `${f} ISIZE`).toBe(decoded.length % 2 ** 32);
    }
  });

  it("the 4 physics meshes are lossless: sha256(gunzip(<name>.stl.gz)) equals sha256 of the original STL", () => {
    for (const name of PHYSICS_MESHES) {
      const shipped = gunzipSync(readBytes(`${WEB_MESH_DIR}/${name}.stl.gz`));
      const original = readBytes(`${ORIG_MESH_DIR}/${name}.stl`);
      expect(sha256(shipped), name).toBe(sha256(original));
      expect(shipped.equals(original), name).toBe(true);
    }
  });
});

describe("web model: mesh declarations and shipped mesh files", () => {
  const webXml = readText(WEB_XML);
  const origXml = readText(ORIG_XML);

  it("so101.xml declares exactly 17 meshes: the original 18 minus the unused one, names unchanged", () => {
    const origNames = declaredMeshNames(origXml);
    const webNames = declaredMeshNames(webXml);
    expect(origNames).toHaveLength(18);
    expect(origNames).toContain(UNUSED_MESH);
    expect(webNames).toHaveLength(17);
    expect(webNames).toEqual(origNames.filter((n) => n !== UNUSED_MESH));
    expect(webNames).not.toContain(UNUSED_MESH);
    expect([...webNames].sort()).toEqual([...VISUAL_MESHES, ...PHYSICS_MESHES].sort());
  });

  it("the 13 visual meshes reference .obj and the 4 physics meshes .stl", () => {
    const files = declaredMeshFiles(webXml).sort();
    const expected = [...VISUAL_MESHES.map((n) => `${n}.obj`), ...PHYSICS_MESHES.map((n) => `${n}.stl`)].sort();
    expect(files).toEqual(expected);
  });

  it("assets/so101_web/assets holds exactly one <declared file>.gz per declaration and nothing for the unused mesh", () => {
    const expected = declaredMeshFiles(webXml).map((f) => `${f}.gz`).sort();
    expect(gzFiles).toEqual(expected);
    // Exact-name match: moving_jaw_so101_gripper_part0_v1 is legitimate, moving_jaw_so101_gripper_v1.* is not.
    expect(gzFiles.filter((f) => f.startsWith(`${UNUSED_MESH}.`))).toEqual([]);
    expect(listFiles(WEB_DIR).filter((f) => f.includes(`/${UNUSED_MESH}.`))).toEqual([]);
    expect(table.filter((r) => r.file.includes(`/${UNUSED_MESH}.`))).toEqual([]);
  });
});

describe("web model: XML differences are minimal", () => {
  it("so101_web/so101.xml = original minus the unused mesh line, with .stl -> .obj on exactly the 13 visual mesh lines", () => {
    const orig = readText(ORIG_XML);
    const web = readText(WEB_XML);
    const origLines = orig.split("\n");
    const removed = origLines.filter((l) => l.trim() === `<mesh file="${UNUSED_MESH}.stl"/>`);
    expect(removed).toHaveLength(1);
    let changed = 0;
    const expected = origLines
      .filter((l) => l.trim() !== `<mesh file="${UNUSED_MESH}.stl"/>`)
      .map((l) => {
        for (const name of VISUAL_MESHES) {
          if (l.trim() === `<mesh file="${name}.stl"/>`) {
            changed++;
            return l.replace(`"${name}.stl"`, `"${name}.obj"`);
          }
        }
        return l;
      })
      .join("\n");
    expect(changed).toBe(13);
    expect(web).toBe(expected);
  });

  it("so101_block_web.xml = so101_block.xml with only the include file, meshdir and header comment changed", () => {
    const orig = readText(ORIG_SCENE);
    const web = readText(WEB_SCENE);
    const includeFrom = 'file="../so101/so101.xml"';
    const meshdirFrom = 'meshdir="../so101/assets"';
    expect(orig.split(includeFrom)).toHaveLength(2);
    expect(orig.split(meshdirFrom)).toHaveLength(2);
    // Outside comments, the only changes are the include file and meshdir.
    const stripComments = (s: string): string => s.replace(/<!--[\s\S]*?-->/g, "");
    const expected = orig.replace(includeFrom, 'file="../so101_web/so101.xml"').replace(meshdirFrom, 'meshdir="../so101_web/assets"');
    expect(stripComments(web)).toBe(stripComments(expected));
    // The header comment must not call the derived model unmodified (Apache-2.0 section 4(b)).
    const header = /<!--[\s\S]*?-->/.exec(web)![0];
    expect(header).not.toMatch(/unmodified|as-is/);
    expect(header).toContain("MODIFIED");
    expect(header).toContain("../so101_web/SOURCE.md");
  });

  it("both derived XML files are plain UTF-8 text, not gzipped", () => {
    for (const f of [WEB_XML, WEB_SCENE]) {
      const bytes = readBytes(f);
      expect(bytes[0] === 0x1f && bytes[1] === 0x8b, f).toBe(false);
      expect(bytes.includes(0), f).toBe(false);
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes), f).not.toThrow();
      expect(bytes.toString("utf8").trimStart().startsWith("<"), f).toBe(true);
    }
  });
});

describe("web model: the 13 visual OBJ meshes", () => {
  const meshLines = parseMeshLines(sourceMd);

  it("SOURCE.md has a per-direction deviation line for each of the 13 visual meshes", () => {
    expect([...meshLines.keys()].sort()).toEqual([...VISUAL_MESHES]);
  });

  for (const name of VISUAL_MESHES) {
    it(`${name}: valid OBJ, no NaN/Infinity/CR, indices in range, no zero-area face, counts and bounds as recorded`, () => {
      const row = rowByFile.get(`${WEB_MESH_DIR}/${name}.obj.gz`);
      expect(row, name).toBeDefined();
      const line = meshLines.get(name)!;
      const text = gunzipSync(readBytes(`${WEB_MESH_DIR}/${name}.obj.gz`)).toString("utf8");
      expect(text.includes("\r")).toBe(false);
      expect(/nan|inf/i.test(text)).toBe(false);
      const obj = parseObj(text, name);

      // Coordinates finite after float32 rounding; every face non-degenerate.
      for (let i = 0; i < obj.positions.length; i++) expect(Number.isFinite(obj.positions[i]!)).toBe(true);
      let degenerate = 0;
      const p = obj.positions;
      for (let t = 0; t < obj.faces.length; t += 3) {
        const a = 3 * obj.faces[t]!;
        const b = 3 * obj.faces[t + 1]!;
        const c = 3 * obj.faces[t + 2]!;
        const ux = p[b]! - p[a]!, uy = p[b + 1]! - p[a + 1]!, uz = p[b + 2]! - p[a + 2]!;
        const vx = p[c]! - p[a]!, vy = p[c + 1]! - p[a + 1]!, vz = p[c + 2]! - p[a + 2]!;
        const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
        const norm = Math.sqrt(cx * cx + cy * cy + cz * cz);
        if (!(norm > 0) || !Number.isFinite(norm)) degenerate++;
      }
      expect(degenerate, `${name} zero-area faces`).toBe(0);

      // Triangle counts.
      const derivedTris = obj.faces.length / 3;
      expect(String(derivedTris)).toBe(row!.derivedTriangles);
      expect(line.derivedTriangles).toBe(derivedTris);
      const stl = stlVertices(readBytes(`${ORIG_MESH_DIR}/${name}.stl`));
      expect(String(stl.count)).toBe(row!.originalTriangles);
      expect(line.originalTriangles).toBe(stl.count);
      expect(derivedTris).toBeLessThan(stl.count);

      // Recorded deviation within the bound: table (max over both directions,
      // mean over all samples of both) and each direction separately.
      expect(Number(row!.maxMm)).toBeLessThanOrEqual(BOUND_MAX_MM);
      expect(Number(row!.meanMm)).toBeLessThanOrEqual(BOUND_MEAN_MM);
      for (const v of [line.o2dMaxMm, line.d2oMaxMm]) expect(v).toBeLessThanOrEqual(BOUND_MAX_MM);
      for (const v of [line.o2dMeanMm, line.d2oMeanMm]) expect(v).toBeLessThanOrEqual(BOUND_MEAN_MM);
      expect(Number(row!.maxMm)).toBe(Math.max(line.o2dMaxMm, line.d2oMaxMm));

      // Units: the original STL is in metres (an arm part spans centimetres, so every extent < 0.5).
      const ob = bbox(stl.positions);
      for (let c = 0; c < 3; c++) {
        const extent = ob.max[c]! - ob.min[c]!;
        expect(extent).toBeGreaterThan(0);
        expect(extent).toBeLessThan(0.5);
      }
      // Cheap necessary condition of the two-sided bound: each bounding box lies
      // within the other's, grown by the max deviation (0.5 mm) plus float32 slack.
      const db = bbox(obj.positions);
      const tol = BOUND_MAX_MM / 1000 + 1e-6;
      for (let c = 0; c < 3; c++) {
        expect(Math.abs(db.min[c]! - ob.min[c]!), `${name} bbox min ${c}`).toBeLessThanOrEqual(tol);
        expect(Math.abs(db.max[c]! - ob.max[c]!), `${name} bbox max ${c}`).toBeLessThanOrEqual(tol);
      }
    });
  }

  it("the 4 physics rows record unchanged triangle counts and zero deviation", () => {
    for (const name of PHYSICS_MESHES) {
      const row = rowByFile.get(`${WEB_MESH_DIR}/${name}.stl.gz`)!;
      const n = readBytes(`${ORIG_MESH_DIR}/${name}.stl`).readUInt32LE(80);
      expect(row.originalTriangles).toBe(String(n));
      expect(row.derivedTriangles).toBe(String(n));
      expect(row.maxMm).toBe("0.0000");
      expect(row.meanMm).toBe("0.0000");
    }
  });
});

describe("web model: first-load wire bytes", () => {
  // Model wire = gzip-9 of the two plain-text XMLs (GitHub Pages gzips them)
  // + the .gz mesh files at their file size (served as-is).
  const xmlWire = [WEB_XML, WEB_SCENE].map((f) => gzipSync(readBytes(f), { level: 9 }).length);
  const meshWire = gzFiles.reduce((s, f) => s + statSync(repoPath(`${WEB_MESH_DIR}/${f}`)).size, 0);
  const modelWire = xmlWire[0]! + xmlWire[1]! + meshWire;

  // The engine is measured live (gzip-9 of the installed mujoco.js + mujoco.wasm),
  // once for the block: about 0.2 s on the dev laptop.
  let engine: EngineWire;
  beforeAll(() => {
    engine = measureEngineWire();
    console.log(
      `[webAssetsSource] live engine gzip-9 (@mujoco/mujoco ${engine.version}): ` +
        `${engine.files.map((f) => `${f.file} ${f.gzip9}`).join(" + ")} = ${engine.total} B, measured in ${engine.ms.toFixed(0)} ms`,
    );
    if (engine.total !== TASK1_ENGINE_WIRE_BYTES) {
      console.warn(
        `[webAssetsSource] NOTE: the live engine (${engine.total} B gzip-9) differs from the brief's ${TASK1_ENGINE_WIRE_BYTES} B; ` +
          `the documented model allowances ${GO_MODEL_WIRE_BYTES} / ${MUST_MODEL_WIRE_BYTES} no longer apply. ` +
          `Live allowances: GO ${GO_THRESHOLD_BYTES - engine.total}, MUST ${FIRST_LOAD_BUDGET_BYTES - engine.total}.`,
      );
    }
  });

  it("the documented model allowances equal 4,000,000 / 5,000,000 minus the brief's engine (1,800,265 B)", () => {
    expect(GO_MODEL_WIRE_BYTES).toBe(GO_THRESHOLD_BYTES - TASK1_ENGINE_WIRE_BYTES);
    expect(MUST_MODEL_WIRE_BYTES).toBe(FIRST_LOAD_BUDGET_BYTES - TASK1_ENGINE_WIRE_BYTES);
  });

  it("the engine is measured live from the installed @mujoco/mujoco (both files present, gzip-9 > 0)", () => {
    expect(engine.files.map((f) => f.file)).toEqual([...ENGINE_FILES]);
    for (const f of engine.files) {
      expect(f.rawBytes, f.file).toBeGreaterThan(0);
      expect(f.gzip9, f.file).toBeGreaterThan(0);
      expect(f.gzip9, f.file).toBeLessThan(f.rawBytes);
    }
    expect(engine.total).toBe(engine.files[0]!.gzip9 + engine.files[1]!.gzip9);
  });

  it("engine + model wire bytes <= 5,000,000 B (MUST), engine measured live", () => {
    const total = engine.total + modelWire;
    const stretch = modelWire <= STRETCH_MODEL_WIRE_BYTES ? "met" : "NOT met";
    console.log(
      `[webAssetsSource] wire bytes: engine ${engine.total} (live gzip-9) + model ${modelWire} ` +
        `(meshes ${meshWire} + so101.xml gzip-9 ${xmlWire[0]} + scene gzip-9 ${xmlWire[1]}) = ${total} B; ` +
        `MUST <= ${FIRST_LOAD_BUDGET_BYTES}: ${total <= FIRST_LOAD_BUDGET_BYTES ? "yes" : "NO"}, ` +
        `GO <= ${GO_THRESHOLD_BYTES}: ${total <= GO_THRESHOLD_BYTES ? "yes" : "NO"}; ` +
        `stretch model <= ${STRETCH_MODEL_WIRE_BYTES} (not a gate): ${stretch}`,
    );
    expect(modelWire).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(FIRST_LOAD_BUDGET_BYTES);
  });

  it("engine + model wire bytes <= 4,000,000 B (GO), engine measured live", () => {
    expect(engine.total + modelWire).toBeLessThanOrEqual(GO_THRESHOLD_BYTES);
  });

  it("model wire bytes <= 5,000,000 B minus the live engine (MUST model allowance)", () => {
    expect(modelWire).toBeLessThanOrEqual(FIRST_LOAD_BUDGET_BYTES - engine.total);
  });

  it("model wire bytes <= 4,000,000 B minus the live engine (GO model allowance)", () => {
    expect(modelWire).toBeLessThanOrEqual(GO_THRESHOLD_BYTES - engine.total);
  });
});
