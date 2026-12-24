/**
 * Messages between the main thread (render + input) and the simulation
 * worker (MuJoCo + IK + recording). See src/web/README.md.
 *
 * Every main -> worker input carries an increasing input sequence number
 * `seq`. The worker reports the highest seq whose effect has been applied
 * at a tick boundary (`appliedSeq`), so the main thread can measure
 * input-to-motion latency.
 */
import type { DemoEndReason, DivergenceReport, ImportResult, VisualGeom } from "../sim/prototypeApi.js";

/** Wall-clock length of one 50 Hz control tick (1000 / CONTROL_HZ). */
export const TICK_MS = 20;
/**
 * Most control ticks the worker runs per wake. If it has fallen further
 * behind (tab in background, long GC, slow machine), the excess time is
 * DROPPED: the simulation slows down rather than changing its step size or
 * bursting through many ticks at once. 5 ticks = 100 ms of simulated time.
 */
export const MAX_CATCHUP_TICKS = 5;
/** Worker wake period (setTimeout). Shorter than a tick so ticks start within ~4 ms of being due. */
export const WAKE_MS = 4;

export type DemoCommand = "start" | "finish" | "undo" | "export" | "import";

export type MainToWorker =
  | { readonly type: "init"; readonly baseUrl: string }
  | { readonly type: "cursor"; readonly seq: number; readonly x: number; readonly y: number }
  | { readonly type: "keys"; readonly seq: number; readonly mask: number }
  | { readonly type: "toggle"; readonly seq: number }
  | { readonly type: "demo"; readonly seq: number; readonly cmd: DemoCommand; readonly text?: string };

export interface MeshPayload {
  readonly meshId: number;
  readonly vertices: Float32Array;
  readonly faces: Uint32Array;
}

export interface ReadyMessage {
  readonly type: "ready";
  readonly ngeom: number;
  readonly geoms: readonly VisualGeom[];
  /** One entry per mesh used by a geom (transferred). */
  readonly meshes: readonly MeshPayload[];
  readonly targetPosition: readonly [number, number, number];
  /** Load timings in ms, measured in the worker. */
  readonly timings: { readonly fetchMs: number; readonly mujocoMs: number; readonly sceneMs: number };
  /** Bytes received for the 19 scene files. */
  readonly sceneBytes: number;
  /** .gz paths whose body arrived already inflated by the browser. */
  readonly alreadyInflated: readonly string[];
}

export interface PoseMessage {
  readonly type: "pose";
  /** 12 floats per geom: xpos (3) then row-major xmat (9). Transferred. */
  readonly poses: Float32Array;
  readonly eePosition: readonly [number, number, number];
  readonly blockPosition: readonly [number, number, number];
  readonly commandedTarget: readonly [number, number];
  readonly gripperClosed: boolean;
  readonly tick: number;
  readonly demoCount: number;
  readonly recording: boolean;
  readonly lastEndReason: DemoEndReason | null;
  /** Highest input seq whose effect is in this pose. */
  readonly appliedSeq: number;
  /** Ticks run in this wake (0 after a demo command that reset the scene). */
  readonly ticks: number;
  /** Mean worker cost per tick in this wake, microseconds, measured around session.advance(); null when ticks is 0. */
  readonly tickUs: number | null;
  /** Total ticks dropped by the catch-up cap since start. */
  readonly droppedTicks: number;
}

export interface StatusMessage {
  readonly type: "status";
  readonly cmd: DemoCommand | "auto";
  readonly seq: number;
  readonly demoCount: number;
  readonly recording: boolean;
  readonly lastEndReason: DemoEndReason | null;
  readonly report: DivergenceReport;
  /** Result of finish / undo. */
  readonly ok?: boolean;
  /** exportDemos() text, for cmd "export". */
  readonly exportText?: string;
  /** importDemos() result, for cmd "import". */
  readonly importResult?: ImportResult;
}

export interface ErrorMessage {
  readonly type: "error";
  readonly message: string;
}

export type WorkerToMain = ReadyMessage | PoseMessage | StatusMessage | ErrorMessage;
