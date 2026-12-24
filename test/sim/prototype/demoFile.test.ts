/**
 * QA (spike task 2, employee A): the demo file v1 as untrusted input.
 *
 * parseDemoFile must never throw; every hostile input below returns
 * { ok: false, error } with a non-empty one-line error. Valid files
 * round-trip export -> import -> export byte-identically. Prototype
 * pollution through "__proto__" / "constructor" keys is impossible.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEMO_FILE_FORMAT,
  DEMO_FILE_VERSION,
  MAX_DEMOS_PER_FILE,
  MAX_DEMO_FILE_BYTES,
  MAX_DEMO_TICKS,
  MAX_EE_STEP,
  STATE_ABS_MAX,
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  runScriptedDemo,
  serializeDemoFile,
  type ParseDemoFileResult,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { SAMPLE_FILES, TIMEOUT_MS, readRepoText } from "./helpersSim.js";

type Json = Record<string, unknown>;
type DemoJson = { actions: unknown[]; states: unknown[]; finalStateHash: unknown; endReason: unknown } & Json;

const validText = readRepoText(SAMPLE_FILES[0]!);

/** A deep, plain copy of the valid file as a mutable object. */
function base(): Json & { demos: DemoJson[] } {
  return JSON.parse(validText) as Json & { demos: DemoJson[] };
}

/** parseDemoFile wrapped so a throw fails the test instead of escaping it. */
function parse(input: unknown): ParseDemoFileResult {
  let result: ParseDemoFileResult | undefined;
  expect(() => {
    result = parseDemoFile(input);
  }).not.toThrow();
  return result!;
}

/** Asserts rejection with a non-empty one-line error; returns the error. */
function rejects(input: unknown, mention?: RegExp): string {
  const r = parse(input);
  expect(r.ok).toBe(false);
  if (r.ok) return "";
  expect(typeof r.error).toBe("string");
  expect(r.error.length).toBeGreaterThan(0);
  expect(r.error).not.toMatch(/[\r\n]/);
  if (mention !== undefined) expect(r.error).toMatch(mention);
  return r.error;
}

function accepts(input: unknown): void {
  const r = parse(input);
  if (!r.ok) throw new Error(`expected a valid file, got: ${r.error}`);
}

function mutated(edit: (f: Json & { demos: DemoJson[] }) => void): string {
  const f = base();
  edit(f);
  return JSON.stringify(f);
}

function demo0(f: { demos: DemoJson[] }): DemoJson {
  return f.demos[0]!;
}

describe("valid starting point", () => {
  it("the committed sample file parses, and its stringified copy too", () => {
    accepts(validText);
    accepts(JSON.stringify(base()));
  });

  it("documented limits", () => {
    expect(DEMO_FILE_FORMAT).toBe("five-demos/demos");
    expect(DEMO_FILE_VERSION).toBe(1);
    expect(MAX_DEMOS_PER_FILE).toBe(20);
    expect(MAX_DEMO_TICKS).toBe(3000);
    expect(MAX_DEMO_FILE_BYTES).toBe(8000000);
    expect(STATE_ABS_MAX).toBe(10);
    expect(MAX_EE_STEP).toBe(0.005);
  });
});

describe("rejects non-JSON and non-string input without throwing", () => {
  it.each([
    ["non-JSON text", "this is not json"],
    ["truncated JSON", validText.slice(0, 200)],
    ["empty string", ""],
    ["whitespace", "   \n "],
    ["JSON with a trailing comma", '{"format":"five-demos/demos",}'],
    ["deeply nested brackets", "[".repeat(200000)],
  ])("%s", (_name, text) => {
    rejects(text);
  });

  it.each([
    ["undefined", undefined],
    ["number 42", 42],
    ["null", null],
    ["an object", { format: "five-demos/demos" }],
    ["an array", []],
    ["a Uint8Array", new TextEncoder().encode(validText)],
  ])("non-string input: %s", (_name, value) => {
    rejects(value);
  });

  it.each([
    ["root array", "[]"],
    ["root string", '"five-demos/demos"'],
    ["root number", "1"],
    ["root null", "null"],
    ["root true", "true"],
  ])("JSON that is not an object: %s", (_name, text) => {
    rejects(text);
  });
});

