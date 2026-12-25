import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fitNormalizer } from "../src/core/normalize.js";
import { policyHash } from "../src/core/policy.js";
import { Trainer, trainPolicy, type Dataset, type TrainConfig } from "../src/core/train.js";
import {
  ACTION_LAYOUT,
  ACTION_SIZE,
  ACTION_STD_FLOORS,
  STATE_LAYOUT,
  STATE_SIZE,
  STATE_STD_FLOORS,
  cleanDemos,
  parseDemoFile,
} from "../src/sim/index.js";

/**
 * Normalizer floors: a column with a floor f > 0 gets std = max(measured, f),
 * also when it is constant; without a floor, or with 0, the rule from before
 * floors existed applies bit for bit.
 *
 * Trained weights without floors are pinned elsewhere: the toy weights in
 * train.test.ts and the demo weights in web/demoPolicy.test.ts.
 */

const ROWS = 7;
const COLS = 5;
/** Columns: ordinary; exactly constant; spread 0.1 micrometres (below 1e-6); spread 2 micrometres; binary. */
const X = Float64Array.from([
  0.21, 0.1, 0.1000001, 0.099998, 0,
  -0.04, 0.1, 0.1, 0.100001, 1,
  0.33, 0.1, 0.1000002, 0.100003, 1,
  0.07, 0.1, 0.1, 0.099999, 0,
  0.185, 0.1, 0.1000001, 0.100002, 1,
  -0.12, 0.1, 0.1, 0.1, 1,
  0.26, 0.1, 0.1000002, 0.099997, 1,
]);
const ORDINARY = 0;
const CONSTANT = 1;
const TINY = 2;
const MICROMETRES = 3;

/** What fitNormalizer returned for X at commit 4865f52, before it knew floors. */
const MEAN_BEFORE = [0.12785714285714286, 0.09999999999999999, 0.10000008571428572, 0.09999999999999999, 0.7142857142857143];
const STD_BEFORE = [0.15179537784364147, 1, 1, 0.0000019999999999970438, 0.45175395145262565];

const CFG: TrainConfig = { hidden: [8], epochs: 5, batchSize: 3, learningRate: 0.01, seed: 5 };

/** Two continuous outputs (the second constant) and a binary one. */
function dataset(floors: Pick<Dataset, "inputFloors" | "targetFloors"> = {}): Dataset {
  return {
    inputs: X.slice(),
    targets: Float64Array.from([0.001, 0, 0, 0.002, 0, 1, -0.001, 0, 1, 0, 0, 0, 0.004, 0, 1, 0.003, 0, 0, -0.002, 0, 1]),
    inputSize: COLS,
    outputSize: 3,
    count: ROWS,
    binaryOutputs: [2],
    ...floors,
  };
}

const zeros = (n: number): number[] => new Array<number>(n).fill(0);
const hashOf = (d: Dataset): string => policyHash(trainPolicy(d, CFG).policy);
/** The normalizers a Trainer really uses. */
const untrained = (d: Dataset) => new Trainer(d, CFG).policy();

describe("fitNormalizer without floors", () => {
  it.each([
    ["no floors", undefined],
    ["all-zero floors", zeros(COLS)],
  ])("%s: the same bits as before floors existed", (_name, floors) => {
    const n = fitNormalizer(X, ROWS, COLS, floors);
    expect(Array.from(n.mean)).toStrictEqual(MEAN_BEFORE);
    expect(Array.from(n.std)).toStrictEqual(STD_BEFORE);
  });

  it("trains to the same policy with no floors and with all-zero floors", () => {
    const plain = hashOf(dataset());
    expect(hashOf(dataset({ inputFloors: zeros(COLS), targetFloors: zeros(3) }))).toBe(plain);
    // Not vacuous: a floor that bites does change the policy.
    expect(hashOf(dataset({ inputFloors: [0, 0.01, 0, 0, 0] }))).not.toBe(plain);
    expect(hashOf(dataset({ targetFloors: [0, 0.0005, 0] }))).not.toBe(plain);
  });
});

