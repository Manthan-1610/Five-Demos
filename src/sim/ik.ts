/**
 * Spike task 2: inverse kinematics for the SO-101 'gripperframe' site.
 *
 * Damped least squares (Levenberg-Marquardt style) on the mj_jacSite
 * Jacobian, run on a SEPARATE scratch MjData, so a solve never touches the
 * live simulation state. Deterministic: fixed iteration cap, fixed constants,
 * fixed loop and summation order, only + - * / and Math.sqrt / abs / min /
 * max (determinism lint rules of src/sim).
 *
 * Task (5 rows, 4 unknowns):
 * - 3 rows: gripperframe position = target xyz.
 * - 2 rows: the approach axis (the site's local x axis, which points out of
 *   the jaws) = world (0, 0, -1). Error vector a x d = (-a_y, a_x, 0) for
 *   d = (0, 0, -1), matched against rows 0 and 1 of the rotational Jacobian
 *   (world angular velocity about x and y), weighted by IK_ORI_WEIGHT.
 *   Rotation about world z does not change the tilt, so its row is left out.
 * - Unknowns: shoulder_pan, shoulder_lift, elbow_flex, wrist_flex.
 *   wrist_roll is FIXED at WRIST_ROLL_FIXED (its column is excluded): for a
 *   vertical approach it only spins the jaws about the approach axis and
 *   would make the problem redundant. The gripper joint does not move the
 *   site.
 *
 * Joint values are clamped to the intersection of the joint range and the
 * actuator ctrlrange inside every iteration and on output.
 */
import type { MainModule, MjData, MjModel } from "@mujoco/mujoco";

/** Name of the IK site (on the gripper body, between the jaw tips). */
export const IK_SITE_NAME = "gripperframe";

/** Actuator / joint names in actuator order. Actuator i drives the joint of the same name. */
export const ARM_ACTUATOR_NAMES: readonly string[] = Object.freeze([
  "shoulder_pan",
  "shoulder_lift",
  "elbow_flex",
  "wrist_flex",
  "wrist_roll",
  "gripper",
]);

/** Indices into ARM_ACTUATOR_NAMES / ctrl. */
export const CTRL_PAN = 0;
export const CTRL_LIFT = 1;
export const CTRL_ELBOW = 2;
export const CTRL_FLEX = 3;
export const CTRL_ROLL = 4;
export const CTRL_GRIPPER = 5;

/** Number of joints IK solves for (pan, lift, elbow, flex). */
export const IK_JOINTS = 4;

/** Hard iteration cap per solve (fixed loop bound). */
export const IK_MAX_ITERS = 50;
/** Damping lambda of the damped least squares step (lambda^2 is added to J^T J). */
export const IK_DAMPING = 0.01;
/**
 * Weight of the two orientation rows, metres per radian. Small on purpose:
 * where a vertical approach is reachable both errors go to zero anyway; where
 * it is not (wrist_flex at its limit, high and close to the base), the least
 * squares compromise keeps the position error tiny and lets the jaws tilt.
 */
export const IK_ORI_WEIGHT = 0.02;
/** Largest change of any joint in one IK iteration, radians. */
export const IK_MAX_ITER_STEP = 0.2;
/** Convergence: position error at most this (metres, 0.1 mm) ... */
export const IK_POS_TOL = 0.0001;
/** ... and orientation error (1 - cos of the angle to straight down) at most this: 0.5 degrees. Early stop only. */
export const IK_ORI_TOL = 0.00003807693582869032;
/** Early stop when the largest joint step of an iteration is below this (radians): the least squares optimum. */
export const IK_STALL_STEP = 1e-7;

/** Reachable (bench, cursor clamp region): position error at most 2 mm ... */
export const REACH_POS_TOL = 0.002;
/** ... and approach axis within 15 degrees of straight down: 1 - cos(15 deg) (cos 15 deg = 0.9659258262890683). */
export const REACH_ORI_TOL = 0.03407417371093169;

/** wrist_roll joint target, radians, held constant by the controller (jaws close along world y at pan 0). */
export const WRIST_ROLL_FIXED = 0;

export interface IkResult {
  /** Joint values for pan, lift, elbow, flex (length IK_JOINTS), clamped to the joint limits. */
  readonly q: Float64Array;
  /** Number of DLS updates taken (0..IK_MAX_ITERS). */
  readonly iterations: number;
  /** |site position - target|, metres, at q. */
  readonly posError: number;
  /** 1 - cos(angle between the approach axis and straight down), at q (0 = vertical, 2 = straight up). */
  readonly oriError: number;
  /** posError <= REACH_POS_TOL and oriError <= REACH_ORI_TOL: the target is reached within the documented tolerances. */
  readonly converged: boolean;
}

