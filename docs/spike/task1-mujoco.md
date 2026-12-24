# Spike task 1: MuJoCo WebAssembly feasibility (measured in Node)

This spike checks the design doc's choice of physics engine: the official `@mujoco/mujoco` npm package (single-threaded build) running the MuJoCo Menagerie SO-101 arm. It measures download size, step speed, memory behaviour under repeated load and delete, determinism, relaxed-SIMD use and licensing, and applies a decision rule that was set before measuring. The engine loads the scene, steps it fast (a projected 0.668 s of physics for 20 × 10 s rollouts against a 10 s budget), shows no heap growth over 100 load/step/delete cycles, and is deterministic and Apache-2.0 licensed. The one failure is size: engine plus model is 6,248,202 B with brotli-11 and 8,412,659 B with gzip-9, both over the 5 MB first-load budget, and the arm meshes are 77.96% of the brotli total. GitHub Pages, the planned host, serves gzip rather than brotli and does not compress `.stl` files, so on Pages the gzip figure is the one that applies, and only if the meshes ship pre-compressed. Almost all mesh bytes are visual-only, so cutting them does not touch the physics. At task 1 the verdict was **CONDITIONAL: MuJoCo holds, subject to mesh simplification.** Rapier is not needed. Everything here was measured in Node on one laptop. (Update 2026-12-24: browser numbers are now measured; see [task4-browsers.md](task4-browsers.md).)

**Update 2026-12-23 (mesh simplification):** the simplification has been done; see [mesh-simplification.md](mesh-simplification.md). A derived web model in `assets/so101_web/`, now the default, ships the 13 visual-only meshes simplified and every mesh pre-gzipped. Engine + model is **2,187,228 B on the wire** (engine 1,800,265 + model 386,963), under the 4,000,000 B GO line, with the golden state hashes unchanged. The size row is now GO, so the **current verdict is GO: MuJoCo holds.** (Update 2026-12-24: browser numbers are now measured, except a 60 fps verdict; see [task4-browsers.md](task4-browsers.md).) The task-1 measurements below are kept as history; dated update notes mark what changed. Current runs: [`bench/results/sim.web.json`](../../bench/results/sim.web.json) and [`bench/results/sim.original.json`](../../bench/results/sim.original.json).

## Setup

| Item | Value |
| --- | --- |
| Date | 2026-12-23T03:24:02.334Z UTC (2026-12-22 local) |
| Machine | The author's Windows 11 laptop: win32 10.0.26300 x64, 11th Gen Intel(R) Core(TM) i7-11800H @ 2.30GHz, 16 logical CPUs |
| Node | v22.17.1 |
| Engine | `@mujoco/mujoco` 4.2.0, pinned exactly in `package.json` `dependencies`. Single-threaded default build only. |
| Model | MuJoCo Menagerie `robotstudio_so101` at commit `79a68d43c43bf2a2b281495be4c0fe7759506db2`. 22 vendored files, unmodified; see [`assets/so101/SOURCE.md`](../../assets/so101/SOURCE.md). |
| Scene | [`assets/scenes/so101_block.xml`](../../assets/scenes/so101_block.xml) |
| Command | `npm run --silent bench:sim -- --check`, exit code 0, 60,519 ms wall time |

**Engine files.** Only two files ship and load: `mujoco.js` (171,184 B, the Emscripten ES-module glue) and `mujoco.wasm` (6,143,410 B). The glue finds the wasm with `new URL("mujoco.wasm", import.meta.url)`. `src/sim/index.ts` imports only `@mujoco/mujoco`, never the multithreaded `mt/` build. The single-threaded build needs neither `SharedArrayBuffer` nor cross-origin isolation (COOP/COEP headers). To check: `mujoco.js` has 0 `SharedArrayBuffer` and 0 `new Worker` references (the `mt/` build's glue has both), the memory section of `mujoco.wasm` declares a non-shared memory (flags 0x01, maximum 32,768 pages = 2 GiB), and the package README says only the `mt/` build needs cross-origin isolation. Browser behaviour itself was not checked. (Update 2026-12-24: the build runs in a Web Worker in Chromium, Firefox and Playwright's WebKit without cross-origin isolation; see [task4-browsers.md](task4-browsers.md).)

**Scene.** The scene includes `so101.xml` unmodified and sets `meshdir="../so101/assets"` at scene level, because the model's own `meshdir="assets"` would otherwise resolve relative to the scene file. It adds a floor plane, a fixed box table with its top at z = 0.05 m, and a 3 cm free-jointed block starting at (0.25, 0, 0.066) m, 1 mm above the table. The timestep is the model's own 0.005 s; the scene does not override `<option>`. Model sizes: nq 13, nv 12, nu 6, nbody 10. nq is the 6 arm hinges plus 7 for the block's free joint.

## Size

All sizes are in bytes. The budget uses decimal megabytes, as the bench's `size.units` says: 5 MB = 5,000,000 B and 4 MB = 4,000,000 B. Compression is `node:zlib` gzip level 9 and brotli quality 11.

The tables in this section are the task-1 measurement of the original model. For the derived web model, which is now the default, see the update at the end of "Against the budget" and [mesh-simplification.md](mesh-simplification.md).

### Per file

