/**
 * Spike task 1 benchmark: is the official MuJoCo WebAssembly build
 * (@mujoco/mujoco, single-threaded) small and fast enough, and does it free
 * its memory? Measures, against the design doc's budgets:
 *   - size:   engine (.js glue, .wasm) and model files, raw / gzip-9 / brotli-11,
 *             against "First load, compressed: under 5 MB";
 *   - speed:  mj_step on the SO-101 + table + block spike scene, projected to
 *             "Evaluating 20 rollouts: under 10 seconds" (physics only);
 *   - memory: WebAssembly heap over 100 load/step/delete and reset/step cycles
 *             (the ".delete() memory leaks" risk);
 *   - relaxedSimd: whether mujoco.wasm uses relaxed-SIMD opcodes (a
 *             cross-engine determinism risk).
 *
 * Usage: npm run bench:sim              report only (one JSON object on stdout)
 *        npm run bench:sim -- --check   exit 1 if the projected 20-rollout
 *                                       physics time exceeds the 5 s GO
 *                                       threshold by more than 20%
 * Progress goes to stderr. Any error: message on stderr, exit 2.
 *
 * Wall-clock timing lives here, outside src/, on purpose: the simulation code
 * never reads the clock.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { loadMujoco, loadSpikeScene, wasmHeapBytes, type SpikeScene } from "../src/sim/index.js";
import { readSpikeSceneFiles } from "../src/sim/nodeAssets.js";

// Thresholds fixed in the CTO brief before measuring. Do not tune.
const FIRST_LOAD_BUDGET_BYTES = 5_000_000;
const SIZE_GO_BYTES = 4_000_000;
const ROLLOUTS = 20;
const SIM_SECONDS_EACH = 10;
const ROLLOUT_BUDGET_S = 10;
const SPEED_GO_S = 5;
const TOLERANCE = 1.2;
const MEMORY_GROWTH_LIMIT_BYTES = 1_000_000;

const WARMUP_STEPS = 1_000;
const TIMED_RUNS = 5;
const STEPS_PER_RUN = 10_000;
const MEMORY_CYCLES = 100;
const STEPS_PER_CYCLE = 500;

/** Engine files the single-threaded build loads (the mt/ build is never shipped or measured). */
const ENGINE_FILES = ["mujoco.js", "mujoco.wasm"] as const;
const MESH_EXT = /\.(stl|obj|msh)$/i;

const progress = (msg: string): void => {
  process.stderr.write(`[bench:sim] ${msg}\n`);
};

// ---------------------------------------------------------------- size

interface SizeRow {
  file: string;
  raw: number;
  gzip9: number;
  brotli11: number;
}

function measureSize(file: string, bytes: Uint8Array): SizeRow {
  const gzip9 = gzipSync(bytes, { level: 9 }).length;
  const brotli11 = brotliCompressSync(bytes, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_GENERIC,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  }).length;
  return { file, raw: bytes.length, gzip9, brotli11 };
}

function sumRows(rows: readonly SizeRow[]): Omit<SizeRow, "file"> {
  let raw = 0;
  let gzip9 = 0;
  let brotli11 = 0;
  for (const r of rows) {
    raw += r.raw;
    gzip9 += r.gzip9;
    brotli11 += r.brotli11;
  }
  return { raw, gzip9, brotli11 };
}

const round = (x: number, digits: number): number => Number(x.toFixed(digits));

/** Triangle count of a binary STL (80-byte header, u32 count, 50 bytes per triangle), or null if not binary STL. */
function stlTriangles(bytes: Uint8Array): number | null {
  if (bytes.length < 84) return null;
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
  return 84 + 50 * n === bytes.length ? n : null;
}

// ---------------------------------------------------------------- relaxed SIMD scan


/** Result of walking every instruction in the code section of a .wasm file. */
interface RelaxedSimdReport {
  checked: boolean;
  relaxedSimdOpcodeCount: number | null;
  simdInstructionCount: number | null;
  functionsScanned: number;
  instructionsScanned: number;
  targetFeatures: string[] | null;
  note: string;
}

