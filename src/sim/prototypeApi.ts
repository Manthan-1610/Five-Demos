/**
 * Spike task 2 (mouse-control prototype): the CONTRACT between the
 * deterministic simulation code in src/sim and the browser app in src/web.
 * Types and constants only; no behaviour.
 *
 * Implementations live in src/sim (prototype.ts, ik.ts, demo.ts,
 * divergence.ts, scriptedDemos.ts or an equivalent documented split) and are
 * re-exported from src/sim/index.ts together with this module.
 *
 * Rule for task 2: members may be ADDED here, but existing names, signatures
 * and meanings are frozen, because src/web is built against them in parallel.
 *
 * Same determinism rules as the rest of src/sim: no clock, no Math.random, no
 * engine-dependent Math functions, no node:* imports, no decompression code.
 */

/** Repo-relative path of the prototype scene XML; also its MuJoCo VFS key. */
export const PROTOTYPE_SCENE_PATH = "assets/scenes/so101_prototype_web.xml";

/**
 * Every file the prototype scene needs, AS SHIPPED (on disk and on the wire),
 * sorted in code-unit order. A ".gz" file is pre-compressed: its VFS key is
 * its path without ".gz" and it must be decoded before it reaches MuJoCo
 * (Node: src/sim/nodeAssets.ts; browser: src/web). Every other file is plain
 * and its VFS key is its path.
 */
export const PROTOTYPE_SHIPPED_PATHS: readonly string[] = Object.freeze([
  "assets/scenes/so101_prototype_web.xml",
  "assets/so101_web/assets/base_motor_holder_so101_v1.obj.gz",
  "assets/so101_web/assets/base_so101_v2.obj.gz",
  "assets/so101_web/assets/motor_holder_so101_base_v1.obj.gz",
  "assets/so101_web/assets/motor_holder_so101_wrist_v1.obj.gz",
  "assets/so101_web/assets/moving_jaw_so101_gripper_part0_v1.stl.gz",
  "assets/so101_web/assets/moving_jaw_so101_gripper_part1_v1.stl.gz",
  "assets/so101_web/assets/moving_jaw_so101_v1.obj.gz",
  "assets/so101_web/assets/rotation_pitch_so101_v1.obj.gz",
  "assets/so101_web/assets/sts3215_03a_no_horn_v1.obj.gz",
  "assets/so101_web/assets/sts3215_03a_v1.obj.gz",
  "assets/so101_web/assets/under_arm_so101_v1.obj.gz",
  "assets/so101_web/assets/upper_arm_so101_v1.obj.gz",
  "assets/so101_web/assets/waveshare_mounting_plate_so101_v2.obj.gz",
  "assets/so101_web/assets/wrist_roll_follower_so101_camera_mount.stl.gz",
  "assets/so101_web/assets/wrist_roll_follower_so101_gripper_part0_v1.stl.gz",
  "assets/so101_web/assets/wrist_roll_follower_so101_v1.obj.gz",
  "assets/so101_web/assets/wrist_roll_pitch_so101_v2.obj.gz",
  "assets/so101_web/so101.xml",
]);

/** 50 Hz control tick = PHYSICS_STEPS_PER_TICK x 0.005 s physics steps. */
export const CONTROL_HZ = 50;
export const PHYSICS_STEPS_PER_TICK = 4;
/** Hard cap per demo: 3,000 ticks = 60 s at 50 Hz. */
export const MAX_DEMO_TICKS = 3000;
/** Hard cap on demos in one demo file. */
export const MAX_DEMOS_PER_FILE = 20;
/**
 * Largest accepted demo file, in bytes (UTF-16 code units of the text; a
 * valid file is ASCII, so the two agree). The serializer's worst case for a
 * full file (20 demos x 3,000 ticks, every number at its longest canonical
 * form "-9.999999" / "-0.004999") is computed by bench:proto and is about
 * 6.5 MB; 8,000,000 leaves headroom.
 *
 * Defined here (not in demo.ts) so the browser main thread can check
 * File.size before reading a picked file without importing any sim code;
 * demo.ts re-exports it under the same name.
 */
export const MAX_DEMO_FILE_BYTES = 8000000;
export const DEMO_FILE_FORMAT = "five-demos/demos";
export const DEMO_FILE_VERSION = 1;

/**
 * Keyboard direction bits for PrototypeSession.setKeys, in WORLD axes (the
 * browser maps arrow keys to these according to its camera). While a bit is
 * held, the cursor target moves at a fixed documented speed per tick, except
 * during an automatic sequence, when held keys are ignored.
 */
export const KEY_POS_X = 1;
export const KEY_NEG_X = 2;
export const KEY_POS_Y = 4;
export const KEY_NEG_Y = 8;

/** Why the current or last demo ended. */
export type DemoEndReason = "finish" | "success" | "cap";

/** One geom as the renderer needs it (static model data, read once). */
export interface VisualGeom {
  /** Geom index, 0..ngeom-1; the index into writeGeomPoses output. */
  readonly id: number;
  /** Geom name, or "" if unnamed. */
  readonly name: string;
  /** mjtGeom value: 0 plane, 2 sphere, 3 capsule, 4 ellipsoid, 5 cylinder, 6 box, 7 mesh. */
  readonly type: number;
  /** model.geom_size for this geom. */
  readonly size: readonly [number, number, number];
  /** model.geom_rgba for this geom. */
  readonly rgba: readonly [number, number, number, number];
  /**
   * model.mat_rgba of the geom's material (model.geom_matid), or null when the
   * geom has no material. MuJoCo draws the material colour instead of
   * geom_rgba when a material is set; the SO-101 meshes are coloured this way.
   */
  readonly materialRgba: readonly [number, number, number, number] | null;
  /** model.geom_dataid: mesh index for type 7, else -1. */
  readonly meshId: number;
  /** model.geom_group (the SO-101 model puts visual and collision geoms in different groups). */
  readonly group: number;
  /** True when contype === 0 and conaffinity === 0. */
  readonly visualOnly: boolean;
}

