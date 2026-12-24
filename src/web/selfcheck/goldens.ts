/**
 * Computes every golden of the self-check (GOLDEN_IDS in report.ts) and
 * compares it with its expected value. No DOM, clock or node:* use: the
 * caller supplies MuJoCo and the files, so a worker and a Node test run the
 * same code.
 */
import { detExp } from "../../core/detmath.js";
import { hashFloat64 } from "../../core/hash.js";
import { policyHash, type PolicyData } from "../../core/policy.js";
import { trainPolicy, type Dataset } from "../../core/train.js";
import { SPIKE_SCENE_PATH, loadPrototypeScene, loadSpikeScene, replayDemo, type MujocoModule, type RecordedDemo } from "../../sim/index.js";
import { clusteredScenes, recordDemos } from "../../../test/fixtures/planarTask.js";
import { DETEXP_CASES, SPIKE_STEPS, TOY_DATA, TOY_TRAIN, goldenInfo, notRunGolden } from "./expected.js";
import { ROLLOUTS, SAMPLE_FILE_NAMES, combinedHash, errorText, type DemoFileName } from "./plan.js";
import { DEMO_FILE_NAMES, DEMOS_PER_FILE, GOLDEN_IDS, type GoldenResult } from "./report.js";
import { RolloutBench, readDemos, trainDemoPolicy, trainingSet } from "./workloads.js";

/** Each source is read at most once; a rejection marks the goldens that need it as "not run". */
export interface GoldenSources {
  mujoco(): Promise<MujocoModule>;
  /** Decoded files of the spike scene, its XML included, keyed by VFS path. */
  spikeFiles(): Promise<ReadonlyMap<string, Uint8Array>>;
  /** Decoded files of the prototype scene, keyed by VFS path. */
  prototypeFiles(): Promise<ReadonlyMap<string, Uint8Array>>;
  demoText(name: DemoFileName): Promise<string>;
}

/** IEEE 754 bit pattern of x as 16 hex digits. */
export function bitsOf(x: number): string {
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, x, false);
  const hex = (n: number): string => n.toString(16).padStart(8, "0");
  return hex(v.getUint32(0, false)) + hex(v.getUint32(4, false));
}

function toyDataset(): Dataset {
  return recordDemos(clusteredScenes(TOY_DATA.scenes, TOY_DATA.sceneSeed), TOY_DATA.steps, TOY_DATA.noise, TOY_DATA.demoSeed);
}

/** Computes all goldens in GOLDEN_IDS order and calls emit after each one. Never rejects for a failing golden. */
export async function runGoldens(sources: GoldenSources, emit: (g: GoldenResult) => void): Promise<GoldenResult[]> {
  const results: GoldenResult[] = [];
  const golden = async (id: string, compute: () => Promise<string> | string, expectedOf?: () => string): Promise<void> => {
    let expected: string | undefined;
    let result: GoldenResult;
    try {
      expected = expectedOf?.() ?? goldenInfo(id).expected ?? undefined;
      const actual = await compute();
      if (expected === undefined) throw new Error("no expected value");
      const ok = actual === expected;
      result = { id, label: goldenInfo(id).label, expected, actual, status: ok ? "pass" : "fail", reason: ok ? null : "the values differ" };
    } catch (err) {
      result = notRunGolden(id, errorText(err), expected);
    }
    results.push(result);
    emit(result);
  };
  /** Runs once; later callers get the same value or the same error. */
  const once = <T>(f: () => Promise<T>): (() => Promise<T>) => {
    let p: Promise<T> | null = null;
    return () => (p ??= f());
  };

  for (let i = 0; i < DETEXP_CASES.length; i++) await golden(`detexp:${i}`, () => bitsOf(detExp(DETEXP_CASES[i]![0])));

  const toy = once(async () => toyDataset());
  await golden("dataset:toy", async () => {
    const d = await toy();
    return hashFloat64(d.inputs, d.targets);
  });
  await golden("weights:toy", async () => policyHash(trainPolicy(await toy(), { ...TOY_TRAIN }).policy));

  const mujoco = once(() => sources.mujoco());
  const spike = once(async () => loadSpikeScene(await mujoco(), await sources.spikeFiles(), SPIKE_SCENE_PATH));
  await golden("state:spike-reset", async () => (await spike()).stateHash());
  await golden("state:spike-1000", async () => {
    const scene = await spike();
    scene.reset();
    scene.step(SPIKE_STEPS);
    return scene.stateHash();
  });

  const prototypeFiles = once(() => sources.prototypeFiles());
  const prototype = once(async () => loadPrototypeScene(await mujoco(), await prototypeFiles()));
  await golden("state:home", async () => {
    const scene = await prototype();
    scene.reset();
    return scene.stateHash();
  });

  const demos = new Map<string, RecordedDemo[] | Error>();
  for (const name of DEMO_FILE_NAMES) {
    try {
      demos.set(name, readDemos(name, await sources.demoText(name)));
    } catch (err) {
      demos.set(name, new Error(errorText(err)));
    }
  }
  const demosOf = (name: string): RecordedDemo[] => {
    const d = demos.get(name)!;
    if (d instanceof Error) throw d;
    return d;
  };
  for (const name of DEMO_FILE_NAMES) {
    for (let i = 0; i < DEMOS_PER_FILE; i++) {
      await golden(
        `demo:${name}:${i}`,
        async () => replayDemo(await prototype(), demosOf(name)[i]!),
        () => demosOf(name)[i]!.finalStateHash,
      );
    }
  }

  const samples = (): RecordedDemo[] => SAMPLE_FILE_NAMES.flatMap((name) => demosOf(name));
  const trained = once(async (): Promise<{ policy: PolicyData; weightHash: string }> => trainDemoPolicy(trainingSet(samples())));
  await golden("weights:demos", async () => (await trained()).weightHash);
  await golden("rollouts:policy", async () => {
    const bench = new RolloutBench(await mujoco(), await prototypeFiles(), (await trained()).policy, samples());
    try {
      return combinedHash(bench.run("P", 0, ROLLOUTS).map((r) => r.finalHash));
    } finally {
      bench.delete();
    }
  });

  for (const scene of [spike, prototype]) await scene().then((s) => s.delete(), () => undefined);
  if (results.map((g) => g.id).join("|") !== GOLDEN_IDS.join("|")) throw new Error("the goldens computed are not GOLDEN_IDS");
  return results;
}
