/**
 * QA (week 2, day 2): helpers for the tests of vertical.ts and of the demo
 * cleaning in training.ts. Not a test file itself.
 *
 * referenceTrace() is the vertical rule written a second time, on purpose, for
 * the tests only: whole ticks and whole micrometres, no VerticalMachine. The
 * scene itself uses VerticalMachine, so a comparison with the scene alone
 * could not see an error inside that class.
 */
import {
  ACTUATE_TICKS,
  GRASP_Z,
  HOVER_Z,
  PLACE_Z,
  Z_STEP,
  parseDemoFile,
  type RecordedDemo,
  type TickKind,
  type VerticalScheme,
} from "../../../src/sim/index.js";
import { readRepoText } from "./helpersSim.js";

const um = (metres: number): number => Math.round(metres * 1e6);

/** Ticks from hover height down to z (and back up), the tick of the gripper change included. */
export const travelTicks = (z: number): number => Math.ceil((um(HOVER_Z) - um(z)) / um(Z_STEP));

/** Ticks on which the sequence still runs after the tick of the gripper change. */
export function sequenceTicks(scheme: VerticalScheme, gripper: 0 | 1): number {
  if (scheme === "fixed-low" || (scheme === "hover-drop" && gripper === 0)) return 0;
  return 2 * travelTicks(gripper === 1 ? GRASP_Z : PLACE_Z) + ACTUATE_TICKS - 1;
}

export interface ReferenceTrace {
  readonly kinds: TickKind[];
  /** The gripper_closed column: jaws commanded closed, as observed before each tick. */
  readonly jaw: number[];
}

/** Kind and observed jaw state of every tick, starting open and idle. */
export function referenceTrace(actions: readonly (readonly number[])[], scheme: VerticalScheme): ReferenceTrace {
  const kinds: TickKind[] = [];
  const jaw: number[] = [];
  let command = 0;
  let jaws = 0;
  let jawFrom = 0; // tick from which the jaws follow the command
  let busyUntil = 0; // first tick on which no sequence runs
  actions.forEach(([dx, dy, g], t) => {
    if (t >= jawFrom) jaws = command;
    jaw.push(jaws);
    if (t < busyUntil) {
      kinds.push("automatic");
    } else if ((g === 0 || g === 1) && g !== command) {
      command = g;
      const ticks = sequenceTicks(scheme, g);
      busyUntil = t + 1 + ticks;
      jawFrom = t + (ticks === 0 ? 1 : travelTicks(g === 1 ? GRASP_Z : PLACE_Z));
      kinds.push("change");
    } else {
      kinds.push(dx !== 0 || dy !== 0 ? "moving" : "idle");
    }
  });
  return { kinds, jaw };
}

/** n ticks of the same action. */
export type Segment = readonly [n: number, dx: number, dy: number, gripper: number];

export const actionsOf = (...segments: readonly Segment[]): number[][] =>
  segments.flatMap(([n, dx, dy, g]) => Array.from({ length: n }, () => [dx, dy, g]));

/**
 * A demo without physics. Every state row is unique (tag, tick), so a repeated
 * or swapped row shows; gripper_closed comes from referenceTrace.
 */
export function fakeDemo(actions: readonly (readonly number[])[], scheme: VerticalScheme, tag = 0): RecordedDemo {
  const { jaw } = referenceTrace(actions, scheme);
  return {
    actions,
    states: actions.map((_, t) => [0.2 + t * 1e-5, tag * 0.01, 0.1, jaw[t]!, 0.21, t * 1e-6, 0.065, 0.28, 0.04]),
    finalStateHash: "0".repeat(16),
    endReason: "finish",
  };
}

export interface CommittedDemos {
  readonly demos: RecordedDemo[];
  readonly scheme: VerticalScheme;
}

/** Reads and validates a committed demo file. */
export function readDemos(repoRelative: string): CommittedDemos {
  const parsed = parseDemoFile(readRepoText(repoRelative));
  if (!parsed.ok) throw new Error(`${repoRelative}: ${parsed.error}`);
  return parsed;
}

/** Calls f and returns the RangeError it threw; its message must be one line. */
export function rangeError(f: () => unknown): RangeError {
  try {
    f();
  } catch (err) {
    if (!(err instanceof RangeError)) throw new Error(`expected a RangeError, got ${String(err)}`, { cause: err });
    if (err.message === "" || /[\r\n]/.test(err.message)) throw new Error(`not a one-line message: ${JSON.stringify(err.message)}`, { cause: err });
    return err;
  }
  throw new Error("expected a RangeError, nothing was thrown");
}
