/**
 * Main thread of the mouse-control prototype: renders with Three.js and
 * handles input only. MuJoCo, IK, recording and replay run in the module
 * worker (worker.ts). See src/web/README.md.
 */
import { MAX_DEMO_FILE_BYTES } from "../sim/prototypeApi.js";
import type { MainToWorker, PoseMessage, ReadyMessage, StatusMessage, WorkerToMain, DemoCommand } from "./protocol.js";
import { HookState, installHook } from "./hook.js";
import { attachInput } from "./input.js";
import { SceneView } from "./renderer.js";

/** File name of an exported demo file. */
export const EXPORT_FILE_NAME = "five-demos.demos.json";
/** Inputs waiting for their first rendered pose (oldest dropped beyond this). */
const MAX_PENDING_INPUTS = 512;
/** The two labels of the Undo button: not recording, recording. */
const UNDO_LABEL = "Undo last demo";
const DISCARD_LABEL = "Discard this recording";
/** After a discard click, Undo clicks are ignored until none has come for this long. */
const DISCARD_GUARD_MS = 500;

function byTestId<T extends HTMLElement>(id: string): T {
  const el = document.querySelector<T>(`[data-testid="${id}"]`);
  if (el === null) throw new Error(`index.html is missing [data-testid="${id}"]`);
  return el;
}

const canvas = byTestId<HTMLCanvasElement>("scene");
const statusLine = byTestId<HTMLElement>("status");
const reportPre = byTestId<HTMLPreElement>("divergence-report");
const importError = byTestId<HTMLElement>("demo-import-error");
const importFile = byTestId<HTMLInputElement>("demo-import-file");
const buttons: Record<string, HTMLButtonElement> = {
  start: byTestId("demo-start"),
  finish: byTestId("demo-finish"),
  undo: byTestId("demo-undo"),
  export: byTestId("demo-export"),
  import: byTestId("demo-import"),
};

const state = new HookState();
installHook(state);

let view: SceneView | null = null;
let latestPose: PoseMessage | null = null;
let poseDirty = false;
let seq = 0;
const pending: { seq: number; t0: number; poseSeen: boolean }[] = [];

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });

function send(msg: MainToWorker): void {
  worker.postMessage(msg);
}

function nextSeq(t0: number): number {
  seq += 1;
  state.inputSeq = seq;
  pending.push({ seq, t0, poseSeen: false });
  if (pending.length > MAX_PENDING_INPUTS) pending.splice(0, pending.length - MAX_PENDING_INPUTS);
  return seq;
}

/**
 * The only place that sets the buttons' disabled state and the Undo label.
 * Called on every status and pose, so they also follow a demo that ends by
 * itself, and nothing enables them while loading or after an error.
 */
function updateButtons(): void {
  const ready = state.status === "ready";
  for (const [name, b] of Object.entries(buttons)) b.disabled = !ready || (name === "start" && state.recording);
  const undo = buttons["undo"]!;
  const label = state.recording ? DISCARD_LABEL : UNDO_LABEL;
  if (undo.textContent !== label) undo.textContent = label;
}

function setStatus(): void {
  updateButtons();
  if (state.status === "error") {
    statusLine.textContent = `Error: ${state.error ?? "unknown"}`;
    return;
  }
  if (state.status === "loading") {
    statusLine.textContent = "Loading MuJoCo and the SO-101 scene...";
    return;
  }
  const rec = state.recording ? `recording demo (tick ${state.tick})` : "not recording";
  const end = state.lastEndReason === null ? "" : `; last demo ended: ${state.lastEndReason}`;
  const grip = state.gripperClosed ? "closed" : "open";
  statusLine.textContent = `Ready. ${rec}; demos: ${state.demoCount}; gripper ${grip}${end}.`;
}

function fail(message: string): void {
  state.status = "error";
  state.error = message;
  setStatus();
}

function onReady(msg: ReadyMessage): void {
  try {
    view = new SceneView(canvas, msg);
  } catch (err) {
    fail(`renderer: ${(err as Error).message}`);
    return;
  }
  const v = view;
  state.targetPosition = [msg.targetPosition[0], msg.targetPosition[1], msg.targetPosition[2]];
  state.loadTimings = msg.timings;
  state.alreadyInflated = msg.alreadyInflated;
  state.worldToClient = (x, y, z) => v.worldToClient(x, y, z);
  state.webglRenderer = v.webglRenderer;
  state.softwareRendering = v.software;
  attachInput(canvas, (cx, cy) => v.rayToTable(cx, cy), {
    cursor: (x, y, t0) => send({ type: "cursor", seq: nextSeq(t0), x, y }),
    keys: (mask, t0) => send({ type: "keys", seq: nextSeq(t0), mask }),
    toggle: (t0) => send({ type: "toggle", seq: nextSeq(t0) }),
    dispatchDelay: (ms) => state.inputDispatchMs.push(ms),
  });
  window.addEventListener("resize", () => v.resize());
}

