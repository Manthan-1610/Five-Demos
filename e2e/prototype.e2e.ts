/**
 * Playwright smoke/e2e of the mouse-control prototype against the BUILT site
 * (`npm run build` + `vite preview`, see playwright.config.ts). `npm run e2e`
 * runs it in Chromium, `npm run e2e:browsers` in Firefox and in Playwright's
 * WebKit, which is not Safari.
 *
 * Contract under test: src/web/README.md (data-testid values,
 * window.__fiveDemos) and src/sim/README.md (Prototype API). Inputs are real
 * Playwright mouse and keyboard events; the hook is only read.
 *
 * Geometry used below (src/sim/control.ts): home end effector (0.28, -0.04,
 * 0.10); block start (0.21, 0); target (0.28, 0.04); the clamp region is the
 * annulus 0.15 <= r <= 0.27 around (0.0388, 0) with x >= 0.16, |y| <= 0.14.
 * Every point the test steers to lies inside it.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import {
  BLOCK_START_XY,
  HOME_EE,
  TARGET_XY,
  divergenceReport,
  inReachRegion,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  replayDemo,
} from "../src/sim/index.js";
import { readPrototypeSceneFiles } from "../src/sim/nodeAssets.js";
import {
  distXY,
  mouseToTable,
  snapshot,
  waitArrive,
  waitForSnapshot,
  waitInputsApplied,
  waitReady,
  waitSequenceDone,
  worldToClient,
} from "./hook.js";

const SAMPLE_PATH = fileURLToPath(new URL("../bench/prototype/sample-same.demos.json", import.meta.url));

// ---------------------------------------------------------------------------
// Console errors and page errors fail every test.

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto("/");
  await waitReady(page);
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], "console / page errors during the test").toEqual([]);
});

// ---------------------------------------------------------------------------

test("loads: status ready, worker running, canvas shows a non-uniform image", async ({ page }) => {
  const s0 = await snapshot(page);
  expect(s0.status).toBe("ready");
  expect(s0.ee[2]).toBeGreaterThan(0.09);
  expect(distXY(s0.ee, [HOME_EE[0], HOME_EE[1]])).toBeLessThan(0.005);
  // The worker is ticking (fixed-timestep loop) and frames are being drawn.
  const s1 = await waitForSnapshot(page, "ticks and frames to advance", (s) => s.tick >= s0.tick + 10 && s.framesRendered > s0.framesRendered + 5);
  expect(s1.tick).toBeGreaterThan(s0.tick);

  // Pixels: screenshot the canvas element (never read the WebGL buffer directly)
  // and decode the PNG in the page with createImageBitmap and a 2D canvas
  // (a canvas element: Playwright's WebKit on Windows has no OffscreenCanvas).
  const png = await page.getByTestId("scene").screenshot();
  const stats = await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext("2d");
    if (ctx === null) throw new Error("no 2d context");
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    const colours = new Set<number>();
    let sum = 0;
    let sum2 = 0;
    let yellow = 0;
    const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i]!;
      const g = d[i + 1]!;
      const b = d[i + 2]!;
      if (colours.size < 100_000) colours.add((r << 16) | (g << 8) | b);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += lum;
      sum2 += lum * lum;
      if (r > 150 && g > 100 && b < 90 && r > b + 80) yellow++;
    }
    const mean = sum / n;
    return { width: bmp.width, height: bmp.height, distinct: colours.size, lumStd: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), yellowPixels: yellow };
  }, png.toString("base64"));
  test.info().annotations.push({ type: "canvas", description: JSON.stringify(stats) });
  expect(stats.width).toBeGreaterThan(100);
  expect(stats.height).toBeGreaterThan(100);
  expect(stats.distinct).toBeGreaterThan(10);
  expect(stats.lumStd).toBeGreaterThan(5);
  // The SO-101 meshes are yellow (materialRgba 1, 0.82, 0.12): the arm is drawn.
  expect(stats.yellowPixels).toBeGreaterThan(200);
});

test("mouse: moving across the table moves the end effector toward the cursor by >= 3 cm", async ({ page }) => {
  const e0 = (await snapshot(page)).ee;
  const goal: [number, number] = [0.21, 0.08];
  expect(inReachRegion(goal[0], goal[1])).toBe(true);
  expect(distXY(e0, goal)).toBeGreaterThan(0.06);
  const before = distXY(e0, goal);
  await mouseToTable(page, goal[0], goal[1], 20);
  const s = await waitArrive(page, goal[0], goal[1], 0.005, 20_000);
  const moved = distXY(s.ee, e0);
  const after = distXY(s.ee, goal);
  test.info().annotations.push({ type: "mouse", description: `e0 ${e0.join(",")} -> ee ${s.ee.join(",")}; moved ${moved.toFixed(4)} m; to cursor ${before.toFixed(4)} -> ${after.toFixed(4)} m` });
  expect(moved).toBeGreaterThanOrEqual(0.03);
  expect(before - after).toBeGreaterThanOrEqual(0.03);
  // Stays at hover height while moving (hover-auto).
  expect(s.ee[2]).toBeGreaterThan(0.095);
});

test("mouse: a click toggles the gripper; clicks during the automatic sequence are dropped", async ({ page }) => {
  await mouseToTable(page, 0.24, -0.06, 10);
  await waitArrive(page, 0.24, -0.06, 0.004);
  const [cx, cy] = await worldToClient(page, 0.24, -0.06);
  const s0 = await snapshot(page);
  expect(s0.gripperClosed).toBe(false);

  await page.mouse.click(cx, cy);
  const s1 = await waitForSnapshot(page, "gripperClosed to become true", (s) => s.gripperClosed);
  await waitSequenceDone(page, s1.tick);

  await page.mouse.click(cx, cy);
  const s2 = await waitForSnapshot(page, "gripperClosed to become false", (s) => !s.gripperClosed);
  await waitSequenceDone(page, s2.tick);

  // Two quick clicks: the first starts the close sequence, the second arrives while it runs and is dropped.
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(150);
  await page.mouse.click(cx, cy);
  const s3 = await waitForSnapshot(page, "gripperClosed to become true", (s) => s.gripperClosed);
  const s4 = await waitSequenceDone(page, s3.tick);
  await page.waitForTimeout(300);
  expect(s4.gripperClosed).toBe(true);
  expect((await snapshot(page)).gripperClosed).toBe(true);
});

test("keyboard: arrows move the end effector, space toggles the gripper, the page does not scroll", async ({ page }) => {
  // Record, at document level (after the canvas handler ran), whether each key's default was prevented.
  await page.evaluate(() => {
    const log: [string, boolean][] = [];
    (window as unknown as { __qaKeyLog: [string, boolean][] }).__qaKeyLog = log;
    document.addEventListener("keydown", (e) => log.push([e.key, e.defaultPrevented]));
  });
  const scroll0 = await page.evaluate(() => [window.scrollX, window.scrollY]);
  await page.getByTestId("scene").focus();
  expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("scene");

  const hold = async (key: string, ms: number): Promise<void> => {
    await page.keyboard.down(key);
    await page.waitForTimeout(ms);
    await page.keyboard.up(key);
  };
  // Start only once the key press and release are applied, and compare two different ticks:
  // before that, or between two reads of the same pose, a still arm proves nothing.
  const settle = async (): Promise<unknown> => {
    let prev = await waitInputsApplied(page);
    return waitForSnapshot(page, "end effector to settle", (s) => {
      const ok = s.tick > prev.tick && distXY(s.ee, prev.ee) < 0.0003 && distXY(s.ee, s.commanded) < 0.002;
      prev = s;
      return ok;
    });
  };

  // Camera (src/web/README.md): ArrowLeft = -x (toward the robot base), ArrowUp = +y (away from the viewer).
  const a = await snapshot(page);
  await hold("ArrowLeft", 500);
  await settle();
  const b = await snapshot(page);
  test.info().annotations.push({ type: "ArrowLeft", description: `x ${a.ee[0].toFixed(4)} -> ${b.ee[0].toFixed(4)}, y ${a.ee[1].toFixed(4)} -> ${b.ee[1].toFixed(4)}` });
  expect(a.ee[0] - b.ee[0]).toBeGreaterThan(0.01);
  expect(Math.abs(b.ee[1] - a.ee[1])).toBeLessThan(0.01);

  await hold("ArrowUp", 500);
  await settle();
  const c = await snapshot(page);
  test.info().annotations.push({ type: "ArrowUp", description: `x ${b.ee[0].toFixed(4)} -> ${c.ee[0].toFixed(4)}, y ${b.ee[1].toFixed(4)} -> ${c.ee[1].toFixed(4)}` });
  expect(c.ee[1] - b.ee[1]).toBeGreaterThan(0.01);

  await hold("ArrowRight", 300);
  await settle();
  const d = await snapshot(page);
  expect(d.ee[0] - c.ee[0]).toBeGreaterThan(0.01);

  await hold("ArrowDown", 300);
  await settle();
  const e = await snapshot(page);
  expect(d.ee[1] - e.ee[1]).toBeGreaterThan(0.01);

  expect(e.gripperClosed).toBe(false);
  await page.keyboard.press("Space");
  const f = await waitForSnapshot(page, "space to close the gripper", (s) => s.gripperClosed);
  await waitSequenceDone(page, f.tick);
  await page.keyboard.press("Space");
  await waitForSnapshot(page, "space to open the gripper", (s) => !s.gripperClosed);

  const scroll1 = await page.evaluate(() => [window.scrollX, window.scrollY]);
  expect(scroll1).toEqual(scroll0);
  const log = await page.evaluate(() => (window as unknown as { __qaKeyLog: [string, boolean][] }).__qaKeyLog);
  for (const key of ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", " "]) {
    const entries = log.filter(([k]) => k === key);
    expect(entries.length, `keydown events for ${JSON.stringify(key)}`).toBeGreaterThan(0);
    for (const [, prevented] of entries) expect(prevented, `defaultPrevented for ${JSON.stringify(key)}`).toBe(true);
  }
});

test("the hook is read-only", async ({ page }) => {
  const r = await page.evaluate(() => {
    "use strict";
    const h = window.__fiveDemos!;
    const tick0 = h.tick;
    const thrown: string[] = [];
    try {
      (h as unknown as { status: string }).status = "error";
    } catch {
      thrown.push("status");
    }
    try {
      (h as unknown as { tick: number }).tick = -1;
    } catch {
      thrown.push("tick");
    }
    try {
      (h.eePosition as number[])[0] = 99;
    } catch {
      thrown.push("eePosition[0]");
    }
    try {
      (window as unknown as { __fiveDemos: unknown }).__fiveDemos = {};
    } catch {
      thrown.push("window.__fiveDemos");
    }
    return {
      thrown,
      status: h.status,
      tick: h.tick,
      tick0,
      ee0: h.eePosition[0],
      same: window.__fiveDemos === h,
      frozen: Object.isFrozen(h),
    };
  });
  test.info().annotations.push({ type: "read-only", description: JSON.stringify(r) });
  expect(r.status).toBe("ready");
  expect(r.tick).toBeGreaterThanOrEqual(r.tick0);
  expect(r.ee0).not.toBe(99);
  expect(r.same).toBe(true);
  expect(r.frozen).toBe(true);
  // In strict mode every one of these assignments must throw.
  expect(r.thrown).toEqual(["status", "tick", "eePosition[0]", "window.__fiveDemos"]);
});

// ---------------------------------------------------------------------------

async function expectIdleButtons(page: Page): Promise<void> {
  await expect(page.getByTestId("demo-start")).toBeEnabled();
  await expect(page.getByTestId("demo-undo")).toHaveText("Undo last demo");
}

async function startRecording(page: Page): Promise<void> {
  await page.getByTestId("demo-start").click();
  await waitForSnapshot(page, "recording to start", (s) => s.recording);
}

/** Keeps 5 demos, by importing a sample file. */
async function importFive(page: Page): Promise<void> {
  await page.getByTestId("demo-import-file").setInputFiles(SAMPLE_PATH);
  await waitForSnapshot(page, "demoCount 5", (s) => s.demoCount === 5);
}

