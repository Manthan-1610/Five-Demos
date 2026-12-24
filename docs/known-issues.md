# Known issues

Open bugs, hidden edge cases and architectural debt. The first list comes from a one-time audit of the code at commit `3b22fa9` (2026-12-24). After that, reviews check only what a change adds, updates or deletes, and add what they find here.

**How to use this file.** Remove an entry in the commit that fixes it. Do not report an entry again as new. `E` is an edge case and `D` is architectural debt. Unless an entry says otherwise, it was reproduced or confirmed by a second reviewer who tried to disprove it.

| When to fix | Entries |
| --- | --- |
| [Now](#now) (all small) | E1, E4, E5, E7, E8, E9 |
| [Before week-2 learning work](#before-week-2-learning-work) | E2, E3, E6, D1, D2, D3 |
| [Before the first deploy](#before-the-first-deploy) | E10, E11, E12, E13, D4 |
| [When that code is next changed](#when-that-code-is-next-changed) | E14 to E19, D5, D6 |

## Now

### E1. Undo during a recording deletes the previous good demo (high)
- **Where:** `undoDemo` and `startDemo` in `src/sim/session.ts`; buttons in `src/web/main.ts`.
- **Trigger:** finish demo 1, click Start demo, make a mistake, then click "Undo last demo" without clicking Finish.
- **Effect:** demo 1 is lost for good. The bad demo keeps recording and is kept as training data. Also, clicking Start during a recording silently discards that recording.
- **Fix:** while recording, Undo discards the current recording, resets the scene and leaves the kept demos alone. Change its label to say so. Disable Start demo while recording. Test both.

### E4. A browser test can wait for something that can no longer happen (medium)
- **Where:** `recordDemo` in `e2e/prototype.e2e.ts`.
- **Trigger:** on an overloaded machine, 50 ticks (1 s) pass before the first check. The test waits for "recording and tick below 50", and the tick only goes up.
- **Effect:** the test times out although the page is fine. It is the best candidate for the unexplained CI failure on `f5ba002`, but that link is not proven.
- **Fix:** wait only for recording to be on.

### E5. After Undo, Space deletes another demo instead of moving the gripper (medium)
- **Where:** button handlers in `src/web/main.ts`. Only Start returns focus to the scene.
- **Trigger:** click "Undo last demo", move the mouse over the scene, then press Space to grasp.
- **Effect:** the Undo button still has keyboard focus, so Space presses it again and one more demo is lost.
- **Fix:** return focus to the scene after mouse clicks on Finish, Undo and Export. Leave focus alone when the button was pressed from the keyboard. Add an e2e test.

### E7. Arrow keys held during an automatic grasp move the arm afterwards (medium)
- **Where:** `sampleAction` in `src/sim/session.ts`.
- **Trigger:** press Space, hold an arrow key during the roughly 1 s sequence, and release it before the sequence ends.
- **Effect:** the hidden target keeps moving. When the sequence ends, the arm travels there (7 to 9 cm in tests) with no key pressed, and the motion is recorded.
- **Fix:** ignore arrow keys while a sequence is running. Leave mouse behaviour as it is.

### E8. Local browser tests can test an old build (medium)
- **Where:** `reuseExistingServer` in `playwright.config.ts`.
- **Trigger:** leave `npm run preview` open, change the code, then run `npm run e2e`.
- **Effect:** the tests reuse the open preview and skip the build, so they can pass on old code. CI is not affected.
- **Fix:** set `reuseExistingServer` to `false`, so that a busy port is an error, and update the comment at the top of the file.

### E9. The keyboard test can decide the arm has settled before it moves (low)
- **Where:** `settle` in `e2e/prototype.e2e.ts`.
- **Trigger:** a very slow machine, where the page sends no new position for most of the key hold, so two checks read the same tick.
- **Effect:** the test fails although the arm moves a moment later. Seen once, on one CPU.
- **Fix:** also require the tick to have advanced, as `waitArrive` in `e2e/hook.ts` does.

## Before week-2 learning work

E2, E3, D1 and D3 belong together, as the first piece of the varied-block-start work.

### E2. Grasping is less reliable towards the sides (high)
- **Where:** `WRIST_ROLL_FIXED` in `src/sim/ik.ts`, used in `src/sim/prototype.ts`.
- **Trigger:** a block start 25 degrees or more to the side of the arm, with a few millimetres of aim error. It cannot happen today, because there is only one block start.
- **Effect:** the jaws turn with the arm but the block does not, so they meet it at an angle. The heatmap would show failures that the player's demos did not cause.
- **Evidence:** scripted pick-and-place from 1,000 random starts per setup (three random seeds), with up to 5 mm of aim error on each axis. This is a Node script, not human demos.

| Setup | Placed, arm turned under 25 degrees | Placed, 25 degrees or more |
| --- | --- | --- |
| As built | 582 of 601 (97%) | 284 of 399 (71%) |
| Wrist turned with the arm | 600 of 601 | 378 of 399 (95%) |
| Block turned to face the arm | 601 of 601 | 399 of 399 |

- **Proposed fix:** start the block turned to face the arm. The angle follows from the start position, so the policy state and the demo file need no new field. At today's start the angle is zero, so existing hashes should not change. Compute the rotation from the rounded start (see D1) with square roots only, because `src/sim` may not use `Math.atan2`, `sin` or `cos`. This changes a design decision ("the block starts unrotated"), so it needs the founder's approval.

### E3. A block that starts on the target counts as success (medium)
- **Where:** `successNow` in `src/sim/session.ts`.
- **Trigger:** a block start within 2 cm of the target. It cannot happen today.
- **Effect:** the demo ends as a success after 8 ticks with no input. A heatmap using the same rule would show a false patch of success.
- **Fix:** keep starts away from the target by the success radius plus a margin, and require one completed grasp before success can count.

### E6. Moving the mouse to "Finish demo" records a swing to the far corner (medium)
- **Where:** `setCursorTarget` in `src/sim/session.ts`.
- **Trigger:** during a recording, move the pointer from the table to the Finish button above the scene.
- **Effect:** the arm runs at full speed to the corner (0.16, 0.14) and those moves become training data. Demos that succeed end by themselves and are not affected. The same problem at the start of a demo is already fixed.
- **Fix (needs design):** ignoring far cursor positions is not enough. In a simulation it cut the swing only from 21 to 19 cm, because the arm still follows the pointer to the edge. Let the player finish from the keyboard without leaving the scene, and hold the arm where it is once the cursor is far outside the region. Two tests in `steeringGate.test.ts` and the steering-gate text in `src/sim/README.md` require today's clamping and must change too.

### D1. Only one block start is supported (medium)
- **Where:** scene loading and reset in `src/sim/prototype.ts`, `replayDemo` in `src/sim/demo.ts`, and `src/sim/scriptedDemos.ts`.
- **Effect:** the loader refuses any other start. If only that check were removed, demos from other starts would replay with the block in the wrong place.
- **Fix:** let reset take an optional start and pass it through recording, replay and the scripted demos. Round the start to 1 micrometre with `quantize` before using it, or replay will not match. Replay can then read it from the first recorded state row, after checking that it is inside the reach region, so demo files can stay at version 1.

### D2. The default training settings are not the measured ones (medium)
- **Where:** `DEFAULT_TRAIN_CONFIG` in `src/core/train.ts`.
- **Effect:** the default is 30 epochs at learning rate 0.001. The training benchmarks and the reference policy trained on demos use 100 epochs at 0.002. A training screen built on the default would train a weaker policy with no warning. In a rough probe, the default succeeded on 4 to 7 of 36 starts and the measured settings on 9 to 12.
- **Fix:** make the measured values the default. Leave `DEMO_TRAIN` and `TOY_TRAIN` as fixed literals, because reference hashes depend on them.

### D3. No shared code for running a policy and judging success (low)
- **Where:** `successNow` in `src/sim/session.ts`; `rollout` in `src/web/selfcheck/workloads.ts`.
- **Effect:** both are private. A second copy of the success rule for the heatmap could drift from the one used for demos.
- **Fix:** create `src/sim/rollout.ts` with the success rule, the 0.5 gripper threshold and one rollout function, used by both.

## Before the first deploy

All five are low severity.

| Entry | Problem | Fix |
| --- | --- | --- |
| **E10.** `index.html` | If the main script fails to load, the page shows enabled buttons that do nothing, and no message. | Put the disabled state and "Loading..." in the HTML, with a small inline script that reports a failed start. |
| **E11.** `scripts/check-delivery.ts` | The post-deploy check looks for missing files and size, not content. It passed with 6 of 24 files altered or emptied. | Compare each downloaded file, after undoing HTTP compression, with the same file in `dist/`. |
| **E12.** `src/web/worker.ts`, `src/sim/session.ts` | Recording continues while the window is minimized, so an idle demo is kept after 60 s. | Pause while the page is hidden. Do not keep a demo that ended at the time limit without asking. |
| **E13.** `validateTrainConfig` in `src/core/train.ts` | Training accepts sizes that the finished policy is then refused for, for example a layer of 1,025 units. Nothing reaches this yet; share links would. | Apply the policy's limits before training, cap epochs and learning rate, and stop if the loss is not a number. |
| **D4.** `vite.config.ts`, `src/web/gzip.ts` | Scene files have fixed names, so a cached old scene can run under new code after a deploy and give different results. Reproduced with altered files, not on a real host. | Add a content hash to the scene URLs and check the files at load. |

## When that code is next changed

All eight are low severity.

| Entry | Problem | Fix |
| --- | --- | --- |
| **E14.** `src/web/main.ts` | With 20 demos kept, Start demo resets the arm but does not record, and does not say why. | Disable Start at the limit, or show that the list is full. |
| **E15.** `src/web/main.ts`, `src/web/renderer.ts` | The picture is squashed when the layout changes, and blurry after moving to a sharper screen. Steering stays accurate. | Resize whenever the canvas changes size, and update the pixel ratio. |
| **E16.** `src/web/selfcheck/report.ts` | `selfcheck.html?sections=training,rollouts` can say PASS for wrong results. The default and goldens modes are not affected. | Use the built-in expected values when the goldens section is not requested. |
| **E17.** `src/sim/divergence.ts` | The arm freezes for 0.1 to 0.2 s on demo buttons when about 20 similar demos are kept. | Recompute the route report only when the demo list changes. |
| **E18.** `eslint.config.js` | The lint rule against clocks and random numbers misses the `globalThis.` form. No such code exists today. | Extend the rule and its tests. |
| **E19.** `bench/web/browsersFile.ts` | The privacy clean-up also rewrites fixed fields for some user or computer names, so a finished benchmark is rejected. It fails loudly. | Clean only the free-text fields, and use replacement text that the pattern cannot match again. |
| **D5.** `src/sim/demo.ts` | Demos with injected noise have no place for both the intended action and the applied motion. | When noise is built, store a seed and amplitude per demo. This needs a new file version. |
| **D6.** `src/web/selfcheck/goldens.ts` | The shipped self-check page imports `test/fixtures/planarTask.ts`. | Move the file into `src/core`, update its importers and the path in `test/web/mathFunctions.test.ts`, and stop `src` from importing `test`. |

## Known before the audit

- **Cursor clamp rounding.** `clampToReachRegion` can land just outside the region. It is kept as an `it.fails` test.
- **Toy task.** One training seed in five fails.
- **Unexplained CI failure.** `web-e2e` failed once on `f5ba002`. See E4 and E9.
- **`bench:browsers`.** It can hang, a crash can hide a mismatch, and its validator accepts reduced workloads.
- **CI actions** are not pinned to commit SHAs.
- **Licences.** `public/NOTICE` has 9 `[UNVERIFIED]` entries. This blocks any public deploy; see Licensing in [the prototype report](spike/task2-mouse-control.md).

## What the audit did not cover

- Real Safari, macOS keyboards, touch, screen readers and slow laptops.
- A real deploy, including how long the host caches files.
- Whether a trained policy succeeds from varied block starts.
- Parts of `scripts/build-web-assets.ts`, `scriptedDemos.ts`, `deviation.ts`, `mesh.ts` and `physics-check.ts`, and most test bodies.