describe("rejects wrong header values", () => {
  it("wrong format", () => {
    rejects(mutated((f) => (f.format = "five-demos/other")), /format/);
  });
  it("version 2 (error mentions version)", () => {
    rejects(mutated((f) => (f.version = 2)), /version/);
  });
  it("version as a string", () => {
    rejects(mutated((f) => (f.version = "1")), /version/);
  });
  it("wrong scene", () => {
    rejects(mutated((f) => (f.scene = "assets/scenes/so101_block_web.xml")), /scene/);
  });
  it("controlHz 25", () => {
    rejects(mutated((f) => (f.controlHz = 25)), /controlHz/);
  });
  it("physicsStepsPerTick 5", () => {
    rejects(mutated((f) => (f.physicsStepsPerTick = 5)), /physicsStepsPerTick/);
  });
  it.each([
    ["reversed", (l: string[]) => [...l].reverse()],
    ["one name changed", (l: string[]) => l.map((x, i) => (i === 0 ? "x" : x))],
    ["one name missing", (l: string[]) => l.slice(1)],
    ["one name extra", (l: string[]) => [...l, "extra"]],
  ])("wrong stateLayout / actionLayout: %s", (_name, change) => {
    rejects(mutated((f) => (f.stateLayout = change(f.stateLayout as string[]))), /stateLayout/);
    rejects(mutated((f) => (f.actionLayout = change(f.actionLayout as string[]))), /actionLayout/);
  });
  it.each([["unknown"], [""], [null], [1], [["hover-auto"]]])("unknown scheme %j", (scheme) => {
    rejects(mutated((f) => (f.scheme = scheme)), /scheme/);
  });
  it("every documented scheme is accepted", () => {
    for (const s of ["hover-auto", "fixed-low", "hover-drop"]) accepts(mutated((f) => (f.scheme = s)));
  });
});

describe("rejects oversize input and too many demos / ticks", () => {
  it("text longer than MAX_DEMO_FILE_BYTES (valid JSON padded with whitespace)", () => {
    const padded = validText + " ".repeat(MAX_DEMO_FILE_BYTES - validText.length + 1);
    expect(padded.length).toBe(MAX_DEMO_FILE_BYTES + 1);
    rejects(padded, /limit/);
    // Boundary: exactly at the limit is still accepted.
    accepts(padded.slice(0, MAX_DEMO_FILE_BYTES));
  });

  it("21 demos (limit 20); 20 demos accepted", () => {
    const one = (f: { demos: DemoJson[] }): DemoJson => ({ ...demo0(f), actions: demo0(f).actions.slice(0, 1), states: demo0(f).states.slice(0, 1) });
    rejects(
      mutated((f) => (f.demos = Array.from({ length: 21 }, () => one(f)))),
      /21 demos/,
    );
    accepts(mutated((f) => (f.demos = Array.from({ length: 20 }, () => one(f)))));
  });

  it("a demo with 3,001 ticks (limit 3,000); 3,000 accepted", () => {
    const stretch = (n: number) => (f: { demos: DemoJson[] }) => {
      const d = demo0(f);
      d.actions = Array.from({ length: n }, () => d.actions[0]);
      d.states = Array.from({ length: n }, () => d.states[0]);
    };
    rejects(mutated(stretch(3001)), /3001 ticks/);
    accepts(mutated(stretch(3000)));
  });

  it("a demo with 0 ticks", () => {
    rejects(
      mutated((f) => {
        demo0(f).actions = [];
        demo0(f).states = [];
      }),
      /at least 1 tick/,
    );
  });

  it("an empty demo list is accepted (0..20 demos documented)", () => {
    accepts(mutated((f) => (f.demos = [])));
  });
});

