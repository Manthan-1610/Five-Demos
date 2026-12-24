/** Main-thread handle of one self-check worker: one request at a time, with a timeout. */
import type { CallName, Calls, Reply, Request } from "./protocol.js";
import type { GoldenResult } from "./report.js";

/** Longest wait for one reply; "golden" messages restart it. Generous, for slow machines. */
const CALL_TIMEOUT_MS = 180_000;
const START_TIMEOUT_MS = 60_000;

interface Waiting {
  resolve(value: unknown): void;
  reject(err: Error): void;
  restartTimer(): void;
}

export class Remote {
  /** Every worker that has not been terminated. */
  private static readonly live = new Set<Remote>();

  /** new Worker() to its first message, ms. */
  startMs = 0;
  /** The worker reported that it runs in a WorkerGlobalScope. */
  inWorker = false;
  onGolden: ((g: GoldenResult) => void) | null = null;
  private readonly worker: Worker;
  private waiting: Waiting | null = null;
  private failure: Error | null = null;

  private constructor() {
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (ev: MessageEvent<Reply>) => this.receive(ev.data);
    this.worker.onerror = (ev) => {
      ev.preventDefault();
      this.fail(new Error(`worker error: ${ev.message || "the worker script failed to load or start"}`));
    };
    this.worker.onmessageerror = () => this.fail(new Error("worker error: a message could not be read"));
    Remote.live.add(this);
  }

  /** Starts a worker and waits until its modules are loaded. */
  static async start(): Promise<Remote> {
    const t0 = performance.now();
    const remote = new Remote();
    await remote.wait(START_TIMEOUT_MS, "worker start", () => undefined);
    remote.startMs = performance.now() - t0;
    return remote;
  }

  static terminateAll(): void {
    for (const r of Remote.live) r.terminate();
  }

  call<K extends CallName>(call: K, args: Calls[K][0]): Promise<Calls[K][1]> {
    return this.wait(CALL_TIMEOUT_MS, `worker call "${call}"`, () => this.worker.postMessage({ call, args } as Request)) as Promise<Calls[K][1]>;
  }

  terminate(): void {
    Remote.live.delete(this);
    this.worker.terminate();
    this.fail(new Error("the worker was terminated"));
  }

  private wait(timeoutMs: number, what: string, send: () => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.failure !== null) return reject(this.failure);
      if (this.waiting !== null) return reject(new Error(`${what}: the worker is still busy`));
      let timer: ReturnType<typeof setTimeout>;
      const restartTimer = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => this.fail(new Error(`${what}: no answer within ${timeoutMs / 1000} s`)), timeoutMs);
      };
      const settle = (): void => {
        clearTimeout(timer);
        this.waiting = null;
      };
      this.waiting = {
        resolve: (v) => (settle(), resolve(v)),
        reject: (e) => (settle(), reject(e)),
        restartTimer,
      };
      restartTimer();
      send();
    });
  }

  private fail(err: Error): void {
    this.failure ??= err;
    this.waiting?.reject(err);
  }

  private receive(msg: Reply): void {
    switch (msg.type) {
      case "hello":
        this.inWorker = msg.inWorker;
        this.waiting?.resolve(undefined);
        return;
      case "golden":
        this.waiting?.restartTimer();
        this.onGolden?.(msg.result);
        return;
      case "reply":
        this.waiting?.resolve(msg.value);
        return;
      case "error":
        this.waiting?.reject(new Error(msg.message));
        return;
    }
  }
}

/** Starts a worker, runs body and always terminates the worker. */
export async function withWorker<T>(body: (r: Remote) => Promise<T>): Promise<T> {
  const r = await Remote.start();
  try {
    return await body(r);
  } finally {
    r.terminate();
  }
}
