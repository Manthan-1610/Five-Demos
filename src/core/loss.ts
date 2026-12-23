import { detSigmoid } from "./detmath.js";

/**
 * Behaviour-cloning loss for one sample, with mixed action types:
 *  - continuous outputs (motion): squared error on normalized targets;
 *  - binary outputs (gripper open/closed): logistic loss on a logit.
 *
 * Why binary outputs get their own loss: a gripper toggle appears in the
 * demos as a rare one-step 0 -> 1 jump. Squared-error regression smooths that
 * jump into a slow ramp, so the policy only "decides" to close after it has
 * already overshot the block (found in the week-1 spike, see the README).
 *
 * Writes dLoss/dOutput into dOut (scaled by `scale`, e.g. 1 / (batch * outputs))
 * and returns a monitoring value: squared error for continuous outputs and the
 * Brier score (p - t)^2 for binary ones. Reporting avoids log(), which is not
 * deterministic across engines; the gradient is the exact logistic gradient.
 */
export function sampleLossAndGrad(
  pred: ArrayLike<number>,
  target: ArrayLike<number>,
  tOff: number,
  binary: ArrayLike<boolean>,
  scale: number,
  dOut: Float64Array,
): number {
  let monitor = 0;
  for (let k = 0; k < dOut.length; k++) {
    const t = target[tOff + k]!;
    if (binary[k]) {
      const p = detSigmoid(pred[k]!);
      const e = p - t;
      monitor += e * e;
      dOut[k] = scale * e;
    } else {
      const e = pred[k]! - t;
      monitor += e * e;
      dOut[k] = 2 * scale * e;
    }
  }
  return monitor;
}