/** Per-joint [lo, hi] = joint range intersected with actuator ctrlrange, read from the model. */
export interface JointLimits {
  readonly lo: Float64Array;
  readonly hi: Float64Array;
}

/** Clamps v to [lo, hi]; a non-finite v returns fallback (clamped too). */
export function clampFinite(v: number, lo: number, hi: number, fallback: number): number {
  const x = Number.isFinite(v) ? v : fallback;
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Reads the 6 actuator limits (joint range intersected with ctrlrange) and
 * checks that actuator i drives the joint named ARM_ACTUATOR_NAMES[i].
 */
export function readActuatorLimits(mj: MainModule, model: MjModel): {
  limits: JointLimits;
  qposAdr: Int32Array;
  dofAdr: Int32Array;
} {
  const n = ARM_ACTUATOR_NAMES.length;
  if (model.nu !== n) throw new Error(`IK: expected ${n} actuators, the model has ${model.nu}.`);
  const lo = new Float64Array(n);
  const hi = new Float64Array(n);
  const qposAdr = new Int32Array(n);
  const dofAdr = new Int32Array(n);
  const jntRange = model.jnt_range as Float64Array;
  const ctrlRange = model.actuator_ctrlrange as Float64Array;
  const trnid = model.actuator_trnid as Int32Array;
  const jntQposAdr = model.jnt_qposadr as Int32Array;
  const jntDofAdr = model.jnt_dofadr as Int32Array;
  for (let i = 0; i < n; i++) {
    const name = ARM_ACTUATOR_NAMES[i]!;
    const act = mj.mj_name2id(model, mj.mjtObj.mjOBJ_ACTUATOR.value, name);
    const jnt = mj.mj_name2id(model, mj.mjtObj.mjOBJ_JOINT.value, name);
    if (act !== i) throw new Error(`IK: actuator "${name}" must be actuator ${i}, got ${act}.`);
    if (jnt < 0 || trnid[2 * i] !== jnt) throw new Error(`IK: actuator "${name}" does not drive joint "${name}".`);
    lo[i] = Math.max(jntRange[2 * jnt]!, ctrlRange[2 * i]!);
    hi[i] = Math.min(jntRange[2 * jnt + 1]!, ctrlRange[2 * i + 1]!);
    qposAdr[i] = jntQposAdr[jnt]!;
    dofAdr[i] = jntDofAdr[jnt]!;
  }
  return { limits: { lo, hi }, qposAdr, dofAdr };
}

/**
 * Solves 4x4 symmetric positive definite A x = b in place by Gaussian
 * elimination without pivoting (A = J^T J + lambda^2 I is SPD). Fixed loop
 * order. Writes x into b.
 */
function solve4(a: Float64Array, b: Float64Array): void {
  const n = IK_JOINTS;
  for (let k = 0; k < n; k++) {
    const pivot = a[k * n + k]!;
    for (let i = k + 1; i < n; i++) {
      const f = a[i * n + k]! / pivot;
      for (let j = k; j < n; j++) a[i * n + j] = a[i * n + j]! - f * a[k * n + j]!;
      b[i] = b[i]! - f * b[k]!;
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i]!;
    for (let j = i + 1; j < n; j++) s -= a[i * n + j]! * b[j]!;
    b[i] = s / a[i * n + i]!;
  }
}

/**
 * The IK solver. Owns one scratch MjData and two Jacobian buffers; call
 * delete() to free them. solve() reads only the model and writes only the
 * scratch data.
 */
export class IkSolver {
  readonly limits: JointLimits;
  private readonly mj: MainModule;
  private readonly model: MjModel;
  private scratch: MjData | null;
  private jacp: { GetView(): unknown; delete(): void } | null;
  private jacr: { GetView(): unknown; delete(): void } | null;
  private readonly site: number;
  private readonly nv: number;
  private readonly qposAdr: Int32Array;
  private readonly dofAdr: Int32Array;
  // Work arrays, allocated once.
  private readonly jac = new Float64Array(5 * IK_JOINTS);
  private readonly err = new Float64Array(5);
  private readonly ata = new Float64Array(IK_JOINTS * IK_JOINTS);
  private readonly atb = new Float64Array(IK_JOINTS);
  private readonly ataCopy = new Float64Array(IK_JOINTS * IK_JOINTS);
  private readonly atbCopy = new Float64Array(IK_JOINTS);
  private readonly sitePos = new Float64Array(3);
  private readonly siteAxis = new Float64Array(3);

  constructor(mj: MainModule, model: MjModel) {
    this.mj = mj;
    this.model = model;
    this.nv = model.nv;
    this.site = mj.mj_name2id(model, mj.mjtObj.mjOBJ_SITE.value, IK_SITE_NAME);
    if (this.site < 0) throw new Error(`IK: the model has no site named "${IK_SITE_NAME}".`);
    const { limits, qposAdr, dofAdr } = readActuatorLimits(mj, model);
    this.limits = limits;
    this.qposAdr = qposAdr;
    this.dofAdr = dofAdr;
    this.scratch = new mj.MjData(model);
    this.jacp = null;
    this.jacr = null;
    try {
      this.jacp = new mj.DoubleBuffer(3 * this.nv);
      this.jacr = new mj.DoubleBuffer(3 * this.nv);
    } catch (err) {
      this.delete();
      throw err;
    }
  }

  private parts(): { data: MjData; jacp: { GetView(): unknown }; jacr: { GetView(): unknown } } {
    if (this.scratch === null || this.jacp === null || this.jacr === null) throw new Error("IkSolver has been deleted.");
    return { data: this.scratch, jacp: this.jacp, jacr: this.jacr };
  }

  /**
   * Forward kinematics of the scratch data at arm joints q (pan, lift,
   * elbow, flex) with wrist_roll = WRIST_ROLL_FIXED. Fills sitePos and
   * siteAxis (approach axis = site x axis, world frame). If withJac, also
   * fills the 5 x 4 task Jacobian.
   */
  private evaluate(q: Float64Array, withJac: boolean): void {
    const { data, jacp, jacr } = this.parts();
    const qpos = data.qpos as Float64Array;
    for (let j = 0; j < IK_JOINTS; j++) qpos[this.qposAdr[j]!] = q[j]!;
    qpos[this.qposAdr[CTRL_ROLL]!] = WRIST_ROLL_FIXED;
    this.mj.mj_kinematics(this.model, data);
    const xpos = data.site_xpos as Float64Array;
    const xmat = data.site_xmat as Float64Array;
    const s = this.site;
    this.sitePos[0] = xpos[3 * s]!;
    this.sitePos[1] = xpos[3 * s + 1]!;
    this.sitePos[2] = xpos[3 * s + 2]!;
    this.siteAxis[0] = xmat[9 * s]!;
    this.siteAxis[1] = xmat[9 * s + 3]!;
    this.siteAxis[2] = xmat[9 * s + 6]!;
    if (!withJac) return;
    this.mj.mj_comPos(this.model, data);
    this.mj.mj_jacSite(this.model, data, jacp, jacr, s);
    const jp = jacp.GetView() as Float64Array;
    const jr = jacr.GetView() as Float64Array;
    const nv = this.nv;
    for (let j = 0; j < IK_JOINTS; j++) {
      const dof = this.dofAdr[j]!;
      this.jac[0 * IK_JOINTS + j] = jp[0 * nv + dof]!;
      this.jac[1 * IK_JOINTS + j] = jp[1 * nv + dof]!;
      this.jac[2 * IK_JOINTS + j] = jp[2 * nv + dof]!;
      this.jac[3 * IK_JOINTS + j] = IK_ORI_WEIGHT * jr[0 * nv + dof]!;
      this.jac[4 * IK_JOINTS + j] = IK_ORI_WEIGHT * jr[1 * nv + dof]!;
    }
  }

  /**
   * Solves for the arm joints that put 'gripperframe' at target (xyz) with
   * the jaws pointing straight down, starting from warmStart (pan, lift,
   * elbow, flex; the controller passes its current joint TARGETS). A
   * non-finite warm-start entry is replaced by the middle of its range; a
   * non-finite target returns the clamped warm start with iterations 0 and
   * posError Infinity. Never mutates the live simulation.
   */
  solve(target: ArrayLike<number>, warmStart: ArrayLike<number>): IkResult {
    const lo = this.limits.lo;
    const hi = this.limits.hi;
    const q = new Float64Array(IK_JOINTS);
    for (let j = 0; j < IK_JOINTS; j++) q[j] = clampFinite(warmStart[j]!, lo[j]!, hi[j]!, 0.5 * (lo[j]! + hi[j]!));
    const tx = target[0]!;
    const ty = target[1]!;
    const tz = target[2]!;
    if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) {
      return { q, iterations: 0, posError: Infinity, oriError: Infinity, converged: false };
    }
    let iterations = 0;
    let posError = Infinity;
    let oriError = Infinity;
    let converged = false;
    for (let it = 0; it <= IK_MAX_ITERS; it++) {
      const last = it === IK_MAX_ITERS;
      this.evaluate(q, true);
      const ex = tx - this.sitePos[0]!;
      const ey = ty - this.sitePos[1]!;
      const ez = tz - this.sitePos[2]!;
      const ax = this.siteAxis[0]!;
      const ay = this.siteAxis[1]!;
      const az = this.siteAxis[2]!;
      posError = Math.sqrt(ex * ex + ey * ey + ez * ez);
      oriError = 1 + az;
      converged = posError <= REACH_POS_TOL && oriError <= REACH_ORI_TOL;
      if ((posError <= IK_POS_TOL && oriError <= IK_ORI_TOL) || last) break;
      this.err[0] = ex;
      this.err[1] = ey;
      this.err[2] = ez;
      this.err[3] = IK_ORI_WEIGHT * -ay;
      this.err[4] = IK_ORI_WEIGHT * ax;
      // A = J^T J + lambda^2 I, b = J^T e (fixed summation order over rows).
      for (let i = 0; i < IK_JOINTS; i++) {
        for (let j = 0; j < IK_JOINTS; j++) {
          let s = 0;
          for (let r = 0; r < 5; r++) s += this.jac[r * IK_JOINTS + i]! * this.jac[r * IK_JOINTS + j]!;
          this.ata[i * IK_JOINTS + j] = i === j ? s + IK_DAMPING * IK_DAMPING : s;
        }
        let t = 0;
        for (let r = 0; r < 5; r++) t += this.jac[r * IK_JOINTS + i]! * this.err[r]!;
        this.atb[i] = t;
      }
      this.ataCopy.set(this.ata);
      this.atbCopy.set(this.atb);
      solve4(this.ata, this.atb);
      // Active set: a joint sitting on a limit whose step points outward is
      // locked (its row and column replaced by the identity, its rhs 0) and
      // the step is solved again, so the other joints compensate instead of
      // stalling on the clamp.
      let locked = false;
      for (let j = 0; j < IK_JOINTS; j++) {
        const st = this.atb[j]!;
        if ((q[j]! <= lo[j]! && st < 0) || (q[j]! >= hi[j]! && st > 0)) {
          locked = true;
          for (let k = 0; k < IK_JOINTS; k++) {
            this.ataCopy[j * IK_JOINTS + k] = 0;
            this.ataCopy[k * IK_JOINTS + j] = 0;
          }
          this.ataCopy[j * IK_JOINTS + j] = 1;
          this.atbCopy[j] = 0;
        }
      }
      if (locked) {
        solve4(this.ataCopy, this.atbCopy);
        this.atb.set(this.atbCopy);
      }
      let maxStep = 0;
      for (let j = 0; j < IK_JOINTS; j++) maxStep = Math.max(maxStep, Math.abs(this.atb[j]!));
      const scale = maxStep > IK_MAX_ITER_STEP ? IK_MAX_ITER_STEP / maxStep : 1;
      let finite = true;
      for (let j = 0; j < IK_JOINTS; j++) {
        const next = q[j]! + scale * this.atb[j]!;
        if (!Number.isFinite(next)) finite = false;
      }
      if (!finite) break; // keep the last finite q
      let moved = 0;
      for (let j = 0; j < IK_JOINTS; j++) {
        const next = clampFinite(q[j]! + scale * this.atb[j]!, lo[j]!, hi[j]!, q[j]!);
        moved = Math.max(moved, Math.abs(next - q[j]!));
        q[j] = next;
      }
      iterations = it + 1;
      if (moved < IK_STALL_STEP) {
        // Stalled at the least squares optimum: re-evaluate the errors at q and stop.
        this.evaluate(q, false);
        const sx = tx - this.sitePos[0]!;
        const sy = ty - this.sitePos[1]!;
        const sz = tz - this.sitePos[2]!;
        posError = Math.sqrt(sx * sx + sy * sy + sz * sz);
        oriError = 1 + this.siteAxis[2]!;
        converged = posError <= REACH_POS_TOL && oriError <= REACH_ORI_TOL;
        break;
      }
    }
    return { q, iterations, posError, oriError, converged };
  }

  /** Forward kinematics only: site position for arm joints q (pan, lift, elbow, flex), on the scratch data. */
  sitePosition(q: ArrayLike<number>): Float64Array {
    const qq = new Float64Array(IK_JOINTS);
    for (let j = 0; j < IK_JOINTS; j++) qq[j] = q[j]!;
    this.evaluate(qq, false);
    return Float64Array.from(this.sitePos);
  }

  /** Frees the scratch MjData and the Jacobian buffers. Idempotent. */
  delete(): void {
    const data = this.scratch;
    const jp = this.jacp;
    const jr = this.jacr;
    this.scratch = null;
    this.jacp = null;
    this.jacr = null;
    try {
      if (jp !== null) jp.delete();
      if (jr !== null) jr.delete();
    } finally {
      if (data !== null) data.delete();
    }
  }
}
