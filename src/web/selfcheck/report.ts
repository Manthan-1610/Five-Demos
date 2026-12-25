/**
 * The self-check report: types, statistics and a strict validator. Shared by
 * selfcheck.html (which writes the report), bench/browsers.ts (which stores
 * it) and the tests. No DOM and no node:* use, so it also runs in Node.
 *
 * window.__selfCheck on the page is a SelfCheckHook. The page starts on load.
 * URL parameters:
 *   ?mode=full (default) | goldens
 *       goldens: only the goldens (in a worker) and the gzip check.
 *   &sections=goldens,gzip,load,frames,training,rollouts,profile
 *       overrides which sections run (always in this order). "profile" runs
 *       only when named here. Rollouts train their own policy when the
 *       training section is left out.
 *   &repeats=<n>  timed repeats per training / rollout workload (default 5,
 *       1..50), after one excluded warm-up run.
 */
export const REPORT_FORMAT = "five-demos/browser-selfcheck";
export const REPORT_VERSION = 1;

export const SECTIONS = ["goldens", "gzip", "load", "frames", "training", "rollouts", "profile"] as const;
export type SectionName = (typeof SECTIONS)[number];
export const FULL_SECTIONS: readonly SectionName[] = ["goldens", "gzip", "load", "frames", "training", "rollouts"];
export const GOLDENS_SECTIONS: readonly SectionName[] = ["goldens", "gzip"];

export const TRAINING_BUDGET_MS = 5_000;
export const ROLLOUT_BUDGET_MS = 10_000;
export const DEFAULT_REPEATS = 5;

/** The committed demo files whose finalStateHash values are goldens; 5 demos each. */
export const DEMO_FILE_NAMES = ["sample-same", "sample-3left2right", "founder-2026-12-23"] as const;
export const DEMOS_PER_FILE = 5;

/** Every golden the page must report, in order. A report that lacks one is invalid. */
export const GOLDEN_IDS: readonly string[] = [
  ...Array.from({ length: 10 }, (_, i) => `detexp:${i}`),
  "dataset:toy",
  "weights:toy",
  "state:spike-reset",
  "state:spike-1000",
  "state:home",
  ...DEMO_FILE_NAMES.flatMap((name) => Array.from({ length: DEMOS_PER_FILE }, (_, i) => `demo:${name}:${i}`)),
  "weights:demos",
  "rollouts:policy",
];

export type SectionStatus = "done" | "failed" | "not run";

export interface SectionBase {
  readonly status: SectionStatus;
  /** Why the section failed or did not run; null when done. */
  readonly reason: string | null;
}

/** A section that ran holds data; any other section holds data: null and a reason. */
export type Section<T> =
  | { readonly status: "done"; readonly reason: null; readonly data: T }
  | { readonly status: "failed" | "not run"; readonly reason: string; readonly data: T | null };

/** Statistics of raw samples: median = sorted[floor(n/2)], p95 = nearest rank (the maximum for n < 20). */
export interface Stats {
  readonly n: number;
  readonly min: number;
  readonly median: number;
  readonly p95: number;
  readonly max: number;
}

export interface GoldenResult {
  /** One of GOLDEN_IDS. */
  readonly id: string;
  readonly label: string;
  readonly expected: string;
  /** null when the value could not be computed (status "not run"). */
  readonly actual: string | null;
  readonly status: "pass" | "fail" | "not run";
  readonly reason: string | null;
}

export interface GoldensData {
  /** True when every value was computed inside a dedicated Web Worker. */
  readonly inWorker: boolean;
  readonly results: readonly GoldenResult[];
}

export interface GzipData {
  /** The embedded gzip fixture, decoded with DecompressionStream, equals the expected bytes. */
  readonly fixtureBytesEqual: boolean;
  readonly fixtureCompressedBytes: number;
  readonly fixtureDecodedBytes: number;
}

export interface LoadData {
  /** iframe navigation start to window.__fiveDemos.status "ready", ms. Warm cache possible: the bench measures the cold case. */
  readonly iframeToReadyMs: number;
  /** ReadyMessage timings from the real page's worker. */
  readonly fetchMs: number;
  readonly mujocoMs: number;
  readonly sceneMs: number;
  /** Number of .gz scene files the browser had already inflated (Content-Encoding: gzip), so the page's DecompressionStream branch did not run for them. */
  readonly alreadyInflated: number;
  /** Linear memory of a worker that loaded MuJoCo and one prototype scene; WebAssembly memory never shrinks, so this is the peak. */
  readonly wasmHeapAfterLoadBytes: number;
}

