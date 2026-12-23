import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gunzipSync, gzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * QA ("Shrink the meshes"): the committed bench results, bench/results/sim.web.json
 * (`npm run bench:sim -- --check --out ...`) and bench/results/sim.original.json
 * (`--original --out ...`), are cited by the docs. These checks keep them honest:
 * every size row must still describe the file on disk, the totals must add up and
 * equal a live recomputation (engine gzip-9 from the installed @mujoco/mujoco,
 * model gzip-9 / .gz file sizes from assets/), the budget verdict must follow from
 * 5,000,000 / 4,000,000 B, and the recorded hashes must be the goldens.
 * Timing values are never asserted. Heap figures are only compared (web < original).
 * No MuJoCo load: node:fs and node:zlib only, independent of bench/ and src/.
 * If a check fails because assets or the engine changed, re-run the bench with
 * --out (see env.command in the JSON) rather than editing the JSON by hand.
 */

function repoPath(repoRelative: string): string {
  return fileURLToPath(new URL(`../../${repoRelative}`, import.meta.url));
}

function readBytes(repoRelative: string): Buffer {
  return readFileSync(repoPath(repoRelative));
}

const gzip9 = (bytes: Uint8Array): number => gzipSync(bytes, { level: 9 }).length;
const brotli11 = (bytes: Uint8Array): number =>
  brotliCompressSync(bytes, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_GENERIC,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  }).length;

const WEB_RESULTS = "bench/results/sim.web.json";
const ORIGINAL_RESULTS = "bench/results/sim.original.json";

const WEB_SCENE = "assets/scenes/so101_block_web.xml";
const WEB_XML = "assets/so101_web/so101.xml";
const WEB_MESH_DIR = "assets/so101_web/assets";
const ORIG_SCENE = "assets/scenes/so101_block.xml";
const ORIG_XML = "assets/so101/so101.xml";
const ORIG_MESH_DIR = "assets/so101/assets";
const UNUSED_MESH = "moving_jaw_so101_gripper_v1";

const FIRST_LOAD_BUDGET_BYTES = 5_000_000;
const GO_THRESHOLD_BYTES = 4_000_000;
const STRETCH_MODEL_WIRE_BYTES = 1_200_000;

/** Golden hashes (test/sim/determinism.test.ts, bench speed section). Never edited here. */
const GOLDEN_LOAD_HASH = "5ead5bac00f8a5a2";
const GOLDEN_1000_STEP_HASH = "d6c4008b2c70fca5";
const GOLDEN_TIMED_RUNS_HASH = "272e3433d273c6a5";

/** Task-1 size numbers of the original model, which the --original run must reproduce. */
const TASK1_ORIGINAL_WIRE_BYTES = 19_214_171;
const TASK1_ORIGINAL_GZIP9_EVERY_FILE = 8_412_659;
const TASK1_ORIGINAL_BROTLI11 = 6_248_202;

const ENGINE_FILES = ["mujoco.js", "mujoco.wasm"] as const;

// ---------------------------------------------------------------------------
// The parts of the bench JSON these checks read (key names taken from the files).

interface SizeRow {
  readonly file: string;
  readonly key: string | null;
  readonly kind: string;
  readonly shippedBytes: number;
  readonly wireBytes: number;
  readonly wireEncoding: string;
  readonly gzip9: number | null;
  readonly brotli11: number | null;
  readonly decodedBytes: number;
  readonly triangles: number | null;
}

interface VariantSummary {
  readonly scenePath: string;
  readonly peakHeapBytes: { readonly min: number; readonly max: number };
  readonly heapAfterFirstLoadBytes: { readonly min: number; readonly max: number };
  readonly stateHashAtLoad: string;
  readonly stateHashAfter1000Steps: string;
  readonly matchesGoldenLoadHash: boolean;
  readonly matchesGolden1000StepHash: boolean;
}

