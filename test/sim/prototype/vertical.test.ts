/**
 * QA (week 2, day 2): the vertical state machine (src/sim/vertical.ts): its
 * start state against the scene's home keyframe, the length of its sequences,
 * and that src holds no second copy of the rule.
 */
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CTRL_GRIPPER,
  GRASP_Z,
  GRIPPER_OPEN,
  HOME_EE,
  HOVER_Z,
  PLACE_Z,
  VERTICAL_SCHEMES,
  VerticalMachine,
  loadMujoco,
  loadPrototypeScene,
  type PrototypeSceneExt,
  type VerticalScheme,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import * as prototypeModule from "../../../src/sim/prototype.js";
import type { AutoPhase as PrototypeAutoPhase, VerticalScheme as PrototypeVerticalScheme } from "../../../src/sim/prototype.js";
import * as verticalModule from "../../../src/sim/vertical.js";
import { TIMEOUT_MS, repoPath } from "./helpersSim.js";
import { rangeError } from "./helpersTraining.js";

/** Everything the machine shows, in one comparable value. */
const view = (m: VerticalMachine) => ({ z: m.z, phase: m.phase, active: m.sequenceActive, command: m.gripperClosed, jaw: m.jawClosed });
const START = { z: HOME_EE[2], phase: "idle", active: false, command: false, jaw: false };

describe("start state: the scene's home keyframe and a fresh machine agree", () => {
  const scenes = new Map<VerticalScheme, PrototypeSceneExt>();

  beforeAll(async () => {
    const mj = await loadMujoco();
    const files = readPrototypeSceneFiles();
    for (const scheme of VERTICAL_SCHEMES) scenes.set(scheme, loadPrototypeScene(mj, files, { scheme }));
  }, TIMEOUT_MS);

  afterAll(() => {
    for (const s of scenes.values()) s.delete();
  });

  it.each(VERTICAL_SCHEMES)(
    "%s: after loading, and after a reset in the middle of a close",
    (scheme) => {
      const scene = scenes.get(scheme)!;
      const sceneView = () => ({
        z: scene.commandedPosition()[2],
        phase: scene.autoPhase(),
        active: scene.autoSequenceActive(),
        command: scene.gripperClosed(),
        jaw: scene.jawClosed(),
      });
      expect(view(new VerticalMachine(scheme))).toEqual(START);
      expect(sceneView()).toEqual(START);
      for (let t = 0; t < 20; t++) scene.tick([0, 0, 1]);
      expect(sceneView()).not.toEqual(START);
      scene.reset();
      expect(sceneView()).toEqual(START);
      // The keyframe itself, not only what the controller made of it: jaws open, hand at HOME_EE.
      expect(scene.ctrlTargets()[CTRL_GRIPPER]).toBe(GRIPPER_OPEN);
      expect(Math.abs(scene.eePosition()[2]! - HOME_EE[2])).toBeLessThan(0.001);
    },
    TIMEOUT_MS,
  );
});

