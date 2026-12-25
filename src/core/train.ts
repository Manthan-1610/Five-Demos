import { Adam } from "./adam.js";
import { sampleLossAndGrad } from "./loss.js";
import { Mlp } from "./mlp.js";
import { checkFloors, fitNormalizer, normalizeRows, type Normalizer } from "./normalize.js";
import type { PolicyData } from "./policy.js";
import { Rng } from "./rng.js";

/** Demonstration data: `count` (state, action) pairs, flattened row-major. */
export interface Dataset {
  inputs: Float64Array;
  targets: Float64Array;
  inputSize: number;
  outputSize: number;
  count: number;
  /**
   * Indices of binary outputs (e.g. the gripper command), whose targets must
   * be 0 or 1. They are trained with a logistic loss and the policy returns a
   * probability for them. All other outputs are continuous.
   */
  binaryOutputs?: readonly number[];
  /**
   * Smallest standard deviation the normalizer may use, per input column (see
   * fitNormalizer). They describe the data, in its own units. Absent or 0: no floor.
   */
  inputFloors?: readonly number[];
  /** The same per output column. Binary outputs stay un-normalized whatever their floor says. */
  targetFloors?: readonly number[];
}

export interface TrainConfig {
  /** Hidden layer widths, e.g. [64, 64]. */
  hidden: number[];
  epochs: number;
  batchSize: number;
  learningRate: number;
  seed: number;
}

/**
 * Default training settings. Training makes ceil(samples / batchSize) x epochs
 * weight updates. The settings were measured on about 2,500 raw samples, where
 * 100 epochs are 4,000 updates. Fewer samples get fewer updates, so training on
 * demos sets its own number of epochs (demoTrainConfig in src/sim/training.ts).
 */
export const DEFAULT_TRAIN_CONFIG: Readonly<TrainConfig> = {
  hidden: [64, 64],
  epochs: 100,
  batchSize: 64,
  learningRate: 0.002,
  seed: 1,
};

export interface TrainResult {
  policy: PolicyData;
  /**
   * Monitoring loss per epoch: squared error in normalized units for
   * continuous outputs, Brier score for binary ones, averaged over all outputs
   * and over the minibatches as they were trained (so it lags the final
   * weights slightly).
   */
  epochLoss: Float64Array;
}

/**
 * Called after each epoch, e.g. to drive a progress bar. Uses epoch counts,
 * never wall-clock time, so progress reporting cannot affect results.
 * Return false to stop early.
 */
export type EpochCallback = (epoch: number, epochs: number, loss: number) => boolean | void;

export function validateDataset(d: Dataset): void {
  if (!Number.isInteger(d.count) || d.count < 1) throw new RangeError("dataset: count must be a positive integer");
  if (d.inputs.length !== d.count * d.inputSize) throw new RangeError("dataset: inputs length != count * inputSize");
  if (d.targets.length !== d.count * d.outputSize) throw new RangeError("dataset: targets length != count * outputSize");
  for (const arr of [d.inputs, d.targets]) {
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i])) throw new RangeError(`dataset: non-finite value at index ${i}`);
    }
  }
  const binary = d.binaryOutputs ?? [];
  for (const k of binary) {
    if (!Number.isInteger(k) || k < 0 || k >= d.outputSize) throw new RangeError(`dataset: binary output index ${k} out of range`);
    for (let r = 0; r < d.count; r++) {
      const t = d.targets[r * d.outputSize + k]!;
      if (t !== 0 && t !== 1) throw new RangeError(`dataset: binary output ${k} has target ${t} at row ${r}; expected 0 or 1`);
    }
  }
  if (new Set(binary).size !== binary.length) throw new RangeError("dataset: duplicate binary output index");
  if (d.inputFloors !== undefined) checkFloors(d.inputFloors, d.inputSize, "dataset: inputFloors");
  if (d.targetFloors !== undefined) checkFloors(d.targetFloors, d.outputSize, "dataset: targetFloors");
}

export function validateTrainConfig(cfg: TrainConfig): void {
  if (!Number.isInteger(cfg.epochs) || cfg.epochs < 0) throw new RangeError("epochs must be a non-negative integer");
  if (!Number.isInteger(cfg.batchSize) || cfg.batchSize < 1) throw new RangeError("batchSize must be a positive integer");
  if (!(cfg.learningRate > 0)) throw new RangeError("learningRate must be positive");
  if (!Number.isInteger(cfg.seed)) throw new RangeError("seed must be an integer");
  if (cfg.hidden.some((h) => !Number.isInteger(h) || h < 1)) throw new RangeError("hidden sizes must be positive integers");
}

