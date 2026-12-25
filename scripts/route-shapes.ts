/**
 * Route shapes of recorded demos: a companion to `npm run divergence`.
 *
 *   npm run route-shapes -- <demos.json>
 *
 * The divergence report says which demo pairs differ. This script says how.
 * For every demo (`demos[i]`) it reports:
 * - endReason, ticks, seconds, gripperToggles (changes of the gripper action)
 *   and finalBlockToTargetM (block centre to target centre, xy);
 * - replayMatches: whether replaying the actions from home reproduces the
 *   stored finalStateHash;
 * - approach and carry: the same two phases as the divergence metric (via
 *   demoPhasePaths; null when missing). For each phase's gripperframe xy path:
 *   chordM (straight distance from its start to its end), pathLengthM,
 *   pathToChord, and maxLeftM / maxRightM, the largest perpendicular distance
 *   from the chord on each side (both >= 0), left and right as seen in the
 *   direction of travel. For the carry from the block to the target, left is
 *   the side nearer the arm base.
 *
 * It also prints, for every pair, the per-phase discounted Frechet distance
 * (approachM, carryM), so a set can be judged on the carry alone, and counts
 * the pairs above THRESHOLD_M per phase; a missing phase counts as above.
 *
 * The output is JSON on stdout. Exit 0, or exit 2 (after printing) if any
 * demo fails to replay to its finalStateHash. On a missing or invalid file it
 * prints ONE line to stderr and exits 1.
 *
 * Demos that start the block anywhere but BLOCK_START_XY cannot be replayed yet
 * (replayDemo throws; D1 in docs/known-issues.md). A file that contains one
 * gets no report: one line on stderr and exit 1.
 */
import { readFileSync, statSync } from "node:fs";
import {
  CONTROL_HZ,
  MAX_DEMO_FILE_BYTES,
  THRESHOLD_M,
  TARGET_XY,
  demoPhasePaths,
  discountedPhaseDistance,
  loadMujoco,
  loadPrototypeScene,
  parseDemoFile,
  replayDemo,
  type XyPath,
} from "../src/sim/index.js";
import { readPrototypeSceneFiles } from "../src/sim/nodeAssets.js";

function die(message: string): never {
  process.stderr.write(`route-shapes: ${message.replace(/\s+/g, " ").trim()}\n`);
  process.exit(1);
}

const round = (v: number, digits = 4): number => Number(v.toFixed(digits));

interface PhaseShape {
  chordM: number;
  pathLengthM: number;
  /** pathLengthM / chordM. */
  pathToChord: number;
  /** Largest deviation to the left of the chord (>= 0), in the direction of travel. */
  maxLeftM: number;
  /** Largest deviation to the right of the chord (>= 0). */
  maxRightM: number;
}

function phaseShape(p: XyPath): PhaseShape {
  const n = p.length / 2;
  const ax = p[0]!;
  const ay = p[1]!;
  const dx = p[2 * n - 2]! - ax;
  const dy = p[2 * n - 1]! - ay;
  const chord = Math.sqrt(dx * dx + dy * dy);
  let left = 0;
  let right = 0;
  let length = 0;
  for (let k = 0; k < n; k++) {
    const x = p[2 * k]!;
    const y = p[2 * k + 1]!;
    if (chord > 0) {
      const side = (dx * (y - ay) - dy * (x - ax)) / chord; // > 0: left of travel
      if (side > left) left = side;
      if (-side > right) right = -side;
    }
    if (k > 0) {
      const sx = x - p[2 * k - 2]!;
      const sy = y - p[2 * k - 1]!;
      length += Math.sqrt(sx * sx + sy * sy);
    }
  }
  return {
    chordM: round(chord),
    pathLengthM: round(length),
    pathToChord: chord > 0 ? round(length / chord, 2) : 0,
    maxLeftM: round(left),
    maxRightM: round(right),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1) die("usage: npm run route-shapes -- <demos.json>");
  const path = args[0]!;
  let size = 0;
  try {
    const st = statSync(path);
    if (!st.isFile()) die(`${path} is not a file`);
    size = st.size;
  } catch (err) {
    die(`cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (size > MAX_DEMO_FILE_BYTES) die(`${path} is ${size} bytes, more than the limit of ${MAX_DEMO_FILE_BYTES}`);
  const parsed = parseDemoFile(readFileSync(path, "utf8"));
  if (!parsed.ok) die(`${path}: ${parsed.error}`);
  const { demos, scheme } = parsed;

  const mj = await loadMujoco();
  const scene = loadPrototypeScene(mj, readPrototypeSceneFiles(), { scheme });
  const phases: (readonly [XyPath | null, XyPath | null])[] = [];
  const perDemo = demos.map((d, i) => {
    const replayMatches = replayDemo(scene, d) === d.finalStateHash;
    const [approach, carry] = demoPhasePaths(d);
    phases.push([approach, carry]);
    let toggles = 0;
    for (let k = 1; k < d.actions.length; k++) if (d.actions[k]![2] !== d.actions[k - 1]![2]) toggles++;
    const last = d.states[d.states.length - 1]!;
    const bx = last[4]! - TARGET_XY[0];
    const by = last[5]! - TARGET_XY[1];
    return {
      demo: i,
      endReason: d.endReason,
      ticks: d.actions.length,
      seconds: round(d.actions.length / CONTROL_HZ, 2),
      gripperToggles: toggles,
      replayMatches,
      finalBlockToTargetM: round(Math.sqrt(bx * bx + by * by)),
      approach: approach ? phaseShape(approach) : null,
      carry: carry ? phaseShape(carry) : null,
    };
  });
  scene.delete();

  const pairs: { a: number; b: number; approachM: number | null; carryM: number | null }[] = [];
  for (let a = 0; a < phases.length; a++) {
    for (let b = a + 1; b < phases.length; b++) {
      const pa = phases[a]!;
      const pb = phases[b]!;
      pairs.push({
        a,
        b,
        approachM: pa[0] && pb[0] ? round(discountedPhaseDistance(pa[0], pb[0])) : null,
        carryM: pa[1] && pb[1] ? round(discountedPhaseDistance(pa[1], pb[1])) : null,
      });
    }
  }
  const over = (key: "approachM" | "carryM"): number =>
    pairs.filter((p) => p[key] === null || p[key]! > THRESHOLD_M).length;

  const out = {
    file: path,
    scheme,
    thresholdMetres: THRESHOLD_M,
    demos: perDemo,
    pairs,
    approachPairsOverThreshold: over("approachM"),
    carryPairsOverThreshold: over("carryM"),
    totalPairs: pairs.length,
  };
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  if (perDemo.some((d) => !d.replayMatches)) {
    process.stderr.write("route-shapes: at least one demo did not replay to its finalStateHash\n");
    process.exitCode = 2;
  }
}

main().catch((err: unknown) => die(`unexpected error (${err instanceof Error ? err.message : String(err)})`));
