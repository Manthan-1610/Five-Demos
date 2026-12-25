/**
 * Spike task 2: the prototype scene (SO-101, table, 3 cm block, visual-only
 * target marker, keyframe "home") and its deterministic 50 Hz controller.
 *
 * One tick = one recorded action = IK on a scratch MjData + exactly
 * PHYSICS_STEPS_PER_TICK mj_step on the live data. Everything the tick does
 * is a pure function of the state after reset() and the actions since then,
 * so replaying the actions reproduces the state bit for bit.
 *
 * Platform-neutral: no node:* imports, no clock, no decompression. Callers
 * pass DECODED bytes keyed by repo-relative paths (Node: readPrototypeSceneFiles
 * in nodeAssets.ts; browser: src/web).
 */
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";
import { hashFloat64 } from "../core/hash.js";
import {
  ACTUATE_TICKS,
  BLOCK_START_XY,
  TARGET_XY,
  GRASP_Z,
  GRIPPER_CLOSED,
  GRIPPER_OPEN,
  HOME_EE,
  HOVER_Z,
  MAX_CTRL_STEP,
  MAX_EE_STEP,
  PLACE_Z,
  Z_STEP,
  checkBlockStart,
  clampToReachRegion,
} from "./control.js";
import { CTRL_GRIPPER, CTRL_ROLL, IK_JOINTS, IkSolver, WRIST_ROLL_FIXED, clampFinite, type IkResult } from "./ik.js";
import {
  PHYSICS_STEPS_PER_TICK,
  PROTOTYPE_SCENE_PATH,
  type MeshGeometry,
  type PrototypeScene,
  type VisualGeom,
} from "./prototypeApi.js";

/**
 * Vertical behaviour (Q2 of spike task 2). The policy-facing action is the
 * same for every scheme: planar delta (dx, dy) + binary gripper.
 * - "hover-auto": the end effector moves at HOVER_Z. A change of the gripper
 *   command to CLOSED runs an automatic descend to GRASP_Z, close, lift; a
 *   change to OPEN runs descend to PLACE_Z, open, lift. Planar motion and
 *   further gripper changes are ignored while a sequence runs.
 * - "fixed-low": the end effector always moves at GRASP_Z (after an initial
 *   ramp down from home); the jaws follow the gripper command at once.
 * - "hover-drop": like "hover-auto" for CLOSE, but OPEN opens the jaws at
 *   hover height at once (the held block's bottom is about 3.3 cm above the table).
 */
export type VerticalScheme = "hover-auto" | "fixed-low" | "hover-drop";
export const VERTICAL_SCHEMES: readonly VerticalScheme[] = Object.freeze(["hover-auto", "fixed-low", "hover-drop"]);
/** The scheme chosen by the Q2 experiment (bench:proto); see src/sim/README.md. */
export const DEFAULT_VERTICAL_SCHEME: VerticalScheme = "hover-auto";

/** Names in the prototype scene. */
export const HOME_KEY_NAME = "home";
export const TARGET_GEOM_NAME = "target";
export const PROTOTYPE_BLOCK_NAME = "block";

/** Phase of the automatic vertical sequence. */
export type AutoPhase = "idle" | "descend" | "actuate" | "lift";

export interface PrototypeSceneOptions {
  /** Vertical behaviour; default DEFAULT_VERTICAL_SCHEME. */
  readonly scheme?: VerticalScheme;
}

/** Extra, implementation-level members of the prototype scene (all deterministic). */
export interface PrototypeSceneExt extends PrototypeScene {
  readonly scheme: VerticalScheme;
  /** Ticks since the last reset(). */
  readonly ticks: number;
  /** Commanded end-effector position (x, y inside the region; z from the scheme). Copy. */
  commandedPosition(): Float64Array;
  /** True while an automatic descend / actuate / lift sequence runs (planar motion is ignored). */
  autoSequenceActive(): boolean;
  autoPhase(): AutoPhase;
  /** True when the jaws are being commanded closed (may lag gripperClosed() during a sequence). */
  jawClosed(): boolean;
  /** Copy of the current actuator targets (ctrl), length nu. */
  ctrlTargets(): Float64Array;
  /** Copy of the arm joint positions (qpos of the 6 actuated joints). */
  jointPositions(): Float64Array;
  /** Result of the IK solve of the last tick (null right after reset). */
  lastIk(): IkResult | null;
  /** Copy of the block's linear velocity (free joint qvel 0..2), m/s. */
  blockVelocity(): Float64Array;
  /** Copy of the block body's orientation matrix (xmat, row-major 3x3). */
  blockXmat(): Float64Array;
  /** The IK solver (scratch MjData; never touches the live data). */
  readonly ik: IkSolver;
}

