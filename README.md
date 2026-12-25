# Five Demos

**Teach a robot in five demos. Watch it fail. Figure out why.**

Five Demos will be a free browser playground for robot imitation learning. You show a simulated robot arm a task a few times with your mouse. A small neural network learns from your demonstrations in seconds, right in your browser. Then you watch where it succeeds and where it fails. Nothing to install, no GPU, no account.

The lesson it is designed to teach: a robot that copies a few perfect examples works only near the places you showed it. Move the block a few centimetres and it falls apart. Spread-out and slightly messy demonstrations should fix that. This has not been shown on the real physics task yet. In a toy version of the task, success fell as the block moved away from the demonstrated starts, but slightly messy (noisy) demos did not help, and spread-out demos were not tested. See [the toy results](#what-the-toy-task-showed).

> **Status: week-1 spike.** This repo currently holds the training core, the physics-engine spike (MuJoCo running in Node and in browsers) and a minimal browser prototype from spike task 2: drive the SO-101 gripper with the mouse or keyboard, record, export and import demos, and get an in-page route-divergence report. A browser self-check page from spike task 4 checks determinism and speed; its golden values match in Chromium, Firefox and Playwright's WebKit (not Safari). The prototype is not the MVP UI: it has no training, success heatmap or share link yet. Training on exported demos is a Node command for now, [`npm run train:demos`](#commands). It reports how well the policy fits the demos, not whether it can do the task.

## What's here

| Path | What it is |
| --- | --- |
| `src/core/` | The deterministic training core: seeded random numbers, a small neural network (MLP), the Adam optimiser and the training loop. Plain TypeScript, no dependencies. |
| `test/` | Unit tests, including a gradient check, determinism tests, golden hashes, the normaliser floors and the default training settings. |
| `test/fixtures/planarTask.ts` | A toy 2D pick-and-place task without physics. Its state is a simplified 7 numbers, not the real 9-number state of `src/sim/demo.ts`. The training-core tests, `npm run lesson` and the self-check page use it. |
| `bench/train.bench.ts` | The training-time benchmark. It times the real 9-input demo training on the scripted sample demos, the same workload as the browser self-check, and fails if that workload changes. It is a frozen speed and determinism reference on raw, padded samples, not the learning pipeline (`src/sim/training.ts`). |
| `src/sim/` | A deterministic, platform-neutral wrapper around the official `@mujoco/mujoco` WebAssembly build. It loads the spike scene in two variants: `"web"` (the default) and `"original"`. `nodeAssets.ts` is the Node-only file loading; it gunzips the web model's `.gz` files before handing decoded bytes to `index.ts`. See [src/sim/README.md](src/sim/README.md). |
| `src/sim/` (task 2 modules) | The prototype's deterministic simulation side: `prototype.ts` (scene and 50 Hz controller), `vertical.ts` (the vertical rule: when a gripper command is accepted, and the automatic sequence it starts), `ik.ts` (damped least-squares IK on a scratch `MjData`), `control.ts` (constants, reachable region, cursor clamp and the check of a block start), `rollout.ts` (success rule, state row, policy-to-action rule, rollout loop), `session.ts` (fixed-timestep loop, recording, ending a demo on success), `demo.ts` (state/action layout, demo file v1, replay, `demosToDataset`, normaliser floors), `training.ts` (the learning pipeline: cleans demos, trains on the kept samples and reports the fit), `divergence.ts` (route-divergence metric) and `scriptedDemos.ts` (seeded scripted demos). See "Prototype API" in [src/sim/README.md](src/sim/README.md). |
| `src/web/` | The browser app. The main thread renders with Three.js and handles mouse and keyboard input; a module Web Worker runs MuJoCo, IK, recording and replay, and gunzips the `.gz` meshes with `DecompressionStream`. It exposes the read-only `window.__fiveDemos` test hook. See [src/web/README.md](src/web/README.md). |
| `selfcheck.html`, `src/web/selfcheck/` | The browser self-check page (spike task 4). In the browser that opens it, it recomputes 32 golden values in a Web Worker and measures load, frame rate, training and rollout times, then offers the report as JSON. |
| `index.html`, `vite.config.ts` | The prototype's page shell (control strip, canvas, divergence report) and the Vite build of both pages, with a relative base so `dist/` works from any sub-path. |
| `tsconfig.web.json`, `tsconfig.e2e.json` | Give `src/web/` DOM and WebWorker types, and `e2e/` DOM and Node types, without giving DOM types to `src/core` or `src/sim`. |
| `licenses/` | Licence texts of the software inside `mujoco.wasm`, byte-identical to upstream. The build ships them. |
| `public/` | `NOTICE`, copied into the build, listing the third-party software in the web build and where each licence text is. |
| `assets/scenes/so101_prototype_web.xml` | The prototype scene: the web model, table and 3 cm block (moved to (0.21, 0)), plus a visual-only target marker and a `home` keyframe. |
| `scripts/divergence.ts`, `scripts/route-shapes.ts`, `scripts/train-demos.ts` | The `npm run divergence` CLI, which validates an exported demo file and prints its route-divergence report; `npm run route-shapes`, which replays each demo and reports how its approach and carry paths bend; and `npm run train:demos`, which trains a policy on exported demos and reports how well it fits them. |
| `test/sim/prototype/` | Prototype tests: IK, recorder layout, replay determinism, the replay guard, block starts, the shared rollout and success rule, scripted plans and demos from other starts, hostile demo files, the divergence metric and its CLI, the vertical rule, the classification and cleaning of ticks, the fit report, and the training pipeline and its CLI. |
| `test/web/` | Self-check and delivery tests: the expected values and the rollout workloads P and C recomputed in Node, the report validators, the committed `browsers.json`, the first-load file list, `check:delivery`, policy sanity on the frozen training workload (`demoPolicy.test.ts`: how well the policy fits the scripted sample demos, not whether it can do the task), the third-party licence texts, and a check that `src/core` and `src/sim` call only exactly defined `Math` functions and `mujoco.wasm` imports none. |
| `e2e/`, `playwright.config.ts` | Playwright end-to-end tests. `npm run e2e` runs all of them in Chromium. `npm run e2e:browsers` runs `prototype.e2e.ts` (the whole prototype suite) and `selfcheck.e2e.ts` in Firefox and WebKit. `fullReport.e2e.ts`, `import.e2e.ts` and `divergenceProbes.e2e.ts` run in Chromium only. Not part of `npm test`. |
| `bench/prototype.bench.ts`, `bench/web-size.ts`, `bench/frames.ts` | Task-2 measurements: IK, reachability, vertical schemes, tick cost and divergence validation; the size of the web build; headless frame timing and input latency. |
| `bench/browsers.ts`, `bench/web/` | Task-4 measurements: runs the self-check page headless in Chromium, Firefox and WebKit. `bench/web/` holds helpers shared by the web benches and the two scripts below. |
| `scripts/check-delivery.ts` | `npm run check:delivery`: what a host really sends for the first load, against the 5,000,000 B budget. |
| `scripts/compare-arm.ts`, `docs/spike/images/` | `npm run compare:arm` and the images it writes: the original arm next to the simplified web arm, for a person to judge. |
| `bench/prototype/` | Four demo files. `sample-same.demos.json` and `sample-3left2right.demos.json` hold 5 scripted demos each and are written by `npm run bench:proto`. `founder-2026-12-23.demos.json` and `founder-2026-12-24.demos.json` hold 5 demos each, recorded by the founder before and after the entry-detour fix. They are not generated. |
| `assets/so101/` | The MuJoCo Menagerie SO-101 arm, vendored unmodified at commit `79a68d4`, with its own Apache-2.0 `LICENSE` and a `SOURCE.md`. Still loadable as the `"original"` variant. |
| `assets/so101_web/` | The derived web model: a **modified** copy of `assets/so101/` with simplified visual meshes, shipped as `.gz` files. It has its own byte-identical `LICENSE` and a `SOURCE.md` that records every change (Apache-2.0 §4(b)). Generated; do not edit by hand. |
| `assets/scenes/so101_block.xml` | The original spike scene: the arm, a table and a 3 cm block. Unmodified; the `"original"` variant. |
| `assets/scenes/so101_block_web.xml` | The default (`"web"`) spike scene. Identical to `so101_block.xml` except that it includes `../so101_web/so101.xml`, sets `meshdir` to `../so101_web/assets`, and its header comment says it uses the modified copy (comments do not reach MuJoCo). Generated. |
| `scripts/` | `build-web-assets.ts` (with helpers in `scripts/lib/`) regenerates `assets/so101_web/` and the web scene from the unmodified originals. Run it with `npm run assets:web`. |
| `test/sim/` | Physics spike tests: loading, settling, determinism goldens, memory (spike and prototype scenes), license, the web model, compiled-physics equality between the two variants, and the generator's outputs. |
| `bench/sim.bench.ts` | Physics spike measurements: size, speed, memory and relaxed SIMD. |
| `bench/results/` | Committed bench JSON: [sim.web.json](bench/results/sim.web.json) and [sim.original.json](bench/results/sim.original.json) (task 1); [prototype.json](bench/results/prototype.json), [web-size.json](bench/results/web-size.json) and [frames.headless.json](bench/results/frames.headless.json) (task 2); [browsers.json](bench/results/browsers.json) and [selfcheck-i7-11800H-edge-1.json](bench/results/selfcheck-i7-11800H-edge-1.json), the founder's self-check in a normal Edge window (task 4). |
| `docs/spike/task1-mujoco.md` | The full record of spike task 1. |
| `docs/spike/task2-mouse-control.md` | The full record of spike task 2: Q1–Q4, decisions, limitations and the founder's steps. |
| `docs/spike/task4-browsers.md` | The full record of spike task 4: determinism, speed, load and frame rate in three browser engines, the arm images, and how to run the self-check yourself. |
| `docs/spike/mesh-simplification.md` | The full record of the mesh simplification: method, error bound, per-mesh table and determinism. |
| `docs/known-issues.md` | Open bugs, edge cases and architectural debt, with when to fix each, and the week-1 work that is not built or still open. Read it before changing code. |

## Commands

```sh
npm install
npm test            # unit tests
npm run lint        # includes the determinism lint rules for src/core and src/sim
npm run typecheck
npm run bench       # time the real 9-input demo training (scripted sample demos); exits 1 if the workload drifts;
                    #   add -- --check to also exit 1 if the median is more than 20% over 5 s.
                    #   A frozen speed and determinism reference, not the learning pipeline (train:demos below)
npm run bench:sim   # physics spike on the web model: size, speed and memory as JSON (about 25 s)
                    #   -- --check       exit 1 if the speed rule fails or engine + model wire bytes exceed 5,000,000
                    #   -- --check-size  the size gate only
                    #   -- --original    measure the original model instead
                    #   -- --out <file>  also write the JSON, with provenance, to <file>
npm run assets:web  # regenerate assets/so101_web/ and the web scene from the originals (about 20 s);
                    #   add -- --check to regenerate in memory and exit 1 if any committed file differs
npm run lesson      # re-run the toy-task success table below (about a minute)
npm run check       # typecheck, lint and test in one go

# Mouse-control prototype (spike task 2)
npm run dev         # Vite dev server, http://localhost:5173/
npm run build       # static site in dist/ with relative URLs
npm run preview     # serve dist/ on http://localhost:4173/ (fails if the port is taken)
npm run e2e         # build, then the Playwright Chromium tests; first run `npx playwright install chromium`
                    #   stop a running preview first: the tests need port 4173
npm run divergence -- <demos.json>
                    # print the route-divergence report of an exported demo file as JSON;
                    #   an invalid file prints one line and exits 1 (`npm run --silent` for pure JSON)
npm run route-shapes -- <demos.json>
                    # replay each demo and report how its approach and carry paths bend, plus per-phase pair distances
npm run train:demos -- <demos.json> [<demos.json> ...] [--seed <integer>]
                    # clean the demos, train one policy on all of them and print the counts and the fit as JSON
                    #   (not a test of the task; the policy is not saved). Pass only the latest export of a session:
                    #   a demo that is already in an earlier file is refused. Bad arguments or files print one line
                    #   and exit 1 (`npm run --silent` for pure JSON)
npm run bench:proto # IK, reachability, vertical schemes, tick cost and divergence validation
                    #   -> bench/results/prototype.json; add -- --check to exit 1 if a gate fails
npm run size:web    # after build: raw and wire bytes of every file in dist/ -> bench/results/web-size.json;
                    #   add -- --check to exit 1 if the first load is over 5,000,000 B on the wire,
                    #   a shipped scene file differs from the repo copy, or a first-load file is missing;
                    #   --out <file> writes there instead of over the committed results
npm run bench:frames  # after build: headless Chromium frame timing and input latency
                      #   -> bench/results/frames.headless.json (no GPU: not the 60 fps verdict)

# Browser engines (spike task 4)
npx playwright install chromium firefox webkit   # once: the browser builds the commands below use
npm run preview         # after build: open http://localhost:4173/selfcheck.html and keep the tab visible
npm run e2e:browsers    # build, then prototype.e2e.ts and selfcheck.e2e.ts in Firefox and WebKit
                        #   stop a running preview first: the tests need port 4173
npm run bench:browsers  # build, then the self-check page headless in Chromium, Firefox and WebKit.
                        #   Overwrites the committed bench/results/browsers.json unless you pass --out
                        #   -- --out <file>       write the JSON to <file> instead
                        #   -- --browsers <list>  for example chromium,webkit (default: all three)
                        #   -- --goldens-only     only the golden values and the gzip check, no timings
                        #   -- --require-all      also exit 1 if an engine did not run
                        #   -- --skip-build       use the existing dist/
                        #   exit 1: a golden differs, another self-check fails or the page is broken;
                        #   exit 2: bad arguments, or --skip-build without a build. Timings never fail it
npm run check:delivery -- <url>
                        # after build: status, headers and wire bytes of every first-load file on a host;
                        #   exit 1 if over 5,000,000 B or a file is missing or not 200; exit 2: bad arguments or no build
npm run compare:arm     # redraw docs/spike/images/ and print the folded-face count; add -- --out <dir> to write elsewhere
```

In Windows PowerShell, `npm run <script> -- --flag` drops the flags without a warning, so a command meant for `--goldens-only` or `--check` can run without it. `--seed 2` loses the flag but keeps the 2, which `train:demos` then takes for a file name. Use `npm.cmd run <script> -- --flag` there.

## Why determinism matters

The same demos and the same seed must always give exactly the same trained policy, down to the last bit. Shared experiment links and the auto-generated videos depend on it. So the core:

- uses one seeded random generator and never `Math.random`;
- never reads the clock;
- avoids `Math.exp`, `Math.sin` and similar functions, whose results can differ between browsers, and uses its own `detExp` built from basic arithmetic instead;
- sums in a fixed order.

A lint rule enforces the first three. Tests compare the demo data, the trained weights and `detExp` results against stored golden values. All 32 golden values of the browser self-check (30 existing and 2 new) match bit for bit in a Web Worker in Chromium, Firefox and Playwright's WebKit, which is not Safari ([browsers.json](bench/results/browsers.json)). The same check passes in CI (`f548c5b`) in all three engines on Linux and in Playwright's WebKit on an Intel Mac.

The same lint rules apply to `src/sim`. MuJoCo's own maths runs inside its WebAssembly binary, and the spike found no relaxed-SIMD instructions in it.

## Spike results: physics engine (task 1)

The spike tested the official `@mujoco/mujoco` 4.2.0 single-threaded build with the SO-101 arm, in Node, on a Windows 11 laptop (Intel Core i7-11800H) in Node 22.17.1.

The table below describes the default **web** model (`assets/so101_web/`, made by the mesh simplification), with the unmodified **original** model, as measured in task 1, for comparison. The current numbers come from two committed runs on 2026-12-23: [bench/results/sim.web.json](bench/results/sim.web.json) (08:54:22 UTC, `npm run bench:sim -- --check --out bench/results/sim.web.json`, exit 0) and [bench/results/sim.original.json](bench/results/sim.original.json) (05:12:57 UTC, `npm run bench:sim -- --original --out bench/results/sim.original.json`, taken before a comment-only change to the web scene). The task-1 run was on 2026-12-22 (2026-12-23 03:24 UTC) with `npm run bench:sim -- --check`.

| Measure | Result | Design-doc budget / rule | Verdict |
| --- | --- | --- | --- |
| First-load size, engine + model, in bytes on the wire | **Web: 2,187,228 B** (2.19 MB): engine 1,800,265 + model 386,963 (382,712 of pre-gzipped meshes + 4,251 of XML at gzip-9). Brotli-11 of the files that are not pre-compressed is 1,377,155 B, for reference only: GitHub Pages never serves brotli. **Original: 19,214,171 B** on Pages, which serves `.stl` uncompressed; 8,412,659 B if every file were gzipped, 6,248,202 B with brotli (the task-1 figures). | under 5 MB; GO at 4 MB or less | **GO** for the web model (it also meets the 1.2 MB stretch target for the model alone). Task 1 was over budget and CONDITIONAL on mesh simplification. |
| Scene loads and the block settles | Steps without error. The block drops 1 mm onto the table and settles; its largest deviation from rest in the first 2 s is 1.1 mm. | within 5 mm | GO |
| Physics speed | Web run: 15.7 µs/step median (63,880 steps/s, about 319× real time); 20 rollouts × 10 s simulated project to **0.626 s** of physics. Original run: 0.679 s; task 1: 0.668 s. Idle arm and block at rest, so a physics-only lower bound without grasp contacts, IK or policy inference. Varies from run to run. | 20 rollouts under 10 s; GO at 5 s or less | GO |
| Memory, 100 load/step/delete cycles | 0 bytes of heap growth from cycle 10 to 100 (also 0 for 100 reset cycles), for both models. Peak heap in Node: **web 56,426,496 B (about 56 MB)**, against 414,580,736 B (about 415 MB) for the original. | at most 1 MB growth | PASS |
| Cold first scene load (fresh module, all meshes compiled; min / median / max of 3) | Web 111.6 / 120.1 / 124.9 ms; original 636.8 / 651.0 / 651.5 ms (from `sim.web.json`; `sim.original.json` has web 106.3 / 107.4 / 133.0 ms and original 662.0 / 711.9 / 744.6 ms). Varies from run to run. | none (reported, not gated) | |
| Determinism and relaxed SIMD | Golden state hashes match, and are the same for the web and original models; no relaxed-SIMD instructions in `mujoco.wasm` | same hash every run | PASS: Node on Linux, Windows and macOS in CI (`66ab70b`, x64; arm64 macOS at `df28f4a`, original model only), and Chromium, Firefox and Playwright's WebKit on the laptop (web model only; [task 4](#spike-results-browser-engines-task-4)). |
| License | SO-101 model and `@mujoco/mujoco` are both Apache-2.0; the web model is a modified derivative with its own notice | compatible terms | PASS |
| Browser load, speed, peak heap and 60 fps rendering | not measured in task 1 | | Load, speed and heap: see [task 4](#spike-results-browser-engines-task-4). 60 fps needs a second run to confirm it. |

**Verdict: GO. MuJoCo holds.** Mesh simplification brought engine + model to 2,187,228 B on the wire, under the 4 MB GO line, with the physics unchanged: the golden state hashes are identical for both models, and a compiled-physics equality test passes bitwise on body masses and inertias, every contact geom and the 4 physics meshes. Only the 13 visual-only meshes were simplified, within a sampled 0.5 mm maximum and 0.1 mm mean deviation per mesh. At task 1 the verdict was CONDITIONAL, subject to exactly this simplification. The numbers in this section were measured in Node; browser numbers are under [task 4](#spike-results-browser-engines-task-4). The founder compared the [side-by-side images](docs/spike/images/) on 2026-12-24 and says the simplified arm looks correct.

At the end of task 1, `npm test` ran 18 files with 210 tests passed and 2 skipped (the opt-in generator spawn tests, enabled with `FIVE_DEMOS_GENERATOR_CHECK=1`), in about 13–15 s, against 13.4–17.4 s for the 65 tests at `df28f4a`. CI also runs `npm run assets:web -- --check` as its own step on ubuntu-latest, windows-latest and macos-15-intel.

See [docs/spike/task1-mujoco.md](docs/spike/task1-mujoco.md) for the per-file tables, the decision table, caveats and the raw task-1 JSON, and [docs/spike/mesh-simplification.md](docs/spike/mesh-simplification.md) for how the meshes were shrunk, the per-mesh table and the determinism checks.

## Spike results: mouse control (task 2)

The spike built the smallest browser prototype in which a person steers the SO-101 gripper with the mouse (or the keyboard), picks up the 3 cm block, puts it on a target and records demos that `src/core` can train on. The numbers come from [prototype.json](bench/results/prototype.json), [web-size.json](bench/results/web-size.json) and [frames.headless.json](bench/results/frames.headless.json), measured on 2026-12-23 on a Windows 11 laptop.

| Question | Result | Verdict |
| --- | --- | --- |
| Q1: can the gripper follow the cursor? | IK (damped least squares on `mj_jacSite`, scratch `MjData`) reaches 603/651 table grid points at grasp height and 508/651 at hover height. The cursor is clamped to a 360-point region that is reachable throughout. Tracking takes at most 5 iterations; the largest arm joint step is 0.034 rad per tick against a 0.1 rad limit. | **GO** inside the clamp region |
| Q2: pick and place with planar motion plus a click? | 30 seeded scripted demos per scheme: **hover-auto** (a click runs an automatic descend–grasp–lift or descend–release–lift) 30/30; hover-drop 30/30; fixed-low 10/30. hover-auto was chosen over hover-drop by design judgement. | **GO (scripted demos)**; human aim tolerance not measured |
| Q3: does it feel direct? | A 50 Hz tick costs a p95 of 406 µs in Node (2% of the period). Headless software-rendered Chromium: 33.3 ms frames, 65.3 ms median input-to-render-submit latency (a lower bound). | Simulation **GO**; 60 fps and feel need a real GPU and a human |
| Q4: how often do 5 demos take different routes? | A deterministic metric (per-phase Fréchet distance, threshold 0.03 m) separates the generator's same-route and 3-left/2-right sets in every seed. The founder's first 5 demos (one expert set): 10/10 pairs divergent. Part of that was a page artifact, now fixed: the cursor entering from the Start button sent the gripper towards a corner first. Part is real: on the carry, 9 of 10 pairs are over 3 cm, with 4 carries on one side of the straight line and 1 on the other. That is the precondition of the averaged-demos trap; its effect on training is untested. A second founder set, recorded after the page fix, gave 4 of 10, with no carry pair over 3 cm. | Tooling **ready**; founder smoke test done; non-expert sets in week 2 |
| First load | 2,329,401 B on the wire, if the host gzips `mujoco.wasm` (6.7 MB if not) | **GO** (5 MB budget) |

**Needs a human:** the divergence of non-expert demos (week 2), whether mouse control feels direct to first-time players (the founder found it intuitive), and a second normal-window run for 60 fps. For the last one, open the [self-check page](#spike-results-browser-engines-task-4) in a normal browser window.

At the end of task 2, `npm test` ran 29 files: 468 passed, 2 skipped and 1 expected fail, a known rounding nit in the cursor clamp kept as `it.fails`. The Chromium e2e tests (`npm run e2e`) are separate. CI also runs `npm run build` on all three OSes and a `web-e2e` job on ubuntu-latest.

See [docs/spike/task2-mouse-control.md](docs/spike/task2-mouse-control.md) for the full answers, the decisions, the known limits of the divergence metric and the founder's steps.

## Spike results: browser engines (task 4)

The spike checked whether three browser engines give the same results as Node, and how fast they are, with a self-check page (`selfcheck.html`). Unless a row says otherwise, the numbers come from [browsers.json](bench/results/browsers.json), measured on 2026-12-24 on the same Windows 11 laptop (Intel Core i7-11800H: fast, not mid-range). All runs in that file were headless, in Playwright's builds of Chromium 161.0.8219.4, Firefox 162.0.1 and WebKit 27.2. Playwright's WebKit is not Safari. Each load, training and rollout time comes from 5 runs, so the p95 is the maximum; training and rollouts exclude one warm-up run.

| Question | Result | Verdict |
| --- | --- | --- |
| Q1: do all engines give the same results? | 32 of 32 golden values match bit for bit in each engine, in a Web Worker. | **PASS** |
| Q2: is it fast enough in a worker? | Median / p95. Training (2,500 samples, 100 epochs, 9-64-64-3 network): Chromium 3.28 / 3.38 s, Firefox 4.17 / 4.60 s, WebKit 2.93 / 3.09 s. 20 rollouts × 10 s with grasps, 1 worker: Chromium 1.30 / 1.32 s, Firefox 1.50 / 1.54 s, WebKit 1.34 / 1.35 s. With 4 workers the rollout medians are 0.40, 0.48 and 0.44 s, with the same result hashes. | **Inside both budgets** (5 s and 10 s) on this fast laptop |
| Q3: how long does it load, and how much memory does it take? | Median load to Ready: Chromium 0.57 s, Firefox 0.94 s, WebKit 0.67 s (localhost, cold cache, no network). WebAssembly heap: 61,669,376 B per worker in all three. `DecompressionStream` decodes a gzip test file correctly in all three. | Measured; no budget set |
| Q4: does it draw at 60 fps? | Headless Chromium on the laptop's Intel UHD GPU: 6.1 ms median frame interval on an 863 × 606 px canvas. That automated run is not a 60 fps verdict. In a normal Edge window on the same laptop, one run on 2026-12-24 met the 60 fps limits: 6.1 ms median on a 1294 × 909 px canvas. The rule asks for two such runs. In four earlier informal visible runs, three gave a 6.1 ms median and one gave 30.5 ms, cause unknown ([details](docs/spike/task4-browsers.md#q4-frame-rate)). | **Open**: a second normal-window run must agree |
| Q5: does the simplified arm look right? | [Side-by-side images](docs/spike/images/) from 5 angles, plus 2 close-ups of possible folded faces. `npm run compare:arm` counts 20 folded faces of 23,514 (12.47 mm²), by a heuristic based on normals. | **Yes**: the founder says it looks correct ([details](docs/spike/task4-browsers.md#q5-how-the-simplified-arm-looks)) |
| First load | 2,330,012 B on the wire in 24 files at commit `f5005a3`, if the host gzips `mujoco.wasm`. This comes from running `npm run size:web -- --check --out <file>` on a clean build of that commit; the committed `web-size.json` is from task 2. | **GO** (5 MB budget) |

The rollout times are for the slower of two workloads: the 10 scripted sample demos, each replayed twice, with the policy network evaluated every tick. The other workload runs a trained policy, but it is 20 identical rollouts that never close the gripper, so the verdict does not rest on it. These are timings only and say nothing about how well a policy learns.

**Still open:**

- real Safari;
- a mid-range laptop;
- 60 fps in a visible window: one run meets it, and a second must agree;
- the live GitHub Pages deploy and the headers it sends;
- browser speed on Linux and macOS (CI checks the golden values there, not the times).

See [docs/spike/task4-browsers.md](docs/spike/task4-browsers.md) for the full answers, and [Run the self-check yourself](docs/spike/task4-browsers.md#run-the-self-check-yourself) for the steps on this or another laptop.

## Spike results: training core (task 3)

### Speed

Measured on 2026-12-24 on a Windows 11 laptop (Intel Core i7-11800H) in Node 22.17.1, with `npm run bench`: 5 training runs on the 10 scripted sample demos (2,332 samples, padded to 2,500 by repeating the first rows). This workload is a frozen speed and determinism reference, not the learning pipeline. A background utility was running, so the machine was not idle.

| Measure | Result | Design-doc budget |
| --- | --- | --- |
| Training, 2,500 samples, 100 epochs, 9-64-64-3 network | **3,507 ms median** (3,553 ms first run) | under 5 s |
| Time per epoch | 35.07 ms | n/a |
| Epochs that fit the budget | 142 | n/a |

Other runs on the same day, with uncontrolled load on the machine, gave medians from about 3.4 to 4.5 s, so the headroom was between about 1.1× and 1.5× (1.4× for the run in the table). An older toy measurement (2026-12-22, same laptop, 7-64-64-3 network on toy data) gave a 3.1 s median; `npm run bench` no longer runs that workload.

**Decision provisionally confirmed:** a hand-written MLP with Adam in TypeScript looks fast enough, so the TensorFlow.js fallback isn't needed yet. This was measured in Node on one laptop, with about 1.1× to 1.5× headroom depending on the load. The budget is for a mid-range laptop running a browser Web Worker, so re-measure there before treating it as settled, and before optimising anything. In a Web Worker on the same laptop, the 9-64-64-3 network trains in 2.93 to 4.17 s median, depending on the browser engine ([task 4](#spike-results-browser-engines-task-4)); a mid-range laptop is still unmeasured, so the decision stays provisional.

### What the toy task showed

These numbers come from a toy 2D pick-and-place task, not the real physics simulation. Run `npm run lesson` to reproduce them. Each cell is the number of successful runs out of 25: 5 training seeds × 5 block starts. All policies are trained on the same five clustered demos.

| Block position | Clean demos | Clean demos, squared-error gripper | Demos with 0.5 mm/step noise |
| --- | --- | --- | --- |
| Demonstrated starts | 20/25 | 0/25 | 19/25 |
| Moved 3 cm sideways (±x) | 17/25, 19/25 | 0/25 | 15/25, 11/25 |
| Moved 3 cm along the approach (±y) | 4/25, 7/25 | 0/25 | 1/25, 6/25 |
| Moved 6 cm (+x, −y) | 4/25, 0/25 | 0/25 | 2/25, 0/25 |

**1. The gripper command needs its own loss.** The first version predicted the gripper command (open or closed) with the same squared-error loss as the motion. A demo contains the toggle as one rare step, and squared error smoothed it into a slow ramp. The policy only "decided" to close after it had already passed the block, so it never picked the block up: 0 of 25. Treating the gripper as a yes/no output with a logistic loss fixed it. Mouse demos will contain the same one-click toggles, so the real task probably needs this loss too. There it has not been enough so far. In the frozen self-check workload, on raw samples, a policy trained with it on the scripted sample demos is still wrong at all 20 ticks where the gripper command changes. On cleaned samples, without the automatic and idle ticks, the policy was at first wrong at 168 of 200 gripper changes over 15 runs (each sample file alone and both together, seeds 1 to 5). Training stopped too early, and the normaliser floor on the hand height hid the height from the network. Since 2026-12-25 training on demos makes about 4,000 weight updates and that floor is 1 mm instead of 10 mm. Now 28 of 200 are wrong: none when `sample-same` is trained alone, 9 of 50 for `sample-3left2right` and 19 of 100 for both files together. All these numbers are fits on the training samples, not tests of the task, and the raw and cleaned results are not a fair comparison: samples, seeds and settings differ. Without cleaning, longer training did not help. See [E30](docs/known-issues.md#e30-the-policy-still-misses-some-gripper-changes-on-cleaned-demos-medium).

**2. Distribution shift shows up, and its direction matters.** Success falls as the block moves away from where it was demonstrated. Moving it 3 cm along the approach direction hurts far more than moving it 3 cm sideways. The success heatmap should make that visible, which is promising for the lesson.

**3. Open risk: some seeds fail completely.** One training seed in five fails every run, even from the demonstrated starts (seed 13 with clean demos, seed 15 with noisy ones). The other seeds mostly succeed. A player would see that as random failure, which the design doc lists as its biggest risk. Before tuning the real task, find out whether this persists there. Possible fixes are more epochs, training a few seeds and keeping the one with the best demo fit, or a fixed, vetted seed per preset.

**4. Open: noise didn't help here.** The design doc expects demos with injected noise to generalise best. On the toy task they did no better. The toy may be too crude to show the effect, so the question stays open for the physics task. The learning-design acceptance test that should answer it is planned and not built: see [what is not built or still open](docs/known-issues.md#not-built-or-still-open-from-week-1).

## License

Apache 2.0. See [LICENSE](LICENSE).

The SO-101 model in `assets/so101/` comes from MuJoCo Menagerie. It is Apache-2.0 and keeps its own license in [assets/so101/LICENSE](assets/so101/LICENSE). `assets/so101_web/` is a modified derivative of it, also under Apache-2.0, with its own copy of the license and a [SOURCE.md](assets/so101_web/SOURCE.md) that states which files were changed and how. `@mujoco/mujoco` is also Apache-2.0. Its npm package ships no LICENSE file, and `mujoco.wasm` bundles third-party libraries (Qhull, tinyxml2, tinyobjloader, libccd, miniz, MarchingCubeCpp, lodepng and the Emscripten runtime), so a browser bundle must include the Apache-2.0 text and their notices.

The prototype build (`npm run build`) ships the repo `LICENSE`, `assets/so101_web/LICENSE` and `SOURCE.md`, the MIT licences of three.js and Vite, the nine texts in [`licenses/`](licenses/) and a [`NOTICE`](public/NOTICE), which lists the third-party software in the build.
