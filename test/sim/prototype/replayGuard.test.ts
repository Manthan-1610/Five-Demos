/**
 * QA (week 2, day 1): replayDemo works only for demos that start with the
 * block at the default start, so it must refuse any other demo clearly.
 *
 * The replay of the 15 golden demos (sample-same, sample-3left2right and
 * founder-2026-12-23) to their finalStateHash is tested in
 * test/web/expected.test.ts and is not repeated here. founder-2026-12-24 is
 * replayed below, because no other test does it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPrototypeSession,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  replayDemo,
  serializeDemoFile,
  type PrototypeSceneExt,
  type RecordedDemo,
} from "../../../src/sim/index.js";
import { readPrototypeSceneFiles } from "../../../src/sim/nodeAssets.js";
import { TIMEOUT_MS, readRepoText } from "./helpersSim.js";

const COMMITTED = ["sample-same", "sample-3left2right", "founder-2026-12-23", "founder-2026-12-24"] as const;

function committedDemos(name: string): RecordedDemo[] {
  const parsed = parseDemoFile(readRepoText(`bench/prototype/${name}.demos.json`));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.demos;
}

let scene: PrototypeSceneExt;

beforeAll(async () => {
  scene = loadPrototypeScene(await loadMujoco(), readPrototypeSceneFiles());
}, TIMEOUT_MS);

afterAll(() => scene.delete());

/** A short real recording: 40 ticks towards (0.24, -0.03) with the block at the given start. */
function record(blockStart?: readonly [number, number]): RecordedDemo {
  const session = createPrototypeSession(scene);
  session.startDemo(blockStart);
  session.setCursorTarget(0.24, -0.03);
  session.advance(40);
  session.finishDemo();
  return session.demos()[0]!;
}

describe("committed demos", () => {
  it("all 20 start with the block at (0.21, 0), so the guard rejects none", () => {
    for (const name of COMMITTED) {
      const demos = committedDemos(name);
      expect(demos.length).toBe(5);
      for (const demo of demos) expect(demo.states[0]!.slice(4, 6)).toEqual([0.21, 0]);
    }
  });

  it(
    "founder-2026-12-24 replays to its finalStateHash",
    () => {
      for (const demo of committedDemos("founder-2026-12-24")) expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
    },
    TIMEOUT_MS,
  );
});

describe("a demo recorded from another start", () => {
  it("the same recording from the default start does replay", () => {
    const demo = record();
    expect(replayDemo(scene, demo)).toBe(demo.finalStateHash);
  });

  const cases: [string, readonly [number, number]][] = [
    ["only x differs", [0.25, 0]],
    ["only y differs", [0.21, -0.05]],
    ["both differ", [0.18, 0.09]],
    ["x differs by 1e-6", [0.210001, 0]],
    ["y differs by 1e-6", [0.21, -0.000001]],
  ];
  for (const [label, start] of cases) {
    it(`replayDemo refuses it and leaves the scene alone: ${label}`, () => {
      const demo = record(start);
      expect(demo.states[0]!.slice(4, 6)).toEqual(start);
      // Put the scene in a state that a reset or a tick would change.
      scene.reset();
      for (let k = 0; k < 7; k++) scene.tick([0.002, 0.001, 0]);
      const hash = scene.stateHash();
      const commanded = Array.from(scene.commandedPosition());

      let error: unknown;
      try {
        replayDemo(scene, demo);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(`(${start[0]}, ${start[1]})`); // found
      expect((error as Error).message).toContain("(0.21, 0)"); // expected

      expect(scene.stateHash()).toBe(hash);
      expect(scene.ticks).toBe(7);
      expect(Array.from(scene.commandedPosition())).toEqual(commanded);
    });
  }

  it("still goes through a demo file and importDemos with its start intact", () => {
    const demo = record([0.18, 0.09]);
    const text = serializeDemoFile([demo], scene.scheme);
    const parsed = parseDemoFile(text);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.demos).toEqual([demo]);

    const session = createPrototypeSession(scene);
    expect(session.importDemos(text)).toEqual({ ok: true, count: 1 });
    expect(session.demos()[0]!.states[0]).toEqual(demo.states[0]);
    expect(session.demos()[0]!.states[0]!.slice(4, 6)).toEqual([0.18, 0.09]);
    expect(() => replayDemo(scene, session.demos()[0]!)).toThrow("(0.18, 0.09)");
  });
});
