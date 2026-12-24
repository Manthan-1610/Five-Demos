/**
 * Playwright config for the spike-task-2 smoke/e2e test (QA).
 *
 * - Chromium only (Playwright's bundled build); Firefox/WebKit are spike task 4.
 * - Test files are the *.e2e.ts files under e2e/, so Vitest's default include
 *   (*.test.ts / *.spec.ts) never picks them up and `npm test` stays Node-only.
 * - webServer = build + preview: `vite preview` serves dist/ on port 4173
 *   with strictPort (vite.config.ts), so nothing else (e.g. bench:frames)
 *   may hold that port while this runs. Locally an already-running preview
 *   is reused; on CI a fresh one is always started.
 * - Reports: list on the console, html in playwright-report/; traces and
 *   failure screenshots in test-results/. CI (.github/workflows/ci.yml, job
 *   web-e2e) uploads both folders on failure.
 */
import { defineConfig, devices } from "@playwright/test";

const PORT = 4173;
const BASE_URL = `http://localhost:${PORT}/`;

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  outputDir: "test-results",
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env["CI"] !== undefined,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    acceptDownloads: true,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
    },
  ],
  webServer: {
    command: "npm run build && npm run preview",
    url: BASE_URL,
    reuseExistingServer: process.env["CI"] === undefined,
    timeout: 240_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
