/**
 * The self-check page (selfcheck.html) in every engine: its goldens, and that
 * it reports a wrong or missing value instead of passing. Runs in Chromium,
 * Firefox and Playwright's WebKit, which is not Safari.
 *
 * Faults come from test/fixtures/siteServer.ts, which serves the built site
 * and can alter or drop a file for pages and workers alike.
 */
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { PROTOTYPE_SHIPPED_PATHS } from "../src/sim/prototypeApi.js";
import { GOLDEN_IDS, validateReport, type SelfCheckHook, type SelfCheckReport } from "../src/web/selfcheck/report.js";
import { serveSite, type SiteOptions, type SiteServer } from "../test/fixtures/siteServer.js";
import { waitReady } from "./hook.js";

const DIST = resolve(import.meta.dirname, "..", "dist");
const DONE_TIMEOUT_MS = 180_000;

test.describe.configure({ timeout: 240_000 });

const sites: SiteServer[] = [];
async function serve(options: SiteOptions): Promise<SiteServer> {
  const site = await serveSite(DIST, options);
  sites.push(site);
  return site;
}
test.afterEach(async () => {
  for (const site of sites.splice(0)) await site.close();
});

test.beforeEach(async ({ page }) => {
  const missing = await page.evaluate(() => {
    let moduleWorker = false;
    const options = {
      get type(): WorkerType {
        moduleWorker = true; // only browsers with module workers read it
        return "module";
      },
    };
    const url = URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
    new Worker(url, options).terminate();
    URL.revokeObjectURL(url);
    const has: Record<string, boolean> = {
      WebAssembly: "WebAssembly" in window,
      DecompressionStream: "DecompressionStream" in window,
      "module workers": moduleWorker,
      WebGL2: document.createElement("canvas").getContext("webgl2") !== null,
    };
    return Object.keys(has).filter((k) => !has[k]);
  });
  test.skip(missing.length > 0, `this browser has no ${missing.join(", ")}`);
});

/** Opens a self-check URL, waits until it is done and returns its report after checking the schema and the text box. */
async function selfCheck(page: Page, url: string): Promise<SelfCheckReport> {
  await page.goto(url);
  await page.waitForFunction(() => (window as unknown as { __selfCheck?: SelfCheckHook }).__selfCheck?.done === true, null, { timeout: DONE_TIMEOUT_MS });
  const report = await page.evaluate(() => (window as unknown as { __selfCheck: SelfCheckHook }).__selfCheck.report);
  expect(report, await page.getByTestId("selfcheck-failures").innerText()).not.toBeNull();
  expect(validateReport(report)).toEqual([]);
  expect(JSON.parse(await page.getByTestId("results-json").inputValue())).toEqual(report);
  return report!;
}

const goldenLine = (page: Page, id: string) => page.getByTestId(`golden-${id}`);
const demoFile = (name: string): RegExp => new RegExp(`^bundle/${name}\\.demos-[^/]*\\.json$`);

/** Every golden in `ids` passes, in the report and on the page. */
async function expectPass(page: Page, report: SelfCheckReport, ids: readonly string[]): Promise<void> {
  const results = report.goldens.data!.results;
  expect(results.map((g) => g.id)).toEqual(GOLDEN_IDS);
  for (const g of results.filter((r) => ids.includes(r.id))) {
    expect(g).toMatchObject({ status: "pass", actual: g.expected });
    await expect(goldenLine(page, g.id)).toBeVisible();
    await expect(goldenLine(page, g.id)).toContainText(`PASS ${g.label}: ${g.expected}`);
  }
}

test("all goldens match in a worker; every request is same-origin", async ({ page, baseURL }) => {
  // All three engines report the worker's requests here too; the .wasm check below fails if one stops doing so.
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  page.on("websocket", (s) => requests.push(s.url()));

  const report = await selfCheck(page, "/selfcheck.html?mode=goldens");
  await expect(page.getByTestId("selfcheck-status")).toHaveText("PASS");
  await expect(page.getByTestId("selfcheck-failures").locator("li")).toHaveCount(0);
  expect(GOLDEN_IDS).toHaveLength(32);
  await expectPass(page, report, GOLDEN_IDS);
  expect(report.goldens.data!.inWorker).toBe(true);
  expect(report.gzip.data?.fixtureBytesEqual).toBe(true);
  await expect(page.getByTestId("section-gzip")).toHaveAttribute("data-verdict", "DONE");

  test.info().annotations.push({ type: "requests", description: requests.join("\n") });
  const { origin } = new URL(baseURL!);
  // The origin of a blob: URL is that of the page that made it.
  expect(requests.filter((url) => !url.startsWith("data:") && new URL(url).origin !== origin)).toEqual([]);
  expect(requests.some((url) => /\/mujoco-[^/]*\.wasm$/.test(url)), "the list includes the worker's requests").toBe(true);
});

