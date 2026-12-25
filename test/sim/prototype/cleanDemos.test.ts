/**
 * QA (week 2, day 2): cleanDemos: the pinned counts of the four committed demo
 * files, exactly the kept rows in order without padding or repeats, the change
 * marks, idle ticks in the middle of a demo, and the error cases. No physics
 * and no training.
 */
import { describe, expect, it } from "vitest";
import {
  ACTION_SIZE,
  ACTION_STD_FLOORS,
  STATE_SIZE,
  STATE_STD_FLOORS,
  classifyDemos,
  cleanDemos,
  type CleanDemos,
  type RecordedDemo,
  type VerticalScheme,
} from "../../../src/sim/index.js";
import { SAMPLE_FILES, sameBits } from "./helpersSim.js";
import { actionsOf, fakeDemo, rangeError, readDemos, referenceTrace } from "./helpersTraining.js";

/** Everything about the rows that must hold for any input. Returns the kept (demo, tick) pairs. */
function checkRows(demos: readonly RecordedDemo[], scheme: VerticalScheme): { clean: CleanDemos; rows: [number, number][] } {
  const clean = cleanDemos(demos, scheme);
  const { dataset, counts, isChange } = clean;
  const kinds = classifyDemos(demos, scheme);
  expect(kinds).toEqual(demos.map((d) => referenceTrace(d.actions, scheme).kinds));
  const rows = kinds.flatMap((ks, i) => ks.flatMap((k, t): [number, number][] => (k === "change" || k === "moving" ? [[i, t]] : [])));
  for (let r = 1; r < rows.length; r++) {
    const [a, b] = [rows[r - 1]!, rows[r]!];
    if (!(a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]))) throw new Error(`row ${r} is not after row ${r - 1}`);
  }

  expect(counts.kept).toBe(rows.length);
  expect(counts.automatic + counts.idle + counts.moving + counts.closes + counts.opens).toBe(counts.total);
  expect(counts.moving + counts.closes + counts.opens).toBe(counts.kept);
  expect(counts.total).toBe(demos.reduce((n, d) => n + d.actions.length, 0));

  expect([dataset.count, dataset.inputSize, dataset.outputSize]).toEqual([rows.length, STATE_SIZE, ACTION_SIZE]);
  const wantInputs = Float64Array.from(rows.flatMap(([i, t]) => [...demos[i]!.states[t]!]));
  const wantTargets = Float64Array.from(rows.flatMap(([i, t]) => [...demos[i]!.actions[t]!]));
  expect(dataset.inputs.length).toBe(rows.length * STATE_SIZE);
  expect(dataset.targets.length).toBe(rows.length * ACTION_SIZE);
  expect(sameBits(dataset.inputs, wantInputs), "inputs are the recorded states").toBe(true);
  expect(sameBits(dataset.targets, wantTargets), "targets are the recorded actions").toBe(true);

  expect(isChange).toEqual(rows.map(([i, t]) => kinds[i]![t] === "change"));
  expect(dataset.binaryOutputs).toEqual([2]);
  expect(dataset.inputFloors).toEqual(STATE_STD_FLOORS);
  expect(dataset.targetFloors).toEqual(ACTION_STD_FLOORS);
  return { clean, rows };
}

