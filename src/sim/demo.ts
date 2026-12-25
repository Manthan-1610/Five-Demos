/**
 * Spike task 2: demo layout, the versioned demo file (export / hostile-input
 * import), replay and the src/core Dataset adapter.
 *
 * Deterministic and platform-neutral. parseDemoFile treats its input as
 * untrusted: it never throws, never evaluates anything, never copies parsed
 * objects onto prototypes, and rejects any key it does not know.
 */
import type { Dataset } from "../core/train.js";
import { BLOCK_START_XY, MAX_EE_STEP } from "./control.js";
import {
  CONTROL_HZ,
  DEMO_FILE_FORMAT,
  DEMO_FILE_VERSION,
  MAX_DEMO_FILE_BYTES,
  MAX_DEMOS_PER_FILE,
  MAX_DEMO_TICKS,
  PHYSICS_STEPS_PER_TICK,
  PROTOTYPE_SCENE_PATH,
  type DemoEndReason,
  type PrototypeScene,
} from "./prototypeApi.js";
import { VERTICAL_SCHEMES, type VerticalScheme } from "./vertical.js";

// ---------------------------------------------------------------------------
// Layout (one row per 50 Hz tick).

/**
 * State (Dataset inputs), observed BEFORE the action of the same tick is
 * applied. Positions in metres, world frame, quantised to 1 micrometre.
 */
export const STATE_LAYOUT: readonly string[] = Object.freeze([
  "ee_x", // 0 gripperframe site x
  "ee_y", // 1 gripperframe site y
  "ee_z", // 2 gripperframe site z
  "gripper_closed", // 3 jaws commanded closed (1) or open (0); lags the gripper action during an automatic sequence
  "block_x", // 4 block body x
  "block_y", // 5 block body y
  "block_z", // 6 block body z
  "target_x", // 7 target marker x
  "target_y", // 8 target marker y
]);
export const STATE_SIZE = 9;
export const STATE_GRIPPER_INDEX = 3;

/**
 * Action (Dataset targets), applied at the same tick: commanded end-effector
 * delta in metres (|dx|, |dy| <= MAX_EE_STEP, quantised to 1 micrometre)
 * and the gripper command (0 open, 1 closed; the desired state, not a toggle).
 */
export const ACTION_LAYOUT: readonly string[] = Object.freeze(["dx", "dy", "gripper"]);
export const ACTION_SIZE = 3;
export const GRIPPER_ACTION_INDEX = 2;

/**
 * Smallest standard deviation the input normalizer may use, per state column
 * (Dataset.inputFloors). A column that hardly varies in the demos would
 * otherwise be scaled up enormously when a rollout moves it.
 *
 * ee_z: 1 mm. On the four committed files, cleaned, it spreads only 0.2 to
 * 0.8 mm, but on ticks where the policy would be in control it is up to 3.1 mm
 * from its mean: up to 6.4 units without a floor, 3.1 with this one. It was
 * 10 mm until 2026-12-25, which hid the height from the network and made
 * gripper changes hard to learn; 1 mm was chosen by the fit on the scripted
 * demos, not by rollouts (E30 in docs/known-issues.md). The price: the 34 mm
 * descent (HOVER_Z to GRASP_Z) is 34 units. In hover-auto the scene ignores the
 * policy during it, but not during a dip of the hand while it moves (E26).
 *
 * Other positions: 10 mm, chosen from the geometry. The other hand and block
 * columns spread at least 12.7 mm, so the floor does not touch them. The
 * trade-off is the target, which is constant today: moving it by 3 cm later
 * becomes 3 units on an input the network never learned from.
 *
 * gripper_closed: 0.25, so a rarely seen jaw state is at most 4 units away. At
 * normal shares the spread is about 0.5 and the floor does nothing.
 */
export const STATE_STD_FLOORS: readonly number[] = Object.freeze([0.01, 0.01, 0.001, 0.25, 0.01, 0.01, 0.01, 0.01, 0.01]);

