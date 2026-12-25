/** Per-dimension mean and standard deviation, fitted on the training data. */
export interface Normalizer {
  mean: Float64Array;
  std: Float64Array;
}

/**
 * Without a floor, a column whose spread is below this is treated as constant
 * (std = 1). That is deliberately tiny: a column that barely varies in the
 * demos (std just above this) is scaled up enormously when evaluation moves
 * it. A dataset can prevent that with a floor per column, in the column's own
 * units (Dataset.inputFloors and targetFloors in train.ts). The values for the
 * known state layout are STATE_STD_FLOORS and ACTION_STD_FLOORS in
 * src/sim/demo.ts.
 */
const MIN_STD = 1e-6;

/** Throws a RangeError unless `floors` has one finite value >= 0 per column. `name` starts the message. */
export function checkFloors(floors: ArrayLike<number>, dim: number, name: string): void {
  if (floors.length !== dim) throw new RangeError(`${name}: ${floors.length} floors for ${dim} columns`);
  for (let k = 0; k < dim; k++) {
    const f = floors[k]!;
    if (!Number.isFinite(f) || f < 0) throw new RangeError(`${name}: floor of column ${k} is ${f}; expected a finite number >= 0`);
  }
}

/**
 * Fits a normalizer to `count` rows of width `dim`, summing in row order.
 * A column with a floor > 0 gets std = max(measured std, floor), also when it
 * is constant. A column with no floor, or a floor of 0, follows MIN_STD.
 */
export function fitNormalizer(data: Float64Array, count: number, dim: number, floors?: ArrayLike<number>): Normalizer {
  if (count < 1) throw new RangeError("fitNormalizer: need at least one row");
  if (data.length < count * dim) throw new RangeError("fitNormalizer: data shorter than count * dim");
  if (floors !== undefined) checkFloors(floors, dim, "fitNormalizer");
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
    const floor = floors === undefined ? 0 : floors[k]!;
    if (floor > 0) std[k] = Math.max(s, floor);
    else std[k] = s < MIN_STD ? 1 : s;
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
