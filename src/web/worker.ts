/**
 * Simulation worker (module worker): MuJoCo + IK + recording + replay.
 *
 * Pacing (the fixed timestep is the requirement): real time only decides HOW
 * MANY 50 Hz control ticks to run. On every wake (a WAKE_MS timer) the
 * elapsed wall time is added to an accumulator and floor(acc / TICK_MS)
 * ticks run through session.advance(n). At most MAX_CATCHUP_TICKS run per
 * wake; any further backlog is dropped (the simulation slows down; the step
 * size never changes). Inputs only store values in the session; the session
 * samples them at tick boundaries, so how ticks are chunked into advance()
 * calls never changes the result.
 *
 * This file may use the clock and postMessage; src/sim may not.
 */
import { MAX_CATCHUP_TICKS, TICK_MS, WAKE_MS } from "./protocol.js";
import type { MainToWorker, MeshPayload, PoseMessage, StatusMessage, WorkerToMain, DemoCommand } from "./protocol.js";
import { fetchSceneFiles } from "./gzip.js";
import { SHIPPED_PATHS, createPrototypeSession, loadMujoco, loadPrototypeScene } from "./simApi.js";
import type { PrototypeSession } from "./simApi.js";

interface WorkerScope {
  postMessage(message: WorkerToMain, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<MainToWorker>) => void) | null;
}
const scope = self as unknown as WorkerScope;

let session: PrototypeSession | null = null;
let poseLength = 0;
let acc = 0;
let last = 0;
/** Highest input seq received from main. */
let receivedSeq = 0;
/** Highest input seq whose effect has been applied at a tick boundary. */
let appliedSeq = 0;
let droppedTicks = 0;
let lastDemoCount = 0;
let lastRecording = false;
let stopped = false;

function post(msg: WorkerToMain, transfer?: Transferable[]): void {
  if (transfer === undefined) scope.postMessage(msg);
  else scope.postMessage(msg, transfer);
}

function fail(err: unknown): void {
  stopped = true;
  const message = err instanceof Error ? err.message : String(err);
  post({ type: "error", message });
}

function triple(a: ArrayLike<number>): [number, number, number] {
  return [a[0]!, a[1]!, a[2]!];
}

function postPose(s: PrototypeSession, ticks: number, tickUs: number | null): void {
  const poses = new Float32Array(poseLength);
  s.scene.writeGeomPoses(poses);
  const target = s.commandedTarget();
  const msg: PoseMessage = {
    type: "pose",
    poses,
    eePosition: triple(s.scene.eePosition()),
    blockPosition: triple(s.scene.blockPosition()),
    commandedTarget: [target[0]!, target[1]!],
    gripperClosed: s.scene.gripperClosed(),
    tick: s.tickCount,
    demoCount: s.demoCount,
    recording: s.recording,
    lastEndReason: s.lastEndReason,
    appliedSeq,
    ticks,
    tickUs,
    droppedTicks,
  };
  post(msg, [poses.buffer]);
}

function postStatus(s: PrototypeSession, cmd: DemoCommand | "auto", seq: number, extra: Partial<StatusMessage>): void {
  lastDemoCount = s.demoCount;
  lastRecording = s.recording;
  const msg: StatusMessage = {
    type: "status",
    cmd,
    seq,
    demoCount: s.demoCount,
    recording: s.recording,
    lastEndReason: s.lastEndReason,
    report: s.divergenceReport(),
    ...extra,
  };
  post(msg);
}

function wake(): void {
  if (stopped || session === null) return;
  const s = session;
  try {
    const now = performance.now();
    acc += now - last;
    last = now;
    let n = Math.floor(acc / TICK_MS);
    if (n > MAX_CATCHUP_TICKS) {
      droppedTicks += n - MAX_CATCHUP_TICKS;
      n = MAX_CATCHUP_TICKS;
      acc = acc % TICK_MS; // drop the backlog, keep the phase
    } else {
      acc -= n * TICK_MS;
    }
    if (n > 0) {
      const seq = receivedSeq; // every input received so far is sampled at the first tick below
      const t0 = performance.now();
      s.advance(n);
      const t1 = performance.now();
      appliedSeq = seq;
      postPose(s, n, ((t1 - t0) * 1000) / n);
      if (s.demoCount !== lastDemoCount || s.recording !== lastRecording) postStatus(s, "auto", appliedSeq, {});
    }
  } catch (err) {
    fail(err);
    return;
  }
  setTimeout(wake, WAKE_MS);
}

