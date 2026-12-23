# Five Demos

**Teach a robot in five demos. Watch it fail. Figure out why.**

Five Demos will be a free browser playground for robot imitation learning. You show a simulated robot arm a task a few times with your mouse. A small neural network learns from your demonstrations in seconds, right in your browser. Then you watch where it succeeds and where it fails. Nothing to install, no GPU, no account.

The lesson it teaches: a robot that copies a few perfect examples works only near the places you showed it. Move the block a few centimetres and it falls apart. Spread-out and slightly messy demonstrations fix that.

> **Status: week-1 spike.** This repo currently holds the training core only. There is no playable page yet.

## What's here

| Path | What it is |
| --- | --- |
| `src/core/` | The deterministic training core: seeded random numbers, a small neural network (MLP), the Adam optimiser and the training loop. Plain TypeScript, no dependencies. |
| `test/` | Unit tests, including a gradient check, determinism tests and golden hashes. |
| `test/fixtures/planarTask.ts` | A toy 2D pick-and-place task that stands in for the real physics simulation until it exists. |
| `bench/train.bench.ts` | The training-time benchmark. |

## Commands

```sh
npm install
npm test            # unit tests
npm run lint        # includes the determinism lint rules for src/core
npm run typecheck
npm run bench       # time training on 2,500 samples; add -- --check to enforce the budget
npm run lesson      # re-run the toy-task success table below (about a minute)
```

## Why determinism matters

The same demos and the same seed must always give exactly the same trained policy, down to the last bit. Shared experiment links and the auto-generated videos depend on it. So the core:

- uses one seeded random generator and never `Math.random`;
- never reads the clock;
- avoids `Math.exp`, `Math.sin` and similar functions, whose results can differ between browsers, and uses its own `detExp` built from basic arithmetic instead;
- sums in a fixed order.

A lint rule enforces the first three. Tests compare the demo data, the trained weights and `detExp` results against stored golden values. These were recorded in Node (V8) so far; checking them in Firefox and WebKit comes with spike task 4.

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