test("one changed digit in a demo's finalStateHash is a visible FAIL; .gz files decoded by the page", async ({ page }) => {
  const id = "demo:sample-same:2";
  let right = "";
  let wrong = "";
  const site = await serve({
    gzFiles: "raw", // so the state hashes also prove the page's own decompression
    alter: (path, body) => {
      if (!demoFile("sample-same").test(path)) return body;
      let i = 0;
      return Buffer.from(
        body.toString("utf8").replace(/("finalStateHash":\s*")([0-9a-f]{16})"/g, (all, head: string, hash: string) => {
          if (i++ !== 2) return all;
          right = hash;
          wrong = hash.slice(0, 15) + (parseInt(hash[15]!, 16) ^ 1).toString(16);
          return `${head}${wrong}"`;
        }),
      );
    },
  });
  const report = await selfCheck(page, `${site.url}selfcheck.html?mode=goldens`);
  expect(right, "a digit was changed").not.toBe("");

  await expect(page.getByTestId("selfcheck-status")).toBeVisible();
  await expect(page.getByTestId("selfcheck-status")).toHaveText("FAIL");
  const line = goldenLine(page, id);
  await expect(line).toBeVisible();
  await expect(line).toHaveAttribute("data-verdict", "FAIL");
  await expect(line).toContainText(`expected ${wrong}, actual ${right}`);
  const failures = page.getByTestId("selfcheck-failures").locator("li");
  await expect(failures).toHaveCount(1);
  await expect(failures).toBeVisible();
  await expect(failures).toContainText(`${id}: fail, expected ${wrong}, actual ${right}`);
  await expectPass(page, report, GOLDEN_IDS.filter((g) => g !== id));
});

test("the main page inflates .gz files that arrive without Content-Encoding", async ({ page }) => {
  const alreadyInflated = async (url: string): Promise<readonly string[]> => {
    await page.goto(url);
    await waitReady(page);
    return page.evaluate(() => [...(window as unknown as { __fiveDemos: { alreadyInflated: readonly string[] } }).__fiveDemos.alreadyInflated]);
  };
  const gzPaths = PROTOTYPE_SHIPPED_PATHS.filter((p) => p.endsWith(".gz")).sort();
  // The preview server sends Content-Encoding: gzip, so there the browser inflates all of them.
  expect(gzPaths).toHaveLength(17);
  expect(await alreadyInflated("/")).toEqual(gzPaths);

  const site = await serve({ gzFiles: "raw" });
  expect(await alreadyInflated(site.url)).toEqual([]);
  expect(site.requested.filter((p) => p.endsWith(".gz")).sort()).toEqual(gzPaths);
});

test("without DecompressionStream the gzip check is NOT RUN and the page says FAIL", async ({ page }) => {
  await page.addInitScript(() => void delete (window as { DecompressionStream?: unknown }).DecompressionStream);
  const report = await selfCheck(page, "/selfcheck.html?sections=gzip");
  const reason = "this browser has no DecompressionStream";
  expect(report.gzip).toEqual({ status: "not run", reason, data: null });
  await expect(page.getByTestId("section-gzip")).toHaveAttribute("data-verdict", "NOT RUN");
  await expect(page.getByTestId("section-gzip")).toContainText(reason);
  await expect(page.getByTestId("selfcheck-status")).toHaveText("FAIL");
});

test("goldens that need a missing file are NOT RUN and the page says FAIL", async ({ page }) => {
  const site = await serve({ alter: (path, body) => (demoFile("sample-same").test(path) ? null : body) });
  const report = await selfCheck(page, `${site.url}selfcheck.html?sections=goldens`);
  // Its five demos, and the training and rollouts that use them.
  const needIt = GOLDEN_IDS.filter((id) => id.startsWith("demo:sample-same:") || id === "weights:demos" || id === "rollouts:policy");
  expect(needIt).toHaveLength(7);
  for (const id of needIt) {
    expect(report.goldens.data!.results.find((g) => g.id === id)).toMatchObject({ status: "not run", actual: null });
    await expect(goldenLine(page, id)).toHaveAttribute("data-verdict", "NOT RUN");
    await expect(goldenLine(page, id)).toContainText("HTTP 404");
  }
  await expect(page.getByTestId("selfcheck-status")).toHaveText("FAIL");
  await expect(page.getByTestId("selfcheck-failures").locator("li")).toHaveCount(needIt.length);
  await expectPass(page, report, GOLDEN_IDS.filter((id) => !needIt.includes(id)));
});