class WasmReader {
  pos: number;
  constructor(private readonly b: Uint8Array, pos = 0) {
    this.pos = pos;
  }
  byte(): number {
    if (this.pos >= this.b.length) throw new Error(`unexpected end of binary at ${this.pos}`);
    return this.b[this.pos++]!;
  }
  u32(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 5; i++) {
      const byte = this.byte();
      result += (byte & 0x7f) * scale;
      if (!(byte & 0x80)) return result;
      scale *= 128;
    }
    throw new Error(`u32 LEB128 longer than 5 bytes at ${this.pos}`);
  }
  /** Skips a LEB128 integer of up to `maxBytes` bytes (s32: 5, s33: 5, s64/u64: 10). */
  skipLeb(maxBytes: number): void {
    for (let i = 0; i < maxBytes; i++) if (!(this.byte() & 0x80)) return;
    throw new Error(`LEB128 longer than ${maxBytes} bytes at ${this.pos}`);
  }
  skip(n: number): void {
    if (this.pos + n > this.b.length) throw new Error(`unexpected end of binary at ${this.pos}`);
    this.pos += n;
  }
  name(): string {
    const n = this.u32();
    const s = new TextDecoder().decode(this.b.subarray(this.pos, this.pos + n));
    this.skip(n);
    return s;
  }
}

/** Value types that encode as a single byte: i32 i64 f32 f64 v128 funcref externref, and the GC/EH abbreviations. */
const ONE_BYTE_VALTYPES = new Set([0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f, 0x6e, 0x6d, 0x6c, 0x6b, 0x6a, 0x69, 0x71, 0x72, 0x73, 0x74]);

function skipValType(r: WasmReader): void {
  const t = r.byte();
  if (ONE_BYTE_VALTYPES.has(t)) return;
  if (t === 0x63 || t === 0x64) {
    r.skipLeb(5); // (ref null? heaptype), heaptype is s33
    return;
  }
  throw new Error(`unknown value type 0x${t.toString(16)} at ${r.pos - 1}`);
}

function skipBlockType(r: WasmReader): void {
  // 0x40 (empty), a value type, or an s33 type index (non-negative, so its first byte is < 0x40 or has the continuation bit).
  const t = r.byte();
  if (t === 0x40) return;
  r.pos--;
  if (ONE_BYTE_VALTYPES.has(t) || t === 0x63 || t === 0x64) {
    skipValType(r);
    return;
  }
  r.skipLeb(5);
}

/** memarg: align (u32; bit 6 set means an explicit memory index follows, multi-memory) and offset (u64). */
function skipMemarg(r: WasmReader): void {
  const align = r.u32();
  if (align & 0x40) r.u32();
  r.skipLeb(10);
}

const RELAXED_SIMD_FIRST = 0x100;
const RELAXED_SIMD_LAST = 0x113;

interface WalkCounts {
  simd: number;
  relaxed: number;
  instructions: number;
}

/**
 * Decodes one function body's instruction stream, [r.pos, end). Throws on any
 * opcode it does not know, so a wrong guess can never be silently counted.
 * Also checks structure: block nesting must close exactly at the final `end`.
 */
