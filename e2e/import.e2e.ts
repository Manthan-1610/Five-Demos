/**
 * QA round 2 (spike task 2): Playwright e2e of the browser demo-import path,
 * Chromium only, against the BUILT site (see playwright.config.ts). Run with
 * `npm run e2e`.
 *
 * Contract under test (src/web/README.md "data-testid", src/sim/README.md
 * "Browser import guard" and "Demo file"):
 * - A picked file larger than MAX_DEMO_FILE_BYTES (8,000,000) is refused by
 *   File.size before it is read: `Import failed: file is <size> bytes, more
 *   than the limit of 8000000.` in demo-import-error with data-ok="false",
 *   without reading the file or messaging the worker.
 * - A file within the limit is read and sent to the worker, where
 *   parseDemoFile applies every rule; a rejected file leaves the demo list
 *   as it was and the error is one line.
 * - A valid import REPLACES the demo list; exportDemos() is
 *   serializeDemoFile(demos, scheme), and export -> parse -> export is
 *   byte-identical, so exporting a canonical imported file gives it back.
 *
 * Instrumentation: an init script wraps Worker.prototype.postMessage and the
 * Blob/FileReader read methods to COUNT calls (arguments are passed through
 * unchanged). It is test code only; no file under src/ is modified, and the
 * hook window.__fiveDemos is only read.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { MAX_DEMO_FILE_BYTES, divergenceReport, parseDemoFile, serializeDemoFile } from "../src/sim/index.js";
import { snapshot, waitForSnapshot, waitReady } from "./hook.js";

const SAMPLE_DIR = fileURLToPath(new URL("../bench/prototype/", import.meta.url));
const SAME_TEXT = readFileSync(`${SAMPLE_DIR}sample-same.demos.json`, "utf8");
const SPLIT_TEXT = readFileSync(`${SAMPLE_DIR}sample-3left2right.demos.json`, "utf8");

interface QaProbe {
  posts: string[];
  reads: string[];
}

declare global {
  interface Window {
    readonly __qaProbe?: QaProbe;
  }
}

/** Counts worker messages ("type" or "demo:<cmd>") and file reads; passes every call through unchanged. */
function installProbe(): void {
  const probe: QaProbe = { posts: [], reads: [] };
  Object.defineProperty(window, "__qaProbe", { value: probe, writable: false, configurable: false });
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
    const m = args[0] as { type?: unknown; cmd?: unknown } | null;
    const label = m !== null && typeof m === "object" ? (m.type === "demo" ? `demo:${String(m.cmd)}` : String(m.type)) : typeof m;
    probe.posts.push(label);
    return (post as (...a: unknown[]) => void).apply(this, args);
  } as typeof Worker.prototype.postMessage;
  const wrap = (proto: object, name: string, tag: string): void => {
    const rec = proto as Record<string, unknown>;
    const orig = rec[name];
    if (typeof orig !== "function") return;
    rec[name] = function (this: unknown, ...args: unknown[]) {
      probe.reads.push(tag);
      return (orig as (...a: unknown[]) => unknown).apply(this, args);
    };
  };
  for (const n of ["text", "arrayBuffer", "bytes", "stream", "slice"]) wrap(Blob.prototype, n, `Blob.${n}`);
  for (const n of ["readAsText", "readAsArrayBuffer", "readAsDataURL", "readAsBinaryString"]) wrap(FileReader.prototype, n, `FileReader.${n}`);
}

interface Probe {
  imports: number;
  demoPosts: number;
  allPosts: number;
  reads: string[];
}

async function probe(page: Page): Promise<Probe> {
  return page.evaluate(() => {
    const p = window.__qaProbe!;
    return {
      imports: p.posts.filter((x) => x === "demo:import").length,
      demoPosts: p.posts.filter((x) => x.startsWith("demo:")).length,
      allPosts: p.posts.length,
      reads: p.reads.slice(),
    };
  });
}

// ---------------------------------------------------------------------------
// Console errors and page errors (page and worker) fail every test.

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("worker", (w) =>
    w.on("console", (m) => {
      if (m.type() === "error") errors.push(`worker console.error: ${m.text()}`);
    }),
  );
  await page.addInitScript(installProbe);
  await page.goto("/");
  await waitReady(page);
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], "console / page errors during the test").toEqual([]);
});

// ---------------------------------------------------------------------------

async function pickFile(page: Page, name: string, text: string | Buffer): Promise<void> {
  const buffer = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  await page.getByTestId("demo-import-file").setInputFiles({ name, mimeType: "application/json", buffer });
}