const focusedTestId = (page: Page): Promise<string | null | undefined> =>
  page.evaluate(() => document.activeElement?.getAttribute("data-testid"));

/** One mouse demo: home -> block (via an optional waypoint), grasp, -> target, release; ends by success or Finish. */
async function recordDemo(page: Page, via: [number, number] | null): Promise<string | null> {
  const countBefore = (await snapshot(page)).demoCount;
  await page.getByTestId("demo-start").click();
  await waitForSnapshot(page, "recording to start", (s) => s.recording);
  const block: [number, number] = [BLOCK_START_XY[0], BLOCK_START_XY[1]];
  const target: [number, number] = [TARGET_XY[0], TARGET_XY[1]];
  if (via !== null) {
    await mouseToTable(page, via[0], via[1], 15);
    await waitArrive(page, via[0], via[1], 0.004);
  }
  await mouseToTable(page, block[0], block[1], 20);
  await waitArrive(page, block[0], block[1], 0.002);
  const [bx, by] = await worldToClient(page, block[0], block[1]);
  await page.mouse.click(bx, by);
  const closed = await waitForSnapshot(page, "grasp click to close the gripper", (s) => s.gripperClosed);
  const lifted = await waitSequenceDone(page, closed.tick);
  // The block was picked up: it rides with the gripper above the table.
  expect(lifted.block[2], `block z after the grasp sequence (${JSON.stringify(lifted)})`).toBeGreaterThan(0.075);

  await mouseToTable(page, target[0], target[1], 20);
  await waitArrive(page, target[0], target[1], 0.002);
  const [tx, ty] = await worldToClient(page, target[0], target[1]);
  await page.mouse.click(tx, ty);
  await waitForSnapshot(page, "release click to open the gripper", (s) => !s.gripperClosed || !s.recording);
  // Automatic success detection should end the demo; otherwise press Finish.
  let s = await waitForSnapshot(page, "the demo to end or the release sequence to finish", (x) => !x.recording || x.tick > closed.tick + 400, 20_000).catch(() => null);
  if (s === null || s.recording) {
    await page.getByTestId("demo-finish").click();
  }
  s = await waitForSnapshot(page, "demoCount to increase", (x) => x.demoCount === countBefore + 1 && !x.recording);
  // The buttons follow a demo that ended by itself too.
  await expectIdleButtons(page);
  return s.lastEndReason;
}

