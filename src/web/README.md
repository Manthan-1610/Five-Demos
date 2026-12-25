# src/web: the browser pages

Two pages: `index.html`, the mouse-control prototype (spike task 2, described
first), and `selfcheck.html`, which checks determinism and measures speed in
the browser that opens it (see "Self-check page").

A Vite + Three.js page. The main thread renders and handles input only; a
module Web Worker runs MuJoCo, IK, recording and replay through the src/sim
contract (`src/sim/prototypeApi.ts`, implemented and re-exported by
`src/sim/index.ts`). Not the MVP UI: no Preact, no training, no styling
beyond a plain-DOM control strip.

| File | Role |
| --- | --- |
| `index.html` (repo root) | Page shell: control strip, canvas, divergence report. |
| `main.ts` | Main thread: starts the worker, builds the view, input, control strip, `window.__fiveDemos`, rAF loop, latency bookkeeping. |
| `worker.ts` | Module worker: fetches + decodes the scene files, `loadMujoco()`, `loadPrototypeScene()`, `createPrototypeSession()`, the fixed-timestep pacing loop, demo commands. |
| `protocol.ts` | Message types and the pacing constants `TICK_MS`, `MAX_CATCHUP_TICKS`, `WAKE_MS`. |
| `gzip.ts` | Fetch + gzip glue (`DecompressionStream`). |
| `renderer.ts` | Three.js scene from `visualGeoms()` / `meshGeometry()`, pose updates, table ray-cast, camera. |
| `input.ts` | Mouse and keyboard on the canvas, one shared code path. |
| `hook.ts` | The read-only `window.__fiveDemos` hook. |
| `simApi.ts` | The prototype worker's only door to `src/sim/index.ts`. The main thread imports types and constants from `src/sim/prototypeApi.ts`. |
| `selfcheck/` | The self-check page; files listed under "Self-check page". |

## Commands

```sh
npm run dev       # vite dev server, http://localhost:5173/ (repo root is the server root)
npm run build     # static site in dist/ (relative URLs, base "./")
npm run preview   # serves dist/ on http://localhost:4173/ (strictPort: fails if 4173 is taken)
npm run bench:browsers  # selfcheck.html in headless Chromium, Firefox and WebKit
npm run size:web  # after build: bench/results/web-size.json; add -- --check for the 5,000,000 B gate
npm run bench:frames  # after build: headless Chromium frame/latency bench -> bench/results/frames.headless.json
```

The preview port is fixed at **4173** (`vite.config.ts`, `preview.strictPort`);
Playwright's `webServer` runs `npm run build` and `npm run preview` and uses
`http://localhost:4173/`. It always starts its own preview, so stop a running one
first; otherwise the test run ends with an error.

## Architecture and message protocol

Main -> worker (all small; every input carries an increasing `seq`):

| Message | Fields | Effect in the worker |
| --- | --- | --- |
| `init` | `baseUrl` (= `document.baseURI`) | Fetch the 19 scene files relative to the PAGE base, decode, load MuJoCo and the scene. |
| `cursor` | `seq, x, y` (world metres on the table plane) | `session.setCursorTarget(x, y)`; ignored while outside the reach region until steering is armed (src/sim/README.md, "Steering gate") |
| `keys` | `seq, mask` (KEY_* bits) | `session.setKeys(mask)` |
| `toggle` | `seq` | `session.toggleGripper()` |
| `demo` | `seq, cmd` (`start`/`finish`/`undo`/`export`/`import`), `text` for import | `startDemo` / `finishDemo` / `undoDemo` / `exportDemos` / `importDemos(text)`. `undo` while recording discards the recording and resets the scene (src/sim/README.md). |

Worker -> main:

| Message | Content |
| --- | --- |
| `ready` | `ngeom`, `geoms` (`visualGeoms()`), `meshes` (`meshGeometry()` of every mesh used by a drawn geom; vertex/face buffers transferred), `targetPosition`, load `timings` (ms), `sceneBytes`, `alreadyInflated`. |
| `pose` | `poses` (Float32Array, 12 per geom: xpos then row-major xmat; transferred), `eePosition`, `blockPosition`, `commandedTarget`, `gripperClosed`, `tick`, `demoCount`, `recording`, `lastEndReason`, `appliedSeq`, `ticks`, `tickUs`, `droppedTicks`. Sent once after `ready`, after every wake that ran ticks, and at once after `start`, `import` and an `undo` that discarded a recording. |
| `status` | After every demo command, and `cmd: "auto"` when a demo ends by itself (success or cap): `demoCount`, `recording`, `lastEndReason`, `report` (`divergenceReport()`), plus `ok` (finish/undo), `exportText` (export) or `importResult` (import). |
| `error` | `message`; the worker stops and the hook status becomes `error`. |