/** One compiled mesh in its mesh frame (copies of model.mesh_vert / mesh_face). */
export interface MeshGeometry {
  /** xyz per vertex. */
  readonly vertices: Float32Array;
  /** Three vertex indices per triangle. */
  readonly faces: Uint32Array;
}

/** The prototype scene: SO-101, table, 3 cm block, visual-only target marker. */
export interface PrototypeScene {
  readonly timestep: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly ngeom: number;
  /**
   * Back to keyframe "home" (qpos and ctrl), then mj_forward; resets controller state.
   * With blockStart, the block's x and y are set to checkBlockStart(blockStart)
   * (control.ts) instead of the keyframe's BLOCK_START_XY; its height and
   * rotation stay the keyframe's. An invalid start throws and changes nothing.
   */
  reset(blockStart?: readonly [number, number]): void;
  /**
   * One 50 Hz control tick: applies the action (documented layout:
   * commanded end-effector delta + binary gripper command), runs IK on a
   * scratch MjData, sets ctrl, then exactly PHYSICS_STEPS_PER_TICK mj_step.
   */
  tick(action: ArrayLike<number>): void;
  /** Copy of the 'gripperframe' site position, world frame, metres. */
  eePosition(): Float64Array;
  /** True when the commanded gripper state is closed. */
  gripperClosed(): boolean;
  /** Copy of the block body position. */
  blockPosition(): Float64Array;
  /** Copy of the target marker position. */
  targetPosition(): Float64Array;
  /** Same hashing rule as SpikeScene.stateHash (qpos, qvel, act, [time]). */
  stateHash(): string;
  /** Static description of every geom (call once). */
  visualGeoms(): VisualGeom[];
  /** Copies of one compiled mesh. Throws for an out-of-range id. */
  meshGeometry(meshId: number): MeshGeometry;
  /**
   * Writes the current pose of every geom into out (length >= 12 * ngeom):
   * for geom g, out[12g..12g+2] = geom_xpos, out[12g+3..12g+11] = geom_xmat
   * (row-major 3x3). Read-only with respect to the simulation.
   */
  writeGeomPoses(out: Float32Array): void;
  /** Frees all MuJoCo objects, scratch IK data included. Idempotent. */
  delete(): void;
}

/** Pairwise route comparison of two demos (indices into the demo list). */
export interface DivergencePair {
  readonly a: number;
  readonly b: number;
  /** Route distance in metres (the maximum over phases), or null if a phase is missing. */
  readonly distance: number | null;
  readonly divergent: boolean;
}

/** Output of the route-divergence metric; the CLI prints exactly this as JSON. */
export interface DivergenceReport {
  readonly metric: string;
  readonly thresholdMetres: number;
  readonly demoCount: number;
  readonly pairs: readonly DivergencePair[];
  readonly divergentPairs: number;
  readonly totalPairs: number;
  /** divergentPairs / totalPairs (0 when totalPairs is 0). */
  readonly divergentFraction: number;
  /** Demo indices of the largest mutually consistent (pairwise non-divergent) group; lowest indices win ties. */
  readonly largestConsistentGroup: readonly number[];
  readonly demosOutsideLargestGroup: number;
}

export type ImportResult = { readonly ok: true; readonly count: number } | { readonly ok: false; readonly error: string };

/**
 * Input handling, the 50 Hz controller, recording and replay for one scene.
 * Input setters only store values; they are sampled at the next tick
 * boundary inside advance(), so the action recorded at tick k is exactly the
 * action applied at tick k, and advance(a) then advance(b) gives the same
 * state as advance(a + b).
 */
export interface PrototypeSession {
  readonly scene: PrototypeScene;
  /** Ticks since the last reset, startDemo or discard (undoDemo while recording). */
  readonly tickCount: number;
  readonly recording: boolean;
  readonly demoCount: number;
  /** Why the most recent demo ended, or null if none has ended since construction. */
  readonly lastEndReason: DemoEndReason | null;
  /**
   * Cursor target on the table plane, world xy metres. Non-finite values are ignored; clamping happens at the tick.
   * Until steering is armed (PrototypeSessionExt.steeringArmed), targets outside the reach region are also ignored.
   */
  setCursorTarget(x: number, y: number): void;
  /** Bitmask of KEY_* bits currently held. */
  setKeys(mask: number): void;
  /** Queues one gripper toggle, applied at the next tick boundary. */
  toggleGripper(): void;
  /** Runs n (non-negative integer) control ticks. */
  advance(n: number): void;
  /** The clamped xy the controller is currently steering the end effector to. */
  commandedTarget(): Float64Array;
  /** Resets to home, with the block at blockStart if given (see PrototypeScene.reset), and starts recording a new demo. An invalid start throws and changes nothing. */
  startDemo(blockStart?: readonly [number, number]): void;
  /** Stops recording ('finish'); returns true if a demo with >= 1 tick was kept. */
  finishDemo(): boolean;
  /**
   * While recording: discards the current recording, resets to home, keeps the kept demos and returns true.
   * Otherwise: removes the most recent demo; false if there is none.
   */
  undoDemo(): boolean;
  /** Demo file JSON (format DEMO_FILE_FORMAT, version DEMO_FILE_VERSION). */
  exportDemos(): string;
  /** Validates untrusted text; on success REPLACES the demo list. Never throws. */
  importDemos(text: string): ImportResult;
  /** The same function the `npm run divergence` CLI uses. */
  divergenceReport(): DivergenceReport;
}