function walkBody(r: WasmReader, end: number, c: WalkCounts): void {
  let depth = 0; // open blocks; the function's own frame closes with the last `end` (depth -> -1)
  while (r.pos < end) {
    const at = r.pos;
    const op = r.byte();
    c.instructions++;
    switch (op) {
      case 0x00: case 0x01: case 0x0f: case 0x1a: case 0x1b: case 0x0a: case 0xd1: case 0xd3: case 0xd5:
        break; // unreachable nop return drop select throw_ref ref.is_null ref.as_non_null ref.eq
      case 0x02: case 0x03: case 0x04: case 0x06: // block loop if try(legacy)
        skipBlockType(r);
        depth++;
        break;
      case 0x05: case 0x19: // else, catch_all
        break;
      case 0x07: case 0x08: // catch tag, throw tag
        r.u32();
        break;
      case 0x09: case 0x0c: case 0x0d: case 0xd4: case 0xd6: // rethrow br br_if br_on_null br_on_non_null
        r.u32();
        break;
      case 0x18: // delegate label (closes a try)
        r.u32();
        depth--;
        break;
      case 0x0b: // end
        depth--;
        if (depth < 0 && r.pos !== end) throw new Error(`function frame closed early at ${at}`);
        break;
      case 0x0e: { // br_table
        const n = r.u32();
        for (let i = 0; i <= n; i++) r.u32();
        break;
      }
      case 0x10: case 0x12: case 0x14: case 0x15: case 0xd2: // call return_call call_ref return_call_ref ref.func
        r.u32();
        break;
      case 0x11: case 0x13: // call_indirect return_call_indirect: typeidx tableidx
        r.u32();
        r.u32();
        break;
      case 0x1c: { // select t*
        const n = r.u32();
        for (let i = 0; i < n; i++) skipValType(r);
        break;
      }
      case 0x1f: { // try_table blocktype vec(catch)
        skipBlockType(r);
        const n = r.u32();
        for (let i = 0; i < n; i++) {
          const kind = r.byte();
          if (kind === 0x00 || kind === 0x01) r.u32(); // tag
          else if (kind !== 0x02 && kind !== 0x03) throw new Error(`unknown try_table catch kind ${kind} at ${at}`);
          r.u32(); // label
        }
        depth++;
        break;
      }
      case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26:
        r.u32(); // local.* global.* table.get table.set
        break;
      case 0x3f: case 0x40: // memory.size memory.grow
        r.u32();
        break;
      case 0x41: r.skipLeb(5); break; // i32.const
      case 0x42: r.skipLeb(10); break; // i64.const
      case 0x43: r.skip(4); break; // f32.const
      case 0x44: r.skip(8); break; // f64.const
      case 0xd0: r.skipLeb(5); break; // ref.null heaptype
      case 0xfc: walkFC(r, at); break;
      case 0xfd: walkFD(r, at, c); break;
      case 0xfe: walkFE(r, at); break;
      default:
        if (op >= 0x28 && op <= 0x3e) skipMemarg(r); // loads and stores
        else if (op >= 0x45 && op <= 0xc4) { /* numeric and sign-extension: no immediates */ }
        else throw new Error(`unknown opcode 0x${op.toString(16)} at ${at}`);
    }
  }
  if (r.pos !== end) throw new Error(`instruction stream overran body end ${end}`);
  if (depth !== -1) throw new Error(`unbalanced blocks in body ending at ${end} (depth ${depth})`);
}

function walkFC(r: WasmReader, at: number): void {
  const sub = r.u32();
  if (sub <= 7) return; // trunc_sat
  switch (sub) {
    case 8: r.u32(); r.u32(); return; // memory.init data mem
    case 9: r.u32(); return; // data.drop
    case 10: r.u32(); r.u32(); return; // memory.copy
    case 11: r.u32(); return; // memory.fill
    case 12: r.u32(); r.u32(); return; // table.init
    case 13: r.u32(); return; // elem.drop
    case 14: r.u32(); r.u32(); return; // table.copy
    case 15: case 16: case 17: r.u32(); return; // table.grow size fill
    default: throw new Error(`unknown 0xFC sub-opcode ${sub} at ${at}`);
  }
}

function walkFD(r: WasmReader, at: number, c: WalkCounts): void {
  const sub = r.u32();
  c.simd++;
  if (sub <= 0x0b || sub === 0x5c || sub === 0x5d) skipMemarg(r); // v128 loads/stores, load_zero
  else if (sub === 0x0c || sub === 0x0d) r.skip(16); // v128.const, i8x16.shuffle
  else if (sub >= 0x15 && sub <= 0x22) r.skip(1); // extract/replace lane
  else if (sub >= 0x54 && sub <= 0x5b) { skipMemarg(r); r.skip(1); } // load/store lane
  else if (sub <= 0xff) { /* other SIMD ops: no immediates */ }
  else if (sub >= RELAXED_SIMD_FIRST && sub <= RELAXED_SIMD_LAST) c.relaxed++; // relaxed SIMD: no immediates
  else throw new Error(`unknown 0xFD sub-opcode 0x${sub.toString(16)} at ${at}`);
}