test("record two mouse demos, export, validate in Node, replay hash equals finalStateHash, in-page report equals Node report", async ({ page }) => {
  test.setTimeout(240_000);
  const reasons: (string | null)[] = [];
  reasons.push(await recordDemo(page, null));
  reasons.push(await recordDemo(page, [0.2, -0.1]));
  test.info().annotations.push({ type: "end reasons", description: JSON.stringify(reasons) });
  expect((await snapshot(page)).demoCount).toBe(2);

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("demo-export").click()]);
  const path = await download.path();
  const text = await readFile(path, "utf8");
  test.info().annotations.push({ type: "export", description: `${download.suggestedFilename()} ${text.length} bytes` });

  const parsed = parseDemoFile(text);
  expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.scheme).toBe("hover-auto");
  expect(parsed.demos.length).toBe(2);
  // Steering gate: demo 0 moves the mouse from the Start demo button straight to the block. Before the gate,
  // the pointer entering the canvas sent the gripper towards the reach-region corner (0.16, 0.14) first
  // (all 5 founder demos of 2026-12-23). Now the approach stays between home (y -0.04) and the block (y 0).
  const d0 = parsed.demos[0]!;
  const firstClose = d0.actions.findIndex((a) => a[2] === 1);
  expect(firstClose, "demo 0 has a grasp").toBeGreaterThan(0);
  const approachMaxY = Math.max(...d0.states.slice(0, firstClose).map((s) => s[1]!));
  expect(approachMaxY, "FINDING: the approach detoured towards +y (entry detour)").toBeLessThan(0.03);

  // Bit-for-bit replay in Node (WebAssembly MuJoCo in this process, same scene files).
  const mj = await loadMujoco();
  const scene = loadPrototypeScene(mj, readPrototypeSceneFiles(), { scheme: parsed.scheme });
  const mismatches: string[] = [];
  try {
    parsed.demos.forEach((demo, i) => {
      const replayed = replayDemo(scene, demo);
      const line = `demo ${i}: ${demo.actions.length} ticks, endReason ${demo.endReason}, browser finalStateHash ${demo.finalStateHash}, Node replay ${replayed}`;
      test.info().annotations.push({ type: "replay", description: line });
      if (replayed !== demo.finalStateHash) mismatches.push(line);
    });
  } finally {
    scene.delete();
  }
  expect(mismatches, "FINDING: browser-recorded finalStateHash differs from the Node replay").toEqual([]);

  // In-page divergence report (hook and <pre>) equals Node's divergenceReport on the exported demos.
  const node = JSON.parse(JSON.stringify(divergenceReport(parsed.demos))) as { pairs: unknown[]; divergentPairs: number };
  const hookReport = await page.evaluate(() => window.__fiveDemos!.divergenceReport);
  const preText = await page.getByTestId("divergence-report").textContent();
  test.info().annotations.push({ type: "divergence", description: JSON.stringify(node) });
  expect(node.pairs.length).toBe(1);
  expect(hookReport).toEqual(node);
  expect(JSON.parse(preText ?? "null")).toEqual(node);
});

