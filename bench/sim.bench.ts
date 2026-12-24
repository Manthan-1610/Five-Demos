/**
 * Spike task 1 benchmark: is the official MuJoCo WebAssembly build
 * (@mujoco/mujoco, single-threaded) small and fast enough, and does it free
 * its memory? Updated for the mesh-shrinking task: the derived "web" variant
 * of the SO-101 model (assets/so101_web/, every mesh a pre-gzipped .gz) is the
 * default; the vendored original (assets/so101/) is selectable. Measures,
 * against the design doc's budgets:
 *   - size:   the files actually shipped for the variant. The primary metric
 *             is WIRE bytes as GitHub Pages would serve them: gzip-9 for .js,
 *             .wasm and .xml (Pages gzips those), the file size for
 *             pre-compressed .gz files (expected to be served as-is; not
 *             measured on a live deploy), and the file size for anything
 *             else (Pages serves .stl uncompressed). Engine + model
 *             wire bytes are compared with "First load, compressed: under
 *             5 MB" (5,000,000 B) and the 4,000,000 B GO line. Also reported:
 *             raw shipped and decoded sizes, brotli-11 of the files that are
 *             not pre-compressed (reference only: Pages never serves brotli),
 *             and mesh triangle counts;
 *   - speed:  mj_step on the SO-101 + table + block spike scene, projected to
 *             "Evaluating 20 rollouts: under 10 seconds" (physics only);
 *   - memory: WebAssembly heap over 100 load/step/delete and reset/step cycles
 *             (the ".delete() memory leaks" risk);
 *   - relaxedSimd: whether mujoco.wasm uses relaxed-SIMD opcodes (a
 *             cross-engine determinism risk);
 *   - variantComparison: ALWAYS both variants, each on fresh modules: cold
 *             first scene load, warm reload, heap after the first load and
 *             after 1,000 steps, and the state hashes (reported, not gated).
 *
 * Usage: npm run bench:sim                        web variant (default), report only
 *        npm run bench:sim -- --original          size, speed and memory on the
 *                                                 original variant instead
 *        npm run bench:sim -- --check             exit 1 if the projected 20-rollout
 *                                                 physics time exceeds the 5 s GO
 *                                                 threshold by more than 20%, OR if
 *                                                 engine + model wire bytes exceed
 *                                                 5,000,000 B (no tolerance: sizes
 *                                                 are deterministic)
 *        npm run bench:sim -- --check-size        the size gate only (exit 1 if engine +
 *                                                 model wire bytes exceed 5,000,000 B);
 *                                                 deterministic, so safe on shared CI
 *                                                 runners whose speed is not calibrated
 *        npm run bench:sim -- --out <file>        also write the same JSON object to <file>
 *                                                 (UTF-8, 2-space indent, trailing newline;
 *                                                 parent directories are created). --out=<file>
 *                                                 works too. Committed results: bench/results/
 *                                                 sim.web.json and sim.original.json
 *        The flags combine (--original --check --out f). One JSON object on stdout.
 * Progress goes to stderr. Unknown flag, --out without a file, or any error:
 * message on stderr, exit 2.
 *
 * Wall-clock timing lives here, outside src/, on purpose: the simulation code
 * never reads the clock.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import {
  SPIKE_SCENE_PATHS,
  loadMujoco,
  loadSpikeScene,
  wasmHeapBytes,
  type SceneVariant,
  type SpikeScene,
} from "../src/sim/index.js";
import { listShippedSceneFiles, readSpikeSceneFiles } from "../src/sim/nodeAssets.js";

// Thresholds fixed in the CTO brief before measuring. Do not tune.
const FIRST_LOAD_BUDGET_BYTES = 5_000_000;
const SIZE_GO_BYTES = 4_000_000;
const MODEL_WIRE_STRETCH_BYTES = 1_200_000;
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

// Variant comparison (reported, not gated).
const COMPARISON_REPS = 3;
const COMPARISON_STEPS = 1_000;
const COMPARISON_WARM_RELOADS = 5;
/** Golden hashes of test/sim/determinism.test.ts (fresh load, ctrl zero). Compared, never gated here. */
const GOLDEN_LOAD_HASH = "5ead5bac00f8a5a2";
const GOLDEN_1000_STEP_HASH = "d6c4008b2c70fca5";

