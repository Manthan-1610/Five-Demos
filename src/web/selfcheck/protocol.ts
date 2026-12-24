/**
 * Messages between the self-check page and its worker. The page sends one
 * request at a time and waits for its reply, so a request is also the start
 * signal of a timed run.
 */
import type { PolicyData } from "../../core/policy.js";
import type { DemoFileName, ProfilePartName, Workload } from "./plan.js";
import type { GoldenResult, RolloutRow } from "./report.js";

/** Absolute URLs of the files a worker fetches. */
export interface FileUrls {
  /** Page base URL; the shipped scene files are fetched relative to it. */
  readonly base: string;
  readonly spikeScene: string;
  readonly demos: Readonly<Record<DemoFileName, string>>;
}

/** Request name -> [arguments, reply]. */
export interface Calls {
  /** Computes all goldens; also posts one "golden" message per value. */
  goldens: [{ readonly urls: FileUrls }, readonly GoldenResult[]];
  /** Loads MuJoCo and one prototype scene. */
  heap: [{ readonly urls: FileUrls }, { readonly wasmHeapBytes: number }];
  /** Fetches the two sample files and builds the training set. */
  trainSetup: [{ readonly urls: FileUrls }, { readonly samples: number }];
  train: [Record<never, never>, { readonly policy: PolicyData; readonly weightHash: string }];
  /** Fetches the files, loads MuJoCo and compiles one scene. */
  rolloutSetup: [
    { readonly urls: FileUrls; readonly policy: PolicyData },
    { readonly mujocoMs: number; readonly scenesMs: number; readonly sceneCount: number },
  ];
  /** Runs rollouts from..to-1. */
  rollouts: [
    { readonly workload: Workload; readonly from: number; readonly to: number },
    { readonly rows: readonly RolloutRow[]; readonly wasmHeapBytes: number },
  ];
  /** Records all rollouts of a workload, for "part". */
  record: [{ readonly workload: Workload }, null];
  part: [{ readonly workload: Workload; readonly part: ProfilePartName }, null];
}
export type CallName = keyof Calls;

export type Request = { [K in CallName]: { readonly call: K; readonly args: Calls[K][0] } }[CallName];

export type Reply =
  /** First message, once the worker's modules are loaded. */
  | { readonly type: "hello"; readonly inWorker: boolean }
  | { readonly type: "golden"; readonly result: GoldenResult }
  | { readonly type: "reply"; readonly value: Calls[CallName][1] }
  | { readonly type: "error"; readonly message: string };
