# Known issues

Open bugs, hidden edge cases and architectural debt. The list began with a one-time audit of the code at commit `3b22fa9` (2026-12-24). Since then, reviews check only what a change adds, updates or deletes, and add what they find here.

**How to use this file.** Remove an entry in the commit that fixes it. When you remove an entry, search the whole repo for its number. Code comments point to D1, D6, E2, E3 and E26, and `src/sim/README.md` links to several entries. Do not report an entry again as new. `E` is an edge case and `D` is architectural debt. Unless an entry says otherwise, it was reproduced or confirmed by a second reviewer who tried to disprove it.

| When to fix | Entries |
| --- | --- |
| [Before week-2 learning work](#before-week-2-learning-work) | E2, E3, E6, E30, E33, D1, D14 |
| [Before the first deploy](#before-the-first-deploy) | E10, E11, E12, E13, D4 |
| [When that code is next changed](#when-that-code-is-next-changed) | E14 to E19, E21, E22, E24 to E29, E31, E32, E34, D5, D6, D7, D11 to D13, D15 to D17 |

Work that is missing rather than broken is under [Not built or still open from week 1](#not-built-or-still-open-from-week-1).

## Before week-2 learning work

E2, E3 and D1 belong together: they are what is left of the varied-block-start work. `src/sim` can already start the block anywhere in the reach region that is at least 3 cm from the target centre (`checkBlockStart` in `src/sim/control.ts`). The app still uses only the default start, (0.21, 0). Fix D14 before the app offers other starts. The two scripted sample files and the 2,500-sample training belong to the frozen self-check, so new demo data needs new files. That workload stops with an error if the two files together grow past 2,500 ticks (today 2,332).

### E2. Grasping is less reliable towards the sides (high)
- **Where:** `WRIST_ROLL_FIXED` in `src/sim/ik.ts`, used in `src/sim/prototype.ts`.
- **Trigger:** a block start 25 degrees or more to the side of the arm, with a few millimetres of aim error. Scripted demos and rollouts can start the block there now. The app cannot, because it uses only the default start.
- **Effect:** the jaws turn with the arm but the block does not, so they meet it at an angle. The heatmap would show failures that the player's demos did not cause.
- **Evidence from the audit:** scripted pick-and-place from 1,000 random starts per setup (three random seeds), with up to 5 mm of aim error on each axis. This is a Node script, not human demos.

| Setup | Placed, arm turned under 25 degrees | Placed, 25 degrees or more |
| --- | --- | --- |
| As built | 582 of 601 (97%) | 284 of 399 (71%) |
| Wrist turned with the arm | 600 of 601 | 378 of 399 (95%) |
| Block turned to face the arm | 601 of 601 | 399 of 399 |

- **Evidence from the built code (2026-12-24):** scripted pick-and-place succeeded from 933 of 1,000 allowed starts (93.3%, 95% interval 91.6 to 94.7).
  - Below 25 degrees: 596 of 596. At 25 degrees or more: 337 of 404 (83.4%). In that second group the side with y below 0 did worse: 161 of 215, against 176 of 189.
  - Of the 67 failures, 42 dropped the block, 19 never lifted it, and 6 lifted it without dropping it but did not succeed.
  - Method: starts uniform over the allowed area (seed 20261224), plan seeds 1 to 1000, family "same", 3 mm aim noise, block not turned. The angle is measured around the pan axis at x = 0.0388, y = 0. Success means the demo ended with `endReason` "success".
  - This is a measurement, not a gate, and the script is not in the repo. The audit table used up to 5 mm of aim error, so the two are not directly comparable.
- **Proposed fix:** start the block turned to face the arm. The angle follows from the start position, so the policy state and the demo file need no new field. At the default start the angle is zero, so existing hashes should not change. Compute the rotation from the rounded start (`checkBlockStart` returns it) with square roots only, because `src/sim` may not use `Math.atan2`, `sin` or `cos`. This changes a design decision ("the block starts unrotated"), so it needs the founder's approval.

### E3. A demo can succeed without a grasp (medium)
- **Where:** `successNow` in `src/sim/rollout.ts`; its radius `SUCCESS_RADIUS` is in `src/sim/control.ts`.
- **Done:** a block start closer than 3 cm to the target centre is refused, so a block that nobody has touched no longer counts as success.
- **Still open:** success needs neither a lift nor a close command. A block that is pushed onto the target counts.
- **Trigger:** missed grasps that push the block, or open jaws that knock it (E26). Repeated missed grasps can already do this in today's app, from the default start. That is not new: the code at `c128b08` does the same.
- **Effect:** the demo ends as a success and is kept as training data, although it shows no pick-and-place. A heatmap using the same rule would show false successes.
- **Evidence:** scripts that drive the real session in Node. They are not in the repo. They looked for this failure, so none of the counts is a rate for real players.
  - One missed grasp near the target. The block starts at (0.24999, 0.04). Closing 6 mm beyond the block centre in x (+6 mm) and reopening pushes it 29.3 mm, onto the target. It is never lifted (highest z 0.0655).
  - Starting further away is not a safe substitute for the rule. A directed search found single missed grasps that do this from up to 6.79 cm from the target, and that is not a proven maximum.
  - Five missed grasps in a row from the default start. Each closes beside the block, at (15, -15), (15, -10), (10, -5), (15, -10) and (10, -15) mm from where the block is at that moment. The demo ends in success with a highest block z of 0.0666, at tick 816 in the reviewers' run. The tick depends on the waiting time between grasps. The code at `c128b08` gave the same final hash.
  - One missed grasp from the default start did not do it: 0 of 4,133 runs by one reviewer, and 0 of 121 in another reviewer's test.
  - No close command at all: 19 of 500 runs with random fast cursor motion, from starts 3.02 cm from the target, ended in success.
- **Fix:** require one completed grasp before success can count (planned for week 2, not built). That covers every case above.

### E6. Moving the mouse to "Finish demo" records a swing to the far corner (medium)
- **Where:** `setCursorTarget` in `src/sim/session.ts`.
- **Trigger:** during a recording, move the pointer from the table to the Finish button above the scene.
- **Effect:** the arm runs at full speed to the corner (0.16, 0.14) and those moves become training data. Demos that succeed end by themselves and are not affected. The same problem at the start of a demo is already fixed.
- **Fix (needs design):** ignoring far cursor positions is not enough. In a simulation it cut the swing only from 21 to 19 cm, because the arm still follows the pointer to the edge. Let the player finish from the keyboard without leaving the scene, and hold the arm where it is once the cursor is far outside the region. Two tests in `steeringGate.test.ts` and the steering-gate text in `src/sim/README.md` require today's clamping and must change too.

### E30. The policy still misses most gripper changes on cleaned demos (medium)
- **Where:** `trainOnDemos` in `src/sim/training.ts` with `DEFAULT_TRAIN_CONFIG` from `src/core/train.ts`. This is what `npm run train:demos` runs.
- **Trigger:** training on the scripted sample demos with the default settings: 100 epochs, learning rate 0.002, batch 64.
- **Effect:** the policy gives the wrong gripper command at most of the ticks where the recorded command changes. The average hides this: the overall gripper error is only 1.4% to 3.5% per run. Read the errors at closes and opens in the fit report, not the overall share.
- **Evidence (2026-12-25):** 15 runs, seeds 1 to 5 on each of three training sets. 168 of 200 gripper changes are wrong, and no run gets all of its changes right. The 200 are the same 20 recorded changes, each scored in 10 runs.

| Training set | Samples | Weight updates | Gripper changes wrong, 5 seeds together |
| --- | ---: | ---: | ---: |
| `sample-same` | 287 | 500 | 42 of 50 |
| `sample-3left2right` | 551 | 900 | 50 of 50 |
| both files | 838 | 1,400 | 76 of 100 |

Each run on its own. The motion error is a fraction of the largest step, 5 mm.

| Training set | Seed | Closes wrong | Opens wrong | Wrong elsewhere | Motion error, moving samples | Motion error, all samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `sample-same` | 1 | 5 of 5 | 5 of 5 | 0 of 277 | 0.1153 | 0.1201 |
| `sample-same` | 2 | 2 of 5 | 5 of 5 | 2 of 277 | 0.1265 | 0.1311 |
| `sample-same` | 3 | 3 of 5 | 4 of 5 | 1 of 277 | 0.1165 | 0.1202 |
| `sample-same` | 4 | 5 of 5 | 5 of 5 | 0 of 277 | 0.1202 | 0.1239 |
| `sample-same` | 5 | 4 of 5 | 4 of 5 | 1 of 277 | 0.1139 | 0.1174 |
| `sample-3left2right` | 1 | 5 of 5 | 5 of 5 | 0 of 541 | 0.0970 | 0.0988 |
| `sample-3left2right` | 2 | 5 of 5 | 5 of 5 | 0 of 541 | 0.0924 | 0.0935 |
| `sample-3left2right` | 3 | 5 of 5 | 5 of 5 | 0 of 541 | 0.0880 | 0.0895 |
| `sample-3left2right` | 4 | 5 of 5 | 5 of 5 | 0 of 541 | 0.0841 | 0.0853 |
| `sample-3left2right` | 5 | 5 of 5 | 5 of 5 | 0 of 541 | 0.0886 | 0.0900 |
| both files | 1 | 10 of 10 | 6 of 10 | 0 of 818 | 0.1123 | 0.1149 |
| both files | 2 | 5 of 10 | 5 of 10 | 2 of 818 | 0.1109 | 0.1129 |
| both files | 3 | 10 of 10 | 4 of 10 | 2 of 818 | 0.1065 | 0.1081 |
| both files | 4 | 10 of 10 | 10 of 10 | 0 of 818 | 0.1116 | 0.1129 |
| both files | 5 | 10 of 10 | 6 of 10 | 0 of 818 | 0.1216 | 0.1229 |

- **Limits of this evidence:**
  - The fit is measured on the training samples. No policy from these runs has been run on the task, so this says nothing about task success.
  - These runs used the default 100 epochs, which are only 500 to 1,400 weight updates here. The settings were measured on about 2,500 raw samples, where 100 epochs are 4,000 updates. Longer training was tested afterwards; see below.
  - Nothing was trained on the founder's two files. With the same settings they would get 1,500 updates (902 samples) and 600 (353), by the formula ceil(samples / 64) x 100.
  - The cleaned data has no "stand still" samples, so the policy never learns to hold its position, for example after a release. How it behaves there is untested.
  - The frozen self-check training, on 2,500 raw, padded samples with seed 11, is also wrong at every gripper change (22 of 22) and at 0 of the other 2,478 samples. Do not compare the two directly: the seed, the number of samples and the number of updates all differ.
- **Longer training helps (tested 2026-12-25).** Only the number of epochs was changed; all other settings, seeds 1 to 5 and the cleaning stayed the same. Gripper changes wrong, 5 seeds together:

| Training set | Default (100 epochs) | About 4,000 updates | About 8,000 | About 16,000 | Seeds with every change right at 8,000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| first demo of `sample-same` (53 samples) | 10 of 10 | 0 of 10 | 0 of 10 | 0 of 10 | 5 of 5 |
| `sample-same` | 42 of 50 | 3 of 50 | 0 of 50 | 0 of 50 | 5 of 5 |
| `sample-3left2right` | 50 of 50 | 22 of 50 | 10 of 50 | 4 of 50 | 0 of 5 |
| both files | 76 of 100 | 33 of 100 | 13 of 100 | 12 of 100 | 0 of 5 |

  - With one demo, 1,000 updates were already enough in all 5 seeds. So the network can learn a gripper change with this loss and this cleaning.
  - The cleaning is needed too. The same 10 demos uncleaned, without padding and without normalizer floors, were wrong at all 20 changes in all 5 seeds, at 4,000, 8,000 and 16,000 updates. Adding the floors (seeds 1 to 3) did not change this.
  - Demos with mixed routes are harder. In `sample-3left2right` no seed got every change right at 8,000 updates, and 2 of 5 did at 16,000. The counts for both files change by several from one epoch to the next, so small differences in the table mean little.
  - It is not only memory of the training samples. Trained on four demos of `sample-same` for about 8,000 updates, the policy was right at 25 of 30 changes of the demo left out (3 seeds). In all 5 misses it gave no close or open command up to and including that change. The five demos are scripted and much alike, so this is a mild test. In 11 of the 25 the command came 0.4 to 5.0 mm too early. The motion error on the left-out demo rose from 0.19 at 100 epochs to 0.25 at 2,000 (5 seeds).
  - The cost is time. In Node on the i7-11800H laptop, 1,600 epochs on `sample-same` (8,000 updates) took 6.3 to 6.6 s, over the 5 s budget. 800 epochs (4,000 updates) took 3.0 to 3.3 s.
- **The 10 mm normalizer floor on `ee_z` is a large part of the cause (tested 2026-12-25).** After cleaning, `ee_z` spreads only 0.2 to 0.8 mm, so the floor shrinks it to under 0.1 units and the network hardly sees it. Changing only that floor, with the default 100 epochs, gave these wrong gripper changes (5 seeds together):

| `ee_z` floor | `sample-same` | `sample-3left2right` | both files | All |
| --- | ---: | ---: | ---: | ---: |
| 10 mm (today) | 42 of 50 | 50 of 50 | 76 of 100 | 168 of 200 |
| 3 mm | 32 of 50 | 50 of 50 | 64 of 100 | 146 of 200 |
| 1 mm | 11 of 50 | 46 of 50 | 36 of 100 | 93 of 200 |
| none | 0 of 50 | 37 of 50 | 24 of 100 | 61 of 200 |

  - Removing every floor gave the same result as removing this one. Without floors, about 8,000 updates left 0 of 50, 2 of 50 and 6 of 100 wrong.
  - Do not just remove it. The floor protects rollouts, where the height can leave the narrow range of the demos (up to 6.4 units without a floor on the recorded ticks). No rollout was run, so its effect there is unknown.
  - The small height differences may be a cue that the arm has settled before a scripted click. Whether a person's clicks have the same cue is not known.
- **A higher learning rate also helps.** With the floors, 100 epochs and 0.01 instead of 0.002, 14 of 50 were wrong on `sample-same` and 29 of 100 on both files.
- The scripts of these tests are not in the repo. No rollout was run and nothing was trained on the founder's files.
- **Fix:** open; the settings are unchanged. The candidates are a smaller `ee_z` floor, longer training and a higher learning rate. The first and the last add no training time. Test each with rollouts before choosing. Other options are listed in the design doc.

### E33. The fit report shows 0 wrong when the data has no gripper change (low)
- **Where:** `measureFit` in `src/sim/training.ts`, the `gripper` part of `FitReport`.
- **Trigger:** demos without a close or an open, and a check that reads only the number of wrong changes.
- **Effect:** `wrong` is 0 and only the share says "none". A check for `wrong === 0` alone would pass although nothing was tested.
- **Evidence:** a demo with one sample gives count 0, wrong 0 and share "none".
- **Fix:** the coming learning gate must also require a count above 0, for closes and for opens.

### D1. Demos from other starts import but do not replay (medium)
- **Where:** `replayDemo` in `src/sim/demo.ts` and the code that reads demos; `undoDemo` in `src/sim/session.ts`; `src/web/worker.ts`.
- **Trigger:** a demo whose first state row has the block anywhere but the default start (0.21, 0). Scripts can make one. The app cannot record one, but it can import one.
- **Effect:** code that reads demos treats such a demo in different ways.
  - `importDemos`, `demosToDataset` and `cleanDemos` accept it.
  - `replayDemo` throws a clear error, before it touches the scene.
  - `scripts/route-shapes.ts` gives no report for a file that contains one: one line on stderr and exit code 1.
  - Self-check workload C would replay it from the default start and report `demoHashMatches` false. Its committed demos all start at the default, so this does not happen today.
- **Fix for replay:** read the start from the first state row and pass it to `scene.reset`. Demo files can stay at version 1. `demo.ts` must not import `rollout.ts`, because `rollout.ts` imports `demo.ts`. Name the `block_x` and `block_y` positions in the state row (4 and 5) once, in the same change.
- **Open decision:** whether a retry after a discard keeps its start. Today it goes back to the default.
- **Missing in the app:** there is no control or worker message for choosing a start. When one is built:
  - Answer a refused start as a normal reply. The worker treats every exception as fatal, so a refused start would stop the app.
  - Clamp slightly inside the region. A point from `clampToReachRegion` can round to just outside it and is then refused as a start. This happened to 50,953 of 101,665 points that were clamped radially (seed 7), each by under 0.7 micrometres. The script is not in the repo.

### D14. The route report flags demos only because they started in different places (medium)
- **Where:** `THRESHOLD_M` and `ENDPOINT_TOLERANCE_M` in `src/sim/divergence.ts`.
- **Trigger:** two demos that take the same route from block starts more than about 6 cm apart. It cannot happen with demos recorded in the app today, because they all use the default start.
- **Effect:** the report would call the spread-out demos that the lesson recommends inconsistent.
- **Evidence:** planned same-route pairs flagged as divergent: 0 of 381 with starts under 6 cm apart, 118 of 233 at 6 to 8 cm, and all 1,156 at 8 cm or more. A separate check with 60 recorded scripted demos (family "same", start seed 41) gave the same pattern: 0 of 498, 174 of 291, and all 981. Neither script is in the repo.
- **Fix, before the app offers varied starts:** compare only demos with nearby starts, or measure the route relative to its start. In the same change, derive the tolerance from `SUCCESS_RADIUS`; today only a comment ties the two together.

## Before the first deploy

All five are low severity.

| Entry | Problem | Fix |
| --- | --- | --- |
| **E10.** `index.html` | If the main script fails to load, the page shows enabled buttons that do nothing, and no message. | Put the disabled state and "Loading..." in the HTML, with a small inline script that reports a failed start. |
| **E11.** `scripts/check-delivery.ts` | The post-deploy check looks for missing files and size, not content. It passed with 6 of 24 files altered or emptied. | Compare each downloaded file, after undoing HTTP compression, with the same file in `dist/`. |
| **E12.** `src/web/worker.ts`, `src/sim/session.ts` | Recording continues while the window is minimized, so an idle demo is kept after 60 s. | Pause while the page is hidden. Do not keep a demo that ended at the time limit without asking. |
| **E13.** `validateTrainConfig` in `src/core/train.ts`, `trainOnDemos` in `src/sim/training.ts` | Training accepts settings that the finished policy is then refused for. A layer of 1,025 units or a learning rate of 1e300 trains completely and fails only at the end. `trainOnDemos` is a second way to reach this, for a caller that passes its own settings. Nothing reaches it yet: `npm run train:demos` can set only the seed. Share links would. | Apply the policy's limits before training, cap epochs and learning rate, and stop if the loss is not a number. |
| **D4.** `vite.config.ts`, `src/web/gzip.ts` | Scene files have fixed names, so a cached old scene can run under new code after a deploy and give different results. Reproduced with altered files, not on a real host. | Add a content hash to the scene URLs and check the files at load. |

## When that code is next changed

All twenty-six are low severity.

| Entry | Problem | Fix |
| --- | --- | --- |
| **E14.** `src/web/main.ts` | With 20 demos kept, Start demo resets the arm but does not record, and does not say why. The button still reads "Undo last demo", so a player who presses it to drop the failed try loses demo 20. | Show in the status line that the list is full. A tooltip on a disabled button does not work, because disabled buttons ignore the pointer. |
| **E15.** `src/web/main.ts`, `src/web/renderer.ts` | The picture is squashed when the layout changes, and blurry after moving to a sharper screen. Steering stays accurate. The width of the Undo button is measured only once, at load, so a later font change can make the buttons after it move. | Resize whenever the canvas changes size, and update the pixel ratio. |
| **E16.** `src/web/selfcheck/report.ts` | `selfcheck.html?sections=training,rollouts` can say PASS for wrong results. The default and goldens modes are not affected. | Use the built-in expected values when the goldens section is not requested. |
| **E17.** `src/sim/divergence.ts` | The arm freezes for 0.1 to 0.2 s on demo buttons when about 20 similar demos are kept. | Recompute the route report only when the demo list changes. |
| **E18.** `eslint.config.js` | The lint rule against clocks and random numbers misses the `globalThis.` form. No such code exists today. | Extend the rule and its tests. |
| **E19.** `bench/web/browsersFile.ts` | The privacy clean-up also rewrites fixed fields for some user or computer names, so a finished benchmark is rejected. It fails loudly. | Clean only the free-text fields, and use replacement text that the pattern cannot match again. |
| **E21.** `sampleAction` in `src/sim/session.ts` | An arrow key held while Start demo is clicked turns steering on. If the pointer then crosses the scene outside the reach region, the arm swings to the edge and the swing is recorded. | Clear held keys on reset, or let keys move the arm without turning on steering for far cursor positions. Fix together with E6. |
| **E22.** `playwright.config.ts`, `e2e/prototype.e2e.ts` | If a program holds port 4173 but does not answer, the browser tests wait instead of failing at once. The keyboard test also holds each key for a fixed time, so it can fail if the page stalls for that long (reasoned, not reproduced). | Check the port before starting. Release the key after a number of ticks. |
| **E24.** `bench/train.bench.ts` | Unknown or lost flags are ignored, so a mistyped check looks like a pass: `npm run bench -- --chek`, or `npm run bench --check` without the extra `--`. | Reject unknown flags, as `bench/sim.bench.ts` does, before CI uses `--check`. |
| **E25.** `test/train.test.ts` | The toy closed-loop test has a 60 s limit and took 11 to 14 s on 4 logical CPUs. A runner four times slower would need about 45 to 56 s (reasoned, not reproduced). | Raise the limit to 120 s when the file is next edited. |
| **E26.** Hover control in `src/sim/prototype.ts` | Fast back-and-forth cursor motion makes the hovering hand dip from z 0.10 to about 0.07, so the open jaws hit the block (its top is at z 0.08). From the default start, swings of 2 cm to each side in x, reversed every 8 ticks, moved the block about 105 mm with the gripper never closed. 5 of 84 tested patterns moved it more than 1 mm. Reproduced in Node, not with a real mouse. The code at `c128b08` does the same. | Separate work, because a controller change would change golden values. The completed-grasp rule in E3 stops the false success, but not the knock. |
| **E27.** `policyAction` in `src/sim/rollout.ts` | A policy that outputs NaN looks like an ordinary failed rollout: the arm holds still with the gripper open, and no error is raised. A heatmap of such a policy would be all red. | Check that the policy output is finite when the heatmap is built. |
| **E28.** `runRollout` in `src/sim/rollout.ts`, used with a session | A rollout on the scene of a session that is recording spoils the recording without an error. The demo is kept, but it does not replay to its hash. Nothing in `src` does this today. | Give heatmap rollouts their own scene. |
| **E29.** `planScriptedDemo` in `src/sim/scriptedDemos.ts`, families "left" and "right" | From random allowed starts, about three in four plans leave the reach region: 221 of 300 left and 228 of 300 right, by up to 50.9 mm (seed 20261224; the script is not in the repo). The points outside are clamped, so the driven path is not the planned one. From the default start it was 0. | Check `plan.outsideRegion` before using these families as varied-start data. |
| **E31.** `refuseRepeatedDemos` in `scripts/train-demos.ts` | The check for repeated demos compares whole demos by content. Two separate recordings in which nobody moved are identical if they have the same length, for example two demos left untouched until the 3,000-tick limit (E12), so the second file is refused. The error is loud and no data is lost. The other way round, a hand-edited copy in which only `finalStateHash` or `endReason` differs is accepted and trained on twice. With `sample-same` that kept 574 samples and gave 10 of 20 changes wrong instead of 10 of 10. No normal way to make such a file is known. | Compare only actions and states, and skip demos that leave no training sample. This rule gave the right answer in all five cases tried in a scratch copy. Add tests for both cases with it. |
| **E32.** `--seed` in `scripts/train-demos.ts`, `src/core/rng.ts` | Only the low 32 bits of a seed count. Seeds 1 and 4294967297 train the same policy, and so do -1 and 4294967295, but the report shows different seeds. The script header says that seeds repeat. | Limit seeds to 0 to 4294967295 wherever a user can enter one, before share links carry seeds. Do not change `Rng`: golden values depend on it. |
| **E34.** `CleanCounts` in `src/sim/training.ts`, output of `scripts/train-demos.ts` | A demo that leaves no samples is not mentioned, so a report on five demos can really cover four. An untouched 3,000-tick demo next to a real one shows only as a higher idle total (3,051 idle ticks with the first demo of `sample-same`). | Report the kept samples per demo when the training screen is built. |
| **D5.** `src/sim/demo.ts` | Demos with injected noise have no place for both the intended action and the applied motion. | When noise is built, store a seed and amplitude per demo. This needs a new file version. |
| **D6.** `src/web/selfcheck/goldens.ts` | The shipped self-check page imports `test/fixtures/planarTask.ts`. | Move the file into `src/core`, update its importers and the path in `test/web/mathFunctions.test.ts`, and stop `src` from importing `test`. |
| **D7.** `undo` in `src/web/worker.ts`, `src/web/main.ts` | One command means both "discard" and "remove the last demo", and the worker decides which when it arrives. If the recording ends just before the click, or before the command arrives, the press removes the last kept demo instead, usually the one that just ended. The page ignores repeated presses after a discard. A double-click that begins just after a demo ended by itself still removes two demos. | Add a separate `discard` command that carries the number of kept demos the page showed. Do it when the learning work next changes the worker. |
| **D11.** `bench/sim.bench.ts`, `bench/web-size.ts`, `scripts/build-web-assets.ts`, `test/sim/webAssetsSource.test.ts` | The rule for size on the wire is written in several places. Some still state as fact that GitHub Pages serves `.gz` files as they are, which has not been measured: the `wireEncoding` label, the generated `assets/so101_web/SOURCE.md` and a test comment. Byte counts are not affected. | Share one rule. Correct the text when the results and assets are next regenerated, or after the first deploy settles it. |
| **D12.** `.vite/manifest.json` in the build | The order of two entries varies between builds of the same commit: of 6 clean builds of `f5005a3`, 4 gave one hash and 2 another. The content is otherwise the same. | Compare builds without that file, or with its keys sorted. |
| **D13.** `src/web/selfcheck/main.ts`, `test/sim/prototype/divergenceRetry.test.ts` | Text calls the scripted sample demos "recorded demos", which can be read as recorded by a person. The page text is shipped, so changing it changes the build. | Say "scripted sample demos" when the page is next changed. |
| **D15.** `classifyDemos` in `src/sim/training.ts`, sequence constants in `src/sim/control.ts` | Cleaning replays today's constants on old demo files, and the file does not store them. The `gripper_closed` check catches a change in when the jaws switch, but not in when the sequence ends. With `ACTUATE_TICKS` at 25 instead of 15 in a scratch copy there was no error, and the founder's files kept 884 and 303 samples instead of 902 and 353. The counts pinned in the tests protect the committed files, not files that users exported. | Raise `DEMO_FILE_VERSION` whenever a sequence constant changes, or store the constants in the file. |
| **D16.** `scripts/train-demos.ts`, `scripts/divergence.ts`, `scripts/route-shapes.ts` | The code that checks, reads and reports on a demo file exists three times. All three print a stack trace if the program reading their output closes early (EPIPE). `train-demos` also refuses a file with a byte-order mark, which the browser import accepts, and the error does not show the cause. | Use one shared helper in `scripts/` that handles both. |
| **D17.** `trainOnDemos` in `src/sim/training.ts` | Training time has no upper limit. The 5 s budget was measured at 2,500 samples. A file with 20 demos of 3,000 ticks each kept 32,720 samples. One epoch took 449 ms and 610 ms in two measurements, so 100 epochs would take about 45 to 61 s (calculated, not run). | Decide on a limit or a warning before the Train button is built. |

## Not built or still open from week 1

These are not bugs. Each entry says what is open, who can close it and where it is tracked.

1. **Learning-design acceptance test: NOT built.** It does not run anywhere, in CI or locally.
   - It would check three outcomes: five clustered demos succeed near the cluster and fail far from it, five spread-out demos do clearly better, and ten demos with injected noise do best.
   - Scripted demos and rollouts can already start the block in other places. The test still needs replay of such demos, so that they can be checked against their hashes ([D1](#d1-demos-from-other-starts-import-but-do-not-replay-medium)). It also needs a policy that does the task reliably, and noise support in recorded demos ([D5](#when-that-code-is-next-changed)).
   - A test or gate that draws starts from the 3 cm circle around the default start must draw only allowed ones. Only 91.6% of that circle is allowed; (0.18, 0), for example, is refused.
   - No policy does the task reliably yet. The self-check's policy, trained for a speed test on raw scripted demos, lifted the block in 0 of 20 rollouts. They were identical, because every self-check rollout uses the default start. A rough probe during the audit, with starts set by hand and code that is not in the repo, succeeded on at most 12 of 36 starts: 4 to 7 with the old default settings (30 epochs, learning rate 0.001) and 9 to 12 with the settings that are now the default (100 epochs, 0.002). In the same probe, holding the state numbers that barely vary constant did not raise success. Its training data is not recorded here, so do not apply these numbers to cleaned demos. The effect of the normalizer floors on success has not been measured. Policies trained on cleaned demos have not been run on the task; their fit is in [E30](#e30-the-policy-still-misses-most-gripper-changes-on-cleaned-demos-medium).
   - In the toy task noise did not help, so the third outcome may prove wrong.
   - Closed by: the week-2 learning work. See [the toy results](../README.md#what-the-toy-task-showed).
2. **CI speed calibration.** The training and physics times in CI are report-only until the speed of the shared runners is known. The physics time uses an idle arm. The full rollout workload with grasps is timed by the self-check page and `npm run bench:browsers`; no CI job records or checks a time for it, so time it on the runners before switching on a speed gate.
   - Closed by: a developer, from CI run times. Tracked in [Follow-ups of the physics report](spike/task1-mujoco.md#follow-ups).
3. **arm64.** The web model's golden hashes, the byte identity of the generated assets and the exact zlib sizes have only been checked on x64. No browser has been tested on an ARM processor.
   - Closed by: anyone with an arm64 machine or runner. Tracked in [Open follow-ups of the mesh report](spike/mesh-simplification.md#open-follow-ups).

The checks that only a person can do (a second self-check run in a visible window, a mid-range laptop and real Safari) are listed under "Still open" in [the browser-engine results](../README.md#spike-results-browser-engines-task-4). Booking the week-2 testers (five non-experts and one instructor) is also still open.

## Known before the audit

- **Cursor clamp rounding.** `clampToReachRegion` can land just outside the region. It is kept as an `it.fails` test. Such a point is now refused as a block start; see [D1](#d1-demos-from-other-starts-import-but-do-not-replay-medium).
- **Toy task.** One training seed in five fails.
- **Unexplained CI failure.** `web-e2e` failed once on `f5ba002`. Two fragile waits in the browser tests were fixed afterwards; a link to that failure is unproven.
- **`bench:browsers`.** It can hang, a crash can hide a mismatch, and its validator accepts reduced workloads.
- **CI actions** are not pinned to commit SHAs.

## What the audit did not cover

- The operating system's own double-clicks and key repeat; the tests imitate both.
- Real Safari, macOS keyboards, touch, screen readers and slow laptops.
- A real deploy, including how long the host caches files.
- Whether a trained policy reliably succeeds from varied block starts (only a rough probe was run; see item 1 of [Not built or still open from week 1](#not-built-or-still-open-from-week-1)).
- Parts of `scripts/build-web-assets.ts`, `scriptedDemos.ts`, `deviation.ts`, `mesh.ts` and `physics-check.ts`, and most test bodies.
