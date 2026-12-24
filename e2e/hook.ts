/**
 * QA (spike task 2): typed, read-only access to window.__fiveDemos from
 * Playwright, plus small polling helpers. The hook contract is documented in
 * src/web/README.md ("window.__fiveDemos (read-only)"); only the fields the
 * e2e test needs are typed here.
 *
 * Nothing here writes to the hook or sends anything to the worker: inputs
 * are real mouse / keyboard events from Playwright.
 */
import { expect, type Page } from "@playwright/test";

export interface FiveDemosHook {
  readonly status: "loading" | "ready" | "error";
  readonly error: string | null;
  readonly eePosition: readonly number[];
  readonly blockPosition: readonly number[];
  readonly commandedTarget: readonly number[];
  readonly gripperClosed: boolean;
  readonly tick: number;
  readonly demoCount: number;
  readonly recording: boolean;
  readonly lastEndReason: "finish" | "success" | "cap" | null;
  readonly inputSeq: number;
  readonly appliedSeq: number;
  readonly divergenceReport: unknown;
  readonly framesRendered: number;
  readonly frameStats: { readonly intervalsMs: readonly number[] };
  readonly latencyMs: readonly number[];
  readonly workerTickUs: readonly number[];
  worldToClient(x: number, y: number, z: number): readonly number[];
}

declare global {
  interface Window {
    readonly __fiveDemos?: FiveDemosHook;
  }
}

/** Table-top plane height (world z, metres); the mouse ray-casts onto it. */
export const TABLE_TOP_Z = 0.05;

export interface Snapshot {
  status: string;
  error: string | null;
  ee: [number, number, number];
  block: [number, number, number];
  commanded: [number, number];
  gripperClosed: boolean;
  tick: number;
  demoCount: number;
  recording: boolean;
  lastEndReason: string | null;
  inputSeq: number;
  appliedSeq: number;
  framesRendered: number;
}

export function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(() => {
    const h = window.__fiveDemos;
    if (h === undefined) throw new Error("window.__fiveDemos is missing");
    const ee = h.eePosition;
    const b = h.blockPosition;
    const c = h.commandedTarget;
    return {
      status: h.status,
      error: h.error,
      ee: [ee[0]!, ee[1]!, ee[2]!] as [number, number, number],
      block: [b[0]!, b[1]!, b[2]!] as [number, number, number],
      commanded: [c[0]!, c[1]!] as [number, number],
      gripperClosed: h.gripperClosed,
      tick: h.tick,
      demoCount: h.demoCount,
      recording: h.recording,
      lastEndReason: h.lastEndReason,
      inputSeq: h.inputSeq,
      appliedSeq: h.appliedSeq,
      framesRendered: h.framesRendered,
    };
  });
}

/** Waits until the hook exists and status is "ready"; fails with hook.error on "error". */
export async function waitReady(page: Page, timeoutMs = 90_000): Promise<void> {
  const handle = await page.waitForFunction(
    () => {
      const h = window.__fiveDemos;
      return h !== undefined && h.status !== "loading" ? { status: h.status, error: h.error } : null;
    },
    null,
    { timeout: timeoutMs, polling: 100 },
  );
  const v = (await handle.jsonValue()) as { status: string; error: string | null };
  expect(v.error, `hook error: ${String(v.error)}`).toBeNull();
  expect(v.status).toBe("ready");
}

/** Polls the hook until pred(snapshot) holds; returns that snapshot. Throws with the last snapshot on timeout. */
export async function waitForSnapshot(page: Page, what: string, pred: (s: Snapshot) => boolean, timeoutMs = 15_000): Promise<Snapshot> {
  const deadline = Date.now() + timeoutMs;
  let last = await snapshot(page);
  while (!pred(last)) {
    if (last.status === "error") throw new Error(`page error while waiting for ${what}: ${String(last.error)}`);
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last hook snapshot ${JSON.stringify(last)}`);
    await page.waitForTimeout(40);
    last = await snapshot(page);
  }
  return last;
}

/** Waits until the worker has applied every input the page has sent so far; returns that snapshot. */
export async function waitInputsApplied(page: Page): Promise<Snapshot> {
  const { inputSeq } = await snapshot(page);
  return waitForSnapshot(page, `input ${inputSeq} to be applied`, (s) => s.appliedSeq >= inputSeq);
}

/** Client (CSS px) coordinates of a world point, through the page camera (pure projection). */
export async function worldToClient(page: Page, x: number, y: number, z = TABLE_TOP_Z): Promise<[number, number]> {
  const p = await page.evaluate(({ x, y, z }) => window.__fiveDemos!.worldToClient(x, y, z).slice(), { x, y, z });
  expect(Number.isFinite(p[0]) && Number.isFinite(p[1]), `worldToClient(${x}, ${y}, ${z}) = ${String(p)}`).toBe(true);
  return [p[0]!, p[1]!];
}

export function distXY(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!);
}

/** Moves the real mouse over the table point (x, y) in `steps` pointermove events. */
export async function mouseToTable(page: Page, x: number, y: number, steps = 20): Promise<void> {
  const [cx, cy] = await worldToClient(page, x, y);
  await page.mouse.move(cx, cy, { steps });
}

/** Waits until the end effector is within tol of (x, y) in xy and has stopped moving. */
export async function waitArrive(page: Page, x: number, y: number, tol = 0.003, timeoutMs = 15_000): Promise<Snapshot> {
  let prev: Snapshot | null = null;
  return waitForSnapshot(
    page,
    `end effector at (${x}, ${y}) +- ${tol} m`,
    (s) => {
      const ok = distXY(s.ee, [x, y]) <= tol && prev !== null && s.tick > prev.tick && distXY(s.ee, prev.ee) < 0.0005;
      prev = s;
      return ok;
    },
    timeoutMs,
  );
}

/**
 * hover-auto: after a gripper toggle, the automatic descend / actuate / lift
 * sequence runs for about 50 ticks (1 s); clicks during it are dropped by
 * design. Waits until at least `minTicks` ticks have passed since `fromTick`
 * and the end effector is back at hover height (z ~ 0.10).
 */
export async function waitSequenceDone(page: Page, fromTick: number, minTicks = 60, timeoutMs = 15_000): Promise<Snapshot> {
  return waitForSnapshot(page, "automatic gripper sequence to finish", (s) => s.tick >= fromTick + minTicks && s.ee[2] > 0.097, timeoutMs);
}
