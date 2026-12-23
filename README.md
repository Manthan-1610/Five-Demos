# Five Demos

**Teach a robot in five demos. Watch it fail. Figure out why.**

Five Demos will be a free browser playground for robot imitation learning. You show a simulated robot arm a task a few times with your mouse. A small neural network learns from your demonstrations in seconds, right in your browser. Then you watch where it succeeds and where it fails. Nothing to install, no GPU, no account.

The lesson it teaches: a robot that copies a few perfect examples works only near the places you showed it. Move the block a few centimetres and it falls apart. Spread-out and slightly messy demonstrations fix that.

> **Status: week-1 spike.** This repo currently holds the training core and the physics-engine spike (MuJoCo running in Node). There is no playable page yet.

## What's here

| Path | What it is |
| --- | --- |
| `src/core/` | The deterministic training core: seeded random numbers, a small neural network (MLP), the Adam optimiser and the training loop. Plain TypeScript, no dependencies. |
| `test/` | Unit tests, including a gradient check, determinism tests and golden hashes. |
| `test/fixtures/planarTask.ts` | A toy 2D pick-and-place task that stands in for the real physics simulation until it exists. |
| `bench/train.bench.ts` | The training-time benchmark. |
| `src/sim/` | A deterministic, platform-neutral wrapper around the official `@mujoco/mujoco` WebAssembly build. It loads the spike scene. `nodeAssets.ts` is Node-only file loading. |
| `assets/so101/` | The MuJoCo Menagerie SO-101 arm, vendored unmodified at commit `79a68d4`, with its own Apache-2.0 `LICENSE` and a `SOURCE.md`. |
| `assets/scenes/so101_block.xml` | The spike scene: the arm, a table and a 3 cm block. |
| `test/sim/` | Physics spike tests: loading, settling, determinism goldens, memory and license. |
| `bench/sim.bench.ts` | Physics spike measurements: size, speed, memory and relaxed SIMD. |
| `docs/spike/task1-mujoco.md` | The full record of spike task 1. |

## Commands

```sh
npm install
npm test            # unit tests
npm run lint        # includes the determinism lint rules for src/core and src/sim
npm run typecheck
npm run bench       # time training on 2,500 samples; add -- --check to enforce the budget
npm run bench:sim   # physics spike: size, speed and memory as JSON (about a minute); add -- --check to enforce the speed rule
npm run lesson      # re-run the toy-task success table below (about a minute)
```

## Why determinism matters

The same demos and the same seed must always give exactly the same trained policy, down to the last bit. Shared experiment links and the auto-generated videos depend on it. So the core:

- uses one seeded random generator and never `Math.random`;
- never reads the clock;
- avoids `Math.exp`, `Math.sin` and similar functions, whose results can differ between browsers, and uses its own `detExp` built from basic arithmetic instead;
- sums in a fixed order.

A lint rule enforces the first three. Tests compare the demo data, the trained weights and `detExp` results against stored golden values. These were recorded in Node (V8) so far; checking them in Firefox and WebKit comes with spike task 4.

The same lint rules apply to `src/sim`. MuJoCo's own maths runs inside its WebAssembly binary, and the spike found no relaxed-SIMD instructions in it.

## Spike results: physics engine (task 1)

The spike tested the official `@mujoco/mujoco` 4.2.0 single-threaded build with the SO-101 arm, in Node. Measured on 2026-12-22 (2026-12-23 03:24 UTC) on a Windows 11 laptop (Intel Core i7-11800H) in Node 22.17.1, with `npm run bench:sim -- --check`.

| Measure | Result | Design-doc budget / rule | Verdict |
| --- | --- | --- | --- |
| First-load size, engine + model | **6.25 MB** brotli (6,248,202 bytes); **8.41 MB** gzip, which is what GitHub Pages serves. Meshes are 4.87 MB brotli, 91% of that visual-only; the engine is 1.37 MB. | under 5 MB; GO at 4 MB or less | **Over budget.** CONDITIONAL: on gzip the meshes need about a 52% cut to fit, or 67% to reach GO, and must ship pre-compressed because Pages does not compress `.stl`. |
| Scene loads and the block settles | Steps without error. The block drops 1 mm onto the table and settles; its largest deviation from rest in the first 2 s is 1.1 mm. | within 5 mm | GO |
| Physics speed | 16.7 µs/step median (59,871 steps/s, about 299× real time). 20 rollouts × 10 s simulated project to **0.668 s** of physics. Idle arm and block at rest, so a physics-only lower bound without grasp contacts, IK or policy inference. | 20 rollouts under 10 s; GO at 5 s or less | GO |
| Memory, 100 load/step/delete cycles | 0 bytes of heap growth from cycle 10 to 100 (also 0 for 100 reset cycles). Peak heap about 415 MB in Node, a risk on mid-range and mobile browsers. | at most 1 MB growth | PASS |
| Determinism and relaxed SIMD | Golden state hashes match; no relaxed-SIMD instructions in `mujoco.wasm` | same hash every run | PASS (Node on Windows only so far) |
| License | SO-101 model and `@mujoco/mujoco` are both Apache-2.0 | compatible terms | PASS |
| Browser load, speed, peak heap and 60 fps rendering | not measured | | spike task 4 |