| File | Raw | gzip-9 | brotli-11 |
| --- | ---: | ---: | ---: |
| `mujoco.js` | 171,184 | 42,642 | 36,636 |
| `mujoco.wasm` | 6,143,410 | 1,757,623 | 1,336,874 |
| `assets/scenes/so101_block.xml` | 1,408 | 742 | 635 |
| `assets/so101/so101.xml` | 17,206 | 3,452 | 2,973 |
| `base_motor_holder_so101_v1.stl` | 1,877,084 | 811,391 | 588,390 |
| `base_so101_v2.stl` | 471,584 | 152,346 | 112,448 |
| `motor_holder_so101_base_v1.stl` | 1,129,384 | 452,313 | 335,896 |
| `motor_holder_so101_wrist_v1.stl` | 1,052,184 | 417,677 | 311,935 |
| `moving_jaw_so101_gripper_part0_v1.stl` | 50,684 | 20,504 | 18,363 |
| `moving_jaw_so101_gripper_part1_v1.stl` | 342,684 | 141,511 | 124,130 |
| `moving_jaw_so101_gripper_v1.stl` | 690,384 | 303,049 | 233,049 |
| `moving_jaw_so101_v1.stl` | 1,413,584 | 551,620 | 420,519 |
| `rotation_pitch_so101_v1.stl` | 883,684 | 283,719 | 190,696 |
| `sts3215_03a_no_horn_v1.stl` | 865,884 | 242,548 | 149,039 |
| `sts3215_03a_v1.stl` | 954,084 | 257,035 | 157,322 |
| `under_arm_so101_v1.stl` | 1,975,884 | 772,294 | 579,896 |
| `upper_arm_so101_v1.stl` | 1,303,484 | 447,693 | 303,169 |
| `waveshare_mounting_plate_so101_v2.stl` | 62,784 | 10,812 | 7,492 |
| `wrist_roll_follower_so101_camera_mount.stl` | 122,884 | 55,796 | 37,882 |
| `wrist_roll_follower_so101_gripper_part0_v1.stl` | 73,784 | 29,645 | 26,402 |
| `wrist_roll_follower_so101_v1.stl` | 1,439,884 | 534,117 | 402,539 |
| `wrist_roll_pitch_so101_v2.stl` | 2,699,784 | 1,124,130 | 871,917 |

The STL files live in `assets/so101/assets/`.

### Totals

| Group | Raw | gzip-9 | brotli-11 |
| --- | ---: | ---: | ---: |
| Engine (`mujoco.js` + `mujoco.wasm`) | 6,314,594 | 1,800,265 | 1,373,510 |
| Meshes only (18 STL files, 348,164 triangles) | 17,409,712 | 6,608,200 | 4,871,084 |
| Model (scene XML + `so101.xml` + meshes) | 17,428,326 | 6,612,394 | 4,874,692 |
| **Engine + model** | **23,742,920** | **8,412,659** | **6,248,202** |

### Against the budget

- Engine + model brotli-11 is 6,248,202 B (6.248 MB). The first-load budget is 5,000,000 B and the GO line is 4,000,000 B. **OVER BUDGET.**
- The meshes are 4,871,084 B, 77.96% of the brotli total. The engine is 1,373,510 B, 21.98%.
- With brotli, the compressed mesh bytes must fall by 25.62%, to at most 3,622,882 B, to fit the 5 MB budget, and by 46.15%, to at most 2,622,882 B, to reach the 4 MB GO line.
- **Brotli is the best case, not what the planned host serves.** Spot checks on 2026-12-22 with `curl -H 'Accept-Encoding: br, gzip'`, all from servers answering `server: GitHub.com`:
  - `https://pages.github.com/` returned `content-encoding: gzip`, not `br`.
  - `https://zalo.github.io/mujoco_wasm/node_modules/@mujoco/mujoco/mujoco.wasm` returned `content-type: application/wasm` with `content-encoding: gzip`.
  - `https://threejs.org/examples/models/stl/ascii/slotted_disk.stl` returned `content-type: application/vnd.ms-pki.stl` with no `content-encoding` header: the STL was served uncompressed.

  As the files stand, a first load from Pages would be about 19.2 MB: 1,804,459 B of gzipped engine and XML plus 17,409,712 B of raw STL.
- With gzip-9, engine + model is 8,412,659 B. The gzipped mesh bytes must fall by 51.64%, to at most 3,195,541 B, to fit 5 MB, and by 66.78%, to at most 2,195,541 B, to reach the 4 MB GO line. The meshes must also ship pre-compressed (for example gzipped files unpacked with `DecompressionStream`, or a compressed mesh format such as meshopt or Draco glTF), because Pages will not compress `.stl`.
- A cut that only just fits 5 MB leaves no room for Three.js, Preact and the app. The cut to the 4 MB GO line leaves them the 1 MB between the GO line and the budget.
- **Almost all mesh bytes are visual-only.** Of the 18 meshes, 13 are used only by class-`visual` geoms (`contype="0" conaffinity="0"`, group 2) and take no part in contact: 4,431,258 B brotli, 91% of the mesh bytes. Three gripper meshes (class `collision_gripper_mesh`, 168,895 B) are the only meshes used for contact. `wrist_roll_follower_so101_camera_mount.stl` (37,882 B) also sets the `camera_mount` body's mass and inertia; the other 7 arm bodies set theirs with an explicit `<inertial>`. `moving_jaw_so101_gripper_v1.stl` (233,049 B) is declared but used by no geom. So decimating the 13 visual meshes should not change contact physics or the golden hashes; the hash tests confirm it after the cut.
- **This is why Rapier would not help.** The meshes are render geometry that the app has to ship whichever engine it uses. MuJoCo's own share is the engine: 1,373,510 B brotli, 1,800,265 B gzip.
- Mesh decimation was not measured. A 67% byte cut means roughly 3× fewer triangles than the current 348,164. Whether the arm still looks right after that is a judgement, not a measurement.

