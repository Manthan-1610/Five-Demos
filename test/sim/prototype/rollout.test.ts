/**
 * QA (week 2, day 1): the shared success rule and rollout loop,
 * src/sim/rollout.ts. Limits and expected ticks are written out here as
 * numbers, not read from the module under test.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SuccessHold,
  createPrototypeSession,
  isGrasped,
  loadMujoco,
  loadPrototypeScene,
  observeState,
  planScriptedDemo,
  policyAction,
  runRollout,
  runScriptedDemo,
  successNow,
  type MujocoModule,
  type PrototypeSceneExt,
  type RecordedDemo,
  type RolloutOptions,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { DOCUMENTED_HOME_HASH, TIMEOUT_MS } from "./helpersSim.js";

type Xyz = readonly [number, number, number];
type Xy = readonly [number, number];

/** What the success rule reads. GOOD meets every condition. */
interface View {
  readonly block: Xyz;
  readonly target: Xyz;
  readonly velocity: Xyz;
  readonly jaw: boolean;
  readonly gripper: boolean;
  readonly auto: boolean;
}
const GOOD: View = { block: [0, 0, 0.065], target: [0, 0, 0.05], velocity: [0, 0, 0], jaw: false, gripper: false, auto: false };
/** One nanometre (or nm/s): far below the 1e-6 rounding of a state row, so the rule must use the raw values. */
const NM = 1e-9;

/** Single changes to GOOD, each with the answer the rule must give. Every limit is inclusive. */
const CASES: readonly (readonly [string, Partial<View>, boolean])[] = [
  ["block centred on the target", {}, true],
  ["radius exactly 0.02 along x", { block: [0.02, 0, 0.065] }, true],
  ["radius exactly 0.02 along -y", { block: [0, -0.02, 0.065] }, true],
  ["radius just over 0.02 along x", { block: [0.02 + NM, 0, 0.065] }, false],
  ["radius just over 0.02 along -y", { block: [0, -0.02 - NM, 0.065] }, false],
  ["x and y together inside the radius (0.0198)", { block: [0.014, -0.014, 0.065] }, true],
  ["x and y each inside, together outside (0.0212)", { block: [0.015, 0.015, 0.065] }, false],
  ["the target height does not count", { target: [0, 0, 5] }, true],
  ["block z exactly 0.06", { block: [0, 0, 0.06] }, true],
  ["block z just under 0.06", { block: [0, 0, 0.06 - NM] }, false],
  ["block z exactly 0.07", { block: [0, 0, 0.07] }, true],
  ["block z just over 0.07", { block: [0, 0, 0.07 + NM] }, false],
  ["speed exactly 0.01 along x", { velocity: [0.01, 0, 0] }, true],
  ["speed exactly 0.01 along -y", { velocity: [0, -0.01, 0] }, true],
  ["speed exactly 0.01 along z", { velocity: [0, 0, 0.01] }, true],
  ["speed just over 0.01 along -x", { velocity: [-0.01 - NM, 0, 0] }, false],
  ["speed just over 0.01 along y", { velocity: [0, 0.01 + NM, 0] }, false],
  ["speed just over 0.01 along -z", { velocity: [0, 0, -0.01 - NM] }, false],
  ["speed from three components inside (0.0087)", { velocity: [0.005, -0.005, 0.005] }, true],
  ["speed from three components outside (0.0104)", { velocity: [0.006, -0.006, 0.006] }, false],
  ["gripper commanded closed", { gripper: true }, false],
  ["jaws closed", { jaw: true }, false],
  ["automatic sequence running", { auto: true }, false],
];

function overrides(view: () => View) {
  return {
    blockPosition: () => Float64Array.from(view().block),
    targetPosition: () => Float64Array.from(view().target),
    blockVelocity: () => Float64Array.from(view().velocity),
    jawClosed: () => view().jaw,
    gripperClosed: () => view().gripper,
    autoSequenceActive: () => view().auto,
  };
}