test("undo removes the last demo", async ({ page }) => {
  await page.getByTestId("demo-start").click();
  await waitForSnapshot(page, "recording to start", (s) => s.recording);
  await mouseToTable(page, 0.22, -0.08, 10);
  await waitForSnapshot(page, "some ticks to be recorded", (s) => s.tick > 20);
  await page.getByTestId("demo-finish").click();
  await waitForSnapshot(page, "demoCount 1", (s) => s.demoCount === 1 && !s.recording);
  await page.getByTestId("demo-undo").click();
  await waitForSnapshot(page, "demoCount 0", (s) => s.demoCount === 0);
});

// ---------------------------------------------------------------------------
// Undo while recording discards the recording. The checks that no kept demo is
// lost come before the label checks.

test("while recording, Start is disabled and Undo reads 'Discard this recording'", async ({ page }) => {
  await expectIdleButtons(page);
  await startRecording(page);
  await expect(page.getByTestId("demo-start")).toBeDisabled();
  await expect(page.getByTestId("demo-undo")).toHaveText("Discard this recording");
  await waitForSnapshot(page, "a tick to be recorded", (s) => s.tick > 0);
  await page.getByTestId("demo-finish").click();
  await waitForSnapshot(page, "demoCount 1", (s) => s.demoCount === 1 && !s.recording);
  await expectIdleButtons(page);
});

