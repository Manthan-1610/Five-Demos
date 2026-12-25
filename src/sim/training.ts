/**
 * From recorded demos to a policy: demos -> clean samples -> training on
 * exactly those samples -> a fit report that shows the gripper changes
 * separately. A good fit is not task success; only rollouts show that.
 *
 * Deterministic and platform-neutral.
 */
import { Policy, type PolicyData } from "../core/policy.js";
import { DEFAULT_TRAIN_CONFIG, trainPolicy, type Dataset, type EpochCallback, type TrainConfig } from "../core/train.js";
import { MAX_EE_STEP } from "./control.js";
import {
  ACTION_SIZE,
  ACTION_STD_FLOORS,
  GRIPPER_ACTION_INDEX,
  STATE_GRIPPER_INDEX,
  STATE_SIZE,
  STATE_STD_FLOORS,
  type RecordedDemo,
} from "./demo.js";
import { POLICY_CLOSE_THRESHOLD } from "./rollout.js";
import { VerticalMachine, type VerticalScheme } from "./vertical.js";

// ---------------------------------------------------------------------------
// Cleaning.

/**
 * What the scene did with a recorded tick. Exactly one kind per tick, decided
 * in this order:
 * - "automatic": a sequence was already running before the tick, so the scene
 *   ignored the recorded action, whatever it says.
 * - "change": the scene accepted a gripper command change, with or without
 *   planar motion.
 * - "moving": the recorded dx or dy is not zero.
 * - "idle": everything else.
 */
export type TickKind = "automatic" | "change" | "moving" | "idle";

/**
 * The kind of every tick, one array per demo. scheme must be the one the demos
 * were recorded with (the demo file names it). Throws a RangeError if a
 * recorded gripper_closed differs from the jaw state the scheme gives: the
 * scheme is wrong or the demo was edited, and the wrong ticks would be dropped.
 */
export function classifyDemos(demos: readonly RecordedDemo[], scheme: VerticalScheme): TickKind[][] {
  return demos.map((demo, i) => {
    const machine = new VerticalMachine(scheme);
    return demo.actions.map((action, t): TickKind => {
      const recorded = demo.states[t]?.[STATE_GRIPPER_INDEX];
      const expected = machine.jawClosed ? 1 : 0;
      if (recorded !== expected) {
        throw new RangeError(`demos[${i}] tick ${t}: recorded gripper_closed is ${recorded}, but scheme "${scheme}" gives ${expected}`);
      }
      const automatic = machine.sequenceActive;
      const changed = machine.tick(action[GRIPPER_ACTION_INDEX]);
      if (automatic) return "automatic";
      if (changed) return "change";
      return action[0] !== 0 || action[1] !== 0 ? "moving" : "idle";
    });
  });
}

/** Tick counts. automatic + idle + moving + closes + opens = total; moving + closes + opens = kept. */
export interface CleanCounts {
  readonly total: number;
  readonly automatic: number;
  readonly idle: number;
  /** Moving ticks that are not a change. */
  readonly moving: number;
  readonly closes: number;
  readonly opens: number;
  readonly kept: number;
}

export interface CleanDemos {
  /** One row per kept tick, demos in order, ticks in order, none repeated. With normalizer floors. */
  readonly dataset: Dataset;
  readonly counts: CleanCounts;
  /** One entry per dataset row: true where the scene accepted a gripper command change. */
  readonly isChange: readonly boolean[];
}

/**
 * Keeps the change and moving ticks and drops the others.
 *
 * Automatic ticks go because the scene ignored their action. Idle ticks go
 * everywhere, also in the middle of a demo: a pause just before a click has almost
 * the same state as the click but the label "stand still, gripper unchanged", so it
 * contradicts the sample that matters most.
 *
 * Idle means exactly zero motion. A tolerance would change almost nothing: of
 * the "moving" ticks in the four committed files, those shorter than 0.1 mm are
 * 4 of 892 (founder-2026-12-23), 0 of 343 (founder-2026-12-24), 1 of 277
 * (sample-same) and 0 of 541 (sample-3left2right).
 *
 * Throws a RangeError if there are no demos, if no sample is left, or as
 * classifyDemos does.
 */
