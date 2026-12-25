/**
 * QA (week 2, day 1): the optional block start of scene.reset(),
 * session.startDemo() and runRollout(). The rule for a valid start is written
 * out here in whole micrometres, independent of checkBlockStart().
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MjData, MjModel } from "@mujoco/mujoco";
import {
  KEY_POS_Y,
  checkBlockStart,
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  observeState,
  runRollout,
  type MujocoModule,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { DOCUMENTED_HOME_HASH, TIMEOUT_MS, sameBits } from "./helpersSim.js";

type Xy = readonly [number, number];

let mj: MujocoModule;
let files: Map<string, Uint8Array>;
let scene: PrototypeSceneExt;
let other: PrototypeSceneExt;

beforeAll(async () => {
  mj = await loadMujoco();
  files = readPrototypeSceneFiles();
  scene = loadPrototypeScene(mj, files);
  other = loadPrototypeScene(mj, files);
}, TIMEOUT_MS);

afterAll(() => {
  scene?.delete();
  other?.delete();
});

/** Moves, closes at tick 20, moves and opens at tick 110. */
const action = (t: number): number[] => [t < 20 ? -0.003 : 0.001, t < 20 ? 0.002 : -0.0005, t >= 20 && t < 110 ? 1 : 0];

function hashesOf(s: PrototypeSceneExt, ticks: number): string[] {
  const out: string[] = [];
  for (let t = 0; t < ticks; t++) {
    s.tick(action(t));
    out.push(s.stateHash());
  }
  return out;
}

/** Everything a rejected start must leave alone. */
function sceneSnapshot(s: PrototypeSceneExt) {
  return {
    hash: s.stateHash(),
    ticks: s.ticks,
    ctrl: Array.from(s.ctrlTargets()),
    commanded: Array.from(s.commandedPosition()),
    gripper: s.gripperClosed(),
    jaw: s.jawClosed(),
    phase: s.autoPhase(),
    row: observeState(s),
    ik: s.lastIk(),
  };
}

/** Starts that must be rejected: value, the text that must show it, the rule that must be named. */
const TWO = /two finite numbers/;
const REGION = /reach region/;
const TARGET = /0\.03 m.*target/;
const BAD_STARTS: readonly (readonly [string, unknown, string, RegExp])[] = [
  ["NaN x", [NaN, 0], "NaN, 0", TWO],
  ["NaN y", [0.21, NaN], "0.21, NaN", TWO],
  ["Infinity", [Infinity, 0], "Infinity, 0", TWO],
  ["-Infinity", [0.21, -Infinity], "0.21, -Infinity", TWO],
  ["no numbers", [], "()", TWO],
  ["one number", [0.21], "0.21", TWO],
  ["three numbers", [0.21, 0, 0.065], "0.21, 0, 0.065", TWO],
  ["a string in the array", ["0.21", 0], '"0.21", 0', TWO],
  ["null in the array", [0.21, null], "0.21, null", TWO],
  ["null", null, "null", TWO],
  ["a string", "0.21,0", "0.21,0", TWO],
  ["an object", { x: 0.21, y: 0 }, "object", TWO],
  ["a number", 0.21, "0.21", TWO],
  ["outside: too near in x", [0.15, 0.1], "0.15, 0.1", REGION],
  ["outside: too far to the side", [0.2, -0.15], "0.2, -0.15", REGION],
  ["outside: inside the inner radius", [0.17, 0], "0.17, 0", REGION],
  ["outside: beyond the outer radius", [0.31, 0], "0.31, 0", REGION],
  ["on the target", [0.28, 0.04], "0.28, 0.04", TARGET],
  ["on the edge of the target marker", [0.26, 0.04], "0.26, 0.04", TARGET],
  ["just inside the exclusion radius", [0.28, 0.010001], "0.28, 0.010001", TARGET],
];

/** Calls f and returns the Error it threw. */
function thrown(f: () => void): Error {
  try {
    f();
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    return err as Error;
  }
  throw new Error("expected a throw");
}

// ---------------------------------------------------------------------------
// The rule in whole micrometres.

const inRegion = (x: number, y: number): boolean => {
  const r2 = (x - 38800) ** 2 + y ** 2;
  return x >= 160000 && Math.abs(y) <= 140000 && r2 >= 150000 ** 2 && r2 <= 270000 ** 2;
};
const clearOfTarget = (x: number, y: number): boolean => (x - 280000) ** 2 + (y - 40000) ** 2 >= 30000 ** 2;
/** What checkBlockStart should say about a point given in micrometres. */
const wanted = (x: number, y: number): string => (!inRegion(x, y) ? "region" : !clearOfTarget(x, y) ? "target" : "ok");

