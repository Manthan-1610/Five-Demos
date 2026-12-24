/**
 * The real page (index.html) in a same-origin iframe, read through its
 * window.__fiveDemos hook: load time and frame rate of the real scene through
 * the real code path.
 */
import { NotRun } from "./notRun.js";
import { classifyRenderer, frameLabel, statsOf, FRAME_MEDIAN_LIMIT_MS, FRAME_SLOW_MS, FRAME_SLOW_SHARE_LIMIT, type FramesData } from "./report.js";

/** iframe size in CSS px. The page's own side panel and control strip take part of it; the report gives the canvas pixels. */
export const FRAME_WIDTH = 1200;
export const FRAME_HEIGHT = 640;
const READY_TIMEOUT_MS = 120_000;
const WARMUP_MS = 2_000;
const MEASURE_MS = 6_000;
/** No new frame for this long counts as "requestAnimationFrame stopped". */
const STALL_MS = 3_000;

/**
 * Scripted cursor path: an ellipse on the table inside the reach region
 * (radius from the pan axis stays within 0.18..0.24 m), one lap per PATH_LAP_MS,
 * well below the arm's speed limit. TABLE_Z is the table top.
 */
const PATH = { x: 0.2488, y: 0, rx: 0.03, ry: 0.06 } as const;
const PATH_LAP_MS = 4_000;
const TABLE_Z = 0.05;
/** The end effector must cover at least this much of the path's 0.12 m width while measuring. */
const MIN_ARM_TRAVEL_M = 0.05;

/** The fields of window.__fiveDemos used here (src/web/hook.ts). */
interface PageHook {
  readonly status: "loading" | "ready" | "error";
  readonly error: string | null;
  readonly eePosition: readonly number[];
  readonly framesRendered: number;
  readonly frameStats: { readonly intervalsMs: readonly number[] };
  readonly loadTimings: Readonly<Record<string, number>>;
  readonly alreadyInflated: readonly string[];
  readonly webglRenderer: string;
  worldToClient(x: number, y: number, z: number): readonly number[];
}
type PageWindow = Window & typeof globalThis & { readonly __fiveDemos?: PageHook };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class LivePage {
  private constructor(
    private readonly iframe: HTMLIFrameElement,
    /** iframe navigation start to status "ready", ms. */
    readonly toReadyMs: number,
  ) {}

  static async open(parent: HTMLElement): Promise<LivePage> {
    const iframe = document.createElement("iframe");
    iframe.title = "Five Demos page under test";
    iframe.width = String(FRAME_WIDTH);
    iframe.height = String(FRAME_HEIGHT);
    const t0 = performance.now();
    iframe.src = new URL("index.html", document.baseURI).href;
    parent.replaceChildren(iframe);
    for (;;) {
      const hook = (iframe.contentWindow as PageWindow | null)?.__fiveDemos;
      const now = performance.now();
      if (hook?.status === "ready") return new LivePage(iframe, now - t0);
      if (hook?.status === "error") throw new Error(`index.html: ${hook.error}`);
      if (now - t0 > READY_TIMEOUT_MS) throw new Error(`index.html was not ready within ${READY_TIMEOUT_MS / 1000} s`);
      if (!iframe.isConnected) throw new Error("the page under test was removed");
      await sleep(4);
    }
  }

  get window(): PageWindow {
    return this.iframe.contentWindow as PageWindow;
  }

  get hook(): PageHook {
    return this.window.__fiveDemos!;
  }

  close(): void {
    this.iframe.remove();
  }

  /** Frame intervals of the page while the arm follows the scripted path. */
  async measureFrames(): Promise<FramesData> {
    const { hook, window: win } = this;
    const canvas = win.document.querySelector<HTMLCanvasElement>('canvas[data-testid="scene"]');
    if (canvas === null) throw new Error("index.html has no scene canvas");
    this.iframe.scrollIntoView({ block: "center" });

    let hidden = document.hidden;
    const onVisibility = (): void => {
      if (document.hidden) hidden = true;
    };
    document.addEventListener("visibilitychange", onVisibility);
    let steering = true;
    const pathStart = performance.now();
    const steer = (): void => {
      if (!steering) return;
      const angle = (2 * Math.PI * (performance.now() - pathStart)) / PATH_LAP_MS;
      const [clientX, clientY] = hook.worldToClient(PATH.x + PATH.rx * Math.cos(angle), PATH.y + PATH.ry * Math.sin(angle), TABLE_Z);
      canvas.dispatchEvent(new win.PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "mouse", clientX: clientX!, clientY: clientY! }));
      win.requestAnimationFrame(steer);
    };
    win.requestAnimationFrame(steer);

    try {
      /** Waits, and gives up when the tab is hidden or frames stop. */
      const watch = async (ms: number, onPoll: () => void): Promise<void> => {
        const end = performance.now() + ms;
        let frames = hook.framesRendered;
        let lastFrame = performance.now();
        while (performance.now() < end) {
          await sleep(50);
          onPoll();
          if (hidden) throw new NotRun("the tab was hidden during the measurement");
          if (hook.status === "error") throw new Error(`index.html: ${hook.error}`);
          if (hook.framesRendered !== frames) {
            frames = hook.framesRendered;
            lastFrame = performance.now();
          } else if (performance.now() - lastFrame > STALL_MS) throw new NotRun(`requestAnimationFrame stopped for more than ${STALL_MS / 1000} s`);
        }
      };
      await watch(WARMUP_MS, () => undefined);
      const startFrames = hook.framesRendered;
      const start = performance.now();
      let minY = Infinity;
      let maxY = -Infinity;
      await watch(MEASURE_MS, () => {
        const y = hook.eePosition[1]!;
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      });
      const n = hook.framesRendered - startFrames;
      const durationMs = performance.now() - start;
      if (maxY - minY < MIN_ARM_TRAVEL_M) throw new NotRun(`the arm did not follow the scripted path (moved ${(maxY - minY).toFixed(3)} m)`);
      const intervals = hook.frameStats.intervalsMs.slice(-n);
      if (n < 2) throw new NotRun("fewer than 2 frames were drawn");

      const stats = statsOf(intervals);
      const shareOver25ms = intervals.filter((ms) => ms > FRAME_SLOW_MS).length / intervals.length;
      const criteriaMet = stats.median <= FRAME_MEDIAN_LIMIT_MS && shareOver25ms <= FRAME_SLOW_SHARE_LIMIT;
      const renderer = hook.webglRenderer;
      const rendererKind = classifyRenderer(renderer);
      const automated = navigator.webdriver === true;
      return {
        renderer,
        rendererKind,
        durationMs,
        intervalsMs: stats,
        shareOver25ms,
        canvasWidthPx: canvas.width,
        canvasHeightPx: canvas.height,
        devicePixelRatio: win.devicePixelRatio,
        automated,
        criteriaMet,
        label: frameLabel(rendererKind, automated, criteriaMet),
      };
    } finally {
      steering = false;
      document.removeEventListener("visibilitychange", onVisibility);
    }
  }
}