interface BenchResults {
  readonly env: { readonly variant: string; readonly scenePath: string; readonly mujocoVersion: string; readonly command: string };
  readonly variant: string;
  readonly size: {
    readonly variant: string;
    readonly engine: readonly SizeRow[];
    readonly model: readonly SizeRow[];
    readonly totals: {
      readonly engineWireBytes: number;
      readonly modelWireBytes: number;
      readonly xmlWireBytes: number;
      readonly meshWireBytes: number;
      readonly engineAndModelWireBytes: number;
      readonly shippedRawBytes: { readonly engine: number; readonly model: number };
      readonly meshFiles: number;
      readonly meshFilesPrecompressed: number;
      readonly decodedMeshRawBytes: number;
      readonly meshTriangles: number | null;
      readonly brotli11OfNonPrecompressedFiles: { readonly files: number; readonly bytes: number };
      readonly engineAndModelGzip9IfHostGzippedEveryFile: { readonly bytes: number };
    };
    readonly budget: {
      readonly firstLoadBudgetBytes: number;
      readonly goThresholdBytes: number;
      readonly measuredWireBytes: number;
      readonly meetsBudget: boolean;
      readonly meetsGo: boolean;
      readonly verdict: string;
      readonly engineWireBytes: number;
      readonly modelWireBytes: number;
      readonly modelWireAllowedForGo: number;
      readonly modelWireAllowedForBudget: number;
      readonly stretch: { readonly modelWireTargetBytes: number; readonly meets: boolean };
    };
  };
  readonly speed: { readonly stateHashAfterTimedRuns: string; readonly scene: { readonly path: string } };
  readonly memory: {
    readonly heapAfterFirstSceneLoad: number;
    readonly loadCycles: { readonly afterCycle100: number };
  };
  readonly variantComparison: {
    readonly expectedHashes: { readonly atLoad: string; readonly after1000Steps: string };
    readonly web: VariantSummary;
    readonly original: VariantSummary;
    readonly runs: ReadonlyArray<{
      readonly variant: string;
      readonly stateHashAtLoad: string;
      readonly stateHashAfter1000Steps: string;
      readonly peakHeapBytes: number;
    }>;
  };
  readonly decision: { readonly variant: string; readonly size: string; readonly sizeMeetsGo: boolean };
}

function loadBench(repoRelative: string, regenerate: string): BenchResults {
  if (!existsSync(repoPath(repoRelative))) {
    throw new Error(`${repoRelative} is missing. Regenerate it with: ${regenerate}`);
  }
  return JSON.parse(readFileSync(repoPath(repoRelative), "utf8")) as BenchResults;
}

const web = loadBench(WEB_RESULTS, "npm run bench:sim -- --check --out bench/results/sim.web.json");
const original = loadBench(ORIGINAL_RESULTS, "npm run bench:sim -- --original --out bench/results/sim.original.json");

// ---------------------------------------------------------------------------
// Live measurements.

interface EngineWire {
  readonly version: string;
  readonly files: ReadonlyArray<{ readonly file: string; readonly rawBytes: number; readonly gzip9: number }>;
  readonly total: number;
  readonly ms: number;
}

/** gzip-9 of the installed engine files, resolved the way bench/sim.bench.ts does. */
function measureEngineWire(): EngineWire {
  const t0 = performance.now();
  const dir = dirname(createRequire(import.meta.url).resolve("@mujoco/mujoco"));
  const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;
  const files = ENGINE_FILES.map((file) => {
    const bytes = readFileSync(join(dir, file));
    return { file, rawBytes: bytes.length, gzip9: gzip9(bytes) };
  });
  return { version, files, total: files.reduce((s, f) => s + f.gzip9, 0), ms: performance.now() - t0 };
}

/** Triangles as the bench counts them: binary STL header, or OBJ `f` lines fan-triangulated (k-2). */
function countTriangles(file: string, decoded: Buffer): number {
  if (/\.stl$/i.test(file)) return decoded.readUInt32LE(80);
  if (/\.obj$/i.test(file)) {
    let n = 0;
    for (const line of decoded.toString("utf8").split("\n")) {
      if (line.startsWith("f ")) n += line.trim().split(/\s+/).length - 1 - 2;
    }
    return n;
  }
  throw new Error(`${file}: unexpected mesh format.`);
}