function verdict(start: Xy): string {
  try {
    checkBlockStart(start);
    return "ok";
  } catch (err) {
    const text = String(err);
    return REGION.test(text) ? "region" : TARGET.test(text) ? "target" : text;
  }
}

describe("checkBlockStart: the rule", () => {
  it("at least 0.03 m from the target: exactly 0.03 passes, one micrometre closer does not", () => {
    // On the axes and on 3-4-5 triangles the distance is exact in micrometres.
    const cases: [Xy, Xy][] = [
      [[0.28, 0.01], [0.28, 0.010001]],
      [[0.25, 0.04], [0.250001, 0.04]],
      [[0.28, 0.07], [0.28, 0.069999]],
      [[0.262, 0.016], [0.262, 0.016001]],
      [[0.256, 0.022], [0.256001, 0.022]],
      [[0.256, 0.058], [0.256, 0.057999]],
    ];
    for (const [on, inside] of cases) {
      expect(checkBlockStart(on)).toEqual(on);
      expect(verdict(inside)).toBe("target");
    }
  });

  it("the edges of the reach region: x, y, inner and outer radius", () => {
    // The points of each pair are one micrometre apart, or two where the pair straddles an
    // exact radius (0.1888 and 0.3088 on the x axis). All are far from the target exclusion.
    const cases: [Xy, Xy][] = [
      [[0.16, 0.1], [0.159999, 0.1]],
      [[0.2, 0.14], [0.2, 0.140001]],
      [[0.2, -0.14], [0.2, -0.140001]],
      [[0.188801, 0], [0.188799, 0]],
      [[0.1688, 0.074834], [0.1688, 0.074833]],
      [[0.308799, 0], [0.308801, 0]],
      [[0.2888, -0.10198], [0.2888, -0.101981]],
    ];
    for (const [inside, outside] of cases) {
      expect(checkBlockStart(inside)).toEqual(inside);
      expect(verdict(outside)).toBe("region");
    }
  });

  it("agrees with the rule in whole micrometres on a 2 mm grid and all around each circle", () => {
    const wrong: string[] = [];
    const seen: Record<string, number> = { ok: 0, region: 0, target: 0 };
    const check = (x: number, y: number): void => {
      const want = wanted(x, y);
      seen[want]!++;
      const got = verdict([x / 1e6, y / 1e6]);
      if (got !== want) wrong.push(`(${x}, ${y}): ${got}, want ${want}`);
    };
    for (let x = 156000; x <= 314000; x += 2000) for (let y = -144000; y <= 144000; y += 2000) check(x, y);
    for (const [cx, cy, r] of [[38800, 0, 150000], [38800, 0, 270000], [280000, 40000, 30000]] as const) {
      for (let k = 0; k < 360; k++) {
        const x = Math.round(cx + r * Math.cos((k * Math.PI) / 180));
        const y = Math.round(cy + r * Math.sin((k * Math.PI) / 180));
        for (const [i, j] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) check(x + i, y + j);
      }
    }
    expect(wrong).toEqual([]);
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(100);
  });

  /** Unrounded inputs near an edge: [what, raw, rounded in micrometres, raw value keeps the rule, rounded value keeps it]. */
  it.each([
    ["exclusion, raw inside, rounds onto it", [0.28, 0.0100004], [280000, 10000], false, true],
    ["exclusion, raw outside, rounds onto it", [0.28, 0.0099996], [280000, 10000], true, true],
    ["exclusion, raw outside, rounds inside", [0.25878651, 0.01878651], [258787, 18787], true, false],
    ["x edge, raw outside, rounds onto it", [0.1599996, 0.1], [160000, 100000], false, true],
    ["x edge, raw outside, rounds outside", [0.1599994, 0.1], [159999, 100000], false, false],
    ["y edge, raw outside, rounds onto it", [0.2, 0.1400004], [200000, 140000], false, true],
    ["y edge, raw outside, rounds outside", [0.2, -0.1400006], [200000, -140001], false, false],
    ["inner radius, raw outside the region, rounds into it", [0.16879951, 0.07483351], [168800, 74834], false, true],
    ["inner radius, raw in the region, rounds out of it", [0.16880049, 0.07483349], [168800, 74833], true, false],
    ["outer radius, raw outside the region, rounds into it", [0.28880049, 0.10198049], [288800, 101980], false, true],
    ["outer radius, raw in the region, rounds out of it", [0.28879951, 0.10198051], [288800, 101981], true, false],
  ] as const)("rounds first, then checks: %s", (_name, raw, rounded, rawKeeps, roundedKeeps) => {
    // Premises, from my own rule: the raw and the rounded value are on the stated sides.
    expect(wanted(raw[0] * 1e6, raw[1] * 1e6) === "ok").toBe(rawKeeps);
    expect(wanted(rounded[0], rounded[1]) === "ok").toBe(roundedKeeps);
    if (roundedKeeps) {
      const out = checkBlockStart(raw);
      expect(Object.is(out[0], rounded[0] / 1e6) && Object.is(out[1], rounded[1] / 1e6)).toBe(true);
    } else {
      expect(() => checkBlockStart(raw)).toThrow();
    }
  });

  it("returns a new array and keeps no link to the caller's array", () => {
    const mine: [number, number] = [0.2, -0.05];
    const out = checkBlockStart(mine);
    expect(out).not.toBe(mine);
    expect(mine).toEqual([0.2, -0.05]);
    mine[0] = 0.25;
    expect(out).toEqual([0.2, -0.05]);

    const given: [number, number] = [0.2, -0.05];
    scene.reset(given);
    other.reset([0.2, -0.05]);
    given[0] = 0.25;
    given[1] = NaN;
    expect(hashesOf(scene, 40)).toEqual(hashesOf(other, 40));
  });
});