/** Imports `text`, waits until the worker has answered (exact result text), and checks the page is still alive. */
async function importAndExpect(page: Page, name: string, text: string, expected: string | RegExp, ok: boolean): Promise<string> {
  const before = await probe(page);
  await pickFile(page, name, text);
  const result = page.getByTestId("demo-import-error");
  await expect(result).toHaveText(expected);
  await expect(result).toHaveAttribute("data-ok", ok ? "true" : "false");
  const after = await probe(page);
  expect(after.imports, "exactly one import message posted to the worker").toBe(before.imports + 1);
  const shown = (await result.textContent()) ?? "";
  expect(shown.includes("\n"), `one-line result: ${JSON.stringify(shown)}`).toBe(false);
  return shown;
}

/** The worker keeps ticking and the page is still ready. */
async function expectAlive(page: Page): Promise<void> {
  const s0 = await snapshot(page);
  expect(s0.status).toBe("ready");
  expect(s0.error).toBeNull();
  await waitForSnapshot(page, "ticks to keep advancing", (s) => s.tick >= s0.tick + 5 && s.status === "ready");
}

function nodeError(text: string): string {
  const r = parseDemoFile(text);
  if (r.ok) throw new Error("test setup: expected parseDemoFile to reject this input");
  return r.error;
}

// ---------------------------------------------------------------------------

test("import 1a: a file of MAX_DEMO_FILE_BYTES + 1 bytes is refused by size before it is read or sent to the worker", async ({ page }) => {
  expect(MAX_DEMO_FILE_BYTES).toBe(8_000_000);
  const s0 = await snapshot(page);
  const report0 = await page.getByTestId("divergence-report").textContent();
  const hookReport0 = await page.evaluate(() => window.__fiveDemos!.divergenceReport);
  const inputSeq0 = await page.evaluate(() => (window.__fiveDemos as unknown as { inputSeq: number }).inputSeq);
  const p0 = await probe(page);
  expect(p0.reads).toEqual([]);

  await pickFile(page, "x.json", Buffer.alloc(MAX_DEMO_FILE_BYTES + 1, 0x78));
  const result = page.getByTestId("demo-import-error");
  await expect(result).toHaveText("Import failed: file is 8000001 bytes, more than the limit of 8000000.");
  await expect(result).toHaveAttribute("data-ok", "false");

  // Give a (wrong) asynchronous read + post a chance to happen, then check none did.
  await page.waitForTimeout(500);
  await expectAlive(page);
  const p1 = await probe(page);
  const s1 = await snapshot(page);
  const inputSeq1 = await page.evaluate(() => (window.__fiveDemos as unknown as { inputSeq: number }).inputSeq);
  test.info().annotations.push({ type: "probe", description: JSON.stringify({ before: p0, after: p1, inputSeq0, inputSeq1 }) });
  expect(p1.reads, "no Blob/File/FileReader read of the refused file").toEqual([]);
  expect(p1.demoPosts, "no demo message posted to the worker").toBe(p0.demoPosts);
  expect(p1.imports).toBe(0);
  expect(inputSeq1, "no input seq consumed (demo() was not called)").toBe(inputSeq0);
  expect(s1.demoCount).toBe(s0.demoCount);
  expect(s1.status).toBe("ready");
  expect(s1.recording).toBe(s0.recording);
  // No worker status message arrived (it would rewrite the report).
  expect(await page.getByTestId("divergence-report").textContent()).toBe(report0);
  expect(await page.evaluate(() => window.__fiveDemos!.divergenceReport)).toEqual(hookReport0);
});

test("import 1b: a non-JSON file of exactly MAX_DEMO_FILE_BYTES passes the size guard and is rejected by the worker parser", async ({ page }) => {
  test.setTimeout(180_000);
  const s0 = await snapshot(page);
  const text = "x".repeat(MAX_DEMO_FILE_BYTES);
  expect(Buffer.byteLength(text, "utf8")).toBe(8_000_000);
  // Node's message, for the record (the V8 JSON error detail may differ between Node and Chromium).
  test.info().annotations.push({ type: "node parseDemoFile", description: nodeError(text) });
  const shown = await importAndExpect(page, "x.json", text, /^Import failed: not valid JSON/, false);
  test.info().annotations.push({ type: "browser", description: shown });
  expect(shown).not.toContain("more than the limit");
  const p = await probe(page);
  expect(p.reads, "the file within the limit is read once").toEqual(["Blob.text"]);
  await expectAlive(page);
  expect((await snapshot(page)).demoCount).toBe(s0.demoCount);
});

