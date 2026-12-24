/** Per-dimension mean and standard deviation, fitted on the training data. */
export interface Normalizer {
  mean: Float64Array;
  std: Float64Array;
}

/**
 * Dimensions whose spread is below this are treated as constant (std = 1).
 * Deliberately tiny for now. A dimension that barely varies in the demos
 * (std just above this) is scaled up enormously when evaluation moves it, so
 * the physics task needs per-dimension floors in physical units (for example
 * 1 mm for positions). Its state layout is fixed (9 numbers, src/sim/demo.ts)
 * but the floors are not set: see D8 in docs/known-issues.md.
 */
const MIN_STD = 1e-6;

/** Fits a normalizer to `count` rows of width `dim`, summing in row order. */
export function fitNormalizer(data: Float64Array, count: number, dim: number): Normalizer {
  if (count < 1) throw new RangeError("fitNormalizer: need at least one row");
  if (data.length < count * dim) throw new RangeError("fitNormalizer: data shorter than count * dim");
  const mean = new Float64Array(dim);
  const std = new Float64Array(dim);
  for (let r = 0; r < count; r++) {
    for (let k = 0; k < dim; k++) mean[k]! += data[r * dim + k]!;
  }
  for (let k = 0; k < dim; k++) mean[k]! /= count;
  for (let r = 0; r < count; r++) {
    for (let k = 0; k < dim; k++) {
      const d = data[r * dim + k]! - mean[k]!;
      std[k]! += d * d;
    }
  }
  for (let k = 0; k < dim; k++) {
    const s = Math.sqrt(std[k]! / count);
    std[k] = s < MIN_STD ? 1 : s;
  }
  return { mean, std };
}

/** Writes normalized rows of `src` into `dst` (may be the same array). */
export function normalizeRows(norm: Normalizer, src: Float64Array, dst: Float64Array, count: number): void {
  const dim = norm.mean.length;
  for (let r = 0; r < count; r++) {
    for (let k = 0; k < dim; k++) {
      const i = r * dim + k;
      dst[i] = (src[i]! - norm.mean[k]!) / norm.std[k]!;
    }
  }
}