function walkFE(r: WasmReader, at: number): void {
  const sub = r.u32();
  if (sub === 0x03) { r.byte(); return; } // atomic.fence 0x00
  if (sub <= 0x02 || (sub >= 0x10 && sub <= 0x4e)) { skipMemarg(r); return; }
  throw new Error(`unknown 0xFE sub-opcode 0x${sub.toString(16)} at ${at}`);
}

/**
 * Walks the code section of a WebAssembly binary instruction by instruction
 * and counts SIMD (0xFD-prefixed) and relaxed-SIMD (0xFD 0x100..0x113)
 * instructions. A plain byte search for 0xFD would be wrong: 0xFD also occurs
 * inside immediates (constants, offsets, indices).
 */
function scanRelaxedSimd(wasm: Uint8Array): RelaxedSimdReport {
  let functionsScanned = 0;
  let targetFeatures: string[] | null = null;
  const c: WalkCounts = { simd: 0, relaxed: 0, instructions: 0 };
  try {
    const r = new WasmReader(wasm);
    const magic = [r.byte(), r.byte(), r.byte(), r.byte()];
    if (magic.join() !== "0,97,115,109") throw new Error("bad magic (not \\0asm)");
    const version = r.byte() | (r.byte() << 8) | (r.byte() << 16) | (r.byte() << 24);
    if (version !== 1) throw new Error(`unsupported binary version ${version}`);
    let sawCode = false;
    while (r.pos < wasm.length) {
      const id = r.byte();
      const size = r.u32();
      const start = r.pos;
      const sectionEnd = start + size;
      if (sectionEnd > wasm.length) throw new Error(`section ${id} overruns the file`);
      if (id === 0) {
        const name = r.name();
        if (name === "target_features") {
          targetFeatures = [];
          const n = r.u32();
          for (let i = 0; i < n; i++) targetFeatures.push(String.fromCharCode(r.byte()) + r.name());
        }
      } else if (id === 10) {
        sawCode = true;
        const count = r.u32();
        for (let i = 0; i < count; i++) {
          const bodySize = r.u32();
          const bodyEnd = r.pos + bodySize;
          const groups = r.u32();
          for (let g = 0; g < groups; g++) {
            r.u32();
            skipValType(r);
          }
          walkBody(r, bodyEnd, c);
          functionsScanned++;
        }
        if (r.pos !== sectionEnd) throw new Error("code section length mismatch");
      }
      r.pos = sectionEnd;
    }
    if (!sawCode) throw new Error("no code section found");
  } catch (e) {
    return {
      checked: false,
      relaxedSimdOpcodeCount: null,
      simdInstructionCount: null,
      functionsScanned,
      instructionsScanned: c.instructions,
      targetFeatures,
      note: `not checked: ${(e as Error).message}`,
    };
  }
  return {
    checked: true,
    relaxedSimdOpcodeCount: c.relaxed,
    simdInstructionCount: c.simd,
    functionsScanned,
    instructionsScanned: c.instructions,
    targetFeatures,
    note:
      "Decoded every instruction of every function body in the code section (section id 10) with a full opcode walker " +
      "(MVP, sign-ext, non-trapping float, bulk memory, reference types, SIMD, relaxed SIMD, threads, exceptions, tail calls); " +
      "each body must end exactly at its declared size with balanced blocks. Relaxed SIMD = 0xFD sub-opcodes 0x100-0x113.",
  };
}


// ---------------------------------------------------------------- main

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function sizeVerdict(brotliTotal: number): "GO" | "CONDITIONAL GO" | "OVER BUDGET" {
  if (brotliTotal <= SIZE_GO_BYTES) return "GO";
  if (brotliTotal <= FIRST_LOAD_BUDGET_BYTES) return "CONDITIONAL GO";
  return "OVER BUDGET";
}

function speedVerdict(physicsSeconds: number): "GO" | "CONDITIONAL GO" | "NO-GO candidate" {
  if (physicsSeconds <= SPEED_GO_S) return "GO";
  if (physicsSeconds <= ROLLOUT_BUDGET_S) return "CONDITIONAL GO";
  return "NO-GO candidate";
}