/** A scene without physics: view(k) is what it shows after k ticks. log records the calls that fix the order. */
function fakeScene(view: (ticksDone: number) => View, log: string[] = []): PrototypeSceneExt {
  let ticks = 0;
  const o = overrides(() => view(ticks));
  const scene = {
    ...o,
    reset: (start?: Xy) => {
      ticks = 0;
      log.push(start === undefined ? "reset" : `reset ${start.join(" ")}`);
    },
    tick: (a: ArrayLike<number>) => {
      ticks++;
      log.push(`tick ${Array.from(a).join(" ")}`);
    },
    // Only the state row reads the end effector, only the success rule reads the velocity.
    eePosition: () => {
      log.push("observe");
      return Float64Array.of(ticks, 0, 0);
    },
    blockVelocity: () => {
      log.push("judge");
      return o.blockVelocity();
    },
    stateHash: () => {
      log.push("hash");
      return `hash after ${ticks}`;
    },
  };
  return scene as unknown as PrototypeSceneExt;
}

/** The real scene with the values of the success rule replaced by view(ticks since reset). Physics runs unchanged. */
function scripted(scene: PrototypeSceneExt, view: (ticksDone: number) => View): PrototypeSceneExt {
  const o: Record<PropertyKey, unknown> = overrides(() => view(scene.ticks));
  return new Proxy(scene, {
    get(target, prop) {
      if (Object.hasOwn(o, prop)) return o[prop];
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === "function" ? (v.bind(target) as unknown) : v;
    },
  });
}

function sameRows(a: readonly ArrayLike<number>[], b: readonly ArrayLike<number>[]): boolean {
  return a.length === b.length && a.every((row, i) => row.length === b[i]!.length && Array.from(row).every((v, j) => Object.is(v, b[i]![j])));
}

let mj: MujocoModule;
let files: Map<string, Uint8Array>;
let sceneA: PrototypeSceneExt;
let sceneB: PrototypeSceneExt;

beforeAll(async () => {
  mj = await loadMujoco();
  files = readPrototypeSceneFiles();
  sceneA = loadPrototypeScene(mj, files);
  sceneB = loadPrototypeScene(mj, files);
}, TIMEOUT_MS);

afterAll(() => {
  sceneA?.delete();
  sceneB?.delete();
});

describe("successNow: each limit on it and just past it", () => {
  it.each(CASES)("%s", (_name, change, expected) => {
    expect(successNow(fakeScene(() => ({ ...GOOD, ...change })))).toBe(expected);
  });
});

describe("SuccessHold: 5 ticks in a row", () => {
  const T = true;
  const F = false;
  const feed = (hold: SuccessHold, oks: boolean[]): boolean[] => oks.map((ok) => hold.update(ok));

  it("4 are not enough, the 5th is, and it stays true while the run goes on", () => {
    expect(feed(new SuccessHold(), [T, T, T, T, T, T])).toEqual([F, F, F, F, T, T]);
  });
  it("an interruption after 4 starts the count again", () => {
    expect(feed(new SuccessHold(), [T, T, T, T, F, T, T, T, T, T])).toEqual([F, F, F, F, F, F, F, F, F, T]);
  });
  it("an interruption after the hold ends it", () => {
    expect(feed(new SuccessHold(), [T, T, T, T, T, F, T])).toEqual([F, F, F, F, T, F, F]);
  });
  it("reset() starts the count again", () => {
    const hold = new SuccessHold();
    feed(hold, [T, T, T, T]);
    hold.reset();
    expect(feed(hold, [T, T, T, T, T])).toEqual([F, F, F, F, T]);
  });
});

describe("policyAction and isGrasped: both limits are strict", () => {
  it("a policy output of exactly 0.5 opens, the next double above it closes", () => {
    const above = 0.5 + 2 ** -53;
    expect(above).toBeGreaterThan(0.5);
    expect(policyAction([0.001, -0.002, 0.5])).toEqual([0.001, -0.002, 0]);
    expect(policyAction([0.001, -0.002, above])).toEqual([0.001, -0.002, 1]);
    expect(policyAction([0, 0, 0])).toEqual([0, 0, 0]);
    expect(policyAction([0, 0, 1])).toEqual([0, 0, 1]);
    expect(policyAction(Float32Array.of(0.25, -0.5, 0.5))).toEqual([0.25, -0.5, 0]);
  });
  it("grasped needs block z above 0.075 and the command closed", () => {
    expect(isGrasped(0.075, true)).toBe(false);
    expect(isGrasped(0.075 + NM, true)).toBe(true);
    expect(isGrasped(0.075, false)).toBe(false);
    expect(isGrasped(0.075 + NM, false)).toBe(false);
  });
});