describe("the default start is the reset of week 1, bit for bit", () => {
  const DEFAULTS: readonly (readonly [string, (s: PrototypeSceneExt) => void])[] = [
    ["reset()", (s) => s.reset()],
    ["reset(undefined)", (s) => s.reset(undefined)],
    ["reset([0.21, 0])", (s) => s.reset([0.21, 0])],
    ["reset([0.21, -0])", (s) => s.reset([0.21, -0])],
    ["reset([0.21, -1e-9])", (s) => s.reset([0.21, -1e-9])],
  ];

  it.each(DEFAULTS)(
    "%s: on a fresh scene, and after another start with a grasp",
    (_name, reset) => {
      const fresh = loadPrototypeScene(mj, files);
      try {
        expect(fresh.stateHash()).toBe(DOCUMENTED_HOME_HASH);
        const expected = hashesOf(fresh, 160); // straight after loading, no reset call
        reset(fresh);
        expect(fresh.stateHash()).toBe(DOCUMENTED_HOME_HASH);
        expect(hashesOf(fresh, 160)).toEqual(expected);

        fresh.reset([0.2, -0.05]);
        expect(fresh.stateHash()).not.toBe(DOCUMENTED_HOME_HASH);
        for (let t = 0; t < 60; t++) fresh.tick(action(t));
        expect([fresh.gripperClosed(), fresh.jawClosed()]).toEqual([true, true]); // premise: a close happened
        reset(fresh);
        expect(fresh.stateHash()).toBe(DOCUMENTED_HOME_HASH);
        expect(hashesOf(fresh, 160)).toEqual(expected);
      } finally {
        fresh.delete();
      }
    },
    TIMEOUT_MS,
  );
});

