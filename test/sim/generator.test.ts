import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import { gzip as pakoGzip } from "pako";
import { beforeAll, describe, expect, it } from "vitest";
import { twoSidedDeviation } from "../../scripts/lib/deviation.js";
import { decodeObj, encodeObj, parseBinaryStl, quantise, remapGridMesh, weldSoup } from "../../scripts/lib/mesh.js";

/**
 * QA ("Shrink the meshes"): determinism of the web-asset generator,
 * scripts/build-web-assets.ts.
 *
 * That script exports nothing and runs main() when imported, so it is never
 * imported here. Instead:
 *  (a) the visual-mesh pipeline (deriveVisual in the script) is re-assembled
 *      from the exported scripts/lib helpers, meshoptimizer and pako, run twice
 *      on the smallest visual mesh, and compared byte for byte with itself and
 *      with the committed .obj.gz;
 *  (b) the same mirrored pipeline rebuilds the 20 outputs other than SOURCE.md
 *      (17 .gz meshes, so101.xml, LICENSE, the web scene) twice in memory and
 *      compares both builds with each other and with the committed bytes;
 *  (c) opt-in (FIVE_DEMOS_GENERATOR_CHECK=1): the real generator runs once as a
 *      child process with --check, which rebuilds every output including
 *      SOURCE.md (and re-verifies the physics in MuJoCo) and exits 0 only if
 *      all of them equal the committed bytes. CI runs the same
 *      `npm run assets:web -- --check` as its own step on ubuntu, windows and
 *      macos, so it is not repeated inside the default npm test;
 *  (d) opt-in, same gate: tamper negative control. The script has no root or
 *      output-directory option, but its REPO_ROOT is resolved from its own file
 *      location (scripts/..). So the script tree, src/core/hash.ts, the inputs
 *      and the committed outputs are copied into an OS temp directory (with
 *      node_modules linked, not copied), one output byte is flipped THERE, and
 *      the copied script's --check must exit 1 naming exactly that file. No
 *      repo file is ever written;
 *  (e) default-on, text only: the committed SOURCE.md has no negative zero
 *      ("-0.0000") and labels its total as on-disk bytes, not wire bytes.
 * Running the real script's buildOutputs twice in one process would need the
 * script to export it (or guard main()).
 */

function repoPath(repoRelative: string): string {
  return fileURLToPath(new URL(`../../${repoRelative}`, import.meta.url));
}