**Update 2026-12-23 (mesh simplification):** the cut has been made and measured; the full record is [mesh-simplification.md](mesh-simplification.md). The 13 visual-only meshes were simplified with meshoptimizer 1.3.0 within a sampled 0.5 mm maximum and 0.1 mm mean two-sided deviation per mesh (worst maximum 0.3942 mm, worst per-direction mean 0.0603 mm), quantised to a 0.01 mm grid and re-encoded as OBJ. The 4 physics meshes ship as the original STL bytes. Every mesh ships pre-gzipped, and the unused `moving_jaw_so101_gripper_v1.stl` is no longer declared or shipped. The gzipped mesh bytes went from 6,608,200 B (gzip-9 of the 18 raw STLs, above) to 382,712 B of shipped `.gz` files (17 meshes), a 94.2% cut against the 51.64% needed to fit and 66.78% needed for GO. Triangles went from 348,164 to 35,308 (23,514 visual + 11,794 physics). Engine + model on the wire is now 2,187,228 B (engine 1,800,265 + model 386,963), so the size is **GO**. Source: `size.totals` and `size.budget` in [`bench/results/sim.web.json`](../../bench/results/sim.web.json). The original model, measured the same way in [`bench/results/sim.original.json`](../../bench/results/sim.original.json), is 19,214,171 B on the wire, because Pages serves `.stl` uncompressed.

## Speed

**Protocol.** The arm holds a fixed pose (ctrl all zeros, set once and never reset between runs) and the block rests on the table, so contacts are active. 1,000 warm-up steps, then 5 timed runs of 10,000 steps each, single-threaded `mj_step`.

| Measure | Result |
| --- | --- |
| Per-run µs/step | 24.729, 16.952, 16.703, 14.978, 15.189 |
| Median | 16.703 µs/step |
| Min | 14.978 µs/step |
| Steps per second | 59,871 |
| Real-time factor (simulated s / wall s) | 299.35 |

The first timed run is the slowest, as it was in every other bench run.

**Projection.** 20 rollouts × 10 s simulated = 20 × (10 / 0.005) = 40,000 steps.

| Projection | Physics-only time | Budget (10 s) | GO line (5 s) |
| --- | ---: | --- | --- |
| At the median | 0.668 s | under | under |
| At the min | 0.599 s | under | under |

That is about 7.5× under the 5 s GO line and 15× under the 10 s budget.

**Across runs.** Five bench runs on the same machine after the mesh-cache fix (described under Scene load times; this one plus four others, 2026-12-23T03:09Z to 03:34Z UTC) gave medians of 16.165–19.614 µs/step and projections of 0.647–0.785 s at the median. That range is not a bound: a later independent run gave 0.624 s. All are well under the 5 s GO line.

**Caveat.** The timed scene has only table-block contacts, with the arm idle. A grasp with gripper-block contacts and a moving arm will cost more per step, so 0.668 s is a physics-only lower bound. It also leaves out policy inference and inverse kinematics.

**The `--check` gate.** `npm run bench:sim -- --check` exits 1 if the projection at the median exceeds 6 s (the 5 s GO threshold plus 20%). That branch was exercised with a throwaway preload that slows `performance.now()`: at ×10 it exited 1 with a 6.979 s projection, and at ×8 it exited 0 with 5.079 s. The error exit (code 2) was exercised the same way. `--check` gates speed only. Size is report-only: 6.248 MB is already 25% over the 5 MB budget, past the design doc's 20% CI tolerance, so enforcing it now would always fail.

**Update 2026-12-23 (mesh simplification):** `--check` now also gates size: it exits 1 if engine + model wire bytes exceed 5,000,000 B, with no tolerance, because sizes are deterministic. `--check-size` applies the size gate alone, without the speed gate. `--original` measures the original model instead of the default web model, and `--out <file>` also writes the JSON, with provenance, to a file. The CI `sim-bench` job now runs `--check-size`, so size is gated in CI; speed is still report-only. In the committed web run the projection is 0.626 s at the median (0.59 s at the min), and in the committed original run 0.679 s (0.661 s); both are GO, and the spread is normal run-to-run variation.

## Scene load times

| Measure | Result |
| --- | --- |
| `loadMujoco()` | 80.4 ms |
| Cold first scene load (fresh file system, all meshes compiled) | 700.9 ms |
| Warm reloads, n = 100: mean | 34 ms |
| Warm reloads: median | 33.5 ms |
| Warm reloads: min | 27.6 ms |
| Warm reloads: max | 47.9 ms |

MuJoCo caches each compiled mesh per file, and `loadSpikeScene` no longer rewrites files whose bytes are unchanged in the Emscripten file system, so repeat loads reuse the cache instead of recompiling all 18 meshes. Across the five runs after this fix the cold first load was 698.4–913.7 ms and the warm reload median 31.6–40.8 ms.

**Update 2026-12-23 (mesh simplification):** the bench's `variantComparison` section now loads both models on fresh modules, 3 times each. Cold first scene load (min / median / max): web 111.6 / 120.1 / 124.9 ms against original 636.8 / 651.0 / 651.5 ms in `sim.web.json`, and web 106.3 / 107.4 / 133.0 ms against original 662.0 / 711.9 / 744.6 ms in `sim.original.json`. Warm reload median: web 11.2 and 10.7 ms, original 33.7 and 36.4 ms. These are reported, not gated, and vary between runs.

## Memory and `.delete()`

Heap is the size of the WebAssembly linear memory (`wasmHeapBytes`). Each cycle runs 500 steps.

| Point | Heap bytes |
| --- | ---: |
| After `loadMujoco()` | 17,629,184 |
| After the first scene load | 345,440,256 |
| Reset/step cycles: after 10 | 345,440,256 |
| Reset/step cycles: after 100 | 345,440,256 |
| Load/step/delete cycles: before | 345,440,256 |
| Load/step/delete cycles: after 10 | 414,580,736 |
| Load/step/delete cycles: after 100 | 414,580,736 |

