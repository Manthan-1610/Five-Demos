/**
 * selfcheck.html: runs the sections one after another, shows each result and
 * publishes the report on window.__selfCheck (see report.ts for the URL
 * parameters and the report format). Starts on load.
 */
import type { PolicyData } from "../../core/policy.js";
import founderUrl from "../../../bench/prototype/founder-2026-12-23.demos.json?url&no-inline";
import sampleLeftRightUrl from "../../../bench/prototype/sample-3left2right.demos.json?url&no-inline";
import sampleSameUrl from "../../../bench/prototype/sample-same.demos.json?url&no-inline";
import spikeSceneUrl from "../../../assets/scenes/so101_block_web.xml?url&no-inline";
import { goldenInfo } from "./expected.js";
import { LivePage } from "./livePage.js";
import { NotRun } from "./notRun.js";
import { parseParams } from "./params.js";
import { errorText } from "./plan.js";
import { Remote } from "./remote.js";
import {
  GOLDEN_IDS,
  REPORT_FORMAT,
  REPORT_VERSION,
  SECTIONS,
  reportFailures,
  validateReport,
  type GoldenResult,
  type Section,
  type SectionName,
  type SelfCheckHook,
  type SelfCheckReport,
  type Stats,
} from "./report.js";
import { GoldenCollector, checkGzip, measureLoad, measureProfile, measureRollouts, measureTraining, readEnv, trainPolicyOnly, type Context } from "./sections.js";

// ---------------------------------------------------------------------------
// Page elements and the hook.

function byTestId<T extends HTMLElement>(id: string): T {
  const el = document.querySelector<T>(`[data-testid="${id}"]`);
  if (el === null) throw new Error(`selfcheck.html is missing [data-testid="${id}"]`);
  return el;
}
const statusEl = byTestId("selfcheck-status");
const progressEl = byTestId("selfcheck-progress");
const failuresEl = byTestId("selfcheck-failures");
const copyButton = byTestId<HTMLButtonElement>("copy-results");
const jsonBox = byTestId<HTMLTextAreaElement>("results-json");
const goldenList = byTestId("goldens");
const sectionList = byTestId("sections");
const frameHost = byTestId("page-under-test");

const state: { done: boolean; progress: string; report: SelfCheckReport | null } = { done: false, progress: "Starting", report: null };
const hook: SelfCheckHook = Object.freeze({
  get done() {
    return state.done;
  },
  get progress() {
    return state.progress;
  },
  get report() {
    return state.report;
  },
});
Object.defineProperty(window, "__selfCheck", { value: hook, writable: false, configurable: false });

function setProgress(text: string): void {
  state.progress = text;
  progressEl.textContent = text;
}

function setLine(el: HTMLElement, verdict: string, text: string): void {
  const badge = document.createElement("strong");
  badge.textContent = verdict;
  el.dataset["verdict"] = verdict;
  el.replaceChildren(badge, ` ${text}`);
}

function addLine(parent: HTMLElement, testId: string, text: string): HTMLElement {
  const li = document.createElement("li");
  li.dataset["testid"] = testId;
  li.textContent = text;
  parent.append(li);
  return li;
}
const goldenLines = new Map(GOLDEN_IDS.map((id) => [id, addLine(goldenList, `golden-${id}`, goldenInfo(id).label)]));
const sectionLines = new Map(SECTIONS.map((name) => [name, addLine(sectionList, `section-${name}`, name)]));

function showGolden(g: GoldenResult): void {
  const text =
    g.status === "pass" ? `${g.label}: ${g.expected}` : `${g.label}: expected ${g.expected}, actual ${g.actual ?? "none"} (${g.reason ?? "no reason given"})`;
  setLine(goldenLines.get(g.id)!, g.status.toUpperCase(), text);
}

// ---------------------------------------------------------------------------
// Results in words.

const ms = (v: number): string => `${v.toFixed(v < 100 ? 1 : 0)} ms`;
const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;
const timing = (s: Stats): string => `median ${ms(s.median)}, p95 ${ms(s.p95)}, min ${ms(s.min)} (n = ${s.n})`;
const budget = (r: { budgetMs: number; medianWithinBudget: boolean; p95WithinBudget: boolean }): string => {
  const verdict = r.medianWithinBudget ? (r.p95WithinBudget ? "median and p95 within" : "median within, p95 over") : "over";
  return `${verdict} the ${r.budgetMs / 1000} s budget`;
};

