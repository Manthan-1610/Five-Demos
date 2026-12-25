/**
 * QA (week 2, day 1): scripted demos from any allowed block start, and proof
 * that the plans from the default start did not change.
 *
 * Every pinned digest and state hash below was computed with the code of
 * commit c128b08, before blockStart existed. For other starts, that code ran
 * with the start edited in its constant BLOCK_START_XY and in the scene file.
 * None of them is output of the code under test; never edit one to make a test
 * pass.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AIM_NOISE_M,
  BLOCK_START_XY,
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  planScriptedDemo,
  runRollout,
  runScriptedDemo,
  syntheticSetPlans,
  type AnySyntheticSetKind,
  type PrototypeSceneExt,
  type ScriptedFamily,
  type ScriptedPlan,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { TIMEOUT_MS } from "./helpersSim.js";

type Start = readonly [number, number];

const FAMILIES: readonly ScriptedFamily[] = ["same", "left", "right"];
const SET_KINDS: readonly AnySyntheticSetKind[] = ["same", "3left2right", "same-spread", "3left2right-spread"];

/** The fields a plan had at c128b08. blockStart is new and checked on its own. */
const OLD_FIELDS = ["seed", "family", "startDelay", "leg1", "leg2", "closeDelay", "openDelay", "settleTicks", "outsideRegion"];

/** SHA-256 over the float bits of every old field of every plan, with the length of each leg. */
function planDigest(plans: readonly ScriptedPlan[]): string {
  const h = createHash("sha256");
  const add = (...v: number[]): void => void h.update(new Uint8Array(Float64Array.from(v).buffer));
  for (const p of plans) {
    add(p.seed, FAMILIES.indexOf(p.family), p.startDelay, p.leg1.length, ...p.leg1, p.leg2.length, ...p.leg2);
    add(p.closeDelay, p.openDelay, p.settleTicks, p.outsideRegion);
  }
  return h.digest("hex");
}

/** 1,200 single plans (half of them with a grasp or release offset, or both) and 800 plans of synthetic sets. */
function defaultStartPlans(): ScriptedPlan[] {
  const plans: ScriptedPlan[] = [];
  for (const family of FAMILIES) {
    for (let i = 0; i < 200; i++) {
      const seed = 700000 + 37 * i;
      plans.push(planScriptedDemo(seed, family));
      const graspOffset: Start = [((i % 21) - 10) / 1000, ((i % 13) - 6) / 1000];
      const releaseOffset: Start = [((i % 17) - 8) / 1000, ((i % 11) - 5) / 1000];
      const options = i % 3 === 0 ? { graspOffset } : i % 3 === 1 ? { releaseOffset } : { graspOffset, releaseOffset };
      plans.push(planScriptedDemo(seed, family, options));
    }
  }
  for (const kind of SET_KINDS) for (let s = 0; s < 40; s++) plans.push(...syntheticSetPlans(5000 + s, kind));
  return plans;
}

