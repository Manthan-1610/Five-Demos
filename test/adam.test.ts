import { describe, expect, it } from "vitest";
import { Adam } from "../src/core/adam.js";

describe("Adam", () => {
  it("matches two hand-computed steps (bias correction, eps outside the sqrt)", () => {
    // Reference values computed independently from the Adam paper's update
    // rule (lr 0.1, beta1 0.9, beta2 0.999, eps 1e-8). The 1e-6 gradient
    // separates eps-outside-sqrt (step ~0.099) from eps-inside (step ~0.01).
    const params = Float64Array.from([1.0, -2.0, 0.5, 0.25]);
    const opt = new Adam(4, { learningRate: 0.1 });
    opt.step(params, Float64Array.from([0.5, -3, 1e-6, 0]));
    const step1 = [0.900000002, -1.9000000003333333, 0.400990099009901, 0.25];
    step1.forEach((v, i) => expect(params[i]).toBeCloseTo(v, 12));
    opt.step(params, Float64Array.from([-1, -3, 1e-6, 0]));
    const step2 = [0.9366103542405654, -1.8000000006666672, 0.3019801980198027, 0.25];
    step2.forEach((v, i) => expect(params[i]).toBeCloseTo(v, 12));
    expect(opt.steps).toBe(2);
  });

  it("first step moves each parameter by about lr * sign(gradient)", () => {
    const params = new Float64Array(3);
    new Adam(3, { learningRate: 0.01 }).step(params, Float64Array.from([5, -0.2, 1e3]));
    expect(Array.from(params).map((p) => Number(p.toFixed(6)))).toEqual([-0.01, 0.01, -0.01]);
  });

  it("converges on a quadratic bowl", () => {
    const target = [3, -1.5, 0.25, 10];
    const p = new Float64Array(4);
    const g = new Float64Array(4);
    const opt = new Adam(4, { learningRate: 0.05 });
    for (let t = 0; t < 3000; t++) {
      for (let i = 0; i < 4; i++) g[i] = 2 * (p[i]! - target[i]!);
      opt.step(p, g);
    }
    target.forEach((c, i) => expect(Math.abs(p[i]! - c)).toBeLessThan(1e-3));
  });

  it("rejects size mismatches", () => {
    expect(() => new Adam(2, { learningRate: 0.1 }).step(new Float64Array(3), new Float64Array(3))).toThrow(RangeError);
  });
});