const sum = (rows: readonly SizeRow[], pick: (r: SizeRow) => number): number => rows.reduce((s, r) => s + pick(r), 0);
const verdictFor = (wire: number): string =>
  wire <= GO_THRESHOLD_BYTES ? "GO" : wire <= FIRST_LOAD_BUDGET_BYTES ? "CONDITIONAL GO" : "OVER BUDGET";

let engine: EngineWire;
beforeAll(() => {
  engine = measureEngineWire();
  console.log(
    `[benchResults] live engine gzip-9 (@mujoco/mujoco ${engine.version}): ${engine.total} B in ${engine.ms.toFixed(0)} ms`,
  );
});

/** Checks shared by both result files: engine rows, totals arithmetic and the budget verdict. */
function checkEngineTotalsAndBudget(r: BenchResults): void {
  expect(r.env.mujocoVersion, "env.mujocoVersion vs installed @mujoco/mujoco").toBe(engine.version);
  expect(r.size.engine.map((row) => row.file)).toEqual([...ENGINE_FILES]);
  for (const [i, live] of engine.files.entries()) {
    const row = r.size.engine[i]!;
    expect(row.shippedBytes, `${row.file} shippedBytes`).toBe(live.rawBytes);
    expect(row.gzip9, `${row.file} gzip9`).toBe(live.gzip9);
    expect(row.wireBytes, `${row.file} wireBytes`).toBe(live.gzip9);
  }

  const t = r.size.totals;
  const meshes = r.size.model.filter((row) => row.kind === "mesh");
  const xml = r.size.model.filter((row) => row.kind === "xml");
  expect(meshes.length + xml.length, "every model row is a mesh or an xml").toBe(r.size.model.length);

  expect(t.engineWireBytes, "totals.engineWireBytes vs live engine gzip-9").toBe(engine.total);
  expect(t.engineWireBytes).toBe(sum(r.size.engine, (row) => row.wireBytes));
  expect(t.modelWireBytes).toBe(sum(r.size.model, (row) => row.wireBytes));
  expect(t.xmlWireBytes).toBe(sum(xml, (row) => row.wireBytes));
  expect(t.meshWireBytes).toBe(sum(meshes, (row) => row.wireBytes));
  expect(t.engineAndModelWireBytes).toBe(t.engineWireBytes + t.modelWireBytes);
  expect(t.shippedRawBytes.engine).toBe(sum(r.size.engine, (row) => row.shippedBytes));
  expect(t.shippedRawBytes.model).toBe(sum(r.size.model, (row) => row.shippedBytes));
  expect(t.meshFiles).toBe(meshes.length);
  expect(t.meshFilesPrecompressed).toBe(meshes.filter((row) => row.file.endsWith(".gz")).length);
  expect(t.decodedMeshRawBytes).toBe(sum(meshes, (row) => row.decodedBytes));
  expect(t.meshTriangles).toBe(sum(meshes, (row) => row.triangles!));
  const notPrecompressed = [...r.size.engine, ...r.size.model].filter((row) => row.brotli11 !== null);
  expect(t.brotli11OfNonPrecompressedFiles.files).toBe(notPrecompressed.length);
  expect(t.brotli11OfNonPrecompressedFiles.bytes).toBe(sum(notPrecompressed, (row) => row.brotli11!));
  expect(t.engineAndModelGzip9IfHostGzippedEveryFile.bytes).toBe(
    sum([...r.size.engine, ...r.size.model], (row) => row.gzip9 ?? row.wireBytes),
  );

  const b = r.size.budget;
  expect(b.firstLoadBudgetBytes).toBe(FIRST_LOAD_BUDGET_BYTES);
  expect(b.goThresholdBytes).toBe(GO_THRESHOLD_BYTES);
  expect(b.measuredWireBytes).toBe(t.engineAndModelWireBytes);
  expect(b.engineWireBytes).toBe(t.engineWireBytes);
  expect(b.modelWireBytes).toBe(t.modelWireBytes);
  expect(b.meetsBudget).toBe(b.measuredWireBytes <= FIRST_LOAD_BUDGET_BYTES);
  expect(b.meetsGo).toBe(b.measuredWireBytes <= GO_THRESHOLD_BYTES);
  expect(b.verdict).toBe(verdictFor(b.measuredWireBytes));
  expect(b.modelWireAllowedForGo).toBe(GO_THRESHOLD_BYTES - t.engineWireBytes);
  expect(b.modelWireAllowedForBudget).toBe(FIRST_LOAD_BUDGET_BYTES - t.engineWireBytes);
  expect(b.stretch.modelWireTargetBytes).toBe(STRETCH_MODEL_WIRE_BYTES);
  expect(b.stretch.meets).toBe(t.modelWireBytes <= STRETCH_MODEL_WIRE_BYTES);
  expect(r.decision.size).toBe(b.verdict);
  expect(r.decision.sizeMeetsGo).toBe(b.meetsGo);
}