/**
 * "hardware": names a GPU. "software": a software rasteriser. "masked": the
 * browser hides the real renderer (WebKit always says "Apple GPU", also on
 * Windows), so nothing is proven. "none": no WebGL2.
 */
export type RendererKind = "hardware" | "software" | "masked" | "none";

export interface FramesData {
  readonly renderer: string;
  readonly rendererKind: RendererKind;
  readonly durationMs: number;
  readonly intervalsMs: Stats;
  /** Share (0..1) of intervals longer than 25 ms. */
  readonly shareOver25ms: number;
  readonly canvasWidthPx: number;
  readonly canvasHeightPx: number;
  readonly devicePixelRatio: number;
  /** True when driven by automation (navigator.webdriver); then the label is never a 60 fps verdict. */
  readonly automated: boolean;
  /** median <= 16.8 ms and shareOver25ms <= 0.05. */
  readonly criteriaMet: boolean;
  /** See frameLabel(). */
  readonly label: string;
}

export interface TrainingData {
  readonly samples: number;
  readonly epochs: number;
  readonly layers: readonly number[];
  readonly batchSize: number;
  readonly learningRate: number;
  readonly seed: number;
  readonly warmupMs: number;
  readonly timesMs: readonly number[];
  readonly stats: Stats;
  readonly budgetMs: number;
  readonly medianWithinBudget: boolean;
  readonly p95WithinBudget: boolean;
  readonly weightHash: string;
  /** Every repeat, warm-up included, gave weightHash. */
  readonly sameHashEveryRun: boolean;
}

export interface RolloutRow {
  readonly index: number;
  /** Block start xy, metres. */
  readonly blockStart: readonly [number, number];
  /** Workload C: "<file>:<demo index>"; null for P. */
  readonly demo: string | null;
  readonly ticks: number;
  /** The block was lifted during the rollout. Shows that contact cost is included; says nothing about learning quality. */
  readonly grasped: boolean;
  readonly finalHash: string;
  /** Workload C: the hash at the demo's last tick equals finalStateHash; null for P. */
  readonly demoHashMatches: boolean | null;
}

export interface WorkerSetup {
  /** new Worker() to its first message, ms. */
  readonly startMs: number;
  /** loadMujoco(), ms. */
  readonly mujocoMs: number;
  /** All scenes this worker compiled, ms, and how many. */
  readonly scenesMs: number;
  readonly sceneCount: number;
  /** Linear memory after the last repeat (= the peak). */
  readonly wasmHeapBytes: number;
}

export interface RolloutRun {
  /** "P": trained policy, closed loop, 20 identical rollouts (all from the default block start; see workloads.ts); it never closes the gripper. "C": committed demos replayed, policy inference run and discarded. */
  readonly workload: "P" | "C";
  readonly workers: number;
  readonly rollouts: number;
  readonly ticksPerRollout: number;
  /** Wall time on the main thread from the start message to the last worker's result; set-up excluded. */
  readonly warmupMs: number;
  readonly timesMs: readonly number[];
  readonly stats: Stats;
  readonly budgetMs: number;
  readonly medianWithinBudget: boolean;
  readonly p95WithinBudget: boolean;
  /** Hash over the final state hashes in rollout order; must not depend on the worker count. */
  readonly combinedHash: string;
  readonly sameHashEveryRun: boolean;
  readonly setup: readonly WorkerSetup[];
  readonly rows: readonly RolloutRow[];
}

export interface RolloutsData {
  /** P and C with 1 worker, then with min(4, hardwareConcurrency) workers when that is more than 1. */
  readonly runs: readonly RolloutRun[];
}

/** Ablations of one workload, each timed over whole 20-rollout batches with 1 worker. */
export interface ProfilePart {
  readonly workload: "P" | "C";
  /** e.g. "physics only", "IK + physics", "policy inference only", "full". */
  readonly part: string;
  readonly timesMs: readonly number[];
  readonly stats: Stats;
}

export interface ProfileData {
  readonly parts: readonly ProfilePart[];
}

export interface SelfCheckEnv {
  readonly userAgent: string;
  readonly hardwareConcurrency: number;
  readonly devicePixelRatio: number;
  readonly crossOriginIsolated: boolean;
  readonly automated: boolean;
  /** WebGL2 renderer string; null without WebGL2. */
  readonly webglRenderer: string | null;
  readonly features: {
    readonly webAssembly: boolean;
    readonly moduleWorker: boolean;
    readonly decompressionStream: boolean;
    readonly webgl2: boolean;
  };
}