/** Engine files the single-threaded build loads (the mt/ build is never shipped or measured). */
const ENGINE_FILES = ["mujoco.js", "mujoco.wasm"] as const;
/** Mesh formats MuJoCo loads, matched on the decoded VFS key. */
const MESH_EXT = /\.(stl|obj|msh)$/i;
/** File types GitHub Pages serves gzip-compressed. Everything else goes over the wire as-is. */
const HOST_GZIPPED_EXT = /\.(js|wasm|xml)$/i;
const KNOWN_FLAGS = new Set(["--check", "--check-size", "--original"]);

const progress = (msg: string): void => {
  process.stderr.write(`[bench:sim] ${msg}\n`);
};

const round = (x: number, digits: number): number => Number(x.toFixed(digits));

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

// ---------------------------------------------------------------- size

type WireEncoding = "gzip-9 by the host" | "pre-compressed .gz, served as-is" | "none: the host serves it uncompressed";

interface SizeRow {
  /** Engine file name, or the repo-relative on-disk path of a model file. */
  file: string;
  /** VFS key (decoded path) of a model file; null for engine files. */
  key: string | null;
  kind: "engine" | "xml" | "mesh" | "other";
  /** Bytes of the file as shipped (on disk). */
  shippedBytes: number;
  /** Bytes on the wire (the primary size metric); see wireEncoding. */
  wireBytes: number;
  wireEncoding: WireEncoding;
  /** gzip-9 of the shipped bytes; null for pre-compressed .gz files. */
  gzip9: number | null;
  /** brotli-11 of the shipped bytes (reference only); null for pre-compressed .gz files. */
  brotli11: number | null;
  /** Bytes the engine loads (gunzipped for .gz files). */
  decodedBytes: number;
  /** Mesh triangle count, or null if not counted (see triangleSource). */
  triangles: number | null;
  triangleSource: "binary STL header" | "OBJ f lines, fan-triangulated (k-2 per face)" | "MSH header nface" | null;
}

function gzip9(bytes: Uint8Array): number {
  return gzipSync(bytes, { level: 9 }).length;
}

function brotli11(bytes: Uint8Array): number {
  return brotliCompressSync(bytes, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_GENERIC,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  }).length;
}

/** Triangle count of a binary STL (80-byte header, u32 count, 50 bytes per triangle), or null if not binary STL. */
function stlTriangles(bytes: Uint8Array): number | null {
  if (bytes.length < 84) return null;
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
  return 84 + 50 * n === bytes.length ? n : null;
}

/** Triangles of an OBJ: every "f" line with k vertex references counts k - 2 (fan triangulation). */
function objTriangles(bytes: Uint8Array): number | null {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  let triangles = 0;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!/^f\s/.test(t)) continue;
    const refs = t.split(/\s+/).length - 1;
    if (refs < 3) return null;
    triangles += refs - 2;
  }
  return triangles;
}

/** MuJoCo legacy .msh: int32 nvertex, nnormal, ntexcoord, nface, then float/int arrays; null if sizes disagree. */
function mshTriangles(bytes: Uint8Array): number | null {
  if (bytes.length < 16) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [nv, nn, nt, nf] = [v.getInt32(0, true), v.getInt32(4, true), v.getInt32(8, true), v.getInt32(12, true)];
  if (nv < 0 || nn < 0 || nt < 0 || nf < 0) return null;
  return 16 + 12 * nv + 12 * nn + 8 * nt + 12 * nf === bytes.length ? nf : null;
}

