import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  HOME_EE,
  KEY_POS_X,
  KEY_STEP,
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  replayDemo,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { TIMEOUT_MS } from "./helpersSim.js";

/**
 * undoDemo() while recording (src/sim/session.ts) discards the current
 * recording: the scene and the session go back to the state right after a fresh
 * startDemo(), but not recording, and the kept demos stay.
 */

/** The block start, inside the reach region. */
const BLOCK: readonly [number, number] = [0.21, 0];

let scene: PrototypeSceneExt;
let session: PrototypeSessionExt;

beforeAll(async () => {
  const mj = await loadMujoco();
  scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
}, TIMEOUT_MS);

beforeEach(() => {
  session = createPrototypeSession(scene);
});

afterAll(() => {
  scene?.delete();
});

/** Keeps n short demos, each of a different length. */
function keepDemos(n: number): void {
  for (let i = 0; i < n; i++) {
    session.startDemo();
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    session.advance(5 + i);
    session.finishDemo();
  }
}

/** Everything a discard must put back. */
function snapshot() {
  return {
    tickCount: session.tickCount,
    stateHash: scene.stateHash(),
    cursorTarget: Array.from(session.cursorTarget()),
    commandedTarget: Array.from(session.commandedTarget()),
    steeringArmed: session.steeringArmed,
    autoSequenceActive: session.autoSequenceActive,
    observe: session.observe(),
  };
}

describe("undoDemo while recording discards the recording", () => {
  for (const kept of [0, 1, 3]) {
    it(`with ${kept} kept: the kept demos stay and the state equals a fresh startDemo`, () => {
      keepDemos(kept);
      session.startDemo();
      const fresh = snapshot();
      const demosBefore = structuredClone(session.demos());
      const reasonBefore = session.lastEndReason;
      session.setCursorTarget(BLOCK[0], BLOCK[1]);
      session.advance(20);
      expect(scene.stateHash()).not.toBe(fresh.stateHash); // premise: the arm has moved

      expect(session.undoDemo()).toBe(true);
      expect(session.recording).toBe(false);
      expect(session.demoCount).toBe(kept);
      expect(session.demos()).toEqual(demosBefore);
      expect(session.lastEndReason).toBe(reasonBefore);
      expect(snapshot()).toEqual(fresh);
    });
  }

  it("during an automatic sequence with a toggle queued: nothing carries over", () => {
    session.startDemo();
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    session.advance(20);
    session.toggleGripper();
    session.advance(10);
    expect(session.autoSequenceActive).toBe(true); // premise
    session.toggleGripper();
    session.undoDemo();
    expect(session.autoSequenceActive).toBe(false);
    session.advance(30);
    expect(session.autoSequenceActive).toBe(false);
    expect(scene.gripperClosed()).toBe(false);
    expect(Array.from(session.commandedTarget())).toEqual([HOME_EE[0], HOME_EE[1]]);
    expect(session.tickCount).toBe(30);
    expect(session.demoCount).toBe(0);
  });

  it("held keys are kept, as startDemo keeps them", () => {
    session.startDemo();
    session.setKeys(KEY_POS_X);
    session.advance(3);
    session.undoDemo();
    session.advance(1);
    expect(session.cursorTarget()[0]!).toBeCloseTo(HOME_EE[0] + KEY_STEP, 12);
  });

  it("a demo recorded after a discard replays to its finalStateHash", () => {
    session.startDemo();
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    session.advance(20);
    session.toggleGripper();
    session.advance(10);
    expect(session.undoDemo()).toBe(true);
    session.startDemo();
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    session.advance(30);
    session.toggleGripper();
    session.advance(60);
    expect(session.finishDemo()).toBe(true);
    expect(session.demoCount).toBe(1);
    const demo = session.demos()[0]!;
    expect(demo.actions.length).toBe(90);
    expect(demo.states.length).toBe(90);
    expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
  });
});

describe("undoDemo while not recording", () => {
  it("guard (unchanged behaviour): removes the last kept demo only, false when there is none", () => {
    keepDemos(2);
    const first = structuredClone(session.demos()[0]);
    const hash = scene.stateHash();
    expect(session.undoDemo()).toBe(true);
    expect(session.demos()).toEqual([first]);
    expect(scene.stateHash()).toBe(hash);
    expect(session.undoDemo()).toBe(true);
    expect(session.undoDemo()).toBe(false);
    expect(session.demoCount).toBe(0);
  });
});