export function cleanDemos(demos: readonly RecordedDemo[], scheme: VerticalScheme): CleanDemos {
  if (demos.length === 0) throw new RangeError("cleanDemos: no demos");
  const kinds = classifyDemos(demos, scheme);
  const inputs: number[] = [];
  const targets: number[] = [];
  const isChange: boolean[] = [];
  const n = { total: 0, automatic: 0, idle: 0, moving: 0, closes: 0, opens: 0 };
  for (let i = 0; i < demos.length; i++) {
    const { states, actions } = demos[i]!;
    for (let t = 0; t < actions.length; t++) {
      const kind = kinds[i]![t]!;
      n.total++;
      if (kind === "change") n[actions[t]![GRIPPER_ACTION_INDEX] === 1 ? "closes" : "opens"]++;
      else n[kind]++;
      if (kind === "automatic" || kind === "idle") continue;
      inputs.push(...states[t]!);
      targets.push(...actions[t]!);
      isChange.push(kind === "change");
    }
  }
  const kept = isChange.length;
  if (kept === 0) {
    throw new RangeError(`cleanDemos: no samples left (${n.total} ticks: ${n.automatic} automatic, ${n.idle} idle)`);
  }
  return {
    dataset: {
      inputs: Float64Array.from(inputs),
      targets: Float64Array.from(targets),
      inputSize: STATE_SIZE,
      outputSize: ACTION_SIZE,
      count: kept,
      binaryOutputs: [GRIPPER_ACTION_INDEX],
      inputFloors: STATE_STD_FLOORS,
      targetFloors: ACTION_STD_FLOORS,
    },
    counts: { ...n, kept },
    isChange,
  };
}

// ---------------------------------------------------------------------------
// Fit report.

/** Samples with a wrong gripper command. The share over zero samples is "none", never 0. */
export interface FitTally {
  readonly count: number;
  readonly wrong: number;
  readonly wrongShare: number | "none";
}

export interface FitReport {
  readonly gripper: {
    /** Samples on which the recorded command changes: closes + opens. */
    readonly changes: FitTally;
    readonly closes: FitTally;
    readonly opens: FitTally;
    readonly elsewhere: FitTally;
    readonly overall: FitTally;
  };
  /** Mean length of (dx, dy) predicted minus recorded, as a fraction of MAX_EE_STEP; "none" over zero samples. */
  readonly motion: {
    readonly samples: number;
    readonly error: number | "none";
    /**
     * Samples whose recorded dx or dy is not zero. That includes a gripper
     * change that also moves, so it can be larger than CleanCounts.moving.
     */
    readonly movingSamples: number;
    readonly movingError: number | "none";
  };
}

const mean = (sum: number, count: number): number | "none" => (count === 0 ? "none" : sum / count);
const tally = (count: number, wrong: number): FitTally => ({ count, wrong, wrongShare: mean(wrong, count) });

/**
 * Compares a policy with the samples of a dataset in the demo layout. act
 * writes the policy's action for a state into out (as Policy.act does).
 *
 * isChange marks the rows with a gripper command change (from cleanDemos, or
 * from classifyDemos). They cannot be found by comparing neighbouring rows,
 * because rows are dropped and demos follow each other. Throws a RangeError if
 * the dataset does not have the demo layout's input and output sizes, if the
 * length of isChange is not dataset.count, or if the policy returns a
 * non-finite number: NaN would otherwise count as "open".
 */
