import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readToolVersions, resolveToolVersion, ToolVersionError } from "../../scripts/lib/toolVersions.js";

/**
 * QA ("Shrink the meshes", round 3): unit tests for the tool-version provenance
 * guard in scripts/lib/toolVersions.ts. The generator names the versions of
 * meshoptimizer and pako in assets/so101_web/SOURCE.md (Apache-2.0 section 4(b));
 * the guard reads them from node_modules and requires an exact, matching pin in
 * the root package.json, otherwise build-web-assets.ts exits 2.
 *
 * resolveToolVersion is exercised with in-memory objects only. readToolVersions
 * is read against the real repository (read-only) and, for the file-level error
 * paths, against a throw-away fixture under os.tmpdir(). Nothing in the repo,
 * package.json or node_modules is written.
 */

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function root(deps: Record<string, string> = {}, devDeps: Record<string, string> = {}): unknown {
  return { name: "five-demos", version: "0.0.0", dependencies: deps, devDependencies: devDeps };
}

function installed(name: string, version: unknown): unknown {
  return { name, version };
}

/** Assert fn throws a ToolVersionError whose message names the package. */
function expectToolVersionError(fn: () => unknown, pkg: string, detail?: RegExp): void {
  expect(fn).toThrow(ToolVersionError);
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ToolVersionError);
  expect(caught).toBeInstanceOf(Error);
  const message = (caught as Error).message;
  expect(message.startsWith(`${pkg}:`), `message names ${pkg}: ${message}`).toBe(true);
  if (detail !== undefined) expect(message).toMatch(detail);
}

describe("resolveToolVersion: accepted (exact pin equal to the installed version)", () => {
  it("exact pin in devDependencies returns the installed version", () => {
    expect(resolveToolVersion("meshoptimizer", root({}, { meshoptimizer: "1.3.0" }), installed("meshoptimizer", "1.3.0"))).toBe(
      "1.3.0",
    );
  });

  it("exact pin in dependencies returns the installed version", () => {
    expect(resolveToolVersion("pako", root({ pako: "3.0.3" }), installed("pako", "3.0.3"))).toBe("3.0.3");
  });

  it("works when only one of dependencies/devDependencies exists", () => {
    expect(resolveToolVersion("pako", { dependencies: { pako: "3.0.3" } }, installed("pako", "3.0.3"))).toBe("3.0.3");
    expect(resolveToolVersion("pako", { devDependencies: { pako: "3.0.3" } }, installed("pako", "3.0.3"))).toBe("3.0.3");
  });

  for (const v of ["1.3.0-rc.1", "1.3.0+build.5", "1.3.0-beta.2+sha.abc", "10.20.30"]) {
    it(`exact prerelease/build-metadata version "${v}" is accepted`, () => {
      expect(resolveToolVersion("meshoptimizer", root({}, { meshoptimizer: v }), installed("meshoptimizer", v))).toBe(v);
    });
  }

  it("a scoped package name is handled", () => {
    expect(resolveToolVersion("@mujoco/mujoco", root({ "@mujoco/mujoco": "4.2.0" }), installed("@mujoco/mujoco", "4.2.0"))).toBe(
      "4.2.0",
    );
  });
});

