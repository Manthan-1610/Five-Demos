// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Determinism rules for the shared core and the simulation, src/core and
 * src/sim (design doc, "Determinism rules for the core"): one seeded
 * generator, no wall-clock time, and no Math functions whose results may
 * differ between JavaScript engines. Use src/core/rng.ts and
 * src/core/detmath.ts instead. Code that needs the clock (benchmarks) lives
 * outside src/, in bench/.
 *
 * Still allowed: abs, min, max, floor, ceil, round, trunc, sign, imul,
 * fround, clz32, whose results the ECMAScript spec defines exactly, and sqrt,
 * which IEEE 754 requires to be correctly rounded and which every shipping
 * engine implements that way (ECMAScript itself only calls it
 * implementation-approximated). The golden tests guard all of them.
 *
 * Math may only be used as `Math.<name>`, so aliases (`const M = Math`),
 * destructuring, `globalThis.Math` and computed access cannot slip past the
 * property ban. `**` is banned too: it is Math.pow under another name.
 */
const NON_DETERMINISTIC_MATH = [
  "random", "exp", "expm1", "log", "log1p", "log2", "log10", "pow",
  "sin", "cos", "tan", "asin", "acos", "atan", "atan2",
  "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "cbrt", "hypot",
];

export default tseslint.config(
  { ignores: ["node_modules/", "dist/", "coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/core/**/*.ts", "src/sim/**/*.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        ...NON_DETERMINISTIC_MATH.map((property) => ({
          object: "Math",
          property,
          message: `Math.${property} is banned in core/sim code: results may differ between engines or depend on hidden state. Use Rng (rng.ts) or detmath.ts.`,
        })),
        { object: "Date", property: "now", message: "No wall-clock time in core/sim code." },
        { object: "performance", property: "now", message: "No wall-clock time in core/sim code." },
      ],
      "no-restricted-globals": [
        "error",
        { name: "Date", message: "No wall-clock time in core/sim code." },
        { name: "performance", message: "No wall-clock time in core/sim code." },
        { name: "crypto", message: "Use the seeded Rng in core/sim code." },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "ForInStatement", message: "for...in order is not a determinism guarantee; iterate arrays by index." },
        { selector: "BinaryExpression[operator='**']", message: "** is Math.pow, which may differ between engines. Multiply explicitly." },
        { selector: "AssignmentExpression[operator='**=']", message: "**= is Math.pow, which may differ between engines. Multiply explicitly." },
        {
          selector: "Identifier[name='Math']:not(MemberExpression[computed=false] > Identifier.object)",
          message: "Use Math only as Math.<name>, so the determinism ban on Math functions can see the call.",
        },
        {
          selector: "MemberExpression[property.name='Math']",
          message: "Use Math only as Math.<name>, so the determinism ban on Math functions can see the call.",
        },
      ],
    },
  },
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  // Browser code (spike task 2): the src/web app and QA's Playwright e2e.
  // It may use the clock, DOM and Worker APIs; the determinism block above
  // does not list these paths (deterministic code belongs in src/sim). This
  // block adds no rules and changes no other block. Browser globals are
  // declared so plain .js files here would lint too (the TS configs already
  // turn no-undef off for .ts).
  {
    files: ["src/web/**", "e2e/**"],
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        self: "readonly",
        navigator: "readonly",
        performance: "readonly",
        requestAnimationFrame: "readonly",
        Worker: "readonly",
        DecompressionStream: "readonly",
        Response: "readonly",
        Blob: "readonly",
        URL: "readonly",
        fetch: "readonly",
        console: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
  },
  // Playwright output directories (generated, git-ignored).
  { ignores: ["test-results/", "playwright-report/", "blob-report/", "playwright/.cache/"] },
);
