/**
 * Starts `npm run preview` (vite preview, port 4173, strictPort) as a child
 * process and stops its whole process tree (taskkill /T /F on Windows; a
 * process-group kill elsewhere).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export const PREVIEW_PORT = 4173;
export const PREVIEW_URL = `http://localhost:${PREVIEW_PORT}/`;

async function responds(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

export interface PreviewServer {
  readonly url: string;
  stop(): void;
}

export async function startPreview(cwd: string, timeoutMs = 30_000): Promise<PreviewServer> {
  if (await responds(PREVIEW_URL)) {
    throw new Error(`something already answers on ${PREVIEW_URL}; stop it first so the bench measures this build.`);
  }
  const win = process.platform === "win32";
  const child: ChildProcess = spawn("npm", ["run", "preview"], {
    cwd,
    shell: win,
    detached: !win,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  let stopped = false;
  const stop = (): void => {
    if (stopped || child.pid === undefined) return;
    stopped = true;
    if (win) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  };
  process.once("exit", stop);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`npm run preview exited with code ${child.exitCode}:\n${output}`);
    }
    if (await responds(PREVIEW_URL)) return { url: PREVIEW_URL, stop };
    await new Promise((r) => setTimeout(r, 250));
  }
  stop();
  throw new Error(`npm run preview did not answer on ${PREVIEW_URL} within ${timeoutMs} ms:\n${output}`);
}

/**
 * The preview server under the literal loopback address it listens on. The
 * name "localhost" stands for ::1 and 127.0.0.1; a browser that tries the
 * wrong one first waits for the refused connection (about 2 s in Firefox on
 * Windows), which would count as page load time.
 */
export async function literalPreviewUrl(): Promise<string> {
  for (const host of ["[::1]", "127.0.0.1"]) {
    const url = `http://${host}:${PREVIEW_PORT}/`;
    if (await responds(url)) return url;
  }
  throw new Error(`the preview server answers on neither [::1] nor 127.0.0.1, port ${PREVIEW_PORT}`);
}
