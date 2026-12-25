/**
 * QA (week 2, day 2): classifyDemos against the real scene, stepped together
 * tick by tick, in all three vertical schemes; and against a second, separate
 * version of the rule (helpersTraining.ts), because the scene and
 * classifyDemos share VerticalMachine.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Rng } from "../../../src/core/rng.js";
import {
  BLOCK_START_XY,
  STATE_GRIPPER_INDEX,
  VERTICAL_SCHEMES,
  classifyDemos,
  loadMujoco,
  loadPrototypeScene,
  observeState,
  type PrototypeSceneExt,
  type RecordedDemo,
  type TickKind,
  type VerticalScheme,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { SAMPLE_FILES, TIMEOUT_MS } from "./helpersSim.js";
import { actionsOf, fakeDemo, rangeError, readDemos, referenceTrace, type Segment } from "./helpersTraining.js";

const scenes = new Map<VerticalScheme, PrototypeSceneExt>();

beforeAll(async () => {
  const mj = await loadMujoco();
  const files = readPrototypeSceneFiles();
  for (const scheme of VERTICAL_SCHEMES) scenes.set(scheme, loadPrototypeScene(mj, files, { scheme }));
}, TIMEOUT_MS);

afterAll(() => {
  for (const s of scenes.values()) s.delete();
});

interface Recording {
  readonly demo: RecordedDemo;
  /** What the scene says each tick was. */
  readonly truth: TickKind[];
  /** The accepted gripper command before each tick. */
  readonly commandBefore: boolean[];
  readonly endsInSequence: boolean;
}

/** Runs the actions in the scene and notes, tick by tick, what the scene did with them. */
function record(scheme: VerticalScheme, actions: readonly (readonly number[])[], blockStart?: readonly [number, number]): Recording {
  const scene = scenes.get(scheme)!;
  scene.reset(blockStart);
  const states: number[][] = [];
  const truth: TickKind[] = [];
  const commandBefore: boolean[] = [];
  let frozen = 0; // automatic ticks on which the commanded xy moved
  for (const a of actions) {
    states.push(observeState(scene));
    const automatic = scene.autoSequenceActive();
    const command = scene.gripperClosed();
    const from = scene.commandedPosition();
    scene.tick(a);
    const to = scene.commandedPosition();
    const changed = scene.gripperClosed() !== command;
    if (automatic && (changed || to[0] !== from[0] || to[1] !== from[1])) frozen++;
    commandBefore.push(command);
    truth.push(automatic ? "automatic" : changed ? "change" : a[0] !== 0 || a[1] !== 0 ? "moving" : "idle");
  }
  expect(frozen, "automatic ticks on which the scene did not ignore the action").toBe(0);
  return {
    demo: { actions, states, finalStateHash: scene.stateHash(), endReason: "finish" },
    truth,
    commandBefore,
    endsInSequence: scene.autoSequenceActive(),
  };
}

/** Ticks on which two lists differ, as text. */
const differences = (got: readonly unknown[], want: readonly unknown[]): string[] =>
  Array.from({ length: Math.max(got.length, want.length) }, (_, t) => (got[t] === want[t] ? "" : `tick ${t}: ${String(got[t])}, want ${String(want[t])}`)).filter((s) => s !== "");

describe("the ten committed sample demos, replayed in the scene", () => {
  it.each(SAMPLE_FILES)("%s: every tick has the kind the scene shows", { timeout: TIMEOUT_MS }, (file) => {
    const { demos, scheme } = readDemos(file);
    expect([demos.length, scheme]).toEqual([5, "hover-auto"]);
    const kinds = classifyDemos(demos, scheme);
    demos.forEach((demo, i) => {
      const run = record(scheme, demo.actions);
      expect(run.demo.finalStateHash).toBe(demo.finalStateHash);
      expect(run.demo.states).toEqual(demo.states);
      expect(differences(kinds[i]!, run.truth), `demo ${i}`).toEqual([]);
      expect(run.truth.filter((k) => k === "change")).toHaveLength(2);
      expect(run.truth.filter((k) => k === "automatic")).toHaveLength(48 + 46);
    });
  });
});

const flips = (n: number): Segment[] => Array.from({ length: n }, (_, k) => [1, 0, 0, k % 2]);

interface Case {
  readonly name: string;
  readonly segments: readonly Segment[];
  readonly blockStart?: readonly [number, number];
  /** Shows that the run really contains what its name says. sequences: false for fixed-low. */
  readonly contains: (run: Recording, sequences: boolean) => void;
}

/** Ticks of a run that pass a test on (kind, action). */
const count = (run: Recording, test: (kind: TickKind, action: readonly number[], t: number) => boolean): number =>
  run.truth.filter((kind, t) => test(kind, run.demo.actions[t]!, t)).length;
const moves = (a: readonly number[]): boolean => a[0] !== 0 || a[1] !== 0;