Inputs arriving before `ready` are ignored (the buttons are disabled until then).

### Pacing loop (fixed timestep)

Real time only decides HOW MANY 50 Hz control ticks run; the step size never
changes. The worker wakes every `WAKE_MS` = 4 ms (setTimeout), adds the
elapsed `performance.now()` time to an accumulator and runs
`n = floor(acc / TICK_MS)` ticks (`TICK_MS` = 20 ms) with one
`session.advance(n)`. At most `MAX_CATCHUP_TICKS` = **5** ticks (100 ms of
simulated time) run per wake; any larger backlog is **dropped** (counted in
`droppedTicks`) and the simulation runs slower than real time instead of
bursting. Inputs only store values in the session, which samples them at
tick boundaries (src/sim contract), so chunking never changes results.
`appliedSeq` is the highest input seq received before the `advance()` call,
i.e. the inputs sampled at its first tick. After every wake that ran ticks
the worker posts one `pose`; `tickUs` = (time around `advance(n)`) / n.

## Gzip glue rule (`gzip.ts`)

Every path in `PROTOTYPE_SHIPPED_PATHS` is fetched relative to the page base.
A path ending in `.gz` has the VFS key path-minus-`.gz`; its body is decoded
with `DecompressionStream("gzip")` **only if it starts with the gzip magic
bytes `1f 8b`**. Otherwise the server sent it with `Content-Encoding: gzip`
and the browser already inflated it, so the bytes are used as they are (no
double decode). `vite preview` does exactly that (measured: every `.gz`
arrived with `content-encoding: gzip` and was already inflated; the hook's
`alreadyInflated` lists them); GitHub Pages is expected to serve `.gz` as-is
(not measured), which takes the decode branch. Other paths are plain; key = path. Decompression code lives
only here, never in src/sim.

## Camera and arrow keys

The camera sits to the side of the robot (world -y), raised about 40
degrees, looking across the table along +y: the robot base is on the left,
world +x points right and +y points away from the viewer. Arrow keys map to
the world KEY_* bits accordingly (`input.ts`, `ARROW_KEY_BITS`):

| Key | Bit | World direction |
| --- | --- | --- |
| ArrowRight | `KEY_POS_X` | +x, away from the robot base |
| ArrowLeft | `KEY_NEG_X` | -x, toward the robot base |
| ArrowUp | `KEY_POS_Y` | +y, away from the viewer |
| ArrowDown | `KEY_NEG_Y` | -y, toward the viewer |

Space toggles the gripper (auto-repeat ignored). The canvas has `tabindex=0`
and must have focus (click it, or Tab to it); `preventDefault` on arrows and
Space stops page scrolling. Blur clears the key mask. Arrow keys are ignored
while an automatic gripper sequence runs; a key still held when it ends works
from the next tick.

Mouse: `pointermove` ray-casts onto the table-top plane z = 0.05 and sends
the hit xy (the session clamps it to the reachable area at the tick). A
primary-button press + release that moved less than 5 px (`CLICK_SLOP_PX`)
toggles the gripper; a drag does not. A blue ring on the table shows the
commanded (clamped) target.

Rendering: MSAA on and pixel ratio min(2, devicePixelRatio) with a GPU; on a
software WebGL renderer (SwiftShader, llvmpipe; e.g. headless Chromium or a
blocklisted GPU) MSAA is off and the pixel ratio is 1. Measured in headless
Chromium with SwiftShader during development: MSAA on gave a 50 ms median
frame interval, off 33 ms.

Geoms in group 3 or higher (the SO-101 collision geoms) are not drawn. Each
drawn geom uses `materialRgba` when it has a material (as MuJoCo does; the
SO-101 meshes are yellow or dark grey this way), else `rgba`.

## data-testid values