export function measureFit(
  dataset: Dataset,
  isChange: readonly boolean[],
  act: (state: Float64Array, out: Float64Array) => void,
): FitReport {
  const { inputs, targets, inputSize, outputSize, count } = dataset;
  if (inputSize !== STATE_SIZE || outputSize !== ACTION_SIZE) {
    throw new RangeError(
      `measureFit: dataset has ${inputSize} inputs and ${outputSize} outputs, expected ${STATE_SIZE} and ${ACTION_SIZE}`,
    );
  }
  if (isChange.length !== count) throw new RangeError(`measureFit: ${isChange.length} change marks for ${count} samples`);
  const out = new Float64Array(outputSize);
  const n = { closes: 0, opens: 0, elsewhere: 0 };
  const wrong = { closes: 0, opens: 0, elsewhere: 0 };
  let error = 0;
  let movingError = 0;
  let movingSamples = 0;
  for (let r = 0; r < count; r++) {
    act(inputs.subarray(r * inputSize, (r + 1) * inputSize), out);
    for (let k = 0; k < outputSize; k++) {
      if (!Number.isFinite(out[k])) throw new RangeError(`measureFit: policy output ${k} is ${out[k]} at row ${r}`);
    }
    const dx = targets[r * outputSize]!;
    const dy = targets[r * outputSize + 1]!;
    const close = targets[r * outputSize + GRIPPER_ACTION_INDEX] === 1;
    const ex = out[0]! - dx;
    const ey = out[1]! - dy;
    const e = Math.sqrt(ex * ex + ey * ey) / MAX_EE_STEP;
    error += e;
    if (dx !== 0 || dy !== 0) {
      movingError += e;
      movingSamples++;
    }
    const part = !isChange[r] ? "elsewhere" : close ? "closes" : "opens";
    n[part]++;
    if (out[GRIPPER_ACTION_INDEX]! > POLICY_CLOSE_THRESHOLD !== close) wrong[part]++;
  }
  return {
    gripper: {
      changes: tally(n.closes + n.opens, wrong.closes + wrong.opens),
      closes: tally(n.closes, wrong.closes),
      opens: tally(n.opens, wrong.opens),
      elsewhere: tally(n.elsewhere, wrong.elsewhere),
      overall: tally(count, wrong.closes + wrong.opens + wrong.elsewhere),
    },
    motion: { samples: count, error: mean(error, count), movingSamples, movingError: mean(movingError, movingSamples) },
  };
}

// ---------------------------------------------------------------------------
// The pipeline.

export interface DemoTrainResult {
  readonly policy: PolicyData;
  readonly counts: CleanCounts;
  /** The policy against the samples it was trained on. */
  readonly fit: FitReport;
  /** See TrainResult.epochLoss. */
  readonly epochLoss: Float64Array;
}

/**
 * Weight updates that training on demos aims for. A fixed number of epochs
 * would train a small set of demos far less than a large one. Chosen by the fit
 * on the scripted demos and the 5 s training budget, timed in Node only (E30 in
 * docs/known-issues.md).
 */
export const DEMO_TRAIN_UPDATES = 4000;

/**
 * The default settings for training on `samples` cleaned samples:
 * DEFAULT_TRAIN_CONFIG with the smallest number of epochs that makes at least
 * DEMO_TRAIN_UPDATES weight updates. Throws a RangeError unless samples is a
 * positive integer.
 */
export function demoTrainConfig(samples: number, seed: number = DEFAULT_TRAIN_CONFIG.seed): TrainConfig {
  if (!Number.isSafeInteger(samples) || samples < 1) throw new RangeError(`demoTrainConfig: samples must be a positive integer, got ${samples}`);
  const updatesPerEpoch = Math.ceil(samples / DEFAULT_TRAIN_CONFIG.batchSize);
  return { ...DEFAULT_TRAIN_CONFIG, epochs: Math.ceil(DEMO_TRAIN_UPDATES / updatesPerEpoch), seed };
}

/**
 * Cleans the demos, trains on exactly the kept samples and reports the fit.
 * Without a config it uses demoTrainConfig for the number of kept samples; a
 * given config is used as it is. If onEpoch returns false, training stops there
 * and the policy so far is reported.
 */
export function trainOnDemos(
  demos: readonly RecordedDemo[],
  scheme: VerticalScheme,
  config?: TrainConfig,
  onEpoch?: EpochCallback,
): DemoTrainResult {
  const { dataset, counts, isChange } = cleanDemos(demos, scheme);
  const { policy: data, epochLoss } = trainPolicy(dataset, config ?? demoTrainConfig(counts.kept), onEpoch);
  const policy = new Policy(data);
  const fit = measureFit(dataset, isChange, (state, out) => policy.act(state, out));
  return { policy: data, counts, fit, epochLoss };
}
