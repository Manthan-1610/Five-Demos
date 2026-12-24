/**
 * The file bench/browsers.ts writes (bench/results/browsers.json): types, a
 * pure validator and the removal of private names. No I/O.
 */
import { FULL_SECTIONS, reportFailures, statsOf, validateReport, type Section, type SelfCheckReport, type Stats } from "../../src/web/selfcheck/report.js";
import type { Provenance } from "./provenance.js";

export const BROWSERS_FORMAT = "five-demos/browsers-bench";
export const BROWSERS_VERSION = 1;
export const ENGINES = ["chromium", "firefox", "webkit"] as const;
export type EngineName = (typeof ENGINES)[number];

export const WEBKIT_NOTE = "Playwright WebKit, not Safari";
export const LOAD_LABEL = "localhost, cold cache, no network";
export const MIN_SAMPLES = 5;

export interface LoadToReady {
  readonly label: typeof LOAD_LABEL;
  /** Navigation start of index.html to window.__fiveDemos.status "ready", one fresh browser context per sample, ms. */
  readonly timesMs: readonly number[];
  readonly stats: Stats;
  /** The page's own worker timings of the same loads; sceneMs is the scene compile time. */
  readonly loadTimings: readonly { readonly fetchMs: number; readonly mujocoMs: number; readonly sceneMs: number }[];
  readonly sceneMs: Stats;
}

export interface EngineResult {
  readonly browser: EngineName;
  /**
   * "not run": the engine could not launch, its browser closed or its page
   * process crashed. "failed": the self-check page did not load, start or finish
   * in time, or gave no valid report. "done": see failures.
   */
  readonly status: "done" | "failed" | "not run";
  /** The cause, with any page errors, unless done. */
  readonly reason: string | null;
  readonly note: string | null;
  readonly browserVersion: string | null;
  readonly playwrightVersion: string;
  readonly renderer: string | null;
  /** Uncaught errors on the self-check page. */
  readonly pageErrors: readonly string[];
  /** What did not pass in a run that is "done"; empty when all checks passed. Slow timings are not failures. */
  readonly failures: readonly string[];
  readonly report: SelfCheckReport | null;
  readonly loadToReady: Section<LoadToReady>;
  /** Where the time goes; measured only when a rollout workload misses its budget with 1 worker. */
  readonly profile: Section<SelfCheckReport>;
}

export interface GpuFrames {
  readonly browserVersion: string;
  /** How Chromium was started. */
  readonly launch: string;
  readonly report: SelfCheckReport;
}

export interface BrowsersFile {
  readonly format: typeof BROWSERS_FORMAT;
  readonly version: typeof BROWSERS_VERSION;
  readonly env: Provenance;
  readonly options: { readonly browsers: readonly EngineName[]; readonly goldensOnly: boolean; readonly requireAll: boolean; readonly repeats: number };
  readonly notes: readonly string[];
  readonly engines: readonly EngineResult[];
  /** Frame rate in a separate headless Chromium started with GPU flags. */
  readonly gpuFrames: Section<GpuFrames>;
}

/** True when P or C misses 10 s (median or p95) with 1 worker. */
export function needsProfile(report: SelfCheckReport): boolean {
  return (report.rollouts.data?.runs ?? []).some((r) => r.workers === 1 && !(r.medianWithinBudget && r.p95WithinBudget));
}

// ---------------------------------------------------------------------------
// Private names.

export interface PrivateName {
  readonly text: string;
  readonly replacement: string;
}

function nameRegExp(text: string): RegExp {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\\|\//g, "[\\\\/]+");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "gi");
}

/** Replaces every private name in every string value; either kind of slash matches. Longer names go first. */
export function scrub<T>(value: T, names: readonly PrivateName[]): T {
  const rules = [...names].sort((a, b) => b.text.length - a.text.length).map((n) => [nameRegExp(n.text), n.replacement] as const);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return rules.reduce((s, [re, to]) => s.replace(re, () => to), v);
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

// ---------------------------------------------------------------------------
// Validator.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function checkKeys(v: unknown, keys: readonly string[], path: string, errors: string[]): v is Obj {
  if (!isObj(v)) {
    errors.push(`${path}: expected an object`);
    return false;
  }
  for (const k of keys) if (!Object.hasOwn(v, k)) errors.push(`${path}.${k}: missing`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) errors.push(`${path}.${k}: unknown key`);
  return true;
}