export interface SelfCheckReport {
  readonly format: typeof REPORT_FORMAT;
  readonly version: typeof REPORT_VERSION;
  /** ISO 8601. */
  readonly date: string;
  readonly mode: "full" | "goldens";
  /** Sections that were asked for; every other one is "not run". */
  readonly requested: readonly SectionName[];
  readonly repeats: number;
  readonly env: SelfCheckEnv;
  readonly goldens: Section<GoldensData>;
  readonly gzip: Section<GzipData>;
  readonly load: Section<LoadData>;
  readonly frames: Section<FramesData>;
  readonly training: Section<TrainingData>;
  readonly rollouts: Section<RolloutsData>;
  readonly profile: Section<ProfileData>;
}

/** Read-only hook on window.__selfCheck. */
export interface SelfCheckHook {
  readonly done: boolean;
  /** One line for people: what is running now. */
  readonly progress: string;
  /** The final report; null until done. */
  readonly report: SelfCheckReport | null;
}

export function statsOf(samples: readonly number[]): Stats {
  if (samples.length === 0) throw new RangeError("statsOf: no samples");
  const s = [...samples].sort((a, b) => a - b);
  const n = s.length;
  return { n, min: s[0]!, median: s[Math.floor(n / 2)]!, p95: s[Math.max(1, Math.ceil(0.95 * n)) - 1]!, max: s[n - 1]! };
}

export function classifyRenderer(renderer: string | null): RendererKind {
  if (renderer === null || renderer === "") return "none";
  if (/swiftshader|llvmpipe|microsoft basic render|software/i.test(renderer)) return "software";
  if (/^(apple gpu|generic renderer.*|unknown|webkit webgl|mozilla)$/i.test(renderer.trim())) return "masked";
  return "hardware";
}

export const FRAME_MEDIAN_LIMIT_MS = 16.8;
export const FRAME_SLOW_MS = 25;
export const FRAME_SLOW_SHARE_LIMIT = 0.05;

/** The only place that words a frame-rate result. */
export function frameLabel(kind: RendererKind, automated: boolean, criteriaMet: boolean): string {
  if (kind === "software") return "software rendering: not a 60 fps verdict";
  if (kind !== "hardware") return "renderer hidden by the browser: not a 60 fps verdict";
  if (automated) return "automated run on a GPU: not a 60 fps verdict";
  return criteriaMet ? "meets 60 fps" : "does not meet 60 fps";
}

