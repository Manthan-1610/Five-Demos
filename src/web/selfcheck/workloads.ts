/**
 * The training and rollout workloads of the browser self-check. No DOM, clock
 * or node:* use: callers pass demo-file text and decoded scene files, and do
 * all timing, so the same code runs in a worker and in Node.
 *
 * Training set: every tick of sample-same (1,034) then sample-3left2right
 * (1,298), then the first 168 rows again: exactly 2,500 samples.
 *
 * Rollouts: 20 per workload, TICKS control ticks (10 s) each, with the state
 * observed and the policy evaluated every tick.
 * - "P": the trained policy drives the arm (closed loop). loadPrototypeScene()
 *   accepts only the block start BLOCK_START_XY, so every rollout has the same
 *   start. Everything is deterministic, so the 20 rollouts are identical: P
 *   measures cost, not variety. P never closes the gripper: the arm moves
 *   above the block and hovers, so only C contains automatic sequences and
 *   grasp contacts.
 * - "C": the 10 demos of the two sample files, each replayed twice, then held
 *   still (zero planar action, current gripper command) up to TICKS. The
 *   policy's output is discarded. This guarantees grasp contacts.
 */
import type { MjData, MjModel } from "@mujoco/mujoco";
import { hashFloat64 } from "../../core/hash.js";
import { Policy, policyHash, type PolicyData } from "../../core/policy.js";
import { trainPolicy, type Dataset } from "../../core/train.js";
import {
  BLOCK_START_XY,
  GRIPPER_ACTION_INDEX,
  HOME_KEY_NAME,
  LIFT_Z,
  PHYSICS_STEPS_PER_TICK,
  PROTOTYPE_SCENE_PATH,
  createPrototypeSession,
  demosToDataset,
  loadPrototypeScene,
  parseDemoFile,
  type MujocoModule,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
  type RecordedDemo,
} from "../../sim/index.js";
import { DEMO_TRAIN, ROLLOUTS, SAMPLE_FILE_NAMES, TICKS, TRAINING_SAMPLES, type ProfilePartName, type Workload } from "./plan.js";
import { DEMOS_PER_FILE, type RolloutRow } from "./report.js";

export * from "./plan.js";

export type SampleTexts = Readonly<Record<(typeof SAMPLE_FILE_NAMES)[number], string>>;

/** Index of block_z in a state row (STATE_LAYOUT). */
const STATE_BLOCK_Z = 6;

/** The demos of one committed file. Throws on a file that does not parse. */
export function readDemos(name: string, text: string): RecordedDemo[] {
  const parsed = parseDemoFile(text);
  if (!parsed.ok) throw new Error(`${name}: ${parsed.error}`);
  if (parsed.demos.length !== DEMOS_PER_FILE) throw new Error(`${name}: expected ${DEMOS_PER_FILE} demos, got ${parsed.demos.length}`);
  return parsed.demos;
}

/** The 10 demos of the two sample files, in order. */
export function sampleDemos(texts: SampleTexts): RecordedDemo[] {
  return SAMPLE_FILE_NAMES.flatMap((name) => readDemos(name, texts[name]));
}

/** Repeats rows from the start until the dataset has exactly `count` samples. */
function padDataset(d: Dataset, count: number): Dataset {
  if (d.count > count) throw new Error(`training set: ${d.count} samples, more than ${count}`);
  const inputs = new Float64Array(count * d.inputSize);
  const targets = new Float64Array(count * d.outputSize);
  inputs.set(d.inputs);
  targets.set(d.targets);
  for (let r = d.count; r < count; r++) {
    const from = r % d.count;
    inputs.set(d.inputs.subarray(from * d.inputSize, (from + 1) * d.inputSize), r * d.inputSize);
    targets.set(d.targets.subarray(from * d.outputSize, (from + 1) * d.outputSize), r * d.outputSize);
  }
  return { ...d, inputs, targets, count };
}

export function trainingSet(demos: readonly RecordedDemo[]): Dataset {
  return padDataset(demosToDataset(demos), TRAINING_SAMPLES);
}

export function trainDemoPolicy(data: Dataset): { policy: PolicyData; weightHash: string } {
  const { policy } = trainPolicy(data, DEMO_TRAIN);
  return { policy, weightHash: policyHash(policy) };
}

/** What one rollout did, per tick: enough to run each part of the work on its own. */
interface Recording {
  readonly states: number[][];
  readonly actions: number[][];
  readonly ctrl: Float64Array[];
  finalHash: string;
}

/** One prototype scene plus everything a rollout needs. Free it with delete(). */
export class RolloutBench {
  private readonly scene: PrototypeSceneExt;
  private readonly session: PrototypeSessionExt;
  private readonly policy: Policy;
  private readonly out: Float64Array;
  private readonly recordings = new Map<Workload, Recording[]>();
  private raw: { model: MjModel; data: MjData; key: number } | null = null;

