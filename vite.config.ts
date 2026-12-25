/**
 * Vite config for the browser pages (src/web): index.html, the mouse-control
 * prototype, and selfcheck.html, the browser self-check.
 *
 * - Two HTML entries. Vite's small modulepreload helper then becomes a chunk
 *   both pages load; everything else of the main page stays its own
 *   (npm run size:web checks its first load).
 * - base "./": every URL in the built site is relative, so dist/ works from
 *   any sub-path (GitHub Pages) without special headers.
 * - Hashed bundles go to dist/bundle/ (build.assetsDir), so they never mix
 *   with the repo-shaped dist/assets/ tree of scene files.
 * - The worker is an ES module worker (worker.format "es"); MuJoCo's glue
 *   uses top-level await and new URL("mujoco.wasm", import.meta.url), which
 *   Vite rewrites and emits as dist/bundle/mujoco-<hash>.wasm.
 * - @mujoco/mujoco is excluded from dev dependency pre-bundling, because
 *   pre-bundling moves the glue away from mujoco.wasm and breaks that URL.
 * - The plugin below copies, byte for byte (fs.copyFile, no transforms):
 *   the 19 PROTOTYPE_SHIPPED_PATHS at their repo-relative paths, the repo
 *   LICENSE, assets/so101_web/LICENSE + SOURCE.md, the licences of three.js
 *   and Vite (to licenses/) and the texts in licenses/ for software inside
 *   mujoco.wasm. NOTICE comes from public/NOTICE. In dev the repo root is the
 *   server root, so the same paths are served directly.
 * - preview: port 4173, strictPort (the Playwright webServer and
 *   bench/frames.ts rely on it).
 * - test: Vitest reads this file too. The suite runs in parallel and keeps every
 *   CPU core busy, so a test that takes 0.1 s alone can pass Vitest's 5 s limit.
 */
/// <reference types="vitest/config" />
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { PROTOTYPE_SHIPPED_PATHS } from "./src/sim/prototypeApi.js";

const ROOT = dirname(fileURLToPath(import.meta.url));

/** [source relative to the repo root, destination relative to outDir]. */
export const EXTRA_DIST_FILES: readonly (readonly [string, string])[] = [
  ["LICENSE", "LICENSE"],
  ["assets/so101_web/LICENSE", "assets/so101_web/LICENSE"],
  ["assets/so101_web/SOURCE.md", "assets/so101_web/SOURCE.md"],
  ["node_modules/three/LICENSE", "licenses/three.LICENSE"],
  ["node_modules/vite/LICENSE.md", "licenses/vite.LICENSE.md"],
  ["licenses/emscripten.LICENSE", "licenses/emscripten.LICENSE"],
  ["licenses/libccd.BSD-LICENSE", "licenses/libccd.BSD-LICENSE"],
  ["licenses/llvm-libcxx.LICENSE.txt", "licenses/llvm-libcxx.LICENSE.txt"],
  ["licenses/lodepng.LICENSE", "licenses/lodepng.LICENSE"],
  ["licenses/miniz.LICENSE", "licenses/miniz.LICENSE"],
  ["licenses/musl.COPYRIGHT", "licenses/musl.COPYRIGHT"],
  ["licenses/qhull.COPYING.txt", "licenses/qhull.COPYING.txt"],
  ["licenses/tinyobjloader.LICENSE", "licenses/tinyobjloader.LICENSE"],
  ["licenses/tinyxml2.LICENSE.txt", "licenses/tinyxml2.LICENSE.txt"],
];

function copyShippedFiles(): Plugin {
  let outDir = resolve(ROOT, "dist");
  return {
    name: "five-demos:copy-shipped-files",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async writeBundle() {
      const pairs: (readonly [string, string])[] = PROTOTYPE_SHIPPED_PATHS.map((p) => [p, p] as const);
      pairs.push(...EXTRA_DIST_FILES);
      for (const [from, to] of pairs) {
        const dest = resolve(outDir, ...to.split("/"));
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(resolve(ROOT, ...from.split("/")), dest);
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [copyShippedFiles()],
  optimizeDeps: {
    exclude: ["@mujoco/mujoco"],
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    assetsDir: "bundle",
    manifest: true,
    target: "es2022",
    emptyOutDir: true,
    rolldownOptions: {
      input: { index: resolve(ROOT, "index.html"), selfcheck: resolve(ROOT, "selfcheck.html") },
    },
    // mujoco.wasm (~6 MB raw) is the only large asset; it is fetched by URL.
    chunkSizeWarningLimit: 1024,
  },
  server: {
    port: 5173,
  },
  preview: {
    port: 4173,
    strictPort: true,
  },
  test: {
    testTimeout: 30_000,
  },
});
