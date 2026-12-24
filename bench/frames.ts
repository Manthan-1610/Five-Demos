/**
 * `npm run bench:frames` (run after `npm run build`): drives the built
 * prototype in HEADLESS Chromium (Playwright library API) and writes
 * bench/results/frames.headless.json.
 *
 * Starts `npm run preview` (port 4173), waits for window.__fiveDemos.status
 * === "ready", warms up for WARMUP_MS, then moves the mouse along a scripted
 * Lissajous path over the table top for DURATION_MS (one move per ~16.7 ms)
 * and reads the read-only hook:
 * - frame intervals (rAF), median/p95/max and the share over 16.7 / 33 ms;
 * - input-to-motion latency (input event -> first rendered pose that
 *   includes that input), median/p95 and sample count;
 * - in-browser worker cost per 50 Hz tick (median/p95/max microseconds;
 *   Chromium clamps performance.now() in a non-isolated worker to 100 us,
 *   so these values are quantised);
 * - the Q3 report-only target: latency median <= 50 ms.
 *
 * Headless Chromium renders WebGL with SwiftShader (software, no GPU), so
 * these numbers are NOT the 60 fps verdict; that needs a real GPU.
 */
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { startPreview, type PreviewServer } from "./web/preview.js";
import { provenance, round, summarize } from "./web/provenance.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "bench/results/frames.headless.json";
const LABEL = "headless Chromium, no GPU: not the 60 fps verdict";
const WARMUP_MS = 1500;
const DURATION_MS = 10_000;
const MOVE_PERIOD_MS = 1000 / 60;
const VIEWPORT = { width: 1280, height: 800 } as const;
const LATENCY_TARGET_MS = 50;
const TABLE_TOP_Z = 0.05;

interface HookSnapshot {
  status: string;
  error: string | null;
  intervals: number[];
  latency: number[];
  toPose: number[];
  dispatch: number[];
  tickUs: number[];
  tick: number;
  droppedTicks: number;
  framesRendered: number;
}

/** World xy of the scripted path at time t (ms): a Lissajous over the table interior. */
function pathPoint(tMs: number): [number, number] {
  const s = tMs / 1000;
  return [0.25 + 0.07 * Math.sin((2 * Math.PI * s) / 5), 0.11 * Math.sin((2 * Math.PI * s) / 3.3)];
}