describe("rejects non-finite and out-of-range numbers", () => {
  it.each([["NaN"], ["Infinity"], ["-Infinity"], ["0"], ["1e-3"]])("string %j in an action and in a state", (s) => {
    rejects(mutated((f) => ((demo0(f).actions[0] as unknown[])[0] = s)), /expected a number/);
    rejects(mutated((f) => ((demo0(f).states[0] as unknown[])[4] = s)), /expected a number/);
  });

  it("null (what JSON.stringify makes of NaN) in an action and a state", () => {
    rejects(mutated((f) => ((demo0(f).actions[0] as unknown[])[1] = NaN)), /expected a number, got null/);
    rejects(mutated((f) => ((demo0(f).states[0] as unknown[])[0] = Infinity)), /expected a number, got null/);
  });

  it("1e400 / -1e400 literals (parse to +-Infinity)", () => {
    const a = validText.replace('"actions":[[0,0,0]', '"actions":[[1e400,0,0]');
    expect(a).not.toBe(validText);
    rejects(a, /not finite/);
    // Same-width replacement of the first number of state row 0.
    const firstState = JSON.stringify(demo0(base()).states[0]);
    const swapped = validText.replace(firstState, firstState.replace(/^\[[^,]+,/, "[-1e400,"));
    expect(swapped).not.toBe(validText);
    rejects(swapped, /not finite/);
  });

  it("|state| > STATE_ABS_MAX rejected; exactly STATE_ABS_MAX accepted", () => {
    rejects(mutated((f) => ((demo0(f).states[0] as number[])[4] = 10.000001)), /exceeds 10/);
    rejects(mutated((f) => ((demo0(f).states[0] as number[])[8] = -1e6)), /exceeds 10/);
    accepts(mutated((f) => ((demo0(f).states[0] as number[])[4] = STATE_ABS_MAX)));
    accepts(mutated((f) => ((demo0(f).states[0] as number[])[5] = -STATE_ABS_MAX)));
  });

  it.each([[0.5], [2], [-1], [true], ["1"], [null], [[1]]])("gripper action %j", (g) => {
    rejects(mutated((f) => ((demo0(f).actions[3] as unknown[])[2] = g)));
  });

  it.each([[0.5], [2], [-1], [true], ["0"]])("gripper_closed state %j", (g) => {
    rejects(mutated((f) => ((demo0(f).states[3] as unknown[])[3] = g)));
  });

  it("gripper action / state exactly 0 or 1 accepted", () => {
    accepts(mutated((f) => ((demo0(f).actions[3] as number[])[2] = 1)));
    accepts(mutated((f) => ((demo0(f).states[3] as number[])[3] = 1)));
  });

  it.each([[0.0051], [-0.0051], [-1], [1], [0.005000001]])("dx or dy %j beyond the 0.005 clamp", (v) => {
    rejects(mutated((f) => ((demo0(f).actions[0] as number[])[0] = v)), /exceeds the per-tick limit/);
    rejects(mutated((f) => ((demo0(f).actions[0] as number[])[1] = v)), /exceeds the per-tick limit/);
  });

  it("dx, dy exactly +-0.005 accepted", () => {
    accepts(
      mutated((f) => {
        (demo0(f).actions[0] as number[])[0] = MAX_EE_STEP;
        (demo0(f).actions[0] as number[])[1] = -MAX_EE_STEP;
      }),
    );
  });
});

describe("rejects wrong shapes", () => {
  it.each([
    ["action row of 2", "actions", 2],
    ["action row of 4", "actions", 4],
    ["state row of 8", "states", 8],
    ["state row of 10", "states", 10],
    ["state row of 0", "states", 0],
  ] as const)("%s", (_name, key, len) => {
    rejects(
      mutated((f) => {
        const rows = demo0(f)[key] as number[][];
        const row = rows[2]!;
        rows[2] = len <= row.length ? row.slice(0, len) : [...row, ...Array.from({ length: len - row.length }, () => 0)];
      }),
      /expected \d+ numbers/,
    );
  });

  it("states and actions of different lengths (either way)", () => {
    rejects(mutated((f) => (demo0(f).states = demo0(f).states.slice(1))), /rows/);
    rejects(mutated((f) => (demo0(f).actions = demo0(f).actions.slice(1))), /rows/);
  });

  it("a row that is not an array, a demo that is not an object", () => {
    rejects(mutated((f) => (demo0(f).actions[1] = { 0: 0, 1: 0, 2: 0, length: 3 })));
    rejects(mutated((f) => (demo0(f).states[1] = "0,0,0,0,0,0,0,0,0")));
    rejects(mutated((f) => (f.demos[1] = [] as unknown as DemoJson)));
    rejects(mutated((f) => (f.demos[1] = null as unknown as DemoJson)));
    rejects(mutated((f) => (demo0(f).actions = "[]" as unknown as unknown[])));
  });

  it.each([["an object", { 0: {} }], ["a string", "[]"], ["null", null], ["a number", 5]])("demos is %s", (_name, v) => {
    rejects(mutated((f) => ((f as Json).demos = v)), /demos/);
  });

  const rootKeys = ["format", "version", "scene", "controlHz", "physicsStepsPerTick", "scheme", "stateLayout", "actionLayout", "demos"];
  it.each(rootKeys.map((k) => [k]))("root key %s missing", (key) => {
    rejects(mutated((f) => delete (f as Json)[key]), new RegExp(key));
  });

  const demoKeys = ["actions", "states", "finalStateHash", "endReason"];
  it.each(demoKeys.map((k) => [k]))("demo key %s missing", (key) => {
    rejects(mutated((f) => delete (demo0(f) as Json)[key]), new RegExp(key));
  });

  it("extra keys at the root and in a demo", () => {
    rejects(mutated((f) => ((f as Json).extra = 1)), /unknown key "extra"/);
    rejects(mutated((f) => ((f as Json).comment = "hello")), /unknown key/);
    rejects(mutated((f) => ((demo0(f) as Json).extra = 1)), /unknown key "extra"/);
    rejects(mutated((f) => ((demo0(f) as Json).seed = 3)), /unknown key/);
  });

  it.each([
    ["uppercase", "1808BAF5708E8723"],
    ["15 hex digits", "1808baf5708e872"],
    ["17 hex digits", "1808baf5708e87230"],
    ["non-hex character", "1808baf5708e872g"],
    ["empty", ""],
    ["trailing newline", "1808baf5708e8723\n"],
    ["a number", 1808],
    ["null", null],
  ])("finalStateHash %s", (_name, h) => {
    rejects(mutated((f) => (demo0(f).finalStateHash = h)), /finalStateHash/);
  });

  it.each([["done"], [""], ["Success"], [1], [null], [["success"]]])("endReason %j", (r) => {
    rejects(mutated((f) => (demo0(f).endReason = r)), /endReason/);
  });

  it("every documented endReason accepted", () => {
    for (const r of ["finish", "success", "cap"]) accepts(mutated((f) => (demo0(f).endReason = r)));
  });
});

describe("__proto__ / constructor / prototype keys are harmless", () => {
  const firstDemoStart = '\n{"actions"';
  const cases: [string, string][] = [
    ["__proto__ at the root", validText.replace('{"format"', '{"__proto__":{"polluted":1},"format"')],
    ["__proto__ at the root, last", validText.replace(/\]\}\n$/, '],"__proto__":{"polluted":1}}\n')],
    ["__proto__ in a demo", validText.replace(firstDemoStart, '\n{"__proto__":{"polluted":1},"actions"')],
    ["__proto__ inside a state row's place", validText.replace('"states":[[', '"states":[{"__proto__":{"polluted":1}},[')],
    ["constructor at the root", validText.replace('{"format"', '{"constructor":{"prototype":{"polluted":1}},"format"')],
    ["constructor in a demo", validText.replace(firstDemoStart, '\n{"constructor":{"prototype":{"polluted":1}},"actions"')],
    ["prototype at the root", validText.replace('{"format"', '{"prototype":{"polluted":1},"format"')],
    ["prototype in a demo", validText.replace(firstDemoStart, '\n{"prototype":{"polluted":1},"actions"')],
    ["__proto__ replacing the demos array", validText.replace('"demos":[', '"__proto__":[').replace(/\]\}\n$/, '],"demos":[]}\n')],
  ];

  it.each(cases)("%s", (_name, text) => {
    expect(text).not.toBe(validText);
    rejects(text);
  });

  it("Object.prototype was not polluted by any of the above", () => {
    for (const [, text] of cases) parse(text);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
    expect((Object as unknown as Record<string, unknown>).polluted).toBeUndefined();
    expect(([] as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("the error names the offending key", () => {
    expect(rejects(cases[0]![1])).toMatch(/__proto__/);
    expect(rejects(cases[4]![1])).toMatch(/constructor/);
  });
});

describe("round trip export -> import -> export is byte-identical", () => {
  it.each(SAMPLE_FILES.map((f) => [f]))("%s", (file) => {
    const text = readRepoText(file);
    const p1 = parse(text);
    if (!p1.ok) throw new Error(p1.error);
    const out = serializeDemoFile(p1.demos, p1.scheme);
    expect(out).toBe(text);
    const p2 = parse(out);
    if (!p2.ok) throw new Error(p2.error);
    expect(p2.scheme).toBe(p1.scheme);
    expect(p2.demos).toEqual(p1.demos);
    expect(serializeDemoFile(p2.demos, p2.scheme)).toBe(text);
  });

  it("an empty demo list round-trips", () => {
    const text = serializeDemoFile([], "hover-auto");
    const p = parse(text);
    if (!p.ok) throw new Error(p.error);
    expect(p.demos).toEqual([]);
    expect(serializeDemoFile(p.demos, p.scheme)).toBe(text);
  });
});

describe("session export / import with a freshly recorded demo", () => {
  let scene: PrototypeSceneExt;
  let session: PrototypeSessionExt;

  beforeAll(async () => {
    const mj = await loadMujoco();
    scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
    session = createPrototypeSession(scene);
    runScriptedDemo(session, planScriptedDemo(41, "right"));
  }, TIMEOUT_MS);

  afterAll(() => {
    scene?.delete();
  });

  it("exportDemos -> parseDemoFile -> serializeDemoFile is byte-identical", () => {
    const exported = session.exportDemos();
    const p = parse(exported);
    if (!p.ok) throw new Error(p.error);
    expect(p.scheme).toBe("hover-auto");
    expect(p.demos.length).toBe(1);
    expect(serializeDemoFile(p.demos, p.scheme)).toBe(exported);
    expect(p.demos[0]!.finalStateHash).toBe(session.demos()[0]!.finalStateHash);
  });

  it("importDemos refuses invalid files without throwing and keeps the demo list", () => {
    const before = session.exportDemos();
    const bad: unknown[] = [
      "not json",
      "",
      validText.replace('"version":1', '"version":2'),
      validText.replace('{"format"', '{"__proto__":{"polluted":1},"format"'),
      validText.replace('"scheme":"hover-auto"', '"scheme":"hover-drop"'), // valid file, wrong scheme for this scene
      undefined,
      42,
      null,
    ];
    for (const text of bad) {
      let r: ReturnType<PrototypeSessionExt["importDemos"]> | undefined;
      expect(() => {
        r = session.importDemos(text as string);
      }).not.toThrow();
      expect(r!.ok).toBe(false);
      if (!r!.ok) {
        expect(r!.error.length).toBeGreaterThan(0);
        expect(r!.error).not.toMatch(/[\r\n]/);
      }
    }
    expect(session.demoCount).toBe(1);
    expect(session.exportDemos()).toBe(before);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("importDemos refuses while recording; a valid import replaces the list", () => {
    const exported = session.exportDemos();
    session.startDemo();
    const r1 = session.importDemos(validText);
    expect(r1.ok).toBe(false);
    session.finishDemo(); // 0 ticks: nothing kept
    expect(session.demoCount).toBe(1);
    const r2 = session.importDemos(validText);
    expect(r2).toEqual({ ok: true, count: 5 });
    expect(session.demoCount).toBe(5);
    expect(session.exportDemos()).toBe(validText);
    expect(session.importDemos(exported)).toEqual({ ok: true, count: 1 });
    expect(session.exportDemos()).toBe(exported);
  });
});
