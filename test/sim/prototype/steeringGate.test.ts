import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HOME_EE,
  KEY_POS_X,
  KEY_STEP,
  clampToReachRegion,
  createPrototypeSession,
  inReachRegion,
  loadMujoco,
  loadPrototypeScene,
  replayDemo,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { TIMEOUT_MS } from "./helpersSim.js";

/**
 * The steering gate (src/sim/session.ts): after creation and after every
 * startDemo(), cursor targets outside the reach region are ignored until one
 * lands inside it, or a movement key is pressed.
 *
 * Why: in the founder's first 5 demos the cursor entered the canvas from the Start
 * demo button. Its first table-plane point lay about 1 m beyond the table, so
 * the clamp sent the gripper towards the region corner (0.16, 0.14) first, and
 * every recorded approach began with that detour.
 */

/** Where a pointer entering the canvas's top-left edge hits the table plane (beyond the table). */
const ENTRY_POINT: readonly [number, number] = [0.12, 1.03];
/** The block start, inside the reach region. */
const BLOCK: readonly [number, number] = [0.21, 0];

let scene: PrototypeSceneExt;
let session: PrototypeSessionExt;

beforeAll(async () => {
  const mj = await loadMujoco();
  scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
  session = createPrototypeSession(scene);
}, TIMEOUT_MS);

afterAll(() => {
  scene?.delete();
});

function recordedActions(): readonly (readonly number[])[] {
  const demos = session.demos();
  return demos[demos.length - 1]!.actions;
}

describe("steering gate", () => {
  it("the entry point is outside the region and the block is inside (test premise)", () => {
    expect(inReachRegion(ENTRY_POINT[0], ENTRY_POINT[1])).toBe(false);
    expect(inReachRegion(BLOCK[0], BLOCK[1])).toBe(true);
  });

  it("a fresh session starts disarmed", async () => {
    const mj = await loadMujoco();
    const s2 = loadPrototypeScene(mj, readPrototypeSceneFiles());
    try {
      expect(createPrototypeSession(s2).steeringArmed).toBe(false);
    } finally {
      s2.delete();
    }
  }, TIMEOUT_MS);

  it("after startDemo, a cursor outside the region is ignored: zero actions, the gripper holds home", () => {
    session.startDemo();
    expect(session.steeringArmed).toBe(false);
    session.setCursorTarget(ENTRY_POINT[0], ENTRY_POINT[1]);
    session.advance(20);
    expect(session.steeringArmed).toBe(false);
    expect(Array.from(session.cursorTarget())).toEqual([HOME_EE[0], HOME_EE[1]]);
    const cmd = session.commandedTarget();
    expect(cmd[0]).toBeCloseTo(HOME_EE[0], 12);
    expect(cmd[1]).toBeCloseTo(HOME_EE[1], 12);
    session.finishDemo();
    for (const a of recordedActions()) expect([a[0], a[1]]).toEqual([0, 0]);
  });

  it("the first cursor target inside the region arms steering, and the gripper heads for it", () => {
    session.startDemo();
    session.setCursorTarget(ENTRY_POINT[0], ENTRY_POINT[1]);
    session.advance(5);
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    expect(session.steeringArmed).toBe(true);
    session.advance(1);
    session.finishDemo();
    const actions = recordedActions();
    for (let k = 0; k < 5; k++) expect([actions[k]![0], actions[k]![1]]).toEqual([0, 0]);
    // The first moving action points from home towards the block: -x, +y.
    const first = actions[5]!;
    expect(first[0]!).toBeLessThan(0);
    expect(first[1]!).toBeGreaterThan(0);
    expect(first[1]! / first[0]!).toBeCloseTo((BLOCK[1] - HOME_EE[1]) / (BLOCK[0] - HOME_EE[0]), 2);
  });

  it("once armed, targets outside the region are clamped as before, not ignored", () => {
    session.startDemo();
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    session.setCursorTarget(ENTRY_POINT[0], ENTRY_POINT[1]);
    expect(Array.from(session.cursorTarget())).toEqual([ENTRY_POINT[0], ENTRY_POINT[1]]);
    session.advance(200);
    const cmd = session.commandedTarget();
    const want = clampToReachRegion(ENTRY_POINT[0], ENTRY_POINT[1], new Float64Array(2), 0, 0); // about (0.16, 0.14)
    expect(cmd[0]!).toBeCloseTo(want[0]!, 3);
    expect(cmd[1]!).toBeCloseTo(want[1]!, 3);
    session.finishDemo();
  });

  it("a movement key arms steering", () => {
    session.startDemo();
    session.setKeys(KEY_POS_X);
    session.advance(1);
    session.setKeys(0);
    expect(session.steeringArmed).toBe(true);
    expect(session.cursorTarget()[0]!).toBeCloseTo(HOME_EE[0] + KEY_STEP, 12);
    session.setCursorTarget(ENTRY_POINT[0], ENTRY_POINT[1]);
    expect(Array.from(session.cursorTarget())).toEqual([ENTRY_POINT[0], ENTRY_POINT[1]]);
    session.finishDemo();
  });

  it("a key pressed and released between ticks does not arm steering", () => {
    session.startDemo();
    session.setKeys(KEY_POS_X);
    session.setKeys(0);
    session.advance(1);
    expect(session.steeringArmed).toBe(false);
    session.finishDemo();
  });

  it("non-finite cursor targets never arm steering", () => {
    session.startDemo();
    session.setCursorTarget(Number.NaN, 0);
    session.setCursorTarget(0.21, Number.POSITIVE_INFINITY);
    expect(session.steeringArmed).toBe(false);
    session.finishDemo();
  });

  it("a gripper toggle while disarmed still runs the grasp, at home, with zero xy actions", () => {
    session.startDemo();
    session.setCursorTarget(ENTRY_POINT[0], ENTRY_POINT[1]);
    session.toggleGripper();
    session.advance(10);
    expect(session.steeringArmed).toBe(false);
    session.finishDemo();
    const actions = recordedActions();
    expect(actions.some((a) => a[2] === 1)).toBe(true);
    for (const a of actions) expect([a[0], a[1]]).toEqual([0, 0]);
  });

  it("startDemo disarms again", () => {
    session.startDemo();
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    expect(session.steeringArmed).toBe(true);
    session.finishDemo();
    session.startDemo();
    expect(session.steeringArmed).toBe(false);
    session.finishDemo();
  });

  it("a demo with an ignored entry replays to its finalStateHash", () => {
    session.startDemo();
    session.setCursorTarget(ENTRY_POINT[0], ENTRY_POINT[1]);
    session.advance(10);
    session.setCursorTarget(BLOCK[0], BLOCK[1]);
    session.advance(60);
    session.finishDemo();
    const demo = session.demos()[session.demos().length - 1]!;
    expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
  });
});
