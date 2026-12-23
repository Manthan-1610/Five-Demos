import { detSigmoid } from "./detmath.js";
import { hashFloat64 } from "./hash.js";
import { Mlp } from "./mlp.js";
import type { Normalizer } from "./normalize.js";

/**
 * A trained behaviour-cloning policy as plain data. This is what the training
 * worker sends to the simulation worker. The numeric arrays (params and the
 * normalizers) are Float64Arrays whose buffers can be transferred without
 * copying; sizes and binaryOutputs are small plain arrays.
 */
export interface PolicyData {
  sizes: number[];
  params: Float64Array;
  input: Normalizer;
  output: Normalizer;
  /** Indices of binary outputs; act() returns a probability in [0, 1] for them. */
  binaryOutputs: number[];
}

/** Runs a policy: normalize state, run the network, de-normalize the action. */
export class Policy {
  private readonly net: Mlp;
  private readonly x: Float64Array;
  private readonly binary: boolean[];

  readonly data: PolicyData;

  /** Validates and copies `data`, so later changes to it cannot alter this policy. */
  constructor(data: PolicyData) {
    validatePolicyData(data);
    this.data = clonePolicyData(data);
    this.net = new Mlp(this.data.sizes, this.data.params);
    this.x = new Float64Array(this.data.sizes[0]!);
    this.binary = Array.from({ length: this.outputSize }, (_, k) => this.data.binaryOutputs.includes(k));
  }

  get inputSize(): number {
    return this.data.sizes[0]!;
  }

  get outputSize(): number {
    return this.data.sizes[this.data.sizes.length - 1]!;
  }

  /** Writes the action for `state` into `out` and returns `out`. */
  act(state: ArrayLike<number>, out: Float64Array = new Float64Array(this.outputSize)): Float64Array {
    const { input, output } = this.data;
    if (state.length !== this.inputSize) throw new RangeError(`policy: expected state of length ${this.inputSize}, got ${state.length}`);
    for (let k = 0; k < this.x.length; k++) this.x[k] = (state[k]! - input.mean[k]!) / input.std[k]!;
    const y = this.net.forward(this.x);
    for (let k = 0; k < y.length; k++) {
      out[k] = this.binary[k] ? detSigmoid(y[k]!) : y[k]! * output.std[k]! + output.mean[k]!;
    }
    return out;
  }
}

/** Hash of everything that affects the policy's behaviour. */
export function policyHash(p: PolicyData): string {
  return hashFloat64(
    Float64Array.from(p.sizes),
    Float64Array.from(p.binaryOutputs),
    p.params,
    p.input.mean,
    p.input.std,
    p.output.mean,
    p.output.std,
  );
}

export function clonePolicyData(p: PolicyData): PolicyData {
  return {
    sizes: [...p.sizes],
    params: p.params.slice(),
    input: { mean: p.input.mean.slice(), std: p.input.std.slice() },
    output: { mean: p.output.mean.slice(), std: p.output.std.slice() },
    binaryOutputs: [...p.binaryOutputs],
  };
}

/** Largest network a policy file may describe; well above the MVP's ~5k parameters. */
const MAX_LAYER = 1024;
const MAX_LAYERS = 8;
const MAX_PARAMS = 1_000_000;