describe("observeState: the 9 values of a state row", () => {
  it("order and rounding to 1e-6, from known values", () => {
    const scene = {
      eePosition: () => Float64Array.of(0.1000004, -0.2000006, 0.3000006),
      jawClosed: () => true,
      gripperClosed: () => false, // the row holds the jaws, not the command
      blockPosition: () => Float64Array.of(0.4000004, 0.5000006, 0.6000004),
      targetPosition: () => Float64Array.of(0.7000006, -0.8000004, 0.9),
    };
    expect(observeState(scene)).toEqual([0.1, -0.200001, 0.300001, 1, 0.4, 0.500001, 0.6, 0.700001, -0.8]);
    expect(observeState({ ...scene, jawClosed: () => false })[3]).toBe(0);
  });

  it(
    "equals session.observe() and the scene accessors at every tick of a grasp",
    () => {
      const session = createPrototypeSession(sceneA);
      session.startDemo();
      session.setCursorTarget(0.21, 0);
      const jaws = new Set<number>();
      let commandAhead = 0;
      for (let t = 0; t < 150; t++) {
        if (t === 45) session.toggleGripper();
        session.advance(1);
        const micro = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;
        const ee = sceneA.eePosition();
        const b = sceneA.blockPosition();
        const g = sceneA.targetPosition();
        const own = [micro(ee[0]!), micro(ee[1]!), micro(ee[2]!), sceneA.jawClosed() ? 1 : 0, micro(b[0]!), micro(b[1]!), micro(b[2]!), micro(g[0]!), micro(g[1]!)];
        expect(sameRows([observeState(sceneA), session.observe()], [own, own])).toBe(true);
        jaws.add(own[3]!);
        if (sceneA.gripperClosed() && !sceneA.jawClosed()) commandAhead++;
      }
      // Premises: the run saw open and closed jaws, and ticks where the command was ahead of the jaws.
      expect([...jaws]).toEqual([0, 1]);
      expect(commandAhead).toBeGreaterThan(0);
      expect(sceneA.blockPosition()[2]!).toBeGreaterThan(0.09);
    },
    TIMEOUT_MS,
  );
});

