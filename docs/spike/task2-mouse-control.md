# Spike task 2: mouse-control prototype and route divergence

This spike builds the smallest browser prototype in which a person:
- moves the SO-101 gripper with the mouse (or the keyboard);
- picks up the 3 cm block and puts it on a target;
- records demos that `src/core` can train on.

It also measures how often five demos take clearly different routes. It answers the four week-1 spike questions for three parts of the design doc (*Five Demos — Design Doc*, kept outside this repo):
- 'MVP flow (Act 2)' step 2;
- 'Learning design / Known trap: averaged demos';
- 'Risks: Mouse demos feel clumsy'.

It is not the MVP UI: there is no Preact, no training, no heatmap and no share links.

Every number here comes from one of four places:
- the bench JSON in `bench/results/`, given with its key path;
- a code constant;
- a check run while reviewing this spike, which is marked as *review check* because it is not in the JSON. Review checks were run with uncommitted scratch scripts and cannot be reproduced from the repo, so treat them as indicative;
- the founder's two sets of 5 recorded demos, the only human measurements, in [Founder result](#founder-result).

[Not measured](#not-measured-and-needs-a-human) lists what still needs a human or a real GPU. The procedure for recording demos is in [Founder steps](#founder-steps).

Raw results: [prototype.json](../../bench/results/prototype.json), [web-size.json](../../bench/results/web-size.json) and [frames.headless.json](../../bench/results/frames.headless.json).

## Setup

| Item | Value |
| --- | --- |
| Bench runs | `prototype.json` at 2026-12-23T22:33:44Z, `web-size.json` at 22:34:23Z and `frames.headless.json` at 21:14:59Z (`env.date`). All three ran on the uncommitted task-2 tree on top of `69b7524` (`dirty: true`). |
| Machine | Windows 11 laptop with an Intel i7-11800H (16 logical CPUs) and Node v22.17.1 (`env`) |
| Browser | Headless Chromium 161.0.8219.4 (Playwright) with SwiftShader software WebGL, at 1280 x 800 (`frames.headless.json` `env`) |
| Engine | `@mujoco/mujoco` 4.2.0 (`prototype.json` `env.mujocoVersion`) |
| New pinned packages | `vite` 8.4.5, `three` 0.188.0, `@types/three` 0.188.0 and `@playwright/test` 1.66.1. `npm ls vite` shows a single, deduped vite@8.4.5. |
| Scene | [`assets/scenes/so101_prototype_web.xml`](../../assets/scenes/so101_prototype_web.xml). It uses the web arm, floor and table of `so101_block_web.xml`. The block is at (0.21, 0, 0.066) m. A visual-only target marker (radius 0.02 m) is at (0.28, 0.04) m. Keyframe `home` puts the gripperframe at (0.28, −0.04, 0.10) m. Tick-0 stateHash is `1808baf5708e8723`. |

The block sits 4 cm closer to the arm than in the spike scene. This keeps both legs of the task, and 6.5 cm detours on either side of them, inside the reachable region (Q1). The existing spike scenes and their golden hashes (`5ead5bac00f8a5a2`, `d6c4008b2c70fca5`) are unchanged.

## Summary

| Question | Answer | Verdict |
| --- | --- | --- |
| Q1 IK reach and smoothness | IK reaches 603 of 651 table grid points at grasp height and 508 of 651 at hover height. The cursor is clamped to a 360-point region (55% of the table grid), and every point in it is reachable at both heights. IK converges within 5 iterations while tracking. The largest arm joint step per tick is 0.034 rad, against a limit of 0.1 rad. | **GO** inside the clamp region |
| Q2 grasp and place | Over 30 seeded *scripted* demos per scheme: hover-auto succeeds 30/30, hover-drop 30/30 and fixed-low 10/30. | **GO (scripted demos)** with hover-auto. Human aim tolerance is not measured. |
| Q3 directness | One 50 Hz tick costs 406 µs at the p95 in Node, against a 20,000 µs budget. Headless, software-rendered Chromium gives 33.3 ms frames and 65.3 ms median input-to-render-submit latency. | Simulation cost **GO**. 60 fps and felt directness need a real GPU and a human. |
| Q4 route divergence | The metric (threshold 0.03 m) separated the generator's same-route and 3-left/2-right sets in every seed. The founder's first 5 demos: **10 of 10 pairs divergent**. Part of that comes from a page artifact in the approach; the carry routes also differ (9 of 10 pairs over 3 cm). A second set, recorded after the page fix, gave 4 of 10, with no carry pair over 3 cm. See [Founder result](#founder-result). | Tooling **ready**. The founder's smoke test is recorded; the non-expert measurement is still to come. |
| First-load size | 2,329,401 B on the wire across 23 files | **GO** against the 5,000,000 B budget, if the host gzips `mujoco.wasm` |

All 7 gates in `prototype.json` `gates` pass. `npm run bench:proto -- --check` exits 1 if any gate fails.

## Q1: IK reach and smoothness

**Answer.** Yes, inside the measured clamp region, which is not the whole table.
- **Tracking.** During 30 scripted demos each IK solve took at most 5 iterations. The IK solution residual was at most 0.30 mm (`q1.ik.trackingSolves`).
- **Arm following.** The physical arm follows the commanded point less tightly than the residual suggests. A review check over the same 30 demos measured the gap between the gripperframe and the commanded point at a median of 0.18 mm in xy, a p95 of 1.2 mm and a max of 2.6 mm. In z the max was 3.0 mm.
- **Smoothness.** Arm joint targets change by at most 0.0343 rad per tick, about a third of the 0.1 rad rate limit (`q1.smoothness.armJoints.maxStepRad`).

**Method.** Damped least squares on the `mj_jacSite` Jacobian of the site `gripperframe`, with 3 position rows and 2 tilt rows over 4 joints (pan, lift, elbow and flex).
- **Scratch data.** IK runs on a scratch `MjData`, so it never changes the simulation. The 1,302 grid solves leave `stateHash()` unchanged (`q1.ik.ikDoesNotMutateState`).
- **Warm start.** Each solve starts from the current joint targets.
- **Wrist roll** is fixed at 0. In a vertical approach it would only spin the jaws.
- **Constants:**
  - `IK_MAX_ITERS` 50;
  - `IK_DAMPING` 0.01;
  - `IK_ORI_WEIGHT` 0.02 m/rad;
  - per-iteration step at most 0.2 rad;
  - joints clamped to the intersection of joint range and ctrlrange every iteration.

**Reachability.** IK is solved from the home pose to every point of a 1 cm grid over the table top. The grid spans x 0.15 to 0.35 m and y −0.15 to 0.15 m, which is 651 points. A point is reachable when the solve ends within 2 mm and within 15° of straight down (`q1.reachability.reachableRule`). The tolerance is 15° rather than 5° because the wrist_flex limit makes a strictly vertical approach impossible high up and close to the base.

| Height | Reachable | Unreachable area |
| --- | ---: | --- |
| Grasp, z 0.066 m | 603 / 651 | the far corners |
| Hover, z 0.10 m | 508 / 651 | the far corners, beyond r 0.291 m from the pan axis, and a band within r 0.123 m of it |

**The clamp region** is where the cursor target is clamped before it reaches IK (`q1.reachability.clampRegion`). It is an annulus sector around the pan axis at (0.0388, 0):
- 0.15 m ≤ r ≤ 0.27 m;
- x ≥ 0.16 m;
- |y| ≤ 0.14 m.

It holds 360 grid points, all reachable at both heights (gate `everyInRegionPointReachable`). Inside the region:
- the largest tilt is 4.1° at grasp height and 11.3° at hover height;
- the largest iteration count is 16 at grasp height and 12 at hover height (18 over all reachable points; derived from `q1.reachability.maps`).

**Design-doc impact.** MVP steps 4–5 ask for "randomized start position across the table" and a "heatmap over the table". Both must use this region, not the whole table. (Update 2026-12-24: the design doc now limits start positions to the area the arm can reach, and the heatmap covers that area.)

<details><summary>Reachability map at hover height (the binding constraint)</summary>

Rows run from y +0.15 m at the top to −0.15 m at the bottom. Columns run from x 0.15 m (near the base) to 0.35 m, 1 cm apart.
- `O`: reachable and inside the clamp region.
- `+`: reachable but outside the region.
- `.`: unreachable.
- `B`: block start. `T`: target. `H`: home.

Rendered from `q1.reachability.maps[1].points`.

```text
  0.15  + + + + + + + + + + + + + + . . . . . . .
  0.14  + O O O O O O O O O O O + + + . . . . . .
  0.13  + O O O O O O O O O O O O + + . . . . . .
  0.12  + O O O O O O O O O O O O O + + . . . . .
  0.11  + O O O O O O O O O O O O O + + . . . . .
  0.10  + O O O O O O O O O O O O O + + + . . . .
  0.09  + O O O O O O O O O O O O O O + + . . . .
  0.08  + + O O O O O O O O O O O O O + + . . . .
  0.07  + + + O O O O O O O O O O O O + + + . . .
  0.06  + + + O O O O O O O O O O O O O + + . . .
  0.05  . + + + O O O O O O O O O O O O + + . . .
  0.04  . + + + O O O O O O O O O T O O + + . . .
  0.03  . + + + O O O O O O O O O O O O + + . . .
  0.02  . . + + O O O O O O O O O O O O + + . . .
  0.01  . . + + O O O O O O O O O O O O + + . . .
  0.00  . . + + O O B O O O O O O O O O + + . . .
 -0.01  . . + + O O O O O O O O O O O O + + . . .
 -0.02  . . + + O O O O O O O O O O O O + + . . .
 -0.03  . + + + O O O O O O O O O O O O + + . . .
 -0.04  . + + + O O O O O O O O O H O O + + . . .
 -0.05  . + + + O O O O O O O O O O O O + + . . .
 -0.06  + + + O O O O O O O O O O O O O + + . . .
 -0.07  + + + O O O O O O O O O O O O + + + . . .
 -0.08  + + O O O O O O O O O O O O O + + . . . .
 -0.09  + O O O O O O O O O O O O O O + + . . . .
 -0.10  + O O O O O O O O O O O O O + + + . . . .
 -0.11  + O O O O O O O O O O O O O + + . . . . .
 -0.12  + O O O O O O O O O O O O O + + . . . . .
 -0.13  + O O O O O O O O O O O O + + . . . . . .
 -0.14  + O O O O O O O O O O O + + + . . . . . .
 -0.15  + + + + + + + + + + + + + + . . . . . . .
```

</details>

**Limits on motion.**
- **Commanded point speed.** `MAX_EE_STEP` = 5 mm per tick (0.25 m/s), which also bounds the recorded dx and dy. A fast mouse flick therefore lags: a 10 cm jump takes 0.4 s to finish.
- **Joint targets.** `MAX_CTRL_STEP` = 0.1 rad per tick on every ctrl target (gate `rateLimit`).
- **Rate-limited ticks.** Ctrl changes that reach the 0.1 rad limit are all gripper moves, because no arm step exceeds 0.0343 rad. `ctrlChangesAtRateLimit` reports 270. That figure undercounts: the bench compares floats with `>=`, and a review check found about 420 within 1e-9 rad.

**Cost.** One grid solve from home takes a median of 63.2 µs and 225.1 µs at the p95 (`q1.ik.costPerSolveUs`). Timings vary from run to run.

## Q2: grasp and place with planar motion and a click

**Answer.** Yes for scripted demos. Over 30 seeded demos per scheme, hover-auto succeeds 30/30, hover-drop 30/30 and fixed-low 10/30.

The open question is how precisely a person must aim. The scripted player waits until the commanded point is within 0.5 mm of its aim and adds ±3 mm of noise. A review check offset the grasp point on purpose (10 seeds each; counts for hover-auto, and hover-drop is the same except 6/10 at y +15 mm):
- **along x:** 8/10 succeed at +5 mm and 0/10 at +10 mm;
- **along y:** 10/10 at +10 mm, 7/10 at +15 mm and 0/10 at +20 mm.

So a player needs to land within roughly 5 mm along x and about 10 mm along y. Only the + directions were tested. Each miss costs about 2 s of automatic motion (derived: a close sequence plus an open sequence, about 1 s each). Whether that feels clumsy under the oblique camera needs a human.

The design doc specifies only planar motion and a gripper toggle, so the vertical behaviour was chosen by experiment. In every scheme the policy action stays planar (dx, dy) plus a binary gripper command, with no dz. (Update 2026-12-24: the design doc now describes the fixed hover height and the automatic descend, grasp or release, and lift.)

| Scheme | Behaviour |
| --- | --- |
| `hover-auto` | Moves at hover height, z 0.10 m. A click to close runs an automatic sequence: descend to 0.066 m, close, wait 0.3 s, lift. A click to open runs descend, open, lift. Input is ignored while a sequence runs. |
| `fixed-low` | Always at grasp height, z 0.066 m. The jaws follow the gripper command at once. |
| `hover-drop` | Closes like hover-auto. A click to open opens the jaws at hover height, so the block drops. |

The demos use seeds 2000..2029, with the same seeds for every scheme (`q2.schemes[*]`):

| Scheme | Success | Pushed | Dropped | Not upright | Replay mismatches | Final distance to target, median / max | Ticks per demo, median |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| hover-auto | 30/30 | 0 | 0 | 0 | 0 | 5.4 / 9.2 mm | 258 |
| fixed-low | 10/30 | 20 | 0 | 0 | 0 | 74.8 mm median | 275 |
| hover-drop | 30/30 | 0 | 0 | 0 | 0 | 3.2 / 6.3 mm | 225 |

**Definitions** (`q2.definitions`):
- **Success:** automatic success detection, meaning the block is within 2 cm of the target, at rest, with the jaws open.
- **Pushed:** the block moved more than 5 mm before the first close command. For the hover schemes this window ends before the automatic descent, so jaws landing off-centre during the descent are not counted.
- **fixed-low's failures:** it drags the jaws into the block on the way there. Its 10 successes are drags along the table with no lift.

**Decision: hover-auto** (`q2.chosen`). It ties with hover-drop on every counted measure, so the choice is a design judgement, not a measurement.
- **For hover-auto:**
  - closing and opening work the same way (both are an automatic descend–act–lift);
  - it never drops the block, which avoids contact chaos that could make failures look random, the design doc's biggest risk.

  A dropped block that bounces or tips is a hypothesis: none of the 30 hover-drop demos did.
- **For hover-drop:**
  - it was more accurate (median 3.2 mm against 5.4 mm);
  - it was faster (225 against 258 ticks);
  - it has one blocking sequence instead of two (each about 1 s).

The founder may override the choice. hover-drop stays selectable and is the one to try if hover-auto feels slow.

## Q3: directness

**Answer.**
- **Simulation:** it has ample headroom. A tick costs 406 µs at the p95 in Node, 2.0% of the 20 ms period. The browser worker ran in real time with 0 dropped ticks.
- **Rendering and feel:** not answered here. Headless Chromium without a GPU is not the 60 fps verdict, and the 50 ms latency target was not met headless.

**Simulation cost, Node** (`q3NodeSide`). One worker-equivalent 50 Hz tick covers input sampling, state extraction, IK, 4 `mj_step` and `mj_kinematics`. It costs a median of 179.1 µs, a p95 of 406 µs and a max of 2,831 µs (n 7,572, gate `tickP95BelowPeriod`).

**Fixed-timestep loop.**
- **Tick and input timing.** One tick is 20 ms, exactly 4 physics steps of 0.005 s. Input is sampled at tick boundaries, and the action recorded at tick k is exactly what tick k applied.
- **Worker pacing.** The worker wakes every 4 ms and runs `floor(elapsed / 20 ms)` ticks, at most `MAX_CATCHUP_TICKS` = 5 per wake. A larger backlog is dropped, so the simulation slows down instead of changing its step size.
- **Determinism.** Running the ticks in chunks of 1, 3 or 7 gives the same stateHash (`test/sim/prototype/replay.test.ts`).

**Headless Chromium** (`frames.headless.json`).

**Label: headless Chromium, no GPU: not the 60 fps verdict.** A scripted mouse followed a path over the table for 10.4 s.

| Measure | Median | p95 | n |
| --- | ---: | ---: | ---: |
| Frame interval (rAF) | 33.3 ms | 49.9 ms | 307 |
| Input to render submit (`latencyMs`) | 65.3 ms | 70.8 ms | 297 |
| Input dispatch delay (browser holding the event) | 31.6 ms | 34.8 ms | 296 |
| Worker tick cost in the browser | 500 µs | 1,300 µs | 518 |

- **What the latency measures.** It runs from the input event to `performance.now()` just after `renderer.render()` of the first pose computed after the input was sampled. It is a **lower bound** on felt latency.
- **What it leaves out:**
  - compositing and display scan-out, at least one more frame;
  - servo lag;
  - the 5 mm-per-tick cap on the commanded point. It measures when motion starts, not how long the arm lags behind the cursor.
- **Target.** The report-only target was a median of 50 ms or less. Headless, it is **not met** (`q3ReportOnlyTarget.met: false`). About 31.6 ms of the delay is Chromium aligning mousemove dispatch with rAF.
- **Pose updates.** Poses arrive at 50 Hz and are drawn without interpolation. Even at 60 fps the arm updates 50 times a second, so expect slight judder.
- **Freshness.** This file predates the final divergence-code and import-guard edits, which do not touch the render or tick path. A re-run on the final code (*review check*, not committed) gave a median of 59.0 ms and a p95 of 66.4 ms. Those numbers are not committed.

## Q4: route divergence

**Answer.** The tooling is ready. The founder's first 5 demos gave 10 of 10 pairs divergent, and a second set, after the page fix, 4 of 10 ([Founder result](#founder-result)). Both come from one expert; the non-expert measurement is still to come.
- **Validation.** In every seed, the metric (threshold 0.03 m) separates the generator's same-route sets (0 of 10 pairs divergent) from its 3-left/2-right sets (exactly 6 of 10).
- **What validation does not show.** It does not show that 0.03 m is the right threshold for *human* demos, whose detours may fall anywhere between the generator's 1 cm wobble and its 6.5 cm detour.
- **What to report.** For the founder's set, report the 10 pair distances, not only the flags.

### The metric

`DIVERGENCE_METRIC` in `src/sim/divergence.ts`:

> discrete Frechet distance of arc-length-resampled (N=100) gripperframe xy paths after a symmetric endpoint-offset discount (start and end offsets each capped at 0.04 m, blended linearly by arc-length fraction), per phase (approach = home to the start of the longest released closed run, carry = that run), max over phases

1. **Phases.** The carry is the longest closed-gripper run that ends in a release. Path-length ties within 1 nm go to the latest run. The approach runs from tick 0 to the start of the carry. Other closed runs are ignored, so a grasp retry or a small re-place correction does not make a demo look different. A demo with no released carry has a missing phase, and every pair that includes it counts as divergent.
2. **Resampling.** Each phase's xy path is resampled by arc length to 100 points, so pauses and speed changes do not matter.
3. **Endpoint discount.** The start offset and the end offset between two paths are each capped at `ENDPOINT_TOLERANCE_M` = 0.04 m (2 × the 2 cm success radius). The capped offsets are blended along the path and split between the two paths before taking the Fréchet distance.

   0.04 m is the largest distance between the final block positions of two successful demos. The gripper release points can differ slightly more, because the block's offset in the jaws varies.

   Without the discount, two same-route demos that released at opposite edges of the target would be flagged.
4. **Pair distance** is the larger of the two phase distances. A pair is divergent when its distance is greater than `THRESHOLD_M` = 0.03 m.

`divergenceReport(demos)` produces the report that both `npm run divergence` and the in-page panel show. See [src/sim/README.md](../../src/sim/README.md), 'Route divergence', for the fields.

### Threshold and why

The divergence threshold is `THRESHOLD_M` = 0.03 m, one block width.
- **Same-route demos.** With the endpoint offsets discounted, the generator's same-route demos differ only by their lateral wobble of at most 1 cm each. The largest same-family distance measured was 2.48 cm (`3left2right-spread`, simulated).
- **Detour demos.** The generator's detours are 6.5 cm. A review check found a detour demo 5.6–7.5 cm from a straight one, and opposite detours about 7.5 cm apart.
- **Where 3 cm sits.** It lies between the two families. Any threshold from about 2.5 to 7.4 cm passes the committed gates. Including the review check's straight-vs-detour pairs (5.6 cm), the usable range is about 2.5 to 5.5 cm. So the validation shows that the families separate, not that 3 cm is the right line.
- **What 3 cm means geometrically.** Each leg (home to block, block to target) is about 8 cm long. A 3 cm threshold flags two demos that bow mid-leg by more than about 1.5 cm to *opposite* sides: a review check gave about 0.03 m at ±1.5 cm and 0.04 m at ±2 cm. Ordinary human bowing may therefore raise the human count. This is why the pair distances matter more than the flags.

### Synthetic validation

The seeded generator (`src/sim/scriptedDemos.ts`) makes four kinds of 5-demo set:
- **"same":** 5 demos along the straight route with jitter: wobble up to 1 cm, speed ±30%, pauses and 3 mm aim noise.
- **"3left2right":** 3 demos that detour 6.5 cm to the left and 2 that detour 6.5 cm to the right.
- **"-spread" variants:** the same plans with release points spread 1.8 cm around the target.

| Kind | Kinematic, 200 seeds as expected | Simulated, 20 seeds as expected | Largest same-family distance (kinematic / simulated) | Smallest cross-family distance (kinematic / simulated) |
| --- | ---: | ---: | --- | --- |
| same | 200/200 | 20/20 | 1.49 / 1.46 cm | n/a |
| 3left2right | 200/200 | 20/20 | 1.23 / 1.13 cm | 7.53 / 7.51 cm |
| same-spread | 200/200 | 20/20 | 1.48 / 1.50 cm | n/a |
| 3left2right-spread | 200/200 | 20/20 | 2.46 / 2.48 cm | 7.48 / 7.77 cm |

- **Keys.** The results are under `q4.kinematic.<kind>` and `q4.simulated.<kind>`. The time-warp check (pauses, subdivided segments, dropped points) gives identical flags (`q4.timeWarpPass`). Gate: `divergenceValidation`.
- **Unsuccessful demos.** In the simulated spread sets only 71 and 65 of 100 demos succeed, because the spread plus aim noise lands some blocks just outside 2 cm. Part of the validation therefore uses demos that did not succeed.
- **Missing cases.** No synthetic set mixes straight and detour demos, and none sweeps detour size near the threshold.

**Correction probes** (`q4.probes.sets`, gate `divergenceProbes`). Each set has 4 same-route demos plus one correction demo, all ending in success:
- **Grasp retry** (close, open, close again): 0/10 divergent.
- **Re-places** after a first release 2.8–3.5 cm off the target: 0/10.
- **Two releases 1.8 cm either side of the target:** 0/1, at a distance of 0.41 cm.

Across the five probe sets the largest pair distance is 1.07 cm.

**Sample files.** These are useful for checking the tooling:
- `bench/prototype/sample-same.demos.json`: 0 of 10 pairs divergent.
- `bench/prototype/sample-3left2right.demos.json`: 6 of 10 divergent, 2 demos outside the largest group.

### Known limitations

- **Rigid shifts.** A whole route shifted sideways, with both ends offset alike, is not flagged up to about 7 cm (the 0.04 m cap plus the 0.03 m threshold). This is derived from the formula, not measured. Successful demos start and end near fixed points, so a large shift at both ends is unlikely.
- **Mid-carry set-down.** A set-down that splits the carry into two runs of almost equal length lands at about 0.030 m, right at the threshold. This is also derived from the formula.
- **Missing carry.** A demo without a released carry counts as divergent against every other demo. Undo any demo that does not end in success.
- **Generator coverage.** The generator models wobble, speed, pauses and detours, not every way a person moves.

## Recorded data

**Layout.** One row per 50 Hz tick. `states[k]` is observed just before `actions[k]` is applied.

| Part | Fields |
| --- | --- |
| State, 9 values | `ee_x`, `ee_y`, `ee_z`, `gripper_closed`, `block_x`, `block_y`, `block_z`, `target_x`, `target_y` |
| Action, 3 values | `dx`, `dy` (each at most 5 mm), `gripper` (0 open, 1 closed) |

This matches the design doc's policy: a planar delta plus a binary gripper. The full layout, demo file v1 and its validation rules are in [src/sim/README.md](../../src/sim/README.md), 'Prototype API'. `demosToDataset` gives a `src/core` Dataset with `binaryOutputs` = [2] that passes `validateDataset`. Replay reproduces `finalStateHash` bit for bit in 90 of 90 Q2 demos (gate `replayDeterminism`).

**Gaps for the training step:**
- **No block orientation.** The state does not include it. (Update 2026-12-24: the design doc now says "block position" and leaves orientation out on purpose, because the wrist roll is fixed and the block starts unrotated.)
- **Commanded jaw state.** `gripper_closed` records what the jaws were commanded to do, not what was measured.
- **Forced ticks during sequences.** In hover-auto, about 96 of a median 258 ticks (about 37%) fall inside automatic sequences. This figure is derived from the sequence constants. Those ticks are recorded as a forced `[0, 0, g]` that the scene ignores, and nothing in the state marks them. Training on them as decisions may teach the policy to stand still near the block and the target. Mask them, or add a sequence flag, before training. (Update 2026-12-25: done for training. `cleanDemos` in `src/sim/training.ts` drops the automatic and the idle ticks and keeps the gripper changes. The demo file itself still has no sequence flag; the ticks are found by stepping the controller's own rule through the recorded actions.)

## First-load size and licensing

`npm run build` then `npm run size:web -- --check` (`web-size.json`). The two size figures differ by file type:
- **Text files and `.wasm`** are counted at gzip level 9, as a static host compresses them.
- **The `.gz` meshes** are counted at file size, because they are expected to be served as they are (not measured on a live deploy).

| Measure | Value |
| --- | --- |
| First load: `index.html`, entry chunk, worker, `mujoco.wasm` and 19 scene files | 23 files, 7,244,200 B raw, **2,329,401 B on the wire**: **GO** (budget 5,000,000 B, GO line 4,000,000 B) |
| `mujoco.wasm` | 6,143,410 B raw, 1,757,623 B wire |
| JavaScript (entry chunk + worker) | 138,058 + 45,322 B wire |
| Everything in `dist/` | 30 files, 2,345,881 B wire |
| Shipped scene files identical to the repo | 19 of 19 (`shippedSceneFiles.allIdentical`) |

- **Assumption: the host gzips `mujoco.wasm`.** In the task-1 spot check, GitHub Pages served a `.wasm` file gzipped, but the real deploy has not been checked. Uncompressed, the first load would be 6,715,188 B, which is over budget.
- **Assumption: `.gz` meshes need no `Content-Encoding`.** This has not been measured on Pages. The browser code checks the gzip magic bytes, so it works either way.

**Licensing.** `dist/` ships:
- the repo's Apache-2.0 `LICENSE`;
- `assets/so101_web/LICENSE` and `SOURCE.md`;
- `licenses/three.LICENSE`, `licenses/vite.LICENSE.md` and, since 2026-12-24, nine texts for software inside `mujoco.wasm`;
- a `NOTICE` for `@mujoco/mujoco` and the libraries bundled in `mujoco.wasm`.

**Update 2026-12-24.** The library list in `NOTICE` now comes from MuJoCo 4.2.0's own build files. That added miniz, MarchingCubeCpp and the Emscripten runtime.
- **Added:** the texts for Qhull, tinyxml2, tinyobjloader, libccd, miniz, lodepng, Emscripten, musl and libc++ are in [`licenses/`](../../licenses/), from the versions MuJoCo uses. [licences.test.ts](../../test/web/licences.test.ts) checks that they stay byte-identical and are shipped.
- **Not needed:** MuJoCo 4.2.0 has no NOTICE file, MarchingCubeCpp is public domain by its README, and dlmalloc, Emscripten's memory allocator, is public domain by its source file.
- **Complete:** every component that `NOTICE` lists now has its licence text in the build, except MarchingCubeCpp and dlmalloc, which are used as public domain.

## Not measured and needs a human

1. **The real 5-demo divergence number.** The founder's smoke test is recorded in [Founder result](#founder-result): 10 of 10 pairs divergent, then 4 of 10 after the page fix. The founder is not a first-time player. The real measurement is the same report run on the five non-expert testers' demos in week 2 (design doc, Risks).
2. **Felt directness for first-time players.** The founder found the controls intuitive and grasped first time in all 5 demos. Still to check with non-experts: how much grasp aim error a person makes under the oblique camera, and whether the 0.25 m/s cursor-follow cap feels sluggish.
3. **60 fps and true input-to-display latency on a real GPU.** (Update 2026-12-24: still open. One run in a normal Edge window meets the 60 fps limits; a second must agree. The self-check does not measure latency. See [task4-browsers.md](task4-browsers.md).)
4. **Other browsers:** Firefox, WebKit and browser golden hashes. (Update 2026-12-24: now measured. The golden hashes match in Chromium, Firefox and Playwright's WebKit; real Safari is still open; see [task4-browsers.md](task4-browsers.md).)
5. **The `Content-Encoding` the real deploy serves** for `mujoco.wasm` and the `.gz` meshes. (Update 2026-12-24: still open; `npm run check:delivery` now exists to measure it.)
6. **Training a policy on recorded demos**, beyond the `validateDataset` check. (Update 2026-12-24: the self-check trains on the 10 scripted sample demos, for determinism and speed only. How well a policy trained on recorded demos performs is still not measured.) (Update 2026-12-25: `npm run train:demos` now trains on recorded files, after dropping the automatic and idle ticks. The fit on the cleaned scripted samples is measured: 28 of 200 gripper changes are wrong over 15 runs, after 168 of 200 with the first settings; see [E30](../known-issues.md#e30-the-policy-still-misses-some-gripper-changes-on-cleaned-demos-medium). How such a policy performs on the task is still not measured, and nothing was trained on a person's recording.)

## Open items

- **Cursor-clamp rounding.** In `src/sim/control.ts:95-96` the clamp decides "outside" with a square root, while `inReachRegion` compares squares. A point about 1e-17 m outside the region can therefore pass unchanged. Its test is the suite's one expected fail (`test/sim/prototype/ik.test.ts:345`). Fixing it can change scripted-demo hashes, so the benches have to be regenerated in the same change.
- **CI.** `npm run build` on all three OSes and the `web-e2e` job first passed on GitHub Actions at `be99775`.
- **Tests under load.** On a heavily loaded machine a few tests can hit their 5 s timeout. (Update 2026-12-24: the limit is now 30 s, set in `vite.config.ts`.)

## Founder steps

1. In the repo folder, run `npm ci`.
2. Run `npm run dev` and open the printed URL (by default `http://localhost:5173/`). Wait until the status line says `Ready.`
3. Click **Start demo**. Every demo starts from the same home pose, and the status line shows `recording demo`.
4. Steer the gripper.
   - Move the mouse over the table. The gripper waits until the cursor is over the reachable area, then follows it, clamped to that area.
   - Hover over the block and click once. The arm descends, closes and lifts by itself, and ignores the mouse and the arrow keys until it has lifted.
   - Move to the round target marker and click once more, over its centre. The arm descends, opens and lifts.
   - Keyboard alternative: the arrow keys move, space toggles the gripper.
5. A demo ends by itself once the block rests on the target with the jaws open. The status line then says `last demo ended: success`.
   - If something goes wrong while recording, click **Discard this recording**. The Undo button shows this label during a recording. Earlier demos stay and the arm returns home. Then click **Start demo** again.
   - Click **Undo last demo** for any demo that has already ended without `success`.
6. Repeat steps 3–5 until the status line shows `demos: 5`, all ending in `success`. Move casually.
7. Click **Export demos**. The browser downloads `five-demos.demos.json`.
8. In PowerShell, run `npm run --silent divergence -- "$HOME\Downloads\five-demos.demos.json"`. You can also read the "Route divergence" panel next to the scene, which shows the same report.
9. Add a dated "Founder result" section below with:
   - `divergentPairs` / `totalPairs`;
   - the 10 pair `distance` values;
   - `demosOutsideLargestGroup` and `demosWithMissingPhase`;
   - the browser and GPU: run `window.__fiveDemos.webglRenderer` in the DevTools console, and check that `softwareRendering` is `false`;
   - a sentence on how the control felt.

   Keep the exported JSON file with it.

## Founder result

**Recorded 2026-12-23 by the founder.** The file is [bench/prototype/founder-2026-12-23.demos.json](../../bench/prototype/founder-2026-12-23.demos.json), recorded with the hover-auto scheme. The founder knows the task and the controls, so this is an expert's smoke test (n = 1 person, 5 demos), not the measurement.

**Setup.** The founder used `npm run dev` in a desktop browser. `webglRenderer` reported `ANGLE (Intel, Intel(R) UHD Graphics (0x00009A60) Direct3D11 vs_5_0 ps_5_0, D3D11)`, which suggests integrated hardware graphics. Three things were not recorded:
- `softwareRendering`;
- the browser name;
- the frame rate.

**Result: 10 of 10 pairs divergent.** `npm run divergence` gives the same report as the in-page panel:
- `divergentPairs` 10 of 10 and `divergentFraction` 1;
- a largest consistent group of 1 demo, so `demosOutsideLargestGroup` is 4;
- `demosWithMissingPhase` 0.

| Pair | 0–1 | 0–2 | 0–3 | 0–4 | 1–2 | 1–3 | 1–4 | 2–3 | 2–4 | 3–4 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Distance (cm) | 3.67 | 9.96 | 6.43 | 7.27 | 7.74 | 4.84 | 5.32 | 9.40 | 9.63 | 6.71 |
| Approach / carry (cm) | 3.67 / 2.42 | 9.96 / 6.57 | 6.12 / 6.43 | 2.03 / 7.27 | 6.47 / 7.74 | 4.28 / 4.84 | 3.67 / 5.32 | 9.40 / 7.70 | 9.63 / 9.17 | 5.78 / 6.71 |

**Per demo.** These figures come from `npm run route-shapes -- bench/prototype/founder-2026-12-23.demos.json`:
- **Outcome.** All 5 demos ended in `success`. Each had one grasp and one release, and each replays to its stored `finalStateHash`.
- **Durations** were 7.0, 7.4, 9.3, 10.2 and 9.6 s, 2,180 ticks in all.
  - That is 87% of the ~2,500 samples the design doc's training budget assumes.
  - 1,288 of those ticks (59%) have a zero xy action (*review check*, not in the route-shapes output). These are automatic sequences, idle ticks and pauses (see [Recorded data](#recorded-data)).
- **Final block-to-target distances** were 12.0, 5.9, 3.7, 2.7 and 4.8 mm.

How to read the table:
- **Chord:** the straight-line distance from a phase's start to its end.
- **Bow:** the largest perpendicular distance of the path from the chord.
- **Sides of the block-to-target line:** "+y" is the side away from the camera, the same side of the line as the arm base. "−y" is the side towards the camera and home.

| Demo | Approach: path / chord | Carry: path / chord | Carry: largest bow, +y side / −y side |
| --- | ---: | ---: | --- |
| 0 | 25.5 / 7.8 cm (3.3×) | 13.1 / 8.6 cm (1.5×) | 1.7 / 0.8 cm |
| 1 | 39.6 / 8.4 cm (4.7×) | 14.0 / 8.0 cm (1.8×) | 3.7 / 0.0 cm |
| 2 | 51.6 / 8.2 cm (6.3×) | 21.1 / 8.3 cm (2.5×) | 0.0 / 6.4 cm |
| 3 | 41.3 / 8.2 cm (5.1×) | 25.1 / 8.4 cm (3.0×) | 7.1 / 0.1 cm |
| 4 | 27.7 / 8.0 cm (3.5×) | 32.6 / 8.1 cm (4.0×) | 8.9 / 0.3 cm |

**What it means.** Figures in points 1, 3 and 5 that are not in the route-shapes table are *review checks* on the per-tick `states` and `actions`.

1. **Part of the approach spread comes from the page.**
   - **What the data shows.**
     - `startDemo()` resets the cursor target to home. The gripper then holds still until the first `pointermove` over the canvas: 22, 3, 6, 14 and 13 ticks of zero action.
     - In all 5 demos the first moving action is identical, (−2.77, +4.16) mm. That is the 5 mm step from home towards (0.16, 0.14), the corner of the reach region.
     - The gripper turns back towards the block at x 0.17–0.19 m, y 0.06–0.12 m.
   - **Cause.** The **Start demo** button sits above the canvas's top-left corner. A cursor entering there maps to a table-plane point about 1 m away, beyond the table, and the reach clamp sends that point to its corner.
   - **The rest is human aiming.**
     - Demo 2 overshoots about 10 cm below the block (to y −0.103 m) before coming back. Demo 1 dips to y −0.035 m.
     - A review check trimmed each approach to start at its turning point. 7 of 10 approach pairs still exceeded 3 cm.
2. **The carry routes differ.**
   - On the carry alone, 9 of 10 pairs are over 3 cm. Only 0–1, at 2.42 cm, is under.
   - Four carries bow to the +y side: demo 0 only slightly, at 1.7 cm, and demos 1, 3 and 4 by 3.7, 7.1 and 8.9 cm. One carry, demo 2, bows 6.4 cm to the −y side.
   - Demos 3 and 4 are not simple bows:
     - demo 3 goes up, pauses, moves across at y ≈ 0.09 m and comes down;
     - demo 4 loops back to near its start before going almost straight to the target.
   - So the precondition of the design doc's averaged-demos trap appeared: the routes differ. The doc's premise at the time that, with no obstacles, "the natural path is a straight line" did not hold in this one expert set. The founder knows about the trap and may have varied routes on purpose; the "Move casually" instruction does not rule that out.
   - Whether behaviour cloning actually fails on these demos is untested. With a 4-to-1 split and nothing on the table between the routes, an MLP would probably follow the majority side.
3. **For behaviour cloning, the more concrete risks in this data are:**
   - **Zero actions.** 59% of ticks have a zero xy action.
   - **Idle start.** The identical home state appears with zero actions 22, 3, 6, 14 and 13 times before each demo starts moving.
   - **Pauses** in the middle of a carry.
   - **The entry detour.** It is baked into every approach of this file, so a policy trained on it would learn to head for (0.16, 0.14) first. Recordings made after the fix do not have it (see [Second recording](#second-recording-after-the-fix)). Unit tests cover this. So does the Chromium e2e test that moves the mouse from the Start demo button to the block: with the old code its approach reached y 0.074 m and the test failed, and with the fix it passes.
4. **The threshold question is open.**
   - Demos 1, 3 and 4 all bow to the +y side, yet their carries are 4.8–6.7 cm apart, because the bows differ in size and in where along the carry they peak.
   - That is about 2–2.7 times the generator's largest same-route distance of 2.48 cm.
   - Even so, demos 3 and 4 detour further than the generator's 6.5 cm "different route" (7.1 and 8.9 cm), and demo 2 nearly as far (6.4 cm).
   - At 5.5 cm, the top of the usable range in [Threshold and why](#threshold-and-why), 7 of 10 pairs would still be divergent.
   - So this set varies whatever the threshold. One expert set cannot say where the line should be for first-time players.
   - A better measure for behaviour cloning would compare the demos' actions at nearby states, since that is what training averages. Which side of the line each demo passes is a simpler alternative, but it needs a dead-band and handling for loops like demo 4.
5. **The controls felt good.** In the founder's words: "The controls where quite intuitive and we exactly know what does what. All in all it was a good experience."
   - Every grasp worked at the first attempt.
   - The founder's grasp offsets were at most 2.9 mm in x and 7.7 mm in y. That is inside the tolerance measured for + offsets (about 5 mm in x and 10 mm in y; Q2). The − directions were not tested, and demo 0's y offset was −7.7 mm.

**Follow-ups.**
- **Entry detour: fixed**, and confirmed on a person's recording on 2026-12-24 (see [Second recording](#second-recording-after-the-fix)). After **Start demo**, cursor targets outside the reach region are now ignored until one lands inside it, or a movement key is pressed (`steeringArmed`, `src/sim/session.ts`; tests in `test/sim/prototype/steeringGate.test.ts`). The gripper holds home until then. The founder's first file was recorded before the fix and keeps the detour.
- **Prepare demos for training.** Mask the forced and idle ticks before training (see [Recorded data](#recorded-data)). (Update 2026-12-25: done, by `cleanDemos` in `src/sim/training.ts`. It keeps 902 of 2,180 ticks in the founder's first file and 353 of 1,485 in the second.)
- **Run both reports on the week-2 sessions.** Use `npm run divergence` and `npm run route-shapes` on the non-expert demos. Before then, decide how to define "different route" for human demos (a recalibrated threshold, or action disagreement at nearby states).
- **Update the design doc: done** (2026-12-24). What was asked for: in 'Learning design / Known trap', replace "the natural path is a straight line" with the measurement: in the founder's 5 demos, 1 carry in 5 went around the other side and only 1 was close to straight. Then list the zero-action share and the entry detour as data-quality risks. The design doc now covers both points, the second under 'Clean demo data'.

### Second recording, after the fix

**Recorded 2026-12-24 by the founder**, to check the entry-detour fix. The file is [bench/prototype/founder-2026-12-24.demos.json](../../bench/prototype/founder-2026-12-24.demos.json): 5 demos, hover-auto scheme, all ending in `success`. Each replays to its stored `finalStateHash`.

**The detour is gone.** Before the fix, every approach first went towards the corner of the reach region at (0.16, 0.14). The block is at y 0.

| Approach | First recording | Second recording |
| --- | --- | --- |
| Highest y reached | 5.7 to 11.9 cm | 0.3 to 1.7 cm |
| Path length / straight distance | 3.3 to 6.3× | 1.3 to 2.7× |
| First moving action | identical in all 5 demos | different in every demo |

**The routes agree much better.** `npm run divergence` calls 4 of 10 pairs divergent, against 10 of 10 before.
- All 4 pairs involve demo 1. Its approach reaches the block area, overshoots to y −4.5 cm and comes back.
- On the carry alone, no pair is over 3 cm; the largest distance is 1.3 cm. Every carry stays within 1.2 cm of the straight block-to-target line. In the first recording, 9 of 10 carry pairs were over 3 cm.
- This is still one expert, who had seen the first result. It says nothing about first-time players.

**The set is shorter and has less motion in it.** This matters for training.
- 1,485 ticks in all, against 2,180. The demos took 5.6 to 6.3 s each.
- 1,141 ticks (77%) have a zero xy action, against 59%. Only 344 ticks move the gripper in the plane. Two things raise the zero share: the automatic sequences take the same 470 ticks in a shorter set (22% before, 32% now), and the wait at home before moving grew from 58 to 165 ticks (3% to 11%).

The per-demo path figures come from `npm run route-shapes`. The highest y, first action and zero-action counts are a *review check* on the per-tick `states` and `actions`.

The founder also tried **Discard this recording** by hand and reported that it works as intended.

## How to reproduce

```sh
npm ci
npm run check                       # typecheck, lint, npm test
npm run bench:proto -- --check      # rewrites bench/results/prototype.json and bench/prototype/sample-*.demos.json; exit 1 if a gate fails
npm run build                       # static site in dist/
npm run size:web -- --check         # after build: rewrites bench/results/web-size.json; exit 1 over 5,000,000 B
npm run bench:frames                # after build: headless Chromium, rewrites bench/results/frames.headless.json
npm run e2e                         # build + Playwright Chromium tests (run `npx playwright install chromium` once)
npm run --silent divergence -- bench/prototype/sample-same.demos.json
npm run --silent route-shapes -- bench/prototype/founder-2026-12-23.demos.json   # per-demo route shapes, per-phase pair distances
npm run dev                         # interactive prototype at http://localhost:5173/
```

Timings change from run to run. Counts, distances, hashes and byte sizes do not. `bench:frames` fails if port 4173 is in use.