describe("the block starts exactly at the rounded start", () => {
  /** Given start and the values the first state row must hold. */
  const STARTS: readonly (readonly [Xy, Xy])[] = [
    [[0.21, 0], [0.21, 0]],
    [[0.21, -0], [0.21, 0]],
    [[0.2000004, -0.0500006], [0.2, -0.050001]],
    [[0.1234567 + 0.1, 0.0123456], [0.223457, 0.012346]],
    [[0.16, 0.14], [0.16, 0.14]],
    [[0.16, -0.14], [0.16, -0.14]],
    [[0.28, 0.01], [0.28, 0.01]],
    [[0.28, -0.04], [0.28, -0.04]],
    [[0.308799, 1e-7], [0.308799, 0]],
  ];

  it.each(STARTS)("start %j gives %j in the first state row; height and rotation stay the default's", (given, rounded) => {
    scene.reset();
    const home = { z: scene.blockPosition()[2]!, xmat: scene.blockXmat(), joints: scene.jointPositions(), ctrl: scene.ctrlTargets() };
    const holds = (row: readonly number[]): boolean => Object.is(row[4], rounded[0]) && Object.is(row[5], rounded[1]);

    scene.reset(given);
    expect(scene.ticks).toBe(0);
    expect(Object.is(scene.blockPosition()[2], home.z)).toBe(true);
    expect(sameBits(scene.blockXmat(), home.xmat)).toBe(true);
    expect(sameBits(scene.jointPositions(), home.joints)).toBe(true);
    expect(sameBits(scene.ctrlTargets(), home.ctrl)).toBe(true);
    expect(Array.from(scene.blockVelocity())).toEqual([0, 0, 0]);

    const session = createPrototypeSession(scene);
    session.startDemo(given);
    session.advance(3);
    session.finishDemo();
    expect(holds(session.demos()[0]!.states[0]!)).toBe(true);

    const rows: (readonly number[])[] = [];
    const chooseAction = (state: readonly number[]): number[] => {
      rows.push(state);
      return [0, 0, 0];
    };
    runRollout(scene, { ticks: 3, blockStart: given, success: "off", chooseAction });
    expect(holds(rows[0]!)).toBe(true);
    expect(rows[0]).toEqual(session.demos()[0]!.states[0]);
  });

  it("a discard and a new session go back to the default start", () => {
    const session = createPrototypeSession(scene);
    session.startDemo([0.2, -0.05]);
    session.advance(20);
    expect(session.observe().slice(4, 6)).not.toEqual([0.21, 0]); // premise
    expect(session.undoDemo()).toBe(true);
    expect(scene.stateHash()).toBe(DOCUMENTED_HOME_HASH);
    expect(session.observe().slice(4, 6)).toEqual([0.21, 0]);
    session.startDemo([0.2, -0.05]);
    expect(scene.stateHash()).not.toBe(DOCUMENTED_HOME_HASH);
    session.startDemo();
    expect(scene.stateHash()).toBe(DOCUMENTED_HOME_HASH);
    session.startDemo([0.2, -0.05]);
    createPrototypeSession(scene);
    expect(scene.stateHash()).toBe(DOCUMENTED_HOME_HASH);
  });
});