**Verdict: CONDITIONAL. MuJoCo holds, subject to mesh simplification.** Speed, memory and determinism are fine, but the arm's meshes are 78% of the compressed download and push it over the 5 MB budget. Almost all of those bytes are visual-only, so simplifying them leaves the physics alone, and a different engine would not shrink them. Mesh simplification itself was not measured.

The tests in `test/sim/` add about 1.7 s to `npm test`.

See [docs/spike/task1-mujoco.md](docs/spike/task1-mujoco.md) for the per-file tables, the decision table, caveats and the raw JSON.

## Spike results: training core (task 3)

### Speed

Measured on 2026-12-22 on the author's Windows laptop in Node 22.17, with `npm run bench`.

| Measure | Result | Design-doc budget |
| --- | --- | --- |
| Training, 2,500 samples, 100 epochs, 7-64-64-3 network | **3.1 s median** (3.3 s first run) | under 5 s |
| Time per epoch | 31 ms | n/a |
| Epochs that fit the budget | 159 | n/a |

**Decision provisionally confirmed:** a hand-written MLP with Adam in TypeScript looks fast enough, so the TensorFlow.js fallback isn't needed yet. This was measured in Node on one laptop, with about 1.6× headroom. The budget is for a mid-range laptop running a browser Web Worker, so re-measure there before treating it as settled, and before optimising anything.

### What the toy task showed

These numbers come from a toy 2D pick-and-place task, not the real physics simulation. Run `npm run lesson` to reproduce them. Each cell is the number of successful runs out of 25: 5 training seeds × 5 block starts. All policies are trained on the same five clustered demos.

| Block position | Clean demos | Clean demos, squared-error gripper | Demos with 0.5 mm/step noise |
| --- | --- | --- | --- |
| Demonstrated starts | 20/25 | 0/25 | 19/25 |
| Moved 3 cm sideways (±x) | 17/25, 19/25 | 0/25 | 15/25, 11/25 |
| Moved 3 cm along the approach (±y) | 4/25, 7/25 | 0/25 | 1/25, 6/25 |
| Moved 6 cm (+x, −y) | 4/25, 0/25 | 0/25 | 2/25, 0/25 |

**1. The gripper command needs its own loss.** The first version predicted the gripper command (open or closed) with the same squared-error loss as the motion. A demo contains the toggle as one rare step, and squared error smoothed it into a slow ramp. The policy only "decided" to close after it had already passed the block, so it never picked the block up: 0 of 25. Treating the gripper as a yes/no output with a logistic loss fixed it. Mouse demos will contain the same one-click toggles, so this applies to the real task too.

**2. Distribution shift shows up, and its direction matters.** Success falls as the block moves away from where it was demonstrated. Moving it 3 cm along the approach direction hurts far more than moving it 3 cm sideways. The success heatmap should make that visible, which is promising for the lesson.

**3. Open risk: some seeds fail completely.** One training seed in five fails every run, even from the demonstrated starts (seed 13 with clean demos, seed 15 with noisy ones). The other seeds mostly succeed. A player would see that as random failure, which the design doc lists as its biggest risk. Before tuning the real task, find out whether this persists there. Possible fixes are more epochs, training a few seeds and keeping the one with the best demo fit, or a fixed, vetted seed per preset.

**4. Open: noise didn't help here.** The design doc expects demos with injected noise to generalise best. On the toy task they did no better. The toy may be too crude to show the effect, so this stays an acceptance check for the physics task.

## License

Apache 2.0. See [LICENSE](LICENSE).

The SO-101 model in `assets/so101/` comes from MuJoCo Menagerie. It is Apache-2.0 and keeps its own license in [assets/so101/LICENSE](assets/so101/LICENSE). `@mujoco/mujoco` is also Apache-2.0. Its npm package ships no LICENSE file, and `mujoco.wasm` bundles third-party libraries (Qhull, tinyxml2, tinyobjloader, libccd, lodepng), so a browser bundle must include the Apache-2.0 text and their notices.