describe("fitNormalizer with floors", () => {
  it("gives a constant column and one that varies by micrometres the same std: the floor", () => {
    const { std } = fitNormalizer(X, ROWS, COLS, [0.01, 0.01, 0.01, 0.01, 0.01]);
    expect(std[CONSTANT]).toBe(0.01);
    expect(std[TINY]).toBe(0.01);
    expect(std[MICROMETRES]).toBe(0.01);
  });

  it("keeps the measured std, bit for bit, of a column above its floor", () => {
    const { std } = fitNormalizer(X, ROWS, COLS, [0.01, 0.01, 0.01, 1e-6, 0.25]);
    expect(std[ORDINARY]).toBe(STD_BEFORE[ORDINARY]);
    expect(std[MICROMETRES]).toBe(STD_BEFORE[MICROMETRES]);
    expect(std[4]).toBe(STD_BEFORE[4]);
  });

  it("applies per column, uses a floor below 1e-6 as given, and never changes the mean", () => {
    const { mean, std } = fitNormalizer(X, ROWS, COLS, [0.5, 0, 0.002, 0, 0]);
    expect(Array.from(std)).toStrictEqual([0.5, 1, 0.002, STD_BEFORE[3], STD_BEFORE[4]]);
    expect(Array.from(mean)).toStrictEqual(MEAN_BEFORE);
    expect(fitNormalizer(X, ROWS, COLS, [0, 1e-9, 0, 0, 0]).std[CONSTANT]).toBe(1e-9);
  });

  it("reaches the policy through Dataset.inputFloors and targetFloors", () => {
    const p = untrained(dataset({ inputFloors: [0.01, 0.01, 0.01, 0.01, 0.25], targetFloors: [0.0005, 0.0005, 0] }));
    expect(Array.from(p.input.std)).toStrictEqual([STD_BEFORE[0], 0.01, 0.01, 0.01, STD_BEFORE[4]]);
    expect(p.output.std[0]).toBe(untrained(dataset()).output.std[0]);
    expect(p.output.std[1]).toBe(0.0005);
  });

  it.each([0.25, 0.7, 3])("leaves a binary output at mean 0, std 1 with a floor of %d", (floor) => {
    const p = untrained(dataset({ targetFloors: [0, 0, floor] }));
    expect(p.output.mean[2]).toBe(0);
    expect(p.output.std[2]).toBe(1);
    expect(hashOf(dataset({ targetFloors: [0, 0, floor] }))).toBe(hashOf(dataset()));
  });
});

describe("invalid floors", () => {
  // Each case turns a valid list into a bad one; the message must name the reason.
  const BAD: readonly (readonly [string, (ok: number[]) => number[], RegExp])[] = [
    ["too short", (ok) => ok.slice(1), /\d+ floors for \d+ columns/],
    ["too long", (ok) => [...ok, 0], /\d+ floors for \d+ columns/],
    ["empty", () => [], /0 floors for \d+ columns/],
    ["negative", (ok) => [ok[0]!, -0.01, ...ok.slice(2)], /column 1 is -0\.01/],
    ["NaN", (ok) => [ok[0]!, Number.NaN, ...ok.slice(2)], /column 1 is NaN/],
    ["Infinity", (ok) => [ok[0]!, Number.POSITIVE_INFINITY, ...ok.slice(2)], /column 1 is Infinity/],
    // The binary output's floor is never used, but it is still checked.
    ["NaN in the last column", (ok) => [...ok.slice(0, -1), Number.NaN], /column \d is NaN/],
  ];

  function expectRangeError(f: () => unknown, message: RegExp): void {
    expect(f).toThrow(RangeError);
    expect(f).toThrow(message);
  }

  it.each(BAD)("%s: a RangeError from fitNormalizer and from a Dataset, for inputs and targets", (_name, spoil, message) => {
    expectRangeError(() => fitNormalizer(X, ROWS, COLS, spoil(zeros(COLS))), message);
    for (const train of [(d: Dataset) => trainPolicy(d, CFG), (d: Dataset) => new Trainer(d, CFG)]) {
      expectRangeError(() => train(dataset({ inputFloors: spoil(zeros(COLS)) })), message);
      expectRangeError(() => train(dataset({ inputFloors: spoil(zeros(COLS)) })), /inputFloors/);
      expectRangeError(() => train(dataset({ targetFloors: spoil(zeros(3)) })), message);
      expectRangeError(() => train(dataset({ targetFloors: spoil(zeros(3)) })), /targetFloors/);
    }
  });
});

describe("floors of the demo layout", () => {
  it("are pinned, one per column", () => {
    expect(STATE_STD_FLOORS).toStrictEqual([0.01, 0.01, 0.001, 0.25, 0.01, 0.01, 0.01, 0.01, 0.01]);
    expect(ACTION_STD_FLOORS).toStrictEqual([0.0005, 0.0005, 0]);
    expect(STATE_STD_FLOORS.length).toBe(STATE_SIZE);
    expect(ACTION_STD_FLOORS.length).toBe(ACTION_SIZE);
  });

  // Scripted sample files only: nothing here may fit a policy to a person's recording.
  it.each(["sample-same", "sample-3left2right"])("%s, cleaned: only ee_z (to 1 mm), target_x and target_y (to 10 mm) are raised", (name) => {
    const parsed = parseDemoFile(readFileSync(new URL(`../bench/prototype/${name}.demos.json`, import.meta.url), "utf8"));
    if (!parsed.ok) throw new Error(parsed.error);
    const { dataset: clean } = cleanDemos(parsed.demos, parsed.scheme);
    const withFloors = untrained(clean);
    const without = untrained({ ...clean, inputFloors: zeros(STATE_SIZE), targetFloors: zeros(ACTION_SIZE) });
    const changed = STATE_LAYOUT.filter((_, k) => withFloors.input.std[k] !== without.input.std[k]);
    expect(changed).toStrictEqual(["ee_z", "target_x", "target_y"]);
    expect(changed.map((column) => withFloors.input.std[STATE_LAYOUT.indexOf(column)])).toStrictEqual([0.001, 0.01, 0.01]);
    expect(ACTION_LAYOUT.filter((_, k) => withFloors.output.std[k] !== without.output.std[k])).toStrictEqual([]);
  });
});
