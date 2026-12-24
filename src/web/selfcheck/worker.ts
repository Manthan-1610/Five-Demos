/**
 * Module worker of the self-check: goldens, training, rollouts and the heap
 * measurement. The page starts a fresh one per section and terminates it
 * afterwards. All timed work is timed by the page; only one-off set-up phases
 * are timed here.
 */
import { loadMujoco, loadPrototypeScene, wasmHeapBytes, PROTOTYPE_SCENE_PATH, PROTOTYPE_SHIPPED_PATHS, SPIKE_SCENE_PATH } from "../../sim/index.js";
import type { MujocoModule } from "../../sim/index.js";
import type { Dataset } from "../../core/train.js";
import { fetchSceneFiles } from "../gzip.js";
import { runGoldens } from "./goldens.js";
import { errorText } from "./plan.js";
import type { CallName, Calls, FileUrls, Reply, Request } from "./protocol.js";
import { RolloutBench, sampleDemos, trainDemoPolicy, trainingSet } from "./workloads.js";

interface WorkerScope {
  postMessage(message: Reply): void;
  onmessage: ((ev: MessageEvent<Request>) => void) | null;
}
const scope = self as unknown as WorkerScope;

async function fetchBody(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${res.statusText}`);
  return res;
}

const prototypeFiles = async (urls: FileUrls): Promise<Map<string, Uint8Array>> => (await fetchSceneFiles(urls.base, PROTOTYPE_SHIPPED_PATHS)).files;

async function samples(urls: FileUrls): Promise<ReturnType<typeof sampleDemos>> {
  const text = async (url: string): Promise<string> => (await fetchBody(url)).text();
  return sampleDemos({ "sample-same": await text(urls.demos["sample-same"]), "sample-3left2right": await text(urls.demos["sample-3left2right"]) });
}

let dataset: Dataset | null = null;
let rollouts: { bench: RolloutBench; mj: MujocoModule } | null = null;

function ready<T>(value: T | null, setup: CallName): T {
  if (value === null) throw new Error(`call ${setup} first`);
  return value;
}

const handlers: { [K in CallName]: (args: Calls[K][0]) => Promise<Calls[K][1]> | Calls[K][1] } = {
  goldens({ urls }) {
    const files = prototypeFiles(urls);
    files.catch(() => undefined); // reported by the goldens that need the files
    return runGoldens(
      {
        mujoco: loadMujoco,
        prototypeFiles: () => files,
        async spikeFiles() {
          const spike = new Map(await files); // the same model and meshes with another scene XML
          spike.delete(PROTOTYPE_SCENE_PATH);
          spike.set(SPIKE_SCENE_PATH, new Uint8Array(await (await fetchBody(urls.spikeScene)).arrayBuffer()));
          return spike;
        },
        demoText: async (name) => (await fetchBody(urls.demos[name])).text(),
      },
      (result) => scope.postMessage({ type: "golden", result }),
    );
  },

  async heap({ urls }) {
    const files = await prototypeFiles(urls);
    const mj = await loadMujoco();
    loadPrototypeScene(mj, files);
    return { wasmHeapBytes: wasmHeapBytes(mj) };
  },

  async trainSetup({ urls }) {
    dataset = trainingSet(await samples(urls));
    return { samples: dataset.count };
  },

  train: () => trainDemoPolicy(ready(dataset, "trainSetup")),

  async rolloutSetup({ urls, policy }) {
    const [files, demos] = await Promise.all([prototypeFiles(urls), samples(urls)]);
    const t0 = performance.now();
    const mj = await loadMujoco();
    const t1 = performance.now();
    rollouts = { bench: new RolloutBench(mj, files, policy, demos), mj };
    return { mujocoMs: t1 - t0, scenesMs: performance.now() - t1, sceneCount: 1 };
  },

  rollouts({ workload, from, to }) {
    const { bench, mj } = ready(rollouts, "rolloutSetup");
    return { rows: bench.run(workload, from, to), wasmHeapBytes: wasmHeapBytes(mj) };
  },

  record({ workload }) {
    ready(rollouts, "rolloutSetup").bench.record(workload);
    return null;
  },

  part({ workload, part }) {
    ready(rollouts, "rolloutSetup").bench.runPart(workload, part);
    return null;
  },
};

const fail = (err: unknown): void => scope.postMessage({ type: "error", message: errorText(err) });

async function handle<K extends CallName>(call: K, args: Calls[K][0]): Promise<void> {
  try {
    scope.postMessage({ type: "reply", value: await handlers[call](args) });
  } catch (err) {
    fail(err);
  }
}

self.addEventListener("unhandledrejection", (ev) => fail(ev.reason));
scope.onmessage = (ev) => void handle(ev.data.call, ev.data.args as never);
scope.postMessage({ type: "hello", inWorker: typeof document === "undefined" && "WorkerGlobalScope" in self });