/** Load/reset and 1,000-step hashes of both variants, and the timed-runs hash, are the goldens. */
function checkHashes(r: BenchResults): void {
  expect(r.speed.stateHashAfterTimedRuns).toBe(GOLDEN_TIMED_RUNS_HASH);
  const vc = r.variantComparison;
  expect(vc.expectedHashes.atLoad).toBe(GOLDEN_LOAD_HASH);
  expect(vc.expectedHashes.after1000Steps).toBe(GOLDEN_1000_STEP_HASH);
  for (const [name, v] of [["web", vc.web], ["original", vc.original]] as const) {
    expect(v.stateHashAtLoad, `${name} stateHashAtLoad`).toBe(GOLDEN_LOAD_HASH);
    expect(v.stateHashAfter1000Steps, `${name} stateHashAfter1000Steps`).toBe(GOLDEN_1000_STEP_HASH);
    expect(v.matchesGoldenLoadHash, `${name} matchesGoldenLoadHash`).toBe(true);
    expect(v.matchesGolden1000StepHash, `${name} matchesGolden1000StepHash`).toBe(true);
  }
  expect(vc.web.scenePath).toBe(WEB_SCENE);
  expect(vc.original.scenePath).toBe(ORIG_SCENE);
  expect(new Set(vc.runs.map((run) => run.variant))).toEqual(new Set(["web", "original"]));
  for (const run of vc.runs) {
    expect(run.stateHashAtLoad, `run ${run.variant} stateHashAtLoad`).toBe(GOLDEN_LOAD_HASH);
    expect(run.stateHashAfter1000Steps, `run ${run.variant} stateHashAfter1000Steps`).toBe(GOLDEN_1000_STEP_HASH);
  }
}

// ---------------------------------------------------------------------------

