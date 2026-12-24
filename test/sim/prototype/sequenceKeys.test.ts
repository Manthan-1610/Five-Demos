import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  KEY_POS_X,
  KEY_STEP,
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { TIMEOUT_MS } from "./helpersSim.js";

/**
 * Held movement keys during an automatic sequence (src/sim/session.ts) are
 * ignored. Otherwise the hidden cursor target moves on, and the arm travels to
 * it after the sequence with no key pressed.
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

/** Moves over the block and starts the automatic grasp. */
function startGraspAtBlock(): void {
  session.startDemo();
  session.setCursorTarget(BLOCK[0], BLOCK[1]);
  session.advance(40);
  session.toggleGripper();
  session.advance(1);
  expect(session.autoSequenceActive).toBe(true);
}

/** Runs to the end of the sequence, calling check after every tick. */
function finishSequence(check: () => void = () => {}): void {
  for (let k = 0; k < 200 && session.autoSequenceActive; k++) {
    session.advance(1);
    check();
  }
  expect(session.autoSequenceActive).toBe(false);
}

describe("movement keys during an automatic sequence", () => {
  it("a key pressed and released inside it leaves the cursor target unchanged", () => {
    startGraspAtBlock();
    session.setKeys(KEY_POS_X);
    session.advance(30);
    expect(session.autoSequenceActive).toBe(true);
    session.setKeys(0);
    expect(Array.from(session.cursorTarget())).toEqual([...BLOCK]);
  });

  it("a key pressed and released inside it causes no motion afterwards", () => {
    startGraspAtBlock();
    session.setKeys(KEY_POS_X);
    session.advance(30);
    expect(session.autoSequenceActive).toBe(true);
    session.setKeys(0);
    finishSequence();
    const before = Array.from(session.commandedTarget());
    session.advance(60);
    expect(Array.from(session.commandedTarget())).toEqual(before);
  });

  it("a key pressed only during it does not arm steering", () => {
    session.startDemo();
    session.toggleGripper();
    session.advance(1);
    session.setKeys(KEY_POS_X);
    session.advance(10);
    expect(session.autoSequenceActive).toBe(true);
    session.setKeys(0);
    finishSequence();
    expect(session.steeringArmed).toBe(false);
  });

  it("a key held past the end moves the arm from the next tick, not before", () => {
    startGraspAtBlock();
    session.setKeys(KEY_POS_X);
    finishSequence(() => expect(Array.from(session.cursorTarget())).toEqual([...BLOCK]));
    const x = session.commandedTarget()[0]!;
    session.advance(1);
    expect(session.commandedTarget()[0]!).toBeCloseTo(x + KEY_STEP, 5);
    session.advance(9);
    expect(session.commandedTarget()[0]!).toBeCloseTo(x + 10 * KEY_STEP, 5);
  });

  it("guard (unchanged behaviour): a cursor target set during it is followed afterwards", () => {
    startGraspAtBlock();
    const held = Array.from(session.commandedTarget());
    session.setCursorTarget(0.25, 0.03);
    finishSequence(() => expect(Array.from(session.commandedTarget())).toEqual(held));
    session.advance(60);
    expect(session.commandedTarget()[0]!).toBeCloseTo(0.25, 5);
    expect(session.commandedTarget()[1]!).toBeCloseTo(0.03, 5);
  });

  it("guard (unchanged behaviour): a gripper toggle made during it is dropped", () => {
    startGraspAtBlock();
    session.advance(10);
    expect(session.autoSequenceActive).toBe(true);
    session.toggleGripper();
    finishSequence();
    for (let k = 0; k < 30; k++) {
      session.advance(1);
      expect(session.autoSequenceActive).toBe(false);
    }
    expect(scene.gripperClosed()).toBe(true);
  });
});
