/**
 * All sections of selfcheck.html, once each, and its "Copy results" button.
 * Chromium only: the other engines run the shorter selfcheck.e2e.ts. No time
 * is asserted, because test machines differ and render in software.
 */
import { expect, test } from "@playwright/test";
import { FULL_SECTIONS, SECTIONS, validateReport, type SelfCheckHook } from "../src/web/selfcheck/report.js";

test("the full self-check passes and its report can be copied", async ({ page, context, baseURL }) => {
  test.setTimeout(600_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL! });
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));

  await page.goto("/selfcheck.html?repeats=1");
  await page.waitForFunction(() => (window as unknown as { __selfCheck?: SelfCheckHook }).__selfCheck?.done === true, null, { timeout: 540_000 });
  expect(await page.getByTestId("selfcheck-failures").locator("li").allInnerTexts()).toEqual([]);
  await expect(page.getByTestId("selfcheck-status")).toHaveText("PASS");
  for (const name of SECTIONS) {
    await expect(page.getByTestId(`section-${name}`)).toHaveAttribute("data-verdict", FULL_SECTIONS.includes(name) ? "DONE" : "NOT RUN");
  }
  await expect(page.getByTestId("section-profile")).toContainText("not requested");
  await expect(page.getByTestId("section-training")).toContainText("the 5 s budget");
  await expect(page.getByTestId("section-rollouts")).toContainText("the 10 s budget");
  await expect(page.getByTestId("section-frames")).toContainText("not a 60 fps verdict");
  const { origin } = new URL(baseURL!);
  expect(requests.filter((url) => !url.startsWith("data:") && new URL(url).origin !== origin)).toEqual([]);

  const box = page.getByTestId("results-json");
  const copy = page.getByTestId("copy-results");
  const text = await box.inputValue();
  await copy.click();
  await expect(copy).toHaveText("Copied");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  // Chromium on Windows reads line ends back as CRLF.
  expect(copied.replaceAll("\r\n", "\n")).toBe(text);
  const report = JSON.parse(copied) as unknown;
  expect(validateReport(report)).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __selfCheck: SelfCheckHook }).__selfCheck.report)).toEqual(report);

  // Plain-http pages on another machine have no navigator.clipboard.
  await page.evaluate(() => {
    getSelection()?.removeAllRanges();
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await copy.click();
  await expect(copy).toContainText("Could not copy");
  await expect(box).toBeFocused();
  expect(await box.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(text);
});