function countTriangles(key: string, bytes: Uint8Array): Pick<SizeRow, "triangles" | "triangleSource"> {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "stl") {
    const n = stlTriangles(bytes);
    return n === null ? { triangles: null, triangleSource: null } : { triangles: n, triangleSource: "binary STL header" };
  }
  if (ext === "obj") {
    const n = objTriangles(bytes);
    return n === null
      ? { triangles: null, triangleSource: null }
      : { triangles: n, triangleSource: "OBJ f lines, fan-triangulated (k-2 per face)" };
  }
  if (ext === "msh") {
    const n = mshTriangles(bytes);
    return n === null ? { triangles: null, triangleSource: null } : { triangles: n, triangleSource: "MSH header nface" };
  }
  return { triangles: null, triangleSource: null };
}

function engineRow(file: string, bytes: Uint8Array): SizeRow {
  const gz = gzip9(bytes);
  return {
    file,
    key: null,
    kind: "engine",
    shippedBytes: bytes.length,
    wireBytes: gz,
    wireEncoding: "gzip-9 by the host",
    gzip9: gz,
    brotli11: brotli11(bytes),
    decodedBytes: bytes.length,
    triangles: null,
    triangleSource: null,
  };
}

function modelRow(f: { path: string; key: string; shipped: Uint8Array; decoded: Uint8Array; precompressed: boolean }): SizeRow {
  const isMesh = MESH_EXT.test(f.key);
  const kind: SizeRow["kind"] = isMesh ? "mesh" : /\.xml$/i.test(f.key) ? "xml" : "other";
  const tri = isMesh ? countTriangles(f.key, f.decoded) : { triangles: null, triangleSource: null };
  if (f.precompressed) {
    return {
      file: f.path,
      key: f.key,
      kind,
      shippedBytes: f.shipped.length,
      wireBytes: f.shipped.length,
      wireEncoding: "pre-compressed .gz, served as-is",
      gzip9: null,
      brotli11: null,
      decodedBytes: f.decoded.length,
      ...tri,
    };
  }
  const gz = gzip9(f.shipped);
  const hostGzips = HOST_GZIPPED_EXT.test(f.path);
  return {
    file: f.path,
    key: f.key,
    kind,
    shippedBytes: f.shipped.length,
    wireBytes: hostGzips ? gz : f.shipped.length,
    wireEncoding: hostGzips ? "gzip-9 by the host" : "none: the host serves it uncompressed",
    gzip9: gz,
    brotli11: brotli11(f.shipped),
    decodedBytes: f.decoded.length,
    ...tri,
  };
}

const sum = (rows: readonly SizeRow[], pick: (r: SizeRow) => number): number => rows.reduce((acc, r) => acc + pick(r), 0);

function sizeVerdict(wireTotal: number): "GO" | "CONDITIONAL GO" | "OVER BUDGET" {
  if (wireTotal <= SIZE_GO_BYTES) return "GO";
  if (wireTotal <= FIRST_LOAD_BUDGET_BYTES) return "CONDITIONAL GO";
  return "OVER BUDGET";
}