async function main(): Promise<number> {
  const check = process.argv.includes("--check");
  const req = createRequire(import.meta.url);
  const engineDir = dirname(req.resolve("@mujoco/mujoco"));
  const mujocoPkg = JSON.parse(readFileSync(join(engineDir, "package.json"), "utf8")) as { version: string };

  const env = {
    node: process.version,
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    date: new Date().toISOString(),
    mujocoVersion: mujocoPkg.version,
  };

  // ---- size
  progress("size: compressing engine and model files (brotli-11 takes a while)");
  const files = readSpikeSceneFiles(); // read once; reused by every load below
  const engine = ENGINE_FILES.map((f) => measureSize(f, readFileSync(join(engineDir, f))));
  const modelKeys = [...files.keys()].sort();
  const model = modelKeys.map((k) => measureSize(k, files.get(k)!));
  const meshes = model.filter((r) => MESH_EXT.test(r.file));
  const engineTotal = sumRows(engine);
  const modelTotal = sumRows(model);
  let triangles: number | null = 0;
  for (const r of meshes) {
    const t = stlTriangles(files.get(r.file)!);
    triangles = t === null || triangles === null ? null : triangles + t;
  }
  const meshesOnly = { files: meshes.length, ...sumRows(meshes), binaryStlTriangles: triangles };
  const engineAndModel = sumRows([...engine, ...model]);
  const nonMeshBrotli = engineAndModel.brotli11 - meshesOnly.brotli11;
  const meshAllowedForGo = SIZE_GO_BYTES - nonMeshBrotli;
  const meshAllowedForBudget = FIRST_LOAD_BUDGET_BYTES - nonMeshBrotli;
  const size = {
    units: "bytes; MB below means decimal megabytes (1 MB = 1,000,000 bytes)",
    engine,
    model,
    meshesOnly,
    totals: { engine: engineTotal, model: modelTotal, engineAndModel },
    budget: {
      firstLoadBudgetBytes: FIRST_LOAD_BUDGET_BYTES,
      goThresholdBytes: SIZE_GO_BYTES,
      measuredBrotliBytes: engineAndModel.brotli11,
      measuredBrotliMB: round(engineAndModel.brotli11 / 1e6, 3),
      meshShareOfBrotliTotal: round(meshesOnly.brotli11 / engineAndModel.brotli11, 4),
      engineShareOfBrotliTotal: round(engineTotal.brotli11 / engineAndModel.brotli11, 4),
      // Arithmetic for the mesh-simplification question: how small the meshes'
      // brotli size must get, all other files unchanged, to meet each threshold.
      meshBrotliAllowedForGo: meshAllowedForGo,
      meshBrotliAllowedForBudget: meshAllowedForBudget,
      meshReductionNeededForGo: round(Math.max(0, 1 - meshAllowedForGo / meshesOnly.brotli11), 4),
      meshReductionNeededForBudget: round(Math.max(0, 1 - meshAllowedForBudget / meshesOnly.brotli11), 4),
      verdict: sizeVerdict(engineAndModel.brotli11),
    },
  };

  // ---- relaxed SIMD
  progress("relaxedSimd: walking the mujoco.wasm code section");
  const relaxedSimd = scanRelaxedSimd(readFileSync(join(engineDir, "mujoco.wasm")));

  // ---- engine load
  progress("loading the MuJoCo module");
  let t0 = performance.now();
  const mj = await loadMujoco();
  const loadMujocoMs = performance.now() - t0;
  const afterLoadMujoco = wasmHeapBytes(mj);

  // ---- speed (and reset cycles on the same scene)
  progress("speed: loading the spike scene");
  t0 = performance.now();
  const scene: SpikeScene = loadSpikeScene(mj, files);
  const firstLoadMs = performance.now() - t0;
  const heapAfterFirstSceneLoad = wasmHeapBytes(mj);
  let speed;
  let resetCycles;
  try {
    const { timestep, nq, nv, nu, nbody } = scene;
    // Idle hold pose: all-zero ctrl (position actuators hold joint angle 0).
    const ctrl = new Float64Array(nu);
    scene.setCtrl(ctrl);
    const blockZAtLoad = scene.blockPosition()[2]!;
    scene.step(WARMUP_STEPS);
    const blockZStart = scene.blockPosition()[2]!;
    const perRunMs: number[] = [];
    for (let i = 0; i < TIMED_RUNS; i++) {
      progress(`speed: timed run ${i + 1}/${TIMED_RUNS}`);
      const t = performance.now();
      scene.step(STEPS_PER_RUN);
      perRunMs.push(performance.now() - t);
    }
    const blockZEnd = scene.blockPosition()[2]!;
    const stateHashAfterTimedRuns = scene.stateHash();
    const perRunUsPerStep = perRunMs.map((ms) => (ms * 1000) / STEPS_PER_RUN);
    const medianUs = median(perRunUsPerStep);
    const minUs = Math.min(...perRunUsPerStep);
    const stepsTotal = Math.round(SIM_SECONDS_EACH / timestep) * ROLLOUTS;
    const physicsSecondsAtMedian = (stepsTotal * medianUs) / 1e6;
    const physicsSecondsAtMin = (stepsTotal * minUs) / 1e6;
    speed = {
      scene: { timestep, nq, nv, nu, nbody },
      ctrlPose: "all zeros (idle hold pose), set once, never reset between runs",
      warmupSteps: WARMUP_STEPS,
      runs: TIMED_RUNS,
      stepsPerRun: STEPS_PER_RUN,
      perRunUsPerStep: perRunUsPerStep.map((x) => round(x, 3)),
      medianUsPerStep: round(medianUs, 3),
      minUsPerStep: round(minUs, 3),
      stepsPerSecond: Math.round(1e6 / medianUs),
      realTimeFactor: round((timestep * STEPS_PER_RUN) / ((medianUs * STEPS_PER_RUN) / 1e6), 2),
      blockZAtLoad: round(blockZAtLoad, 6),
      blockZStart: round(blockZStart, 6),
      blockZEnd: round(blockZEnd, 6),
      simulatedSecondsBeforeBlockZEnd: round((WARMUP_STEPS + TIMED_RUNS * STEPS_PER_RUN) * timestep, 3),
      stateHashAfterTimedRuns,
      projection: {
        rollouts: ROLLOUTS,
        simSecondsEach: SIM_SECONDS_EACH,
        stepsTotal,
        physicsSecondsAtMedian: round(physicsSecondsAtMedian, 3),
        physicsSecondsAtMin: round(physicsSecondsAtMin, 3),
        budgetSeconds: ROLLOUT_BUDGET_S,
        goThresholdSeconds: SPEED_GO_S,
        verdict: speedVerdict(physicsSecondsAtMedian),
      },
      load: {
        loadMujocoMs: round(loadMujocoMs, 1),
        firstLoadMs: round(firstLoadMs, 1),
        meanLoadMsOverMemoryCycles: 0,
        // Additive fields (filled in after the memory cycles). The first load
        // writes every file into a fresh VFS, so MuJoCo compiles all meshes
        // ("cold"). loadSpikeScene skips files whose VFS bytes are unchanged,
        // so every load in the memory cycles reuses MuJoCo's mesh cache ("warm").
        coldFirstLoadMs: round(firstLoadMs, 1),
        warmReloadMeanMs: 0,
        warmReloadMedianMs: 0,
        warmReloadMinMs: 0,
        warmReloadMaxMs: 0,
        warmReloads: 0,
        note:
          "coldFirstLoadMs = firstLoadMs (files written to a fresh VFS, all meshes compiled). " +
          "warmReload* = loadSpikeScene time over the memory load/step/delete cycles, where the VFS files are " +
          "already present and unchanged, so MuJoCo's per-file mesh cache is reused; " +
          "meanLoadMsOverMemoryCycles equals warmReloadMeanMs.",
      },
    };

    progress(`memory: ${MEMORY_CYCLES} reset/step cycles on one scene`);
    let afterReset10 = 0;
    t0 = performance.now();
    for (let i = 1; i <= MEMORY_CYCLES; i++) {
      scene.reset();
      scene.step(STEPS_PER_CYCLE);
      if (i === 10) afterReset10 = wasmHeapBytes(mj);
    }
    const resetWallMs = performance.now() - t0;
    const afterReset100 = wasmHeapBytes(mj);
    resetCycles = {
      afterReset10,
      afterReset100,
      growth10to100: afterReset100 - afterReset10,
      meanCycleMs: round(resetWallMs / MEMORY_CYCLES, 2),
    };
  } finally {
    scene.delete();
  }

  // ---- memory: load / step / delete cycles
  progress(`memory: ${MEMORY_CYCLES} load/step/delete cycles (warm reloads reuse the mesh cache; tens of ms each)`);
  const heapBeforeLoadCycles = wasmHeapBytes(mj);
  let afterCycle10 = 0;
  let loadMsSum = 0;
  const loadMsPerCycle: number[] = [];
  t0 = performance.now();
  for (let i = 1; i <= MEMORY_CYCLES; i++) {
    const tl = performance.now();
    const s = loadSpikeScene(mj, files);
    const loadMs = performance.now() - tl;
    loadMsSum += loadMs;
    loadMsPerCycle.push(loadMs);
    try {
      s.step(STEPS_PER_CYCLE);
    } finally {
      s.delete();
    }
    if (i === 10) afterCycle10 = wasmHeapBytes(mj);
    if (i % 10 === 0) progress(`memory: load cycle ${i}/${MEMORY_CYCLES}`);
  }
  const cyclesWallMs = performance.now() - t0;
  const afterCycle100 = wasmHeapBytes(mj);
  const loadGrowth = afterCycle100 - afterCycle10;
  speed.load.meanLoadMsOverMemoryCycles = round(loadMsSum / MEMORY_CYCLES, 1);
  speed.load.warmReloadMeanMs = speed.load.meanLoadMsOverMemoryCycles;
  speed.load.warmReloadMedianMs = round(median(loadMsPerCycle), 1);
  speed.load.warmReloadMinMs = round(Math.min(...loadMsPerCycle), 1);
  speed.load.warmReloadMaxMs = round(Math.max(...loadMsPerCycle), 1);
  speed.load.warmReloads = loadMsPerCycle.length;

  const memory = {
    units: "bytes of WebAssembly linear memory (wasmHeapBytes)",
    afterLoadMujoco,
    heapAfterFirstSceneLoad,
    resetCycles: { cycles: MEMORY_CYCLES, stepsPerCycle: STEPS_PER_CYCLE, ...resetCycles },
    loadCycles: {
      cycles: MEMORY_CYCLES,
      stepsPerCycle: STEPS_PER_CYCLE,
      heapBeforeLoadCycles,
      afterCycle10,
      afterCycle100,
      growth10to100: loadGrowth,
      meanCycleMs: round(cyclesWallMs / MEMORY_CYCLES, 1),
      totalWallSeconds: round(cyclesWallMs / 1000, 1),
    },
    growthLimitBytes: MEMORY_GROWTH_LIMIT_BYTES,
    // Both cycle kinds must stay within the limit (the brief's rule names the
    // load/step/delete cycles; reset/step growth would be a leak too).
    verdict:
      loadGrowth <= MEMORY_GROWTH_LIMIT_BYTES && resetCycles.growth10to100 <= MEMORY_GROWTH_LIMIT_BYTES ? "PASS" : "FAIL",
  };

  const decision = {
    size: size.budget.verdict,
    speed: speed.projection.verdict,
    memory: memory.verdict,
    browser: "not measured (spike task 4)",
  };

  console.log(JSON.stringify({ env, size, speed, memory, relaxedSimd, decision }, null, 2));

  const limit = SPEED_GO_S * TOLERANCE;
  if (check && speed.projection.physicsSecondsAtMedian > limit) {
    console.error(
      `FAIL: projected 20-rollout physics time ${speed.projection.physicsSecondsAtMedian} s exceeds the ${SPEED_GO_S} s GO threshold by more than 20% (${limit} s)`,
    );
    return 1;
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 2;
  },
);