test("discard drops the recording, keeps the earlier demos and sends the arm home", async ({ page }) => {
  await importFive(page);
  await startRecording(page);
  await mouseToTable(page, 0.22, -0.08, 10);
  await waitForSnapshot(page, "the arm to leave home", (s) => distXY(s.ee, HOME_EE) > 0.02);
  await page.getByTestId("demo-undo").click();
  const s = await waitInputsApplied(page);
  expect(s.demoCount).toBe(5);
  expect(s.recording).toBe(false);
  expect(distXY(s.ee, HOME_EE)).toBeLessThan(0.005);
  await expectIdleButtons(page);
});

test("a double-click on Discard keeps every earlier demo", async ({ page }) => {
  await importFive(page);
  const undo = page.getByTestId("demo-undo");
  await startRecording(page);
  await undo.dblclick();
  let s = await waitInputsApplied(page);
  expect(s.demoCount, "fast double-click").toBe(5);
  expect(s.recording).toBe(false);

  // Slow double-click: the label has changed back before the second click.
  await startRecording(page);
  await undo.click();
  await waitInputsApplied(page);
  await undo.focus(); // the ignored second click has to move focus back to the scene
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  s = await waitInputsApplied(page);
  expect(s.demoCount, "slow double-click").toBe(5);
  expect(s.recording).toBe(false);
  expect(await focusedTestId(page), "slow double-click").toBe("scene");
  await expectIdleButtons(page);
});

