import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * QA ("Shrink the meshes"): static acceptance guards. Text files only, no
 * MuJoCo, no generator code. They enforce criteria that no eslint rule covers
 * (eslint.config.js may not be changed):
 *  (a) src/sim/index.ts imports no node:* or Node built-in module, no
 *      compressor or mesh tool, and contains no decompression code;
 *  (b) nothing reachable from src/sim/index.ts through relative imports is
 *      Node-only (src/sim/nodeAssets.ts or any module importing a built-in);
 *  (c) meshoptimizer, pako and @mujoco/mujoco are pinned exactly in
 *      package.json, package-lock.json and the installed node_modules;
 *  (d) the assets:web script exists and tsconfig.json type-checks scripts/;
 *  (e) eslint.config.js still applies its determinism rules to src/sim/**.
 */

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function repoPath(repoRelative: string): string {
  return resolve(REPO_ROOT, repoRelative);
}

function readText(repoRelative: string): string {
  return readFileSync(repoPath(repoRelative), "utf8");
}

function toRepoKey(absolute: string): string {
  return relative(REPO_ROOT, absolute).split("\\").join("/");
}

// ---------------------------------------------------------------------------
// Checker functions (pure, string in, findings out).

/**
 * Removes // and /* *\/ comments from JS/TS (or JSONC) source. String and
 * template literals are copied verbatim, so "https://..." inside a string is
 * not mistaken for a comment. Newlines inside block comments are kept, so the
 * line structure survives. (Regex literals are not special-cased; none of the
 * checked files has one containing a quote or a comment opener.)
 */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, "");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export interface ModuleRefs {
  /** Every literal module specifier: static import, import type, export ... from, import(), require(). */
  specifiers: string[];
  /** import(...) or require(...) calls whose argument is not a string literal (cannot be checked statically). */
  dynamicNonLiteral: string[];
}

