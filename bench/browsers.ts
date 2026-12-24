/**
 * `npm run bench:browsers`: builds the site, serves it on port 4173 and runs
 * selfcheck.html headless in Playwright's Chromium, Firefox and WebKit, one
 * after another. Writes one JSON file (bench/web/browsersFile.ts has its
 * format and validator), by default bench/results/browsers.json.
 *
 *   --out <file>        write there instead
 *   --browsers <list>   e.g. chromium,webkit (default: all three)
 *   --goldens-only      only the goldens and the gzip check; no timings
 *   --require-all       exit 1 if an engine did not run
 *   --skip-build        use the existing dist/
 *
 * Exit 1: a golden differs, another self-check fails, or the self-check page is
 * broken: it does not load, start or finish in time, or gives no valid report
 * (stored as "failed" with the reason). Timings never gate. "not run" is only
 * for an engine that cannot launch, or whose browser closes or page process
 * crashes during the self-check; it exits 1 only with --require-all. The next
 * engine always runs. Exit 2: bad arguments, or --skip-build without a build.
 *
 * Without --goldens-only it also measures, per engine, load to Ready in fresh
 * browser contexts and, if a rollout workload misses its budget, a profile.
 * Last, it tries to measure frames in a separate headless Chromium on the real
 * GPU (Windows only); if that fails it is stored as "not run" and does not change
 * the exit code. Every browser is headless: no window opens.
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, errors as playwrightErrors, firefox, webkit, type Browser, type BrowserType, type LaunchOptions, type Page } from "@playwright/test";
import { reportFailures, statsOf, validateReport, type Section, type SelfCheckHook, type SelfCheckReport } from "../src/web/selfcheck/report.js";
import {
  BROWSERS_FORMAT, BROWSERS_VERSION, ENGINES, LOAD_LABEL, MIN_SAMPLES, PROFILE_NOT_NEEDED, WEBKIT_NOTE, needsProfile, scrub, validateBrowsersFile,
  type BrowsersFile, type EngineName, type EngineResult, type GpuFrames, type LoadToReady, type PrivateName,
} from "./web/browsersFile.js";
import { literalPreviewUrl, startPreview, type PreviewServer } from "./web/preview.js";
import { provenance, round } from "./web/provenance.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = "bench/results/browsers.json";
const REPEATS = MIN_SAMPLES;
const VIEWPORT = { width: 1280, height: 800 } as const;
const PLAYWRIGHT_VERSION = (createRequire(import.meta.url)("@playwright/test/package.json") as { version: string }).version;
const TYPES: Readonly<Record<EngineName, BrowserType>> = { chromium, firefox, webkit };

const MINUTE = 60_000;
/** Generous: an engine may be many times slower than Chromium. */
const GOLDENS_TIMEOUT_MS = 6 * MINUTE;
const FULL_TIMEOUT_MS = 90 * MINUTE;
const HOOK_TIMEOUT_MS = MINUTE;
const READY_TIMEOUT_MS = 2 * MINUTE;
/** How long after an error the event that the browser closed or the page crashed may still arrive. */
const DEATH_GRACE_MS = 2_000;
/** Slow polling, so reading the progress does not disturb the measurements. */
const POLL_MS = 2_000;

const GPU_LAUNCH: LaunchOptions = { channel: "chromium", args: ["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-gpu"] };

const NOTES: readonly string[] = [
  "Training and rollout times: 1 warm-up run comes first and is excluded (warmupMs holds it).",
  "p95 is the nearest rank, so it equals the maximum when n < 20.",
  "Times come from performance.now(), which browsers coarsen; whole trainings and whole rollout batches are timed.",
  "Load to Ready: navigation start of index.html to status \"ready\" on the production build, one fresh browser context per sample, opened at the server's literal loopback address so that no name lookup or refused connection counts.",
  "WebKit hides its WebGL renderer behind \"Apple GPU\" and reports a Macintosh user agent on every system. Firefox reports a bucketed GPU name.",
  "Frame numbers come from headless, automated browsers: not a 60 fps verdict.",
];