test("separate quick presses on Discard keep every earlier demo", async ({ page }) => {
  await importFive(page);
  await startRecording(page);
  // click() has detail 0, like a keyboard press. No worker message is handled inside one evaluate,
  // so the third press comes after the half second but before the page knows the discard was applied.
  await page.evaluate(() => {
    const undo = document.querySelector<HTMLButtonElement>('[data-testid="demo-undo"]')!;
    undo.click();
    undo.click();
    const t0 = performance.now();
    while (performance.now() - t0 < 600);
    undo.click();
  });
  const s = await waitInputsApplied(page);
  expect(s.demoCount).toBe(5);
  expect(s.recording).toBe(false);
  await expectIdleButtons(page);
});

/** A click on Undo with a set timeStamp, so a slow machine cannot change the time between two clicks. */
function undoClickAt(page: Page, t: number, detail = 1): Promise<void> {
  return page.evaluate(({ t, detail }) => {
    const ev = new MouseEvent("click", { bubbles: true, detail });
    Object.defineProperty(ev, "timeStamp", { value: t });
    document.querySelector('[data-testid="demo-undo"]')!.dispatchEvent(ev);
  }, { t, detail });
}

test("two Undo presses right after Start keep every earlier demo", async ({ page }) => {
  await importFive(page);
  // One evaluate, so both presses come before the page knows that the recording has started.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-testid="demo-start"]')!.click();
    const undo = document.querySelector<HTMLButtonElement>('[data-testid="demo-undo"]')!;
    undo.click();
    undo.click();
  });
  const s = await waitInputsApplied(page);
  expect(s.demoCount).toBe(5);
  expect(s.recording).toBe(true);
});

test("a late second click of a double-click on Discard is ignored, and Start ends the wait", async ({ page }) => {
  await importFive(page);
  const t0 = await page.evaluate(() => performance.now());
  await startRecording(page);
  await undoClickAt(page, t0);
  await waitInputsApplied(page);
  await undoClickAt(page, t0 + 700, 2); // later than the half second, but the same click series
  let s = await waitInputsApplied(page);
  expect(s.demoCount, "late second click").toBe(5);
  await startRecording(page);
  await undoClickAt(page, t0 + 800); // 100 ms after the ignored click, but Start came in between
  s = await waitInputsApplied(page);
  expect(s.recording, "discard right after a new Start").toBe(false);
  expect(s.demoCount).toBe(5);
});

test("after a discard, presses on Undo are ignored until none has come for half a second", async ({ page }) => {
  await importFive(page);
  await startRecording(page);
  const clickAt = (t: number): Promise<void> => undoClickAt(page, t);
  const t0 = await page.evaluate(() => performance.now());
  await clickAt(t0);
  const s = await waitInputsApplied(page);
  expect(s.recording).toBe(false);
  await expectIdleButtons(page);
  await clickAt(t0 + 400);
  expect((await waitInputsApplied(page)).demoCount, "400 ms after the discard").toBe(5);
  await clickAt(t0 + 800);
  expect((await waitInputsApplied(page)).demoCount, "400 ms after the ignored press").toBe(5);
  await clickAt(t0 + 1400);
  expect((await waitInputsApplied(page)).demoCount, "600 ms after the last ignored press").toBe(4);
});

test("holding Enter on Discard keeps every earlier demo", async ({ page }) => {
  await importFive(page);
  await startRecording(page);
  await page.getByTestId("demo-undo").focus();
  // Each down() after the first is a key repeat. Waiting in between lets the label change before the next one.
  for (let i = 0; i < 5; i++) {
    await page.keyboard.down("Enter");
    await waitInputsApplied(page);
    if (i === 0) await page.waitForTimeout(600); // a slow first repeat, after the half second
  }
  await page.keyboard.up("Enter");
  const s = await waitInputsApplied(page);
  expect(s.demoCount).toBe(5);
  expect(s.recording).toBe(false);
  await expectIdleButtons(page);
});