/** Throws a RangeError unless `p` is a self-consistent, finite policy. */
export function validatePolicyData(p: PolicyData): void {
  const { sizes } = p;
  if (!Array.isArray(sizes) || sizes.length < 2 || sizes.length > MAX_LAYERS + 1) {
    throw new RangeError("policy: sizes must list 2 to 9 layer widths");
  }
  if (sizes.some((n) => !Number.isInteger(n) || n < 1 || n > MAX_LAYER)) {
    throw new RangeError(`policy: layer widths must be integers in [1, ${MAX_LAYER}]`);
  }
  const count = Mlp.paramCount(sizes);
  if (count > MAX_PARAMS) throw new RangeError("policy: too many parameters");
  if (!(p.params instanceof Float64Array) || p.params.length !== count) {
    throw new RangeError(`policy: expected ${count} parameters`);
  }
  const inDim = sizes[0]!;
  const outDim = sizes[sizes.length - 1]!;
  for (const [name, arr, len] of [
    ["input.mean", p.input?.mean, inDim],
    ["input.std", p.input?.std, inDim],
    ["output.mean", p.output?.mean, outDim],
    ["output.std", p.output?.std, outDim],
  ] as const) {
    if (!(arr instanceof Float64Array) || arr.length !== len) throw new RangeError(`policy: ${name} must have length ${len}`);
  }
  for (const arr of [p.params, p.input.mean, p.input.std, p.output.mean, p.output.std]) {
    for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) throw new RangeError("policy: non-finite number");
  }
  for (const arr of [p.input.std, p.output.std]) {
    for (let i = 0; i < arr.length; i++) if (!(arr[i]! > 0)) throw new RangeError("policy: std must be positive");
  }
  const b = p.binaryOutputs;
  if (!Array.isArray(b) || b.some((k) => !Number.isInteger(k) || k < 0 || k >= outDim) || new Set(b).size !== b.length) {
    throw new RangeError("policy: binaryOutputs must be distinct output indices");
  }
}

/** Plain-JSON form of a policy: the basis of the experiment file format. */
export interface PolicyJson {
  format: "five-demos/policy";
  version: 1;
  sizes: number[];
  binaryOutputs: number[];
  params: number[];
  input: { mean: number[]; std: number[] };
  output: { mean: number[]; std: number[] };
}

/**
 * JSON.stringify writes the shortest decimal that parses back to the same
 * double, so policyToJson -> JSON.stringify -> JSON.parse -> policyFromJson
 * round-trips bit-exactly (finite values only, which validation guarantees).
 */
export function policyToJson(p: PolicyData): PolicyJson {
  validatePolicyData(p);
  return {
    format: "five-demos/policy",
    version: 1,
    sizes: [...p.sizes],
    binaryOutputs: [...p.binaryOutputs],
    params: Array.from(p.params),
    input: { mean: Array.from(p.input.mean), std: Array.from(p.input.std) },
    output: { mean: Array.from(p.output.mean), std: Array.from(p.output.std) },
  };
}

/** Parses an untrusted, already JSON.parse'd value. Throws RangeError on anything unexpected. */
export function policyFromJson(value: unknown): PolicyData {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const nums = (v: unknown, what: string, max: number): number[] => {
    if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== "number")) {
      throw new RangeError(`policy file: ${what} must be an array of at most ${max} numbers`);
    }
    return v as number[];
  };
  if (!isObj(value) || value["format"] !== "five-demos/policy") throw new RangeError("policy file: not a Five Demos policy");
  if (value["version"] !== 1) throw new RangeError(`policy file: unsupported version ${String(value["version"])}`);
  const input = value["input"];
  const output = value["output"];
  if (!isObj(input) || !isObj(output)) throw new RangeError("policy file: missing normalizers");
  const data: PolicyData = {
    sizes: nums(value["sizes"], "sizes", MAX_LAYERS + 1),
    binaryOutputs: nums(value["binaryOutputs"], "binaryOutputs", MAX_LAYER),
    params: Float64Array.from(nums(value["params"], "params", MAX_PARAMS)),
    input: {
      mean: Float64Array.from(nums(input["mean"], "input.mean", MAX_LAYER)),
      std: Float64Array.from(nums(input["std"], "input.std", MAX_LAYER)),
    },
    output: {
      mean: Float64Array.from(nums(output["mean"], "output.mean", MAX_LAYER)),
      std: Float64Array.from(nums(output["std"], "output.std", MAX_LAYER)),
    },
  };
  validatePolicyData(data);
  return data;
}