function handleDemo(s: PrototypeSession, cmd: DemoCommand, seq: number, text: string | undefined): void {
  switch (cmd) {
    case "start":
      s.startDemo();
      appliedSeq = receivedSeq;
      postPose(s, 0, null);
      postStatus(s, cmd, seq, {});
      return;
    case "finish":
      postStatus(s, cmd, seq, { ok: s.finishDemo() });
      return;
    case "undo": {
      const discards = s.recording;
      const ok = s.undoDemo();
      if (discards) {
        // The scene was reset, as for "start": show it without waiting for the next tick.
        appliedSeq = receivedSeq;
        postPose(s, 0, null);
      }
      postStatus(s, cmd, seq, { ok });
      return;
    }
    case "export":
      postStatus(s, cmd, seq, { exportText: s.exportDemos() });
      return;
    case "import": {
      const importResult = s.importDemos(typeof text === "string" ? text : "");
      postPose(s, 0, null);
      postStatus(s, cmd, seq, { importResult });
      return;
    }
  }
}

async function init(baseUrl: string): Promise<void> {
  const t0 = performance.now();
  const fetched = await fetchSceneFiles(baseUrl, SHIPPED_PATHS);
  const t1 = performance.now();
  const mj = await loadMujoco();
  const t2 = performance.now();
  const scene = loadPrototypeScene(mj, fetched.files);
  const s = createPrototypeSession(scene);
  const t3 = performance.now();
  poseLength = 12 * scene.ngeom;

  const geoms = scene.visualGeoms();
  const meshIds = new Set<number>();
  for (const g of geoms) if (g.type === 7 && g.meshId >= 0 && g.group < 3) meshIds.add(g.meshId);
  const meshes: MeshPayload[] = [];
  const transfer: Transferable[] = [];
  for (const meshId of Array.from(meshIds).sort((a, b) => a - b)) {
    const m = scene.meshGeometry(meshId);
    meshes.push({ meshId, vertices: m.vertices, faces: m.faces });
    transfer.push(m.vertices.buffer, m.faces.buffer);
  }
  post(
    {
      type: "ready",
      ngeom: scene.ngeom,
      geoms,
      meshes,
      targetPosition: triple(scene.targetPosition()),
      timings: { fetchMs: t1 - t0, mujocoMs: t2 - t1, sceneMs: t3 - t2 },
      sceneBytes: fetched.receivedBytes,
      alreadyInflated: fetched.alreadyInflated,
    },
    transfer,
  );
  session = s;
  lastDemoCount = s.demoCount;
  lastRecording = s.recording;
  postPose(s, 0, null);
  postStatus(s, "auto", 0, {});
  last = performance.now();
  acc = 0;
  setTimeout(wake, WAKE_MS);
}

scope.onmessage = (ev: MessageEvent<MainToWorker>) => {
  const msg = ev.data;
  if (msg.type === "init") {
    if (session === null && !stopped) init(msg.baseUrl).catch(fail);
    return;
  }
  const s = session;
  if (s === null || stopped) return; // inputs before ready are ignored (the UI is disabled until ready)
  if (msg.seq > receivedSeq) receivedSeq = msg.seq;
  try {
    switch (msg.type) {
      case "cursor":
        s.setCursorTarget(msg.x, msg.y);
        return;
      case "keys":
        s.setKeys(msg.mask);
        return;
      case "toggle":
        s.toggleGripper();
        return;
      case "demo":
        handleDemo(s, msg.cmd, msg.seq, msg.text);
        return;
    }
  } catch (err) {
    fail(err);
  }
};