describe(`${WEB_RESULTS} describes the shipped web model`, () => {
  it("is a web-variant run of the web scene", () => {
    expect(web.variant).toBe("web");
    expect(web.env.variant).toBe("web");
    expect(web.size.variant).toBe("web");
    expect(web.decision.variant).toBe("web");
    expect(web.env.scenePath).toBe(WEB_SCENE);
    expect(web.speed.scene.path).toBe(WEB_SCENE);
  });

  it("size.model lists exactly the loaded web files: the scene, so101.xml and the 17 .gz meshes on disk", () => {
    const onDisk = [WEB_SCENE, WEB_XML, ...readdirSync(repoPath(WEB_MESH_DIR)).map((f) => `${WEB_MESH_DIR}/${f}`)].sort();
    const listed = web.size.model.map((row) => row.file);
    expect([...listed].sort()).toEqual(onDisk);
    expect(listed.filter((f) => f.startsWith(`${WEB_MESH_DIR}/`))).toHaveLength(17);
    // LICENSE and SOURCE.md ship in assets/so101_web/ but are never loaded, so the bench does not size them.
    expect(listed).not.toContain("assets/so101_web/LICENSE");
    expect(listed).not.toContain("assets/so101_web/SOURCE.md");
    for (const row of web.size.model) {
      expect(row.file, "unused mesh listed").not.toContain(UNUSED_MESH);
      expect(row.key ?? "", "unused mesh key").not.toContain(UNUSED_MESH);
    }
  });

  it("every size.model row matches its file on disk (shipped, wire, decoded bytes, VFS key, triangles)", () => {
    for (const row of web.size.model) {
      expect(existsSync(repoPath(row.file)), `${row.file} exists`).toBe(true);
      const bytes = readBytes(row.file);
      expect(row.shippedBytes, `${row.file} shippedBytes`).toBe(statSync(repoPath(row.file)).size);
      if (row.file.endsWith(".gz")) {
        const decoded = gunzipSync(bytes);
        expect(row.kind, row.file).toBe("mesh");
        expect(row.key, `${row.file} key`).toBe(row.file.slice(0, -".gz".length));
        expect(row.wireBytes, `${row.file} wireBytes (file size)`).toBe(bytes.length);
        expect(row.gzip9, `${row.file} gzip9`).toBeNull();
        expect(row.brotli11, `${row.file} brotli11`).toBeNull();
        expect(row.decodedBytes, `${row.file} decodedBytes`).toBe(decoded.length);
        expect(row.triangles, `${row.file} triangles`).toBe(countTriangles(row.key!, decoded));
      } else {
        expect(row.file, "only .gz meshes and plain .xml are shipped").toMatch(/\.xml$/);
        expect(row.kind, row.file).toBe("xml");
        expect(row.key, `${row.file} key`).toBe(row.file);
        expect(row.wireBytes, `${row.file} wireBytes (gzip-9)`).toBe(gzip9(bytes));
        expect(row.gzip9, `${row.file} gzip9`).toBe(row.wireBytes);
        expect(row.brotli11, `${row.file} brotli11`).toBe(brotli11(bytes));
        expect(row.decodedBytes, `${row.file} decodedBytes`).toBe(bytes.length);
      }
    }
  });

  it("engine rows, totals and budget equal the live engine gzip-9 and the rows, with verdict GO", () => {
    checkEngineTotalsAndBudget(web);
    // Live recomputation of the model wire bytes, independent of the rows.
    const meshWire = readdirSync(repoPath(WEB_MESH_DIR)).reduce((s, f) => s + statSync(repoPath(`${WEB_MESH_DIR}/${f}`)).size, 0);
    const liveModel = gzip9(readBytes(WEB_SCENE)) + gzip9(readBytes(WEB_XML)) + meshWire;
    expect(web.size.totals.modelWireBytes, "totals.modelWireBytes vs live recomputation").toBe(liveModel);
    expect(web.size.totals.engineAndModelWireBytes).toBe(engine.total + liveModel);
    expect(web.size.totals.meshFiles).toBe(17);
    expect(web.size.totals.meshFilesPrecompressed).toBe(17);
    expect(web.size.budget.meetsBudget).toBe(true);
    expect(web.size.budget.meetsGo).toBe(true);
    expect(web.size.budget.verdict).toBe("GO");
    console.log(
      `[benchResults] sim.web.json: engine ${web.size.totals.engineWireBytes} + model ${web.size.totals.modelWireBytes} ` +
        `= ${web.size.totals.engineAndModelWireBytes} B wire (live: ${engine.total} + ${liveModel}), verdict ${web.size.budget.verdict}`,
    );
  });

  it("recorded state hashes are the goldens (timed runs, and load/1,000 steps for both variants)", () => {
    checkHashes(web);
  });
});

