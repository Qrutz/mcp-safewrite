/**
 * Programmatic use of mcp-safewrite. The command line is the main way in; this
 * is for embedding the proxy or reading a config in another program.
 */

export * from "./types.js";
export { loadConfig, parseConfig, configFromCommand, ConfigError, type LoadedConfig } from "./config/load.js";
export { loadPresets, matchPreset, type PresetMatch } from "./config/presets.js";
export { classifyTool, resolveTool, isReadLookingName } from "./config/classify.js";
export { PolicyRegistry } from "./config/registry.js";
export { startProxy, type StartOptions, type RunningProxy } from "./proxy/start.js";
export { AGENT_INSTRUCTIONS } from "./proxy/server.js";
