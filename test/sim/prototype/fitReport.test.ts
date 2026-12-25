import { describe, expect, it } from "vitest";
import type { Dataset } from "../../../src/core/train.js";
import { ACTION_SIZE, MAX_EE_STEP, POLICY_CLOSE_THRESHOLD, STATE_SIZE, measureFit, type FitReport } from "../../../src/sim/index.js";

/**
 * measureFit on hand-made samples and a hand-made policy. Every expected number
 * is worked out here by hand. Motion errors use 3-4-5 triangles: an offset of
 * (3, 4) mm is 5 mm long, exactly one MAX_EE_STEP, so its error is 1.
 */

interface Row {
  /** Recorded (dx, dy, gripper). */
  readonly target: readonly [number, number, 0 | 1];
  readonly change: boolean;
  /** What the policy answers. The gripper value is a probability of "close". */
  readonly answer: readonly [number, number, number];
}

/** The state of row r starts with r, so the policy below knows which row it is asked about. */
function report(rows: readonly Row[], marks: readonly boolean[] = rows.map((r) => r.change)): FitReport {
  const dataset: Dataset = {
    inputs: Float64Array.from(rows.flatMap((_, r) => [r, ...new Array<number>(STATE_SIZE - 1).fill(0)])),
    targets: Float64Array.from(rows.flatMap((r) => r.target)),
    inputSize: STATE_SIZE,
    outputSize: ACTION_SIZE,
    count: rows.length,
    binaryOutputs: [2],
  };
  return measureFit(dataset, marks, (state, out) => {
    expect(state.length).toBe(STATE_SIZE);
    out.set(rows[state[0]!]!.answer);
  });
}

const RIGHT_OPEN = 0.1;
const RIGHT_CLOSE = 0.9;
/** A sample without motion that the policy gets right. */
const still = (gripper: 0 | 1, change: boolean): Row => ({
  target: [0, 0, gripper],
  change,
  answer: [0, 0, gripper === 1 ? RIGHT_CLOSE : RIGHT_OPEN],
});

/** 3 closes (1 missed), 2 opens (1 missed), 4 other samples (1 wrong). 4 of the 9 move. */
const KNOWN: readonly Row[] = [
  { target: [0.002, 0, 0], change: false, answer: [0.005, 0.004, RIGHT_OPEN] }, // moving, off by (3, 4) mm: error 1
  { target: [0, 0, 1], change: true, answer: [0, 0, 0.2] }, // missed close
  { target: [0, -0.001, 1], change: false, answer: [0, -0.001, RIGHT_CLOSE] }, // moving, exact
  { target: [0, 0, 0], change: true, answer: [-0.0015, 0.002, 0.8] }, // missed open, off by (1.5, 2) mm: error 0.5
  { target: [0.001, 0.001, 1], change: true, answer: [0.0025, -0.001, RIGHT_CLOSE] }, // close while moving: error 0.5
  { target: [0.001, 0, 1], change: false, answer: [0.001, 0, 0.4] }, // moving, exact, wrong gripper elsewhere
  still(0, true),
  { target: [0, 0, 0], change: false, answer: [0.004, -0.003, RIGHT_OPEN] }, // off by (4, 3) mm: error 1
  still(1, true),
];

describe("measureFit: known mistakes", () => {
  const fit = report(KNOWN);

  it("the example offsets are whole and half steps", () => {
    expect(MAX_EE_STEP).toBe(0.005);
  });

  it("counts closes, opens and the rest separately", () => {
    expect(fit.gripper).toStrictEqual({
      changes: { count: 5, wrong: 2, wrongShare: 0.4 },
      closes: { count: 3, wrong: 1, wrongShare: 1 / 3 },
      opens: { count: 2, wrong: 1, wrongShare: 0.5 },
      elsewhere: { count: 4, wrong: 1, wrongShare: 0.25 },
      overall: { count: 9, wrong: 3, wrongShare: 1 / 3 },
    });
  });

  it("gives the mean motion error as a fraction of a full step, overall and on moving samples", () => {
    expect(fit.motion.samples).toBe(9);
    // (1 + 0.5 + 0.5 + 1) / 9. Sums of decimals, so the last bits may differ.
    expect(fit.motion.error).toBeCloseTo(1 / 3, 12);
    // Rows 0, 2, 4 and 5: (1 + 0 + 0.5 + 0) / 4. The close that also moves (row 4) counts.
    expect(fit.motion.movingSamples).toBe(4);
    expect(fit.motion.movingError).toBeCloseTo(0.375, 12);
  });
});