- Growth from cycle 10 to 100: **0 B** for load/step/delete and **0 B** for reset/step. The limit is 1,000,000 B. **PASS.**
- The heap grew by 69,140,480 B over load cycles 1–10, then stayed flat. The high-water mark is 414,580,736 B (about 415 MB).
- The 100 load/step/delete cycles took 4.2 s in total (42 ms per cycle on average). Reset/step cycles averaged 8.18 ms.

**Update 2026-12-23 (mesh simplification):** with the derived web model the heap after the first scene load is 46,989,312 B and the peak is 56,426,496 B (about 56 MB), against 345,440,256 B and 414,580,736 B for the original. Growth from cycle 10 to 100 is still 0 B for both cycle kinds (PASS). These heap figures were identical in every run; sources: `memory` and `variantComparison` in [`bench/results/sim.web.json`](../../bench/results/sim.web.json) and [`bench/results/sim.original.json`](../../bench/results/sim.original.json).

**The test catches real leaks.** Leaks were injected on purpose in throwaway scripts. Leaking one `MjData` per cycle grew the heap by 1,405,747,200 B from cycle 10 to 100. Never calling `delete()` ran into the 2 GiB wasm memory limit, and the load threw "Could not allocate memory". So the 1 MB bound is meaningful even though the heap sits at a high-water mark.

**Delete paths** (in `src/sim/index.ts`):

- `MjOption` (from `model.opt`) is freed in a `finally` block.
- `MjData` is freed in the constructor's `catch` and in `SpikeScene.delete()`.
- `MjModel` is freed in `loadSpikeScene`'s `finally` if construction fails, and in `SpikeScene.delete()`.
- `delete()` is idempotent. Any method called after it throws "SpikeScene has been deleted."

**Caveats.**