describe("the four committed files", () => {
  /** Counted a second time by a script that shares no code with src/sim/vertical.ts or training.ts. */
  it.each([
    ["founder-2026-12-23", { total: 2180, automatic: 470, idle: 808, moving: 892, closes: 5, opens: 5, kept: 902 }],
    ["founder-2026-12-24", { total: 1485, automatic: 470, idle: 662, moving: 343, closes: 5, opens: 5, kept: 353 }],
    ["sample-same", { total: 1034, automatic: 470, idle: 277, moving: 277, closes: 5, opens: 5, kept: 287 }],
    ["sample-3left2right", { total: 1298, automatic: 470, idle: 277, moving: 541, closes: 5, opens: 5, kept: 551 }],
  ])("%s: counts, and exactly the kept rows in order", (name, counts) => {
    const { demos, scheme } = readDemos(`bench/prototype/${name}.demos.json`);
    expect(scheme).toBe("hover-auto");
    const { clean } = checkRows(demos, scheme);
    expect(clean.counts).toEqual(counts);
    expect(clean.isChange.filter(Boolean)).toHaveLength(10);
  });

  it("both sample files together: 838 rows, the rows of the first followed by those of the second", () => {
    const [a, b] = SAMPLE_FILES.map((f) => readDemos(f));
    const { clean } = checkRows([...a!.demos, ...b!.demos], a!.scheme);
    expect(clean.dataset.count).toBe(838);
    const parts = [a!, b!].map((f) => cleanDemos(f.demos, f.scheme));
    expect(sameBits(clean.dataset.inputs, Float64Array.from(parts.flatMap((p) => [...p.dataset.inputs])))).toBe(true);
    expect(clean.isChange).toEqual(parts.flatMap((p) => [...p.isChange]));
  });
});

describe("no padding and no repeats, at any size", () => {
  it.each([1, 2, 63, 64, 65, 100, 129])("%i moving ticks give exactly that many rows", (n) => {
    const { clean } = checkRows([fakeDemo(actionsOf([4, 0, 0, 0], [n, 0.001, -0.001, 0], [4, 0, 0, 0]), "hover-auto")], "hover-auto");
    expect(clean.counts).toEqual({ total: n + 8, automatic: 0, idle: 8, moving: n, closes: 0, opens: 0, kept: n });
  });

  it("a single gripper change is one sample", () => {
    const { clean } = checkRows([fakeDemo([[0, 0, 1]], "hover-auto")], "hover-auto");
    expect([clean.dataset.count, clean.counts.closes, clean.isChange]).toEqual([1, 1, [true]]);
  });

  it("several demos, one of them with nothing to keep", () => {
    const demos = [
      fakeDemo(actionsOf([3, 0.001, 0, 0], [60, 0, 0, 1], [2, 0, 0.001, 1]), "hover-auto", 0),
      fakeDemo(actionsOf([9, 0, 0, 0]), "hover-auto", 1),
      fakeDemo(actionsOf([1, 0.001, 0.001, 0]), "hover-auto", 2),
    ];
    const { rows } = checkRows(demos, "hover-auto");
    expect(rows).toEqual([[0, 0], [0, 1], [0, 2], [0, 3], [0, 63], [0, 64], [2, 0]]);
  });

  it.each(["fixed-low", "hover-drop"] as const)("%s", (scheme) => {
    const demo = fakeDemo(actionsOf([2, 0, 0, 0], [60, 0.001, 0, 1], [3, 0, 0, 1], [30, 0, 0.001, 0]), scheme);
    const { clean } = checkRows([demo], scheme);
    expect(clean.counts).toEqual({ total: 95, automatic: scheme === "fixed-low" ? 0 : 48, idle: 5, moving: scheme === "fixed-low" ? 88 : 40, closes: 1, opens: 1, kept: scheme === "fixed-low" ? 90 : 42 });
  });
});

