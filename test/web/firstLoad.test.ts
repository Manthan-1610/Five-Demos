import { describe, expect, it } from "vitest";
import { firstLoadFromManifest, type ManifestChunk } from "../../bench/web/firstLoad.js";

/** Two pages that share a chunk; the main page starts a worker with its own import and wasm file. */
const manifest = (): Record<string, ManifestChunk> => ({
  "_shared.js": { file: "bundle/shared.js" },
  "_core.js": { file: "bundle/core.js" },
  "_lazy.js": { file: "bundle/lazy.js" },
  "_other.js": { file: "bundle/other.js" },
  "index.html": {
    file: "bundle/index.js",
    src: "index.html",
    isEntry: true,
    imports: ["_shared.js"],
    dynamicImports: ["_lazy.js"],
    css: ["bundle/index.css"],
    assets: ["bundle/worker.js"],
  },
  "selfcheck.html": {
    file: "bundle/selfcheck.js",
    src: "selfcheck.html",
    isEntry: true,
    imports: ["_shared.js", "_other.js"],
    css: ["bundle/selfcheck.css"],
    assets: ["bundle/selfcheckWorker.js"],
  },
  "src/web/worker.ts": { file: "bundle/worker.js", isWorkerEntry: true, imports: ["_core.js"], assets: ["bundle/mujoco.wasm"] },
  "src/web/selfcheck/worker.ts": { file: "bundle/selfcheckWorker.js", isWorkerEntry: true, imports: ["_core.js"] },
});

describe("firstLoadFromManifest", () => {
  it("lists what index.html needs, sorted, and nothing only selfcheck.html needs", () => {
    expect(firstLoadFromManifest(manifest(), ["scene.xml", "a.stl.gz"])).toEqual([
      "a.stl.gz",
      "bundle/core.js",
      "bundle/index.css",
      "bundle/index.js",
      "bundle/mujoco.wasm",
      "bundle/shared.js",
      "bundle/worker.js",
      "index.html",
      "scene.xml",
    ]);
  });

  it("throws without an index.html entry", () => {
    const missing = manifest();
    delete missing["index.html"];
    expect(() => firstLoadFromManifest(missing, [])).toThrow(/no entry chunk "index\.html"/);
    const notEntry = manifest();
    delete notEntry["index.html"]!.isEntry;
    expect(() => firstLoadFromManifest(notEntry, [])).toThrow(/no entry chunk/);
  });

  it("throws when an imported chunk is missing", () => {
    const m = manifest();
    delete m["_shared.js"];
    expect(() => firstLoadFromManifest(m, [])).toThrow(/no chunk "_shared\.js"/);
  });
});