const CASES: readonly Case[] = [
  {
    name: "motion during a sequence, and on the change ticks",
    segments: [[3, 0, 0, 0], [60, -0.002, 0.001, 1], [5, 0, 0, 1], [60, 0.002, 0, 0], [3, 0, 0, 0]],
    contains: (run, sequences) => {
      expect(count(run, (k, a) => k === "automatic" && moves(a)) > 0).toBe(sequences);
      expect(count(run, (k, a) => k === "change" && moves(a))).toBe(2);
      expect(count(run, (k) => k === "moving")).toBeGreaterThan(10);
      expect(count(run, (k) => k === "idle")).toBeGreaterThan(5);
    },
  },
  {
    name: "gripper flips during a sequence, back to closed before it ends",
    segments: [[2, 0, 0, 0], [1, 0, 0, 1], ...flips(30), [40, 0, 0, 1]],
    contains: (run, sequences) => {
      expect(count(run, (k, a, t) => k === "automatic" && (a[2] === 1) !== run.commandBefore[t]) > 0).toBe(sequences);
      expect(count(run, (k) => k === "change") === 1).toBe(sequences);
    },
  },
  {
    name: "a gripper flip during a sequence that is still held when it ends",
    segments: [[2, 0, 0, 0], [10, 0, 0, 1], [60, 0, 0, 0], [60, 0.001, 0, 0]],
    contains: (run, sequences) => {
      // Accepted on the first free tick, long after the recorded value flipped (tick 12).
      const changes = run.truth.flatMap((k, t) => (k === "change" ? [t] : []));
      expect(changes).toEqual(sequences ? [2, 2 + 49] : [2, 12]);
    },
  },
  {
    name: "a first tick that is already closed",
    segments: [[55, 0, 0, 1], [5, 0.001, 0.001, 1]],
    contains: (run) => {
      expect(run.demo.actions[0]![2]).toBe(1);
      expect(run.truth[0]).toBe("change");
      expect(run.demo.states[0]![STATE_GRIPPER_INDEX]).toBe(0);
    },
  },
  {
    name: "no toggle at all",
    segments: [[5, 0, 0, 0], [10, -0.002, 0, 0], [5, 0, 0, 0], [10, 0, 0.002, 0]],
    contains: (run) => {
      expect(count(run, (k) => k === "change" || k === "automatic")).toBe(0);
      expect([count(run, (k) => k === "moving"), count(run, (k) => k === "idle")]).toEqual([20, 10]);
    },
  },
  {
    name: "an end in the middle of a sequence",
    segments: [[4, -0.002, 0, 0], [20, 0, 0, 1]],
    contains: (run, sequences) => {
      expect(run.endsInSequence).toBe(sequences);
      expect(count(run, (k) => k === "change")).toBe(1);
    },
  },
  {
    name: "a block start other than the default",
    segments: [[5, -0.002, 0, 0], [55, 0, 0, 1], [5, 0, 0.002, 1]],
    blockStart: [0.2, -0.05],
    contains: (run) => {
      expect(run.demo.states[0]!.slice(4, 6)).toEqual([0.2, -0.05]);
      expect(run.demo.states[0]!.slice(4, 6)).not.toEqual([...BLOCK_START_XY]);
    },
  },
  {
    name: "gripper values that are not 0 or 1, before, during and after a close",
    segments: [[3, 0, 0, 0.5], [3, 0.001, 0, 2], [1, 0, 0, 1], [20, 0, 0, 0.5], [40, 0, 0, NaN], [3, 0, 0.001, -1]],
    contains: (run, sequences) => {
      expect(count(run, (k, a) => k === "change" && a[2] === 1)).toBe(1);
      expect(count(run, (k) => k === "change")).toBe(1);
      expect(count(run, (k, a) => k === "automatic" && a[2] === 0.5) > 0).toBe(sequences);
      expect(run.commandBefore.at(-1)).toBe(true);
    },
  },
];

describe.each(VERTICAL_SCHEMES)("hand-made demos in the scene: %s", (scheme) => {
  it.each(CASES.map((c) => [c.name, c] as const))("%s", { timeout: TIMEOUT_MS }, (_name, { segments, blockStart, contains }) => {
    const run = record(scheme, actionsOf(...segments), blockStart);
    contains(run, scheme !== "fixed-low");
    if (scheme === "fixed-low") expect(run.truth).not.toContain("automatic");
    const kinds = classifyDemos([run.demo], scheme);
    expect(kinds).toHaveLength(1);
    expect(differences(kinds[0]!, run.truth)).toEqual([]);
    // The separate version of the rule agrees with the scene too, jaw state included.
    const reference = referenceTrace(run.demo.actions, scheme);
    expect(differences(reference.kinds, run.truth)).toEqual([]);
    expect(differences(reference.jaw, run.demo.states.map((s) => s[STATE_GRIPPER_INDEX]))).toEqual([]);
  });

  it("hover-drop has a sequence for close and none for open; hover-auto has both; fixed-low has none", { timeout: TIMEOUT_MS }, () => {
    const run = record(scheme, actionsOf([60, 0, 0, 1], [60, 0, 0, 0]));
    const automatic = (from: number): number => run.truth.slice(from, from + 60).filter((k) => k === "automatic").length;
    expect([automatic(0), automatic(60)]).toEqual({ "hover-auto": [48, 46], "fixed-low": [0, 0], "hover-drop": [48, 0] }[scheme]);
  });
});