/** mat_rgba of material id m, or null for m < 0 (no material). */
function materialRgbaOf(m: number, matRgba: Float32Array): [number, number, number, number] | null {
  if (m < 0) return null;
  return [matRgba[4 * m]!, matRgba[4 * m + 1]!, matRgba[4 * m + 2]!, matRgba[4 * m + 3]!];
}

function decodeName(names: Uint8Array | Int8Array, adr: number): string {
  let s = "";
  for (let i = adr; i < names.length; i++) {
    const c = names[i]!;
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

class MujocoPrototypeScene implements PrototypeSceneExt {
  readonly timestep: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly ngeom: number;
  readonly scheme: VerticalScheme;
  readonly ik: IkSolver;
  private readonly mj: MainModule;
  private model: MjModel | null;
  private data: MjData | null;
  private readonly homeKey: number;
  private readonly site: number;
  private readonly blockBody: number;
  private readonly blockQposAdr: number;
  private readonly blockQvelAdr: number;
  private readonly targetGeom: number;
  private readonly lo: Float64Array;
  private readonly hi: Float64Array;
  private readonly qposAdr: Int32Array;
  // Controller state (reset by reset()).
  private ctrl: Float64Array;
  private cmdX = 0;
  private cmdY = 0;
  private cmdZ = 0;
  private desired = 0; // gripper command 0 open / 1 closed
  private jaw = 0; // jaws commanded 0 open / 1 closed
  private phase: AutoPhase = "idle";
  private phaseTicks = 0;
  private tickCount = 0;
  private ik_: IkResult | null = null;
  private readonly clampOut = new Float64Array(2);
  private readonly ikTarget = new Float64Array(3);

  constructor(mj: MainModule, model: MjModel, scheme: VerticalScheme) {
    // Takes ownership of model; on any throw the caller frees it.
    this.mj = mj;
    this.model = model;
    this.data = null;
    this.scheme = scheme;
    const opt = model.opt;
    try {
      this.timestep = opt.timestep;
    } finally {
      opt.delete();
    }
    this.nq = model.nq;
    this.nv = model.nv;
    this.nu = model.nu;
    this.ngeom = model.ngeom;
    this.homeKey = mj.mj_name2id(model, mj.mjtObj.mjOBJ_KEY.value, HOME_KEY_NAME);
    if (this.homeKey < 0) throw new Error(`loadPrototypeScene: the scene has no keyframe named "${HOME_KEY_NAME}".`);
    this.site = mj.mj_name2id(model, mj.mjtObj.mjOBJ_SITE.value, "gripperframe");
    if (this.site < 0) throw new Error('loadPrototypeScene: the scene has no site named "gripperframe".');
    this.blockBody = mj.mj_name2id(model, mj.mjtObj.mjOBJ_BODY.value, PROTOTYPE_BLOCK_NAME);
    if (this.blockBody < 0) throw new Error(`loadPrototypeScene: the scene has no body named "${PROTOTYPE_BLOCK_NAME}".`);
    const blockJoint = (model.body_jntadr as Int32Array)[this.blockBody]!;
    this.blockQposAdr = (model.jnt_qposadr as Int32Array)[blockJoint]!;
    this.blockQvelAdr = (model.jnt_dofadr as Int32Array)[blockJoint]!;
    this.targetGeom = mj.mj_name2id(model, mj.mjtObj.mjOBJ_GEOM.value, TARGET_GEOM_NAME);
    if (this.targetGeom < 0) throw new Error(`loadPrototypeScene: the scene has no geom named "${TARGET_GEOM_NAME}".`);
    this.ctrl = new Float64Array(this.nu);
    this.ik = new IkSolver(mj, model);
    this.lo = this.ik.limits.lo;
    this.hi = this.ik.limits.hi;
    const jntQposAdr = model.jnt_qposadr as Int32Array;
    this.qposAdr = new Int32Array(this.nu);
    const trnid = model.actuator_trnid as Int32Array;
    for (let i = 0; i < this.nu; i++) this.qposAdr[i] = jntQposAdr[trnid[2 * i]!]!;
    let data: MjData | null = null;
    try {
      data = new mj.MjData(model);
      this.data = data;
      this.resetLive();
      const ee = this.eePosition();
      const ex = ee[0]! - HOME_EE[0];
      const ey = ee[1]! - HOME_EE[1];
      const ez = ee[2]! - HOME_EE[2];
      const b = this.blockPosition();
      const t = this.targetPosition();
      if (b[0] !== BLOCK_START_XY[0] || b[1] !== BLOCK_START_XY[1] || t[0] !== TARGET_XY[0] || t[1] !== TARGET_XY[1]) {
        throw new Error(`loadPrototypeScene: block start (${b[0]}, ${b[1]}) or target (${t[0]}, ${t[1]}) differs from BLOCK_START_XY / TARGET_XY.`);
      }
      if (!(ex * ex + ey * ey + ez * ez <= 0.001 * 0.001)) {
        throw new Error(
          `loadPrototypeScene: keyframe "home" puts gripperframe at (${ee[0]}, ${ee[1]}, ${ee[2]}), more than 1 mm from HOME_EE.`,
        );
      }
    } catch (err) {
      this.data = null;
      if (data !== null) data.delete();
      this.ik.delete();
      throw err;
    }
  }

  private live(): { model: MjModel; data: MjData } {
    if (this.model === null || this.data === null) throw new Error("PrototypeScene has been deleted.");
    return { model: this.model, data: this.data };
  }

  private resetLive(blockStart?: readonly [number, number]): void {
    const { model, data } = this.live();
    const start = blockStart === undefined ? null : checkBlockStart(blockStart); // before the live data is touched
    this.mj.mj_resetDataKeyframe(model, data, this.homeKey);
    if (start !== null) {
      const qpos = data.qpos as Float64Array;
      qpos[this.blockQposAdr] = start[0];
      qpos[this.blockQposAdr + 1] = start[1];
    }
    this.mj.mj_forward(model, data);
    const ctrl = data.ctrl as Float64Array;
    for (let i = 0; i < this.nu; i++) this.ctrl[i] = ctrl[i]!;
    this.cmdX = HOME_EE[0];
    this.cmdY = HOME_EE[1];
    this.cmdZ = HOME_EE[2];
    this.desired = this.ctrl[CTRL_GRIPPER]! < 0.5 * (GRIPPER_OPEN + GRIPPER_CLOSED) ? 1 : 0;
    this.jaw = this.desired;
    this.phase = "idle";
    this.phaseTicks = 0;
    this.tickCount = 0;
    this.ik_ = null;
  }

  get ticks(): number {
    return this.tickCount;
  }

  reset(blockStart?: readonly [number, number]): void {
    this.resetLive(blockStart);
  }

  /** Starts the sequence for a new gripper command, or applies it at once, by scheme. */
  private gripperChanged(): void {
    if (this.scheme === "fixed-low") {
      this.jaw = this.desired;
    } else if (this.scheme === "hover-drop" && this.desired === 0) {
      this.jaw = 0;
    } else {
      this.phase = "descend";
      this.phaseTicks = 0;
    }
  }

  /** Advances the vertical state machine by one tick. */
  private stepVertical(): void {
    if (this.scheme === "fixed-low") {
      this.cmdZ = Math.max(GRASP_Z, this.cmdZ - Z_STEP);
      return;
    }
    if (this.phase === "descend") {
      const low = this.desired === 1 ? GRASP_Z : PLACE_Z;
      this.cmdZ = Math.max(low, this.cmdZ - Z_STEP);
      if (this.cmdZ === low) {
        this.phase = "actuate";
        this.phaseTicks = 0;
        this.jaw = this.desired;
      }
    } else if (this.phase === "actuate") {
      this.phaseTicks++;
      if (this.phaseTicks >= ACTUATE_TICKS) this.phase = "lift";
    } else if (this.phase === "lift") {
      this.cmdZ = Math.min(HOVER_Z, this.cmdZ + Z_STEP);
      if (this.cmdZ === HOVER_Z) this.phase = "idle";
    }
  }

  tick(action: ArrayLike<number>): void {
    const { model, data } = this.live();
    const ax = action[0];
    const ay = action[1];
    const ag = action[2];
    // Sanitise: non-finite deltas count as 0 and are limited to +-MAX_EE_STEP; a
    // gripper value other than exactly 0 or 1 keeps the current command.
    const dx = clampFinite(ax === undefined ? 0 : ax, -MAX_EE_STEP, MAX_EE_STEP, 0);
    const dy = clampFinite(ay === undefined ? 0 : ay, -MAX_EE_STEP, MAX_EE_STEP, 0);
    const g = ag === 1 ? 1 : ag === 0 ? 0 : this.desired;
    if (this.phase === "idle") {
      clampToReachRegion(this.cmdX + dx, this.cmdY + dy, this.clampOut, this.cmdX, this.cmdY);
      this.cmdX = this.clampOut[0]!;
      this.cmdY = this.clampOut[1]!;
      if (g !== this.desired) {
        this.desired = g;
        this.gripperChanged();
      }
    }
    this.stepVertical();

    // IK on the scratch data, warm-started from the current joint TARGETS.
    this.ikTarget[0] = this.cmdX;
    this.ikTarget[1] = this.cmdY;
    this.ikTarget[2] = this.cmdZ;
    const res = this.ik.solve(this.ikTarget, this.ctrl);
    this.ik_ = res;
    const ctrl = data.ctrl as Float64Array;
    for (let i = 0; i < this.nu; i++) {
      let want: number;
      if (i < IK_JOINTS) want = res.q[i]!;
      else if (i === CTRL_ROLL) want = WRIST_ROLL_FIXED;
      else want = this.jaw === 1 ? GRIPPER_CLOSED : GRIPPER_OPEN;
      const prev = this.ctrl[i]!;
      const step = clampFinite(want - prev, -MAX_CTRL_STEP, MAX_CTRL_STEP, 0);
      const next = clampFinite(prev + step, this.lo[i]!, this.hi[i]!, prev);
      this.ctrl[i] = next;
      ctrl[i] = next;
    }
    for (let s = 0; s < PHYSICS_STEPS_PER_TICK; s++) this.mj.mj_step(model, data);
    // Positions (xpos, site_xpos, geom_xpos) for the state after the steps.
    // mj_kinematics writes only position-derived fields, which the next
    // mj_step recomputes from qpos, so it cannot change the trajectory.
    this.mj.mj_kinematics(model, data);
    this.tickCount++;
  }

  eePosition(): Float64Array {
    const { data } = this.live();
    const x = data.site_xpos as Float64Array;
    const k = 3 * this.site;
    return Float64Array.of(x[k]!, x[k + 1]!, x[k + 2]!);
  }

  gripperClosed(): boolean {
    this.live();
    return this.desired === 1;
  }

  jawClosed(): boolean {
    this.live();
    return this.jaw === 1;
  }

  blockPosition(): Float64Array {
    const { data } = this.live();
    const x = data.xpos as Float64Array;
    const k = 3 * this.blockBody;
    return Float64Array.of(x[k]!, x[k + 1]!, x[k + 2]!);
  }

  blockVelocity(): Float64Array {
    const { data } = this.live();
    const v = data.qvel as Float64Array;
    const k = this.blockQvelAdr;
    return Float64Array.of(v[k]!, v[k + 1]!, v[k + 2]!);
  }

  blockXmat(): Float64Array {
    const { data } = this.live();
    const m = data.xmat as Float64Array;
    return Float64Array.from(m.subarray(9 * this.blockBody, 9 * this.blockBody + 9));
  }

  targetPosition(): Float64Array {
    const { data } = this.live();
    const x = data.geom_xpos as Float64Array;
    const k = 3 * this.targetGeom;
    return Float64Array.of(x[k]!, x[k + 1]!, x[k + 2]!);
  }

  commandedPosition(): Float64Array {
    this.live();
    return Float64Array.of(this.cmdX, this.cmdY, this.cmdZ);
  }

  autoSequenceActive(): boolean {
    return this.phase !== "idle";
  }

  autoPhase(): AutoPhase {
    return this.phase;
  }

  ctrlTargets(): Float64Array {
    this.live();
    return Float64Array.from(this.ctrl);
  }

  jointPositions(): Float64Array {
    const { data } = this.live();
    const q = data.qpos as Float64Array;
    const out = new Float64Array(this.nu);
    for (let i = 0; i < this.nu; i++) out[i] = q[this.qposAdr[i]!]!;
    return out;
  }

  lastIk(): IkResult | null {
    return this.ik_;
  }

  stateHash(): string {
    const { data } = this.live();
    const qpos = Float64Array.from(data.qpos as Float64Array);
    const qvel = Float64Array.from(data.qvel as Float64Array);
    const act = Float64Array.from(data.act as Float64Array);
    const time = Float64Array.of(data.time);
    return hashFloat64(qpos, qvel, act, time);
  }

  visualGeoms(): VisualGeom[] {
    const { model } = this.live();
    const type = model.geom_type as Int32Array;
    const size = model.geom_size as Float64Array;
    const rgba = model.geom_rgba as Float32Array;
    const matid = model.geom_matid as Int32Array;
    const matRgba = model.mat_rgba as Float32Array;
    const dataid = model.geom_dataid as Int32Array;
    const group = model.geom_group as Int32Array;
    const contype = model.geom_contype as Int32Array;
    const conaff = model.geom_conaffinity as Int32Array;
    const nameAdr = model.name_geomadr as Int32Array;
    const names = model.names as Uint8Array;
    const out: VisualGeom[] = [];
    for (let g = 0; g < this.ngeom; g++) {
      const t = type[g]!;
      out.push({
        id: g,
        name: decodeName(names, nameAdr[g]!),
        type: t,
        size: [size[3 * g]!, size[3 * g + 1]!, size[3 * g + 2]!],
        rgba: [rgba[4 * g]!, rgba[4 * g + 1]!, rgba[4 * g + 2]!, rgba[4 * g + 3]!],
        materialRgba: materialRgbaOf(matid[g]!, matRgba),
        meshId: t === 7 ? dataid[g]! : -1,
        group: group[g]!,
        visualOnly: contype[g] === 0 && conaff[g] === 0,
      });
    }
    return out;
  }

  meshGeometry(meshId: number): MeshGeometry {
    const { model } = this.live();
    if (!Number.isInteger(meshId) || meshId < 0 || meshId >= model.nmesh) {
      throw new Error(`meshGeometry: mesh id must be an integer in [0, ${model.nmesh}), got ${meshId}.`);
    }
    const vadr = (model.mesh_vertadr as Int32Array)[meshId]!;
    const vnum = (model.mesh_vertnum as Int32Array)[meshId]!;
    const fadr = (model.mesh_faceadr as Int32Array)[meshId]!;
    const fnum = (model.mesh_facenum as Int32Array)[meshId]!;
    const vert = model.mesh_vert as Float32Array;
    const face = model.mesh_face as Int32Array;
    const vertices = Float32Array.from(vert.subarray(3 * vadr, 3 * (vadr + vnum)));
    const faces = new Uint32Array(3 * fnum);
    for (let i = 0; i < 3 * fnum; i++) faces[i] = face[3 * fadr + i]!;
    return { vertices, faces };
  }

  writeGeomPoses(out: Float32Array): void {
    const { data } = this.live();
    const n = this.ngeom;
    if (out.length < 12 * n) throw new Error(`writeGeomPoses: out must have length >= ${12 * n}, got ${out.length}.`);
    const xpos = data.geom_xpos as Float64Array;
    const xmat = data.geom_xmat as Float64Array;
    for (let g = 0; g < n; g++) {
      const o = 12 * g;
      out[o] = xpos[3 * g]!;
      out[o + 1] = xpos[3 * g + 1]!;
      out[o + 2] = xpos[3 * g + 2]!;
      for (let k = 0; k < 9; k++) out[o + 3 + k] = xmat[9 * g + k]!;
    }
  }

  delete(): void {
    const data = this.data;
    const model = this.model;
    this.data = null;
    this.model = null;
    try {
      this.ik.delete();
      if (data !== null) data.delete();
    } finally {
      if (model !== null) model.delete();
    }
  }
}

/**
 * Checks the arguments of loadPrototypeScene (index.ts) before anything is
 * written to the VFS: a known scheme, PROTOTYPE_SCENE_PATH among the keys,
 * and every key a forward-slash repo-relative path. Returns the scheme.
 */
export function checkPrototypeLoad(files: ReadonlyMap<string, Uint8Array>, options: PrototypeSceneOptions): VerticalScheme {
  const scheme = options.scheme ?? DEFAULT_VERTICAL_SCHEME;
  if (!VERTICAL_SCHEMES.includes(scheme)) throw new Error(`loadPrototypeScene: unknown vertical scheme "${String(scheme)}".`);
  if (!files.has(PROTOTYPE_SCENE_PATH)) throw new Error(`loadPrototypeScene: files must include "${PROTOTYPE_SCENE_PATH}".`);
  for (const key of files.keys()) {
    const parts = key.split("/");
    if (key.length === 0 || key.startsWith("/") || key.includes("\\") || parts.some((q) => q === "" || q === "." || q === "..")) {
      throw new Error(`loadPrototypeScene: file key must be a forward-slash repo-relative path, got "${key}".`);
    }
  }
  return scheme;
}

/**
 * Builds the prototype scene around a model compiled from
 * PROTOTYPE_SCENE_PATH. Takes ownership of model: on success the scene frees
 * it in delete(); on failure it is freed here. Use loadPrototypeScene
 * (index.ts), which writes the files and compiles the model.
 */
export function prototypeSceneFromModel(mj: MainModule, model: MjModel, scheme: VerticalScheme): PrototypeSceneExt {
  let scene: MujocoPrototypeScene | undefined;
  try {
    scene = new MujocoPrototypeScene(mj, model, scheme);
    return scene;
  } finally {
    if (scene === undefined) model.delete();
  }
}
