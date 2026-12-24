/**
 * A small static file server for tests, on 127.0.0.1 with a free port. It
 * stands in for hosts that behave differently from `vite preview`: one that
 * compresses files or does not, one that serves .gz files as plain bytes, one
 * where a file is missing or altered.
 */
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".xml": "text/xml",
  ".gz": "application/gzip",
};

export interface SiteOptions {
  /** Compress every file except .gz with gzip when the client accepts it. Default false. */
  readonly compress?: boolean;
  /**
   * How *.gz files are sent. "inflated" (as `vite preview` does): with
   * Content-Encoding: gzip, so the client inflates them. "raw" (default):
   * without it, so the client gets the gzip bytes.
   */
  readonly gzFiles?: "inflated" | "raw";
  /** Changes the body of a file before it is sent; null answers 404. The path has no leading slash. */
  readonly alter?: (path: string, body: Buffer) => Buffer | null;
}

export interface SiteServer {
  /** http://127.0.0.1:<port>/ */
  readonly url: string;
  /** Paths requested so far, without the leading slash and the query. */
  readonly requested: readonly string[];
  close(): Promise<void>;
}

/** Serves the files below dir. Unknown paths answer 404. */
export async function serveSite(dir: string, options: SiteOptions = {}): Promise<SiteServer> {
  const root = resolve(dir);
  const requested: string[] = [];
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const path = pathname === "/" ? "index.html" : pathname.slice(1);
    requested.push(path);
    const file = resolve(root, path);
    let body: Buffer | null = file.startsWith(root + sep) ? await readFile(file).catch(() => null) : null;
    if (body !== null && options.alter !== undefined) body = options.alter(path, body);
    if (body === null) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    const ext = path.slice(path.lastIndexOf("."));
    const headers: http.OutgoingHttpHeaders = { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" };
    if (ext === ".gz") {
      if (options.gzFiles === "inflated") headers["content-encoding"] = "gzip";
    } else if (options.compress === true && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
      headers["content-encoding"] = "gzip";
      body = gzipSync(body);
    }
    headers["content-length"] = body.length;
    res.writeHead(200, headers).end(body);
  };
  const server = http.createServer((req, res) => {
    answer(req, res).catch((err: unknown) => res.writeHead(500).end(String(err)));
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    requested,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
