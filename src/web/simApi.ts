/**
 * The only door from src/web into the simulation code: everything comes from
 * src/sim/index.ts (the prototype contract re-exported there). Only the
 * worker imports this module, so the MuJoCo glue stays out of the
 * main-thread bundle; the main thread imports type-only declarations and the
 * KEY_* constants from src/sim/prototypeApi.ts.
 */
export type { PrototypeScene, PrototypeSession } from "../sim/index.js";
export { loadMujoco, loadPrototypeScene, createPrototypeSession, PROTOTYPE_SHIPPED_PATHS as SHIPPED_PATHS } from "../sim/index.js";
