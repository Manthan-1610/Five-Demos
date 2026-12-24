/**
 * QA round 3 (spike task 2, employee B): Playwright e2e of the in-page
 * divergence report on the probe sets for Engineering's fix round 2
 * (carry = the released closed run with the longest xy path;
 * endpoint-discounted Frechet, ENDPOINT_TOLERANCE_M = 0.04 m;
 * THRESHOLD_M = 0.03 m). Chromium only, against the BUILT site (see
 * playwright.config.ts). Run with `npm run e2e`.
 *
 * In this Node process, MuJoCo builds two probe sets through the real
 * session input path (setCursorTarget / toggleGripper / advance):
 *   - re-place 3.5 cm: 4 same-route demos (seeds 500-503) + 1 demo released
 *     at target + (0, -0.035) m, re-grasped where the block lies and nudged
 *     to the target (Code Review's cr2-a/replace-set layout);
 *   - offset pair: 2 demos released at target + (0, +0.018) and
 *     target + (0, -0.018) m (Code Review's cr2-a/offset-pair layout).
 * Each is written with serializeDemoFile (= the session's exportDemos) to
 * the test's output dir and imported through the Import demos button
 * ([data-testid=demo-import] opens the file chooser). Then:
 *   - [data-testid=divergence-report] and window.__fiveDemos.divergenceReport
 *     both equal JSON.parse(JSON.stringify(divergenceReport(demos))) in Node;
 *   - divergentPairs is 0;
 *   - window.__fiveDemos.demoCount equals the set size;
 *   - [data-testid=demo-export] gives the imported file back byte for byte;
 *   - no console or page errors (page and worker).
 * The hook is only read; nothing under src/ is modified.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import {
  BLOCK_START_XY,
  TARGET_XY,
  createPrototypeSession,
  divergenceReport,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  runScriptedDemo,
  serializeDemoFile,
  type PrototypeSessionExt,
  type RecordedDemo,
} from "../src/sim/index.js";
import { readPrototypeSceneFiles } from "../src/sim/nodeAssets.js";
import { snapshot, waitForSnapshot, waitReady } from "./hook.js";

// ---------------------------------------------------------------------------
// Probe demos, built in Node through the session input path.

function buildProbeSets(s: PrototypeSessionExt): { replaceSet: RecordedDemo[]; offsetPair: RecordedDemo[]; replaceEnd: string; replaceTransitions: number } {
  const B = BLOCK_START_XY;
  const T = TARGET_XY;
  const tick = (n = 1): void => {
    for (let i = 0; i < n && s.recording; i++) s.advance(1);
  };
  const moveTo = (x: number, y: number): void => {
    for (let k = 0; k < 200 && s.recording; k++) {
      s.setCursorTarget(x, y);
      const c = s.commandedTarget();
      const ex = c[0]! - x;
      const ey = c[1]! - y;
      if (ex * ex + ey * ey <= 0.0005 * 0.0005) break;
      s.advance(1);
    }
  };
  const click = (): void => {
    if (!s.recording) return;
    s.toggleGripper();
    s.advance(1);
    for (let k = 0; k < 200 && s.recording && s.autoSequenceActive; k++) s.advance(1);
  };
  const end = (): RecordedDemo => {
    tick(150);
    if (s.recording) s.finishDemo();
    const list = s.demos();
    return list[list.length - 1]!;
  };
  const base = [500, 501, 502, 503].map((seed) => runScriptedDemo(s, planScriptedDemo(seed, "same")).demo);

  // Re-place: release at target + (0, -0.035), re-grasp the block where it lies, nudge it to the target.
  s.startDemo();
  tick(5);
  moveTo(B[0], B[1]);
  tick(5);
  click();
  tick(10);
  moveTo(T[0], T[1] - 0.035);
  tick(5);
  click();
  tick(20);
  const b = s.scene.blockPosition();
  moveTo(b[0]!, b[1]!);
  tick(5);
  click();
  tick(10);
  moveTo(T[0], T[1]);
  tick(5);
  click();
  const replaced = end();

  const offset = (dy: number): RecordedDemo => {
    s.startDemo();
    tick(5);
    moveTo(B[0], B[1]);
    tick(5);
    click();
    tick(10);
    moveTo(T[0], T[1] + dy);
    tick(5);
    click();
    return end();
  };
  const offsetPair = [offset(0.018), offset(-0.018)];
  let transitions = 0;
  for (let k = 1; k < replaced.actions.length; k++) if (replaced.actions[k]![2] !== replaced.actions[k - 1]![2]) transitions++;
  return { replaceSet: [...base, replaced], offsetPair, replaceEnd: replaced.endReason, replaceTransitions: transitions };
}

interface ProbeFile {
  readonly name: string;
  readonly text: string;
  readonly count: number;
  readonly node: unknown;
}

const probeFiles: ProbeFile[] = [];
let replaceEnd = "";
let replaceTransitions = -1;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const mj = await loadMujoco();
  const scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
  try {
    const session = createPrototypeSession(scene);
    const built = buildProbeSets(session);
    replaceEnd = built.replaceEnd;
    replaceTransitions = built.replaceTransitions;
    for (const [name, demos] of [
      ["replace-3.5cm-y.demos.json", built.replaceSet],
      ["offset-pair-pm1.8cm.demos.json", built.offsetPair],
    ] as const) {
      const text = serializeDemoFile(demos, session.scheme);
      const parsed = parseDemoFile(text);
      if (!parsed.ok) throw new Error(`${name} does not parse in Node: ${parsed.error}`);
      probeFiles.push({ name, text, count: demos.length, node: JSON.parse(JSON.stringify(divergenceReport(parsed.demos))) as unknown });
    }
  } finally {
    scene.delete();
  }
});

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
  await page.goto("/");
  await waitReady(page);
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], "console / page errors during the test").toEqual([]);
});

// ---------------------------------------------------------------------------

interface ReportShape {
  divergentPairs: number;
  totalPairs: number;
  demosOutsideLargestGroup: number;
  demosWithMissingPhase: number;
  thresholdMetres: number;
  endpointToleranceMetres: number;
  pairs: { a: number; b: number; distance: number | null; divergent: boolean }[];
}

/** Imports one probe file through the Import demos button and checks report, hook, count and export. */
async function importAndCheck(page: Page, probe: ProbeFile): Promise<void> {
  const path = test.info().outputPath(probe.name);
  writeFileSync(path, probe.text);
  const node = probe.node as ReportShape;
  expect(node.divergentPairs, `${probe.name}: Node report`).toBe(0);
  expect(node.totalPairs).toBe((probe.count * (probe.count - 1)) / 2);

  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByTestId("demo-import").click()]);
  await chooser.setFiles(path);
  const result = page.getByTestId("demo-import-error");
  await expect(result).toHaveText(`Imported ${probe.count} demo(s).`);
  await expect(result).toHaveAttribute("data-ok", "true");
  const s = await waitForSnapshot(page, `demoCount ${probe.count}`, (x) => x.demoCount === probe.count && !x.recording);
  expect(s.demoCount).toBe(probe.count);
  expect(await page.evaluate(() => window.__fiveDemos!.demoCount)).toBe(probe.count);

  const shown = JSON.parse((await page.getByTestId("divergence-report").textContent()) ?? "null") as ReportShape;
  const hook = (await page.evaluate(() => window.__fiveDemos!.divergenceReport)) as ReportShape;
  test.info().annotations.push({
    type: probe.name,
    description: JSON.stringify({
      divergentPairs: shown.divergentPairs,
      totalPairs: shown.totalPairs,
      outside: shown.demosOutsideLargestGroup,
      missing: shown.demosWithMissingPhase,
      maxDistance: Math.max(...shown.pairs.map((p) => p.distance ?? Number.POSITIVE_INFINITY)),
    }),
  });
  expect(shown, "in-page report equals Node's divergenceReport").toEqual(node);
  expect(hook, "window.__fiveDemos.divergenceReport equals Node's divergenceReport").toEqual(node);
  expect(shown.divergentPairs).toBe(0);
  expect(hook.divergentPairs).toBe(0);
  expect(shown.thresholdMetres).toBe(0.03);
  expect(shown.endpointToleranceMetres).toBe(0.04);

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("demo-export").click()]);
  const exported = readFileSync(await download.path());
  expect(exported.equals(Buffer.from(probe.text, "utf8")), `${probe.name}: export of the imported file is byte-identical`).toBe(true);
  const after = await snapshot(page);
  expect(after.status).toBe("ready");
  expect(after.demoCount).toBe(probe.count);
}

test("probes 3a: the re-place 3.5 cm set (4 same-route + 1 re-place demo) imports, the in-page report equals Node's and gives 0/10", async ({ page }) => {
  // The probe is a real re-place: close, open short of the target, close again, open at the target; it ends in success.
  expect(replaceTransitions).toBe(4);
  expect(replaceEnd).toBe("success");
  await importAndCheck(page, probeFiles[0]!);
});

test("probes 3b: the +-1.8 cm offset-release pair imports, the in-page report equals Node's and gives 0/1", async ({ page }) => {
  await importAndCheck(page, probeFiles[1]!);
});

test("probes 3c: importing the pair after the 5-demo set replaces the list; report and hook follow", async ({ page }) => {
  await importAndCheck(page, probeFiles[0]!);
  await importAndCheck(page, probeFiles[1]!);
});