describe("VerticalMachine", () => {
  it("rejects an unknown scheme with a RangeError that names it", () => {
    expect(rangeError(() => new VerticalMachine("hover" as VerticalScheme)).message).toContain('"hover"');
    rangeError(() => new VerticalMachine(undefined as unknown as VerticalScheme));
  });

  it("prototype.ts re-exports the same objects and types", () => {
    expect(prototypeModule.VERTICAL_SCHEMES).toBe(verticalModule.VERTICAL_SCHEMES);
    expect(prototypeModule.DEFAULT_VERTICAL_SCHEME).toBe(verticalModule.DEFAULT_VERTICAL_SCHEME);
    // Checked by the type checker: each type can be used as the other.
    const scheme: PrototypeVerticalScheme = verticalModule.DEFAULT_VERTICAL_SCHEME;
    const back: verticalModule.VerticalScheme = scheme;
    const phase: PrototypeAutoPhase = new VerticalMachine(back).phase;
    expect(phase satisfies verticalModule.AutoPhase).toBe("idle");
  });

  /**
   * [scheme, gripper, ticks the sequence runs after the change tick, first tick after it on which
   * the jaws have changed, lowest height]. The two hover-auto rows are measured facts of the
   * committed demos (47 automatic ticks per change on average).
   */
  it.each([
    ["hover-auto", 1, 48, 17, GRASP_Z],
    ["hover-auto", 0, 46, 16, PLACE_Z],
    ["hover-drop", 1, 48, 17, GRASP_Z],
    ["hover-drop", 0, 0, 1, HOVER_Z],
  ] as const)("%s, gripper to %i: %i automatic ticks, jaws change after %i, lowest height %f", (scheme, gripper, ticks, jawAt, low) => {
    const m = new VerticalMachine(scheme);
    m.reset(gripper === 0);
    expect(m.tick(gripper)).toBe(true);
    let jaw = 1;
    let active = 0;
    let lowest = m.z;
    while (m.jawClosed !== (gripper === 1)) {
      expect(m.tick(gripper)).toBe(false);
      active++;
      jaw++;
      lowest = Math.min(lowest, m.z);
    }
    while (m.sequenceActive) {
      // The opposite command during the sequence is ignored.
      expect(m.tick(1 - gripper)).toBe(false);
      active++;
      lowest = Math.min(lowest, m.z);
    }
    expect({ active, jaw, lowest }).toEqual({ active: ticks, jaw: jawAt, lowest: low });
    expect(view(m)).toEqual({ z: HOVER_Z, phase: "idle", active: false, command: gripper === 1, jaw: gripper === 1 });
    expect(m.tick(1 - gripper)).toBe(true); // accepted on the first free tick
  });

  it("fixed-low: goes down to grasp height once, has no sequence, and the jaws follow at once", () => {
    const m = new VerticalMachine("fixed-low");
    for (let t = 0; t < 40; t++) {
      const g = t % 3 === 0 ? 1 : 0;
      expect(m.tick(g)).toBe(t % 3 !== 2); // 1 0 0 1 0 0 ...
      expect(m.sequenceActive).toBe(false);
      expect(m.jawClosed).toBe(g === 1);
      expect(m.z).toBeCloseTo(Math.max(GRASP_Z, HOVER_Z - 0.002 * (t + 1)), 12);
    }
    expect(m.z).toBe(GRASP_Z);
  });

  it.each(VERTICAL_SCHEMES)("%s: a gripper value other than exactly 0 or 1 keeps the command", (scheme) => {
    for (const closed of [false, true]) {
      const m = new VerticalMachine(scheme);
      m.reset(closed);
      expect(view(m)).toEqual({ ...START, command: closed, jaw: closed });
      for (const g of [0.5, 0.999999, 1.000001, 2, -1, NaN, Infinity, undefined]) {
        expect(m.tick(g)).toBe(false);
        expect([m.gripperClosed, m.jawClosed, m.phase]).toEqual([closed, closed, "idle"]);
      }
      expect(m.tick(-0)).toBe(closed); // -0 is 0
    }
  });
});

// ---------------------------------------------------------------------------
// One copy of the rule.

/** Identifiers and string literals in the code of a source text (comments do not count), except import and export lists. */
function namesUsed(source: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) out.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest));
  return out;
}

describe("one copy of the vertical rule in src", () => {
  /** Only vertical.ts may use these; control.ts defines them. */
  const RULE_CONSTANTS = ["Z_STEP", "GRASP_Z", "PLACE_Z"];
  const PHASES = ["descend", "actuate", "lift"];

  it("the search sees code, but not comments and import lists", () => {
    const names = namesUsed('import { Z_STEP } from "./control.js";\n// GRASP_Z\nexport { PLACE_Z } from "./control.js";\nconst a = c.ACTUATE_TICKS; if (p === "lift") b(Z_STEP);');
    expect(names).toEqual(expect.arrayContaining(["ACTUATE_TICKS", "lift", "Z_STEP"]));
    expect(names).not.toContain("GRASP_Z");
    expect(names).not.toContain("PLACE_Z");
  });

  it("the timing constants and phases are used only in vertical.ts", () => {
    const files = readdirSync(repoPath("src"), { recursive: true, encoding: "utf8" })
      .map((f) => `src/${f.replaceAll("\\", "/")}`)
      .filter((f) => /\.[cm]?tsx?$/.test(f));
    expect(files).toEqual(expect.arrayContaining(["src/sim/vertical.ts", "src/sim/prototype.ts", "src/sim/training.ts", "src/web/worker.ts"]));
    const users: Record<string, string[]> = {};
    for (const file of files) {
      for (const name of new Set(namesUsed(readFileSync(repoPath(file), "utf8")))) {
        if ([...RULE_CONSTANTS, ...PHASES, "ACTUATE_TICKS"].includes(name)) (users[name] ??= []).push(file);
      }
    }
    for (const name of RULE_CONSTANTS) expect(users[name]!.sort(), name).toEqual(["src/sim/control.ts", "src/sim/vertical.ts"]);
    for (const name of PHASES) expect(users[name], name).toEqual(["src/sim/vertical.ts"]);
    // scriptedDemos.ts lets its scripted operator wait that long after a close; it does not step the rule.
    expect(users["ACTUATE_TICKS"]!.sort()).toEqual(["src/sim/control.ts", "src/sim/scriptedDemos.ts", "src/sim/vertical.ts"]);
    const scripted = namesUsed(readFileSync(repoPath("src/sim/scriptedDemos.ts"), "utf8"));
    expect(scripted.filter((n) => n === "ACTUATE_TICKS")).toHaveLength(1);
  });
});