/** Length of the longest run of equal consecutive points: the pause, or 1 without one. */
function longestStop(leg: ArrayLike<number>): number {
  let best = 1;
  let run = 1;
  for (let i = 2; i + 1 < leg.length; i += 2) {
    run = leg[i] === leg[i - 2] && leg[i + 1] === leg[i - 1] ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}

const lastPoint = (leg: ArrayLike<number>): [number, number] => [leg[leg.length - 2]!, leg[leg.length - 1]!];

describe("plans from the default block start", () => {
  it("2,000 plans have the same bits as at c128b08", () => {
    const plans = defaultStartPlans();
    expect(plans.length).toBe(2_000);
    for (const p of plans) {
      expect(Object.keys(p).sort()).toEqual([...OLD_FIELDS, "blockStart"].sort());
      expect(p.blockStart).toEqual([0.21, 0]);
    }
    expect(planDigest(plans)).toBe("191f7ebcc23f72b9e5d1a5ce1756e33fe0991c014e84d1546a7e723a34a38c3e");
  });

  it("passing [0.21, 0] gives the same plan as passing nothing", () => {
    const releaseOffset: Start = [0.004, -0.003];
    for (const family of FAMILIES) {
      for (let seed = 40000; seed < 40100; seed++) {
        // toStrictEqual compares numbers with Object.is, so every bit counts.
        expect(planScriptedDemo(seed, family, { blockStart: [0.21, 0] })).toStrictEqual(planScriptedDemo(seed, family));
        expect(planScriptedDemo(seed, family, { blockStart: [0.21, 0], releaseOffset })).toStrictEqual(planScriptedDemo(seed, family, { releaseOffset }));
      }
    }
  });
});

describe("plans from another block start", () => {
  it("blockStart holds the start rounded to 1e-6, and not the caller's array", () => {
    const given: [number, number] = [0.2000004, -0.1000006];
    const plan = planScriptedDemo(7, "same", { blockStart: given });
    expect(plan.blockStart).toEqual([0.2, -0.100001]);
    // The aim is centred on the rounded start, not on the value that was passed.
    expect(plan).toStrictEqual(planScriptedDemo(7, "same", { blockStart: [0.2, -0.100001] }));
    given[0] = 9;
    given[1] = 9;
    expect(plan.blockStart).toEqual([0.2, -0.100001]);
  });

  it("have the same bits as c128b08 plans with its start constant edited", () => {
    const pinned: [Start, string][] = [
      [[0.25, -0.1], "c6d4eba655cac8241e126933b56788a3835bcbf88b1d2c465bed42d80acf3967"],
      [[0.17, 0.1], "e814546660440b1f1514b9e0a2ce5cd51b643a4144fafd46f641ebde25008b80"],
    ];
    for (const [blockStart, digest] of pinned) {
      const plans = FAMILIES.flatMap((family) => Array.from({ length: 40 }, (_, i) => planScriptedDemo(900000 + i, family, { blockStart })));
      expect(planDigest(plans)).toBe(digest);
    }
  });

  it("only the path changes: the grasp aim moves with the start, every draw stays", () => {
    const starts: readonly Start[] = [[0.25, -0.1], [0.17, 0.1], [0.3, -0.02], [0.16, 0.14]];
    for (const blockStart of starts) {
      for (const family of FAMILIES) {
        for (let seed = 50000; seed < 50030; seed++) {
          const base = planScriptedDemo(seed, family);
          const plan = planScriptedDemo(seed, family, { blockStart });
          expect(plan.startDelay).toBe(base.startDelay);
          expect(plan.closeDelay).toBe(base.closeDelay);
          expect(plan.openDelay).toBe(base.openDelay);
          expect(plan.settleTicks).toBe(base.settleTicks);
          // The release aim is around the target, so it does not depend on the start.
          expect(lastPoint(plan.leg2)).toEqual(lastPoint(base.leg2));
          expect(longestStop(plan.leg1)).toBe(longestStop(base.leg1));
          expect(longestStop(plan.leg2)).toBe(longestStop(base.leg2));
          const grasp = lastPoint(plan.leg1);
          const baseGrasp = lastPoint(base.leg1);
          for (const axis of [0, 1] as const) {
            const noise = grasp[axis] - blockStart[axis];
            expect(Math.abs(noise)).toBeLessThanOrEqual(AIM_NOISE_M + 1e-12);
            expect(Math.abs(noise - (baseGrasp[axis] - BLOCK_START_XY[axis]))).toBeLessThan(1e-15);
          }
        }
      }
    }
  });

  it("an invalid start throws, naming the value and the broken rule", () => {
    const bad: [unknown, RegExp][] = [
      [[NaN, 0], /NaN.*finite/],
      [[0.21, Infinity], /Infinity.*finite/],
      [[-Infinity, 0], /-Infinity.*finite/],
      [[], /two finite/],
      [[0.21], /0\.21.*two finite/],
      [[0.21, 0, 0.066], /0\.066.*two finite/],
      [["0.21", 0], /0\.21.*finite/],
      [[null, 0], /finite/],
      [[0.21, undefined], /finite/],
      ["0.21,0", /two finite/],
      [{ 0: 0.21, 1: 0, length: 2 }, /two finite/],
      [null, /two finite/],
      [[0.159, 0], /0\.159.*reach region/],
      [[0.31, 0], /0\.31.*reach region/],
      [[0.2, 0.15], /0\.15.*reach region/],
      [[0.28, 0.04], /0\.28, 0\.04.*target/],
      [[0.28, 0.010001], /0\.010001.*target/],
      [[0.28, 0.0100006], /0\.0100006.*target/], // rounds to 0.010001, inside 3 cm
    ];
    for (const [blockStart, message] of bad) {
      const plan = (): ScriptedPlan => planScriptedDemo(1, "same", { blockStart: blockStart as Start });
      expect(plan, JSON.stringify(blockStart)).toThrow(Error);
      expect(plan, JSON.stringify(blockStart)).toThrow(message);
    }
  });

  it("a start exactly 3 cm from the target is allowed, after rounding", () => {
    expect(planScriptedDemo(1, "same", { blockStart: [0.28, 0.01] }).blockStart).toEqual([0.28, 0.01]);
    expect(planScriptedDemo(1, "same", { blockStart: [0.28, 0.0100004] }).blockStart).toEqual([0.28, 0.01]);
  });
});

describe("demos from another block start", () => {
  let scene: PrototypeSceneExt;
  let second: PrototypeSceneExt;

  beforeAll(async () => {
    const mj = await loadMujoco();
    const files = readPrototypeSceneFiles();
    scene = loadPrototypeScene(mj, files);
    second = loadPrototypeScene(mj, files);
  }, TIMEOUT_MS);

  afterAll(() => {
    scene.delete();
    second.delete();
  });

  /** Start as passed, rounded start, family, seed, and what the edited c128b08 code recorded for the rounded start. */
  const CASES: [Start, Start, ScriptedFamily, number, string, number, "success" | "finish"][] = [
    [[0.25, -0.1], [0.25, -0.1], "left", 101, "c7960877c54ebbc9", 348, "success"],
    [[0.17, 0.1], [0.17, 0.1], "right", 102, "7758be1bc9186631", 265, "success"],
    [[0.3, -0.02], [0.3, -0.02], "same", 103, "a1dc627e376691d0", 187, "success"],
    // This grasp misses the block, so a failed demo is covered too.
    [[0.2, 0.12], [0.2, 0.12], "left", 104, "a0b479d97fd0eaff", 418, "finish"],
    [[0.18, -0.06], [0.18, -0.06], "right", 105, "6c67195e3fc2a0d0", 277, "success"],
    [[0.24, 0.08], [0.24, 0.08], "same", 106, "e734ab39e1aefbab", 237, "success"],
    [[0.2000004, -0.0299996], [0.2, -0.03], "same", 107, "fd915053a1939f31", 198, "success"],
  ];

  for (const [given, start, family, seed, hash, ticks, endReason] of CASES) {
    it(
      `from (${given.join(", ")}), "${family}"`,
      () => {
        const { demo, lifted } = runScriptedDemo(createPrototypeSession(scene), planScriptedDemo(seed, family, { blockStart: given }));
        expect(demo.states[0]!.slice(4, 6)).toEqual(start);
        expect(demo.finalStateHash).toBe(hash);
        expect(demo.actions.length).toBe(ticks);
        expect(demo.endReason).toBe(endReason);
        expect(lifted).toBe(endReason === "success");

        // The recorded actions, run through the shared rollout on a second scene, give the same demo.
        const states: (readonly number[])[] = [];
        const result = runRollout(second, {
          ticks: demo.actions.length,
          blockStart: given,
          success: "report",
          chooseAction: (state, t) => {
            states.push(state);
            return demo.actions[t]!;
          },
        });
        expect(result).toEqual({ success: endReason === "success", grasped: lifted, ticks, finalHash: hash });
        expect(states).toStrictEqual(demo.states);
      },
      TIMEOUT_MS,
    );
  }
});