  constructor(
    private readonly mj: MujocoModule,
    files: ReadonlyMap<string, Uint8Array>,
    policy: PolicyData,
    private readonly demos: readonly RecordedDemo[],
  ) {
    for (const d of demos) if (d.actions.length > TICKS) throw new Error(`a demo has ${d.actions.length} ticks, more than ${TICKS}`);
    this.policy = new Policy(policy);
    this.out = new Float64Array(this.policy.outputSize);
    this.scene = loadPrototypeScene(mj, files);
    this.session = createPrototypeSession(this.scene);
  }

  /** Runs rollouts from..to-1 of a workload. */
  run(workload: Workload, from: number, to: number): RolloutRow[] {
    const rows: RolloutRow[] = [];
    for (let i = from; i < to; i++) rows.push(this.rollout(workload, i, null));
    return rows;
  }

  private rollout(workload: Workload, index: number, rec: Recording | null): RolloutRow {
    const { scene, session, policy, out } = this;
    const demoIndex = index % this.demos.length;
    const demo = workload === "C" ? this.demos[demoIndex]! : null;
    let grasped = false;
    let demoHashMatches: boolean | null = demo === null ? null : false;
    scene.reset();
    for (let t = 0; t < TICKS; t++) {
      const state = session.observe();
      if (state[STATE_BLOCK_Z]! > LIFT_Z && scene.gripperClosed()) grasped = true;
      policy.act(state, out);
      let action: readonly number[];
      if (demo === null) action = [out[0]!, out[1]!, out[GRIPPER_ACTION_INDEX]! > 0.5 ? 1 : 0];
      else if (t < demo.actions.length) action = demo.actions[t]!;
      else action = [0, 0, scene.gripperClosed() ? 1 : 0];
      scene.tick(action);
      if (demo !== null && t === demo.actions.length - 1) demoHashMatches = scene.stateHash() === demo.finalStateHash;
      if (rec !== null) {
        rec.states.push(state);
        rec.actions.push([...action]);
        rec.ctrl.push(scene.ctrlTargets());
      }
    }
    const finalHash = scene.stateHash();
    if (rec !== null) rec.finalHash = finalHash;
    return {
      index,
      blockStart: [BLOCK_START_XY[0], BLOCK_START_XY[1]],
      demo: demo === null ? null : `${SAMPLE_FILE_NAMES[Math.floor(demoIndex / DEMOS_PER_FILE)]!}:${demoIndex % DEMOS_PER_FILE}`,
      ticks: TICKS,
      grasped,
      finalHash,
      demoHashMatches,
    };
  }

  /** Records all rollouts of a workload; needed once before runPart(). Not for timing. */
  record(workload: Workload): void {
    const list: Recording[] = [];
    for (let i = 0; i < ROLLOUTS; i++) {
      const rec: Recording = { states: [], actions: [], ctrl: [], finalHash: "" };
      this.rollout(workload, i, rec);
      list.push(rec);
    }
    this.recordings.set(workload, list);
  }

  /**
   * One part of the work, over all 20 recorded rollouts. "physics only": raw
   * mj_step calls driven by the recorded actuator targets. "IK + physics":
   * scene.tick() with the recorded actions. "policy inference only": the
   * policy on the recorded states. "full": run(). Both physics parts must
   * reproduce every recorded final state, or this throws.
   */
  runPart(workload: Workload, part: ProfilePartName): void {
    if (part === "full") {
      this.run(workload, 0, ROLLOUTS);
      return;
    }
    const recordings = this.recordings.get(workload);
    if (recordings === undefined) throw new Error(`runPart: record("${workload}") first`);
    for (const rec of recordings) {
      if (part === "policy inference only") {
        for (const state of rec.states) this.policy.act(state, this.out);
        continue;
      }
      let hash: string;
      if (part === "physics only") hash = this.physicsOnly(rec);
      else {
        this.scene.reset();
        for (const action of rec.actions) this.scene.tick(action);
        hash = this.scene.stateHash();
      }
      if (hash !== rec.finalHash) throw new Error(`${workload}, ${part}: final state ${hash} differs from the recorded ${rec.finalHash}`);
    }
  }

  private physicsOnly(rec: Recording): string {
    const { mj } = this;
    if (this.raw === null) {
      const model = mj.MjModel.from_xml_path("/" + PROTOTYPE_SCENE_PATH); // written to the VFS by loadPrototypeScene()
      this.raw = { model, data: new mj.MjData(model), key: mj.mj_name2id(model, mj.mjtObj.mjOBJ_KEY.value, HOME_KEY_NAME) };
    }
    const { model, data, key } = this.raw;
    mj.mj_resetDataKeyframe(model, data, key);
    mj.mj_forward(model, data);
    for (const targets of rec.ctrl) {
      (data.ctrl as Float64Array).set(targets);
      for (let s = 0; s < PHYSICS_STEPS_PER_TICK; s++) mj.mj_step(model, data);
    }
    return hashFloat64(
      Float64Array.from(data.qpos as Float64Array),
      Float64Array.from(data.qvel as Float64Array),
      Float64Array.from(data.act as Float64Array),
      Float64Array.of(data.time),
    );
  }

  delete(): void {
    if (this.raw !== null) {
      this.raw.data.delete();
      this.raw.model.delete();
      this.raw = null;
    }
    this.scene.delete();
  }
}
