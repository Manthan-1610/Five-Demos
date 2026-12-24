/** The committed browser results and small helpers for changing copies of them. Not a test file. */
import { readFileSync } from "node:fs";
import type { BrowsersFile } from "../../bench/web/browsersFile.js";
import type { SelfCheckReport } from "../../src/web/selfcheck/report.js";

export const readBrowsersFile = (): BrowsersFile =>
  JSON.parse(readFileSync(new URL("../../bench/results/browsers.json", import.meta.url), "utf8")) as BrowsersFile;

/** The first complete self-check report in the committed file. */
export function sampleReport(): SelfCheckReport {
  const report = readBrowsersFile().engines.find((e) => e.report !== null)?.report;
  if (report == null) throw new Error("bench/results/browsers.json holds no self-check report");
  return report;
}

/** A deep copy with the value at a dotted path replaced; undefined removes the key. */
export function withValue<T>(value: T, path: string, replacement: unknown): T {
  const copy = structuredClone(value);
  const keys = path.split(".");
  const last = keys.pop()!;
  let at = copy as Record<string, unknown>;
  for (const k of keys) at = at[k] as Record<string, unknown>;
  if (replacement === undefined) delete at[last];
  else at[last] = replacement;
  return copy;
}
