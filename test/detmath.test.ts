import { describe, expect, it } from "vitest";
import { detExp, detSigmoid } from "../src/core/detmath.js";
import { Rng } from "../src/core/rng.js";

function bits(x: number): string {
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, x);
  return v.getBigUint64(0).toString(16).padStart(16, "0");
}

describe("detExp", () => {
  it("agrees with Math.exp to within 2e-15 relative error over the normal range", () => {
    const rng = new Rng(3);
    let worst = 0;
    const check = (x: number): void => {
      worst = Math.max(worst, Math.abs(detExp(x) - Math.exp(x)) / Math.exp(x));
    };
    for (let i = 0; i < 200_000; i++) check(rng.uniform(-708, 709.78));
    for (let i = 0; i < 200_000; i++) check(rng.uniform(-20, 20));
    expect(worst).toBeLessThan(2e-15);
  });

  it("is within one subnormal step of Math.exp below the normal range", () => {
    const rng = new Rng(4);
    const ulp = 5e-324;
    for (let i = 0; i < 50_000; i++) {
      const x = rng.uniform(-745, -708.4);
      expect(Math.abs(detExp(x) - Math.exp(x))).toBeLessThanOrEqual(ulp);
    }
  });

  it("handles edge cases", () => {
    expect(detExp(0)).toBe(1);
    expect(detExp(709.78)).toBeLessThan(Number.POSITIVE_INFINITY);
    expect(detExp(709.79)).toBe(Number.POSITIVE_INFINITY);
    expect(detExp(1000)).toBe(Number.POSITIVE_INFINITY);
    expect(detExp(-746)).toBe(0);
    expect(Number.isNaN(detExp(Number.NaN))).toBe(true);
  });

  it("matches golden bit patterns (must be the same in every engine)", () => {
    const xs = [-744, -740, -3.25, -0.5, 0.1, 1, 2.5, 10, 123.456, 709.7];
    expect(xs.map((x) => bits(detExp(x)))).toEqual(GOLDEN_EXP_BITS);
  });
});

describe("detSigmoid", () => {
  it("is symmetric, bounded and finite at extremes", () => {
    for (const z of [-800, -30, -1, 0, 1, 30, 800]) {
      const p = detSigmoid(z);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
      expect(p + detSigmoid(-z)).toBeCloseTo(1, 15);
    }
    expect(detSigmoid(0)).toBe(0.5);
  });
});

// IEEE 754 bit patterns, recorded in Node 22 (V8). The Playwright job from
// spike task 4 checks the same values in Firefox and WebKit.
const GOLDEN_EXP_BITS = [
  "0000000000000002", "0000000000000055", "3fa3da368521902d", "3fe368b2fc6f960a", "3ff1aec7b35a00d4",
  "4005bf0a8b14576a", "40285d6fd931e0bb", "40d5829dcf950560", "4b11428e1cbc0143", "7fed75ae7a50ee14",
];