| data-testid | Element |
| --- | --- |
| `scene` | the WebGL canvas (focusable) |
| `demo-start` | button: `startDemo()` (reset to home, start recording); disabled while recording |
| `demo-finish` | button: `finishDemo()` |
| `demo-undo` | button: `undoDemo()`. While recording it reads `Discard this recording`: it drops the recording, resets to home and keeps the earlier demos. Otherwise it reads `Undo last demo` and removes the last demo. After a discard, presses are ignored until none has come for half a second and the worker has applied the discard; clicking Start ends the half second. A press right after Start is ignored until the page knows that the worker has applied the Start. After a discard, the follow-up clicks of the same double-click are ignored too, however late they come. Key repeats of a held Enter are always ignored. A double-click that begins as an undo removes two demos. Its width fits both labels, so the buttons after it do not move. |
| `demo-export` | button: downloads `exportDemos()` as `five-demos.demos.json` (Blob + `a[download]`) |
| `demo-import` | button: opens the hidden file input |
| `demo-import-file` | hidden `<input type="file">` (use `setInputFiles`) |
| `demo-import-error` | import result text: `Imported N demo(s).` or `Import failed: <error>`; attribute `data-ok="true"`/`"false"`. A picked file larger than `MAX_DEMO_FILE_BYTES` (8,000,000, from `src/sim/prototypeApi.ts`) is refused by `File.size` before it is read: `Import failed: file is <size> bytes, more than the limit of 8000000.` |
| `divergence-report` | `<pre>` with `JSON.stringify(divergenceReport(), null, 2)`, updated after every demo change |
| `status` | one-line status text |

All buttons are disabled unless the hook status is `ready`; `demo-start` is
also disabled while recording.

Focus: after a mouse click on Finish, Undo, Export or Import, focus returns to
the scene, so arrows and Space steer the arm again. After keyboard activation it
stays on the button, with two exceptions that always move focus to the scene: Start,
and discarding a recording. After a discard the button reads `Undo last demo`, so a
Space meant for the gripper would otherwise delete a kept demo. Pressing the mouse on
a button or on the empty part of the strip never takes focus from the scene.

## `window.__fiveDemos` (read-only)

A frozen object, non-writable on `window`. Every field is a getter returning
a copy (arrays are fresh frozen copies); there are no setters and nothing on
it sends a message to the worker.

| Field | Type / unit | Meaning |
| --- | --- | --- |
| `status` | `"loading" \| "ready" \| "error"` | `ready` once the worker loaded MuJoCo + the scene AND the first pose was rendered. |
| `error` | `string \| null` | Error text when `status === "error"`. |
| `eePosition` | `[x, y, z]` metres | gripperframe site position of the latest pose received. |
| `blockPosition` | `[x, y, z]` metres | block position, latest pose. |
| `targetPosition` | `[x, y, z]` metres | target marker position (static). |
| `commandedTarget` | `[x, y]` metres | clamped xy the controller steers to. |
| `gripperClosed` | boolean | commanded gripper state, latest pose. |
| `tick` | integer | `session.tickCount` (ticks since reset / startDemo). |
| `demoCount` | integer | recorded demos. |
| `recording` | boolean | a demo is being recorded. |
| `lastEndReason` | `"finish" \| "success" \| "cap" \| null` | why the last demo ended. |
| `divergenceReport` | object or null | last `divergenceReport()` (same object as the `<pre>`). |
| `inputSeq` | integer | last input seq sent. |
| `appliedSeq` | integer | highest seq applied in the latest pose. |
| `renderedSeq` | integer | highest seq in a pose that has been drawn. |
| `framesRendered` | integer | rAF frames rendered since ready. |
| `droppedTicks` | integer | ticks dropped by the catch-up cap. |
| `frameStats` | `{ intervalsMs: number[] }` ms | rAF timestamp deltas, ring of the last 4096. |
| `latencyMs` | `number[]` ms | per input: event time (`event.timeStamp`) -> `performance.now()` right after the first `render()` that draws a pose with `appliedSeq >= seq`; ring of 4096. |
| `inputToPoseMs` | `number[]` ms | per input: event time -> arrival on the main thread of the first worker pose with `appliedSeq >= seq` (the worker part of the pipeline, before waiting for rAF and rendering); ring of 4096. |
| `inputDispatchMs` | `number[]` ms | per forwarded input event: handler time (`performance.now()`) minus `event.timeStamp`, i.e. how long the browser held the event before dispatching it (Chromium aligns mousemove dispatch with rAF); ring of 4096. Note: the blur handler's key release is not an event-timed input and is not sampled. |
| `workerTickUs` | `number[]` microseconds | worker cost per 50 Hz tick (advance(n) time / n), one per wake that ran ticks; ring of 4096. Chromium clamps `performance.now()` in a non-isolated worker to 100 us, so values are multiples of ~100 us averaged over n. |
| `loadTimings` | `{ fetchMs, mujocoMs, sceneMs }` | worker load phases. |
| `alreadyInflated` | `string[]` | `.gz` paths the browser had already inflated. |
| `webglRenderer` | string | WebGL renderer string (GPU name, or SwiftShader etc.). |
| `softwareRendering` | boolean | true for a software WebGL renderer (SwiftShader / llvmpipe): MSAA off, pixel ratio 1. |
| `worldToClient(x, y, z)` | `[px, py]` CSS px | pure camera projection of a world point (for tests/benches); no simulation effect. |