const describe: { readonly [K in SectionName]: (d: NonNullable<SelfCheckReport[K]["data"]>) => string } = {
  goldens: (d) => `${d.results.filter((g) => g.status === "pass").length} of ${d.results.length} values match${d.inWorker ? ", computed in a Web Worker" : ""}.`,
  gzip: (d) => `DecompressionStream decoded ${d.fixtureCompressedBytes} B to ${d.fixtureDecodedBytes} B, ${d.fixtureBytesEqual ? "equal to" : "DIFFERENT from"} the expected bytes`,
  load: (d) =>
    `page to Ready ${ms(d.iframeToReadyMs)} (fetch ${ms(d.fetchMs)}, MuJoCo ${ms(d.mujocoMs)}, scene ${ms(d.sceneMs)}; files may come from the browser cache); ` +
    `${d.alreadyInflated} .gz files arrived already inflated; WASM memory after load ${mb(d.wasmHeapAfterLoadBytes)}`,
  frames: (d) =>
    `${d.label}: frame interval median ${ms(d.intervalsMs.median)}, p95 ${ms(d.intervalsMs.p95)}, ${(100 * d.shareOver25ms).toFixed(1)} % over 25 ms ` +
    `(n = ${d.intervalsMs.n}); canvas ${d.canvasWidthPx} x ${d.canvasHeightPx} px, pixel ratio ${d.devicePixelRatio}; renderer ${d.renderer}`,
  training: (d) => `${d.samples} samples x ${d.epochs} epochs, ${d.layers.join("-")}: ${timing(d.stats)}; ${budget(d)}`,
  rollouts: (d) => {
    const lines = d.runs.map((r) => `${r.workload} with ${r.workers} worker(s): ${timing(r.stats)}, ${r.rows.filter((x) => x.grasped).length} of ${r.rollouts} lifted the block`);
    const verdicts = [...new Set(d.runs.map((r) => r.workers))].map((n) => {
      const slower = d.runs.filter((r) => r.workers === n).reduce((a, b) => (b.stats.median > a.stats.median ? b : a));
      return `Slower workload with ${n} worker(s) is ${slower.workload}: ${budget(slower)}`;
    });
    return `${d.runs[0]!.rollouts} rollouts x ${d.runs[0]!.ticksPerRollout} ticks. P: the trained policy, 20 identical rollouts from one block start; it never closes the gripper. C: recorded demos, with automatic sequences and grasps.\n${[...lines, ...verdicts].join("\n")}`;
  },
  profile: (d) => d.parts.map((p) => `${p.workload}, ${p.part}: ${timing(p.stats)}`).join("\n"),
};

function showSection<K extends SectionName>(name: K, s: SelfCheckReport[K]): void {
  const verdict = s.status === "done" ? "DONE" : s.status === "failed" ? "FAIL" : "NOT RUN";
  const words = s.data === null ? "" : describe[name](s.data as never);
  setLine(sectionLines.get(name)!, verdict, [name + ":", words, s.reason ?? ""].filter((t) => t !== "").join(" "));
}

// ---------------------------------------------------------------------------
// Running the sections.

let rejectOnPageError: ((err: Error) => void) | null = null;
let earlyPageError: Error | null = null;
function onPageError(err: Error): void {
  if (rejectOnPageError !== null) rejectOnPageError(err);
  else earlyPageError ??= err;
}
window.addEventListener("error", (ev) => onPageError(new Error(`uncaught error: ${ev.message}`)));
window.addEventListener("unhandledrejection", (ev) => onPageError(new Error(`unhandled rejection: ${errorText(ev.reason)}`)));

const params = parseParams(location.search);

/**
 * Runs one section. An error, a missing feature or an uncaught error anywhere
 * on the page ends it as "failed" or "not run" with the reason; its workers
 * are gone when this returns. partial() supplies the data of an unfinished section.
 */
async function section<T>(name: SectionName, body: () => Promise<T>, partial: (reason: string) => T | null = () => null): Promise<Section<T>> {
  const skip = (status: "failed" | "not run", reason: string): Section<T> => ({ status, reason, data: partial(reason) });
  if (params.error !== null) return skip("not run", `bad URL parameter: ${params.error}`);
  if (!params.requested.includes(name)) return { status: "not run", reason: "not requested", data: null };
  setProgress(`Running: ${name}`);
  try {
    const pageError = new Promise<never>((_, reject) => {
      rejectOnPageError = reject;
      if (earlyPageError !== null) reject(earlyPageError);
    });
    return { status: "done", reason: null, data: await Promise.race([body(), pageError]) };
  } catch (err) {
    return err instanceof NotRun ? skip("not run", err.message) : skip("failed", errorText(err));
  } finally {
    rejectOnPageError = null;
    earlyPageError = null;
    Remote.terminateAll();
  }
}