/**
 * The same per action column (Dataset.targetFloors). dx and dy: 0.5 mm, 10% of
 * MAX_EE_STEP. If all demos move along one axis, the other output is constant;
 * without a floor it is scaled by 1 metre, and a tiny network error becomes a
 * large move. Gripper: 0, because a binary output is never normalized.
 */
export const ACTION_STD_FLOORS: readonly number[] = Object.freeze([0.0005, 0.0005, 0]);

export const DEMO_END_REASONS: readonly DemoEndReason[] = Object.freeze(["finish", "success", "cap"]);

/** One recorded demo. actions[k] was applied at tick k; states[k] was observed just before it. */
export interface RecordedDemo {
  readonly actions: readonly (readonly number[])[];
  readonly states: readonly (readonly number[])[];
  /** stateHash() after the last action; replayDemo reproduces it (so far only for demos that start the block at BLOCK_START_XY). */
  readonly finalStateHash: string;
  readonly endReason: DemoEndReason;
}

// ---------------------------------------------------------------------------
// Demo file v1.

/** Largest absolute value accepted in a state row (metres). */
export const STATE_ABS_MAX = 10;

/**
 * Largest accepted demo file, in bytes. Defined in prototypeApi.ts (so the
 * browser main thread can check File.size without importing sim code) and
 * re-exported here under the same name and value.
 */
export { MAX_DEMO_FILE_BYTES };

const ROOT_KEYS: readonly string[] = Object.freeze([
  "format",
  "version",
  "scene",
  "controlHz",
  "physicsStepsPerTick",
  "scheme",
  "stateLayout",
  "actionLayout",
  "demos",
]);
const DEMO_KEYS: readonly string[] = Object.freeze(["actions", "states", "finalStateHash", "endReason"]);

/**
 * Serializes demos as a demo file (format DEMO_FILE_FORMAT, version
 * DEMO_FILE_VERSION). Deterministic: fixed key order, one demo per line,
 * numbers in JavaScript's shortest round-trip form, trailing newline. So
 * parse -> serialize of a file this function wrote is byte-identical.
 */
export function serializeDemoFile(demos: readonly RecordedDemo[], scheme: VerticalScheme): string {
  const head =
    "{" +
    `"format":${JSON.stringify(DEMO_FILE_FORMAT)},` +
    `"version":${JSON.stringify(DEMO_FILE_VERSION)},` +
    `"scene":${JSON.stringify(PROTOTYPE_SCENE_PATH)},` +
    `"controlHz":${JSON.stringify(CONTROL_HZ)},` +
    `"physicsStepsPerTick":${JSON.stringify(PHYSICS_STEPS_PER_TICK)},` +
    `"scheme":${JSON.stringify(scheme)},` +
    `"stateLayout":${JSON.stringify(STATE_LAYOUT)},` +
    `"actionLayout":${JSON.stringify(ACTION_LAYOUT)},` +
    `"demos":[`;
  const parts: string[] = [];
  for (let i = 0; i < demos.length; i++) {
    const d = demos[i]!;
    parts.push(
      "\n{" +
        `"actions":${JSON.stringify(d.actions)},` +
        `"states":${JSON.stringify(d.states)},` +
        `"finalStateHash":${JSON.stringify(d.finalStateHash)},` +
        `"endReason":${JSON.stringify(d.endReason)}` +
        "}",
    );
  }
  return head + parts.join(",") + (demos.length > 0 ? "\n" : "") + "]}\n";
}

export interface ParsedDemoFile {
  readonly ok: true;
  readonly scheme: VerticalScheme;
  readonly demos: RecordedDemo[];
}
export type ParseDemoFileResult = ParsedDemoFile | { readonly ok: false; readonly error: string };

class DemoFileError extends Error {}

