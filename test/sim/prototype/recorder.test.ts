/**
 * QA (spike task 2, employee A): recorder layout acceptance criteria.
 *
 * - demosToDataset(...) passes src/core validateDataset; sizes, count,
 *   binaryOutputs and row order match the documented layout;
 * - gripper action targets and the gripper_closed state are exactly 0 or 1;
 * - one recorded row = one 50 Hz tick = exactly 4 physics steps (shown
 *   behaviourally against an independent raw MjData);
 * - every demo starts from the same keyframe-"home" state.
 */
import type { MjData, MjModel } from "@mujoco/mujoco";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashFloat64, validateDataset } from "../../../src/core/index.js";
import {
  ACTION_LAYOUT,
  ACTION_SIZE,
  CONTROL_HZ,
  GRIPPER_ACTION_INDEX,
  HOME_EE,
  PHYSICS_STEPS_PER_TICK,
  STATE_GRIPPER_INDEX,
  STATE_LAYOUT,
  STATE_SIZE,
  createPrototypeSession,
  demosToDataset,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  planScriptedDemo,
  runScriptedDemo,
  type MujocoModule,
  type PrototypeSceneExt,
  type PrototypeSessionExt,
  type RecordedDemo,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { DOCUMENTED_HOME_HASH, SAMPLE_FILES, TIMEOUT_MS, compileRawPrototypeModel, rawHomeData, readRepoText } from "./helpersSim.js";

let mj: MujocoModule;
let scene: PrototypeSceneExt;
let session: PrototypeSessionExt;
/** Two scripted demos recorded here: seed 11 "same", seed 12 "left". */
let scripted: RecordedDemo[];
/** The two committed sample files (bench:proto), parsed. */
let sampleDemos: { file: string; demos: RecordedDemo[] }[];

beforeAll(async () => {
  mj = await loadMujoco();
  scene = loadPrototypeScene(mj, readPrototypeSceneFiles());
  session = createPrototypeSession(scene);
  scripted = [];
  for (const [seed, family] of [
    [11, "same"],
    [12, "left"],
  ] as const) {
    scripted.push(runScriptedDemo(session, planScriptedDemo(seed, family)).demo);
  }
  sampleDemos = SAMPLE_FILES.map((file) => {
    const parsed = parseDemoFile(readRepoText(file));
    if (!parsed.ok) throw new Error(`${file}: ${parsed.error}`);
    return { file, demos: parsed.demos };
  });
}, TIMEOUT_MS);

afterAll(() => {
  scene?.delete();
});

describe("documented layout", () => {
  it("STATE_LAYOUT / ACTION_LAYOUT names, order and sizes match src/sim/README.md", () => {
    expect([...STATE_LAYOUT]).toEqual(["ee_x", "ee_y", "ee_z", "gripper_closed", "block_x", "block_y", "block_z", "target_x", "target_y"]);
    expect([...ACTION_LAYOUT]).toEqual(["dx", "dy", "gripper"]);
    expect(STATE_SIZE).toBe(9);
    expect(ACTION_SIZE).toBe(3);
    expect(STATE_LAYOUT.length).toBe(STATE_SIZE);
    expect(ACTION_LAYOUT.length).toBe(ACTION_SIZE);
    expect(STATE_GRIPPER_INDEX).toBe(3);
    expect(STATE_LAYOUT[STATE_GRIPPER_INDEX]).toBe("gripper_closed");
    expect(GRIPPER_ACTION_INDEX).toBe(2);
    expect(ACTION_LAYOUT[GRIPPER_ACTION_INDEX]).toBe("gripper");
  });
});

describe("demosToDataset output passes src/core validateDataset", () => {
  function checkDataset(demos: readonly RecordedDemo[]): void {
    const ds = demosToDataset(demos);
    expect(() => validateDataset(ds)).not.toThrow();
    const total = demos.reduce((n, d) => n + d.actions.length, 0);
    expect(total).toBeGreaterThan(0);
    expect(ds.count).toBe(total);
    expect(ds.inputSize).toBe(STATE_SIZE);
    expect(ds.outputSize).toBe(ACTION_SIZE);
    expect(ds.inputs.length).toBe(ds.count * ds.inputSize);
    expect(ds.targets.length).toBe(ds.count * ds.outputSize);
    expect(ds.binaryOutputs).toEqual([GRIPPER_ACTION_INDEX]);
    // Rows in demo order, tick order; values copied unchanged.
    let row = 0;
    for (const d of demos) {
      expect(d.states.length).toBe(d.actions.length);
      for (let k = 0; k < d.actions.length; k++) {
        const s = d.states[k]!;
        const a = d.actions[k]!;
        expect(s.length).toBe(STATE_SIZE);
        expect(a.length).toBe(ACTION_SIZE);
        for (let c = 0; c < STATE_SIZE; c++) {
          if (!Object.is(ds.inputs[row * STATE_SIZE + c], s[c])) throw new Error(`input row ${row} col ${c} differs`);
        }
        for (let c = 0; c < ACTION_SIZE; c++) {
          if (!Object.is(ds.targets[row * ACTION_SIZE + c], a[c])) throw new Error(`target row ${row} col ${c} differs`);
        }
        row++;
      }
    }
    expect(row).toBe(ds.count);
    // Binary columns: exactly 0 or 1.
    for (let r = 0; r < ds.count; r++) {
      const g = ds.targets[r * ACTION_SIZE + GRIPPER_ACTION_INDEX]!;
      if (g !== 0 && g !== 1) throw new Error(`gripper target ${g} at row ${r}`);
      const sg = ds.inputs[r * STATE_SIZE + STATE_GRIPPER_INDEX]!;
      if (sg !== 0 && sg !== 1) throw new Error(`gripper_closed state ${sg} at row ${r}`);
    }
  }

  it("freshly recorded scripted demos (seed 11 same, seed 12 left)", () => {
    expect(scripted.length).toBe(2);
    checkDataset(scripted);
    // The grasp actually happened: the gripper column has both values.
    for (const d of scripted) {
      const g = new Set(d.actions.map((a) => a[GRIPPER_ACTION_INDEX]));
      expect(g).toEqual(new Set([0, 1]));
      const sg = new Set(d.states.map((s) => s[STATE_GRIPPER_INDEX]));
      expect(sg).toEqual(new Set([0, 1]));
    }
  });

  it("each committed sample file, and all demos combined", () => {
    const all: RecordedDemo[] = [...scripted];
    for (const { demos } of sampleDemos) {
      expect(demos.length).toBe(5);
      checkDataset(demos);
      all.push(...demos);
    }
    checkDataset(all);
  });

  it("no ticks at all throws the documented RangeError", () => {
    expect(() => demosToDataset([])).toThrow(RangeError);
    const empty: RecordedDemo = { actions: [], states: [], finalStateHash: "0000000000000000", endReason: "finish" };
    expect(() => demosToDataset([empty, empty])).toThrow(RangeError);
  });
});

describe("50 Hz sampling: one recorded row = 4 physics steps of 0.005 s", () => {
  it("constants: PHYSICS_STEPS_PER_TICK 4, timestep 0.005, CONTROL_HZ 50", () => {
    expect(PHYSICS_STEPS_PER_TICK).toBe(4);
    expect(scene.timestep).toBe(0.005);
    expect(CONTROL_HZ).toBe(50);
    expect(PHYSICS_STEPS_PER_TICK * scene.timestep).toBeCloseTo(1 / CONTROL_HZ, 15);
  });

  it(
    "an independent raw MjData doing exactly 4 mj_step per recorded row (same ctrl) matches stateHash after every row; 3 or 5 steps do not",
    () => {
      // Protocol: the scene sets ctrl once per tick, then runs its physics steps.
      // After each session tick we copy the scene's ctrl targets into a raw MjData
      // of an independently compiled model and run exactly 4 mj_step. If the hash
      // (qpos, qvel, act, [time]) matches after every row, each row is exactly 4
      // steps; data.time also equals 4 * rows * timestep (summed step by step).
      const model: MjModel = compileRawPrototypeModel(mj);
      const datas: MjData[] = [];
      try {
        const raw4 = rawHomeData(mj, model);
        datas.push(raw4);
        const raw3 = rawHomeData(mj, model);
        datas.push(raw3);
        const raw5 = rawHomeData(mj, model);
        datas.push(raw5);
        const hashOf = (d: MjData): string =>
          hashFloat64(
            Float64Array.from(d.qpos as Float64Array),
            Float64Array.from(d.qvel as Float64Array),
            Float64Array.from(d.act as Float64Array),
            Float64Array.of(d.time),
          );
        const step = (d: MjData, ctrl: Float64Array, n: number): void => {
          (d.ctrl as Float64Array).set(ctrl);
          for (let s = 0; s < n; s++) mj.mj_step(model, d);
        };
        session.startDemo();
        expect(hashOf(raw4)).toBe(scene.stateHash());
        const rows = 150;
        let expectedTime = 0;
        let mismatch3 = 0;
        let mismatch5 = 0;
        for (let k = 0; k < rows; k++) {
          if (k === 0) session.setCursorTarget(0.21, 0);
          if (k === 30) session.toggleGripper();
          if (k === 100) session.setCursorTarget(0.28, 0.04);
          session.advance(1);
          const ctrl = scene.ctrlTargets();
          step(raw4, ctrl, 4);
          step(raw3, ctrl, 3);
          step(raw5, ctrl, 5);
          for (let s = 0; s < 4; s++) expectedTime += scene.timestep;
          const h = scene.stateHash();
          if (hashOf(raw4) !== h) throw new Error(`row ${k}: 4-step raw hash differs from the scene`);
          if (hashOf(raw3) !== h) mismatch3++;
          if (hashOf(raw5) !== h) mismatch5++;
          expect(raw4.time).toBe(expectedTime);
        }
        expect(session.recording).toBe(true);
        expect(session.finishDemo()).toBe(true);
        const demo = session.demos()[session.demos().length - 1]!;
        expect(demo.actions.length).toBe(rows);
        expect(demo.states.length).toBe(rows);
        expect(demo.finalStateHash).toBe(hashOf(raw4));
        expect(raw4.time).toBeCloseTo(rows / CONTROL_HZ, 12);
        expect(mismatch3).toBe(rows);
        expect(mismatch5).toBe(rows);
      } finally {
        for (const d of datas) d.delete();
        model.delete();
      }
    },
    TIMEOUT_MS,
  );
});

describe("every demo starts from the 'home' keyframe state", () => {
  it(
    "stateHash at tick 0 is the documented 1808baf5708e8723 on every startDemo, including after a demo that moved the block",
    () => {
      const hashes: string[] = [];
      const firstStates: number[][] = [];
      const observe0: number[][] = [];
      const fresh = loadPrototypeScene(mj, readPrototypeSceneFiles());
      try {
        // A freshly loaded scene and a fresh session start at home.
        expect(fresh.stateHash()).toBe(DOCUMENTED_HOME_HASH);
        const s2 = createPrototypeSession(fresh);
        expect(fresh.stateHash()).toBe(DOCUMENTED_HOME_HASH);
        expect(s2.tickCount).toBe(0);
      } finally {
        fresh.delete();
      }
      for (const [seed, family] of [
        [21, "right"],
        [22, "same"],
      ] as const) {
        session.startDemo();
        hashes.push(scene.stateHash());
        observe0.push(session.observe());
        expect(session.tickCount).toBe(0);
        expect(Array.from(session.cursorTarget())).toEqual([HOME_EE[0], HOME_EE[1]]);
        const r = runScriptedDemo(session, planScriptedDemo(seed, family));
        firstStates.push([...r.demo.states[0]!]);
        // The demo really moved the block, so the next startDemo has something to undo.
        const b = scene.blockPosition();
        expect(Math.abs(b[0]! - 0.21) + Math.abs(b[1]!)).toBeGreaterThan(0.03);
      }
      // After a moved-block demo, mid-demo, and after finish.
      session.startDemo();
      hashes.push(scene.stateHash());
      session.setCursorTarget(0.3, 0.1);
      session.toggleGripper();
      session.advance(40);
      session.startDemo();
      hashes.push(scene.stateHash());
      observe0.push(session.observe());
      session.finishDemo();
      expect(hashes.every((h) => h === DOCUMENTED_HOME_HASH)).toBe(true);
      // states[0] identical across all demos (recorded here and in the committed samples).
      const reference = firstStates[0]!;
      for (const s of [...firstStates, ...observe0, ...scripted.map((d) => [...d.states[0]!])]) expect(s).toEqual(reference);
      for (const { demos } of sampleDemos) for (const d of demos) expect([...d.states[0]!]).toEqual(reference);
      // Sanity: the home state row is the documented home pose (gripperframe at HOME_EE within 1 mm, jaws open).
      expect(Math.abs(reference[0]! - HOME_EE[0])).toBeLessThanOrEqual(0.001);
      expect(Math.abs(reference[1]! - HOME_EE[1])).toBeLessThanOrEqual(0.001);
      expect(Math.abs(reference[2]! - HOME_EE[2])).toBeLessThanOrEqual(0.001);
      expect(reference[STATE_GRIPPER_INDEX]).toBe(0);
    },
    TIMEOUT_MS,
  );
});
