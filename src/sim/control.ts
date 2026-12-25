/**
 * Spike task 2: controller constants, the reachable demo region and the
 * cursor clamp. Pure arithmetic (sqrt only), deterministic.
 *
 * Every value here is documented, with how it was chosen or measured, in
 * src/sim/README.md ("Prototype API").
 */

// ---------------------------------------------------------------------------
// Heights (gripperframe site z, metres; table top z = 0.05, block centre at rest z ~ 0.065).

/**
 * Hover height. The jaw tips sit about 6 mm below gripperframe, so they clear the top of the block (z 0.08) by about 14 mm.
 * Not during fast back-and-forth cursor motion: the hand then dips, and the open jaws can hit the block (E26 in docs/known-issues.md).
 * A held block hangs about 3.3 cm above the table (block centre measured at z 0.098 while carried).
 */
export const HOVER_Z = 0.1;
/** Grasp height: jaw tips about 1 cm above the table, gripperframe at the block centre (+1 mm). */
export const GRASP_Z = 0.066;
/** Release height for an OPEN in the "hover-auto" scheme: the held block's bottom just above the table. */
export const PLACE_Z = 0.068;
/** Vertical speed of the automatic descend / lift, metres per tick (0.1 m/s). */
export const Z_STEP = 0.002;
/** Ticks the automatic sequence waits at the bottom while the jaws close or open (0.3 s). */
export const ACTUATE_TICKS = 15;

// ---------------------------------------------------------------------------
// Gripper (ctrl of the "gripper" position actuator, radians).

/** Open: the moving jaw tip about 4.7 cm from the fixed jaw tip at grasp height (block is 3 cm). */
export const GRIPPER_OPEN = 0.6;
/** Closed: the bottom of the ctrlrange; the actuator's force limit holds the block. */
export const GRIPPER_CLOSED = -0.17453;

// ---------------------------------------------------------------------------
// Speeds and rate limits.

/** Largest commanded end-effector step per tick and per axis of the recorded action, metres (0.25 m/s). */
export const MAX_EE_STEP = 0.005;
/** Keyboard: the cursor target moves this far per tick per held axis, metres (0.15 m/s). */
export const KEY_STEP = 0.003;
/** Largest change of any actuator target (ctrl) per tick, radians (5 rad/s, about the STS3215 servo's no-load speed). */
export const MAX_CTRL_STEP = 0.1;
/**
 * Recorded actions and states are quantised to 1/QUANTA_PER_METRE metres (1 micrometre):
 * round(v * 1e6) / 1e6 is the double nearest a 6-decimal number, so the demo
 * file holds every value exactly in at most 6 decimals. Actions are quantised
 * BEFORE they are applied, so the recorded action is exactly the applied one.
 */
export const QUANTA_PER_METRE = 1000000;

// ---------------------------------------------------------------------------
// Home and the reachable demo region.

/** Commanded end-effector position of keyframe "home" (gripperframe at hover height). */
export const HOME_EE: readonly [number, number, number] = Object.freeze([0.28, -0.04, HOVER_Z]) as readonly [number, number, number];

/** x of the vertical shoulder_pan axis (y = 0). The region is an annulus sector around it. */
export const REGION_CENTER_X = 0.0388;
/** Inner radius from the pan axis, metres (measured inner limit at hover height: about 0.13). */
export const REGION_R_MIN = 0.15;
/** Outer radius from the pan axis, metres (measured outer limit at hover height: about 0.28). */
export const REGION_R_MAX = 0.27;
/** Smallest x (table near edge 0.15 plus 1 cm). */
export const REGION_X_MIN = 0.16;
/** Largest |y| (table side edges +-0.15 minus 1 cm). */
export const REGION_Y_MAX = 0.14;

/** True if (x, y) lies in the clamp region (closed set). */
export function inReachRegion(x: number, y: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const dx = x - REGION_CENTER_X;
  const r2 = dx * dx + y * y;
  return x >= REGION_X_MIN && y <= REGION_Y_MAX && y >= -REGION_Y_MAX && r2 >= REGION_R_MIN * REGION_R_MIN && r2 <= REGION_R_MAX * REGION_R_MAX;
}

/**
 * Clamps (x, y) into the region: first into the box x >= REGION_X_MIN,
 * |y| <= REGION_Y_MAX, then radially (along the line to the pan axis) into
 * REGION_R_MIN <= r <= REGION_R_MAX. With these constants the radial step
 * never leaves the box (shown in src/sim/README.md), so the result is in the
 * region up to rounding. Not a Euclidean projection, but continuous and
 * cheap. Non-finite input returns the fallback point (fx, fy) unchanged.
 * Writes into out (length >= 2) and returns it.
 */
