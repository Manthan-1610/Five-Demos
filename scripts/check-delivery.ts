/**
 * `npm run check:delivery -- <url> [--dist <dir>]` (run after `npm run build`):
 * what a host really sends for the main page's first load.
 *
 * Takes the first-load file list from the local dist/.vite/manifest.json (the
 * same function as size:web), requests each file below <url> with
 * "Accept-Encoding: gzip" and counts the raw body bytes. It uses node:http /
 * node:https because fetch() decompresses and hides the wire size. Response
 * headers are not counted.
 *
 * Redirects are never followed: a 3xx answer is reported with its Location
 * and counts as a failure. A script, wasm or scene file answered with an HTML
 * page counts as missing, because some hosts (vite preview too) answer
 * unknown paths with index.html and status 200.
 *
 * Exit 1: over 5,000,000 B, or a file is missing or not 200. Exit 2: bad
 * arguments, or no build in dist/. A host that does not gzip mujoco.wasm sends
 * more than the budget. `npm run preview` does gzip it.
 */
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { firstLoadFromManifest, type ManifestChunk } from "../bench/web/firstLoad.js";
import { PROTOTYPE_SHIPPED_PATHS } from "../src/sim/prototypeApi.js";

export const DELIVERY_BUDGET_BYTES = 5_000_000;
const TIMEOUT_MS = 30_000;

export interface DeliveryRow {
  readonly path: string;
  /** HTTP status; null when the request itself failed. */
  readonly status: number | null;
  readonly contentEncoding: string | null;
  readonly contentType: string | null;
  /** Body bytes as sent, before any decompression. */
  readonly wireBytes: number;
  /** Why this file is not delivered; null when it is. */
  readonly problem: string | null;
}

export interface DeliveryResult {
  readonly baseUrl: string;
  readonly rows: readonly DeliveryRow[];
  readonly totalWireBytes: number;
  readonly budgetBytes: number;
  /** Empty when every file arrived and the total is within budget. */
  readonly problems: readonly string[];
}

/** The site folder of a page URL, ending in "/". Throws on anything but http(s). */
export function siteBase(url: string): URL {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`not an http(s) URL: ${url}`);
  u.search = "";
  u.hash = "";
  if (/\.html?$/i.test(u.pathname)) u.pathname = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
  else if (!u.pathname.endsWith("/")) u.pathname += "/";
  return u;
}

function requestFile(base: URL, path: string): Promise<DeliveryRow> {
  const url = new URL(path, base);
  const get = url.protocol === "https:" ? https.get : http.get;
  return new Promise((done) => {
    const failed = (problem: string): void =>
      done({ path, status: null, contentEncoding: null, contentType: null, wireBytes: 0, problem });
    const req = get(url, { headers: { "accept-encoding": "gzip" }, agent: false }, (res) => {
      let wireBytes = 0;
      res.on("data", (chunk: Buffer) => (wireBytes += chunk.length));
      res.on("error", (err) => failed(err.message));
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        const contentType = res.headers["content-type"] ?? null;
        let problem: string | null = null;
        if (status >= 300 && status < 400) problem = `status ${status}, redirect to ${res.headers.location ?? "?"} not followed`;
        else if (status !== 200) problem = `status ${status}`;
        else if (!path.endsWith(".html") && contentType !== null && /^text\/html\b/i.test(contentType)) {
          problem = "missing: the host answered with an HTML page";
        }
        done({ path, status, contentEncoding: res.headers["content-encoding"] ?? null, contentType, wireBytes, problem });
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`no answer within ${TIMEOUT_MS} ms`)));
    req.on("error", (err) => failed(err.message === "" ? String((err as NodeJS.ErrnoException).code) : err.message));
  });
}

/** Requests every path below the site, one after another. */
export async function checkDelivery(url: string, paths: readonly string[], budgetBytes = DELIVERY_BUDGET_BYTES): Promise<DeliveryResult> {
  const base = siteBase(url);
  const rows: DeliveryRow[] = [];
  for (const path of paths) rows.push(await requestFile(base, path));
  const totalWireBytes = rows.reduce((sum, r) => sum + r.wireBytes, 0);
  const problems = rows.filter((r) => r.problem !== null).map((r) => `${r.path}: ${r.problem}`);
  if (totalWireBytes > budgetBytes) problems.push(`${totalWireBytes} B on the wire > ${budgetBytes} B`);
  return { baseUrl: base.href, rows, totalWireBytes, budgetBytes, problems };
}

/** First-load paths of a build directory. Throws if the build or its manifest is missing. */
export function firstLoadPaths(distDir: string): string[] {
  const manifestPath = join(distDir, ".vite", "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`${manifestPath} is missing; run \`npm run build\` first.`);
  return firstLoadFromManifest(JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, ManifestChunk>, PROTOTYPE_SHIPPED_PATHS);
}

async function main(args: readonly string[]): Promise<number> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let url: string | null = null;
  let dist = "dist";
  let paths: string[];
  try {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--dist") {
        const value = args[++i];
        if (value === undefined || value.startsWith("--")) throw new Error("--dist needs a path.");
        dist = value;
      } else if (a.startsWith("-") || url !== null) throw new Error(`unknown argument "${a}".`);
      else url = a;
    }
    if (url === null) throw new Error("usage: npm run check:delivery -- <url> [--dist <dir>]");
    siteBase(url);
    paths = firstLoadPaths(resolve(root, dist));
  } catch (err) {
    process.stderr.write(`check:delivery: ${(err as Error).message}\n`);
    return 2;
  }
  const r = await checkDelivery(url, paths);
  process.stdout.write(`First load from ${r.baseUrl}\n`);
  process.stdout.write(`${"status".padEnd(8)}${"encoding".padEnd(10)}${"wire bytes".padStart(10)}  ${"content-type".padEnd(34)}file\n`);
  for (const row of r.rows) {
    process.stdout.write(
      `${String(row.status ?? "error").padEnd(8)}${(row.contentEncoding ?? "none").padEnd(10)}${String(row.wireBytes).padStart(10)}  ${(row.contentType ?? "none").padEnd(34)}${row.path}\n`,
    );
  }
  process.stdout.write(`${r.rows.length} files, ${r.totalWireBytes} B on the wire (budget ${r.budgetBytes} B)\n`);
  if (r.problems.length > 0) {
    process.stderr.write(`check:delivery failed:\n${r.problems.map((p) => `  ${p}\n`).join("")}`);
    return 1;
  }
  process.stdout.write("check:delivery passed.\n");
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