const log = (line: string): void => void process.stdout.write(`${line}\n`);
const notRun = (reason: string): { status: "not run"; reason: string; data: null } => ({ status: "not run", reason, data: null });

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-control-regex -- Playwright colours its messages
  return text.replace(/\u001b\[[0-9;]*m/g, "").trim() || "unknown error";
}

// ---------------------------------------------------------------------------
// Arguments.

interface Args {
  readonly out: string;
  readonly browsers: readonly EngineName[];
  readonly goldensOnly: boolean;
  readonly requireAll: boolean;
  readonly skipBuild: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  let out = DEFAULT_OUT;
  let browsers: readonly EngineName[] = ENGINES;
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out" || a === "--browsers") {
      const value = argv[++i];
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${a} needs a value.`);
      if (a === "--out") out = value;
      else {
        const names = value.split(",");
        const bad = names.filter((n) => !(ENGINES as readonly string[]).includes(n));
        if (bad.length > 0) throw new Error(`unknown browser "${bad.join(",")}" (accepted: ${ENGINES.join(", ")}).`);
        browsers = ENGINES.filter((e) => names.includes(e));
      }
    } else if (["--goldens-only", "--require-all", "--skip-build"].includes(a)) flags.add(a);
    else throw new Error(`unknown argument "${a}" (accepted: --out <file>, --browsers <list>, --goldens-only, --require-all, --skip-build).`);
  }
  return { out, browsers, goldensOnly: flags.has("--goldens-only"), requireAll: flags.has("--require-all"), skipBuild: flags.has("--skip-build") };
}

/** Repo-relative path, or only the base name outside the repo. */
function publicPath(path: string): string {
  const rel = relative(ROOT, resolve(ROOT, path));
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? basename(path) : rel.split("\\").join("/");
}

function privateNames(): PrivateName[] {
  const names: PrivateName[] = [
    { text: ROOT, replacement: "<repo>" },
    { text: os.homedir(), replacement: "<home>" },
    { text: os.tmpdir(), replacement: "<tmp>" },
    { text: os.hostname(), replacement: "<host>" },
    { text: os.userInfo().username, replacement: "<user>" },
  ];
  return names.filter((n) => n.text.length >= 3 && n.text.toLowerCase() !== "localhost");
}

// ---------------------------------------------------------------------------
// Pages.

/** The hooks this script reads from window. */
interface PageHooks {
  readonly __selfCheck?: SelfCheckHook;
  readonly __fiveDemos?: { readonly status: string; readonly error: string | null; readonly loadTimings: Readonly<Record<string, number>> };
  /** Set by the init script of measureLoadToReady(). */
  __readyAt?: number;
}

/** The engine could not launch, its browser closed or its page process crashed. Any other error is the page's. */
class EngineDied extends Error {}

/** Opens selfcheck.html with the query, waits until it is done and returns its unchecked report. */
async function runSelfCheck(browser: Browser, url: string, query: string, timeoutMs: number, name: string, pageErrors: string[]): Promise<unknown> {
  let onCrash = (): void => undefined;
  const crashed = new Promise<string>((done) => (onCrash = () => done("the page crashed")));
  const closed = new Promise<string>((done) => browser.on("disconnected", () => done("the browser closed")));
  const death = Promise.race([crashed, closed]);
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    try {
      const page = await context.newPage();
      page.on("pageerror", (e) => pageErrors.push(errorText(e)));
      page.on("crash", onCrash);
      const died = death.then((what) => Promise.reject(new Error(what)));
      return await Promise.race([followSelfCheck(page, `${url}selfcheck.html?${query}`, timeoutMs, name), died]);
    } finally {
      await context.close().catch(() => undefined);
    }
  } catch (err) {
    // A call on a dead page may reject before the event arrives, so the events decide, not the error.
    const grace = new Promise<null>((done) => setTimeout(() => done(null), DEATH_GRACE_MS));
    const what = (await Promise.race([death, grace])) ?? (browser.isConnected() ? null : "the browser closed");
    throw what === null ? err : new EngineDied(what);
  }
}

async function followSelfCheck(page: Page, url: string, timeoutMs: number, name: string): Promise<unknown> {
  const start = performance.now();
  const response = await page.goto(url).catch((err: unknown) => {
    throw new Error(`selfcheck.html did not load: ${errorText(err)}`);
  });
  if (response?.status() !== 200) throw new Error(`selfcheck.html answered ${response?.status() ?? "nothing"}`);
  await page.waitForFunction(() => (window as unknown as PageHooks).__selfCheck !== undefined, null, { timeout: HOOK_TIMEOUT_MS }).catch((err: unknown) => {
    throw err instanceof playwrightErrors.TimeoutError ? new Error(`the self-check page did not start within ${HOOK_TIMEOUT_MS / 1000} s`) : err;
  });
  let shown = "";
  // Raced against each poll, because a page that hangs never answers one.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    const fail = (): void => reject(new Error(`the self-check did not finish within ${timeoutMs / MINUTE} min; last progress: ${shown || "none"}`));
    timer = setTimeout(fail, timeoutMs - (performance.now() - start));
  });
  late.catch(() => undefined);
  try {
    for (;;) {
      const poll = page.evaluate(() => {
        const h = (window as unknown as PageHooks).__selfCheck!;
        return { done: h.done, progress: h.progress };
      });
      const s = await Promise.race([poll, late]);
      if (s.progress !== shown) log(`  [${name}] ${(shown = s.progress)}`);
      if (s.done) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    clearTimeout(timer);
  }
  const result = await page.evaluate(() => ({
    report: (window as unknown as PageHooks).__selfCheck!.report,
    failures: document.querySelector('[data-testid="selfcheck-failures"]')?.textContent ?? "",
  }));
  if (result.report === null) throw new Error(`the self-check gave no report: ${result.failures}`);
  return result.report;
}

/** index.html in a fresh context per sample; an init script notes when the hook turns ready. */
async function measureLoadToReady(browser: Browser, url: string): Promise<LoadToReady> {
  const timesMs: number[] = [];
  const loadTimings: LoadToReady["loadTimings"][number][] = [];
  for (let i = 0; i < REPEATS; i++) {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        const w = window as unknown as PageHooks;
        const timer = setInterval(() => {
          if (w.__fiveDemos === undefined || w.__fiveDemos.status === "loading") return;
          w.__readyAt = performance.now(); // counted from navigation start
          clearInterval(timer);
        }, 4);
      });
      await page.goto(url);
      await page.waitForFunction(() => (window as unknown as PageHooks).__readyAt !== undefined, null, { timeout: READY_TIMEOUT_MS });
      const r = await page.evaluate(() => {
        const w = window as unknown as PageHooks;
        const h = w.__fiveDemos!;
        return { at: w.__readyAt!, status: h.status, error: h.error, timings: { ...h.loadTimings } };
      });
      if (r.status !== "ready") throw new Error(`index.html: ${r.error ?? r.status}`);
      timesMs.push(round(r.at, 1));
      const t = (key: string): number => round(r.timings[key]!, 1);
      loadTimings.push({ fetchMs: t("fetchMs"), mujocoMs: t("mujocoMs"), sceneMs: t("sceneMs") });
    } finally {
      await context.close();
    }
  }
  return { label: LOAD_LABEL, timesMs, stats: statsOf(timesMs), loadTimings, sceneMs: statsOf(loadTimings.map((t) => t.sceneMs)) };
}

async function withBrowser<T>(type: BrowserType, options: LaunchOptions, body: (browser: Browser) => Promise<T>): Promise<T> {
  const browser = await type.launch({ ...options, headless: true, timeout: 2 * MINUTE }).catch((err: unknown) => {
    throw new EngineDied(errorText(err));
  });
  try {
    return await body(browser);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

function checked(report: unknown): SelfCheckReport {
  const errors = validateReport(report);
  if (errors.length > 0) throw new Error(`invalid report: ${errors.join("; ")}`);
  return report as SelfCheckReport;
}

async function asSection<T>(name: string, body: () => Promise<T>): Promise<Section<T>> {
  try {
    return { status: "done", reason: null, data: await body() };
  } catch (err) {
    log(`  [${name}] ${errorText(err)}`);
    return { status: "failed", reason: errorText(err), data: null };
  }
}

// ---------------------------------------------------------------------------
// One engine.

async function runEngine(name: EngineName, url: string, goldensOnly: boolean): Promise<EngineResult> {
  const pageErrors: string[] = [];
  let browserVersion: string | null = null;
  const base = { browser: name, note: name === "webkit" ? WEBKIT_NOTE : null, playwrightVersion: PLAYWRIGHT_VERSION };
  const skipped = notRun(goldensOnly ? "--goldens-only" : "the self-check did not finish");
  let report: SelfCheckReport;
  try {
    report = await withBrowser(TYPES[name], {}, async (browser) => {
      browserVersion = browser.version();
      log(`${name} ${browserVersion}`);
      const query = goldensOnly ? "mode=goldens" : `mode=full&repeats=${REPEATS}`;
      return checked(await runSelfCheck(browser, url, query, goldensOnly ? GOLDENS_TIMEOUT_MS : FULL_TIMEOUT_MS, name, pageErrors));
    });
  } catch (err) {
    const status = err instanceof EngineDied ? "not run" : "failed";
    const reason = [errorText(err), ...pageErrors.map((e) => `page error: ${e}`)].join("; ");
    return { ...base, status, reason, browserVersion, renderer: null, pageErrors, failures: [], report: null, loadToReady: skipped, profile: skipped };
  }

  const failures = [...reportFailures(report), ...pageErrors.map((e) => `page error: ${e}`)];
  let loadToReady: EngineResult["loadToReady"] = skipped;
  let profile: EngineResult["profile"] = skipped;
  if (!goldensOnly) {
    log(`  [${name}] load to Ready, ${REPEATS} cold loads`);
    loadToReady = await asSection(name, () => withBrowser(TYPES[name], {}, (browser) => measureLoadToReady(browser, url)));
    if (loadToReady.status !== "done") failures.push(`load to Ready: ${loadToReady.reason}`);
    if (report.rollouts.status !== "done") profile = notRun("the rollouts did not finish");
    else if (!needsProfile(report)) profile = notRun(PROFILE_NOT_NEEDED);
    else {
      profile = await asSection(name, () =>
        withBrowser(TYPES[name], {}, async (browser) => {
          const r = checked(await runSelfCheck(browser, url, `sections=profile&repeats=${REPEATS}`, FULL_TIMEOUT_MS, name, pageErrors));
          const problems = reportFailures(r);
          if (problems.length > 0) throw new Error(problems.join("; "));
          return r;
        }),
      );
      if (profile.status !== "done") failures.push(`profile: ${profile.reason}`);
    }
  }
  return { ...base, status: "done", reason: null, browserVersion, renderer: report.env.webglRenderer, pageErrors, failures, report, loadToReady, profile };
}

async function runGpuFrames(url: string): Promise<Section<GpuFrames>> {
  if (process.platform !== "win32") return notRun(`the GPU flags (Direct3D 11) need Windows; this is ${process.platform}`);
  try {
    return await withBrowser(chromium, GPU_LAUNCH, async (browser) => {
      log(`chromium ${browser.version()}, new headless mode with GPU flags: frames only`);
      const report = checked(await runSelfCheck(browser, url, "sections=frames", GOLDENS_TIMEOUT_MS, "gpu", []));
      const problems = reportFailures(report);
      if (problems.length > 0) throw new Error(problems.join("; "));
      const launch = `headless, channel ${GPU_LAUNCH.channel}, ${GPU_LAUNCH.args!.join(" ")}`;
      return { status: "done", reason: null, data: { browserVersion: browser.version(), launch, report } } as const;
    });
  } catch (err) {
    return notRun(errorText(err));
  }
}

// ---------------------------------------------------------------------------

const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;

function summary(e: EngineResult): string {
  if (e.status !== "done") return `${e.browser}: ${e.status.toUpperCase()}, ${e.reason}`;
  const lines = [`${e.browser}: ${e.failures.length === 0 ? "PASS" : "FAIL"}`];
  if (e.report !== null) {
    const g = e.report.goldens.data?.results ?? [];
    lines.push(`  goldens: ${g.filter((x) => x.status === "pass").length} of ${g.length} match`);
    const t = e.report.training.data;
    if (t !== null) lines.push(`  training: median ${seconds(t.stats.median)}, p95 ${seconds(t.stats.p95)} (budget ${seconds(t.budgetMs)})`);
    for (const r of e.report.rollouts.data?.runs ?? []) {
      lines.push(`  rollouts ${r.workload}, ${r.workers} worker(s): median ${seconds(r.stats.median)}, p95 ${seconds(r.stats.p95)} (budget ${seconds(r.budgetMs)})`);
    }
  }
  if (e.loadToReady.data !== null) lines.push(`  load to Ready (${LOAD_LABEL}): median ${seconds(e.loadToReady.data.stats.median)}`);
  return [...lines, ...e.failures.map((f) => `  FAIL ${f}`)].join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
    if (args.skipBuild && !existsSync(join(ROOT, "dist", "selfcheck.html"))) throw new Error("--skip-build, but dist/selfcheck.html is missing.");
  } catch (err) {
    process.stderr.write(`bench:browsers: ${errorText(err)}\n`);
    return 2;
  }
  if (!args.skipBuild) execSync("npm run build", { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });

  const publicArgs = argv.map((a, i) => (argv[i - 1] === "--out" ? publicPath(a) : a));
  const env = provenance("bench/browsers.ts", "bench:browsers", publicArgs, publicPath(args.out));
  const engines: EngineResult[] = [];
  let gpuFrames: Section<GpuFrames> = notRun(args.goldensOnly ? "--goldens-only" : "chromium was not requested");
  const server: PreviewServer = await startPreview(ROOT);
  try {
    const url = await literalPreviewUrl();
    for (const name of args.browsers) engines.push(await runEngine(name, url, args.goldensOnly));
    if (!args.goldensOnly && args.browsers.includes("chromium")) gpuFrames = await runGpuFrames(url);
  } finally {
    server.stop();
  }

  const names = privateNames();
  const file: BrowsersFile = scrub(
    {
      format: BROWSERS_FORMAT,
      version: BROWSERS_VERSION,
      env,
      options: { browsers: args.browsers, goldensOnly: args.goldensOnly, requireAll: args.requireAll, repeats: REPEATS },
      notes: NOTES,
      engines,
      gpuFrames,
    },
    names,
  );
  const errors = validateBrowsersFile(file, names.map((n) => n.text));
  if (errors.length > 0) throw new Error(`the result is invalid and was not written:\n  ${errors.join("\n  ")}`);
  const outPath = resolve(ROOT, args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(file, null, 1) + "\n");

  for (const e of file.engines) log(summary(e));
  if (file.gpuFrames.data !== null) {
    const f = file.gpuFrames.data.report.frames.data!;
    log(`frames with GPU flags: median ${f.intervalsMs.median.toFixed(1)} ms; ${f.label}; ${f.renderer}`);
  } else if (!args.goldensOnly) log(`frames with GPU flags: not run, ${file.gpuFrames.reason}`);
  log(`Wrote ${args.out}`);
  const failed = file.engines.some((e) => e.status === "failed" || e.failures.length > 0 || (e.status === "not run" && args.requireAll));
  return failed ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    process.stderr.write(`bench:browsers: ${errorText(err)}\n`);
    process.exitCode = 1;
  },
);
