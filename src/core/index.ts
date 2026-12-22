import type { Store } from "../types.js";
import { SqliteStore } from "./store.js";

export { createCore, type CoreInternal } from "./pipeline.js";
export { SqliteStore, type WriteRow } from "./store.js";

/**
 * Opens the log without a running proxy. Used by the CLI and the local page.
 * Retention follows what the last proxy wrote to the file (30 days when none did).
 */
export function openStore(stateDir: string): Store {
  return new SqliteStore(stateDir);
}