test("import 1c: hostile files are rejected with one line each, the page stays ready and the demo list is kept", async ({ page }) => {
  // Start from a valid list, so "unchanged" means 5, not 0.
  await importAndExpect(page, "same.json", SAME_TEXT, "Imported 5 demo(s).", true);
  const loaded = await waitForSnapshot(page, "demoCount 5", (s) => s.demoCount === 5);
  const reportText = await page.getByTestId("divergence-report").textContent();
  const same = parseDemoFile(SAME_TEXT);
  if (!same.ok) throw new Error(same.error);
  const nodeReport = JSON.parse(JSON.stringify(divergenceReport(same.demos))) as unknown;
  expect(JSON.parse(reportText ?? "null")).toEqual(nodeReport);

  const base = JSON.parse(SAME_TEXT) as Record<string, unknown> & { demos: { actions: number[][] }[] };
  const grip = JSON.parse(SAME_TEXT) as typeof base;
  grip.demos[0]!.actions[20]![2] = 0.5;
  const hostile: [string, string][] = [
    ["wrong format", JSON.stringify({ ...base, format: "x" })],
    ["version 2", JSON.stringify({ ...base, version: 2 })],
    ["root array", JSON.stringify([base])],
    ["__proto__ key", SAME_TEXT.replace('{"format"', '{"__proto__":{"polluted":1},"format"')],
    ["gripper 0.5", JSON.stringify(grip)],
  ];
  const seen: string[] = [];
  for (const [label, text] of hostile) {
    const expected = `Import failed: ${nodeError(text)}`;
    const shown = await importAndExpect(page, `${label}.json`, text, expected, false);
    seen.push(`${label}: ${shown}`);
    const s = await snapshot(page);
    expect(s.status, label).toBe("ready");
    expect(s.demoCount, `${label}: demo list kept`).toBe(loaded.demoCount);
    expect(await page.getByTestId("divergence-report").textContent(), `${label}: report unchanged`).toBe(reportText);
  }
  test.info().annotations.push({ type: "errors", description: seen.join(" | ") });
  // The distinct messages prove each answer belongs to its own file.
  expect(new Set(seen.map((x) => x.split(": ").slice(1).join(": "))).size).toBe(hostile.length);
  // No prototype pollution in the page or in this process.
  expect(await page.evaluate(() => (Object.prototype as Record<string, unknown>)["polluted"])).toBeUndefined();
  expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined();
  await expectAlive(page);
});

test("import 1d: a valid file imports, the in-page divergence report equals Node's, and export gives the file back byte for byte", async ({ page }) => {
  const parsed = parseDemoFile(SPLIT_TEXT);
  expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  if (!parsed.ok) return;
  // Precondition for the byte-identical export check: the sample is in serializeDemoFile's canonical form.
  expect(serializeDemoFile(parsed.demos, parsed.scheme) === SPLIT_TEXT, "sample-3left2right is canonical").toBe(true);
  const node = JSON.parse(JSON.stringify(divergenceReport(parsed.demos))) as {
    divergentPairs: number;
    totalPairs: number;
    demosOutsideLargestGroup: number;
    demosWithMissingPhase: number;
    missingPhaseDemos: number[];
  };
  expect(node.divergentPairs).toBe(6);
  expect(node.totalPairs).toBe(10);
  expect(node.demosOutsideLargestGroup).toBe(2);
  expect(node.demosWithMissingPhase).toBe(0);
  expect(node.missingPhaseDemos).toEqual([]);

  await importAndExpect(page, "sample-3left2right.demos.json", SPLIT_TEXT, "Imported 5 demo(s).", true);
  await waitForSnapshot(page, "demoCount 5", (s) => s.demoCount === 5 && !s.recording);

  const preText = await page.getByTestId("divergence-report").textContent();
  const pre = JSON.parse(preText ?? "null") as typeof node;
  const hook = await page.evaluate(() => window.__fiveDemos!.divergenceReport);
  test.info().annotations.push({
    type: "divergence",
    description: JSON.stringify({ divergentPairs: pre.divergentPairs, totalPairs: pre.totalPairs, outside: pre.demosOutsideLargestGroup, missing: pre.demosWithMissingPhase }),
  });
  expect(pre).toEqual(node);
  expect(hook).toEqual(node);

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("demo-export").click()]);
  const exported = readFileSync(await download.path());
  test.info().annotations.push({ type: "export", description: `${download.suggestedFilename()} ${exported.length} bytes (imported ${Buffer.byteLength(SPLIT_TEXT)} bytes)` });
  expect(download.suggestedFilename()).toBe("five-demos.demos.json");
  expect(exported.equals(Buffer.from(SPLIT_TEXT, "utf8")), "export of the imported file is byte-identical").toBe(true);
  await expectAlive(page);
});
