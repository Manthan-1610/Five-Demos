import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The code whose results must be the same in every browser may only use Math
 * functions that ECMAScript defines exactly; Math.sin, Math.exp, ** and others
 * may differ between engines. MuJoCo's WebAssembly must bring its own.
 */

const EXACT = ["abs", "min", "max", "floor", "ceil", "round", "trunc", "sign", "imul", "fround", "clz32", "sqrt"];

const url = (repoRelative: string): URL => new URL(`../../${repoRelative}`, import.meta.url);
const read = (repoRelative: string): string => readFileSync(url(repoRelative), "utf8");

/**
 * Math members named in the code (comments do not count), and every use the
 * names cannot vouch for: Math["sin"], const { sin } = Math, passing Math on,
 * globalThis["Math"], and the ** and **= operators.
 */
function mathUses(source: string): { members: string[]; problems: string[] } {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.ES2022, true);
  const members = new Set<string>();
  const problems: string[] = [];
  const visit = (node: ts.Node): void => {
    const where = (): string => `line ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.parent.getText().slice(0, 80)}`;
    if (ts.isIdentifier(node) && node.text === "Math") {
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) members.add(node.parent.name.text);
      else problems.push(where());
    } else if (ts.isStringLiteralLike(node) && node.text === "Math") problems.push(where());
    else if (node.kind === ts.SyntaxKind.AsteriskAsteriskToken || node.kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken) problems.push(where());
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { members: [...members].sort(), problems };
}

/** What a source text uses beyond the exact functions; empty when it is clean. */
function inexactMath(source: string): string[] {
  const { members, problems } = mathUses(source);
  return [...members.filter((m) => !EXACT.includes(m)).map((m) => `Math.${m}`), ...problems];
}

const C_MATH = ["sincos", "exp2", "exp10", "fmod", "remainder", "tgamma", "lgamma", "erf", "erfc"];
const MATH_NAMES = new Set([...Object.getOwnPropertyNames(Math), ...C_MATH]);

interface WasmImport {
  readonly module: string;
  readonly name: string;
}
/** The root tsconfig.json has no DOM types, so WebAssembly is typed here. */
const wasm = (globalThis as unknown as { WebAssembly: { Module: { new (bytes: Uint8Array): object; imports(module: object): WasmImport[] } } }).WebAssembly;

/** Imports named like a Math function: sin, sinf, emscripten_math_sin, Math_sin, or anything from a module "Math". */
function mathImports(imports: readonly WasmImport[]): string[] {
  return imports
    .filter(({ module, name }) => {
      const bare = name.replace(/^_*(emscripten_math_|Math_|Math\.)?/, "");
      return /math/i.test(module) || /(^|_)math(_|\.|$)/i.test(name) || MATH_NAMES.has(bare) || (/[fl]$/.test(bare) && MATH_NAMES.has(bare.slice(0, -1)));
    })
    .map(({ module, name }) => `${module}.${name}`);
}

describe("Math functions in the code the goldens run", () => {
  const tsFiles = (dir: string): string[] =>
    readdirSync(url(dir), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `${dir}${f.split("\\").join("/")}`);
  const files = [
    ...tsFiles("src/core/"),
    ...tsFiles("src/sim/"),
    "test/fixtures/planarTask.ts",
    "src/web/selfcheck/workloads.ts",
    "src/web/selfcheck/goldens.ts",
    "src/web/selfcheck/plan.ts",
  ];

  it("only functions with an exactly defined result, and no **", () => {
    expect(files).toEqual(expect.arrayContaining(["src/core/detmath.ts", "src/core/train.ts", "src/sim/index.ts", "src/sim/prototype.ts"]));
    const found = files.flatMap((f) => inexactMath(read(f)).map((use) => `${f}: ${use}`));
    expect(found).toEqual([]);
    // The check sees the calls that are there.
    expect(files.flatMap((f) => mathUses(read(f)).members)).toEqual(expect.arrayContaining(["sqrt", "imul", "floor"]));
  });

  it.each([
    ["const y = Math.sin(x);", "Math.sin"],
    ["const f = Math.exp;", "Math.exp"],
    ['const y = Math["sin"](x);', 'Math["sin"]'],
    ["const { sin } = Math;", "{ sin } = Math"],
    ["const M = Math;", "M = Math"],
    ["const y = globalThis.Math.sqrt(x);", "globalThis.Math"],
    ['const M = globalThis["Math"];', 'globalThis["Math"]'],
    ["const y = x ** 2;", "x ** 2"],
    ["x **= 2;", "x **= 2"],
  ])("flags %s", (source, use) => {
    expect(inexactMath(`// a comment\n${source}\n`).join("; ")).toContain(use);
  });

  it("ignores comments and other strings", () => {
    expect(inexactMath('/** Math.sin and x ** 2 */ const y = Math.sqrt(2); // Math.exp\nconst s = "no Math.sin";')).toEqual([]);
  });
});

describe("mujoco.wasm", () => {
  it("imports no Math function", () => {
    const imports = wasm.Module.imports(new wasm.Module(readFileSync(url("node_modules/@mujoco/mujoco/mujoco.wasm"))));
    // The import names are readable, not minified; otherwise the next check would say nothing.
    expect(imports.map((i) => i.name)).toEqual(expect.arrayContaining(["emscripten_get_now", "emscripten_resize_heap"]));
    expect(mathImports(imports)).toEqual([]);
  });

  it("the import check flags Math functions and nothing that only looks like one", () => {
    const names = (...list: string[]): WasmImport[] => list.map((name) => ({ module: "env", name }));
    expect(mathImports(names("emscripten_math_sin", "Math_pow", "_exp", "atan2f", "log"))).toEqual([
      "env.emscripten_math_sin", "env.Math_pow", "env._exp", "env.atan2f", "env.log",
    ]);
    expect(mathImports([{ module: "Math", name: "a" }])).toEqual(["Math.a"]);
    expect(mathImports(names("_emval_as", "_emscripten_throw_longjmp", "invoke_ddd", "exit", "clock_time_get"))).toEqual([]);
  });
});
