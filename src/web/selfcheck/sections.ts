/**
 * The measuring half of the self-check page: one function per section. All
 * timed work runs in workers started for that section and is timed here, on
 * the main thread, over whole trainings and whole rollout batches, because
 * browsers coarsen performance.now().
 */
import type { PolicyData } from "../../core/policy.js";
import { gunzip } from "../gzip.js";
import { goldenInfo, notRunGolden } from "./expected.js";
import { gzipFixture, gzipFixtureExpected } from "./gzipFixture.js";
import type { LivePage } from "./livePage.js";
import { DEMO_TRAIN, PROFILE_PARTS, ROLLOUTS, TICKS, WORKLOADS, combinedHash, type Workload } from "./plan.js";
import type { FileUrls } from "./protocol.js";
import { Remote, withWorker } from "./remote.js";
import {
  GOLDEN_IDS,
  ROLLOUT_BUDGET_MS,
  TRAINING_BUDGET_MS,
  statsOf,
  type GoldenResult,
  type GoldensData,
  type GzipData,
  type LoadData,
  type ProfileData,
  type ProfilePart,
  type RolloutRow,
  type RolloutRun,
  type RolloutsData,
  type SelfCheckEnv,
  type TrainingData,
  type WorkerSetup,
} from "./report.js";

export interface Context {
  readonly urls: FileUrls;
  readonly repeats: number;
  readonly progress: (text: string) => void;
}

/** Lets the page paint and settle before a timed run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 100));

const budgetOf = (timesMs: readonly number[], budgetMs: number) => {
  const stats = statsOf(timesMs);
  return { stats, budgetMs, medianWithinBudget: stats.median <= budgetMs, p95WithinBudget: stats.p95 <= budgetMs };
};

// ---------------------------------------------------------------------------
// Environment.

function supportsModuleWorkers(): boolean {
  let read = false;
  const url = URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
  try {
    const options = {
      get type(): WorkerType {
        read = true; // only browsers with module workers read this option
        return "module";
      },
    };
    new Worker(url, options).terminate();
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(url);
  }
  return read;
}

function webglRenderer(): string | null {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (gl === null) return null;
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(ext === null ? gl.RENDERER : ext.UNMASKED_RENDERER_WEBGL));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return name;
}

export function readEnv(): SelfCheckEnv {
  const renderer = webglRenderer();
  return {
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency || 1,
    devicePixelRatio: window.devicePixelRatio,
    crossOriginIsolated: window.crossOriginIsolated === true,
    automated: navigator.webdriver === true,
    webglRenderer: renderer,
    features: {
      webAssembly: typeof WebAssembly === "object",
      moduleWorker: supportsModuleWorkers(),
      decompressionStream: typeof DecompressionStream === "function",
      webgl2: renderer !== null,
    },
  };
}

// ---------------------------------------------------------------------------
// Goldens and gzip.

/** Collects the goldens one by one, so a crash still leaves a full list: the rest is "not run". */
export class GoldenCollector {
  private readonly results = new Map<string, GoldenResult>();
  private inWorker = false;

  constructor(private readonly onResult: (g: GoldenResult) => void) {}

  run({ urls, progress }: Context): Promise<GoldensData> {
    return withWorker(async (worker) => {
      this.inWorker = worker.inWorker;
      worker.onGolden = (g) => {
        this.results.set(g.id, g);
        this.onResult(g);
        const next = GOLDEN_IDS[this.results.size];
        if (next !== undefined) progress(`Goldens: ${goldenInfo(next).label}`);
      };
      await worker.call("goldens", { urls });
      return this.data("the worker did not report this value");
    });
  }

  data(reason: string): GoldensData {
    return { inWorker: this.inWorker, results: GOLDEN_IDS.map((id) => this.results.get(id) ?? notRunGolden(id, reason)) };
  }
}

export async function checkGzip(): Promise<GzipData> {
  const compressed = gzipFixture();
  const expected = gzipFixtureExpected();
  const decoded = await gunzip(compressed);
  return {
    fixtureBytesEqual: decoded.length === expected.length && decoded.every((b, i) => b === expected[i]),
    fixtureCompressedBytes: compressed.length,
    fixtureDecodedBytes: decoded.length,
  };
}

// ---------------------------------------------------------------------------
// Load.

export async function measureLoad(page: LivePage, { urls }: Context): Promise<LoadData> {
  const t = page.hook.loadTimings;
  const { wasmHeapBytes } = await withWorker((worker) => worker.call("heap", { urls }));
  return {
    iframeToReadyMs: page.toReadyMs,
    fetchMs: t["fetchMs"]!,
    mujocoMs: t["mujocoMs"]!,
    sceneMs: t["sceneMs"]!,
    alreadyInflated: page.hook.alreadyInflated.length,
    wasmHeapAfterLoadBytes: wasmHeapBytes,
  };
}

// ---------------------------------------------------------------------------
// Training.