## Self-check page (`selfcheck.html`, `selfcheck/`)

Open `http://localhost:4173/selfcheck.html` after `npm run build` and
`npm run preview`. It starts on load, takes a minute or more, and ends with PASS
or FAIL and a JSON report. Keep the tab visible and the computer idle: frame
rate is not measured in a hidden tab. It installs nothing and requests only its
own static files. For another laptop, serve `dist/` where that laptop can reach
it, open the page there and copy the report.

| File | Role |
| --- | --- |
| `selfcheck.html` (repo root) | Page shell. |
| `report.ts` | The report format, URL parameters, golden ids, statistics, `reportFailures()` and `validateReport()`. No DOM, no Node. |
| `expected.ts` | Expected values. The demos' final hashes are not here: they come from the served demo files. |
| `plan.ts` | Workload sizes and names, `combinedHash()`; free of MuJoCo imports. |
| `workloads.ts` | Training set, training, rollout workloads and their profile parts; pure, also runs in Node. |
| `goldens.ts` | `runGoldens()`: computes and compares every golden; pure, also runs in Node. |
| `worker.ts`, `protocol.ts` | The module worker for goldens, training, rollouts and heap, and its messages. |
| `remote.ts` | Main-thread handle of a worker: one request at a time, with a timeout. |
| `sections.ts` | One measuring function per section; all timing happens here, on the main thread. |
| `livePage.ts` | The real `index.html` in a same-origin iframe: load time and frame rate. |
| `gzipFixture.ts` | A small gzip file and the bytes it must decode to. |
| `params.ts`, `notRun.ts`, `main.ts` | URL parameters; the "could not be measured" error; UI and section order. |

| URL parameter | Meaning |
| --- | --- |
| `mode=full` (default) or `goldens` | `goldens` runs only the goldens and the gzip check. |
| `sections=goldens,gzip,load,frames,training,rollouts,profile` | Runs exactly these, always in this order. `profile` runs only when named here. |
| `repeats=<1..50>` | Timed repeats per training and rollout workload, after one excluded warm-up run (default 5). |

An unknown parameter or a bad value runs nothing and ends in FAIL with the reason.

What the sections do:

- **goldens**: every id of `GOLDEN_IDS`, computed in a worker. Needs no WebGL. A
  value that could not be computed is NOT RUN with a reason, which also ends in FAIL.
- **gzip**: decodes the fixture with `gunzip()` from `gzip.ts`. Loading the page
  does not prove this, because the preview server sends the meshes already inflated.
- **load**: `index.html` in an iframe, from navigation to Ready (files may come from
  the browser cache), and the WASM memory of a worker holding one prototype scene.
- **frames**: the same iframe, 1200 x 640 CSS px. Pointer events move the arm around
  an ellipse on the table; 2 s warm-up, then 6 s of frame intervals. The words come
  only from `frameLabel()`: software, masked or automated runs are never a 60 fps verdict.
- **training**: 9-64-64-3 network, 2,500 samples (`sample-same`, `sample-3left2right`,
  then the first 168 rows again), 100 epochs. Budget 5 s. This is a frozen speed and
  determinism reference on raw, padded samples, not the learning pipeline
  (`trainOnDemos` in `src/sim/training.ts`).
- **rollouts**: 20 rollouts of 500 ticks with IK, physics and the policy evaluated every
  tick; first 1 worker, then min(4, `hardwareConcurrency`). Budget 10 s, judged on the
  slower workload. "P" is the trained policy in closed loop. Its 20 rollouts are
  identical, because every self-check rollout uses the default block start
  `BLOCK_START_XY`. This is on purpose: the self-check is a frozen reference. The scene
  itself accepts other starts (src/sim/README.md, "Block starts"). "P"
  never closes the gripper: the arm moves above the block and hovers, so only "C"
  contains automatic sequences and grasp contacts. "C" replays the 10 scripted demos
  twice, then holds still. "Lifted the block" only shows that contact cost is included;
  it says nothing about learning quality.