/** Module specifiers of a source text (comments must already be stripped). Handles ' and ", multi-line imports. */
export function moduleRefs(code: string): ModuleRefs {
  const specifiers: string[] = [];
  const patterns = [
    // import x from "m"; import { a,\n b } from 'm'; import type { T } from "m"; import * as n from "m"
    /\bimport\s+(?:type\s+)?[\w*${}\s,]*?\s*from\s*(["'])([^"'\n]+)\1/g,
    // import "m" (side effect)
    /\bimport\s*(["'])([^"'\n]+)\1/g,
    // export * from "m"; export * as n from "m"; export { a } from 'm'; export type { T } from "m"
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(["'])([^"'\n]+)\1/g,
    // import("m"), require("m"), require.resolve("m"), with ', " or `
    /\b(?:import|require|require\.resolve)\s*\(\s*(["'`])([^"'`\n]+)\1\s*[,)]/g,
  ];
  for (const re of patterns) for (const m of code.matchAll(re)) specifiers.push(m[2]!);
  const dynamicNonLiteral: string[] = [];
  for (const m of code.matchAll(/\b(import|require|require\.resolve)\s*\(\s*([^\s)]?)/g)) {
    const first = m[2] ?? "";
    if (first !== '"' && first !== "'" && first !== "`") dynamicNonLiteral.push(m[0]);
  }
  if (/\bcreateRequire\b/.test(code)) dynamicNonLiteral.push("createRequire");
  return { specifiers, dynamicNonLiteral };
}

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, "")]));

/** True if a specifier names a Node built-in: any node:* specifier, or a bare built-in (fs, zlib, fs/promises, ...). */
export function isNodeBuiltin(spec: string): boolean {
  return spec.startsWith("node:") || BUILTINS.has(spec) || BUILTINS.has(spec.split("/")[0]!);
}

/** Packages that must never be imported by platform-neutral sim code (compressors and the mesh tool). */
const FORBIDDEN_PACKAGES = ["pako", "meshoptimizer", "fflate"];

/** Identifiers that indicate decompression code. */
const DECOMPRESSION_IDENTIFIERS = /\b(gunzip\w*|inflate\w*|unzip\w*|DecompressionStream|zlib\w*|pako)\b/gi;

/**
 * The criterion "src/sim/index.ts contains no decompression or node:* imports"
 * as a function of the file text. Returns one message per violation (empty =
 * clean). Comments are ignored, so a comment that mentions node:* is allowed.
 */
export function platformNeutralViolations(source: string): string[] {
  const code = stripComments(source);
  const { specifiers, dynamicNonLiteral } = moduleRefs(code);
  const out: string[] = [];
  for (const spec of specifiers) {
    if (isNodeBuiltin(spec)) out.push(`imports Node built-in "${spec}"`);
    const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
    if (FORBIDDEN_PACKAGES.includes(pkg)) out.push(`imports forbidden package "${spec}"`);
  }
  for (const d of dynamicNonLiteral) out.push(`non-literal module load "${d}" cannot be checked`);
  for (const m of code.matchAll(DECOMPRESSION_IDENTIFIERS)) out.push(`decompression identifier "${m[0]}" in code`);
  return out;
}

/** Resolves a relative specifier of a src/ TS module to an existing .ts file (".js" -> ".ts", extensionless, /index.ts). */
function resolveRelative(fromFile: string, spec: string): string | undefined {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base.replace(/\.(m|c)?js$/, ".$1ts"), base, `${base}.ts`, resolve(base, "index.ts")];
  return candidates.find((p) => p.endsWith(".ts") && existsSync(p));
}

interface GraphNode {
  key: string;
  specifiers: string[];
  violations: string[];
}

/** Every module reachable from an entry file through relative imports, read from the actual files. */
function importClosure(entryKey: string): { nodes: Map<string, GraphNode>; unresolved: string[] } {
  const nodes = new Map<string, GraphNode>();
  const unresolved: string[] = [];
  const queue = [repoPath(entryKey)];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const key = toRepoKey(file);
    if (nodes.has(key)) continue;
    const source = readFileSync(file, "utf8");
    const { specifiers } = moduleRefs(stripComments(source));
    nodes.set(key, { key, specifiers, violations: platformNeutralViolations(source) });
    for (const spec of specifiers) {
      if (!spec.startsWith(".")) continue;
      const target = resolveRelative(file, spec);
      if (target === undefined) unresolved.push(`${key}: "${spec}"`);
      else queue.push(target);
    }
  }
  return { nodes, unresolved };
}

// ---------------------------------------------------------------------------
// (a) + (b): platform-neutral src/sim/index.ts.

const SIM_INDEX = "src/sim/index.ts";
const NODE_GLUE = "src/sim/nodeAssets.ts";

describe("static guard (a): src/sim/index.ts has no Node imports and no decompression code", () => {
  const source = readText(SIM_INDEX);

  it("the checker parses the real import list of src/sim/index.ts (sanity: it sees @mujoco/mujoco and ../core/hash.js)", () => {
    const { specifiers } = moduleRefs(stripComments(source));
    expect(specifiers, "src/sim/index.ts: import parser found an unexpected import list").toEqual(
      expect.arrayContaining(["@mujoco/mujoco", "../core/hash.js"]),
    );
    // The file mentions node:* in its header comment; that must stay allowed, so the comment has to be stripped.
    expect(source, "precondition: src/sim/index.ts header comment mentions node:*").toMatch(/node:\*/);
    expect(stripComments(source), "stripComments left comment text in src/sim/index.ts").not.toMatch(/node:\*/);
  });

  it("src/sim/index.ts imports no node:*/built-in module, pako, meshoptimizer or fflate, and has no gunzip/inflate/DecompressionStream/zlib/pako identifier", () => {
    expect(platformNeutralViolations(source), `acceptance criterion "src/sim/index.ts contains no decompression or node:* imports" broken`).toEqual([]);
  });

  it("negative controls: the checker flags each injected violation (static, multi-line, type, export-from, dynamic, require, identifier)", () => {
    const injected: Record<string, string> = {
      'import { gunzipSync } from "node:zlib";': 'imports Node built-in "node:zlib"',
      "import {\n  readFileSync,\n  existsSync,\n} from 'fs';": 'imports Node built-in "fs"',
      'import type { ParsedPath } from "node:path";': 'imports Node built-in "node:path"',
      "export { inflate as inf } from 'pako';": 'imports forbidden package "pako"',
      'export * from "node:fs/promises";': 'imports Node built-in "node:fs/promises"',
      'const z = await import("zlib");': 'imports Node built-in "zlib"',
      "const m = await import(`meshoptimizer`);": 'imports forbidden package "meshoptimizer"',
      'const p = require("path");': 'imports Node built-in "path"',
      "const name = 'node:zlib'; const z = await import(name);": "non-literal module load",
      "const ds = new DecompressionStream('gzip');": 'decompression identifier "DecompressionStream"',
      "export function decode(b: Uint8Array) { return inflateRaw(b); }": 'decompression identifier "inflateRaw"',
    };
    for (const [line, expected] of Object.entries(injected)) {
      const found = platformNeutralViolations(`${source}\n${line}\n`);
      expect(found.join("; "), `checker missed: ${line}`).toContain(expected);
    }
    // Commented-out violations and strings that merely look like URLs are not violations.
    const benign = `${source}\n// import { gunzipSync } from "node:zlib";\n/* const z = require('zlib'); */\nexport const SITE = "https://example.org/a//b";\n`;
    expect(platformNeutralViolations(benign), "checker flagged commented-out code or a URL string").toEqual([]);
  });
});

describe("static guard (b): the relative import closure of src/sim/index.ts is platform-neutral", () => {
  const { nodes, unresolved } = importClosure(SIM_INDEX);

  it("every relative import reachable from src/sim/index.ts resolves to a file inside src/", () => {
    expect(unresolved, "unresolved relative imports in the src/sim/index.ts closure").toEqual([]);
    for (const key of nodes.keys()) expect(key.startsWith("src/"), `closure of ${SIM_INDEX} leaves src/: ${key}`).toBe(true);
    console.log(`[staticGuards] closure of ${SIM_INDEX}: ${[...nodes.keys()].join(", ")}`);
    // Sanity: the graph was really followed (index.ts imports ../core/hash.js).
    expect([...nodes.keys()]).toEqual(expect.arrayContaining([SIM_INDEX, "src/core/hash.ts"]));
  });

  it("the closure does not reach src/sim/nodeAssets.ts, and no reached module imports a Node built-in, compressor or the mesh tool", () => {
    expect(nodes.has(NODE_GLUE), `${SIM_INDEX} (transitively) imports the Node-only glue ${NODE_GLUE}`).toBe(false);
    const bad = [...nodes.values()].filter((n) => n.violations.length > 0).map((n) => `${n.key}: ${n.violations.join("; ")}`);
    expect(bad, `a module reachable from ${SIM_INDEX} is not platform-neutral`).toEqual([]);
  });

  it("the only package (non-relative) import in the closure is @mujoco/mujoco", () => {
    const packages = new Set<string>();
    for (const n of nodes.values()) for (const s of n.specifiers) if (!s.startsWith(".")) packages.add(s);
    expect([...packages].sort(), `unexpected package import reachable from ${SIM_INDEX}`).toEqual(["@mujoco/mujoco"]);
  });

  it("positive control: the same checker does flag the Node-only glue src/sim/nodeAssets.ts (node:fs, node:zlib, gunzipSync)", () => {
    const v = platformNeutralViolations(readText(NODE_GLUE)).join("; ");
    expect(v).toContain('imports Node built-in "node:zlib"');
    expect(v).toContain('imports Node built-in "node:fs"');
    expect(v).toContain('decompression identifier "gunzipSync"');
  });
});

// ---------------------------------------------------------------------------
// (c) exact pins.

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  version?: string;
}

const PINS = [
  { name: "@mujoco/mujoco", version: "4.2.0", field: "dependencies" },
  { name: "meshoptimizer", version: "1.3.0", field: "devDependencies" },
  { name: "pako", version: "3.0.3", field: "devDependencies" },
] as const;

const EXACT_SEMVER = /^\d+\.\d+\.\d+$/;

describe("static guard (c): meshoptimizer, pako and @mujoco/mujoco are pinned exactly", () => {
  const pkg = JSON.parse(readText("package.json")) as PackageJson;
  const lock = JSON.parse(readText("package-lock.json")) as { lockfileVersion: number; packages: Record<string, PackageJson> };

  for (const pin of PINS) {
    it(`${pin.name}: package.json ${pin.field} "${pin.version}" (exact), package-lock.json and node_modules agree`, () => {
      const declared = pkg[pin.field]?.[pin.name];
      expect(declared, `package.json ${pin.field}["${pin.name}"]`).toBe(pin.version);
      expect(declared, `package.json ${pin.name} must be an exact version (no ^, ~, x, *, range)`).toMatch(EXACT_SEMVER);
      const otherField = pin.field === "dependencies" ? "devDependencies" : "dependencies";
      expect(pkg[otherField]?.[pin.name], `package.json declares ${pin.name} in both dependencies and devDependencies`).toBeUndefined();

      expect(lock.lockfileVersion, "package-lock.json lockfileVersion (packages map needs v2+)").toBeGreaterThanOrEqual(2);
      expect(lock.packages[""]?.[pin.field]?.[pin.name], `package-lock.json root ${pin.field}["${pin.name}"]`).toBe(pin.version);
      expect(lock.packages[`node_modules/${pin.name}`]?.version, `package-lock.json node_modules/${pin.name} version`).toBe(pin.version);

      const installed = JSON.parse(readText(`node_modules/${pin.name}/package.json`)) as PackageJson;
      expect(installed.version, `installed node_modules/${pin.name} is stale; run npm ci`).toBe(pin.version);
    });
  }
});

// ---------------------------------------------------------------------------
// (d) generator script and typecheck coverage.

describe("static guard (d): assets:web script and tsconfig coverage of scripts/", () => {
  it('package.json "assets:web" runs scripts/build-web-assets.ts', () => {
    const pkg = JSON.parse(readText("package.json")) as PackageJson;
    const script = pkg.scripts?.["assets:web"];
    expect(script, 'package.json has no "assets:web" script').toBeDefined();
    expect(script, '"assets:web" must run scripts/build-web-assets.ts').toMatch(/(^|\s)(\.\/)?scripts\/build-web-assets\.ts(\s|$)/);
    expect(existsSync(repoPath("scripts/build-web-assets.ts")), "scripts/build-web-assets.ts is missing").toBe(true);
  });

  it("tsconfig.json include covers scripts/ (so npm run typecheck checks the generator)", () => {
    // tsconfig.json may contain comments and trailing commas (JSONC).
    const text = stripComments(readText("tsconfig.json")).replace(/,(\s*[}\]])/g, "$1");
    const tsconfig = JSON.parse(text) as { include?: string[]; exclude?: string[] };
    const include = tsconfig.include ?? [];
    const covers = include.some((p) => /^(\.\/)?scripts(\/|$)/.test(p) || p === "**/*" || p === "**/*.ts");
    expect(covers, `tsconfig.json include ${JSON.stringify(include)} does not cover scripts/`).toBe(true);
    const excluded = (tsconfig.exclude ?? []).filter((p) => /^(\.\/)?scripts(\/|$)/.test(p));
    expect(excluded, "tsconfig.json excludes scripts/").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (e) eslint determinism rules still cover src/sim/**.

describe("static guard (e): eslint.config.js still applies the determinism rules to src/sim/**", () => {
  const text = stripComments(readText("eslint.config.js"));

  it("a config block lists src/sim/** in files and carries the three no-restricted-* rules with their bans", () => {
    const filesMatch = /files:\s*\[([^\]]*)\]/g;
    let block: string | undefined;
    for (const m of text.matchAll(filesMatch)) {
      if (!/["']src\/sim\/\*\*(\/\*\.ts)?["']/.test(m[1]!)) continue;
      const start = m.index;
      const nextFiles = text.indexOf("files:", start + m[0].length);
      block = text.slice(start, nextFiles === -1 ? text.length : nextFiles);
    }
    expect(block, "eslint.config.js: no config block whose files list includes src/sim/**").toBeDefined();
    expect(block, "the src/sim block must also cover src/core/**").toMatch(/["']src\/core\/\*\*(\/\*\.ts)?["']/);
    for (const rule of ["no-restricted-properties", "no-restricted-globals", "no-restricted-syntax"]) {
      expect(block, `eslint src/sim block lost rule ${rule}`).toContain(`"${rule}"`);
    }
    expect(block, "no-restricted-properties must ban the NON_DETERMINISTIC_MATH list on Math").toMatch(/NON_DETERMINISTIC_MATH\.map/);
    expect(block, "Date.now / performance.now bans").toMatch(/object:\s*"Date",\s*property:\s*"now"/);
    expect(block, "performance.now ban").toMatch(/object:\s*"performance",\s*property:\s*"now"/);
    for (const g of ["Date", "performance", "crypto"]) expect(block, `no-restricted-globals lost ${g}`).toMatch(new RegExp(`name:\\s*"${g}"`));
    expect(block, "** operator ban").toContain("BinaryExpression[operator='**']");
    expect(block, "**= operator ban").toContain("AssignmentExpression[operator='**=']");
    expect(block, "for...in ban").toContain('"ForInStatement"');
  });

  it("NON_DETERMINISTIC_MATH still lists every banned Math function, and the rules are errors", () => {
    const list = /const NON_DETERMINISTIC_MATH = \[([\s\S]*?)\];/.exec(text)?.[1];
    expect(list, "eslint.config.js: NON_DETERMINISTIC_MATH array not found").toBeDefined();
    const names = [...list!.matchAll(/"(\w+)"/g)].map((m) => m[1]);
    const required = [
      "random", "exp", "expm1", "log", "log1p", "log2", "log10", "pow",
      "sin", "cos", "tan", "asin", "acos", "atan", "atan2",
      "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "cbrt", "hypot",
    ];
    expect(names, "NON_DETERMINISTIC_MATH lost an entry").toEqual(expect.arrayContaining(required));
    for (const rule of ["no-restricted-properties", "no-restricted-globals", "no-restricted-syntax"]) {
      expect(text, `${rule} must be "error"`).toMatch(new RegExp(`"${rule}":\\s*\\[\\s*"error"`));
    }
  });
});