function need(present: boolean, what: string): void {
  if (!present) throw new NotRun(`this browser has no ${what}`);
}

async function run(): Promise<SelfCheckReport> {
  const env = readEnv();
  const { features } = env;
  const absolute = (url: string): string => new URL(url, document.baseURI).href;
  const ctx: Context = {
    urls: {
      base: document.baseURI,
      spikeScene: absolute(spikeSceneUrl),
      demos: { "sample-same": absolute(sampleSameUrl), "sample-3left2right": absolute(sampleLeftRightUrl), "founder-2026-12-23": absolute(founderUrl) },
    },
    repeats: params.repeats,
    progress: setProgress,
  };
  const needEngine = (): void => {
    need(features.webAssembly, "WebAssembly");
    need(features.moduleWorker, "module workers");
  };
  const show = <K extends SectionName>(name: K, s: SelfCheckReport[K]): SelfCheckReport[K] => {
    showSection(name, s);
    return s;
  };

  const collector = new GoldenCollector(showGolden);
  const goldens = show(
    "goldens",
    await section(
      "goldens",
      async () => {
        need(features.moduleWorker, "module workers");
        return collector.run(ctx);
      },
      (reason) => collector.data(reason),
    ),
  );
  if (goldens.data !== null) goldens.data.results.forEach(showGolden);

  const gzip = show(
    "gzip",
    await section("gzip", async () => {
      need(features.decompressionStream, "DecompressionStream");
      return checkGzip();
    }),
  );

  let page: LivePage | null = null;
  const openPage = async (): Promise<LivePage> => {
    needEngine();
    need(features.webgl2, "WebGL2");
    return (page ??= await LivePage.open(frameHost));
  };
  const load = show("load", await section("load", async () => measureLoad(await openPage(), ctx)));
  const frames = show("frames", await section("frames", async () => (await openPage()).measureFrames()));
  // Nothing else may run during the timed sections: the page under test goes first.
  frameHost.replaceChildren();
  await new Promise((r) => setTimeout(r, 500));

  let policy: PolicyData | null = null;
  const training = show(
    "training",
    await section("training", async () => {
      needEngine();
      const result = await measureTraining(ctx);
      policy = result.policy;
      return result.data;
    }),
  );
  const trainedPolicy = async (): Promise<PolicyData> => {
    if (policy === null) setProgress("Training a policy for the rollouts");
    return (policy ??= await trainPolicyOnly(ctx));
  };
  const rollouts = show(
    "rollouts",
    await section("rollouts", async () => {
      needEngine();
      return measureRollouts(await trainedPolicy(), env.hardwareConcurrency, ctx);
    }),
  );
  const profile = show(
    "profile",
    await section("profile", async () => {
      needEngine();
      return measureProfile(await trainedPolicy(), ctx);
    }),
  );

  return {
    format: REPORT_FORMAT,
    version: REPORT_VERSION,
    date: new Date().toISOString(),
    mode: params.mode,
    requested: params.requested,
    repeats: params.repeats,
    env,
    goldens,
    gzip,
    load,
    frames,
    training,
    rollouts,
    profile,
  };
}

function finish(failures: readonly string[]): void {
  statusEl.textContent = failures.length === 0 ? "PASS" : "FAIL";
  statusEl.dataset["verdict"] = statusEl.textContent;
  failuresEl.replaceChildren(
    ...failures.map((f) => {
      const li = document.createElement("li");
      li.textContent = f;
      return li;
    }),
  );
  setProgress(failures.length === 0 ? "Finished: every check passed." : `Finished: ${failures.length} problem(s).`);
  state.done = true;
}

copyButton.addEventListener("click", () => {
  // navigator.clipboard is missing on plain-http pages; the text box always works.
  jsonBox.select();
  const copied = navigator.clipboard === undefined ? Promise.reject(new Error("no clipboard access")) : navigator.clipboard.writeText(jsonBox.value);
  copied.then(
    () => (copyButton.textContent = "Copied"),
    () => (copyButton.textContent = "Could not copy: use the selected text below"),
  );
});

statusEl.textContent = "RUNNING";
run().then(
  (report) => {
    state.report = report;
    jsonBox.value = JSON.stringify(report, null, 2);
    copyButton.disabled = false;
    finish([...reportFailures(report), ...validateReport(report).map((e) => `invalid report: ${e}`)]);
  },
  (err: unknown) => finish([`the self-check itself failed: ${errorText(err)}`]),
);