describe("random demos, without physics", () => {
  /** Holds each gripper value for a while; about a third of the ticks do not move. */
  const randomActions = (rng: Rng): number[][] => {
    const n = 1 + (rng.nextU32() % 300);
    const out: number[][] = [];
    let g = 0;
    for (let t = 0; t < n; t++) {
      if (rng.nextU32() % 25 === 0) g = [0, 1, 1 - g, 0.5][rng.nextU32() % 4]!;
      const still = rng.nextU32() % 3 === 0;
      out.push([still ? 0 : 0.001, still || rng.nextU32() % 2 === 0 ? 0 : -0.002, g]);
    }
    return out;
  };

  it.each(VERTICAL_SCHEMES)("%s: 200 demos in one call match the separate version of the rule; no state passes from one demo to the next", (scheme) => {
    const rng = new Rng(20261224);
    const demos = Array.from({ length: 200 }, (_, i) => fakeDemo(randomActions(rng), scheme, i));
    const want = demos.map((d) => referenceTrace(d.actions, scheme).kinds);
    expect(classifyDemos(demos, scheme)).toEqual(want);
    const seen = new Set(want.flat());
    expect([...seen].sort()).toEqual(scheme === "fixed-low" ? ["change", "idle", "moving"] : ["automatic", "change", "idle", "moving"]);
    expect(want.filter((k) => k.at(-1) === "automatic").length > 10).toBe(scheme !== "fixed-low");
  });

  it("a wrong scheme either throws or gives the same kinds: it never drops the wrong ticks silently", () => {
    const rng = new Rng(7);
    const seen = { thrown: 0, same: 0, different: 0 };
    for (let i = 0; i < 200; i++) {
      const actions = randomActions(rng);
      for (const recorded of VERTICAL_SCHEMES) {
        const demo = fakeDemo(actions, recorded);
        const right = JSON.stringify(classifyDemos([demo], recorded));
        for (const wrong of VERTICAL_SCHEMES.filter((s) => s !== recorded)) {
          let got: string;
          try {
            got = JSON.stringify(classifyDemos([demo], wrong));
          } catch (err) {
            expect(err).toBeInstanceOf(RangeError);
            seen.thrown++;
            continue;
          }
          seen[got === right ? "same" : "different"]++;
        }
      }
    }
    expect(seen.different).toBe(0);
    expect(seen.thrown).toBeGreaterThan(500);
    expect(seen.same).toBeGreaterThan(10);
  });
});

describe("a recorded gripper_closed that disagrees with the scheme", () => {
  /** A copy of the demo with one gripper_closed flipped. */
  const edited = (demo: RecordedDemo, tick: number): RecordedDemo => ({
    ...demo,
    states: demo.states.map((s, t) => (t === tick ? s.map((v, c) => (c === STATE_GRIPPER_INDEX ? 1 - v : v)) : s)),
  });

  it("one edited value in the second demo: names that demo and that tick, whatever the kind of the tick", () => {
    const { demos, scheme } = readDemos(SAMPLE_FILES[0]!);
    const kinds = classifyDemos(demos, scheme)[1]!;
    for (const kind of ["idle", "moving", "change", "automatic"] as const) {
      const tick = kinds.lastIndexOf(kind);
      expect(tick, kind).toBeGreaterThan(0);
      const { message } = rangeError(() => classifyDemos([demos[0]!, edited(demos[1]!, tick), demos[2]!], scheme));
      expect(message).toMatch(new RegExp(`demos\\[1\\] tick ${tick}\\b`));
      expect(message).toContain("gripper_closed");
    }
  });

  it("a hover-auto file read with another scheme: named at the first tick where the jaws differ", () => {
    const { demos } = readDemos(SAMPLE_FILES[0]!);
    const actions = demos[0]!.actions;
    const close = actions.findIndex((a) => a[2] === 1);
    const open = actions.findIndex((a, t) => t > close && a[2] === 0);
    expect(rangeError(() => classifyDemos(demos, "fixed-low")).message).toMatch(new RegExp(`demos\\[0\\] tick ${close + 1}\\b.*fixed-low`));
    expect(rangeError(() => classifyDemos(demos, "hover-drop")).message).toMatch(new RegExp(`demos\\[0\\] tick ${open + 1}\\b.*hover-drop`));
  });

  it("fewer states than actions is an error too, not a guess", () => {
    const demo = fakeDemo(actionsOf([5, 0.001, 0, 0]), "hover-auto");
    expect(rangeError(() => classifyDemos([{ ...demo, states: demo.states.slice(0, 3) }], "hover-auto")).message).toMatch(/demos\[0\] tick 3\b/);
  });
});
