import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXTRA_DIST_FILES } from "../../vite.config.js";

/**
 * The third-party licence texts in licenses/ must stay byte-identical to the
 * upstream files, ship with the build, and be named in public/NOTICE.
 *
 * Each value is the git blob SHA-1 that GitHub reports for the upstream file at
 * the commit MuJoCo 4.2.0 pins (cmake/MujocoDependencies.cmake), read on
 * 2026-12-24. A line-ending conversion would change it, which is why
 * .gitattributes excludes licenses/ from text conversion.
 *
 * This does not check that the list is complete. public/NOTICE says which
 * texts are still missing.
 */
const UPSTREAM_BLOBS: Readonly<Record<string, string>> = {
  "libccd.BSD-LICENSE": "1cb2dc53db0a2e70017314ee88fd59eb375920c5",
  "miniz.LICENSE": "1982f4bb8f4afa3dcbe803887fb4af7573430e51",
  "qhull.COPYING.txt": "122a00a4fa9933794601dca8bff713b4ea1459dc",
  "tinyobjloader.LICENSE": "e9fbe4470f3a32ebcba90f97a23b855ad27c894b",
  "tinyxml2.LICENSE.txt": "85a6a36f0ddf7cda552b7a031a9682f2c062d722",
};

const url = (path: string): URL => new URL(`../../${path}`, import.meta.url);
const notice = readFileSync(url("public/NOTICE"), "utf8");

describe("third-party licence texts", () => {
  it("licenses/ holds exactly the known files", () => {
    expect(readdirSync(url("licenses/")).sort()).toEqual(Object.keys(UPSTREAM_BLOBS).sort());
  });

  it.each(Object.entries(UPSTREAM_BLOBS))("%s is unchanged, shipped and named in NOTICE", (name, blob) => {
    const bytes = readFileSync(url(`licenses/${name}`));
    expect(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")).toBe(blob);
    expect(EXTRA_DIST_FILES).toContainEqual([`licenses/${name}`, `licenses/${name}`]);
    expect(notice).toContain(`licenses/${name}`);
  });

  it.each(["three/LICENSE", "vite/LICENSE.md"])("the npm package licence %s is shipped and named in NOTICE", (path) => {
    const [name, file] = path.split("/");
    const shipped = `licenses/${name}.${file}`;
    expect(EXTRA_DIST_FILES).toContainEqual([`node_modules/${path}`, shipped]);
    expect(notice).toContain(shipped);
  });
});