describe("change marks come from the classification, not from neighbouring rows", () => {
  it("a demo boundary neither creates nor hides a change", () => {
    // The gripper column of the kept rows is 0 1 1 | 0 | 1 1 | 1: demo 1 starts open after a closed
    // end (no change), demo 3 closes on its first tick after another closed end (a change).
    const demos = [
      fakeDemo(actionsOf([1, 0.001, 0, 0], [50, 0, 0, 1], [1, 0.001, 0, 1]), "hover-auto", 0),
      fakeDemo(actionsOf([1, 0.001, 0, 0]), "hover-auto", 1),
      fakeDemo(actionsOf([50, 0, 0, 1], [1, 0.001, 0, 1]), "hover-auto", 2),
      fakeDemo(actionsOf([3, 0, 0, 1]), "hover-auto", 3),
    ];
    const { clean } = checkRows(demos, "hover-auto");
    expect(Array.from({ length: 7 }, (_, r) => clean.dataset.targets[3 * r + 2])).toEqual([0, 1, 1, 0, 1, 1, 1]);
    expect(clean.isChange).toEqual([false, true, false, false, true, false, true]);
    expect(clean.counts).toMatchObject({ closes: 3, opens: 0 });
  });

  it("a demo that ends in the middle of a sequence does not affect the next one", () => {
    const cut = fakeDemo(actionsOf([1, 0.001, 0, 0], [10, 0, 0, 1]), "hover-auto", 0);
    const next = fakeDemo(actionsOf([5, 0.001, 0, 0]), "hover-auto", 1);
    const { clean, rows } = checkRows([cut, next], "hover-auto");
    expect(rows).toEqual([[0, 0], [0, 1], [1, 0], [1, 1], [1, 2], [1, 3], [1, 4]]);
    expect(clean.counts.automatic).toBe(9);
  });

  it("a change that also moves counts as a change, not as moving", () => {
    const { clean } = checkRows([fakeDemo(actionsOf([60, 0.001, 0, 1], [60, 0, -0.001, 0]), "hover-auto")], "hover-auto");
    expect(clean.counts).toEqual({ total: 120, automatic: 94, idle: 0, moving: 24, closes: 1, opens: 1, kept: 26 });
  });
});

describe("idle ticks", () => {
  it("are dropped in the middle of a demo too, also in a pause directly before a click", () => {
    const actions = actionsOf(
      [2, 0, 0, 0], // 0-1 idle
      [2, 0.001, 0, 0], // 2-3 moving
      [3, 0, 0, 0], // 4-6 idle: a pause in the middle
      [1, 0, 0.001, 0], // 7 moving
      [4, 0, 0, 0], // 8-11 idle: the pause directly before the click
      [1, 0, 0, 1], // 12 close
      [48, 0, 0, 1], // 13-60 automatic
      [2, 0, 0, 1], // 61-62 idle
      [1, 0.001, 0, 1], // 63 moving
      [2, 0, 0, 1], // 64-65 idle: before the opening click
      [1, 0, 0, 0], // 66 open
    );
    const { rows, clean } = checkRows([fakeDemo(actions, "hover-auto")], "hover-auto");
    expect(rows.map(([, t]) => t)).toEqual([2, 3, 7, 12, 63, 66]);
    expect(clean.isChange).toEqual([false, false, false, true, false, true]);
  });

  it("idle means exactly zero: 1e-9 m on either axis is moving, -0 is not", () => {
    const actions = [[1e-9, 0, 0], [0, -1e-9, 0], [Number.MIN_VALUE, 0, 0], [0, 0, 0], [-0, -0, 0]];
    const { rows, clean } = checkRows([fakeDemo(actions, "hover-auto")], "hover-auto");
    expect(rows.map(([, t]) => t)).toEqual([0, 1, 2]);
    expect(clean.counts).toMatchObject({ moving: 3, idle: 2 });
  });
});

describe("errors are a RangeError with a one-line message", () => {
  it("an empty demo list", () => {
    expect(rangeError(() => cleanDemos([], "hover-auto")).message).toMatch(/no demos/);
  });

  it("only idle ticks, or no ticks at all", () => {
    const idle = fakeDemo(actionsOf([7, 0, 0, 0]), "hover-auto");
    expect(rangeError(() => cleanDemos([idle, idle], "hover-auto")).message).toMatch(/no samples left.*\b14\b/);
    expect(rangeError(() => cleanDemos([fakeDemo([], "hover-auto")], "hover-auto")).message).toMatch(/no samples left/);
  });

  it("a scheme the file was not recorded with, or an edited gripper_closed", () => {
    const { demos, scheme } = readDemos(SAMPLE_FILES[1]!);
    expect(rangeError(() => cleanDemos(demos, "fixed-low")).message).toMatch(/demos\[0\] tick \d+/);
    const states = demos[1]!.states.map((s, t) => (t === 7 ? s.map((v, c) => (c === 3 ? 1 - v : v)) : s));
    expect(rangeError(() => cleanDemos([demos[0]!, { ...demos[1]!, states }], scheme)).message).toMatch(/demos\[1\] tick 7\b/);
  });
});
