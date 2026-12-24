/**
 * QA (spike task 2, employee A): replay determinism and tick-chunking
 * independence.
 *
 * - replaying each demo's actions from home reproduces its stored
 *   finalStateHash bit for bit (both committed sample files and freshly
 *   recorded scripted demos, hover-auto and hover-drop);
 * - the same input schedule run with advance(1), advance(3) and advance(7)
 *   per call gives identical states, actions and hashes (mouse and keyboard
 *   paths), so rendering pace cannot change results.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  KEY_NEG_X,
  KEY_NEG_Y,
  KEY_POS_X,
  KEY_POS_Y,
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  replayDemo,
  runScriptedDemo,
  type MujocoModule,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
  type RecordedDemo,
  type VerticalScheme,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { DOCUMENTED_HOME_HASH, SAMPLE_FILES, TIMEOUT_MS, readRepoText } from "./helpersSim.js";

let mj: MujocoModule;
let files: Map<string, Uint8Array>;
const scenes = new Map<VerticalScheme, PrototypeSceneExt>();

function sceneFor(scheme: VerticalScheme): PrototypeSceneExt {
  let s = scenes.get(scheme);
  if (s === undefined) {
    s = loadPrototypeScene(mj, files, { scheme });
    scenes.set(scheme, s);
  }
  return s;
}

beforeAll(async () => {
  mj = await loadMujoco();
  files = readPrototypeSceneFiles();
  sceneFor("hover-auto");
}, TIMEOUT_MS);

afterAll(() => {
  for (const s of scenes.values()) s.delete();
  scenes.clear();
});

describe("replay reproduces finalStateHash bit for bit", () => {
  for (const file of SAMPLE_FILES) {
    it(
      `every demo in ${file}`,
      () => {
        const parsed = parseDemoFile(readRepoText(file));
        if (!parsed.ok) throw new Error(parsed.error);
        expect(parsed.demos.length).toBe(5);
        const scene = sceneFor(parsed.scheme);
        expect(scene.scheme).toBe(parsed.scheme);
        const results = parsed.demos.map((d) => replayDemo(scene, d));
        expect(results).toEqual(parsed.demos.map((d) => d.finalStateHash));
        // Replaying twice gives the same answer (no hidden state carried over).
        expect(replayDemo(scene, parsed.demos[0]!)).toBe(parsed.demos[0]!.finalStateHash);
      },
      TIMEOUT_MS,
    );
  }

  it(
    "freshly recorded scripted demos: hover-auto same / left / right, and one hover-drop",
    () => {
      const cases: [VerticalScheme, number, "same" | "left" | "right"][] = [
        ["hover-auto", 31, "same"],
        ["hover-auto", 32, "left"],
        ["hover-auto", 33, "right"],
        ["hover-drop", 34, "left"],
      ];
      for (const [scheme, seed, family] of cases) {
        const scene = sceneFor(scheme);
        const session = createPrototypeSession(scene);
        const r = runScriptedDemo(session, planScriptedDemo(seed, family));
        const demo = r.demo;
        expect(demo.actions.length).toBeGreaterThan(50);
        expect(scene.stateHash()).toBe(demo.finalStateHash);
        // Replay from home on the same scene object and on a freshly loaded one.
        expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
        const fresh = loadPrototypeScene(mj, files, { scheme });
        try {
          expect(fresh.stateHash()).toBe(DOCUMENTED_HOME_HASH);
          expect(replayDemo(fresh, demo)).toBe(demo.finalStateHash);
        } finally {
          fresh.delete();
        }
      }
    },
    TIMEOUT_MS,
  );

  it(
    "a replay via the recorded actions after an unrelated motion still starts from home",
    () => {
      const scene = sceneFor("hover-auto");
      const session = createPrototypeSession(scene);
      const demo = runScriptedDemo(session, planScriptedDemo(35, "same")).demo;
      // Disturb the scene first; replayDemo must reset.
      for (let k = 0; k < 50; k++) scene.tick([0.005, 0.005, k > 10 ? 1 : 0]);
      expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
    },
    TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Tick chunking.

/** LCM of the chunk sizes 1, 3 and 7: every input change happens at a multiple of it. */
const CHUNK_LCM = 21;
type Step = (s: PrototypeSessionExt) => void;

const doubleClick: Step = (s) => {
  s.toggleGripper();
  s.toggleGripper();
};
const releaseKeysAndClick: Step = (s) => {
  s.setKeys(0);
  s.toggleGripper();
};

interface ChunkRun {
  hashAfter: string;
  demo: RecordedDemo | null;
  hashes: string[];
  autoSeen: boolean;
  closedSeen: boolean;
  eeMoved: number;
}

/**
 * Runs `schedule` (input changes keyed by tick index, each a multiple of
 * CHUNK_LCM) for totalTicks ticks, calling advance(chunk) between input
 * changes. Records a demo over the whole run. Records the stateHash at every
 * multiple of CHUNK_LCM (a boundary for every chunk size).
 */
