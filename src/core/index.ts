import type { Core, CoreOptions, Store } from "../types.js";

/** Builds the write pipeline on the SQLite file in `opts.stateDir`. */
export function createCore(_opts: CoreOptions): Core {
  throw new Error("mcp-safewrite core is not built yet.");
}

/** Opens the log without a running proxy. Used by the CLI and the local page. */
export function openStore(_stateDir: string): Store {
  throw new Error("mcp-safewrite store is not built yet.");
}