function checkTexts(v: unknown, path: string, errors: string[]): void {
  if (!Array.isArray(v) || !v.every(isText)) errors.push(`${path}: expected an array of non-empty strings`);
}

function checkSection(v: unknown, path: string, errors: string[], data: (d: unknown, path: string) => void): void {
  if (!checkKeys(v, ["status", "reason", "data"], path, errors)) return;
  if (v["status"] === "done") {
    if (v["reason"] !== null) errors.push(`${path}.reason: must be null when done`);
    data(v["data"], `${path}.data`);
  } else {
    if (v["status"] !== "failed" && v["status"] !== "not run") errors.push(`${path}.status: expected done, failed or not run`);
    if (!isText(v["reason"])) errors.push(`${path}.reason: a section that is not done needs a reason`);
    if (v["data"] !== null) errors.push(`${path}.data: must be null unless done`);
  }
}

function checkStats(stats: unknown, samples: unknown, path: string, errors: string[]): void {
  if (!Array.isArray(samples) || samples.length < MIN_SAMPLES || !samples.every(isTime)) {
    errors.push(`${path}: expected at least ${MIN_SAMPLES} samples >= 0`);
    return;
  }
  const want = statsOf(samples);
  for (const k of ["n", "min", "median", "p95", "max"] as const) {
    if (!isObj(stats) || stats[k] !== want[k]) errors.push(`${path}.${k}: does not match the raw samples (${want[k]})`);
  }
}

function checkReport(v: unknown, sections: readonly string[] | null, path: string, errors: string[]): v is SelfCheckReport {
  const problems = validateReport(v);
  errors.push(...problems.map((p) => `${path}: ${p}`));
  if (problems.length > 0) return false;
  const requested = (v as SelfCheckReport).requested;
  if (sections !== null && requested.join() !== sections.join()) errors.push(`${path}.requested: expected ${sections.join()}`);
  return true;
}

function checkLoad(v: unknown, path: string, errors: string[]): void {
  if (!checkKeys(v, ["label", "timesMs", "stats", "loadTimings", "sceneMs"], path, errors)) return;
  if (v["label"] !== LOAD_LABEL) errors.push(`${path}.label: expected "${LOAD_LABEL}"`);
  checkStats(v["stats"], v["timesMs"], `${path}.stats`, errors);
  const timings = v["loadTimings"];
  if (!Array.isArray(timings) || !timings.every((t) => isObj(t) && isTime(t["fetchMs"]) && isTime(t["mujocoMs"]) && isTime(t["sceneMs"]))) {
    errors.push(`${path}.loadTimings: expected fetchMs, mujocoMs and sceneMs per load`);
    return;
  }
  if (Array.isArray(v["timesMs"]) && timings.length !== v["timesMs"].length) errors.push(`${path}.loadTimings: one entry per load expected`);
  checkStats(v["sceneMs"], timings.map((t: Obj) => t["sceneMs"]), `${path}.sceneMs`, errors);
}

const ENGINE_KEYS = [
  "browser", "status", "reason", "note", "browserVersion", "playwrightVersion", "renderer", "pageErrors", "failures", "report", "loadToReady", "profile",
] as const;