describe("resolveToolVersion: rejected with ToolVersionError naming the package", () => {
  const nonExactDeclarations = [
    "^1.3.0",
    "~1.3.0",
    ">=1.3.0",
    "1.3.0 - 1.4.0",
    "1.3.0 || 1.4.0",
    "1.3.x",
    "1.3",
    "*",
    "",
    "v1.3.0",
    "=1.3.0",
    " 1.3.0",
    "1.3.0 ",
    "latest",
    "next",
    "git+https://github.com/zeux/meshoptimizer.git#v1.3.0",
    "github:zeux/meshoptimizer#v1.3.0",
    "zeux/meshoptimizer",
    "https://registry.npmjs.org/meshoptimizer/-/meshoptimizer-1.3.0.tgz",
    "file:../meshoptimizer",
    "npm:meshoptimizer@1.3.0",
    "workspace:*",
  ];
  for (const spec of nonExactDeclarations) {
    it(`declaration ${JSON.stringify(spec)} is not an exact pin`, () => {
      expectToolVersionError(
        () => resolveToolVersion("meshoptimizer", root({}, { meshoptimizer: spec }), installed("meshoptimizer", "1.3.0")),
        "meshoptimizer",
        /not an exact version pin/,
      );
    });
  }

  it("declared exact version differs from the installed one (names both)", () => {
    expectToolVersionError(
      () => resolveToolVersion("pako", root({}, { pako: "3.0.2" }), installed("pako", "3.0.3")),
      "pako",
      /pins 3\.0\.2 but node_modules has 3\.0\.3/,
    );
    expectToolVersionError(
      () => resolveToolVersion("pako", root({ pako: "3.0.3" }), installed("pako", "3.0.3-rc.1")),
      "pako",
      /pins 3\.0\.3 but node_modules has 3\.0\.3-rc\.1/,
    );
  });

  it("dependencies is consulted before devDependencies: a range there is rejected even with an exact devDependency", () => {
    expectToolVersionError(
      () => resolveToolVersion("pako", root({ pako: "^3.0.3" }, { pako: "3.0.3" }), installed("pako", "3.0.3")),
      "pako",
      /not an exact version pin/,
    );
  });

  it("package not declared at all", () => {
    expectToolVersionError(
      () => resolveToolVersion("pako", root({ meshoptimizer: "1.3.0" }, { vitest: "3.0.0" }), installed("pako", "3.0.3")),
      "pako",
      /not declared/,
    );
    // Declared under a field the guard does not read.
    expectToolVersionError(
      () => resolveToolVersion("pako", { peerDependencies: { pako: "3.0.3" } }, installed("pako", "3.0.3")),
      "pako",
      /not declared/,
    );
    // Declaration that is not a string.
    expectToolVersionError(
      () => resolveToolVersion("pako", { devDependencies: { pako: 3 } }, installed("pako", "3.0.3")),
      "pako",
      /not declared/,
    );
    // dependencies/devDependencies that are arrays, not records.
    expectToolVersionError(
      () => resolveToolVersion("pako", { dependencies: ["pako"], devDependencies: ["3.0.3"] }, installed("pako", "3.0.3")),
      "pako",
      /not declared/,
    );
  });

  for (const [label, rootJson] of [
    ["null", null],
    ["an array", [{ devDependencies: { pako: "3.0.3" } }]],
    ["a string", '{"devDependencies":{"pako":"3.0.3"}}'],
    ["undefined", undefined],
  ] as const) {
    it(`root package.json that is ${label}`, () => {
      expectToolVersionError(() => resolveToolVersion("pako", rootJson, installed("pako", "3.0.3")), "pako", /not declared/);
    });
  }

  for (const [label, inst] of [
    ["missing version", { name: "pako" }],
    ["numeric version", { name: "pako", version: 3 }],
    ["null version", { name: "pako", version: null }],
    ["null package.json", null],
    ["array package.json", ["pako", "3.0.3"]],
  ] as const) {
    it(`installed package.json with ${label}`, () => {
      expectToolVersionError(
        () => resolveToolVersion("pako", root({}, { pako: "3.0.3" }), inst),
        "pako",
        /installed package\.json has no valid version/,
      );
    });
  }

  for (const v of ["1.3", "^1.3.0", "1.3.0.0", "v1.3.0", "", "latest"]) {
    it(`installed version ${JSON.stringify(v)} is itself not exact`, () => {
      expectToolVersionError(
        () => resolveToolVersion("meshoptimizer", root({}, { meshoptimizer: v }), installed("meshoptimizer", v)),
        "meshoptimizer",
        /installed package\.json has no valid version/,
      );
    });
  }

  it("installed package.json names a different package (or no name)", () => {
    expectToolVersionError(
      () => resolveToolVersion("pako", root({}, { pako: "3.0.3" }), installed("pako-fork", "3.0.3")),
      "pako",
      /names "pako-fork", expected "pako"/,
    );
    expectToolVersionError(
      () => resolveToolVersion("pako", root({}, { pako: "3.0.3" }), { version: "3.0.3" }),
      "pako",
      /names undefined, expected "pako"/,
    );
  });
});

describe("readToolVersions on the real repository (read-only)", () => {
  it('returns meshoptimizer "1.3.0" and pako "3.0.3" without throwing', () => {
    const versions = readToolVersions(REPO_ROOT, ["meshoptimizer", "pako"]);
    expect([...versions.entries()]).toEqual([
      ["meshoptimizer", "1.3.0"],
      ["pako", "3.0.3"],
    ]);
  });

  it("an empty name list returns an empty map", () => {
    expect(readToolVersions(REPO_ROOT, []).size).toBe(0);
  });

  it("a package that is not installed throws ToolVersionError (cannot read)", () => {
    expect(() => readToolVersions(REPO_ROOT, ["five-demos-not-installed-pkg"])).toThrow(ToolVersionError);
    expect(() => readToolVersions(REPO_ROOT, ["five-demos-not-installed-pkg"])).toThrow(/cannot read .*five-demos-not-installed-pkg/);
  });
});

describe("readToolVersions on a throw-away fixture (os.tmpdir)", () => {
  let dir = "";

  function writeJson(rel: string[], value: string): void {
    const file = join(dir, ...rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, value);
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "five-demos-toolversions-"));
    writeJson(
      ["package.json"],
      JSON.stringify({
        dependencies: { "@scope/tool": "2.0.0" },
        devDependencies: { good: "1.0.0", ranged: "^1.0.0", broken: "1.0.0" },
      }),
    );
    writeJson(["node_modules", "@scope", "tool", "package.json"], JSON.stringify({ name: "@scope/tool", version: "2.0.0" }));
    writeJson(["node_modules", "good", "package.json"], JSON.stringify({ name: "good", version: "1.0.0" }));
    writeJson(["node_modules", "ranged", "package.json"], JSON.stringify({ name: "ranged", version: "1.0.0" }));
    writeJson(["node_modules", "broken", "package.json"], "{ not json");
  });

  afterAll(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  it("resolves a scoped package by path and a plain one", () => {
    const v = readToolVersions(dir, ["@scope/tool", "good"]);
    expect(v.get("@scope/tool")).toBe("2.0.0");
    expect(v.get("good")).toBe("1.0.0");
  });

  it("a ^ range in the fixture's package.json throws ToolVersionError naming the package", () => {
    expectToolVersionError(() => readToolVersions(dir, ["good", "ranged"]), "ranged", /not an exact version pin/);
  });

  it("an unparsable installed package.json throws ToolVersionError (cannot parse)", () => {
    expect(() => readToolVersions(dir, ["broken"])).toThrow(ToolVersionError);
    expect(() => readToolVersions(dir, ["broken"])).toThrow(/cannot parse .*broken/);
  });

  it("a missing root package.json throws ToolVersionError (cannot read)", () => {
    expect(() => readToolVersions(join(dir, "node_modules"), ["good"])).toThrow(ToolVersionError);
    expect(() => readToolVersions(join(dir, "node_modules"), ["good"])).toThrow(/cannot read .*package\.json/);
  });
});
