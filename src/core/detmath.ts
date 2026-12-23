/**
 * Deterministic maths. JavaScript's Math.exp, Math.log, Math.sin and friends
 * are not required to return identical results in every engine, so the core
 * uses these instead. They are built only from +, -, *, /, Math.round and
 * exact bit manipulation, which IEEE 754 defines exactly, so the result is
 * bit-identical in V8, SpiderMonkey and JavaScriptCore.
 */

// fdlibm's split of ln 2: LN2_HI has trailing zero bits, so k * LN2_HI is exact.
const LN2_HI = 6.93147180369123816490e-1;
const LN2_LO = 1.90821492927058770002e-10;
const INV_LN2 = 1.44269504088896338700e0;

const pow2View = new DataView(new ArrayBuffer(8));

/** 2^k for an integer k in [-1022, 1023], built exactly from its bits. */
function pow2(k: number): number {
  pow2View.setUint32(0, ((k + 1023) << 20) >>> 0, false);
  pow2View.setUint32(4, 0, false);
  return pow2View.getFloat64(0, false);
}

/**
 * e^x with relative error below 1e-15 across the double range.
 * Range reduction x = k ln2 + r with |r| <= ln2 / 2, then a degree-13 Taylor
 * polynomial for e^r (truncation error < 1e-17), then an exact scale by 2^k.
 */
export function detExp(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (x > 709.782712893384) return Number.POSITIVE_INFINITY;
  if (x < -745.1332191019412) return 0;
  const k = Math.round(x * INV_LN2);
  const r = x - k * LN2_HI - k * LN2_LO;
  // Horner form of sum_{n=0}^{13} r^n / n!
  let p = 1 / 6227020800;
  p = p * r + 1 / 479001600;
  p = p * r + 1 / 39916800;
  p = p * r + 1 / 3628800;
  p = p * r + 1 / 362880;
  p = p * r + 1 / 40320;
  p = p * r + 1 / 5040;
  p = p * r + 1 / 720;
  p = p * r + 1 / 120;
  p = p * r + 1 / 24;
  p = p * r + 1 / 6;
  p = p * r + 0.5;
  p = p * r + 1;
  p = p * r + 1;
  if (k > 1023) return p * pow2(1023) * pow2(k - 1023);
  // Scale into the normal range first (exact), so a subnormal result is rounded once.
  if (k < -1022) return p * pow2(k + 1000) * pow2(-1000);
  return p * pow2(k);
}

/** Logistic function 1 / (1 + e^-z), computed without overflow. */
export function detSigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + detExp(-z));
  const e = detExp(z);
  return e / (1 + e);
}
