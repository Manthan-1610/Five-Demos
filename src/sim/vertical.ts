/**
 * The vertical rule of the 50 Hz controller: when a gripper command is
 * accepted, and the automatic descend / actuate / lift sequence it starts.
 *
 * This is the only copy. The prototype scene (prototype.ts) drives the arm
 * with it, and the data cleaning (training.ts) steps it through recorded
 * actions to find the ticks on which the scene ignored them. No MuJoCo, no
 * physics: the state depends only on reset() and the gripper values since.
 */
import { ACTUATE_TICKS, GRASP_Z, HOME_EE, HOVER_Z, PLACE_Z, Z_STEP } from "./control.js";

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

/** Phase of the automatic vertical sequence. */
export type AutoPhase = "idle" | "descend" | "actuate" | "lift";

/**
 * The vertical state machine of one episode. Order within a control tick: the
 * caller reads sequenceActive (planar motion is accepted only if it is false),
 * then calls tick() once.
 */
export class VerticalMachine {
  readonly scheme: VerticalScheme;
  private cmdZ: number = HOME_EE[2];
  private desired = 0; // gripper command 0 open / 1 closed
  private jaw = 0; // jaws commanded 0 open / 1 closed
  private phase_: AutoPhase = "idle";
  private phaseTicks = 0;

  /** Starts as after reset(). Throws a RangeError on an unknown scheme. */
  constructor(scheme: VerticalScheme) {
    if (!VERTICAL_SCHEMES.includes(scheme)) throw new RangeError(`unknown vertical scheme "${String(scheme)}"`);
    this.scheme = scheme;
  }

  /** Idle at the height of HOME_EE, command and jaws both open (default) or both closed. */
  reset(closed = false): void {
    this.cmdZ = HOME_EE[2];
    this.desired = closed ? 1 : 0;
    this.jaw = this.desired;
    this.phase_ = "idle";
    this.phaseTicks = 0;
  }

  /** Commanded end-effector height, metres. */
  get z(): number {
    return this.cmdZ;
  }

  get phase(): AutoPhase {
    return this.phase_;
  }

  /** True while an automatic sequence runs. Read before tick(): that tick's recorded action is ignored. */
  get sequenceActive(): boolean {
    return this.phase_ !== "idle";
  }

  /** The accepted gripper command. */
  get gripperClosed(): boolean {
    return this.desired === 1;
  }

  /** True when the jaws are being commanded closed (lags gripperClosed during a sequence). */
  get jawClosed(): boolean {
    return this.jaw === 1;
  }

  /**
   * One control tick. Accepts the gripper command if no sequence runs, then
   * advances the height. A gripper value other than exactly 0 or 1 keeps the
   * current command. Returns true if the command changed on this tick.
   */
  tick(gripper: number | undefined): boolean {
    const g = gripper === 1 ? 1 : gripper === 0 ? 0 : this.desired;
    const changed = this.phase_ === "idle" && g !== this.desired;
    if (changed) {
      this.desired = g;
      this.gripperChanged();
    }
    this.stepVertical();
    return changed;
  }

  /** Starts the sequence for a new gripper command, or applies it at once, by scheme. */
  private gripperChanged(): void {
    if (this.scheme === "fixed-low") {
      this.jaw = this.desired;
    } else if (this.scheme === "hover-drop" && this.desired === 0) {
      this.jaw = 0;
    } else {
      this.phase_ = "descend";
      this.phaseTicks = 0;
    }
  }

  /** Advances the height and the sequence by one tick. */
  private stepVertical(): void {
    if (this.scheme === "fixed-low") {
      this.cmdZ = Math.max(GRASP_Z, this.cmdZ - Z_STEP);
      return;
    }
    if (this.phase_ === "descend") {
      const low = this.desired === 1 ? GRASP_Z : PLACE_Z;
      this.cmdZ = Math.max(low, this.cmdZ - Z_STEP);
      if (this.cmdZ === low) {
        this.phase_ = "actuate";
        this.phaseTicks = 0;
        this.jaw = this.desired;
      }
    } else if (this.phase_ === "actuate") {
      this.phaseTicks++;
      if (this.phaseTicks >= ACTUATE_TICKS) this.phase_ = "lift";
    } else if (this.phase_ === "lift") {
      this.cmdZ = Math.min(HOVER_Z, this.cmdZ + Z_STEP);
      if (this.cmdZ === HOVER_Z) this.phase_ = "idle";
    }
  }
}
