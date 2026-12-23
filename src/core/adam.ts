export interface AdamConfig {
  learningRate: number;
  beta1?: number;
  beta2?: number;
  epsilon?: number;
}

/**
 * Adam optimiser (Kingma & Ba, 2015). Bias-correction powers are kept as
 * running products instead of Math.pow, whose results can differ between
 * engines; repeated multiplication is basic IEEE arithmetic, so it rounds the
 * same way everywhere (deterministic, though not exact).
 */
export class Adam {
  readonly learningRate: number;
  readonly beta1: number;
  readonly beta2: number;
  readonly epsilon: number;
  private readonly m: Float64Array;
  private readonly v: Float64Array;
  private beta1Pow = 1;
  private beta2Pow = 1;
  private t = 0;

  constructor(size: number, cfg: AdamConfig) {
    this.learningRate = cfg.learningRate;
    this.beta1 = cfg.beta1 ?? 0.9;
    this.beta2 = cfg.beta2 ?? 0.999;
    this.epsilon = cfg.epsilon ?? 1e-8;
    this.m = new Float64Array(size);
    this.v = new Float64Array(size);
  }

  get steps(): number {
    return this.t;
  }

  step(params: Float64Array, grads: Float64Array): void {
    if (params.length !== this.m.length || grads.length !== this.m.length) {
      throw new RangeError("Adam: parameter/gradient size mismatch");
    }
    this.t++;
    this.beta1Pow *= this.beta1;
    this.beta2Pow *= this.beta2;
    const b1 = this.beta1;
    const b2 = this.beta2;
    const c1 = 1 / (1 - this.beta1Pow);
    const c2 = 1 / (1 - this.beta2Pow);
    const lr = this.learningRate;
    const eps = this.epsilon;
    const m = this.m;
    const v = this.v;
    for (let i = 0; i < params.length; i++) {
      const g = grads[i]!;
      const mi = b1 * m[i]! + (1 - b1) * g;
      const vi = b2 * v[i]! + (1 - b2) * g * g;
      m[i] = mi;
      v[i] = vi;
      params[i]! -= (lr * (mi * c1)) / (Math.sqrt(vi * c2) + eps);
    }
  }
}