describe("measureFit: nothing to measure is \"none\"", () => {
  const NONE = { count: 0, wrong: 0, wrongShare: "none" };
  /** As printed by the command: JSON turns NaN into null, so the text form is checked too. */
  function both(fit: FitReport): FitReport[] {
    return [fit, JSON.parse(JSON.stringify(fit)) as FitReport];
  }

  it("no change rows", () => {
    for (const { gripper } of both(report([still(0, false), still(1, false)]))) {
      expect(gripper.changes).toStrictEqual(NONE);
      expect(gripper.closes).toStrictEqual(NONE);
      expect(gripper.opens).toStrictEqual(NONE);
      expect(gripper.elsewhere).toStrictEqual({ count: 2, wrong: 0, wrongShare: 0 });
      expect(gripper.overall).toStrictEqual({ count: 2, wrong: 0, wrongShare: 0 });
    }
  });

  it("no closes", () => {
    for (const { gripper } of both(report([still(0, true), still(0, false)]))) {
      expect(gripper.closes).toStrictEqual(NONE);
      expect(gripper.opens).toStrictEqual({ count: 1, wrong: 0, wrongShare: 0 });
      expect(gripper.changes).toStrictEqual({ count: 1, wrong: 0, wrongShare: 0 });
    }
  });

  it("no opens, and nothing but changes", () => {
    for (const { gripper } of both(report([still(1, true)]))) {
      expect(gripper.opens).toStrictEqual(NONE);
      expect(gripper.closes).toStrictEqual({ count: 1, wrong: 0, wrongShare: 0 });
      expect(gripper.elsewhere).toStrictEqual(NONE);
    }
  });

  it("no moving samples", () => {
    for (const { motion } of both(report([still(0, false), still(1, true)]))) {
      expect(motion).toStrictEqual({ samples: 2, error: 0, movingSamples: 0, movingError: "none" });
    }
  });

  it("no samples at all", () => {
    for (const { gripper, motion } of both(report([]))) {
      for (const part of Object.values(gripper)) expect(part).toStrictEqual(NONE);
      expect(motion).toStrictEqual({ samples: 0, error: "none", movingSamples: 0, movingError: "none" });
    }
  });
});

describe("measureFit: rules", () => {
  it("reads the gripper as closed strictly above POLICY_CLOSE_THRESHOLD", () => {
    // The next larger double: add one to the bit pattern.
    const bits = new BigInt64Array(new Float64Array([POLICY_CLOSE_THRESHOLD]).buffer);
    bits[0]! += 1n;
    const above = new Float64Array(bits.buffer)[0]!;
    expect(above).toBeGreaterThan(POLICY_CLOSE_THRESHOLD);
    const wrong = (recorded: 0 | 1, output: number): number =>
      report([{ target: [0, 0, recorded], change: false, answer: [0, 0, output] }]).gripper.overall.wrong;
    expect(wrong(0, POLICY_CLOSE_THRESHOLD)).toBe(0);
    expect(wrong(1, POLICY_CLOSE_THRESHOLD)).toBe(1);
    expect(wrong(0, above)).toBe(1);
    expect(wrong(1, above)).toBe(0);
  });

  it("takes the changes from the marks, not from neighbouring rows", () => {
    // Comparing neighbours would find one change here (row 1) and mark it as an open.
    const { gripper } = report([
      still(1, true), // first row
      still(0, false), // a new demo starts open: no change was commanded
      { ...still(0, true), answer: [0, 0, RIGHT_CLOSE] }, // the close before it was dropped or lies in another demo
      still(0, false),
    ]);
    expect(gripper.closes).toStrictEqual({ count: 1, wrong: 0, wrongShare: 0 });
    expect(gripper.opens).toStrictEqual({ count: 1, wrong: 1, wrongShare: 1 });
    expect(gripper.elsewhere).toStrictEqual({ count: 2, wrong: 0, wrongShare: 0 });
  });

  it("counts a change that also moves, in either axis, as a moving sample", () => {
    const { gripper, motion } = report([
      { target: [0.001, 0, 1], change: true, answer: [0.001, 0, RIGHT_CLOSE] },
      { target: [0, 0.001, 0], change: true, answer: [0, 0.001, RIGHT_OPEN] },
      still(1, true),
    ]);
    expect(gripper.changes.count).toBe(3);
    expect(motion).toStrictEqual({ samples: 3, error: 0, movingSamples: 2, movingError: 0 });
  });

  const OUTPUTS = ["dx", "dy", "gripper"].map((name, k) => [name, k] as const);
  const cases = OUTPUTS.flatMap(([name, k]) => [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map((v) => [String(v), name, k, v] as const));
  it.each(cases)("throws on %s in %s, naming output and row", (_text, _name, k, value) => {
    const answer: [number, number, number] = [0, 0, RIGHT_OPEN];
    answer[k] = value;
    const f = (): unknown => report([still(0, false), { ...still(0, false), answer }]);
    expect(f).toThrow(RangeError);
    expect(f).toThrow(new RegExp(`output ${k} is ${value} at row 1`));
  });

  it("throws unless there is one mark per sample", () => {
    for (const marks of [[], [false], [false, true, false]]) {
      const f = (): unknown => report([still(0, false), still(1, true)], marks);
      expect(f).toThrow(RangeError);
      expect(f).toThrow(`${marks.length} change marks for 2 samples`);
    }
  });

  /** Everything but the sizes is valid, so only the layout check can throw. */
  const sized = (inputSize: number, outputSize: number, count: number): Dataset => ({
    inputs: new Float64Array(count * inputSize),
    targets: new Float64Array(count * outputSize),
    inputSize,
    outputSize,
    count,
    binaryOutputs: [outputSize - 1],
  });

  // Too few and too many of each. With 2 outputs there is no gripper column, and every command would look right.
  describe.each([[9, 2], [9, 4], [8, 3], [10, 3]] as const)("a dataset with %i inputs and %i outputs", (inputSize, outputSize) => {
    it.each([2, 0])("throws with %i rows, naming both sizes, before the policy is asked", (count) => {
      let asked = 0;
      const f = (): unknown => measureFit(sized(inputSize, outputSize, count), new Array<boolean>(count).fill(false), () => { asked++; });
      expect(f).toThrow(RangeError);
      expect(f).toThrow(`dataset has ${inputSize} inputs and ${outputSize} outputs, expected 9 and 3`);
      expect(asked).toBe(0);
    });
  });
});