export function measureTraining({ urls, repeats, progress }: Context): Promise<{ data: TrainingData; policy: PolicyData }> {
  return withWorker(async (worker) => {
    const { samples } = await worker.call("trainSetup", { urls });
    const times: number[] = [];
    const hashes: string[] = [];
    let policy: PolicyData | null = null;
    for (let i = 0; i <= repeats; i++) {
      progress(i === 0 ? "Training: warm-up run" : `Training: run ${i} of ${repeats}`);
      await settle();
      const t0 = performance.now();
      const result = await worker.call("train", {});
      times.push(performance.now() - t0);
      hashes.push(result.weightHash);
      policy = result.policy;
    }
    const timesMs = times.slice(1);
    const data: TrainingData = {
      samples,
      epochs: DEMO_TRAIN.epochs,
      layers: policy!.sizes,
      batchSize: DEMO_TRAIN.batchSize,
      learningRate: DEMO_TRAIN.learningRate,
      seed: DEMO_TRAIN.seed,
      warmupMs: times[0]!,
      timesMs,
      ...budgetOf(timesMs, TRAINING_BUDGET_MS),
      weightHash: hashes[0]!,
      sameHashEveryRun: hashes.every((h) => h === hashes[0]),
    };
    return { data, policy: policy! };
  });
}

/** The policy alone, for rollouts without a training section. Not timed. */
export function trainPolicyOnly({ urls }: Context): Promise<PolicyData> {
  return withWorker(async (worker) => {
    await worker.call("trainSetup", { urls });
    return (await worker.call("train", {})).policy;
  });
}

// ---------------------------------------------------------------------------
// Rollouts.

async function measurePool(workerCount: number, policy: PolicyData, { urls, repeats, progress }: Context): Promise<RolloutRun[]> {
  progress(`Rollouts: starting ${workerCount} worker(s)`);
  const pool = await Promise.all(Array.from({ length: workerCount }, () => Remote.start()));
  try {
    const setups = await Promise.all(pool.map((w) => w.call("rolloutSetup", { urls, policy })));
    const rangeStart = (w: number): number => Math.floor((w * ROLLOUTS) / workerCount);
    const runs: RolloutRun[] = [];
    for (const workload of WORKLOADS) {
      const times: number[] = [];
      const hashes: string[] = [];
      let rows: RolloutRow[] = [];
      let heaps: number[] = [];
      for (let i = 0; i <= repeats; i++) {
        progress(`Rollouts ${workload}, ${workerCount} worker(s): ${i === 0 ? "warm-up run" : `run ${i} of ${repeats}`}`);
        await settle();
        const t0 = performance.now();
        const parts = await Promise.all(pool.map((w, k) => w.call("rollouts", { workload, from: rangeStart(k), to: rangeStart(k + 1) })));
        times.push(performance.now() - t0);
        rows = parts.flatMap((p) => p.rows);
        heaps = parts.map((p) => p.wasmHeapBytes);
        hashes.push(combinedHash(rows.map((r) => r.finalHash)));
      }
      const timesMs = times.slice(1);
      runs.push({
        workload,
        workers: workerCount,
        rollouts: ROLLOUTS,
        ticksPerRollout: TICKS,
        warmupMs: times[0]!,
        timesMs,
        ...budgetOf(timesMs, ROLLOUT_BUDGET_MS),
        combinedHash: hashes[0]!,
        sameHashEveryRun: hashes.every((h) => h === hashes[0]),
        setup: pool.map((w, k): WorkerSetup => ({ startMs: w.startMs, ...setups[k]!, wasmHeapBytes: heaps[k]! })),
        rows,
      });
    }
    return runs;
  } finally {
    for (const w of pool) w.terminate();
  }
}

export async function measureRollouts(policy: PolicyData, hardwareConcurrency: number, ctx: Context): Promise<RolloutsData> {
  const runs = await measurePool(1, policy, ctx);
  const many = Math.min(4, hardwareConcurrency);
  if (many > 1) runs.push(...(await measurePool(many, policy, ctx)));
  return { runs };
}

// ---------------------------------------------------------------------------
// Profile.

export function measureProfile(policy: PolicyData, { urls, repeats, progress }: Context): Promise<ProfileData> {
  return withWorker(async (worker) => {
    await worker.call("rolloutSetup", { urls, policy });
    const parts: ProfilePart[] = [];
    for (const workload of WORKLOADS as readonly Workload[]) {
      progress(`Profile ${workload}: recording`);
      await worker.call("record", { workload });
      for (const part of PROFILE_PARTS) {
        const times: number[] = [];
        for (let i = 0; i <= repeats; i++) {
          progress(`Profile ${workload}, ${part}: ${i === 0 ? "warm-up run" : `run ${i} of ${repeats}`}`);
          await settle();
          const t0 = performance.now();
          await worker.call("part", { workload, part });
          times.push(performance.now() - t0);
        }
        const timesMs = times.slice(1);
        parts.push({ workload, part, timesMs, stats: statsOf(timesMs) });
      }
    }
    return { parts };
  });
}
