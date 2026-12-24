import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DELIVERY_BUDGET_BYTES, checkDelivery, firstLoadPaths, siteBase } from "../../scripts/check-delivery.js";
import { PROTOTYPE_SHIPPED_PATHS } from "../../src/sim/prototypeApi.js";
import { serveSite, type SiteOptions, type SiteServer } from "../fixtures/siteServer.js";

/** scripts/check-delivery.ts against servers on 127.0.0.1 and a small made-up build. */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TSX_CLI = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SPAWN_TIMEOUT_MS = 60_000;
const WASM = "bundle/mujoco.wasm";

const closers: (() => Promise<void>)[] = [];
let tmp = "";
let dist = "";
let paths: string[] = [];

async function site(options: SiteOptions): Promise<SiteServer> {
  const s = await serveSite(dist, options);
  closers.push(s.close);
  return s;
}

/** A server that gives every request the same answer. */
async function answerAll(status: number, headers: http.OutgoingHttpHeaders, body: string): Promise<string> {
  const server = http.createServer((_req, res) => res.writeHead(status, headers).end(body));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => new Promise((done) => server.close(() => done())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "five-demos-delivery-"));
  dist = join(tmp, "dist");
  const files: Record<string, string> = {
    "index.html": "<!doctype html><title>test</title>",
    "bundle/index.js": "console.log(1);\n".repeat(50),
    "bundle/index.css": "body { margin: 0; }\n".repeat(50),
    [WASM]: "not really wasm ".repeat(100),
    ".vite/manifest.json": JSON.stringify({ "index.html": { file: "bundle/index.js", isEntry: true, css: ["bundle/index.css"], assets: [WASM] } }),
  };
  for (const p of PROTOTYPE_SHIPPED_PATHS) files[p] = `stand-in for ${p}\n`.repeat(10);
  for (const [path, text] of Object.entries(files)) {
    const full = join(dist, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  paths = firstLoadPaths(dist);
});

afterAll(async () => {
  await Promise.all(closers.map((close) => close()));
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

const diskBytes = (path: string): Buffer => readFileSync(join(dist, path));

describe("checkDelivery", () => {
  it("a host that gzips: every file arrives and the compressed bytes are counted", async () => {
    const { url } = await site({ compress: true });
    const r = await checkDelivery(url, paths);
    expect(r.problems).toEqual([]);
    expect(r.rows.map((x) => x.path)).toEqual(["index.html", "bundle/index.js", "bundle/index.css", WASM, ...PROTOTYPE_SHIPPED_PATHS].sort());
    for (const row of r.rows) {
      const gz = row.path.endsWith(".gz");
      expect(row, row.path).toMatchObject({
        status: 200,
        contentEncoding: gz ? null : "gzip",
        wireBytes: gz ? diskBytes(row.path).length : gzipSync(diskBytes(row.path)).length,
      });
    }
    expect(r.rows.find((x) => x.path === WASM)!.contentType).toBe("application/wasm");
    expect(r.totalWireBytes).toBe(r.rows.reduce((sum, x) => sum + x.wireBytes, 0));
  });

  it("a host that does not gzip: raw sizes are counted", async () => {
    const { url } = await site({});
    const r = await checkDelivery(url, paths);
    expect(r.problems).toEqual([]);
    for (const row of r.rows) expect(row, row.path).toMatchObject({ contentEncoding: null, wireBytes: diskBytes(row.path).length });
  });

  it("fails over the budget, not at it", async () => {
    const { url } = await site({});
    const total = (await checkDelivery(url, paths)).totalWireBytes;
    expect((await checkDelivery(url, paths, total)).problems).toEqual([]);
    expect((await checkDelivery(url, paths, total - 1)).problems).toEqual([`${total} B on the wire > ${total - 1} B`]);
  });

  it("a missing file fails and is named", async () => {
    const { url } = await site({ compress: true, alter: (path, body) => (path === WASM ? null : body) });
    expect((await checkDelivery(url, paths)).problems).toEqual([`${WASM}: status 404`]);
  });

  it("a script answered with an HTML page counts as missing", async () => {
    const url = await answerAll(200, { "content-type": "text/html" }, "<!doctype html>");
    const r = await checkDelivery(url, ["index.html", "bundle/index.js"]);
    expect(r.problems).toEqual(["bundle/index.js: missing: the host answered with an HTML page"]);
  });

  it("a redirect to another origin is reported and not followed", async () => {
    const other = await site({});
    const url = await answerAll(302, { location: `${other.url}index.html` }, "");
    const r = await checkDelivery(url, ["index.html"]);
    expect(r.problems).toEqual([`index.html: status 302, redirect to ${other.url}index.html not followed`]);
    expect(other.requested).toEqual([]);
  });
});

describe("siteBase", () => {
  it.each([
    ["http://127.0.0.1:4173", "http://127.0.0.1:4173/"],
    ["http://127.0.0.1:4173/site", "http://127.0.0.1:4173/site/"],
    ["http://127.0.0.1:4173/site/index.html?a=1#b", "http://127.0.0.1:4173/site/"],
    ["https://127.0.0.1/site/?a=1", "https://127.0.0.1/site/"],
  ])("%s -> %s", (url, base) => {
    expect(siteBase(url).href).toBe(base);
  });

  it.each(["ftp://127.0.0.1/", "file:///C:/dist/", "dist"])("refuses %s", (url) => {
    expect(() => siteBase(url)).toThrow();
  });
});

describe("npm run check:delivery", () => {
  function run(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((done, reject) => {
      const child = spawn(process.execPath, [TSX_CLI, "scripts/check-delivery.ts", ...args], { cwd: ROOT, windowsHide: true, timeout: SPAWN_TIMEOUT_MS });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => done({ code, stdout, stderr }));
    });
  }

  it("exit codes: 0 passed, 1 missing file or over budget, 2 bad arguments or no build", { timeout: 2 * SPAWN_TIMEOUT_MS }, async () => {
    const big = randomBytes(DELIVERY_BUDGET_BYTES); // does not compress; the other files take it over the budget
    const good = await site({ compress: true });
    const missing = await site({ compress: true, alter: (path, body) => (path === "bundle/index.js" ? null : body) });
    const heavy = await site({ compress: true, alter: (path, body) => (path === WASM ? big : body) });
    const [ok, noFile, tooBig, noUrl, badFlag, noBuild] = await Promise.all([
      run(good.url, "--dist", dist),
      run(missing.url, "--dist", dist),
      run(heavy.url, "--dist", dist),
      run("--dist", dist),
      run(good.url, "--dist", dist, "--fast"),
      run(good.url, "--dist", join(tmp, "nothing-here")),
    ]);

    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toContain(`${paths.length} files, `);
    expect(ok.stdout).toMatch(/200 +gzip +\d+ +application\/wasm +bundle\/mujoco\.wasm/);
    expect(noFile.code, noFile.stderr).toBe(1);
    expect(noFile.stderr).toContain("bundle/index.js: status 404");
    expect(tooBig.code, tooBig.stderr).toBe(1);
    expect(tooBig.stderr).toMatch(/\d+ B on the wire > 5000000 B/);
    expect(noUrl.code, noUrl.stderr).toBe(2);
    expect(noUrl.stderr).toContain("usage:");
    expect(badFlag.code, badFlag.stderr).toBe(2);
    expect(badFlag.stderr).toContain('unknown argument "--fast"');
    expect(noBuild.code, noBuild.stderr).toBe(2);
    expect(noBuild.stderr).toContain("npm run build");
  });
});