function onPose(msg: PoseMessage): void {
  const now = performance.now();
  for (const p of pending) {
    if (p.seq > msg.appliedSeq) break;
    if (!p.poseSeen) {
      p.poseSeen = true;
      state.inputToPoseMs.push(now - p.t0);
    }
  }
  latestPose = msg;
  poseDirty = true;
  state.eePosition = [msg.eePosition[0], msg.eePosition[1], msg.eePosition[2]];
  state.blockPosition = [msg.blockPosition[0], msg.blockPosition[1], msg.blockPosition[2]];
  state.commandedTarget = [msg.commandedTarget[0], msg.commandedTarget[1]];
  state.gripperClosed = msg.gripperClosed;
  state.tick = msg.tick;
  state.demoCount = msg.demoCount;
  state.recording = msg.recording;
  state.lastEndReason = msg.lastEndReason;
  state.appliedSeq = msg.appliedSeq;
  state.droppedTicks = msg.droppedTicks;
  if (msg.tickUs !== null) state.workerTickUs.push(msg.tickUs);
  updateButtons();
}

function download(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = EXPORT_FILE_NAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function onStatus(msg: StatusMessage): void {
  state.demoCount = msg.demoCount;
  state.recording = msg.recording;
  state.lastEndReason = msg.lastEndReason;
  state.divergenceReport = msg.report;
  reportPre.textContent = JSON.stringify(msg.report, null, 2);
  if (msg.exportText !== undefined) download(msg.exportText);
  if (msg.importResult !== undefined) {
    importError.textContent = msg.importResult.ok
      ? `Imported ${msg.importResult.count} demo(s).`
      : `Import failed: ${msg.importResult.error}`;
    importError.dataset["ok"] = msg.importResult.ok ? "true" : "false";
  }
  setStatus();
}

worker.onmessage = (ev: MessageEvent<WorkerToMain>) => {
  const msg = ev.data;
  switch (msg.type) {
    case "ready":
      onReady(msg);
      return;
    case "pose":
      onPose(msg);
      return;
    case "status":
      onStatus(msg);
      return;
    case "error":
      fail(`worker: ${msg.message}`);
      return;
  }
};
worker.onerror = (ev) => {
  fail(`worker failed to start: ${ev.message || "unknown error"}`);
};

function demo(cmd: DemoCommand, text?: string): void {
  const m: MainToWorker =
    text === undefined
      ? { type: "demo", seq: nextSeq(performance.now()), cmd }
      : { type: "demo", seq: nextSeq(performance.now()), cmd, text };
  send(m);
}

/** After a mouse click the keys belong to the scene again. Keyboard activation (detail 0) leaves focus where it is. */
function focusSceneAfterMouse(ev: MouseEvent): void {
  if (ev.detail > 0) canvas.focus({ preventScroll: true });
}

// Pressing the mouse on the strip or its buttons never takes focus from the
// scene. The second press of a double-click on Start needs this: Start is
// disabled by then, and disabled buttons let the press through to the strip
// (pointer-events in index.html). The status text stays selectable.
const strip = document.getElementById("strip")!;
strip.addEventListener("mousedown", (ev) => {
  if (ev.target === strip || ev.target instanceof HTMLButtonElement) ev.preventDefault();
});

/**
 * After a discard click, a further press on Undo must not delete a kept demo.
 * It is ignored if the worker has not applied the discard yet, if it comes
 * within DISCARD_GUARD_MS of the discard, or if it belongs to the same click
 * series (double-click, triple-click). Each ignored press restarts that time,
 * so repeated tapping never reaches a kept demo. Known cost: a deliberate undo
 * within half a second after a discard is ignored too. Start ends the guard, so
 * a new recording can be discarded at once. Quick clicks that began as an undo
 * each remove one demo.
 *
 * A press between Start and the pose that applies it is also ignored:
 * the label still says UNDO_LABEL, and the worker would discard on the first
 * press and delete a kept demo on the second.
 *
 * Race: if a demo ends by itself just before a discard click reaches the
 * worker, that click is an ordinary undo there. It removes the demo that just
 * ended, which is the recording the player meant to discard; earlier demos
 * stay, follow-up clicks are ignored, and the scene is not reset. If the label
 * had already changed to UNDO_LABEL before the first click, it is an ordinary
 * undo; that is accepted.
 */
let seriesDiscards = false; // the current click series began with a discard
let lastDiscard = -Infinity; // timeStamp of the last discard click, or of an ignored press after it
let undoWaitsForSeq = 0; // input seq of the last Start or discard; Undo waits until the worker has applied it

buttons["start"]!.addEventListener("click", () => {
  lastDiscard = -Infinity;
  seriesDiscards = false;
  demo("start");
  undoWaitsForSeq = seq;
  canvas.focus({ preventScroll: true });
});
buttons["finish"]!.addEventListener("click", (ev) => {
  demo("finish");
  focusSceneAfterMouse(ev);
});

buttons["undo"]!.addEventListener("click", (ev) => {
  const followUp =
    state.appliedSeq < undoWaitsForSeq ||
    ev.timeStamp - lastDiscard < DISCARD_GUARD_MS ||
    (ev.detail > 1 && seriesDiscards);
  if (followUp) {
    if (lastDiscard > -Infinity) lastDiscard = ev.timeStamp;
  } else {
    seriesDiscards = state.recording; // what the label said at this click
    demo("undo");
    if (seriesDiscards) {
      lastDiscard = ev.timeStamp;
      undoWaitsForSeq = seq;
      // Also from the keyboard: the button now reads UNDO_LABEL, so a Space meant for the gripper would delete a kept demo.
      canvas.focus({ preventScroll: true });
    }
  }
  focusSceneAfterMouse(ev);
});
// Holding Enter repeats the click with detail 0; only the first one counts, so one long press removes one demo.
buttons["undo"]!.addEventListener("keydown", (ev) => {
  if (ev.repeat && ev.key === "Enter") ev.preventDefault();
});

buttons["export"]!.addEventListener("click", (ev) => {
  demo("export");
  focusSceneAfterMouse(ev);
});
buttons["import"]!.addEventListener("click", (ev) => {
  importFile.click();
  focusSceneAfterMouse(ev);
});
importFile.addEventListener("change", () => {
  const file = importFile.files?.[0];
  importFile.value = "";
  if (file === undefined) return;
  // Untrusted input: refuse an oversized file before reading any of it, so a
  // huge pick cannot stall or crash the tab (parseDemoFile repeats the check
  // on the text inside the worker).
  if (file.size > MAX_DEMO_FILE_BYTES) {
    importError.textContent = `Import failed: file is ${file.size} bytes, more than the limit of ${MAX_DEMO_FILE_BYTES}.`;
    importError.dataset["ok"] = "false";
    return;
  }
  file.text().then(
    (text) => demo("import", text),
    (err: unknown) => {
      importError.textContent = `Import failed: could not read the file (${String(err)}).`;
      importError.dataset["ok"] = "false";
    },
  );
});

let lastFrame: number | null = null;

function frame(t: number): void {
  if (lastFrame !== null) state.frameIntervalsMs.push(t - lastFrame);
  lastFrame = t;
  const v = view;
  if (v !== null) {
    const pose = latestPose;
    const fresh = poseDirty && pose !== null;
    if (fresh) {
      v.applyPoses(pose.poses);
      v.setCommandedTarget(pose.commandedTarget[0], pose.commandedTarget[1]);
      poseDirty = false;
    }
    v.render();
    state.framesRendered += 1;
    if (fresh) {
      const drawn = performance.now();
      state.renderedSeq = pose.appliedSeq;
      let k = 0;
      while (k < pending.length && pending[k]!.seq <= pose.appliedSeq) {
        state.latencyMs.push(drawn - pending[k]!.t0);
        k++;
      }
      if (k > 0) pending.splice(0, k);
      if (state.status === "loading") state.status = "ready";
      setStatus();
    }
  }
  requestAnimationFrame(frame);
}

// Fit the Undo button to its longer label, so Export and Import never move when the label changes.
buttons["undo"]!.textContent = DISCARD_LABEL;
buttons["undo"]!.style.minWidth = `${buttons["undo"]!.getBoundingClientRect().width}px`;
setStatus();
send({ type: "init", baseUrl: document.baseURI });
requestAnimationFrame(frame);
