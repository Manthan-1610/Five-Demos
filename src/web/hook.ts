/**
 * window.__fiveDemos: the READ-ONLY test and measurement hook.
 *
 * The hook object is frozen and non-writable on window. Every field is a
 * getter that returns a copy (arrays are fresh frozen copies). There are no
 * setters and no method sends anything to the worker, so reading the hook
 * can never change the simulation. Field names and units: src/web/README.md.
 */
import type { DemoEndReason, DivergenceReport } from "../sim/prototypeApi.js";

export type HookStatus = "loading" | "ready" | "error";

/** Bounded ring of numbers (oldest dropped first). */
export class Ring {
  private readonly values: number[] = [];
  constructor(private readonly capacity: number) {}
  push(v: number): void {
    this.values.push(v);
    if (this.values.length > this.capacity) this.values.splice(0, this.values.length - this.capacity);
  }
  snapshot(): readonly number[] {
    return Object.freeze(this.values.slice());
  }
  clear(): void {
    this.values.length = 0;
  }
}

/** Mutable state owned by main.ts; the hook only reads it. */
export class HookState {
  status: HookStatus = "loading";
  error: string | null = null;
  eePosition: [number, number, number] = [0, 0, 0];
  blockPosition: [number, number, number] = [0, 0, 0];
  targetPosition: [number, number, number] = [0, 0, 0];
  commandedTarget: [number, number] = [0, 0];
  gripperClosed = false;
  tick = 0;
  demoCount = 0;
  recording = false;
  lastEndReason: DemoEndReason | null = null;
  inputSeq = 0;
  appliedSeq = 0;
  renderedSeq = 0;
  framesRendered = 0;
  droppedTicks = 0;
  divergenceReport: DivergenceReport | null = null;
  loadTimings: Readonly<Record<string, number>> = {};
  alreadyInflated: readonly string[] = [];
  webglRenderer = "";
  softwareRendering = false;
  readonly frameIntervalsMs = new Ring(4096);
  readonly latencyMs = new Ring(4096);
  readonly inputToPoseMs = new Ring(4096);
  readonly inputDispatchMs = new Ring(4096);
  readonly workerTickUs = new Ring(4096);
  worldToClient: (x: number, y: number, z: number) => [number, number] = () => [Number.NaN, Number.NaN];
}

export function installHook(state: HookState): void {
  const hook = Object.freeze({
    get status(): HookStatus {
      return state.status;
    },
    get error(): string | null {
      return state.error;
    },
    get eePosition(): readonly number[] {
      return Object.freeze(state.eePosition.slice());
    },
    get blockPosition(): readonly number[] {
      return Object.freeze(state.blockPosition.slice());
    },
    get targetPosition(): readonly number[] {
      return Object.freeze(state.targetPosition.slice());
    },
    get commandedTarget(): readonly number[] {
      return Object.freeze(state.commandedTarget.slice());
    },
    get gripperClosed(): boolean {
      return state.gripperClosed;
    },
    get tick(): number {
      return state.tick;
    },
    get demoCount(): number {
      return state.demoCount;
    },
    get recording(): boolean {
      return state.recording;
    },
    get lastEndReason(): DemoEndReason | null {
      return state.lastEndReason;
    },
    get inputSeq(): number {
      return state.inputSeq;
    },
    get appliedSeq(): number {
      return state.appliedSeq;
    },
    get renderedSeq(): number {
      return state.renderedSeq;
    },
    get framesRendered(): number {
      return state.framesRendered;
    },
    get droppedTicks(): number {
      return state.droppedTicks;
    },
    get divergenceReport(): DivergenceReport | null {
      return state.divergenceReport === null ? null : (JSON.parse(JSON.stringify(state.divergenceReport)) as DivergenceReport);
    },
    get loadTimings(): Readonly<Record<string, number>> {
      return Object.freeze({ ...state.loadTimings });
    },
    get alreadyInflated(): readonly string[] {
      return Object.freeze(state.alreadyInflated.slice());
    },
    get webglRenderer(): string {
      return state.webglRenderer;
    },
    get softwareRendering(): boolean {
      return state.softwareRendering;
    },
    get frameStats(): { readonly intervalsMs: readonly number[] } {
      return Object.freeze({ intervalsMs: state.frameIntervalsMs.snapshot() });
    },
    get latencyMs(): readonly number[] {
      return state.latencyMs.snapshot();
    },
    get inputToPoseMs(): readonly number[] {
      return state.inputToPoseMs.snapshot();
    },
    get inputDispatchMs(): readonly number[] {
      return state.inputDispatchMs.snapshot();
    },
    get workerTickUs(): readonly number[] {
      return state.workerTickUs.snapshot();
    },
    /** Pure camera projection (CSS px); sends nothing to the worker. */
    worldToClient(x: number, y: number, z: number): readonly number[] {
      return Object.freeze(state.worldToClient(x, y, z));
    },
  });
  Object.defineProperty(window, "__fiveDemos", { value: hook, writable: false, configurable: false, enumerable: false });
}
