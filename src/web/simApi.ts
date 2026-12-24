/**
 * The prototype page's only door to src/sim/index.ts. Only its worker
 * (src/web/worker.ts) imports this module, so the MuJoCo glue stays out of the
 * main-thread bundle; the main thread imports types, the KEY_* constants and
 * MAX_DEMO_FILE_BYTES from src/sim/prototypeApi.ts. The self-check page does
 * not use this module: worker.ts, goldens.ts and workloads.ts in
 * src/web/selfcheck import src/sim/index.ts directly.
 */
export type { PrototypeScene, PrototypeSession } from "../sim/index.js";
export { loadMujoco, loadPrototypeScene, createPrototypeSession, PROTOTYPE_SHIPPED_PATHS as SHIPPED_PATHS } from "../sim/index.js";