function fail(path: string, message: string): never {
  throw new DemoFileError(path === "" ? message : `${path}: ${message}`);
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "string") return v.length <= 40 ? JSON.stringify(v) : "a string";
  if (typeof v === "number") return String(v);
  return typeof v === "object" ? "an object" : typeof v;
}

/** A plain JSON object with exactly the allowed keys (own, enumerable); unknown keys rejected. */
function checkObject(v: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(path, `expected an object, got ${describe(v)}`);
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!allowed.includes(k)) fail(path, `unknown key ${JSON.stringify(k.length <= 40 ? k : k.slice(0, 40) + "...")}`);
  }
  for (let i = 0; i < allowed.length; i++) {
    if (!Object.hasOwn(obj, allowed[i]!)) fail(path, `missing key "${allowed[i]}"`);
  }
  return obj;
}

function field(obj: Record<string, unknown>, key: string): unknown {
  // Only own data properties reach here (checkObject), so this never touches a prototype.
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

function checkEqual(v: unknown, expected: string | number, path: string): void {
  if (v !== expected) fail(path, `expected ${JSON.stringify(expected)}, got ${describe(v)}`);
}

function checkLayout(v: unknown, expected: readonly string[], path: string): void {
  if (!Array.isArray(v) || v.length !== expected.length || v.some((x, i) => x !== expected[i])) {
    fail(path, `expected ${JSON.stringify(expected)}`);
  }
}

function checkNumber(v: unknown, path: string): number {
  if (typeof v !== "number") fail(path, `expected a number, got ${describe(v)}`);
  if (!Number.isFinite(v)) fail(path, "number is not finite");
  return v;
}

function checkRows(
  v: unknown,
  path: string,
  ticks: number,
  width: number,
  checkCell: (x: number, col: number, cellPath: string) => void,
): number[][] {
  if (!Array.isArray(v)) fail(path, `expected an array, got ${describe(v)}`);
  if (v.length !== ticks) fail(path, `expected ${ticks} rows, got ${v.length}`);
  const out: number[][] = new Array<number[]>(ticks);
  for (let r = 0; r < ticks; r++) {
    const row: unknown = v[r];
    const rowPath = `${path}[${r}]`;
    if (!Array.isArray(row)) fail(rowPath, `expected an array, got ${describe(row)}`);
    if (row.length !== width) fail(rowPath, `expected ${width} numbers, got ${row.length}`);
    const copy = new Array<number>(width);
    for (let c = 0; c < width; c++) {
      const cellPath = `${rowPath}[${c}]`;
      const x = checkNumber(row[c], cellPath);
      checkCell(x, c, cellPath);
      copy[c] = x + 0; // -0 -> 0
    }
    out[r] = copy;
  }
  return out;
}

const HASH_RE = /^[0-9a-f]{16}$/;

function parseDemo(v: unknown, path: string): RecordedDemo {
  const obj = checkObject(v, path, DEMO_KEYS);
  const actionsRaw = field(obj, "actions");
  if (!Array.isArray(actionsRaw)) fail(`${path}.actions`, `expected an array, got ${describe(actionsRaw)}`);
  const ticks = actionsRaw.length;
  if (ticks < 1) fail(`${path}.actions`, "a demo needs at least 1 tick");
  if (ticks > MAX_DEMO_TICKS) fail(`${path}.actions`, `${ticks} ticks, more than the limit of ${MAX_DEMO_TICKS}`);
  const actions = checkRows(actionsRaw, `${path}.actions`, ticks, ACTION_SIZE, (x, c, p) => {
    if (c === GRIPPER_ACTION_INDEX) {
      if (x !== 0 && x !== 1) fail(p, `gripper must be 0 or 1, got ${x}`);
    } else if (x > MAX_EE_STEP || x < -MAX_EE_STEP) {
      fail(p, `|${x}| exceeds the per-tick limit ${MAX_EE_STEP} m`);
    }
  });
  const states = checkRows(field(obj, "states"), `${path}.states`, ticks, STATE_SIZE, (x, c, p) => {
    if (c === STATE_GRIPPER_INDEX) {
      if (x !== 0 && x !== 1) fail(p, `gripper_closed must be 0 or 1, got ${x}`);
    } else if (x > STATE_ABS_MAX || x < -STATE_ABS_MAX) {
      fail(p, `|${x}| exceeds ${STATE_ABS_MAX} m`);
    }
  });
  const hash = field(obj, "finalStateHash");
  if (typeof hash !== "string" || !HASH_RE.test(hash)) fail(`${path}.finalStateHash`, "expected 16 lowercase hex digits");
  const reason = field(obj, "endReason");
  if (typeof reason !== "string" || !DEMO_END_REASONS.includes(reason as DemoEndReason)) {
    fail(`${path}.endReason`, `expected one of ${DEMO_END_REASONS.map((r) => `"${r}"`).join(", ")}, got ${describe(reason)}`);
  }
  return { actions, states, finalStateHash: hash, endReason: reason as DemoEndReason };
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= 200 ? t : t.slice(0, 200) + "...";
}

/**
 * Validates untrusted demo-file text. Never throws. On success returns
 * fresh, plain copies of the demos (rows as number arrays). On failure the
 * error is one line and names the path of the first problem, e.g.
 * "demos[2].actions[17][1]: |0.007| exceeds the per-tick limit 0.005 m".
 *
 * Rules: at most MAX_DEMO_FILE_BYTES; JSON; exactly the documented keys at
 * the root and in each demo (unknown keys, including "__proto__" and
 * "constructor", are REJECTED); format, version, scene, controlHz,
 * physicsStepsPerTick, stateLayout and actionLayout equal to this build's
 * values; scheme one of VERTICAL_SCHEMES; 0..MAX_DEMOS_PER_FILE demos;
 * 1..MAX_DEMO_TICKS ticks per demo with states and actions of the same
 * length; every number finite; gripper values exactly 0 or 1; |dx|, |dy| <=
 * MAX_EE_STEP; |state| <= STATE_ABS_MAX; finalStateHash 16 hex digits;
 * endReason one of DEMO_END_REASONS. Replay is NOT checked here (see
 * replayDemo).
 */
export function parseDemoFile(text: unknown): ParseDemoFileResult {
  try {
    if (typeof text !== "string") fail("", `expected text, got ${describe(text)}`);
    if (text.length > MAX_DEMO_FILE_BYTES) fail("", `file is ${text.length} bytes, more than the limit of ${MAX_DEMO_FILE_BYTES}`);
    let root: unknown;
    try {
      root = JSON.parse(text);
    } catch (err) {
      fail("", `not valid JSON (${oneLine(err instanceof Error ? err.message : String(err))})`);
    }
    // format and version first, so a file of another format or version is
    // reported as such rather than by the first key that differs.
    if (typeof root === "object" && root !== null && !Array.isArray(root)) {
      const pre = root as Record<string, unknown>;
      checkEqual(field(pre, "format"), DEMO_FILE_FORMAT, "format");
      checkEqual(field(pre, "version"), DEMO_FILE_VERSION, "version");
    }
    const obj = checkObject(root, "root", ROOT_KEYS);
    checkEqual(field(obj, "scene"), PROTOTYPE_SCENE_PATH, "scene");
    checkEqual(field(obj, "controlHz"), CONTROL_HZ, "controlHz");
    checkEqual(field(obj, "physicsStepsPerTick"), PHYSICS_STEPS_PER_TICK, "physicsStepsPerTick");
    const scheme = field(obj, "scheme");
    if (typeof scheme !== "string" || !VERTICAL_SCHEMES.includes(scheme as VerticalScheme)) {
      fail("scheme", `expected one of ${VERTICAL_SCHEMES.map((s) => `"${s}"`).join(", ")}, got ${describe(scheme)}`);
    }
    checkLayout(field(obj, "stateLayout"), STATE_LAYOUT, "stateLayout");
    checkLayout(field(obj, "actionLayout"), ACTION_LAYOUT, "actionLayout");
    const demosRaw = field(obj, "demos");
    if (!Array.isArray(demosRaw)) fail("demos", `expected an array, got ${describe(demosRaw)}`);
    if (demosRaw.length > MAX_DEMOS_PER_FILE) fail("demos", `${demosRaw.length} demos, more than the limit of ${MAX_DEMOS_PER_FILE}`);
    const demos: RecordedDemo[] = [];
    for (let i = 0; i < demosRaw.length; i++) demos.push(parseDemo(demosRaw[i], `demos[${i}]`));
    return { ok: true, scheme: scheme as VerticalScheme, demos };
  } catch (err) {
    if (err instanceof DemoFileError) return { ok: false, error: oneLine(err.message) };
    // Anything else (e.g. a RangeError from a pathological input) is still reported, never thrown.
    return { ok: false, error: oneLine(`invalid demo file (${err instanceof Error ? err.message : String(err)})`) };
  }
}

// ---------------------------------------------------------------------------
// Replay and Dataset.

/**
 * Resets the scene to keyframe "home", applies the demo's actions one tick
 * each and returns the resulting stateHash(). For a demo recorded on a scene
 * with the same vertical scheme it equals demo.finalStateHash bit for bit.
 * Leaves the scene in the replayed final state.
 *
 * Only demos that start with the block at BLOCK_START_XY can be replayed so
 * far. For any other start in the first state row it throws, before touching
 * the scene. parseDemoFile and importDemos still accept such a demo.
 */
export function replayDemo(scene: PrototypeScene, demo: RecordedDemo): string {
  const first = demo.states[0];
  if (first !== undefined && (first[4] !== BLOCK_START_XY[0] || first[5] !== BLOCK_START_XY[1])) {
    throw new Error(
      `replayDemo: the demo starts with the block at (${first[4]}, ${first[5]}), expected (${BLOCK_START_XY[0]}, ${BLOCK_START_XY[1]}); replay from other block starts is not supported yet`,
    );
  }
  scene.reset();
  for (let k = 0; k < demo.actions.length; k++) scene.tick(demo.actions[k]!);
  return scene.stateHash();
}

/**
 * Turns demos into a src/core Dataset: one sample per tick, inputs = state
 * rows (STATE_SIZE wide), targets = action rows (ACTION_SIZE wide),
 * binaryOutputs = [GRIPPER_ACTION_INDEX]. Demos in order, ticks in order.
 * Throws a RangeError if there are no ticks at all.
 *
 * Every tick, unfiltered and without normalizer floors: the frozen self-check
 * workload depends on it. To learn from demos use cleanDemos (training.ts).
 */
export function demosToDataset(demos: readonly RecordedDemo[]): Dataset {
  let count = 0;
  for (let i = 0; i < demos.length; i++) count += demos[i]!.actions.length;
  if (count < 1) throw new RangeError("demosToDataset: no ticks to turn into samples");
  const inputs = new Float64Array(count * STATE_SIZE);
  const targets = new Float64Array(count * ACTION_SIZE);
  let row = 0;
  for (let i = 0; i < demos.length; i++) {
    const d = demos[i]!;
    for (let k = 0; k < d.actions.length; k++) {
      const s = d.states[k]!;
      const a = d.actions[k]!;
      for (let c = 0; c < STATE_SIZE; c++) inputs[row * STATE_SIZE + c] = s[c]!;
      for (let c = 0; c < ACTION_SIZE; c++) targets[row * ACTION_SIZE + c] = a[c]!;
      row++;
    }
  }
  return { inputs, targets, inputSize: STATE_SIZE, outputSize: ACTION_SIZE, count, binaryOutputs: [GRIPPER_ACTION_INDEX] };
}