describe("runRollout: the contract, on a scene without physics", () => {
  const still = (): number[] => [0, 0, 0];
  const BAD: Partial<View> = { velocity: [1, 0, 0] };
  /** Meets the rule only after the listed ticks (1 = after the first tick). */
  const goodAfter = (...ticks: number[]) => (k: number): View => (ticks.includes(k) ? GOOD : { ...GOOD, ...BAD });

  it("order in each tick: observe, chooseAction, tick, judge, afterTick; the hash comes last", () => {
    const log: string[] = [];
    const out = runRollout(fakeScene(() => GOOD, log), {
      ticks: 2,
      blockStart: [0.2, 0.01],
      success: "report",
      chooseAction: (state, t) => {
        log.push(`choose ${t} at ${state[0]}`);
        return [t, 7, 1];
      },
      afterTick: (state, action, t) => log.push(`after ${t} at ${state[0]} action ${Array.from(action).join(" ")}`),
    });
    // "at" is the number of ticks done when the state row was read: the row is from before the tick.
    expect(log).toEqual([
      "reset 0.2 0.01",
      "observe", "choose 0 at 0", "tick 0 7 1", "judge", "after 0 at 0 action 0 7 1",
      "observe", "choose 1 at 1", "tick 1 7 1", "judge", "after 1 at 1 action 1 7 1",
      "hash",
    ]);
    expect(out).toEqual({ success: false, grasped: false, ticks: 2, finalHash: "hash after 2" });
  });

  it("off: success is null, all ticks run and the success rule is never evaluated", () => {
    const log: string[] = [];
    const out = runRollout(fakeScene(() => GOOD, log), { ticks: 20, success: "off", chooseAction: still });
    expect(out).toEqual({ success: null, grasped: false, ticks: 20, finalHash: "hash after 20" });
    expect(log.filter((l) => l === "judge")).toEqual([]);
    expect(log[0]).toBe("reset");
    // Premise: the same scene is judged on every tick in "report".
    const judged: string[] = [];
    runRollout(fakeScene(() => GOOD, judged), { ticks: 20, success: "report", chooseAction: still });
    expect(judged.filter((l) => l === "judge").length).toBe(20);
  });

  it("report: runs all ticks and stays true after the block has left the target", () => {
    const out = runRollout(fakeScene(goodAfter(3, 4, 5, 6, 7)), { ticks: 12, success: "report", chooseAction: still });
    expect(out).toEqual({ success: true, grasped: false, ticks: 12, finalHash: "hash after 12" });
  });

  it("4 ticks, a break and 4 ticks are not a success", () => {
    for (const success of ["report", "stop"] as const) {
      const out = runRollout(fakeScene(goodAfter(1, 2, 3, 4, 6, 7, 8, 9)), { ticks: 12, success, chooseAction: still });
      expect([out.success, out.ticks]).toEqual([false, 12]);
    }
  });

  it("stop: ends with the tick that completes the hold, afterTick included", () => {
    const after: number[] = [];
    const out = runRollout(fakeScene(goodAfter(3, 4, 5, 6, 7)), { ticks: 12, success: "stop", chooseAction: still, afterTick: (_s, _a, t) => after.push(t) });
    expect(out).toEqual({ success: true, grasped: false, ticks: 7, finalHash: "hash after 7" });
    expect(after).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("the state right after the reset does not count towards the hold", () => {
    const out = runRollout(fakeScene(goodAfter(0, 1, 2, 3, 4)), { ticks: 8, success: "report", chooseAction: still });
    expect(out.success).toBe(false);
  });

  it("nothing carries over from one rollout to the next", () => {
    const scene = fakeScene(goodAfter(1, 2, 3, 4));
    const run = (): boolean | null => runRollout(scene, { ticks: 4, success: "report", chooseAction: still }).success;
    expect([run(), run(), run()]).toEqual([false, false, false]);
  });

  it("grasped uses the rounded z and the command from before the tick", () => {
    const grasped = (view: (k: number) => View, chooseAction: RolloutOptions["chooseAction"] = still): boolean =>
      runRollout(fakeScene(view), { ticks: 5, success: "off", chooseAction }).grasped;
    const at = (tick: number, z: number, gripper = true) => (k: number): View => (k === tick ? { ...GOOD, block: [0, 0, z], gripper } : GOOD);
    expect(grasped(at(4, 0.08))).toBe(true); // before the last tick
    expect(grasped(at(5, 0.08))).toBe(false); // only after the last tick
    expect(grasped(at(2, 0.08, false))).toBe(false); // lifted, but commanded open
    expect(grasped(at(2, 0.0750004))).toBe(false); // rounds to 0.075, which is not above it
    expect(grasped(at(2, 0.0750006))).toBe(true); // rounds to 0.075001
    // Checked before chooseAction: a scene that looks grasped only from then on does not count.
    let chosen = false;
    const late = (): View => (chosen ? { ...GOOD, block: [0, 0, 0.08], gripper: true } : GOOD);
    const out = runRollout(fakeScene(late), {
      ticks: 1,
      success: "off",
      chooseAction: () => {
        chosen = true;
        return [0, 0, 0];
      },
    });
    expect(out.grasped).toBe(false);
  });

  it("0 ticks: resets only, on a fake and on the real scene", () => {
    let calls = 0;
    const count = (): number[] => {
      calls++;
      return [0, 0, 0];
    };
    for (const [success, expected] of [["off", null], ["report", false], ["stop", false]] as const) {
      const options = { ticks: 0, success, chooseAction: count, afterTick: count };
      expect(runRollout(fakeScene(() => GOOD), options)).toEqual({ success: expected, grasped: false, ticks: 0, finalHash: "hash after 0" });
      sceneA.tick([0.005, 0, 1]);
      expect(runRollout(sceneA, options)).toEqual({ success: expected, grasped: false, ticks: 0, finalHash: DOCUMENTED_HOME_HASH });
    }
    expect(calls).toBe(0);
  });

  it("a bad tick count throws before the scene changes", () => {
    sceneA.reset([0.2, -0.05]);
    for (let t = 0; t < 20; t++) sceneA.tick([-0.002, 0.001, t > 5 ? 1 : 0]);
    const before = [sceneA.stateHash(), sceneA.ticks, sceneA.autoPhase()];
    expect(before[2]).not.toBe("idle");
    for (const ticks of [-1, 1.5, NaN, Infinity]) {
      expect(() => runRollout(sceneA, { ticks, success: "off", chooseAction: still })).toThrow(/ticks/);
    }
    expect([sceneA.stateHash(), sceneA.ticks, sceneA.autoPhase()]).toEqual(before);
  });
});

/** Replays a session's recorded actions through runRollout in "stop" mode, with room for 50 more ticks. */
function rolloutOf(scene: PrototypeSceneExt, demo: RecordedDemo, blockStart: Xy | undefined, ticks: number) {
  const states: (readonly number[])[] = [];
  const result = runRollout(scene, {
    ticks,
    ...(blockStart === undefined ? {} : { blockStart }),
    success: "stop",
    chooseAction: (state, t) => {
      states.push(state);
      return demo.actions[t] ?? [0, 0, 0];
    },
  });
  return { result, states };
}

describe("a session recording and runRollout judge the same actions alike", () => {
  it.each([
    { start: [0.21, 0], seed: 3, release: [0, 0], success: true },
    { start: [0.2, -0.05], seed: 5, release: [0, 0], success: true },
    { start: [0.25, -0.03], seed: 8, release: [0, 0], success: true },
    { start: [0.23, 0.05], seed: 11, release: [0, 0], success: true },
    // Released 4 cm from the target centre, so the rule is never met.
    { start: [0.21, 0], seed: 3, release: [-0.04, 0], success: false },
    { start: [0.2, -0.05], seed: 5, release: [-0.04, 0], success: false },
  ] as const)(
    "scripted demo from $start with release offset $release: success $success",
    ({ start, seed, release, success }) => {
      const session = createPrototypeSession(sceneA);
      const run = runScriptedDemo(session, planScriptedDemo(seed, "same", { blockStart: start, releaseOffset: release }));
      const demo = run.demo;
      const n = demo.actions.length;
      expect(run.lifted).toBe(true); // premise: a real pick, not a block left where it was
      expect(demo.endReason).toBe(success ? "success" : "finish");
      // A success must end the rollout by itself, well before its tick limit.
      const { result, states } = rolloutOf(sceneB, demo, start, success ? n + 50 : n);
      expect(result).toEqual({ success, grasped: true, ticks: n, finalHash: demo.finalStateHash });
      expect(sameRows(states, demo.states)).toBe(true);
    },
    TIMEOUT_MS,
  );

  /** Tick limit of the boundary runs. */
  const N = 12;
  /** Records a session on a scripted scene, then feeds its actions to runRollout on a second one. */
  const both = (view: (k: number) => View) => {
    const session = createPrototypeSession(scripted(sceneA, view));
    session.startDemo();
    for (let t = 0; t < N && session.recording; t++) session.advance(1);
    if (session.recording) session.finishDemo();
    const demo = session.demos()[0]!;
    const { result, states } = rolloutOf(scripted(sceneB, view), demo, undefined, N);
    expect(result.finalHash).toBe(demo.finalStateHash);
    expect(sameRows(states, demo.states)).toBe(true);
    return { session: [demo.endReason === "success", demo.actions.length], rollout: [result.success, result.ticks] };
  };
  const agreed = (success: boolean, ticks: number) => ({ session: [success, ticks], rollout: [success, ticks] });

  it.each(CASES)(
    "boundary: %s",
    (_name, change, ok) => {
      // Held all the time: success at tick 5, or never within the 12 ticks.
      const always = { ...GOOD, ...change };
      expect(both(() => always)).toEqual(ok ? agreed(true, 5) : agreed(false, N));
      // Shown once, after tick 3: it breaks the run (success at 3 + 5 = 8) unless it meets the rule.
      expect(both((k) => (k === 3 ? always : GOOD))).toEqual(agreed(true, ok ? 5 : 8));
    },
    TIMEOUT_MS,
  );

  it("4 ticks in a row do not end either, 5 end both on the 5th", () => {
    const bad = { ...GOOD, block: [0.03, 0, 0.065] as const };
    const good = (...ticks: number[]) => (k: number): View => (ticks.includes(k) ? GOOD : bad);
    expect(both(good(3, 4, 5, 6))).toEqual(agreed(false, N));
    expect(both(good(1, 2, 3, 4, 6, 7, 8, 9))).toEqual(agreed(false, N));
    expect(both(good(3, 4, 5, 6, 7))).toEqual(agreed(true, 7));
    expect(both(good(1, 2, 3, 4, 6, 7, 8, 9, 10))).toEqual(agreed(true, 10));
    expect(both(good(8, 9, 10, 11, 12))).toEqual(agreed(true, N)); // on the last allowed tick
    expect(both(good(0, 1, 2, 3, 4))).toEqual(agreed(false, N)); // the start state does not count
  });

  it("the count of ticks in a row starts again with each recording, after a finish and after a discard", () => {
    const session = createPrototypeSession(scripted(sceneA, () => GOOD));
    for (const stop of [() => session.finishDemo(), () => session.undoDemo()]) {
      session.startDemo();
      session.advance(4); // one short of a success
      expect(session.recording).toBe(true);
      stop();
      session.startDemo();
      session.advance(N);
      expect(session.recording).toBe(false);
      const demo = session.demos()[session.demoCount - 1]!;
      expect([demo.endReason, demo.actions.length]).toEqual(["success", 5]);
    }
  });
});

describe("rollouts are deterministic from any start", () => {
  const STARTS: readonly Xy[] = [[0.21, 0], [0.2, -0.05], [0.25, -0.03], [0.17, 0.12], [0.23, 0.05], [0.29, -0.06], [0.28, -0.04]];
  /** Moves towards the default start, closes, moves on and opens: 220 ticks. */
  const fixed = (_state: readonly number[], t: number): number[] => {
    if (t < 30) return [-0.0023, 0.0013, 0];
    if (t < 90) return [0, 0, 1];
    if (t < 120) return [0.002, 0.0015, 1];
    return [0, 0, 0];
  };

  it(
    "same final hash and state rows again on the same scene and on a fresh one; different starts differ",
    () => {
      const run = (scene: PrototypeSceneExt, blockStart: Xy) => {
        const rows: (readonly number[])[] = [];
        const out = runRollout(scene, { ticks: 220, blockStart, success: "report", chooseAction: fixed, afterTick: (s) => rows.push(s) });
        return { out, rows };
      };
      const first = STARTS.map((s) => run(sceneA, s));
      const again = [...STARTS].reverse().map((s) => run(sceneA, s)).reverse(); // other order: no memory of the rollout before
      const hashes = first.map((r) => r.out.finalHash);
      STARTS.forEach((start, i) => {
        const fresh = loadPrototypeScene(mj, files);
        try {
          for (const other of [again[i]!, run(fresh, start)]) {
            expect(other.out).toEqual(first[i]!.out);
            expect(sameRows(other.rows, first[i]!.rows)).toBe(true);
          }
        } finally {
          fresh.delete();
        }
      });
      expect(new Set(hashes).size).toBe(STARTS.length);
      // Premise: the gripper commands matter; at least one of these rollouts lifts the block, and not all do.
      expect(new Set(first.map((r) => r.out.grasped))).toEqual(new Set([true, false]));
    },
    TIMEOUT_MS,
  );
});