function readBytes(repoRelative: string): Uint8Array {
  const buf = readFileSync(repoPath(repoRelative));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Constants mirrored from scripts/build-web-assets.ts (UNITS_PER_METRE, GRID_STEP, DECIMALS). */
const UNITS_PER_METRE = 100_000;
const GRID_STEP = 1;
const DECIMALS = 5;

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

const SOURCE_MD = readFileSync(repoPath("assets/so101_web/SOURCE.md"), "utf8");

/** The "## Visual meshes" line of a mesh in SOURCE.md. */
function meshLine(name: string): string {
  const line = SOURCE_MD.split("\n").find((l) => l.startsWith(`- \`${name}\`: `));
  if (line === undefined) throw new Error(`SOURCE.md has no visual-mesh line for ${name}.`);
  return line;
}

/**
 * targetError in metres, parsed from SOURCE.md ("targetError 0.1500 mm").
 * Number("0.1500e-3") is the correctly rounded double of the decimal, which is
 * the same double as the script's literal (1.5e-4) for every candidate in its
 * search list (all are multiples of 0.025 mm, exact at 4 decimals in mm).
 */
function targetErrorMetres(name: string): number {
  const mm = /; targetError (\d+\.\d{4}) mm;/.exec(meshLine(name))?.[1];
  if (mm === undefined) throw new Error(`SOURCE.md: no targetError for ${name}.`);
  return Number(`${mm}e-3`);
}

/** deriveVisual from scripts/build-web-assets.ts, step for step, ending in pako gzip level 9. */
function deriveVisualGz(stl: Uint8Array, name: string, targetError: number): { obj: Uint8Array; gz: Uint8Array; text: string } {
  const orig = weldSoup(parseBinaryStl(stl, name));
  const [simplified] = MeshoptSimplifier.simplify(orig.indices, orig.positions, 3, 0, targetError, ["ErrorAbsolute"]);
  const q = quantise({ positions: orig.positions, indices: simplified }, UNITS_PER_METRE, GRID_STEP);
  const indices = q.indices.slice();
  const [remap] = MeshoptEncoder.reorderMesh(indices, true, false);
  const reordered = remapGridMesh(q, remap, indices);
  const text = encodeObj(reordered, DECIMALS);
  const obj = new TextEncoder().encode(text);
  return { obj, gz: pakoGzip(obj, { level: 9 }), text };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

describe("generator: visual-mesh pipeline is deterministic and reproduces the committed bytes", () => {
  // Smallest visual mesh by original STL size (computed, not assumed).
  const smallest = [...VISUAL_MESHES].sort(
    (a, b) => statSync(repoPath(`assets/so101/assets/${a}.stl`)).size - statSync(repoPath(`assets/so101/assets/${b}.stl`)).size,
  )[0]!;
  const stlKey = `assets/so101/assets/${smallest}.stl`;
  const committedKey = `assets/so101_web/assets/${smallest}.obj.gz`;

  beforeAll(async () => {
    await MeshoptSimplifier.ready;
    await MeshoptEncoder.ready;
  }, 30_000);

  it(`${smallest}: two in-memory runs give identical bytes, equal to the committed ${smallest}.obj.gz`, () => {
    const targetError = targetErrorMetres(smallest);
    expect(targetError).toBeGreaterThan(0);
    const stl = readBytes(stlKey);
    const run1 = deriveVisualGz(stl, smallest, targetError);
    const run2 = deriveVisualGz(Uint8Array.from(stl), smallest, targetError);
    console.log(
      `[generator] ${smallest}: STL ${stl.length} B, targetError ${targetError} m, OBJ ${run1.obj.length} B, gz ${run1.gz.length} B, ` +
        `sha256(gz) ${sha256(run1.gz)}`,
    );
    expect(sameBytes(run1.obj, run2.obj)).toBe(true);
    expect(sameBytes(run1.gz, run2.gz)).toBe(true);
    const committed = readBytes(committedKey);
    expect(sha256(run1.gz)).toBe(sha256(committed));
    expect(sameBytes(run1.gz, committed)).toBe(true);
  }, 30_000);

  it(`${smallest}: the recorded deviation in SOURCE.md is reproduced by scripts/lib/deviation.ts`, () => {
    const stl = readBytes(stlKey);
    const orig = weldSoup(parseBinaryStl(stl, smallest));
    const { text } = deriveVisualGz(stl, smallest, targetErrorMetres(smallest));
    const d = twoSidedDeviation(orig, decodeObj(text, smallest));
    const mm = (m: number): string => (m * 1000).toFixed(4);
    const expected =
      `original->derived max ${mm(d.originalToDerived.max)} mm, mean ${mm(d.originalToDerived.mean)} mm (${d.originalToDerived.samples} samples); ` +
      `derived->original max ${mm(d.derivedToOriginal.max)} mm, mean ${mm(d.derivedToOriginal.mean)} mm (${d.derivedToOriginal.samples} samples)`;
    expect(meshLine(smallest).endsWith(expected)).toBe(true);
    expect(d.max).toBeLessThanOrEqual(5e-4);
    expect(d.originalToDerived.mean).toBeLessThanOrEqual(1e-4);
    expect(d.derivedToOriginal.mean).toBeLessThanOrEqual(1e-4);
  }, 30_000);
});

/** Mesh files of the generator's output: the 13 visual meshes (re-derived) and the 4 physics meshes (gzip of the original). */
const PHYSICS_MESHES = [
  "moving_jaw_so101_gripper_part0_v1",
  "moving_jaw_so101_gripper_part1_v1",
  "wrist_roll_follower_so101_camera_mount",
  "wrist_roll_follower_so101_gripper_part0_v1",
] as const;

/**
 * Every output except SOURCE.md (whose table needs the full deviation run),
 * rebuilt in memory with the mirrored pipeline: 17 .gz meshes, so101.xml,
 * LICENSE and the web scene. The XML edits mirror buildOutputs in the script.
 */
function buildManifestWithoutSourceMd(): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const enc = new TextEncoder();
  const once = (text: string, from: string, to: string): string => {
    const parts = text.split(from);
    if (parts.length !== 2) throw new Error(`expected one occurrence of ${from}, found ${parts.length - 1}`);
    return parts[0]! + to + parts[1]!;
  };
  let xml = once(readFileSync(repoPath("assets/so101/so101.xml"), "utf8"), '    <mesh file="moving_jaw_so101_gripper_v1.stl"/>\n', "");
  for (const name of VISUAL_MESHES) xml = once(xml, `<mesh file="${name}.stl"/>`, `<mesh file="${name}.obj"/>`);
  let scene = once(readFileSync(repoPath("assets/scenes/so101_block.xml"), "utf8"), 'file="../so101/so101.xml"', 'file="../so101_web/so101.xml"');
  scene = once(scene, 'meshdir="../so101/assets"', 'meshdir="../so101_web/assets"');
  scene = once(scene, "Spike scene (task 1): the unmodified MuJoCo Menagerie SO-101 arm,", "Spike scene (task 1), web variant: the MODIFIED SO-101 web copy,");
  scene = once(
    scene,
    "The SO-101 model is included as-is from ../so101/so101.xml. Its own",
    "Generated by npm run assets:web. The model is the modified copy in\n  ../so101_web/so101.xml (simplified visual meshes; see\n  ../so101_web/SOURCE.md). Its own",
  );
  scene = once(scene, "points meshdir at the\n  vendored meshes.", "points meshdir at the\n  derived meshes.");
  out.set("assets/so101_web/so101.xml", enc.encode(xml));
  out.set("assets/scenes/so101_block_web.xml", enc.encode(scene));
  out.set("assets/so101_web/LICENSE", readBytes("assets/so101/LICENSE"));
  for (const name of VISUAL_MESHES) {
    out.set(`assets/so101_web/assets/${name}.obj.gz`, deriveVisualGz(readBytes(`assets/so101/assets/${name}.stl`), name, targetErrorMetres(name)).gz);
  }
  for (const name of PHYSICS_MESHES) {
    out.set(`assets/so101_web/assets/${name}.stl.gz`, pakoGzip(readBytes(`assets/so101/assets/${name}.stl`), { level: 9 }));
  }
  return out;
}

describe("generator: every mesh and XML output, rebuilt twice in memory", () => {
  beforeAll(async () => {
    await MeshoptSimplifier.ready;
    await MeshoptEncoder.ready;
  }, 30_000);

  it("two in-memory builds of the 20 non-SOURCE.md outputs are byte-identical and equal the committed files", () => {
    const t0 = performance.now();
    const a = buildManifestWithoutSourceMd();
    const b = buildManifestWithoutSourceMd();
    console.log(`[generator] 2 in-memory builds of ${a.size} outputs: ${((performance.now() - t0) / 1000).toFixed(2)} s`);
    expect(a.size).toBe(20);
    expect([...b.keys()]).toEqual([...a.keys()]);
    const differ: string[] = [];
    for (const [key, bytes] of a) {
      if (!sameBytes(bytes, b.get(key)!)) differ.push(`run1 != run2: ${key}`);
      if (!sameBytes(bytes, readBytes(key))) differ.push(`build != committed: ${key}`);
    }
    expect(differ).toEqual([]);
  }, 60_000);
});

describe("generator: committed SOURCE.md formatting (fix round 1)", () => {
  it('SOURCE.md prints no negative zero ("-0.0000" or any -0 / -0.000...)', () => {
    expect(SOURCE_MD.includes("-0.0000"), 'SOURCE.md contains "-0.0000" (fixed() helper in build-web-assets.ts regressed)').toBe(false);
    const negativeZeros = SOURCE_MD.match(/(?<![\w.])-0(?:\.0+)?(?![\d.])/g) ?? [];
    expect(negativeZeros, "SOURCE.md contains a negative zero").toEqual([]);
  });

  it("SOURCE.md labels its total as the sum of on-disk file sizes, not wire bytes, and the number equals that sum", () => {
    const total = /^Every shipped file except this one\. Shipped total: (\d+) bytes \(SOURCE\.md excluded\)\.$/m.exec(SOURCE_MD);
    expect(total, 'SOURCE.md: the "Shipped total: N bytes (SOURCE.md excluded)." line is missing or reworded').not.toBeNull();
    const after = SOURCE_MD.slice(total!.index);
    expect(after, "SOURCE.md: total must be explained as on-disk sizes").toMatch(/^This total is the sum of the on-disk file sizes in the table below/m);
    expect(after, "SOURCE.md: total must say it is not wire bytes").toMatch(/It is NOT the number of bytes on the wire/);
    expect(after, "SOURCE.md: must point to npm run bench:sim for wire bytes").toMatch(/The wire bytes \(engine \+ model\) are measured by `npm run bench:sim`/);
    // The number itself: sum of the table's shipped-bytes column, which must equal the files on disk.
    let tableSum = 0;
    let diskSum = 0;
    let rows = 0;
    for (const m of SOURCE_MD.matchAll(/^\| `([^`]+)` \| (\d+) \|/gm)) {
      rows++;
      tableSum += Number(m[2]);
      diskSum += statSync(repoPath(m[1]!)).size;
    }
    expect(rows, "SOURCE.md table rows (17 meshes + so101.xml + LICENSE + web scene)").toBe(20);
    expect(Number(total![1]), "SOURCE.md shipped total != sum of the table's shipped-bytes column").toBe(tableSum);
    expect(tableSum, "SOURCE.md table shipped bytes != on-disk sizes").toBe(diskSum);
  });
});

/** Spawns a command without a shell and collects its exit code and output. */
function run(
  args: string[],
  timeoutMs: number,
  cwd: string = repoPath(""),
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => (stdout += s));
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, ms: performance.now() - t0 }));
  });
}

/**
 * The real generator in --check mode takes about 20-36 s (it also re-runs the
 * deviation bound on all 13 meshes and the MuJoCo physics self-check). Running
 * it by default would push npm test past its +20 s budget over df28f4a, and CI
 * already runs `npm run assets:web -- --check` as its own step on every OS, so
 * it is opt-in: FIVE_DEMOS_GENERATOR_CHECK=1 runs it; otherwise vitest reports
 * it as skipped.
 */
const RUN_GENERATOR_CHECK = process.env.FIVE_DEMOS_GENERATOR_CHECK === "1";

describe("generator: full output manifest", () => {
  const GENERATOR_TIMEOUT_MS = 120_000;

  it.skipIf(!RUN_GENERATOR_CHECK)(
    "`assets:web --check` rebuilds every output in memory and finds it identical to the committed files (exit 0)",
    async () => {
      const tsxCli = repoPath("node_modules/tsx/dist/cli.mjs");
      const r = await run([tsxCli, "scripts/build-web-assets.ts", "--check"], GENERATOR_TIMEOUT_MS);
      console.log(`[generator] assets:web --check: exit ${r.code}, ${(r.ms / 1000).toFixed(1)} s wall`);
      if (r.code !== 0) console.log(r.stderr);
      expect(r.signal).toBeNull();
      expect(r.code).toBe(0);
      expect(r.stderr).toContain("check: all outputs identical");
      expect(r.stderr).not.toMatch(/^(MISSING|DIFFERS|EXTRA) /m);
      // 20 table files + SOURCE.md, each reported "ok".
      expect(r.stderr.match(/^ok {7}\S+$/gm)).toHaveLength(21);
    },
    GENERATOR_TIMEOUT_MS + 10_000,
  );

  it.skipIf(!RUN_GENERATOR_CHECK)(
    "tamper negative control: --check on a temp copy with one flipped output byte exits 1 and names exactly that file",
    async () => {
      const TAMPERED = "assets/so101_web/assets/waveshare_mounting_plate_so101_v2.obj.gz";
      const root = mkdtempSync(join(tmpdir(), "five-demos-gen-tamper-"));
      const link = join(root, "node_modules");
      try {
        // What the script reads: itself and scripts/lib, src/core/hash.ts (via physics-check), the inputs
        // (all of assets/so101, the original scene) and, for --check, the committed outputs. package.json
        // gives the copy "type": "module". Nothing is written under the repo.
        for (const key of [
          "package.json",
          "scripts",
          "src/core/hash.ts",
          "assets/so101",
          "assets/scenes/so101_block.xml",
          "assets/so101_web",
          "assets/scenes/so101_block_web.xml",
        ]) {
          cpSync(repoPath(key), join(root, ...key.split("/")), { recursive: true });
        }
        symlinkSync(repoPath("node_modules"), link, "junction");
        const target = join(root, ...TAMPERED.split("/"));
        const bytes = readFileSync(target);
        const at = bytes.length >> 1;
        bytes[at] = bytes[at]! ^ 0x01;
        writeFileSync(target, bytes);
        expect(sameBytes(readBytes(TAMPERED), new Uint8Array(bytes)), "the repo file must stay untouched").toBe(false);

        const r = await run([repoPath("node_modules/tsx/dist/cli.mjs"), join(root, "scripts", "build-web-assets.ts"), "--check"], GENERATOR_TIMEOUT_MS, root);
        console.log(`[generator] tamper copy in ${root}: --check exit ${r.code}, ${(r.ms / 1000).toFixed(1)} s wall`);
        if (r.code !== 1) console.log(r.stderr);
        expect(r.signal).toBeNull();
        expect(r.code, "--check must exit 1 when an output differs (2 = generator error)").toBe(1);
        expect(r.stderr.match(/^(MISSING|DIFFERS|EXTRA) +\S+$/gm)).toEqual([`DIFFERS  ${TAMPERED}`]);
        expect(r.stderr).toContain("check: 1 difference(s)");
        expect(r.stderr.match(/^ok {7}\S+$/gm)).toHaveLength(20);
      } finally {
        // Remove the node_modules link itself first, so the recursive delete can never reach the repo's node_modules.
        if (existsSync(link) && lstatSync(link).isSymbolicLink()) unlinkSync(link);
        if (!existsSync(link)) rmSync(root, { recursive: true, force: true });
        else console.log(`[generator] left ${root} in place: could not remove its node_modules link`);
      }
    },
    GENERATOR_TIMEOUT_MS + 30_000,
  );
});