/** What went wrong, for an exit code or a FAIL line; empty when every requested check passed. Slow timings are not failures. */
export function reportFailures(r: SelfCheckReport): string[] {
  const out: string[] = [];
  for (const name of r.requested) {
    const s = r[name];
    if (s.status !== "done") out.push(`${name}: ${s.status} (${s.reason})`);
  }
  for (const g of r.goldens.data?.results ?? []) {
    if (g.status !== "pass") out.push(`golden ${g.id}: ${g.status}, expected ${g.expected}, actual ${g.actual ?? "none"}${g.reason === null ? "" : ` (${g.reason})`}`);
  }
  if (r.goldens.data !== null && !r.goldens.data.inWorker) out.push("goldens were not computed in a worker");
  if (r.gzip.data !== null && !r.gzip.data.fixtureBytesEqual) out.push("gzip: decoded fixture differs");
  if (r.training.data !== null && !r.training.data.sameHashEveryRun) out.push("training: weight hash changed between runs");
  // The timed runs repeat two of the goldens; a different result there is a failure too.
  const expectedOf = (id: string): string | undefined => r.goldens.data?.results.find((g) => g.id === id)?.expected;
  const weights = expectedOf("weights:demos");
  if (r.training.data !== null && weights !== undefined && r.training.data.weightHash !== weights) {
    out.push(`training: weight hash ${r.training.data.weightHash}, expected ${weights}`);
  }
  const rolloutsP = expectedOf("rollouts:policy");
  const byWorkload = new Map<string, string>();
  for (const run of r.rollouts.data?.runs ?? []) {
    const name = `rollouts ${run.workload}, ${run.workers} worker(s)`;
    if (!run.sameHashEveryRun) out.push(`${name}: hash changed between runs`);
    if (run.workload === "P" && rolloutsP !== undefined && run.combinedHash !== rolloutsP) out.push(`${name}: hash ${run.combinedHash}, expected ${rolloutsP}`);
    const first = byWorkload.get(run.workload);
    if (first === undefined) byWorkload.set(run.workload, run.combinedHash);
    else if (first !== run.combinedHash) out.push(`${name}: hash ${run.combinedHash} differs from ${first} with fewer workers`);
    for (const row of run.rows) if (row.demoHashMatches === false) out.push(`${name}: rollout ${row.index} misses the demo's finalStateHash`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Validator.

type Obj = Record<string, unknown>;
type Check = (v: unknown, path: string, errors: string[]) => void;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const rule =
  (ok: (v: unknown) => boolean, what: string): Check =>
  (v, path, errors) => {
    if (!ok(v)) errors.push(`${path}: expected ${what}`);
  };
const str = rule((v) => typeof v === "string", "a string");
const strOrNull = rule((v) => v === null || typeof v === "string", "a string or null");
const bool = rule((v) => typeof v === "boolean", "a boolean");
const boolOrNull = rule((v) => v === null || typeof v === "boolean", "a boolean or null");
const num = rule((v) => typeof v === "number" && Number.isFinite(v) && v >= 0, "a finite number >= 0");
const real = rule((v) => typeof v === "number" && Number.isFinite(v), "a finite number");
const int = rule((v) => typeof v === "number" && Number.isInteger(v) && v >= 0, "an integer >= 0");
const oneOf = (...values: readonly unknown[]): Check => rule((v) => values.includes(v), `one of ${values.join(", ")}`);
const listOf =
  (item: Check, min = 0): Check =>
  (v, path, errors) => {
    if (!Array.isArray(v) || v.length < min) errors.push(`${path}: expected an array of at least ${min} item(s)`);
    else v.forEach((x, i) => item(x, `${path}[${i}]`, errors));
  };
/** Exact keys: a missing or an unknown key is an error. */
const shape =
  (fields: Readonly<Record<string, Check>>, extra?: (v: Obj, path: string, errors: string[]) => void): Check =>
  (v, path, errors) => {
    if (!isObj(v)) {
      errors.push(`${path}: expected an object`);
      return;
    }
    for (const [k, check] of Object.entries(fields)) check(v[k], `${path}.${k}`, errors);
    for (const k of Object.keys(v)) if (!Object.hasOwn(fields, k)) errors.push(`${path}.${k}: unknown key`);
    extra?.(v, path, errors);
  };

const stats = shape({ n: int, min: num, median: num, p95: num, max: num });

/** stats must be recomputable from the raw samples beside it. */
const statsMatch = (v: Obj, path: string, errors: string[]): void => {
  const times = v["timesMs"];
  const s = v["stats"];
  if (!Array.isArray(times) || times.length === 0 || times.some((t) => typeof t !== "number") || !isObj(s)) return;
  const want = statsOf(times as number[]);
  for (const k of ["n", "min", "median", "p95", "max"] as const) {
    if (s[k] !== want[k]) errors.push(`${path}.stats.${k}: ${String(s[k])} does not match the raw samples (${want[k]})`);
  }
  const budget = v["budgetMs"];
  if (typeof budget !== "number") return;
  if (v["medianWithinBudget"] !== want.median <= budget) errors.push(`${path}.medianWithinBudget: wrong for the samples`);
  if (v["p95WithinBudget"] !== want.p95 <= budget) errors.push(`${path}.p95WithinBudget: wrong for the samples`);
};

const golden = shape(
  { id: str, label: str, expected: str, actual: strOrNull, status: oneOf("pass", "fail", "not run"), reason: strOrNull },
  (v, path, errors) => {
    if ((v["status"] === "pass") !== (v["actual"] !== null && v["actual"] === v["expected"])) {
      errors.push(`${path}: status "${String(v["status"])}" contradicts expected / actual`);
    }
  },
);

const DATA: Readonly<Record<SectionName, Check>> = {
  goldens: shape({ inWorker: bool, results: listOf(golden) }, (v, path, errors) => {
    const results = v["results"];
    if (!Array.isArray(results)) return;
    const ids = results.map((g) => (isObj(g) ? String(g["id"]) : "?")).join("|");
    if (ids !== GOLDEN_IDS.join("|")) errors.push(`${path}.results: must list exactly GOLDEN_IDS, in order`);
  }),
  gzip: shape({ fixtureBytesEqual: bool, fixtureCompressedBytes: int, fixtureDecodedBytes: int }),
  load: shape({ iframeToReadyMs: num, fetchMs: num, mujocoMs: num, sceneMs: num, alreadyInflated: int, wasmHeapAfterLoadBytes: int }),
  frames: shape(
    {
      renderer: str,
      rendererKind: oneOf("hardware", "software", "masked", "none"),
      durationMs: num,
      intervalsMs: stats,
      shareOver25ms: num,
      canvasWidthPx: int,
      canvasHeightPx: int,
      devicePixelRatio: num,
      automated: bool,
      criteriaMet: bool,
      label: str,
    },
    (v, path, errors) => {
      if (typeof v["renderer"] !== "string") return;
      const kind = classifyRenderer(v["renderer"]);
      if (v["rendererKind"] !== kind) errors.push(`${path}.rendererKind: expected ${kind}`);
      const s = v["intervalsMs"];
      const met = isObj(s) && Number(s["median"]) <= FRAME_MEDIAN_LIMIT_MS && Number(v["shareOver25ms"]) <= FRAME_SLOW_SHARE_LIMIT;
      if (v["criteriaMet"] !== met) errors.push(`${path}.criteriaMet: expected ${met}`);
      const label = frameLabel(kind, v["automated"] === true, met);
      if (v["label"] !== label) errors.push(`${path}.label: expected "${label}"`);
    },
  ),
  training: shape(
    {
      samples: int,
      epochs: int,
      layers: listOf(int, 2),
      batchSize: int,
      learningRate: num,
      seed: int,
      warmupMs: num,
      timesMs: listOf(num, 1),
      stats,
      budgetMs: num,
      medianWithinBudget: bool,
      p95WithinBudget: bool,
      weightHash: str,
      sameHashEveryRun: bool,
    },
    statsMatch,
  ),
  rollouts: shape({
    runs: listOf(
      shape(
        {
          workload: oneOf("P", "C"),
          workers: int,
          rollouts: int,
          ticksPerRollout: int,
          warmupMs: num,
          timesMs: listOf(num, 1),
          stats,
          budgetMs: num,
          medianWithinBudget: bool,
          p95WithinBudget: bool,
          combinedHash: str,
          sameHashEveryRun: bool,
          setup: listOf(shape({ startMs: num, mujocoMs: num, scenesMs: num, sceneCount: int, wasmHeapBytes: int }), 1),
          rows: listOf(
            shape({
              index: int,
              blockStart: listOf(real, 2),
              demo: strOrNull,
              ticks: int,
              grasped: bool,
              finalHash: str,
              demoHashMatches: boolOrNull,
            }),
            1,
          ),
        },
        (v, path, errors) => {
          statsMatch(v, path, errors);
          if (Array.isArray(v["rows"]) && v["rows"].length !== v["rollouts"]) errors.push(`${path}.rows: one row per rollout expected`);
          if (Array.isArray(v["setup"]) && v["setup"].length !== v["workers"]) errors.push(`${path}.setup: one entry per worker expected`);
        },
      ),
      1,
    ),
  }),
  profile: shape({ parts: listOf(shape({ workload: oneOf("P", "C"), part: str, timesMs: listOf(num, 1), stats }, statsMatch), 1) }),
};

const section =
  (data: Check): Check =>
  (v, path, errors) => {
    shape({ status: oneOf("done", "failed", "not run"), reason: strOrNull, data: () => undefined })(v, path, errors);
    if (!isObj(v)) return;
    if (v["status"] === "done") {
      if (v["reason"] !== null) errors.push(`${path}.reason: must be null when done`);
      data(v["data"], `${path}.data`, errors);
    } else {
      if (typeof v["reason"] !== "string" || v["reason"] === "") errors.push(`${path}.reason: a section that is not done needs a reason`);
      if (v["data"] !== null) data(v["data"], `${path}.data`, errors);
    }
  };

const report = shape(
  {
    format: oneOf(REPORT_FORMAT),
    version: oneOf(REPORT_VERSION),
    date: rule((v) => typeof v === "string" && Number.isFinite(Date.parse(v)), "an ISO 8601 date"),
    mode: oneOf("full", "goldens"),
    requested: listOf(oneOf(...SECTIONS), 1),
    repeats: int,
    env: shape({
      userAgent: str,
      hardwareConcurrency: int,
      devicePixelRatio: num,
      crossOriginIsolated: bool,
      automated: bool,
      webglRenderer: strOrNull,
      features: shape({ webAssembly: bool, moduleWorker: bool, decompressionStream: bool, webgl2: bool }),
    }),
    goldens: section(DATA.goldens),
    gzip: section(DATA.gzip),
    load: section(DATA.load),
    frames: section(DATA.frames),
    training: section(DATA.training),
    rollouts: section(DATA.rollouts),
    profile: section(DATA.profile),
  },
  (v, path, errors) => {
    const requested = v["requested"];
    if (!Array.isArray(requested)) return;
    for (const name of SECTIONS) {
      const s = v[name];
      if (isObj(s) && s["status"] === "done" && !requested.includes(name)) errors.push(`${path}.${name}: done but not requested`);
    }
  },
);

/** Schema errors of an untrusted, already parsed report; empty when it is valid. A valid report may still contain failures: see reportFailures(). */
export function validateReport(value: unknown): string[] {
  const errors: string[] = [];
  report(value, "report", errors);
  return errors;
}