function measureSize(variant: SceneVariant, engineDir: string) {
  const engine = ENGINE_FILES.map((f) => engineRow(f, readFileSync(join(engineDir, f))));
  const model = listShippedSceneFiles(variant).map(modelRow);
  const meshes = model.filter((r) => r.kind === "mesh");
  const xml = model.filter((r) => r.kind === "xml");
  const notPrecompressed = [...engine, ...model].filter((r) => r.brotli11 !== null);

  const engineWire = sum(engine, (r) => r.wireBytes);
  const modelWire = sum(model, (r) => r.wireBytes);
  const meshWire = sum(meshes, (r) => r.wireBytes);
  const wireTotal = engineWire + modelWire;
  let meshTriangles: number | null = 0;
  for (const r of meshes) meshTriangles = r.triangles === null || meshTriangles === null ? null : meshTriangles + r.triangles;

  return {
    variant,
    units: "bytes; MB below means decimal megabytes (1 MB = 1,000,000 bytes)",
    wireRule:
      "wireBytes = gzip-9 (node:zlib level 9) for .js/.wasm/.xml, which GitHub Pages gzips; the file size for " +
      "pre-compressed .gz files (expected to be served as-is; not measured on a live deploy); the file size for " +
      "any other file (Pages serves .stl uncompressed). Brotli is reference only: Pages never serves brotli.",
    engine,
    model,
    totals: {
      engineWireBytes: engineWire,
      modelWireBytes: modelWire,
      xmlWireBytes: sum(xml, (r) => r.wireBytes),
      meshWireBytes: meshWire,
      engineAndModelWireBytes: wireTotal,
      shippedRawBytes: { engine: sum(engine, (r) => r.shippedBytes), model: sum(model, (r) => r.shippedBytes) },
      meshFiles: meshes.length,
      meshFilesPrecompressed: meshes.filter((r) => r.wireEncoding === "pre-compressed .gz, served as-is").length,
      decodedMeshRawBytes: sum(meshes, (r) => r.decodedBytes),
      meshTriangles,
      brotli11OfNonPrecompressedFiles: {
        files: notPrecompressed.length,
        bytes: sum(notPrecompressed, (r) => r.brotli11 ?? 0),
        note: "reference only: brotli-11 of every engine/model file that is NOT a pre-compressed .gz",
      },
      engineAndModelGzip9IfHostGzippedEveryFile: {
        bytes: sum([...engine, ...model], (r) => r.gzip9 ?? r.wireBytes),
        note:
          "reference only (the task-1 metric): gzip-9 of every file that is not pre-compressed, plus the size of the " +
          ".gz files; differs from engineAndModelWireBytes only when a mesh is shipped uncompressed",
      },
    },
    budget: {
      metric: "engine + model WIRE bytes",
      firstLoadBudgetBytes: FIRST_LOAD_BUDGET_BYTES,
      goThresholdBytes: SIZE_GO_BYTES,
      measuredWireBytes: wireTotal,
      measuredWireMB: round(wireTotal / 1e6, 3),
      meetsBudget: wireTotal <= FIRST_LOAD_BUDGET_BYTES,
      meetsGo: wireTotal <= SIZE_GO_BYTES,
      verdict: sizeVerdict(wireTotal),
      engineWireBytes: engineWire,
      modelWireBytes: modelWire,
      modelWireAllowedForGo: SIZE_GO_BYTES - engineWire,
      modelWireAllowedForBudget: FIRST_LOAD_BUDGET_BYTES - engineWire,
      meshShareOfWireTotal: round(meshWire / wireTotal, 4),
      engineShareOfWireTotal: round(engineWire / wireTotal, 4),
      stretch: {
        modelWireTargetBytes: MODEL_WIRE_STRETCH_BYTES,
        meets: modelWire <= MODEL_WIRE_STRETCH_BYTES,
        note: "stretch goal, not a gate",
      },
    },
  };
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



// ---------------------------------------------------------------- speed and memory (one variant)

function speedVerdict(physicsSeconds: number): "GO" | "CONDITIONAL GO" | "NO-GO candidate" {
  if (physicsSeconds <= SPEED_GO_S) return "GO";
  if (physicsSeconds <= ROLLOUT_BUDGET_S) return "CONDITIONAL GO";
  return "NO-GO candidate";
}

async function measureSpeedAndMemory(variant: SceneVariant) {
  const scenePath = SPIKE_SCENE_PATHS[variant];
  const files = readSpikeSceneFiles(variant); // read once; reused by every load below

  progress("loading the MuJoCo module");
  let t0 = performance.now();
  const mj = await loadMujoco();
  const loadMujocoMs = performance.now() - t0;
  const afterLoadMujoco = wasmHeapBytes(mj);

  // ---- speed (and reset cycles on the same scene)
  progress(`speed: loading the ${variant} spike scene`);
  t0 = performance.now();
  const scene: SpikeScene = loadSpikeScene(mj, files, scenePath);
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
      variant,
      scene: { path: scenePath, timestep, nq, nv, nu, nbody },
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
          "coldFirstLoadMs = firstLoadMs (files written to a fresh VFS, all meshes compiled; the files were read and, " +
          "for the web variant, gunzipped before timing started). " +
          "warmReload* = loadSpikeScene time over the memory load/step/delete cycles, where the VFS files are " +
          "already present and unchanged, so MuJoCo's per-file mesh cache is reused; " +
          "meanLoadMsOverMemoryCycles equals warmReloadMeanMs. See variantComparison for both variants on fresh modules.",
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
    const s = loadSpikeScene(mj, files, scenePath);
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
    variant,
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
  return { speed, memory };
}

// ---------------------------------------------------------------- variant comparison (both variants, fresh modules)

interface ComparisonRun {
  variant: SceneVariant;
  rep: number;
  orderInProcess: number;
  readAndDecodeMs: number;
  heapAfterLoadMujoco: number;
  coldFirstLoadMs: number;
  heapAfterFirstLoad: number;
  stateHashAtLoad: string;
  stateHashAfter1000Steps: string;
  heapAfterSteps: number;
  warmReloadMs: number[];
  peakHeapBytes: number;
}

async function comparisonRun(variant: SceneVariant, rep: number, orderInProcess: number): Promise<ComparisonRun> {
  const scenePath = SPIKE_SCENE_PATHS[variant];
  let t0 = performance.now();
  const files = readSpikeSceneFiles(variant);
  const readAndDecodeMs = performance.now() - t0;
  const mj = await loadMujoco();
  const heapAfterLoadMujoco = wasmHeapBytes(mj);

  t0 = performance.now();
  const scene = loadSpikeScene(mj, files, scenePath);
  const coldFirstLoadMs = performance.now() - t0;
  const heapAfterFirstLoad = wasmHeapBytes(mj);
  let stateHashAtLoad: string;
  let stateHashAfter1000Steps: string;
  try {
    // Golden protocol (test/sim/determinism.test.ts): fresh load, no setCtrl.
    stateHashAtLoad = scene.stateHash();
    scene.step(COMPARISON_STEPS);
    stateHashAfter1000Steps = scene.stateHash();
  } finally {
    scene.delete();
  }
  const heapAfterSteps = wasmHeapBytes(mj);

  const warmReloadMs: number[] = [];
  for (let i = 0; i < COMPARISON_WARM_RELOADS; i++) {
    const t = performance.now();
    const s = loadSpikeScene(mj, files, scenePath);
    warmReloadMs.push(round(performance.now() - t, 1));
    s.delete();
  }
  const peakHeapBytes = wasmHeapBytes(mj); // linear memory never shrinks: the current size is the peak
  return {
    variant,
    rep,
    orderInProcess,
    readAndDecodeMs: round(readAndDecodeMs, 1),
    heapAfterLoadMujoco,
    coldFirstLoadMs: round(coldFirstLoadMs, 1),
    heapAfterFirstLoad,
    stateHashAtLoad,
    stateHashAfter1000Steps,
    heapAfterSteps,
    warmReloadMs,
    peakHeapBytes,
  };
}

const stats = (xs: readonly number[]) => ({
  min: round(Math.min(...xs), 1),
  median: round(median(xs), 1),
  max: round(Math.max(...xs), 1),
});

async function compareVariants() {
  // Alternate the order per repetition (web first, then original first, ...)
  // so neither variant always runs on a "warmer" process.
  const plan: SceneVariant[] = [];
  const pair: readonly SceneVariant[] = ["web", "original"];
  for (let rep = 0; rep < COMPARISON_REPS; rep++) plan.push(...(rep % 2 === 0 ? pair : [...pair].reverse()));
  const runs: ComparisonRun[] = [];
  const repOf: Record<SceneVariant, number> = { web: 0, original: 0 };
  for (let i = 0; i < plan.length; i++) {
    const variant = plan[i]!;
    repOf[variant] += 1;
    progress(`variantComparison: fresh module ${i + 1}/${plan.length} (${variant}, rep ${repOf[variant]})`);
    runs.push(await comparisonRun(variant, repOf[variant], i + 1));
  }
  const summarize = (variant: SceneVariant) => {
    const rs = runs.filter((r) => r.variant === variant);
    const loadHashes = [...new Set(rs.map((r) => r.stateHashAtLoad))];
    const stepHashes = [...new Set(rs.map((r) => r.stateHashAfter1000Steps))];
    return {
      scenePath: SPIKE_SCENE_PATHS[variant],
      freshModules: rs.length,
      coldFirstLoadMs: stats(rs.map((r) => r.coldFirstLoadMs)),
      warmReloadMs: stats(rs.flatMap((r) => r.warmReloadMs)),
      readAndDecodeMs: stats(rs.map((r) => r.readAndDecodeMs)),
      heapAfterFirstLoadBytes: { min: Math.min(...rs.map((r) => r.heapAfterFirstLoad)), max: Math.max(...rs.map((r) => r.heapAfterFirstLoad)) },
      peakHeapBytes: { min: Math.min(...rs.map((r) => r.peakHeapBytes)), max: Math.max(...rs.map((r) => r.peakHeapBytes)) },
      stateHashAtLoad: loadHashes.length === 1 ? loadHashes[0]! : loadHashes,
      stateHashAfter1000Steps: stepHashes.length === 1 ? stepHashes[0]! : stepHashes,
      matchesGoldenLoadHash: rs.every((r) => r.stateHashAtLoad === GOLDEN_LOAD_HASH),
      matchesGolden1000StepHash: rs.every((r) => r.stateHashAfter1000Steps === GOLDEN_1000_STEP_HASH),
    };
  };
  const web = summarize("web");
  const original = summarize("original");
  return {
    gated: false,
    note:
      "Reported, not gated. Each run uses a FRESH module from loadMujoco() in this one Node process: files are read " +
      "(and, for web, gunzipped: readAndDecodeMs) before timing, then coldFirstLoadMs = the first loadSpikeScene " +
      "(all meshes compiled), heapAfterFirstLoad = wasmHeapBytes right after it (linear memory never shrinks, so " +
      `this is the peak through the first load), then ${COMPARISON_STEPS} steps with ctrl zero, then ` +
      `${COMPARISON_WARM_RELOADS} warm reloads (unchanged VFS files, mesh cache reused); peakHeapBytes = heap after ` +
      "all of that. The order of variant loads alternates per repetition; the shared process (JIT warm-up, GC of " +
      "earlier modules, OS file cache) can still bias cold numbers, so min and median are reported. The modules of " +
      "this section run after the speed/memory section's module in the same process.",
    expectedHashes: { atLoad: GOLDEN_LOAD_HASH, after1000Steps: GOLDEN_1000_STEP_HASH },
    reps: COMPARISON_REPS,
    order: plan,
    web,
    original,
    webVsOriginal: {
      coldFirstLoadMedianMsRatio: round(web.coldFirstLoadMs.median / original.coldFirstLoadMs.median, 3),
      heapAfterFirstLoadMaxBytesDelta: web.heapAfterFirstLoadBytes.max - original.heapAfterFirstLoadBytes.max,
      peakHeapMaxBytesDelta: web.peakHeapBytes.max - original.peakHeapBytes.max,
    },
    runs,
  };
}

// ---------------------------------------------------------------- main

/** Parsed command line. parseArgs throws on a bad argument, which main()'s caller turns into exit 2. */
interface ParsedArgs {
  /** Boolean flags, in the order given. */
  flags: string[];
  /** --out target as given (relative to the working directory), or null. */
  outPath: string | null;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags: string[] = [];
  const unknown: string[] = [];
  let outPath: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    let value: string | undefined;
    if (a === "--out") {
      value = argv[i + 1];
      // A following flag is not a file name: "--out --check" is a missing value.
      if (value === undefined || value.startsWith("--")) throw new Error("--out needs a file path: --out <file> or --out=<file>");
      i++;
    } else if (a.startsWith("--out=")) {
      value = a.slice("--out=".length);
      if (value === "") throw new Error("--out needs a file path: --out <file> or --out=<file>");
    } else if (KNOWN_FLAGS.has(a)) {
      flags.push(a);
      continue;
    } else {
      unknown.push(a);
      continue;
    }
    if (outPath !== null) throw new Error("--out given more than once");
    outPath = value;
  }
  if (unknown.length > 0) {
    throw new Error(`unknown argument(s): ${unknown.join(" ")} (known: ${[...KNOWN_FLAGS].join(", ")}, --out <file>)`);
  }
  return { flags, outPath };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const { flags, outPath } = parseArgs(args);
  const check = flags.includes("--check");
  const checkSize = check || flags.includes("--check-size");
  const variant: SceneVariant = flags.includes("--original") ? "original" : "web";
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
    variant,
    scenePath: SPIKE_SCENE_PATHS[variant],
    flags: args,
    // Additive provenance fields, so a committed result file is citable on its own.
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    osVersion: os.version(),
    totalMemoryBytes: os.totalmem(),
    v8: process.versions.v8,
    bench: "bench/sim.bench.ts",
    command: `npm run bench:sim${args.length > 0 ? ` -- ${args.join(" ")}` : ""}`,
    outFile: outPath === null ? null : outPath.replace(/\\/g, "/"),
  };

  // ---- size
  progress(`size: measuring the shipped ${variant} files (brotli-11 takes a while)`);
  const size = measureSize(variant, engineDir);

  // ---- relaxed SIMD
  progress("relaxedSimd: walking the mujoco.wasm code section");
  const relaxedSimd = scanRelaxedSimd(readFileSync(join(engineDir, "mujoco.wasm")));

  // ---- speed and memory (their module goes out of scope before the comparison)
  const { speed, memory } = await measureSpeedAndMemory(variant);

  // ---- both variants on fresh modules
  const variantComparison = await compareVariants();

  const decision = {
    variant,
    size: size.budget.verdict,
    sizeMeetsGo: size.budget.meetsGo,
    speed: speed.projection.verdict,
    memory: memory.verdict,
    browser: "not measured here; see bench/results/browsers.json (npm run bench:browsers)",
  };

  const json = JSON.stringify({ env, variant, size, speed, memory, relaxedSimd, variantComparison, decision }, null, 2);
  console.log(json);
  if (outPath !== null) {
    const target = resolve(outPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, json + "\n", "utf8");
    progress(`wrote ${target}`);
  }

  let code = 0;
  const limit = SPEED_GO_S * TOLERANCE;
  if (check && speed.projection.physicsSecondsAtMedian > limit) {
    console.error(
      `FAIL: projected 20-rollout physics time ${speed.projection.physicsSecondsAtMedian} s exceeds the ${SPEED_GO_S} s GO threshold by more than 20% (${limit} s)`,
    );
    code = 1;
  }
  if (checkSize && size.budget.measuredWireBytes > FIRST_LOAD_BUDGET_BYTES) {
    console.error(
      `FAIL: engine + model wire bytes ${size.budget.measuredWireBytes} B (${variant} variant) exceed the ${FIRST_LOAD_BUDGET_BYTES} B first-load budget`,
    );
    code = 1;
  }
  return code;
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