describe("a rejected start names the value and the rule, and changes nothing", () => {
  it.each(BAD_STARTS)(
    "%s",
    (_name, value, shown, rule) => {
      const start = value as Xy;
      // Both scenes are mid-run from another start, with an automatic sequence active.
      for (const s of [scene, other]) {
        s.reset([0.2, -0.05]);
        for (let t = 0; t < 27; t++) s.tick(action(t));
        expect(s.autoSequenceActive()).toBe(true);
      }
      const before = sceneSnapshot(scene);
      const calls: (() => void)[] = [
        () => scene.reset(start),
        () => void runRollout(scene, { ticks: 5, blockStart: start, success: "report", chooseAction: () => [0, 0, 0] }),
      ];
      for (const call of calls) {
        const message = thrown(call).message;
        expect(message).toContain(shown);
        expect(message).toMatch(rule);
        expect(sceneSnapshot(scene)).toEqual(before);
      }
      // It runs on exactly like the scene that never saw the bad calls.
      expect(hashesOf(scene, 60)).toEqual(hashesOf(other, 60));
      expect(sceneSnapshot(scene)).toEqual(sceneSnapshot(other));
    },
    TIMEOUT_MS,
  );

  function sessionSnapshot(s: PrototypeSessionExt) {
    return {
      scene: sceneSnapshot(s.scene),
      recording: s.recording,
      tickCount: s.tickCount,
      demos: structuredClone(s.demos()),
      lastEndReason: s.lastEndReason,
      commanded: Array.from(s.commandedTarget()),
      cursor: Array.from(s.cursorTarget()),
      armed: s.steeringArmed,
    };
  }

  /**
   * Keeps one short demo, then records a full pick and place by hand-written
   * input. interrupt runs before every tick, right after that tick's input
   * was stored, so held keys and queued toggles are pending when it is called.
   */
  function record(s: PrototypeSessionExt, interrupt: (tick: number) => void): void {
    s.startDemo();
    s.setCursorTarget(0.25, 0);
    s.advance(5);
    s.finishDemo();
    s.startDemo([0.22, -0.01]);
    for (let t = 0; t < 400 && s.recording; t++) {
      if (t === 0) s.setCursorTarget(0.22, -0.02);
      if (t === 40) s.setKeys(KEY_POS_Y); // held for 3 ticks: 9 mm
      if (t === 43) s.setKeys(0);
      if (t === 44) s.setCursorTarget(0.22, -0.01);
      if (t === 60) {
        s.setKeys(KEY_POS_Y); // held key and queued toggle in the same tick
        s.toggleGripper();
      }
      if (t === 61) s.setKeys(0);
      if (t === 130) s.setCursorTarget(0.28, 0.04);
      if (t === 180) s.toggleGripper();
      interrupt(t);
      s.advance(1);
    }
  }

  it(
    "startDemo while recording: the recording goes on as if it had not been called",
    () => {
      const control = createPrototypeSession(other);
      record(control, () => {});
      expect(control.demos().map((d) => d.endReason)).toEqual(["finish", "success"]); // premise: a full pick and place

      const session = createPrototypeSession(scene);
      let calls = 0;
      let unchanged = 0;
      record(session, (t) => {
        // One bad start before every tick, so also during the sequences and the success hold; all of them at tick 60.
        const bad = t === 60 ? BAD_STARTS : [BAD_STARTS[t % BAD_STARTS.length]!];
        for (const [, value, shown, rule] of bad) {
          const before = sessionSnapshot(session);
          expect(before.recording).toBe(true);
          const message = thrown(() => session.startDemo(value as Xy)).message;
          expect(message).toContain(shown);
          expect(message).toMatch(rule);
          calls++;
          expect(sessionSnapshot(session)).toEqual(before);
          unchanged++;
        }
      });
      expect(session.demos()).toEqual(control.demos());
      expect(sessionSnapshot(session)).toEqual(sessionSnapshot(control));
      expect(calls).toBe(control.demos()[1]!.actions.length + BAD_STARTS.length - 1);
      expect(unchanged).toBe(calls);
    },
    TIMEOUT_MS,
  );

  it("startDemo while not recording: nothing changes, and queued input still applies", () => {
    const runs = [false, true].map((interrupt) => {
      const session = createPrototypeSession(interrupt ? scene : other);
      const attack = (): void => {
        if (!interrupt) return;
        for (const [, value] of BAD_STARTS) {
          const before = sessionSnapshot(session);
          expect(before.recording).toBe(false);
          thrown(() => session.startDemo(value as Xy));
          expect(sessionSnapshot(session)).toEqual(before);
        }
      };
      attack(); // a new session
      session.startDemo([0.2, -0.05]);
      session.setCursorTarget(0.2, -0.05);
      session.advance(30);
      session.finishDemo();
      session.setKeys(KEY_POS_Y);
      session.toggleGripper();
      attack(); // after a demo, with a key held and a toggle queued
      session.advance(50);
      expect(session.scene.gripperClosed()).toBe(true); // premise: the queued toggle was applied
      return sessionSnapshot(session);
    });
    expect(runs[1]).toEqual(runs[0]);
  });
});

// ---------------------------------------------------------------------------
// Physics over the allowed area.

/** Contacts between the block and any body that is neither the block nor the world (floor and table), i.e. the arm. */
function blockArmContacts(s: PrototypeSceneExt): number {
  const { model, data } = s as unknown as { model: MjModel; data: MjData };
  const block = mj.mj_name2id(model, mj.mjtObj.mjOBJ_BODY.value, "block");
  const bodyOf = model.geom_bodyid as Int32Array;
  const contacts = data.contact;
  let n = 0;
  for (let i = 0; i < data.ncon; i++) {
    const c = contacts.get(i)!;
    const a = bodyOf[c.geom1]!;
    const b = bodyOf[c.geom2]!;
    c.delete();
    if ((a === block && b !== block && b !== 0) || (b === block && a !== block && a !== 0)) n++;
  }
  contacts.delete();
  return n;
}

/** Resets to a start given in micrometres and holds the arm at home. Drift in metres, largest and last. */
function settle(ix: number, iy: number, ticks: number) {
  const x = ix / 1e6;
  const y = iy / 1e6;
  scene.reset([x, y]);
  const row = observeState(scene);
  let contacts = blockArmContacts(scene);
  let drift = 0;
  let end = 0;
  let z = 0;
  for (let t = 0; t < ticks; t++) {
    scene.tick([0, 0, 0]);
    contacts += blockArmContacts(scene);
    const b = scene.blockPosition();
    end = Math.sqrt((b[0]! - x) ** 2 + (b[1]! - y) ** 2);
    drift = Math.max(drift, end);
    z = b[2]!;
  }
  return { exact: Object.is(row[4], x) && Object.is(row[5], y), drift, end, z, contacts };
}