function checkEngine(v: unknown, goldensOnly: boolean, path: string, errors: string[]): void {
  if (!checkKeys(v, ENGINE_KEYS, path, errors)) return;
  if (v["note"] !== (v["browser"] === "webkit" ? WEBKIT_NOTE : null)) errors.push(`${path}.note: only webkit carries "${WEBKIT_NOTE}"`);
  if (!isText(v["playwrightVersion"])) errors.push(`${path}.playwrightVersion: expected a version`);
  checkTexts(v["pageErrors"], `${path}.pageErrors`, errors);
  checkTexts(v["failures"], `${path}.failures`, errors);
  checkSection(v["loadToReady"], `${path}.loadToReady`, errors, (d, p) => checkLoad(d, p, errors));
  checkSection(v["profile"], `${path}.profile`, errors, (d, p) => void checkReport(d, ["profile"], p, errors));
  if (v["status"] !== "done") {
    if (v["status"] !== "failed" && v["status"] !== "not run") errors.push(`${path}.status: expected done, failed or not run`);
    if (!isText(v["reason"])) errors.push(`${path}.reason: the exact error is missing`);
    if (v["report"] !== null) errors.push(`${path}.report: must be null unless done`);
    return;
  }
  if (v["reason"] !== null) errors.push(`${path}.reason: must be null when done`);
  if (!isText(v["browserVersion"])) errors.push(`${path}.browserVersion: expected a version`);
  const report = v["report"];
  if (!checkReport(report, goldensOnly ? ["goldens", "gzip"] : FULL_SECTIONS, `${path}.report`, errors)) return;
  if (v["renderer"] !== report.env.webglRenderer) errors.push(`${path}.renderer: differs from the report`);
  const failures = Array.isArray(v["failures"]) ? (v["failures"] as unknown[]) : [];
  for (const f of reportFailures(report)) if (!failures.includes(f)) errors.push(`${path}.failures: does not list "${f}"`);
  if (goldensOnly) return;
  if (report.repeats < MIN_SAMPLES) errors.push(`${path}.report.repeats: expected at least ${MIN_SAMPLES}`);
  const profile = v["profile"];
  if (needsProfile(report) && isObj(profile) && profile["reason"] === PROFILE_NOT_NEEDED) errors.push(`${path}.profile: a workload misses its budget, so a profile is needed`);
}

export const PROFILE_NOT_NEEDED = "every rollout workload is within its budget with 1 worker";

const ENV_KEYS = ["date", "commit", "dirty", "node", "os", "osVersion", "cpu", "cpuCount", "totalMemoryBytes", "bench", "command", "outFile"] as const;

/**
 * Schema errors of an already parsed file; empty when it is valid. A valid
 * file may still hold failures and engines that did not run. privateNames
 * (user name, host name, ...) must not occur in any string value; home
 * directory paths are always rejected.
 */
export function validateBrowsersFile(value: unknown, privateNames: readonly string[] = []): string[] {
  const errors: string[] = [];
  if (!checkKeys(value, ["format", "version", "env", "options", "notes", "engines", "gpuFrames"], "file", errors)) return errors;
  if (value["format"] !== BROWSERS_FORMAT) errors.push(`file.format: expected ${BROWSERS_FORMAT}`);
  if (value["version"] !== BROWSERS_VERSION) errors.push(`file.version: expected ${BROWSERS_VERSION}`);
  checkKeys(value["env"], ENV_KEYS, "file.env", errors);
  checkTexts(value["notes"], "file.notes", errors);

  const options = value["options"];
  if (!checkKeys(options, ["browsers", "goldensOnly", "requireAll", "repeats"], "file.options", errors)) return errors;
  const goldensOnly = options["goldensOnly"] === true;
  const browsers = Array.isArray(options["browsers"]) ? (options["browsers"] as unknown[]) : [];
  if (browsers.length === 0 || new Set(browsers).size !== browsers.length || !browsers.every((b) => (ENGINES as readonly unknown[]).includes(b))) {
    errors.push(`file.options.browsers: expected some of ${ENGINES.join(", ")}, each once`);
  }
  const engines = value["engines"];
  if (!Array.isArray(engines) || engines.map((e) => (isObj(e) ? e["browser"] : "?")).join() !== browsers.join()) {
    errors.push("file.engines: expected one entry per requested browser, in that order");
  } else engines.forEach((e, i) => checkEngine(e, goldensOnly, `file.engines[${i}]`, errors));

  checkSection(value["gpuFrames"], "file.gpuFrames", errors, (d, path) => {
    if (!checkKeys(d, ["browserVersion", "launch", "report"], path, errors)) return;
    if (!isText(d["browserVersion"]) || !isText(d["launch"])) errors.push(`${path}: browserVersion and launch are needed`);
    checkReport(d["report"], ["frames"], `${path}.report`, errors);
  });

  const patterns = [/[a-z]:[\\/]+users[\\/]/i, /\/(home|users)\/[^/\s]/i, ...privateNames.map((n) => new RegExp(nameRegExp(n).source, "i"))];
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "string") {
      if (patterns.some((re) => re.test(v))) errors.push(`${path}: holds a user name, host name or home path`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
  };
  walk(value, "file");
  return errors;
}