export function clampToReachRegion(x: number, y: number, out: Float64Array, fx: number, fy: number): Float64Array {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    out[0] = fx;
    out[1] = fy;
    return out;
  }
  let cx = x < REGION_X_MIN ? REGION_X_MIN : x;
  let cy = y > REGION_Y_MAX ? REGION_Y_MAX : y < -REGION_Y_MAX ? -REGION_Y_MAX : y;
  const dx = cx - REGION_CENTER_X;
  const r = Math.sqrt(dx * dx + cy * cy); // > 0: cx >= REGION_X_MIN > REGION_CENTER_X
  if (r > REGION_R_MAX) {
    const s = REGION_R_MAX / r;
    cx = REGION_CENTER_X + dx * s;
    cy = cy * s;
  } else if (r < REGION_R_MIN) {
    const s = REGION_R_MIN / r;
    cx = REGION_CENTER_X + dx * s;
    cy = cy * s;
  }
  out[0] = cx;
  out[1] = cy;
  return out;
}

/** Rounds v to the 1e-6 grid (round half up, as Math.round); -0 becomes 0. */
export function quantize(v: number): number {
  return Math.round(v * QUANTA_PER_METRE) / QUANTA_PER_METRE + 0;
}

// ---------------------------------------------------------------------------
// Scene layout (must match assets/scenes/so101_prototype_web.xml; checked at load).

/** Default block start xy (body pos in the scene XML; z 0.066, 1 mm above the table). */
export const BLOCK_START_XY: readonly [number, number] = Object.freeze([0.21, 0]) as readonly [number, number];
/** Target marker centre xy. */
export const TARGET_XY: readonly [number, number] = Object.freeze([0.28, 0.04]) as readonly [number, number];

// ---------------------------------------------------------------------------
// Where the block may start.

/** Block centre within this horizontal distance of the target centre counts as on the target, metres (the marker radius). The rest of the success rule is in rollout.ts. */
export const SUCCESS_RADIUS = 0.02;
/**
 * A block start must be at least SUCCESS_RADIUS plus this margin from the
 * target centre, metres, so that a block nobody has touched never counts as on
 * the target. 1 cm is far more than what moves an untouched block: rounding of
 * the start (under 0.001 mm) and settling onto the table (under 0.2 mm; 0.13 mm
 * was the largest measured).
 *
 * The margin does NOT cover a block that the hand touches. A missed grasp can
 * push the block onto the target without a lift (one can be enough near the
 * target, repeated ones can do it from farther away). The open jaws can also
 * knock it when the cursor moves quickly back and forth above it, because the
 * hand then dips. Both can still count as success (E3 in docs/known-issues.md).
 * The whole exclusion (3 cm) takes about 8% of the reach area.
 */
export const BLOCK_START_TARGET_MARGIN = 0.01;

/**
 * Checks a block start and returns it rounded with quantize(). Rounding comes
 * first; the rules apply to the rounded value: exactly two finite numbers,
 * inReachRegion, and at least SUCCESS_RADIUS + BLOCK_START_TARGET_MARGIN from
 * TARGET_XY. A start exactly at that distance is allowed. The distance is
 * compared in whole micrometres, so the boundary is exact. Throws an Error
 * naming the value and the broken rule. The result is a new array.
 */
export function checkBlockStart(start: readonly [number, number]): readonly [number, number] {
  const given: unknown = start; // callers may pass data that was never type-checked
  if (!Array.isArray(given)) throw new Error(`block start ${String(given)}: must be an array of two finite numbers`);
  const shown = `block start (${given.map((v) => (typeof v === "string" ? JSON.stringify(v) : String(v))).join(", ")})`;
  if (given.length !== 2 || !Number.isFinite(given[0]) || !Number.isFinite(given[1])) {
    throw new Error(`${shown}: must be exactly two finite numbers`);
  }
  const x = quantize(given[0] as number);
  const y = quantize(given[1] as number);
  if (!inReachRegion(x, y)) throw new Error(`${shown}: outside the reach region`);
  const ex = Math.round((x - TARGET_XY[0]) * QUANTA_PER_METRE);
  const ey = Math.round((y - TARGET_XY[1]) * QUANTA_PER_METRE);
  const min = Math.round((SUCCESS_RADIUS + BLOCK_START_TARGET_MARGIN) * QUANTA_PER_METRE);
  if (ex * ex + ey * ey < min * min) {
    throw new Error(`${shown}: closer than ${min / QUANTA_PER_METRE} m to the target centre (${TARGET_XY[0]}, ${TARGET_XY[1]})`);
  }
  return [x, y];
}