- WebAssembly memory never shrinks, so the heap figure is a high-water mark. A leak smaller than the slack in already-grown memory would not show.
- The load cycles are warm reloads that reuse the mesh cache, so the cold mesh-compile path is not covered by the cycle 10–100 window.
- A peak of about 415 MB is a browser risk, especially on mid-range and mobile devices. Measure it in spike task 4. (Update 2026-12-23: the default web model peaks at about 56 MB in Node. Update 2026-12-24: in desktop Chromium, Firefox and Playwright's WebKit the heap is 61,669,376 B per worker; mid-range and mobile devices are still unmeasured; see [task4-browsers.md](task4-browsers.md).)

## Determinism and relaxed SIMD

**Golden hashes** (`test/sim/determinism.test.ts`, passing):

- `5ead5bac00f8a5a2` at load and after `reset()`.
- `d6c4008b2c70fca5` after 1,000 steps, identical for two scenes in one process.

**Across processes.** The bench's `stateHashAfterTimedRuns` (after 51,000 steps) is `272e3433d273c6a5` in every bench process so far, each one a fresh process, including the five runs after the mesh-cache fix.

**What the hash covers.** `stateHash()` hashes copies of `qpos`, `qvel`, `act` and `[time]`, in that order. It excludes `ctrl`, `qacc_warmstart` and the rest of `MjData`, so it is a snapshot of state, not proof that the whole simulator state is identical.

**Platform.** The hashes were checked in Node on Windows locally. CI on `df28f4a` passed the golden tests on ubuntu-latest, windows-latest and macos-latest (arm64), and CI on `66ab70b` on ubuntu-latest, windows-latest and macos-15-intel (x64). (Update 2026-12-24: the hashes also match in Chromium, Firefox and Playwright's WebKit, which is not Safari, on the Windows laptop; see [task4-browsers.md](task4-browsers.md).)

**Update 2026-12-23 (mesh simplification):** the derived web model gives the same golden hashes (`5ead5bac00f8a5a2`, `d6c4008b2c70fca5`) and the same `stateHashAfterTimedRuns` (`272e3433d273c6a5`) as the original, in both committed bench runs. `test/sim/physicsEquality.test.ts` also checks bitwise that the compiled physics of the two models is equal: the model counts, body mass, inertia, `ipos` and `iquat`, type, size, position, orientation and friction of every contact geom, and the compiled vertices and faces of the 4 physics meshes.

**Relaxed SIMD.** The bench decoded every instruction of every function body in the code section of `mujoco.wasm`: 7,346 functions and 2,219,356 instructions. It found 0 relaxed-SIMD opcodes (0xFD prefix, sub-opcodes 0x100–0x113) and 0 SIMD instructions of any kind. The binary has no `target_features` section. There is no relaxed-SIMD determinism risk in this build. No external tool was available to cross-check the walker, but a separate parse of the binary found no `v128` value type in any type, local or global. This holds for the pinned 4.2.0 only: `npm run bench:sim` re-scans the binary, so re-run it after any `@mujoco/mujoco` upgrade.

## License findings

- **SO-101 model:** `assets/so101/LICENSE` is the Apache License 2.0 text, copied unchanged. The model's README says "This model is released under the Apache License 2.0" and states no separate license or exception for the meshes or other assets. Upstream has no NOTICE file in `robotstudio_so101/`.
- **`@mujoco/mujoco` 4.2.0:** the license field in its `package.json` and in `package-lock.json` is "Apache-2.0".
- **Result: PASS.** Both are Apache-2.0, which matches the project's own license.
- **Note 1:** the `@mujoco/mujoco` tarball ships no LICENSE file. `mujoco.wasm` also statically links third-party libraries, visible in its name section: Qhull, tinyxml2, tinyobjloader, libccd and lodepng. A bundle must ship the Apache-2.0 text plus those libraries' own notices. (Update 2026-12-24: the full, longer list is in [`public/NOTICE`](../../public/NOTICE).)
- **Note 2:** the model is derived from TheRobotStudio's SO-ARM100 repository, whose `main` branch is Apache-2.0. The license at the exact commit the model was derived from was not checked in this task. (Update 2026-12-24: checked. `assets/so101/README.md` names two source commits, `608122e9` and `aec17bbc`. At both, the repository's LICENSE file is Apache-2.0 and identical to `assets/so101/LICENSE`.)
- **Note 3:** decimated meshes are modified files, so Apache-2.0 §4(b) requires a prominent notice that they were changed. (Update 2026-12-23: [`assets/so101_web/SOURCE.md`](../../assets/so101_web/SOURCE.md) is that notice for the derived web model, next to a byte-identical copy of the license.)

## Test suite impact

`test/sim/` has 26 tests in 5 files, and all pass: license 6, load 9, cache 3, determinism 5, memory 3.

| Run (after the mesh-cache fix) | Files / tests | vitest Duration |
| --- | --- | ---: |
| `npm test` (full suite) | 11 / 65 | 13.13 s |
| `npx vitest run --exclude "test/sim/**"` (core only) | 6 / 39 | 11.42 s |

So `test/sim` adds 1.71 s to `npm test`, against a 60 s budget. Before the mesh-cache fix it added 45–66 s, almost all of it in the 100 load/step/delete cycles.

**Update 2026-12-23 (mesh simplification):** `npm test` now runs 18 files with 210 tests passed and 2 skipped. The skips are the opt-in generator spawn tests (`FIVE_DEMOS_GENERATOR_CHECK=1`); CI runs `npm run assets:web -- --check` as its own step on ubuntu-latest, windows-latest and macos-15-intel instead. Wall time is about 13–15 s, against 13.4–17.4 s for the 65 tests at `df28f4a` measured the same way, so the growth is about 0 s.

## Decision table

The rule was set before measuring.

| Row | Rule | Measured | Verdict | Source |
| --- | --- | --- | --- | --- |
| Loads | Scene loads and steps 10,000 steps without error; block z stays within 5 mm of rest over 2 s with the arm idle. | Loads and steps without error. The block starts 1 mm above the table, drops onto it and settles: rest z 0.06489224 m, and the largest deviation from rest over the first 2 s is 1.108 mm (the 1 mm drop plus about 0.1 mm of contact penetration). z unchanged to 6 decimals (0.064892) after 255 simulated s. | **GO** | `test/sim/load.test.ts` (asserts ≤ 5 mm; passing); the 1.108 mm figure is from a one-off run; bench `speed.blockZStart`, `speed.blockZEnd` |
| Size | Engine + model brotli-11 ≤ 4.0 MB → GO; 4.0–5.0 MB → CONDITIONAL GO; > 5.0 MB → state the meshes' share and whether simplification can plausibly fit the budget, else NO-GO. | 6,248,202 B brotli-11; 8,412,659 B gzip-9, which is what GitHub Pages serves. Meshes 4,871,084 B brotli (77.96%), 91% of that visual-only. Mesh cut needed to fit 5 MB: 25.62% (brotli) / 51.64% (gzip); to reach 4 MB: 46.15% / 66.78%. | **OVER BUDGET.** Not NO-GO: the meshes are almost all visual-only, so decimating them leaves the physics alone, and a ~52% cut of gzipped mesh bytes looks plausible, but decimation was NOT measured. Row outcome: **CONDITIONAL (mesh simplification and pre-compressed meshes required).** "Plausible" is a judgement, not a measurement. **Update 2026-12-23:** with the derived web model (13 visual meshes simplified, every mesh pre-gzipped), engine + model is 2,187,228 B on the wire (engine 1,800,265 + model 386,963); the original is 19,214,171 B on Pages. Row outcome now: **GO** (≤ 4.0 MB). CONDITIONAL above is the task-1 outcome, kept as history. | bench `size.totals`, `size.meshesOnly`, `size.budget`; update: `size.totals` and `size.budget` in `bench/results/sim.web.json` and `sim.original.json` |
| Speed | Projected physics time for 20 × 10 s rollouts ≤ 5 s → GO; 5–10 s → CONDITIONAL GO (workers); > 10 s → NO-GO candidate. | 0.668 s at the median (0.599 s at the min), about 7.5× under the GO line. Range across runs after the mesh-cache fix 0.647–0.785 s. | **GO.** The worker fallback is not needed for speed. | bench `speed.projection` |
| Memory | Heap growth from cycle 10 to 100 ≤ 1 MB with `delete()` called → PASS. | 0 B for load/step/delete cycles; 0 B for reset/step cycles. Update 2026-12-23: still 0 B and 0 B with the web model, whose peak heap is 56,426,496 B against 414,580,736 B for the original. | **PASS** | bench `memory.loadCycles.growth10to100`, `memory.resetCycles.growth10to100` |
| Determinism | Two scenes in one process, and a fresh process, give the same `stateHash` → PASS. Flag relaxed SIMD if present. | Goldens match for two scenes in one process; `272e3433d273c6a5` in every fresh bench process. 0 relaxed-SIMD opcodes. Update 2026-12-23: the same hashes with the web model. | **PASS** (Node on Windows locally; CI passed the golden tests on Linux, Windows and macOS, x64 at `66ab70b` and arm64 macOS at `df28f4a` (original model only). Update 2026-12-24: also Chromium, Firefox and Playwright's WebKit; see [task4-browsers.md](task4-browsers.md)) | `test/sim/determinism.test.ts`; bench `speed.stateHashAfterTimedRuns`, `relaxedSimd` |
| License | SO-101 model and `@mujoco/mujoco` both Apache-2.0, or compatible terms recorded for any stated asset exception → PASS. | Both Apache-2.0; no asset exception stated; no NOTICE upstream. `mujoco.wasm` statically links Qhull, tinyxml2, tinyobjloader, libccd and lodepng, whose notices must ship with it. | **PASS** (with the three notes above) | `assets/so101/LICENSE`, `assets/so101/README.md`, `@mujoco/mujoco` `package.json`, `package-lock.json` |

**Overall verdict (updated 2026-12-23): GO. MuJoCo holds.** Every row is GO or PASS. Size is now GO through the derived web model: 2,187,228 B on the wire against the 4,000,000 B GO line, with the physics unchanged (see [mesh-simplification.md](mesh-simplification.md)). The human visual check of the simplified arm was done on 2026-12-24: the founder says it looks correct (Follow-up 9). (Update 2026-12-24: browser numbers are now measured, except a 60 fps verdict; see [task4-browsers.md](task4-browsers.md).)

At task 1 the overall verdict was **CONDITIONAL. MuJoCo holds, subject to mesh simplification.** Every row except size was GO or PASS, and the size row was conditional on cutting mesh bytes by at least 51.64% of their gzip size on GitHub Pages (25.62% if brotli were served), with the meshes shipped pre-compressed. That was not a plain "MuJoCo HOLDS", and it was not "FALL BACK TO RAPIER".

## Not measured

- Browser numbers: Chromium, Firefox and WebKit load time, step speed, peak heap and 60 fps rendering. (Update 2026-12-24: load time, heap and the time of whole rollouts are now measured, with Playwright's WebKit instead of Safari; a 60 fps verdict is still open; see [task4-browsers.md](task4-browsers.md).)
- Mesh decimation or simplification results. (Update 2026-12-23: now measured; see [mesh-simplification.md](mesh-simplification.md).)
- A human visual check of the simplified arm. (Update 2026-12-24: side-by-side [images](images/) now exist, and the founder says the arm looks correct; see [task4-browsers.md](task4-browsers.md).)
- Network transfer time for the first load. Only compressed byte counts were measured.
- Other operating systems, CI runners and browser engines (Chromium, Firefox, WebKit), for the bench and for the golden hashes. (Correction: CI passed the golden tests on Linux, Windows and macOS; see Platform above. The CI bench timings are not recorded, and the bench has not run in a browser. Update 2026-12-24: the golden hashes match in the three browser engines on Windows; see [task4-browsers.md](task4-browsers.md).)
- Byte identity of the `npm run assets:web` outputs on arm64. CI on `66ab70b` proved it on x64 Linux, Windows and macOS.
- The Content-Encoding the real deploy serves for `.wasm` and mesh files, beyond the GitHub Pages spot checks above.
- GitHub runner timings for the `sim-bench` job (size is gated there; speed is report-only).

## Follow-ups

1. **Browser measurement (partly done, 2026-12-24).** Load time, step speed and 60 fps rendering in Chromium, Firefox and WebKit, plus the peak heap (about 56 MB in Node for the default web model; about 415 MB for the original) on mid-range and mobile devices, and the Content-Encoding the deploy actually serves for `.wasm` and the `.gz` meshes. (Update 2026-12-24: load time, the time of whole rollouts and heap are measured on one fast laptop; see [task4-browsers.md](task4-browsers.md). Still open: a 60 fps verdict, real Safari, mid-range and mobile devices, and the deploy's Content-Encoding, which `npm run check:delivery` can now measure.)
2. **Mesh simplification. DONE (2026-12-23).** The 13 visual-only meshes are simplified within 0.5 mm / 0.1 mm, every mesh ships pre-gzipped, the unused mesh is gone, `assets/so101_web/SOURCE.md` records the changes as Apache-2.0 §4(b) requires, and engine + model is 2,187,228 B on the wire (GO) with the golden hashes unchanged. See [mesh-simplification.md](mesh-simplification.md).
3. **Cross-OS golden hashes.** CI on `df28f4a` passed the golden tests (`5ead5bac00f8a5a2`, `d6c4008b2c70fca5`) on ubuntu-latest and macos-latest. CI on `66ab70b` passed them, and byte identity of the `npm run assets:web` outputs, on x64 Linux, Windows and macOS (`macos-15-intel`). (Update 2026-12-24: Chromium, Firefox and Playwright's WebKit also match, on Windows; see [task4-browsers.md](task4-browsers.md).) Still open: the generator on arm64.
4. **Engine license text.** Bundle the Apache-2.0 text and the Qhull, tinyxml2, tinyobjloader, libccd and lodepng notices with the `@mujoco/mujoco` files, since its tarball has no LICENSE file. (Update 2026-12-24: partly done. The full list, longer than this one, is in [`public/NOTICE`](../../public/NOTICE). Still missing: the texts for lodepng, Emscripten, musl and the LLVM runtime libraries.)
5. **CI calibration.** The `sim-bench` job gates size with `--check-size`. Calibrate its speed against GitHub runner speed before it enforces the speed gate with `--check`.
6. **Upstream license: done** (2026-12-24). SO-ARM100 is Apache-2.0 at both commits the model's README names. See Note 2 under the model's license above.
7. **Workers.** On current numbers the worker fallback is not needed for speed. Revisit if browser numbers or a real grasping scene change that. (Update 2026-12-24: on this laptop they do not. 20 rollouts with grasps take a median of 1.30 to 1.50 s with 1 worker in the three browser engines; a mid-range laptop is still unmeasured; see [task4-browsers.md](task4-browsers.md).)
8. **Physics-only model (idea, not built).** Loading a model without the visual meshes, with the renderer loading those separately, could cut the cold compile and the heap further. Update 2026-12-23: the simplified web model already cut them. Cold first load (median of 3) is 120.1 ms web against 651.0 ms original in `sim.web.json` (107.4 against 711.9 ms in `sim.original.json`); heap after the first load is 46,989,312 B against 345,440,256 B, and the peak 56,426,496 B against 414,580,736 B. The physics-only model is still not built.
9. **Human visual check of the simplified arm (done 2026-12-24).** Look at the web model in a renderer next to the original. The deviation metric measures distance only and cannot see face orientation; a heuristic flags about 20 of the 23,514 simplified faces (about 13 mm² in total) as folded relative to the original (a reviewer's one-off scratch script, not committed: it compared each derived face's normal with the normal of the nearest original triangle, so the counts are approximate). (Update 2026-12-24: side-by-side [images](images/) now exist, and the founder says the arm looks correct. The count is now reproducible: `npm run compare:arm` counts 20 folded faces of 23,514, 12.47 mm², also by a heuristic based on normals; see [task4-browsers.md](task4-browsers.md).) Do not change the meshes until a renderer shows a defect.

## How to reproduce

```sh
npm ci
npm run bench:sim                   # prints one JSON report to stdout, for the default web model
npm run bench:sim -- --check        # same, but exits 1 if the projection exceeds the 5 s GO line by more than 20%,
                                    #   or if engine + model wire bytes exceed 5,000,000 B
npm run bench:sim -- --check-size   # the size gate only
npm run bench:sim -- --original     # measure the original (task-1) model instead
npm run bench:sim -- --out <file>   # also write the JSON, with provenance, to <file>
npm run assets:web                  # regenerate assets/so101_web/ and the web scene from the originals
npm run assets:web -- --check       # regenerate in memory; exit 1 if any committed output differs
npm test
```

The flags combine, for example `--original --check --out <file>`. Since the mesh simplification the default scene is the web variant (`assets/scenes/so101_block_web.xml`); the task-1 measurements in this document used the original scene, which `--original` selects. Progress lines go to stderr. Add `--silent` (`npm run --silent bench:sim`) to keep npm's banner lines out of stdout.

## Appendix A: raw bench output

The complete stdout of the canonical run (`npm run --silent bench:sim -- --check`, 2026-12-23T03:24:02.334Z), copied verbatim. This is the historical task-1 run of the original model, made before the bench gained the web variant and the wire-byte metric. The current runs are [`bench/results/sim.web.json`](../../bench/results/sim.web.json) and [`bench/results/sim.original.json`](../../bench/results/sim.original.json).

```json
{
  "env": {
    "node": "v22.17.1",
    "os": "win32 10.0.26300 x64",
    "cpu": "11th Gen Intel(R) Core(TM) i7-11800H @ 2.30GHz",
    "cpuCount": 16,
    "date": "2026-12-23T03:24:02.334Z",
    "mujocoVersion": "4.2.0"
  },
  "size": {
    "units": "bytes; MB below means decimal megabytes (1 MB = 1,000,000 bytes)",
    "engine": [
      {
        "file": "mujoco.js",
        "raw": 171184,
        "gzip9": 42642,
        "brotli11": 36636
      },
      {
        "file": "mujoco.wasm",
        "raw": 6143410,
        "gzip9": 1757623,
        "brotli11": 1336874
      }
    ],
    "model": [
      {
        "file": "assets/scenes/so101_block.xml",
        "raw": 1408,
        "gzip9": 742,
        "brotli11": 635
      },
      {
        "file": "assets/so101/assets/base_motor_holder_so101_v1.stl",
        "raw": 1877084,
        "gzip9": 811391,
        "brotli11": 588390
      },
      {
        "file": "assets/so101/assets/base_so101_v2.stl",
        "raw": 471584,
        "gzip9": 152346,
        "brotli11": 112448
      },
      {
        "file": "assets/so101/assets/motor_holder_so101_base_v1.stl",
        "raw": 1129384,
        "gzip9": 452313,
        "brotli11": 335896
      },
      {
        "file": "assets/so101/assets/motor_holder_so101_wrist_v1.stl",
        "raw": 1052184,
        "gzip9": 417677,
        "brotli11": 311935
      },
      {
        "file": "assets/so101/assets/moving_jaw_so101_gripper_part0_v1.stl",
        "raw": 50684,
        "gzip9": 20504,
        "brotli11": 18363
      },
      {
        "file": "assets/so101/assets/moving_jaw_so101_gripper_part1_v1.stl",
        "raw": 342684,
        "gzip9": 141511,
        "brotli11": 124130
      },
      {
        "file": "assets/so101/assets/moving_jaw_so101_gripper_v1.stl",
        "raw": 690384,
        "gzip9": 303049,
        "brotli11": 233049
      },
      {
        "file": "assets/so101/assets/moving_jaw_so101_v1.stl",
        "raw": 1413584,
        "gzip9": 551620,
        "brotli11": 420519
      },
      {
        "file": "assets/so101/assets/rotation_pitch_so101_v1.stl",
        "raw": 883684,
        "gzip9": 283719,
        "brotli11": 190696
      },
      {
        "file": "assets/so101/assets/sts3215_03a_no_horn_v1.stl",
        "raw": 865884,
        "gzip9": 242548,
        "brotli11": 149039
      },
      {
        "file": "assets/so101/assets/sts3215_03a_v1.stl",
        "raw": 954084,
        "gzip9": 257035,
        "brotli11": 157322
      },
      {
        "file": "assets/so101/assets/under_arm_so101_v1.stl",
        "raw": 1975884,
        "gzip9": 772294,
        "brotli11": 579896
      },
      {
        "file": "assets/so101/assets/upper_arm_so101_v1.stl",
        "raw": 1303484,
        "gzip9": 447693,
        "brotli11": 303169
      },
      {
        "file": "assets/so101/assets/waveshare_mounting_plate_so101_v2.stl",
        "raw": 62784,
        "gzip9": 10812,
        "brotli11": 7492
      },
      {
        "file": "assets/so101/assets/wrist_roll_follower_so101_camera_mount.stl",
        "raw": 122884,
        "gzip9": 55796,
        "brotli11": 37882
      },
      {
        "file": "assets/so101/assets/wrist_roll_follower_so101_gripper_part0_v1.stl",
        "raw": 73784,
        "gzip9": 29645,
        "brotli11": 26402
      },
      {
        "file": "assets/so101/assets/wrist_roll_follower_so101_v1.stl",
        "raw": 1439884,
        "gzip9": 534117,
        "brotli11": 402539
      },
      {
        "file": "assets/so101/assets/wrist_roll_pitch_so101_v2.stl",
        "raw": 2699784,
        "gzip9": 1124130,
        "brotli11": 871917
      },
      {
        "file": "assets/so101/so101.xml",
        "raw": 17206,
        "gzip9": 3452,
        "brotli11": 2973
      }
    ],
    "meshesOnly": {
      "files": 18,
      "raw": 17409712,
      "gzip9": 6608200,
      "brotli11": 4871084,
      "binaryStlTriangles": 348164
    },
    "totals": {
      "engine": {
        "raw": 6314594,
        "gzip9": 1800265,
        "brotli11": 1373510
      },
      "model": {
        "raw": 17428326,
        "gzip9": 6612394,
        "brotli11": 4874692
      },
      "engineAndModel": {
        "raw": 23742920,
        "gzip9": 8412659,
        "brotli11": 6248202
      }
    },
    "budget": {
      "firstLoadBudgetBytes": 5000000,
      "goThresholdBytes": 4000000,
      "measuredBrotliBytes": 6248202,
      "measuredBrotliMB": 6.248,
      "meshShareOfBrotliTotal": 0.7796,
      "engineShareOfBrotliTotal": 0.2198,
      "meshBrotliAllowedForGo": 2622882,
      "meshBrotliAllowedForBudget": 3622882,
      "meshReductionNeededForGo": 0.4615,
      "meshReductionNeededForBudget": 0.2562,
      "verdict": "OVER BUDGET"
    }
  },
  "speed": {
    "scene": {
      "timestep": 0.005,
      "nq": 13,
      "nv": 12,
      "nu": 6,
      "nbody": 10
    },
    "ctrlPose": "all zeros (idle hold pose), set once, never reset between runs",
    "warmupSteps": 1000,
    "runs": 5,
    "stepsPerRun": 10000,
    "perRunUsPerStep": [
      24.729,
      16.952,
      16.703,
      14.978,
      15.189
    ],
    "medianUsPerStep": 16.703,
    "minUsPerStep": 14.978,
    "stepsPerSecond": 59871,
    "realTimeFactor": 299.35,
    "blockZAtLoad": 0.066,
    "blockZStart": 0.064892,
    "blockZEnd": 0.064892,
    "simulatedSecondsBeforeBlockZEnd": 255,
    "stateHashAfterTimedRuns": "272e3433d273c6a5",
    "projection": {
      "rollouts": 20,
      "simSecondsEach": 10,
      "stepsTotal": 40000,
      "physicsSecondsAtMedian": 0.668,
      "physicsSecondsAtMin": 0.599,
      "budgetSeconds": 10,
      "goThresholdSeconds": 5,
      "verdict": "GO"
    },
    "load": {
      "loadMujocoMs": 80.4,
      "firstLoadMs": 700.9,
      "meanLoadMsOverMemoryCycles": 34,
      "coldFirstLoadMs": 700.9,
      "warmReloadMeanMs": 34,
      "warmReloadMedianMs": 33.5,
      "warmReloadMinMs": 27.6,
      "warmReloadMaxMs": 47.9,
      "warmReloads": 100,
      "note": "coldFirstLoadMs = firstLoadMs (files written to a fresh VFS, all meshes compiled). warmReload* = loadSpikeScene time over the memory load/step/delete cycles, where the VFS files are already present and unchanged, so MuJoCo's per-file mesh cache is reused; meanLoadMsOverMemoryCycles equals warmReloadMeanMs."
    }
  },
  "memory": {
    "units": "bytes of WebAssembly linear memory (wasmHeapBytes)",
    "afterLoadMujoco": 17629184,
    "heapAfterFirstSceneLoad": 345440256,
    "resetCycles": {
      "cycles": 100,
      "stepsPerCycle": 500,
      "afterReset10": 345440256,
      "afterReset100": 345440256,
      "growth10to100": 0,
      "meanCycleMs": 8.18
    },
    "loadCycles": {
      "cycles": 100,
      "stepsPerCycle": 500,
      "heapBeforeLoadCycles": 345440256,
      "afterCycle10": 414580736,
      "afterCycle100": 414580736,
      "growth10to100": 0,
      "meanCycleMs": 42,
      "totalWallSeconds": 4.2
    },
    "growthLimitBytes": 1000000,
    "verdict": "PASS"
  },
  "relaxedSimd": {
    "checked": true,
    "relaxedSimdOpcodeCount": 0,
    "simdInstructionCount": 0,
    "functionsScanned": 7346,
    "instructionsScanned": 2219356,
    "targetFeatures": null,
    "note": "Decoded every instruction of every function body in the code section (section id 10) with a full opcode walker (MVP, sign-ext, non-trapping float, bulk memory, reference types, SIMD, relaxed SIMD, threads, exceptions, tail calls); each body must end exactly at its declared size with balanced blocks. Relaxed SIMD = 0xFD sub-opcodes 0x100-0x113."
  },
  "decision": {
    "size": "OVER BUDGET",
    "speed": "GO",
    "memory": "PASS",
    "browser": "not measured (spike task 4)"
  }
}
```
