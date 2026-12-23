import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOCK_BODY_NAME, loadMujoco, loadSpikeScene, type MujocoModule, type SpikeScene } from "../../src/sim/index.js";
import { readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";

/**
 * QA (spike task 1): loading and physical sanity of the SO-101 + table +
 * block scene, checked against the src/sim contract. Every expected value
 * below is derived from the XML files with node:fs, not copied from
 * Engineering's report, except where a comment says otherwise.
 *
 * There is no vitest config, so every MuJoCo hook and test sets its own
 * timeout. The scene is the default "web" variant (readSpikeSceneFiles()), so
 * the XML facts below are read from the web scene and its so101.xml, the files
 * actually loaded. The first (cold) scene load in a module compiles all 17 web
 * meshes; later loads in the same module leave unchanged
 * files alone and reuse MuJoCo's mesh cache (about 30-70 ms measured by
 * Engineering). The 60 s timeouts are deliberately generous for slow CI
 * runners.
 */
const TIMEOUT_MS = 60_000;

function readRepoText(repoRelative: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${repoRelative}`, import.meta.url)), "utf8");
}

function stripComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

/** Removes the single top-level <default>...</default> section (joint defaults are not joints). */
function stripDefaults(xml: string): string {
  const start = xml.indexOf("<default");
  const end = xml.lastIndexOf("</default>");
  if (start < 0 || end < 0) return xml;
  return xml.slice(0, start) + xml.slice(end + "</default>".length);
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m?.[1];
}

function numbers(value: string | undefined): number[] {
  if (value === undefined) throw new Error("missing attribute");
  return value.trim().split(/\s+/).map(Number);
}

const MODEL_XML = stripComments(readRepoText("assets/so101_web/so101.xml"));
const SCENE_XML = stripComments(readRepoText("assets/scenes/so101_block_web.xml"));

/** qpos/qvel sizes per MJCF joint type; the MJCF default joint type is hinge. */
const JOINT_DIMS: Record<string, { q: number; v: number }> = {
  free: { q: 7, v: 6 },
  ball: { q: 4, v: 3 },
  slide: { q: 1, v: 1 },
  hinge: { q: 1, v: 1 },
};

function countFromXml(): { nq: number; nv: number; nu: number; nbody: number; joints: string[] } {
  let nq = 0;
  let nv = 0;
  const joints: string[] = [];
  for (const xml of [stripDefaults(MODEL_XML), SCENE_XML]) {
    for (const m of xml.matchAll(/<joint\b[^>]*>/g)) {
      const type = attr(m[0], "type") ?? "hinge";
      const dims = JOINT_DIMS[type];
      if (dims === undefined) throw new Error(`unknown joint type ${type}`);
      nq += dims.q;
      nv += dims.v;
      joints.push(type);
    }
    const freeJoints = Array.from(xml.matchAll(/<freejoint\b[^>]*>/g)).length;
    for (let i = 0; i < freeJoints; i++) {
      nq += 7;
      nv += 6;
      joints.push("free");
    }
  }
  const actuatorSection = /<actuator>([\s\S]*?)<\/actuator>/.exec(MODEL_XML)?.[1] ?? "";
  const nu = Array.from(actuatorSection.matchAll(/<(position|motor|general|velocity|intvelocity|damper|cylinder|muscle|adhesion)\b/g)).length;
  const nbody = 1 /* world */ + Array.from(MODEL_XML.matchAll(/<body\b/g)).length + Array.from(SCENE_XML.matchAll(/<body\b/g)).length;
  return { nq, nv, nu, nbody, joints };
}

let mj: MujocoModule;
let files: Map<string, Uint8Array>;
const scenes: SpikeScene[] = [];

function freshScene(): SpikeScene {
  const scene = loadSpikeScene(mj, files);
  scenes.push(scene);
  return scene;
}

beforeAll(async () => {
  mj = await loadMujoco();
  files = readSpikeSceneFiles();
}, TIMEOUT_MS);

afterAll(() => {
  // delete() is idempotent, so scenes already deleted inside a test are fine.
  for (const scene of scenes) scene.delete();
});

describe("spike scene: XML facts (no MuJoCo)", () => {
  it("the block body has a free joint", () => {
    const block = new RegExp(`<body\\b[^>]*\\bname="${BLOCK_BODY_NAME}"[^>]*>([\\s\\S]*?)</body>`).exec(SCENE_XML);
    expect(block).not.toBeNull();
    const inner = block![1]!;
    expect(/<freejoint\b/.test(inner) || /<joint\b[^>]*\btype="free"/.test(inner)).toBe(true);
  });

  it("the model sets <option timestep> = 0.005 and the scene does not override it", () => {
    const option = /<option\b[^>]*>/.exec(MODEL_XML);
    expect(option).not.toBeNull();
    expect(Number(attr(option![0], "timestep"))).toBe(0.005);
    // Comments are stripped first: the scene's header comment mentions "<option> (timestep 0.005".
    expect(/<option\b[^>]*\btimestep=/.test(SCENE_XML)).toBe(false);
  });

  it("table top + block half-size puts the expected rest height at z = 0.065", () => {
    const table = /<geom\b[^>]*\bname="table"[^>]*>/.exec(SCENE_XML)![0];
    const blockGeom = new RegExp(`<geom\\b[^>]*\\bname="${BLOCK_BODY_NAME}"[^>]*>`).exec(SCENE_XML)![0];
    const tableTop = numbers(attr(table, "pos"))[2]! + numbers(attr(table, "size"))[2]!;
    const blockHalf = numbers(attr(blockGeom, "size"))[2]!;
    expect(tableTop).toBeCloseTo(0.05, 12);
    expect(blockHalf).toBeCloseTo(0.015, 12);
    expect(tableTop + blockHalf).toBeCloseTo(0.065, 12);
  });
});

describe("spike scene: loading and stepping", () => {
  it(
    "loads with positive integer sizes matching the XML (6 hinges + 1 free joint)",
    () => {
      const scene = freshScene();
      for (const n of [scene.nq, scene.nv, scene.nu, scene.nbody]) {
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeGreaterThan(0);
      }
      // Independently derived from the XML: so101.xml has 6 hinge joints
      // (shoulder_pan .. gripper; the type attribute defaults to hinge), the
      // scene adds one <freejoint> on "block": nq = 6 + 7 = 13, nv = 6 + 6 = 12.
      // 6 <position> actuators give nu = 6; world + 8 arm bodies + block = 10.
      const xml = countFromXml();
      expect(xml.joints.filter((t) => t === "free")).toHaveLength(1);
      expect(xml.joints.filter((t) => t === "ball")).toHaveLength(0);
      expect(scene.nq).toBe(xml.nq);
      expect(scene.nv).toBe(xml.nv);
      expect(scene.nu).toBe(xml.nu);
      expect(scene.nbody).toBe(xml.nbody);
      // One quaternion joint (the free joint) => nq - nv = 1, and it holds 7 qpos.
      expect(scene.nq - scene.nv).toBe(1);
      expect(scene.nq).toBeGreaterThanOrEqual(7);
      // Engineering's reported values, confirmed by the XML count above.
      expect([scene.nq, scene.nv, scene.nu, scene.nbody]).toEqual([13, 12, 6, 10]);
    },
    TIMEOUT_MS,
  );

  it(
    "timestep equals the model's <option timestep>",
    () => {
      const parsed = Number(attr(/<option\b[^>]*>/.exec(MODEL_XML)![0], "timestep"));
      expect(parsed).toBe(0.005);
      expect(freshScene().timestep).toBe(parsed);
    },
    TIMEOUT_MS,
  );

  it(
    "steps 10,000 times without throwing and the block position stays finite",
    () => {
      const scene = freshScene();
      expect(() => scene.step(10_000)).not.toThrow();
      const p = scene.blockPosition();
      expect(p).toHaveLength(3);
      for (const c of p) expect(Number.isFinite(c)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    "with the arm idle the block rests on the table: z within 5 mm of rest, x/y drift < 5 mm over 2 s",
    () => {
      // "Arm idle" = setCtrl is never called, so ctrl keeps its default (all zero).
      const scene = freshScene();
      const start = scene.blockPosition();
      const steps = Math.round(2 / scene.timestep);
      expect(steps).toBe(400);
      const zs: number[] = [];
      let maxXyDrift = 0;
      for (let i = 0; i < steps; i++) {
        scene.step(1);
        const p = scene.blockPosition();
        zs.push(p[2]!);
        maxXyDrift = Math.max(maxXyDrift, Math.hypot(p[0]! - start[0]!, p[1]! - start[1]!));
      }
      const rest = zs[zs.length - 1]!;
      const maxDev = Math.max(...zs.map((z) => Math.abs(z - rest)));
      expect(maxDev).toBeLessThanOrEqual(0.005);
      // Expected rest height from the scene XML: table top 0.05 + block half-size 0.015.
      expect(Math.abs(rest - 0.065)).toBeLessThanOrEqual(0.005);
      expect(maxXyDrift).toBeLessThan(0.005);
    },
    TIMEOUT_MS,
  );
});

describe("spike scene: API guards", () => {
  it(
    "delete() is idempotent and step() afterwards throws",
    () => {
      const scene = freshScene();
      scene.delete();
      expect(() => scene.delete()).not.toThrow();
      expect(() => scene.step(1)).toThrow();
    },
    TIMEOUT_MS,
  );

  it(
    "setCtrl with the wrong length throws",
    () => {
      const scene = freshScene();
      expect(() => scene.setCtrl(new Float64Array(scene.nu - 1))).toThrow();
      expect(() => scene.setCtrl(new Float64Array(scene.nu + 1))).toThrow();
      expect(() => scene.setCtrl(new Float64Array(scene.nu))).not.toThrow();
    },
    TIMEOUT_MS,
  );
});
