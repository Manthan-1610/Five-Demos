import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * QA (spike task 1): provenance and license of the vendored SO-101 model and
 * the @mujoco/mujoco package. Plain node:fs only, no MuJoCo load.
 */
function repoPath(repoRelative: string): string {
  return fileURLToPath(new URL(`../../${repoRelative}`, import.meta.url));
}

function readText(repoRelative: string): string {
  return readFileSync(repoPath(repoRelative), "utf8");
}

const PINNED_COMMIT = "79a68d43c43bf2a2b281495be4c0fe7759506db2";
const UPSTREAM_URL = "https://github.com/google-deepmind/mujoco_menagerie";

describe("vendored SO-101 model: license and provenance", () => {
  it("assets/so101/LICENSE exists and contains 'Apache License'", () => {
    expect(existsSync(repoPath("assets/so101/LICENSE"))).toBe(true);
    expect(readText("assets/so101/LICENSE")).toContain("Apache License");
  });

  it("assets/so101/SOURCE.md names the pinned commit and the upstream URL", () => {
    expect(existsSync(repoPath("assets/so101/SOURCE.md"))).toBe(true);
    const source = readText("assets/so101/SOURCE.md");
    expect(source).toContain(PINNED_COMMIT);
    expect(source).toContain(UPSTREAM_URL);
  });

  it("assets/so101/README.md exists", () => {
    expect(existsSync(repoPath("assets/so101/README.md"))).toBe(true);
  });

  it("every mesh referenced by so101.xml exists under the meshdir the scene sets", () => {
    const model = readText("assets/so101/so101.xml").replace(/<!--[\s\S]*?-->/g, "");
    const scene = readText("assets/scenes/so101_block.xml").replace(/<!--[\s\S]*?-->/g, "");
    // so101.xml sets meshdir="assets" (relative to assets/so101/); the scene
    // includes it and then sets meshdir="../so101/assets" (relative to
    // assets/scenes/). Both must resolve to the same directory.
    const modelMeshdir = /<compiler\b[^>]*\bmeshdir="([^"]*)"/.exec(model)?.[1];
    const sceneMeshdir = /<compiler\b[^>]*\bmeshdir="([^"]*)"/.exec(scene)?.[1];
    expect(modelMeshdir).toBe("assets");
    expect(sceneMeshdir).toBe("../so101/assets");
    const fromModel = fileURLToPath(new URL(`../../assets/so101/${modelMeshdir}/`, import.meta.url));
    const fromScene = fileURLToPath(new URL(`../../assets/scenes/${sceneMeshdir}/`, import.meta.url));
    expect(fromScene).toBe(fromModel);

    const meshFiles = Array.from(model.matchAll(/<mesh\b[^>]*\bfile="([^"]+)"/g), (m) => m[1]!);
    expect(meshFiles.length).toBeGreaterThan(0);
    const missing = meshFiles.filter((f) => !existsSync(fromScene + f));
    expect(missing).toEqual([]);
  });
});

describe("@mujoco/mujoco package license", () => {
  it("node_modules/@mujoco/mujoco/package.json declares Apache-2.0", () => {
    const pkg = JSON.parse(readText("node_modules/@mujoco/mujoco/package.json")) as { license?: unknown };
    expect(pkg.license).toBe("Apache-2.0");
  });
});

describe("assets/so101/SOURCE.md file table", () => {
  it("every listed file that exists has exactly the listed byte size (no line-ending conversion)", () => {
    const source = readText("assets/so101/SOURCE.md");
    // Rows look like: | `path` | 1234 | `sha1` | `sha256` |
    const rows = Array.from(source.matchAll(/^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|/gm), (m) => ({ file: m[1]!, bytes: Number(m[2]) }));
    expect(rows.length).toBeGreaterThan(0);
    const checked: string[] = [];
    const mismatches: { file: string; listed: number; onDisk: number }[] = [];
    for (const { file, bytes } of rows) {
      const p = repoPath(`assets/so101/${file}`);
      if (!existsSync(p)) continue;
      checked.push(file);
      const onDisk = statSync(p).size;
      if (onDisk !== bytes) mismatches.push({ file, listed: bytes, onDisk });
    }
    expect(mismatches).toEqual([]);
    // The LICENSE, README.md and so101.xml rows must be among those checked.
    expect(checked).toEqual(expect.arrayContaining(["LICENSE", "README.md", "so101.xml"]));
  });
});