describe("a block at an allowed start stays where it was put", () => {
  /** Smallest y in micrometres for which (x, y) is at or beyond radius r of the arm's pan axis. */
  const yAt = (x: number, r: number): number => Math.ceil(Math.sqrt(r * r - (x - 38800) ** 2));

  it(
    "grid of the allowed area, its edges and corners, the exclusion circle and the point under the gripper: 100 ticks each",
    () => {
      const points = new Map<string, readonly [number, number]>();
      const add = (x: number, y: number): void => {
        if (wanted(x, y) === "ok") points.set(`${x},${y}`, [x, y]);
      };
      const must = (x: number, y: number): void => {
        expect([x, y, wanted(x, y)]).toEqual([x, y, "ok"]);
        add(x, y);
      };
      for (let x = 160000; x <= 310000; x += 18000) for (let y = -135500; y <= 140000; y += 18000) add(x, y);
      const gridPoints = points.size;
      for (const side of [1, -1]) {
        for (let y = yAt(160000, 150000); y <= 140000; y += 12000) must(160000, side * y); // x edge, inner corner first
        for (let x = 160000; x <= 269000; x += 18000) must(x, side * 140000); // y edges, outer corner first
        must(269667, side * 140000); // the other corner, on the outer radius
        for (const x of [170000, 180000, 188000]) must(x, side * yAt(x, 150000)); // inner radius
        for (const x of [280000, 290000, 300000, 308000]) must(x, side * (yAt(x, 270000) - 1)); // outer radius
      }
      must(188801, 0);
      must(308799, 0);
      // 0.03 m from the target: on the axes and on 3-4-5 triangles.
      for (const [dx, dy] of [[0, -30000], [0, 30000], [-30000, 0], [-18000, -24000], [-18000, 24000], [-24000, -18000], [-24000, 18000], [18000, -24000]] as const) {
        must(280000 + dx, 40000 + dy);
      }
      must(280000, -40000); // under the home gripper
      must(210000, 0);

      const failed: string[] = [];
      for (const [x, y] of points.values()) {
        const r = settle(x, y, 100);
        if (!r.exact || !(r.drift < 1e-4) || !(r.z > 0.0645 && r.z < 0.0653) || r.contacts !== 0) {
          failed.push(`(${x / 1e6}, ${y / 1e6}): ${JSON.stringify(r)}`);
        }
      }
      expect(failed).toEqual([]);
      // Exact counts, so a mistake in the lists above cannot empty the test.
      expect([gridPoints, points.size]).toEqual([106, 158]);
    },
    TIMEOUT_MS,
  );

  it(
    "a block side exactly in line with a table edge near a table corner can jump by up to about 0.13 mm once, then comes back",
    () => {
      // Known exception to the 0.1 mm limit above. The table ends at x = 0.15 and y = +-0.15 and the block is 3 cm wide,
      // so its side is in line with an edge at x = 0.165 and y = +-0.135. The largest jump measured in QA's scans was
      // 0.131 mm, at (0.160455, 0.135); the 0.2 mm limit is QA's choice, with room above that. At y = -0.14, the starts
      // one micrometre either side of x = 0.165 stay under 0.1 mm (last line of this test).
      // The code of c128b08 with its start constant edited does the same, bit for bit: it is the physics, not the reset.
      for (const [x, y] of [[165000, 140000], [165000, -140000], [165000, 139500], [160500, 135000]] as const) {
        const r = settle(x, y, 100);
        expect(r.drift).toBeLessThan(2e-4);
        expect(r.end).toBeLessThan(1e-4);
        expect([r.exact, r.z > 0.0645 && r.z < 0.0653, r.contacts]).toEqual([true, true, 0]);
      }
      for (const x of [164999, 165001]) expect(settle(x, -140000, 100).drift).toBeLessThan(1e-4);
    },
    TIMEOUT_MS,
  );

  it("the contact check can fail: closing the gripper on the block gives block-arm contacts", () => {
    scene.reset([0.28, -0.04]);
    let contacts = 0;
    for (let t = 0; t < 60; t++) {
      scene.tick([0, 0, 1]);
      contacts += blockArmContacts(scene);
    }
    expect(contacts).toBeGreaterThan(0);
  });
});
