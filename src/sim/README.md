# src/sim: MuJoCo physics spike (task 1)

Runs the official `@mujoco/mujoco` 4.2.0 **single-threaded** WebAssembly build
(`mujoco.js` + `mujoco.wasm`) on the SO-101 + table + block spike scene. The
multithreaded build (`@mujoco/mujoco/mt`) and relaxed SIMD are not used.

The determinism lint rules for `src/core` also cover `src/sim` (no
`Math.random`/`exp`/`sin`/..., no `**`, no `Date`/`performance`/`crypto`).

## API

`index.ts` (platform-neutral):

- `loadMujoco(): Promise<MujocoModule>`: loads the module and captures its `WebAssembly.Memory`.
- `loadSpikeScene(mj, files): SpikeScene`: writes `files` into the Emscripten FS and loads `SPIKE_SCENE_PATH`.
- `SpikeScene`: `timestep`, `nq`, `nv`, `nu`, `nbody`, `step(n)`, `reset()` (mj_resetData + mj_forward, the same state as just after loading), `setCtrl(values)` (length must equal `nu`), `blockPosition()` (copy of the block body's `xpos`), `stateHash()`, `delete()` (idempotent; other methods throw afterwards).
- `stateHash()` = `hashFloat64(qpos, qvel, act, [time])` from `src/core/hash.ts`, four arguments in that order, each a copy. `act` is empty (na = 0) but its length is still hashed.
- `wasmHeapBytes(mj)`: current linear-memory size in bytes.

`nodeAssets.ts` (Node only): `readSpikeSceneFiles()` reads the scene XML,
`assets/so101/so101.xml` and every file in `assets/so101/assets/` (18 STL meshes).

## VFS layout and the include + meshdir trick

Map keys are forward-slash repo-relative paths and are written under the VFS
root, mirroring the repo: `/assets/scenes/so101_block.xml`,
`/assets/so101/so101.xml`, `/assets/so101/assets/<mesh>.stl`. The scene does
`<include file="../so101/so101.xml"/>` followed by
`<compiler meshdir="../so101/assets"/>`. With the include alone, the model's
own `meshdir="assets"` resolves against the scene's directory and loading
fails. The same file also opens from disk in a desktop MuJoCo viewer.

## Scene (`assets/scenes/so101_block.xml`)

| Item | Value (metres, world frame) |
| --- | --- |
| Timestep | 0.005 (from so101.xml; `<option>` is not overridden) |
| Arm | SO-101 unmodified, base at origin; shoulder_pan axis vertical through (0.0388, 0) |
| Floor | plane `floor` at z = 0 |
| Table | box geom `table`, centre (0.25, 0, 0.025), half-sizes (0.10, 0.15, 0.025), top at z = 0.05 |
| Block | body/geom `block`, free joint `block_free`, half-size 0.015 (3 cm cube), starts at (0.25, 0, 0.066), 1 mm above the table |
| Sizes | nq 13 (6 arm + 7 block), nv 12, nu 6, nbody 10 |

Measured in Node 22.17 on 2026-12-22: the block rests at z = 0.064892 (about
0.1 mm penetration). Over the first 2 s with ctrl all zero, z stays within
1.11 mm of that rest height. The only contacts are `table` and `block` (4
points). At ctrl zero the arm holds a horizontal pose about 0.2 m above the
table. The block is 0.211 m horizontally from the shoulder_pan axis. The
kinematic pose qpos = (0, 0, 0.05, 1.5, 0, 0.6) puts the `gripperframe` site
4.6 mm from the block centre with no arm contact.

## Gotchas

- **Never read `mj.HEAPU8` or `mj.wasmMemory`.** They are not exported and the getter calls `abort()`, which kills the module. `loadMujoco()` instead wraps `WebAssembly.instantiate`/`instantiateStreaming` while the module instantiates and keeps the exported `Memory` (restored in `finally`; loads are serialised).
- **Objects that need `.delete()`**: `MjModel`, `MjData`, and every struct handle a getter returns: `model.opt` (MjOption), `data.contact` (MjContactVec), each `contactVec.get(i)` (MjContact), and named accessors such as `model.body("x")`. `SpikeScene` keeps only MjModel and MjData. It reads `opt.timestep` once and deletes the handle.
- Typed-array fields (`qpos`, `qvel`, `act`, `ctrl`, `xpos`, ...) are live views into wasm memory. Copy them before returning, and re-read them after any call that can grow memory.
- `mj_name2id` takes the numeric object type: `mj.mjtObj.mjOBJ_BODY.value`. `mj_id2name` returns the string `"emsc"` (not `""` or null) for unnamed objects.
- Load errors are thrown as plain `Error` with message `"MuJoCo Error: Loading error: ..."`.
- **Rewriting a VFS file invalidates MuJoCo's mesh cache.** MuJoCo caches compiled meshes per VFS file, and any `FS.writeFile` to that path (even with identical bytes) makes the next load recompile it. So `loadSpikeScene()` skips every file whose VFS copy already holds byte-identical content (`FS.analyzePath` + `FS.readFile` + a 32-bit-word compare: about 5 ms to read back and 6 ms to compare the 17.4 MB of files, against about 40 ms for a byte-by-byte loop) and rewrites only files that are missing or changed. A key that names an existing VFS directory still throws (`ErrnoError` "Is a directory"), as does a key whose parent is a file ("Not a directory").
- **Cold vs warm load** (Node v22.17.1, i7-11800H, Windows 11, 2026-12-22, `loadSpikeScene` + `delete()`): the first load on a fresh module takes 677-802 ms, mostly mesh compilation (18 meshes, 173,564 vertices, 348,164 faces); later loads with unchanged files take 44-64 ms. Changing one mesh recompiles only that mesh (94-124 ms load). Before the skip, every load cost about 0.6-0.8 s. The wasm heap grows by hundreds of MiB during the first compile and never shrinks; in the same runs 100 load/step-500/delete cycles held it at 414,580,736 B, 0 B growth from cycle 10 to 100 (4.7-4.9 s for all 100).