- **profile**: physics only, IK + physics, policy inference only, and full, per workload.

The page shows its state on `window.__selfCheck` (read-only): `done`, `progress` and
`report` (`null` until done). `done` always becomes true: each worker request has a
timeout, and an uncaught error ends the running section.

| data-testid | Element |
| --- | --- |
| `selfcheck-status` | `RUNNING`, then `PASS` or `FAIL` |
| `selfcheck-progress` | what is running now |
| `selfcheck-failures` | one item per problem (`reportFailures()`) |
| `golden-<id>` | one line per golden: PASS, FAIL or NOT RUN, with expected and actual on failure |
| `section-<name>` | one line per section: DONE, FAIL or NOT RUN, with the numbers |
| `copy-results` | button: copies the report JSON; without clipboard access it selects the text box |
| `results-json` | read-only `<textarea>` with the report JSON |

## dist/ layout (`npm run build`)

```
dist/index.html
dist/selfcheck.html
dist/bundle/index-<hash>.js        main thread (Three.js + UI)
dist/bundle/modulepreload-polyfill-<hash>.js   Vite helper, loaded by both pages
dist/bundle/worker-<hash>.js       module worker (MuJoCo glue + src/sim); a second one belongs to the self-check
dist/bundle/selfcheck-<hash>.js    self-check main thread
dist/bundle/*.demos-<hash>.json (3), so101_block_web-<hash>.xml   files only the self-check fetches
dist/bundle/mujoco-<hash>.wasm     MuJoCo engine
dist/bundle/__vite-browser-external-<hash>.js  empty stand-in for Node's "module" (only imported under Node; never fetched in a browser)
dist/.vite/manifest.json           Vite manifest (used by size:web)
dist/assets/scenes/so101_prototype_web.xml   \
dist/assets/so101_web/so101.xml               } the 19 PROTOTYPE_SHIPPED_PATHS, byte-identical copies
dist/assets/so101_web/assets/*.gz (17)       /
dist/LICENSE                        repo Apache-2.0
dist/NOTICE                         third-party notice (from public/NOTICE)
dist/assets/so101_web/LICENSE, SOURCE.md
dist/licenses/three.LICENSE         three.js MIT text (copied from node_modules/three/LICENSE)
dist/licenses/vite.LICENSE.md       Vite MIT text (copied from node_modules/vite/LICENSE.md)
dist/licenses/* (9 more)            texts for software inside mujoco.wasm (copied from licenses/)
```

Hashed bundles go to `bundle/` (`build.assetsDir`) so they never mix with the
repo-shaped `assets/` tree. The copy plugin in `vite.config.ts` uses
`fs.copyFile` (no transforms). In dev the repo root is the server root, so the
same relative paths are served from the repo. `@mujoco/mujoco` is excluded
from dev dependency pre-bundling so its `new URL("mujoco.wasm",
import.meta.url)` keeps working.

## Benches

| Command | Output | What |
| --- | --- | --- |
| `npm run size:web [-- --check] [--out <file>]` | `bench/results/web-size.json` | Every file in dist/ (raw + wire bytes), the main page's first-load subset from the Vite manifest + PROTOTYPE_SHIPPED_PATHS, verdict (GO <= 4,000,000 B, budget 5,000,000 B), SHA-256 identity of the 19 shipped files. `--check` exits 1 over budget, on a shipped-file mismatch or a missing first-load file. |
| `npm run bench:frames` | `bench/results/frames.headless.json` | Starts `npm run preview`, headless Chromium (SwiftShader WebGL), 10 s scripted mouse path; frame intervals, input-to-motion latency, worker tick cost, Q3 report-only target (latency median <= 50 ms). Labelled `headless Chromium, no GPU: not the 60 fps verdict`. Fails if port 4173 is already in use. |
| `npm run bench:browsers` | `bench/results/browsers.json` | Runs `selfcheck.html` headless in Playwright's Chromium, Firefox and WebKit builds. Playwright's WebKit is not Safari. Exits 1 on a wrong golden or a broken page; an engine that cannot launch or crashes is "not run", which exits 1 only with `--require-all`. |

All record provenance: date, commit (`git rev-parse HEAD`), dirty flag
(`git status --porcelain`), Node, OS, CPU, command.

## Needs a human / real GPU

Felt directness of mouse demos and a 60 fps verdict cannot be measured
headless. For frame rate, open `selfcheck.html` in a normal browser window.
