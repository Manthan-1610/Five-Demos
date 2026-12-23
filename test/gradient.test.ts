import { describe, expect, it } from "vitest";
import { sampleLossAndGrad } from "../src/core/loss.js";
import { Mlp } from "../src/core/mlp.js";
import { Rng } from "../src/core/rng.js";

/**
 * Finite-difference gradient check. Hand-written backpropagation fails
 * silently (the policy still trains, just worse), so every parameter's
 * analytic gradient is compared with a central difference of the loss.
 */
function lossOf(net: Mlp, xs: Float64Array, ts: Float64Array, inDim: number, outDim: number, n: number): number {
  let l = 0;
  for (let s = 0; s < n; s++) {
    const y = net.forward(xs, s * inDim);
    for (let k = 0; k < outDim; k++) {
      const e = y[k]! - ts[s * outDim + k]!;
      l += e * e;
    }
  }
  return l / (n * outDim);
}

function analyticGrads(net: Mlp, xs: Float64Array, ts: Float64Array, inDim: number, outDim: number, n: number): Float64Array {
  net.grads.fill(0);
  const dOut = new Float64Array(outDim);
  for (let s = 0; s < n; s++) {
    const y = net.forward(xs, s * inDim);
    for (let k = 0; k < outDim; k++) dOut[k] = (2 * (y[k]! - ts[s * outDim + k]!)) / (n * outDim);
    net.backward(dOut);
  }
  return net.grads.slice();
}

describe("Mlp gradient check", () => {
  for (const sizes of [
    [3, 2],
    [4, 6, 3],
    [7, 8, 8, 3],
  ]) {
    it(`matches finite differences for sizes ${sizes.join("-")}`, () => {
      const rng = new Rng(42);
      const net = new Mlp(sizes);
      net.init(rng);
      // Non-zero biases so ReLU units sit away from their kink at 0.
      for (let i = 0; i < net.params.length; i++) net.params[i]! += rng.uniform(-0.1, 0.1);
      const inDim = sizes[0]!;
      const outDim = sizes[sizes.length - 1]!;
      const n = 5;
      const xs = Float64Array.from({ length: n * inDim }, () => rng.uniform(-1, 1));
      const ts = Float64Array.from({ length: n * outDim }, () => rng.uniform(-1, 1));

      const g = analyticGrads(net, xs, ts, inDim, outDim, n);
      const h = 1e-6;
      let worst = 0;
      for (let i = 0; i < net.params.length; i++) {
        const p0 = net.params[i]!;
        net.params[i] = p0 + h;
        const lp = lossOf(net, xs, ts, inDim, outDim, n);
        net.params[i] = p0 - h;
        const lm = lossOf(net, xs, ts, inDim, outDim, n);
        net.params[i] = p0;
        const numeric = (lp - lm) / (2 * h);
        const rel = Math.abs(numeric - g[i]!) / Math.max(1e-8, Math.abs(numeric) + Math.abs(g[i]!));
        worst = Math.max(worst, rel);
      }
      expect(worst).toBeLessThan(1e-5);
    });
  }

  it("accumulates gradients across backward calls", () => {
    const net = new Mlp([2, 3, 1]);
    net.init(new Rng(1));
    net.forward([0.5, -0.25]);
    net.backward([1]);
    const once = net.grads.slice();
    net.forward([0.5, -0.25]);
    net.backward([1]);
    for (let i = 0; i < once.length; i++) expect(net.grads[i]).toBeCloseTo(2 * once[i]!, 12);
  });

  it("matches finite differences with a mixed continuous + logistic loss", () => {
    const rng = new Rng(8);
    const sizes = [5, 8, 8, 3];
    const binary = [false, false, true];
    const net = new Mlp(sizes);
    net.init(rng);
    for (let i = 0; i < net.params.length; i++) net.params[i]! += rng.uniform(-0.1, 0.1);
    const n = 6;
    const xs = Float64Array.from({ length: n * 5 }, () => rng.uniform(-1, 1));
    const ts = Float64Array.from({ length: n * 3 }, (_, i) => (i % 3 === 2 ? rng.nextInt(2) : rng.uniform(-1, 1)));
    const scale = 1 / (n * 3);
    // True objective: squared error for continuous, logistic (cross-entropy) for binary.
    // Math.log is fine here: this is test code, not core code.
    const objective = (): number => {
      let l = 0;
      for (let s = 0; s < n; s++) {
        const y = net.forward(xs, s * 5);
        for (let k = 0; k < 3; k++) {
          const t = ts[s * 3 + k]!;
          if (binary[k]) {
            const z = y[k]!;
            l += Math.max(z, 0) - z * t + Math.log1p(Math.exp(-Math.abs(z)));
          } else {
            l += (y[k]! - t) ** 2;
          }
        }
      }
      return l * scale;
    };
    net.grads.fill(0);
    const dOut = new Float64Array(3);
    for (let s = 0; s < n; s++) {
      const y = net.forward(xs, s * 5);
      sampleLossAndGrad(y, ts, s * 3, binary, scale, dOut);
      net.backward(dOut);
    }
    const g = net.grads.slice();
    const h = 1e-6;
    let worst = 0;
    for (let i = 0; i < net.params.length; i++) {
      const p0 = net.params[i]!;
      net.params[i] = p0 + h;
      const lp = objective();
      net.params[i] = p0 - h;
      const lm = objective();
      net.params[i] = p0;
      const numeric = (lp - lm) / (2 * h);
      worst = Math.max(worst, Math.abs(numeric - g[i]!) / Math.max(1e-8, Math.abs(numeric) + Math.abs(g[i]!)));
    }
    expect(worst).toBeLessThan(1e-5);
  });
});