function share(xs: readonly number[], over: number): number | null {
  if (xs.length === 0) return null;
  let n = 0;
  for (const x of xs) if (x > over) n++;
  return round(n / xs.length, 4);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length > 0) throw new Error(`bench:frames takes no arguments, got ${args.join(" ")}`);
  if (!existsSync(join(ROOT, "dist", "index.html"))) throw new Error("dist/index.html is missing; run `npm run build` first.");

  let server: PreviewServer | null = null;
  const browser = await chromium.launch({ headless: true });
  try {
    server = await startPreview(ROOT);
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    const consoleErrors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(e.message));
    await page.goto(server.url);
    await page.waitForFunction(
      () => {
        const h = (window as unknown as { __fiveDemos?: { status: string } }).__fiveDemos;
        return h !== undefined && h.status !== "loading";
      },
      null,
      { timeout: 60_000 },
    );
    const read = (): Promise<HookSnapshot> =>
      page.evaluate(() => {
        const h = (window as unknown as { __fiveDemos: Record<string, unknown> }).__fiveDemos as {
          status: string;
          error: string | null;
          frameStats: { intervalsMs: number[] };
          latencyMs: number[];
          inputToPoseMs: number[];
          inputDispatchMs: number[];
          workerTickUs: number[];
          tick: number;
          droppedTicks: number;
          framesRendered: number;
        };
        return {
          status: h.status,
          error: h.error,
          intervals: [...h.frameStats.intervalsMs],
          latency: [...h.latencyMs],
          toPose: [...h.inputToPoseMs],
          dispatch: [...h.inputDispatchMs],
          tickUs: [...h.workerTickUs],
          tick: h.tick,
          droppedTicks: h.droppedTicks,
          framesRendered: h.framesRendered,
        };
      });
    const first = await read();
    if (first.status !== "ready") throw new Error(`page status ${first.status}: ${first.error ?? ""}`);

    const gpu = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      if (gl === null) return "no webgl2";
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      return ext === null ? String(gl.getParameter(gl.RENDERER)) : String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
    });

    // Precompute client coordinates of the path (pure projection, read-only hook).
    const steps = Math.ceil((WARMUP_MS + DURATION_MS) / MOVE_PERIOD_MS) + 1;
    const world: [number, number][] = [];
    for (let i = 0; i < steps; i++) world.push(pathPoint(i * MOVE_PERIOD_MS));
    const client = await page.evaluate(
      ({ pts, z }) => {
        const h = (window as unknown as { __fiveDemos: { worldToClient(x: number, y: number, z: number): number[] } }).__fiveDemos;
        return pts.map(([x, y]) => h.worldToClient(x, y, z));
      },
      { pts: world, z: TABLE_TOP_Z },
    );

    let moves = 0;
    let base: HookSnapshot | null = null;
    const t0 = performance.now();
    let measureStart = 0;
    for (let i = 0; i < client.length; i++) {
      const due = t0 + i * MOVE_PERIOD_MS;
      const wait = due - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (base === null && performance.now() - t0 >= WARMUP_MS) {
        base = await read();
        measureStart = performance.now();
      }
      const [cx, cy] = client[i]!;
      await page.mouse.move(cx!, cy!);
      if (base !== null) moves++;
      if (base !== null && performance.now() - measureStart >= DURATION_MS) break;
    }
    // Let the last inputs reach the screen.
    await page.waitForTimeout(300);
    const end = await read();
    const measuredMs = performance.now() - measureStart;
    if (base === null) throw new Error("warm-up never finished");
    if (end.intervals.length >= 4096 || end.latency.length >= 4096 || end.toPose.length >= 4096 || end.dispatch.length >= 4096 || end.tickUs.length >= 4096) {
      throw new Error("a hook ring buffer filled up (4096); the slice below would be wrong");
    }
    const intervals = end.intervals.slice(base.intervals.length);
    const latency = end.latency.slice(base.latency.length);
    const tickUs = end.tickUs.slice(base.tickUs.length);
    const toPose = end.toPose.slice(base.toPose.length);
    const dispatch = end.dispatch.slice(base.dispatch.length);
    const latencySummary = summarize(latency, 2);
    const ticks = end.tick - base.tick;

    const result = {
      label: LABEL,
      env: {
        ...provenance("bench/frames.ts", "bench:frames", args, OUT),
        browser: `chromium ${browser.version()} (Playwright, headless)`,
        webglRenderer: gpu,
        pageSoftwareRendering: await page.evaluate(() => (window as unknown as { __fiveDemos: { softwareRendering: boolean } }).__fiveDemos.softwareRendering),
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
      },
      method: {
        warmupMs: WARMUP_MS,
        durationMs: DURATION_MS,
        measuredMs: round(measuredMs, 1),
        mouseMoves: moves,
        movePeriodMs: round(MOVE_PERIOD_MS, 3),
        path: "Lissajous over the table top: x = 0.25 + 0.07 sin(2 pi t / 5 s), y = 0.11 sin(2 pi t / 3.3 s), z = 0.05 (world metres), projected to client pixels by the page camera",
        frameInterval: "difference of consecutive requestAnimationFrame timestamps (window.__fiveDemos.frameStats.intervalsMs)",
        latency:
          "per input event: from the event time (event.timeStamp, performance.now clock) to performance.now() right after the first renderer.render() that draws a worker pose whose appliedSeq >= the input's seq (window.__fiveDemos.latencyMs)",
        inputToPose:
          "per input: from the event time to the arrival on the main thread of the first worker pose whose appliedSeq >= the input's seq (window.__fiveDemos.inputToPoseMs); the part of the latency before waiting for rAF and rendering",
        inputDispatch:
          "per input event: handler performance.now() minus event.timeStamp (window.__fiveDemos.inputDispatchMs): how long the browser held the event before dispatching it; part of inputToPose",
        workerTick:
          "worker: (performance.now() after session.advance(n) - before) / n, in microseconds, one sample per wake that ran ticks; non-isolated Chromium workers clamp performance.now() to 100 us (window.__fiveDemos.workerTickUs)",
      },
      frames: {
        intervalsMs: summarize(intervals, 2),
        shareOver16_7ms: share(intervals, 16.7),
        shareOver33ms: share(intervals, 33),
        framesRendered: end.framesRendered - base.framesRendered,
      },
      latencyMs: latencySummary,
      inputToPoseMs: summarize(toPose, 2),
      inputDispatchMs: summarize(dispatch, 2),
      workerTickUs: { ...summarize(tickUs, 1), tickPeriodUs: 20_000 },
      simulation: {
        ticks,
        simulatedSeconds: round(ticks * 0.02, 3),
        realTimeFactor: round((ticks * 20) / measuredMs, 3),
        droppedTicks: end.droppedTicks - base.droppedTicks,
      },
      q3ReportOnlyTarget: {
        rule: `input-to-motion latency median <= ${LATENCY_TARGET_MS} ms (report-only; headless software rendering)`,
        targetMs: LATENCY_TARGET_MS,
        medianMs: latencySummary.median,
        met: latencySummary.median !== null && latencySummary.median <= LATENCY_TARGET_MS,
      },
      consoleErrors,
    };
    mkdirSync(join(ROOT, "bench", "results"), { recursive: true });
    writeFileSync(join(ROOT, ...OUT.split("/")), JSON.stringify(result, null, 2) + "\n");
    process.stdout.write(
      `bench:frames (${LABEL}): frame interval median ${result.frames.intervalsMs.median} ms, p95 ${result.frames.intervalsMs.p95} ms, ` +
        `max ${result.frames.intervalsMs.max} ms; >16.7 ms ${result.frames.shareOver16_7ms}, >33 ms ${result.frames.shareOver33ms}; ` +
        `latency median ${latencySummary.median} ms, p95 ${latencySummary.p95} ms (n=${latencySummary.count}); input-to-pose median ${result.inputToPoseMs.median} ms; dispatch delay median ${result.inputDispatchMs.median} ms; ` +
        `worker tick median ${result.workerTickUs.median} us, p95 ${result.workerTickUs.p95} us, max ${result.workerTickUs.max} us; ` +
        `Q3 target met: ${result.q3ReportOnlyTarget.met}. Wrote ${OUT}.\n`,
    );
  } finally {
    await browser.close().catch(() => undefined);
    server?.stop();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`bench:frames: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
