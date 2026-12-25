# Spike task 4: browser engines

Does the simulation and training code give the same results in every browser engine, and is it fast enough there? This spike ran it in Chromium, Firefox and WebKit. It answers part of the browser questions left open by tasks 1 to 3; [Not measured](#not-measured) lists what is still open.

## Answers

| Question | Answer |
| --- | --- |
| Q1 Same results in every engine? | **Yes.** All 32 reference values match bit for bit, inside a Web Worker, in all three engines on this Windows x64 laptop, and in [CI](#ci) on x64 Linux and an Intel Mac (WebKit only). |
| Q2 Fast enough in a worker? | **Yes on this laptop, which is fast.** Training: slowest p95 4.60 s against 5 s (Firefox). 20 rollouts: slowest p95 1.54 s against 10 s (Firefox, 1 worker). These are headless runs; one run in a normal Edge window had a faster rollout median, 1.24 s, but a slower worst run, 2.03 s. |
| Q3 Load, memory, gzip? | Median load to Ready 0.57 to 0.94 s on localhost. WASM memory 61,669,376 B per worker. All three engines decode gzip correctly. |
| Q4 60 fps? | **One of two required runs meets it.** On 2026-12-24 the founder's run in a normal Edge window gave a 6.1 ms median. A second run must agree before this is a verdict. |
| Q5 Does the simplified arm look right? | **Yes.** The founder compared the [images](#q5-how-the-simplified-arm-looks) and says the simplified arm looks correct. |

- **Playwright's WebKit is not Safari.** Its results suggest what Safari may do; they do not replace a Safari test.
- **This laptop is not the mid-range laptop the budgets name.** 'Inside budget' holds for this laptop only.

## Setup

| Item | Value |
| --- | --- |
| Data | [browsers.json](../../bench/results/browsers.json), written by `npm run bench:browsers` |
| Run | 2026-12-24T04:35Z, on commit `24b8cfc` with `dirty: true`: recorded before this work was committed |
| Machine | Windows 11, Intel i7-11800H, 16 logical CPUs, Node 22.17.1 |
| Browsers | Playwright 1.66.1 builds, all headless: Chromium 161.0.8219.4, Firefox 162.0.1, WebKit 27.2 |
| Page | [selfcheck.html](../../selfcheck.html), production build, served on localhost |

- **Samples:** every timing has n = 5. For training and rollouts, one warm-up run comes first and is excluded.
- **p95:** with n = 5, the p95 is the slowest sample.
- **Core count:** WebKit reports 8 logical cores where the other two report 16 (`env.hardwareConcurrency`).

What the page does in each section is described in [src/web/README.md](../../src/web/README.md#self-check-page-selfcheckhtml-selfcheck).

## Q1: determinism

**Answer.** Yes. Each engine reproduces all 32 values bit for bit inside a Web Worker.

| Reference value | Count | Chromium | Firefox | WebKit (not Safari) |
| --- | ---: | --- | --- | --- |
| `detExp` bit patterns | 10 | match | match | match |
| Toy training data `1b0700036b1e2ba1` and weights `f4248fb528d709b3` | 2 | match | match | match |
| Spike scene after loading `5ead5bac00f8a5a2` and after 1,000 steps `d6c4008b2c70fca5` | 2 | match | match | match |
| Prototype scene at tick 0 `1808baf5708e8723` | 1 | match | match | match |
| `finalStateHash` of every demo in the three demo files the self-check replays (not the 2026-12-24 founder file) | 15 | match | match | match |
| New: weights after 100 epochs on 2,500 demo samples `868d2a40951bbee2` | 1 | match | match | match |
| New: final states of 20 policy rollouts, combined `fb7ee9fdc84dd547` | 1 | match | match | match |

Source: `browsers.json` `engines[].report.goldens`.

- **The two new values** were recorded in Node. They extend the check to full training and to the policy driving the arm.
- **Nothing was adjusted to get a match.** No existing reference value was edited, and no code in `src/core` or `src/sim` changed.
- **Why it holds:** `src/core` and `src/sim` use only Math functions with an exactly defined result (`abs`, `min`, `max`, `floor`, `ceil`, `round`, `trunc`, `sign`, `imul`, `fround`, `clz32`, `sqrt`) and no `**`. `mujoco.wasm` imports no Math function, and task 1 found no relaxed-SIMD instructions in it. [mathFunctions.test.ts](../../test/web/mathFunctions.test.ts) checks the two claims about Math functions.

## Q2: speed in a worker

**Answer.** Every engine is inside both budgets on this laptop, at the median and at the p95. The tightest margin is Firefox training: p95 4.60 s against 5 s. A laptop only about 9% slower would miss that one, so a mid-range laptop may well miss the training budget. That p95 is one slow run; the other four took 4.13 to 4.19 s.

**Training.** Network 9-64-64-3, 2,500 samples x 100 epochs, batch 64, learning rate 2e-3, seed 11. Budget 5 s.

| Engine | Min | Median | p95 |
| --- | ---: | ---: | ---: |
| Chromium | 3.16 s | 3.28 s | 3.38 s |
| Firefox | 4.13 s | 4.17 s | 4.60 s |
| WebKit (not Safari) | 2.82 s | 2.93 s | 3.09 s |

Source: `browsers.json` `engines[].report.training`.

**Rollouts.** One batch is 20 rollouts x 500 ticks, which is 20 x 10 s of simulated time. Budget 10 s per batch. Each cell is min / median / p95.

| Engine | P, 1 worker | C, 1 worker | P, 4 workers | C, 4 workers |
| --- | --- | --- | --- | --- |
| Chromium | 0.81 / 0.83 / 0.86 s | 1.18 / 1.30 / 1.32 s | 243 / 260 / 272 ms | 393 / 405 / 418 ms |
| Firefox | 0.99 / 1.01 / 1.10 s | 1.45 / 1.50 / 1.54 s | 338 / 349 / 392 ms | 447 / 479 / 544 ms |
| WebKit (not Safari) | 0.87 / 0.91 / 0.95 s | 1.29 / 1.34 / 1.35 s | 267 / 301 / 423 ms | 418 / 442 / 495 ms |

Source: `browsers.json` `engines[].report.rollouts`.

**The 10 s verdict rests on C**, which is slower in every engine. The notes inside `browsers.json` do not say this.

- **P, the trained policy, measures cost only.** Its 20 rollouts are identical, because they all use the same block start. (Update 2026-12-24: when this was measured, the scene accepted only that start. It now accepts others, and the self-check keeps the default start on purpose, so its results stay comparable.) P never closes the gripper and never runs an automatic sequence: the arm moves above the block and hovers. It lifted the block in 0 of 20 rollouts. P covers policy inference, IK and physics without a grasp.
- **C, the scripted demos, carries the grasp cost.** It replays the 10 scripted demos twice each, with their automatic sequences. The policy runs every tick and its output is discarded. C lifted the block in 20 of 20 rollouts, and every demo reached its `finalStateHash` at its last tick.
- **No claim about learning.** Neither workload says how well the policy learns the task.
- **Splitting the work is safe.** 1 and 4 workers give the same combined hash: P `fb7ee9fdc84dd547`, C `061793bd85466b27`. Four workers make C about 3 times faster, which is the fallback for slower machines.
- **Worker start-up is not in the table.** With 1 worker, starting it, loading MuJoCo and compiling the scene add up to 229 ms (Chromium), 304 ms (Firefox) and 397 ms (WebKit). With 4 workers started together, the slowest adds up to 351, 531 and 740 ms. This is one sample per engine (`rollouts.data.runs[].setup`).
- **No profile was taken.** The bench profiles only an engine that misses the rollout budget.

**A normal browser window.** The founder's run in Edge 159 on this laptop ([report](../../bench/results/selfcheck-i7-11800H-edge-1.json), one run of the page on 2026-12-24) stayed inside both budgets. All 32 reference values matched.
- **Training:** median 2.97 s, slowest of 5 runs 3.03 s.
- **20 rollouts, workload C, 1 worker:** median 1.24 s, slowest of 5 runs 2.03 s. That slowest run is above every headless one. The last two runs were the slowest; the cause is not known.
- **With 4 workers:** 354 ms median, 373 ms slowest.

## Q3: load, memory and gzip

**Answer.** The page is ready in under 1 s at the median in every engine. These loads are **localhost, cold cache, no network**, so a real visitor also waits for the [download](#delivery-size).

| Measure | Chromium | Firefox | WebKit (not Safari) |
| --- | --- | --- | --- |
| Load to Ready, median / p95 | 0.57 / 0.63 s | 0.94 / 1.53 s | 0.67 / 0.75 s |
| Scene compile in the same loads, median / p95 | 163 / 166 ms | 180 / 317 ms | 180 / 184 ms |
| Peak WASM memory per worker | 61,669,376 B | 61,669,376 B | 61,669,376 B |
| Gzip fixture, 285 B to 1,550 B | correct | correct | correct |

Source: `browsers.json` `engines[].loadToReady`, `engines[].report.load`, `engines[].report.gzip` and `rollouts.data.runs[].setup[].wasmHeapBytes`.

- **Firefox's p95** is its first load, which was much slower than the other four.
- **Memory is per worker**, so 4 workers use four times as much. The value is the same after scene load and after all rollouts. WASM memory never shrinks, so this is the peak.
- **Only the fixture proves gzip decoding.** The preview server's 17 `.gz` scene files reach the page already inflated by the browser, so the page's own decoder does not run on them.

## Q4: frame rate

**Answer.** There is no 60 fps verdict yet. One run in a normal, visible window meets the limits, and the rule below asks for two that agree. The runs in the table below were headless and automated, and none may be read as a verdict.

| Run | Median / p95 interval | Over 25 ms | Frames | Canvas | Stored label |
| --- | --- | ---: | ---: | --- | --- |
| Chromium, default | 16.8 / 33.4 ms | 48.8% | 242 | 863 x 606 px | software rendering: not a 60 fps verdict |
| Chromium, GPU flags | 6.1 / 6.2 ms | 0% | 990 | 863 x 606 px | automated run on a GPU: not a 60 fps verdict |
| Firefox, default | 6.1 / 6.1 ms | 0% | 991 | 863 x 605 px | automated run on a GPU: not a 60 fps verdict |
| WebKit (not Safari), default | 15 / 17 ms | 0% | 504 | 863 x 602 px | renderer hidden by the browser: not a 60 fps verdict |

| Run | WebGL renderer string | What it proves |
| --- | --- | --- |
| Chromium, default | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)` | Software rendering |
| Chromium, GPU flags | `ANGLE (Intel, Intel(R) UHD Graphics (0x00009A60) Direct3D11 vs_5_0 ps_5_0, D3D11)` | A real GPU: this laptop's integrated Intel one (it also has an NVIDIA RTX 3050 Ti) |
| Firefox, default | `ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_5_0 ps_5_0), or similar` | Little: Firefox reports a bucketed name |
| WebKit, default | `Apple GPU` | Nothing: WebKit says this on every system |

Source: `browsers.json` `engines[].report.frames` and `gpuFrames`. Only summary statistics of the intervals are stored. Intervals of 6.1 ms match this laptop's 165 Hz screen.

- **Informal visible runs, not in `browsers.json`:** on 2026-12-24 the page ran in a visible browser pane inside a desktop app, on the Intel GPU with the same 863 x 606 px canvas. Three of four frame tests gave a median of 6.1 ms and no interval over 25 ms. The first, just after the pane opened, gave 30.5 ms with 92% over 25 ms. It did not happen again and its cause is unknown, so do not trust a single run.
- **Normal visible window, first run:** on 2026-12-24 the founder ran the full self-check in Edge 159 on this laptop. The report is [selfcheck-i7-11800H-edge-1.json](../../bench/results/selfcheck-i7-11800H-edge-1.json). The renderer is the Intel GPU, the canvas 1294 x 909 px. The median was 6.1 ms and the p95 6.2 ms; 1 interval of 961 was over 25 ms (133 ms). The page's label is 'meets 60 fps'. Whether the laptop was on mains or battery was not noted.
- **The rule for a verdict:** at least two runs that agree, in a normal, visible, non-automated browser window. Each needs a renderer string that names a GPU, a median of at most 16.8 ms and at most 5% of intervals over 25 ms. The informal runs above do not count: they ran in an app's browser pane, no report was kept, and one of the four missed the limits.
- **It applies to the canvas size in the report.** The real page in a large window draws more pixels, so it can be slower.

## Q5: how the simplified arm looks

**Verdict, 2026-12-24:** yes. The founder compared the images and answered that the arm on the right looks correct.

Original arm on the left, simplified web arm on the right, in the same pose, camera and light.

![The page's own camera](images/arm-page-camera.png)
![From the front](images/arm-front.png)
![From the far side of the table](images/arm-far-side.png)
![From behind the base](images/arm-behind.png)
![Close to the gripper](images/arm-gripper.png)

Close-ups of two possible folded faces, seen from 25 mm. A folded face is a small triangle that simplification may have flipped.

![Possible folded face on the base](images/arm-fold-1.png)
![Possible folded face on the motor holder](images/arm-fold-2.png)

- **Folded faces:** 20 of the web arm's 23,514 simplified faces, 12.47 mm² in total. This is a heuristic that compares face directions with the original, although the image captions state it as fact.
- **Faint colour bands** appear in both panels because the image script rounds colours. They are not a fault of the web arm.
- **To regenerate:** `npm run compare:arm` redraws the 7 images (412,074 B) and prints the face count. Source: [compare-arm.ts](../../scripts/compare-arm.ts).

## Delivery size

**Answer.** At commit `f548c5b` the first load was 2,329,664 B in 24 files, against a budget of 5,000,000 B. The self-check page adds none of its own files to it.

- **Update 2026-12-24:** at commit `f5005a3` the first load is 2,330,012 B in 24 files, 348 B more and still inside the budget. It was measured the same way.
- **Source:** the `f548c5b` figure comes from running `npm run build` and then `size:web` with `--check --out <file>`, not from a committed JSON file. The committed [web-size.json](../../bench/results/web-size.json) dates from task 2 and says 2,329,401 B, which is 263 B less. The first load has one file more than in task 2: a small Vite helper that both pages share.
- **Checking a real host:** `npm run check:delivery -- <url>` requests each first-load file from a site and counts the bytes really sent. Run `npm run build` first. It exits 1 if the total is over budget or a file is missing, and 2 for bad arguments ([check-delivery.ts](../../scripts/check-delivery.ts)).
- **Not yet used on the live site.** It has been run against local servers only. A host that does not gzip `mujoco.wasm` goes over budget.

## CI

**Answer.** The `browser-determinism` job **passed** on its first run on GitHub (`f5ba002`) and again on `f548c5b`: all 32 values match in Chromium, Firefox and WebKit on x64 Linux, and in WebKit on an Intel Mac.

- **What it covers:** the 32 values and the gzip check, with no timings. It runs Chromium, Firefox and WebKit on `ubuntu-latest`, and WebKit on `macos-15-intel` ([ci.yml](../../.github/workflows/ci.yml)).
- **Open: one unexplained failure in another job.** `web-e2e`, the Chromium end-to-end tests, failed on `f5ba002` and passed on `f548c5b`, which changed only the test reporter. The step that failed is `npm run e2e`; which test failed, or whether it was a test, is not known yet. The same 20 tests passed 4 times in a row on this laptop, limited to 4 logical CPUs. A failing test is now named in the annotations on the run page.
- **What fails `browser-determinism`:** `bench:browsers` exits 1 for a wrong value or a broken page. An engine that cannot launch, or that crashes, is stored as 'not run' and exits 1 only with `--require-all`, which the job uses.

## Run the self-check yourself

**On this machine**, in PowerShell, in the repo folder:

1. Plug the laptop in and close other programs.
2. Run `npm ci`, then `npm run build`, then `npm run preview`. Leave that window open.
3. Open `http://localhost:4173/selfcheck.html` in a normal browser window. Test one browser at a time.
4. Keep the tab visible and the window in front until it finishes, which takes a minute or more.
   - If the tab is hidden during the frame test, `frames` shows NOT RUN and the page ends in FAIL.
   - If it is hidden during training or rollouts, nothing warns you and those times may be wrong. Reload and start again.
5. Wait for the status to change from RUNNING to **PASS** or **FAIL**. A status that stays blank means the script never ran: treat it as a failure. PASS does not mean fast: missing a budget never causes a FAIL. Slowness causes one only if a step stops answering and times out. For any FAIL, read the red list under the status: it gives the reason.
6. Click **Copy results** and save the text as `selfcheck-<machine>-<browser>-<run>.json`, where `<run>` is 1 for the first run, 2 for the second and so on.
7. Reload the page and repeat steps 4 to 6 once. If the two `frames` lines disagree, run it a third time and keep all the reports.
8. Press Ctrl+C in PowerShell to stop the server.

**On another laptop** on the same home network. This route has not been tried.

1. On this machine, run `npm run build`, then `npx vite preview --host`. Do this only on a network you trust, because it opens the page to every device on it.
2. If Windows Firewall asks, allow private networks only.
3. On the other laptop, plug it in and close other programs. In a normal browser window, open the 'Network' address that the command prints, with `selfcheck.html` added at the end. Test one browser at a time. Then follow steps 4 to 7 above.
4. If the button says 'Could not copy: use the selected text below', press Ctrl+C. Browsers block clipboard access on plain http network addresses.
5. Stop the server with Ctrl+C when you are done. Ignore the load times: they include the network and are not comparable with Q3.

**What to keep.** The page sends nothing anywhere. The report holds the browser's user agent, core count, GPU name as the browser gives it, and the results. It does not hold the laptop model or processor, so note those beside the file, with the browser and whether the laptop was on mains or battery. Keep the file and paste it into the next working session on this project, where this report gets updated.

**What to read first:**
- `frames`: the words at the start of the line, 'meets 60 fps' or 'does not meet 60 fps'. Safari hides its GPU name, so it is expected to give no verdict.
- `training`: median and p95 against 5 s.
- `rollouts`: workload C against 10 s.

**Commands with flags:** in this machine's PowerShell, `npm run <script> -- --flag` drops the flags. Use `npm.cmd run <script> -- --flag` instead. Otherwise `npm run bench:browsers -- --goldens-only` would run the full bench and overwrite the committed results.

## Known limits

- **The bench can hang** if the page's main thread locks up just before the self-check starts or just after it finishes. Stop it with Ctrl+C.
- **A crash can hide a wrong value.** If an engine crashes after a mismatch, it is stored as 'not run'. Use `--require-all` where that matters.
- **The report check accepts incomplete runs**, such as 1 epoch instead of 100. Check the workload sizes in any copied report: 2,500 samples, 100 epochs, 20 rollouts, 500 ticks.
- **The bench script and page text changed after the timing run.** The workload code did not.

## Not measured

- Real Safari.
- A mid-range laptop.
- A second run in a normal, visible browser window, and so any 60 fps verdict.
- The live GitHub Pages deploy and the headers it sends.
- Browser speed on Linux or macOS: CI checks the 32 values there, not the times. No browser has been tested on an ARM processor.
- The self-check over a network, and load times on a real connection.
- Mobile browsers.
- Policy rollouts from different block positions. (Update 2026-12-24: when this was written, the scene accepted only one block start. It now accepts others, but the self-check keeps the default start on purpose, so this is still not measured in the browsers.)