test("holding Enter on Undo removes one demo", async ({ page }) => {
  await importFive(page);
  await page.getByTestId("demo-undo").focus();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.down("Enter");
    await waitInputsApplied(page);
  }
  await page.keyboard.up("Enter");
  expect((await waitInputsApplied(page)).demoCount).toBe(4);
});

test("guard: a triple-click on Undo while not recording removes three demos", async ({ page }) => {
  await importFive(page);
  await page.getByTestId("demo-undo").click({ clickCount: 3 });
  expect((await waitInputsApplied(page)).demoCount).toBe(2);
});

test("Export does not move when the Undo label changes", async ({ page }) => {
  const exportBox = page.getByTestId("demo-export");
  await expectIdleButtons(page);
  const idle = await exportBox.boundingBox();
  await startRecording(page);
  await expect(page.getByTestId("demo-undo")).toHaveText("Discard this recording");
  const recording = await exportBox.boundingBox();
  expect(idle).not.toBeNull();
  expect([recording?.x, recording?.y]).toEqual([idle?.x, idle?.y]);
});

// ---------------------------------------------------------------------------
// Keyboard focus after using the buttons.

test("after a mouse click on Undo, Space over the scene toggles the gripper and removes no demo", async ({ page }) => {
  await importFive(page);
  await page.getByTestId("demo-undo").click();
  await waitForSnapshot(page, "demoCount 4", (s) => s.demoCount === 4);
  await mouseToTable(page, 0.24, -0.06, 10);
  await page.keyboard.press("Space");
  expect((await waitInputsApplied(page)).demoCount).toBe(4);
  await waitForSnapshot(page, "space to close the gripper", (s) => s.gripperClosed);
});

for (const key of ["Enter", "Space"]) {
  test(`after a discard with ${key}, focus is on the scene and a later Space removes no demo`, async ({ page }) => {
    await importFive(page);
    await startRecording(page);
    await page.getByTestId("demo-undo").focus();
    await page.keyboard.press(key);
    expect(await focusedTestId(page)).toBe("scene");
    const s = await waitInputsApplied(page);
    expect([s.recording, s.demoCount]).toEqual([false, 5]);
    await page.waitForTimeout(600); // past the half second in which Undo ignores presses
    await page.keyboard.press("Space");
    expect((await waitInputsApplied(page)).demoCount).toBe(5);
    await waitForSnapshot(page, "space to close the gripper", (p) => p.gripperClosed);
  });
}

test("mouse clicks on the buttons return focus to the scene, keyboard activation keeps it on the button", async ({ page }) => {
  // A standing listener: Playwright turns file-chooser events on only while someone listens, and does so too late for a quick click.
  page.on("filechooser", () => {});
  await importFive(page);
  await startRecording(page);
  for (const id of ["demo-finish", "demo-undo", "demo-export", "demo-import"]) {
    const button = page.getByTestId(id);
    const opened = (): Promise<unknown> =>
      id === "demo-export" ? page.waitForEvent("download") : id === "demo-import" ? page.waitForEvent("filechooser") : Promise.resolve();
    // Focus starts on the button, so the click has to move it.
    await button.focus();
    await Promise.all([opened(), button.click()]);
    expect(await focusedTestId(page), `focus after a mouse click on ${id}`).toBe("scene");
    await button.focus();
    await Promise.all([opened(), page.keyboard.press("Enter")]);
    expect(await focusedTestId(page), `focus after Enter on ${id}`).toBe(id);
  }
});

test("guard: a double-click on Start leaves recording on and the scene focused", async ({ page }) => {
  const start = page.getByTestId("demo-start");
  // Slow double-click: the page already shows the recording, so Start is disabled at the second press.
  await startRecording(page);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  expect((await waitInputsApplied(page)).recording, "slow double-click").toBe(true);
  expect(await focusedTestId(page), "slow double-click").toBe("scene");

  await page.getByTestId("demo-finish").click();
  await waitForSnapshot(page, "the recording to end", (s) => !s.recording);
  await start.dblclick();
  expect((await waitInputsApplied(page)).recording, "fast double-click").toBe(true);
  expect(await focusedTestId(page), "fast double-click").toBe("scene");
});