function runChunked(scene: PrototypeSceneExt, schedule: Map<number, Step>, totalTicks: number, chunk: number): ChunkRun {
  const session = createPrototypeSession(scene);
  session.startDemo();
  const start = scene.eePosition();
  const hashes: string[] = [];
  let autoSeen = false;
  let closedSeen = false;
  let t = 0;
  while (t < totalTicks) {
    if (t % CHUNK_LCM === 0) {
      hashes.push(scene.stateHash());
      const step = schedule.get(t);
      if (step !== undefined) step(session);
    }
    const n = Math.min(chunk, totalTicks - t);
    session.advance(n);
    t += n;
    if (session.autoSequenceActive) autoSeen = true;
    if (scene.gripperClosed()) closedSeen = true;
  }
  hashes.push(scene.stateHash());
  const end = scene.eePosition();
  if (session.recording) session.finishDemo();
  const list = session.demos();
  return {
    hashAfter: scene.stateHash(),
    demo: list.length > 0 ? list[list.length - 1]! : null,
    hashes,
    autoSeen,
    closedSeen,
    eeMoved: Math.sqrt((end[0]! - start[0]!) * (end[0]! - start[0]!) + (end[1]! - start[1]!) * (end[1]! - start[1]!)),
  };
}

function expectSameRuns(runs: ChunkRun[]): void {
  const ref = runs[0]!;
  expect(ref.demo).not.toBeNull();
  for (const r of runs.slice(1)) {
    expect(r.hashAfter).toBe(ref.hashAfter);
    expect(r.hashes).toEqual(ref.hashes);
    expect(r.demo).not.toBeNull();
    expect(r.demo!.finalStateHash).toBe(ref.demo!.finalStateHash);
    expect(r.demo!.endReason).toBe(ref.demo!.endReason);
    expect(r.demo!.actions.length).toBe(ref.demo!.actions.length);
    // Bitwise (Object.is) equality of every recorded number.
    const eq = (a: readonly (readonly number[])[], b: readonly (readonly number[])[]): boolean =>
      a.length === b.length && a.every((row, i) => row.length === b[i]!.length && row.every((v, j) => Object.is(v, b[i]![j])));
    expect(eq(r.demo!.actions, ref.demo!.actions)).toBe(true);
    expect(eq(r.demo!.states, ref.demo!.states)).toBe(true);
  }
}

describe("tick chunking (1, 3 or 7 ticks per advance call) never changes results", () => {
  it(
    "mouse path with a full grasp, carry and release (441 ticks)",
    () => {
      const scene = sceneFor("hover-auto");
      const schedule = new Map<number, Step>([
        [0, (s) => s.setCursorTarget(0.21, 0)], // to the block
        [42, (s) => s.toggleGripper()], // close: automatic descend-grasp-lift
        [105, (s) => s.setCursorTarget(0.28, 0.04)], // carry to the target
        [168, (s) => s.toggleGripper()], // open: descend-release-lift
        [231, (s) => s.setCursorTarget(0.2, -0.08)],
        [252, (s) => s.setCursorTarget(5, 5)], // far off: clamped
        [273, (s) => s.setCursorTarget(NaN, 0.1)], // ignored
        [294, (s) => s.setCursorTarget(0.25, 0.1)],
        [315, doubleClick], // two toggles queued in one tick
        [378, (s) => s.setCursorTarget(0.2, 0.0)],
      ]);
      const total = 21 * 21;
      const runs = [1, 3, 7].map((c) => runChunked(scene, schedule, total, c));
      expectSameRuns(runs);
      const ref = runs[0]!;
      expect(ref.autoSeen).toBe(true);
      expect(ref.closedSeen).toBe(true);
      // The recorded demo (which may end early on automatic success) replays to its hash.
      expect(replayDemo(scene, ref.demo!)).toBe(ref.demo!.finalStateHash);
    },
    TIMEOUT_MS,
  );

  it(
    "keyboard path (setKeys with KEY_* bits) plus a toggle (420 ticks)",
    () => {
      const scene = sceneFor("hover-auto");
      const schedule = new Map<number, Step>([
        [0, (s) => s.setKeys(KEY_NEG_X)],
        [21, (s) => s.setKeys(KEY_NEG_X | KEY_POS_Y)],
        [42, (s) => s.setKeys(0)],
        [63, (s) => s.setKeys(KEY_POS_Y)],
        [84, (s) => s.setKeys(KEY_NEG_X | KEY_POS_X | KEY_NEG_Y)], // opposite x cancel
        [105, releaseKeysAndClick],
        [189, (s) => s.setKeys(KEY_POS_X)],
        [252, (s) => s.setKeys(KEY_NEG_Y)], // held long: clamped at the region edge
        [357, (s) => s.setKeys(0)],
        [378, (s) => s.toggleGripper()],
      ]);
      const runs = [1, 3, 7].map((c) => runChunked(scene, schedule, 420, c));
      expectSameRuns(runs);
      expect(runs[0]!.eeMoved).toBeGreaterThan(0.03);
      expect(runs[0]!.autoSeen).toBe(true);
    },
    TIMEOUT_MS,
  );
});
