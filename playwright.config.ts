/**
 * Playwright config for the browser tests in e2e/.
 *
 * - Projects: chromium runs every test; firefox and webkit run
 *   prototype.e2e.ts (the whole prototype suite) and selfcheck.e2e.ts.
 *   fullReport.e2e.ts, import.e2e.ts and divergenceProbes.e2e.ts run in
 *   Chromium only. `npm run e2e` is Chromium only; `npm run e2e:browsers`
 *   runs firefox and webkit. The builds are the ones Playwright bundles,
 *   headless. Playwright's WebKit is not Safari.
 * - Install the builds once: npx playwright install chromium firefox webkit
 * - Test files are the *.e2e.ts files under e2e/, so Vitest's default include
 *   (*.test.ts / *.spec.ts) never picks them up and `npm test` stays Node-only.
 * - webServer = build + preview: `vite preview` serves dist/ on port 4173
 *   with strictPort (vite.config.ts), so nothing else (e.g. bench:frames or
 *   bench:browsers) may hold that port while this runs. A fresh preview is
 *   always started, locally and on CI, so the tests never run on an old build.
 *   A busy port stops the run with an error: stop a running preview first.
 * - Reports: list on the console, html in playwright-report/; traces and
 *   failure screenshots in test-results/. CI (.github/workflows/ci.yml, job
 *   web-e2e) uploads both folders on failure and also shows each failing test
 *   as an annotation on the run page, which needs no GitHub sign-in to read.
 */
import { defineConfig, devices } from "@playwright/test";

const PORT = 4173;
const BASE_URL = `http://localhost:${PORT}/`;
const CI = process.env["CI"] !== undefined;
const VIEWPORT = { width: 1280, height: 800 };
/** What the engines other than Chromium run. */
const CROSS_ENGINE = ["**/prototype.e2e.ts", "**/selfcheck*.e2e.ts"];

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  outputDir: "test-results",
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }], ...(CI ? [["github"] as const] : [])],
  fullyParallel: false,
  workers: 1,
  forbidOnly: CI,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    viewport: VIEWPORT,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    acceptDownloads: true,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: VIEWPORT, deviceScaleFactor: 1 },
    },
    {
      name: "firefox",
      testMatch: CROSS_ENGINE,
      use: { ...devices["Desktop Firefox"], viewport: VIEWPORT, deviceScaleFactor: 1 },
    },
    {
      name: "webkit",
      testMatch: CROSS_ENGINE,
      use: { ...devices["Desktop Safari"], viewport: VIEWPORT, deviceScaleFactor: 1 },
    },
  ],
  webServer: {
    command: "npm run build && npm run preview",
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
