/**
 * The files the main page (index.html) fetches until the arm renders, derived
 * from the Vite manifest. Shared by bench/web-size.ts and
 * scripts/check-delivery.ts. Other HTML entries (selfcheck.html) are not part
 * of the main page's first load, so only the index.html entry is followed.
 */
export interface ManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isWorkerEntry?: boolean;
  isWorker?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}

/** Manifest key of the main page. */
export const MAIN_ENTRY = "index.html";

/**
 * index.html, its entry chunk with static imports, CSS and assets, the worker
 * chunk with its imports and assets, and the shipped scene files. Sorted.
 * Throws if the manifest has no index.html entry or names a missing chunk.
 */
export function firstLoadFromManifest(manifest: Record<string, ManifestChunk>, shipped: readonly string[]): string[] {
  const byFile = new Map<string, string>();
  for (const [key, chunk] of Object.entries(manifest)) byFile.set(chunk.file, key);
  const out = new Set<string>([MAIN_ENTRY]);
  const seen = new Set<string>();
  const visit = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (chunk === undefined) throw new Error(`manifest has no chunk "${key}"`);
    out.add(chunk.file);
    for (const c of chunk.css ?? []) out.add(c);
    for (const imp of chunk.imports ?? []) visit(imp);
    for (const asset of chunk.assets ?? []) {
      out.add(asset);
      const workerKey = byFile.get(asset);
      if (workerKey !== undefined) visit(workerKey); // a worker entry: follow its imports and assets
    }
  };
  if (manifest[MAIN_ENTRY]?.isEntry !== true) throw new Error(`manifest has no entry chunk "${MAIN_ENTRY}"`);
  visit(MAIN_ENTRY);
  for (const p of shipped) out.add(p);
  return Array.from(out).sort();
}
