import type { Rng } from "./rng.js";

/**
 * A small fully connected network: ReLU hidden layers, linear output.
 *
 * All parameters live in one flat Float64Array, so weights travel between
 * workers as a single transferable buffer and can be hashed in one call.
 * Layout per layer l: weights W_l (rows = outputs, row-major), then biases b_l.
 *
 * Determinism: every sum runs in a fixed loop order, and only +, *, max-style
 * comparisons and Math.sqrt (correctly rounded by the IEEE 754 standard) are
 * used, so results are bit-identical across JavaScript engines.
 */
export class Mlp {
  readonly sizes: readonly number[];
  readonly params: Float64Array;
  readonly grads: Float64Array;
  private readonly wOff: number[] = [];
  private readonly bOff: number[] = [];
  /** acts[0] is the input; acts[l + 1] is the output of layer l. */
  private readonly acts: Float64Array[];
  /** deltas[l] is dLoss/d(pre-activation) of layer l. */
  private readonly deltas: Float64Array[];

  constructor(sizes: readonly number[], params?: Float64Array) {
    if (sizes.length < 2 || sizes.some((n) => !Number.isInteger(n) || n < 1)) {
      throw new RangeError(`invalid layer sizes: ${sizes.join(",")}`);
    }
    this.sizes = [...sizes];
    let off = 0;
    for (let l = 0; l < sizes.length - 1; l++) {
      this.wOff.push(off);
      off += sizes[l]! * sizes[l + 1]!;
      this.bOff.push(off);
      off += sizes[l + 1]!;
    }
    if (params && params.length !== off) {
      throw new RangeError(`expected ${off} parameters, got ${params.length}`);
    }
    this.params = params ?? new Float64Array(off);
    this.grads = new Float64Array(off);
    this.acts = sizes.map((n) => new Float64Array(n));
    this.deltas = sizes.slice(1).map((n) => new Float64Array(n));
  }

  static paramCount(sizes: readonly number[]): number {
    let n = 0;
    for (let l = 0; l < sizes.length - 1; l++) n += sizes[l]! * sizes[l + 1]! + sizes[l + 1]!;
    return n;
  }

  get layerCount(): number {
    return this.sizes.length - 1;
  }

  /**
   * Uniform initialisation (He for ReLU layers, Glorot for the linear output).
   * Uniform rather than Gaussian because a Gaussian sampler needs Math.log and
   * Math.cos, whose results are not guaranteed identical across engines.
   */
  init(rng: Rng): void {
    this.params.fill(0);
    const L = this.layerCount;
    for (let l = 0; l < L; l++) {
      const fin = this.sizes[l]!;
      const fout = this.sizes[l + 1]!;
      const a = l < L - 1 ? Math.sqrt(6 / fin) : Math.sqrt(6 / (fin + fout));
      const w = this.wOff[l]!;
      for (let k = 0; k < fin * fout; k++) this.params[w + k] = rng.uniform(-a, a);
    }
  }

  /**
   * Forward pass for one sample read from x[xOff .. xOff + inputSize).
   * Returns the internal output buffer; copy it if you need to keep it.
   */
  forward(x: ArrayLike<number>, xOff = 0): Float64Array {
    const p = this.params;
    const a0 = this.acts[0]!;
    for (let i = 0; i < a0.length; i++) a0[i] = x[xOff + i]!;
    const L = this.layerCount;
    for (let l = 0; l < L; l++) {
      const inp = this.acts[l]!;
      const out = this.acts[l + 1]!;
      const fin = inp.length;
      const fout = out.length;
      const w = this.wOff[l]!;
      const b = this.bOff[l]!;
      const hidden = l < L - 1;
      for (let j = 0; j < fout; j++) {
        let s = p[b + j]!;
        const row = w + j * fin;
        for (let i = 0; i < fin; i++) s += p[row + i]! * inp[i]!;
        out[j] = hidden && s < 0 ? 0 : s;
      }
    }
    return this.acts[L]!;
  }

  /**
   * Backward pass for the sample most recently passed to forward().
   * dOut is dLoss/dOutput; gradients are ADDED to this.grads, so a minibatch
   * is accumulated by calling forward/backward per sample in a fixed order.
   */
  backward(dOut: ArrayLike<number>): void {
    const p = this.params;
    const g = this.grads;
    const L = this.layerCount;
    const last = this.deltas[L - 1]!;
    for (let j = 0; j < last.length; j++) last[j] = dOut[j]!;
    for (let l = L - 1; l >= 0; l--) {
      const inp = this.acts[l]!;
      const d = this.deltas[l]!;
      const fin = inp.length;
      const fout = d.length;
      const w = this.wOff[l]!;
      const b = this.bOff[l]!;
      for (let j = 0; j < fout; j++) {
        const dj = d[j]!;
        g[b + j]! += dj;
        if (dj === 0) continue;
        const row = w + j * fin;
        for (let i = 0; i < fin; i++) g[row + i]! += dj * inp[i]!;
      }
      if (l > 0) {
        const prev = this.deltas[l - 1]!;
        // ReLU derivative: inp holds post-ReLU values, which are > 0 exactly
        // where the pre-activation was > 0.
        for (let i = 0; i < fin; i++) {
          if (inp[i]! <= 0) {
            prev[i] = 0;
            continue;
          }
          let s = 0;
          for (let j = 0; j < fout; j++) s += p[w + j * fin + i]! * d[j]!;
          prev[i] = s;
        }
      }
    }
  }
}