describe(`${ORIGINAL_RESULTS} describes the unmodified original model`, () => {
  // gzip-9 of the 17.4 MB of original STL + XML, once: about 0.5 s on the dev laptop.
  let liveGzip9: Map<string, number>;
  beforeAll(() => {
    const t0 = performance.now();
    liveGzip9 = new Map(original.size.model.map((row) => [row.file, gzip9(readBytes(row.file))]));
    console.log(`[benchResults] live gzip-9 of the ${liveGzip9.size} original model files: ${(performance.now() - t0).toFixed(0)} ms`);
  });

  it("is an original-variant run of the original scene", () => {
    expect(original.variant).toBe("original");
    expect(original.env.variant).toBe("original");
    expect(original.size.variant).toBe("original");
    expect(original.decision.variant).toBe("original");
    expect(original.env.scenePath).toBe(ORIG_SCENE);
    expect(original.speed.scene.path).toBe(ORIG_SCENE);
  });

  it("size.model lists the original scene, so101.xml and all 18 STL, each matching its file on disk", () => {
    const onDisk = [ORIG_SCENE, ORIG_XML, ...readdirSync(repoPath(ORIG_MESH_DIR)).map((f) => `${ORIG_MESH_DIR}/${f}`)].sort();
    expect(original.size.model.map((row) => row.file).sort()).toEqual(onDisk);
    expect(original.size.totals.meshFiles).toBe(18);
    expect(original.size.totals.meshFilesPrecompressed).toBe(0);
    for (const row of original.size.model) {
      const size = statSync(repoPath(row.file)).size;
      expect(row.key, `${row.file} key`).toBe(row.file);
      expect(row.shippedBytes, `${row.file} shippedBytes`).toBe(size);
      expect(row.decodedBytes, `${row.file} decodedBytes`).toBe(size);
      expect(row.gzip9, `${row.file} gzip9`).toBe(liveGzip9.get(row.file));
      if (row.file.endsWith(".stl")) {
        expect(row.wireBytes, `${row.file} wireBytes (Pages serves .stl uncompressed)`).toBe(size);
        expect(row.triangles, `${row.file} triangles`).toBe(readBytes(row.file).readUInt32LE(80));
      } else {
        expect(row.file).toMatch(/\.xml$/);
        expect(row.wireBytes, `${row.file} wireBytes (gzip-9)`).toBe(liveGzip9.get(row.file));
      }
    }
  });

  it("totals reproduce task 1 (19,214,171 wire, 8,412,659 gzip-9 of every file, 6,248,202 brotli-11), verdict OVER BUDGET", () => {
    checkEngineTotalsAndBudget(original);
    const t = original.size.totals;
    expect(t.engineAndModelWireBytes).toBe(TASK1_ORIGINAL_WIRE_BYTES);
    expect(t.engineAndModelGzip9IfHostGzippedEveryFile.bytes).toBe(TASK1_ORIGINAL_GZIP9_EVERY_FILE);
    expect(t.brotli11OfNonPrecompressedFiles.bytes).toBe(TASK1_ORIGINAL_BROTLI11);
    expect(t.brotli11OfNonPrecompressedFiles.files).toBe(22);
    // Live: engine gzip-9 + gzip-9 of every original model file.
    const liveEveryFile = engine.total + [...liveGzip9.values()].reduce((s, n) => s + n, 0);
    expect(liveEveryFile, "live gzip-9 of every original file").toBe(TASK1_ORIGINAL_GZIP9_EVERY_FILE);
    expect(original.size.budget.verdict).toBe("OVER BUDGET");
    expect(original.size.budget.meetsBudget).toBe(false);
  });

  it("recorded state hashes are the goldens (timed runs, and load/1,000 steps for both variants)", () => {
    checkHashes(original);
  });

  it("both runs measured the same engine rows", () => {
    expect(original.size.engine).toEqual(web.size.engine);
  });
});

describe("bench results: WASM heap (compared, never gated on a byte value)", () => {
  it("memory figures exist and the web model needs less heap than the original", () => {
    for (const [name, r] of [["web", web], ["original", original]] as const) {
      expect(r.memory.heapAfterFirstSceneLoad, `${name} heapAfterFirstSceneLoad`).toBeGreaterThan(0);
      expect(r.memory.loadCycles.afterCycle100, `${name} loadCycles.afterCycle100`).toBeGreaterThan(0);
      const vc = r.variantComparison;
      expect(vc.web.peakHeapBytes.max, `${name}.json variantComparison peak heap`).toBeLessThan(vc.original.peakHeapBytes.min);
      expect(vc.web.heapAfterFirstLoadBytes.max).toBeLessThan(vc.original.heapAfterFirstLoadBytes.min);
    }
    expect(web.memory.heapAfterFirstSceneLoad).toBeLessThan(original.memory.heapAfterFirstSceneLoad);
    expect(web.memory.loadCycles.afterCycle100).toBeLessThan(original.memory.loadCycles.afterCycle100);
  });
});
