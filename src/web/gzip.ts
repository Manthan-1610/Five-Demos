/**
 * Browser glue for the pre-compressed scene files (the browser counterpart of
 * src/sim/nodeAssets.ts; decompression must never live in src/sim).
 *
 * Rule: a shipped path ending in ".gz" has the VFS key path-minus-".gz".
 * Its fetched body is decoded with DecompressionStream("gzip") ONLY if it
 * starts with the gzip magic bytes 1f 8b. Otherwise the server sent the file
 * with Content-Encoding: gzip and the browser has already inflated it (some
 * dev/preview servers do this; GitHub Pages is expected not to, which has not
 * been measured), so the bytes are used as they are: no double decode. Every
 * other path is plain and its key is its path.
 */

const GZ_SUFFIX = ".gz";

/** True if bytes begin with the gzip member header magic 1f 8b. */
export function hasGzipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Gunzips with the platform DecompressionStream. */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** VFS key of a shipped path. */
export function vfsKey(path: string): string {
  return path.endsWith(GZ_SUFFIX) ? path.slice(0, -GZ_SUFFIX.length) : path;
}

/** Decodes one shipped file body (see the module rule). */
export async function decodeShipped(path: string, body: Uint8Array): Promise<Uint8Array> {
  if (!path.endsWith(GZ_SUFFIX)) return body;
  return hasGzipMagic(body) ? gunzip(body) : body;
}

export interface FetchedSceneFiles {
  /** Decoded bytes keyed by VFS key. */
  readonly files: Map<string, Uint8Array>;
  /** Bytes received per shipped path (after any HTTP-level decoding by the browser). */
  readonly receivedBytes: number;
  /** Paths whose body arrived already inflated (no 1f 8b magic). */
  readonly alreadyInflated: string[];
}

/**
 * Fetches every shipped path relative to baseUrl (the PAGE's base URL, not
 * the worker's), in parallel, and decodes them. Throws with the path on any
 * HTTP or decode failure.
 */
export async function fetchSceneFiles(baseUrl: string, paths: readonly string[]): Promise<FetchedSceneFiles> {
  const alreadyInflated: string[] = [];
  let receivedBytes = 0;
  const entries = await Promise.all(
    paths.map(async (path) => {
      const url = new URL(path, baseUrl).href;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${res.statusText}`);
      const body = new Uint8Array(await res.arrayBuffer());
      receivedBytes += body.byteLength;
      if (path.endsWith(GZ_SUFFIX) && !hasGzipMagic(body)) alreadyInflated.push(path);
      let decoded: Uint8Array;
      try {
        decoded = await decodeShipped(path, body);
      } catch (err) {
        throw new Error(`${path}: gzip decode failed (${(err as Error).message})`, { cause: err });
      }
      return [vfsKey(path), decoded] as const;
    }),
  );
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  alreadyInflated.sort();
  return { files: new Map(entries), receivedBytes, alreadyInflated };
}