/**
 * Behaviour cloning with minibatch Adam: squared error for continuous outputs,
 * logistic loss for binary ones (see loss.ts).
 *
 * Resumable: a Web Worker calls runEpochs(1) in a loop and yields to its event
 * loop in between, so it can report progress and receive a cancel message
 * without terminate(). How the epochs are split into calls never changes the
 * result.
 *
 * Fully deterministic: one seeded Rng drives initialisation and the per-epoch
 * shuffle, gradients are accumulated sample by sample in shuffled order, and
 * nothing reads the clock. Same dataset + same config => same weight hash.
 */
export class Trainer {
  readonly config: Readonly<TrainConfig>;
  private readonly n: number;
  private readonly inDim: number;
  private readonly outDim: number;
  private readonly x: Float64Array;
  private readonly y: Float64Array;
  private readonly binary: boolean[];
  private readonly input: Normalizer;
  private readonly output: Normalizer;
  private readonly sizes: number[];
  private readonly rng: Rng;
  private readonly net: Mlp;
  private readonly opt: Adam;
  private readonly order: Uint32Array;
  private readonly dOut: Float64Array;
  private readonly losses: number[] = [];

  constructor(data: Dataset, cfg: TrainConfig) {
    validateDataset(data);
    validateTrainConfig(cfg);
    this.config = { ...cfg, hidden: [...cfg.hidden] };
    const { count: n, inputSize: inDim, outputSize: outDim } = data;
    this.n = n;
    this.inDim = inDim;
    this.outDim = outDim;
    this.input = fitNormalizer(data.inputs, n, inDim, data.inputFloors);
    this.binary = Array.from({ length: outDim }, (_, k) => (data.binaryOutputs ?? []).includes(k));
    this.output = fitNormalizer(data.targets, n, outDim, data.targetFloors);
    // Binary outputs are logits, so they are left un-normalized.
    for (let k = 0; k < outDim; k++) {
      if (this.binary[k]) {
        this.output.mean[k] = 0;
        this.output.std[k] = 1;
      }
    }
    this.x = new Float64Array(n * inDim);
    this.y = new Float64Array(n * outDim);
    normalizeRows(this.input, data.inputs, this.x, n);
    normalizeRows(this.output, data.targets, this.y, n);

    this.sizes = [inDim, ...cfg.hidden, outDim];
    this.rng = new Rng(cfg.seed);
    this.net = new Mlp(this.sizes);
    this.net.init(this.rng);
    this.opt = new Adam(this.net.params.length, { learningRate: cfg.learningRate });
    this.order = new Uint32Array(n);
    for (let i = 0; i < n; i++) this.order[i] = i;
    this.dOut = new Float64Array(outDim);
  }

  get epochsDone(): number {
    return this.losses.length;
  }

  get done(): boolean {
    return this.losses.length >= this.config.epochs;
  }

  /** Monitoring loss of each finished epoch (see TrainResult.epochLoss). */
  get epochLoss(): Float64Array {
    return Float64Array.from(this.losses);
  }

  /** Trains up to `count` more epochs, never past config.epochs. Returns the number run. */
  runEpochs(count: number): number {
    const { n, inDim, outDim, x, y, binary, net, order, dOut } = this;
    const batch = this.config.batchSize;
    let ran = 0;
    while (ran < count && !this.done) {
      this.rng.shuffle(order);
      let monitor = 0;
      for (let start = 0; start < n; start += batch) {
        const end = Math.min(start + batch, n);
        const scale = 1 / ((end - start) * outDim);
        net.grads.fill(0);
        for (let s = start; s < end; s++) {
          const idx = order[s]!;
          const pred = net.forward(x, idx * inDim);
          monitor += sampleLossAndGrad(pred, y, idx * outDim, binary, scale, dOut);
          net.backward(dOut);
        }
        this.opt.step(net.params, net.grads);
      }
      this.losses.push(monitor / (n * outDim));
      ran++;
    }
    return ran;
  }

  /** A snapshot of the current policy; later training does not change it. */
  policy(): PolicyData {
    return {
      sizes: [...this.sizes],
      params: this.net.params.slice(),
      input: { mean: this.input.mean.slice(), std: this.input.std.slice() },
      output: { mean: this.output.mean.slice(), std: this.output.std.slice() },
      binaryOutputs: this.binary.flatMap((b, k) => (b ? [k] : [])),
    };
  }
}

/** Trains to completion in one call. Convenience wrapper around Trainer. */
export function trainPolicy(data: Dataset, cfg: TrainConfig, onEpoch?: EpochCallback): TrainResult {
  const t = new Trainer(data, cfg);
  while (!t.done) {
    t.runEpochs(1);
    const loss = t.epochLoss[t.epochsDone - 1]!;
    if (onEpoch?.(t.epochsDone, cfg.epochs, loss) === false) break;
  }
  return { policy: t.policy(), epochLoss: t.epochLoss };
}
