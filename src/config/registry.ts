/**
 * The PolicySource the proxy keeps up to date as upstream tool lists change.
 * It holds, per server, the last tool list, the matched preset, every tool's
 * policy and the exposed names.
 */

import type { PolicySource, Preset, SafewriteConfig, ServerConfig, ToolPolicy } from "../types.js";
import { computeExposedNames, type UpstreamName } from "../proxy/naming.js";
import { exposeTool, type ExposedTool, type ToolDef } from "../proxy/inject.js";
import { missingToolWarnings, presetMissingTools, resolveTool, type ResolvedTool } from "./classify.js";
import { loadPresets, matchPreset, type PresetMatch } from "./presets.js";

interface ServerEntry {
  name: string;
  config: ServerConfig;
  tools: ToolDef[];
  resolved: Map<string, ResolvedTool>;
  serverInfoName?: string;
  preset?: PresetMatch;
  problem?: string;
  /** True once a tool list has been received. */
  listed: boolean;
  /** Tools the preset has settings for that this server does not list. */
  presetMissing?: string[];
}

export interface ExposedEntry extends ExposedTool {
  server: string;
  tool: string;
  resolved: ResolvedTool;
}

export interface RegistryOptions {
  presets?: readonly Preset[];
  /**
   * Where the servers are configured: the absolute path of the config file, or without
   * one the directory the proxy was started in. Part of every server's scope.
   */
  scopeBase?: { configFile?: string; directory?: string };
  /** Where warnings go. Default: stderr. */
  log?: (line: string) => void;
}

export class PolicyRegistry implements PolicySource {
  private readonly entries = new Map<string, ServerEntry>();
  private readonly presets: readonly Preset[];
  private readonly log: (line: string) => void;
  private readonly warned = new Set<string>();
  /** Tools this process has classified as a write, as "server\u0000tool". */
  private readonly writes = new Set<string>();
  private readonly scopeBase: { configFile?: string; directory?: string };
  private exposed: ExposedEntry[] = [];
  private byExposed = new Map<string, UpstreamName>();
  private byUpstream = new Map<string, string>();

  constructor(
    private readonly config: SafewriteConfig,
    opts: RegistryOptions = {},
  ) {
    this.presets = opts.presets ?? loadPresets().presets;
    this.log = opts.log ?? ((line) => process.stderr.write(`mcp-safewrite: ${line}\n`));
    this.scopeBase = opts.scopeBase ?? {};
    for (const [name, sc] of Object.entries(config.servers)) {
      const entry: ServerEntry = { name, config: sc, tools: [], resolved: new Map(), listed: false };
      const pm = matchPreset(sc, undefined, this.presets);
      if (pm) entry.preset = pm;
      this.entries.set(name, entry);
    }
  }

  private warn(line: string): void {
    if (this.warned.has(line)) return;
    this.warned.add(line);
    this.log(line);
  }

  /**
   * Stores a server's tool list and recomputes policies and names.
   * Returns true when what the agent sees changed.
   */
  setTools(server: string, tools: ToolDef[], serverInfoName?: string): boolean {
    const entry = this.entries.get(server);
    if (!entry) throw new Error(`Unknown server "${server}".`);
    const before = JSON.stringify(this.exposed.map((e) => e.def));
    if (serverInfoName !== undefined) entry.serverInfoName = serverInfoName;
    const pm = matchPreset(entry.config, entry.serverInfoName, this.presets);
    if (pm) entry.preset = pm;
    else delete entry.preset;
    if (typeof entry.config.preset === "string" && !pm) {
      this.warn(`Server "${server}": the preset "${entry.config.preset}" is not installed. No preset is applied.`);
    }
    const seen = new Set<string>();
    entry.tools = [];
    for (const t of tools) {
      if (seen.has(t.name)) {
        this.warn(`Server "${server}" lists the tool "${t.name}" more than once. Only the first is used.`);
        continue;
      }
      seen.add(t.name);
      entry.tools.push(t);
    }
    entry.listed = true;
    entry.resolved = new Map();
    for (const t of entry.tools) {
      const args: Parameters<typeof resolveTool>[0] = { serverName: server, server: entry.config, tool: t, config: this.config };
      if (entry.preset) args.preset = entry.preset.preset;
      const sticky = `${server}\u0000${t.name}`;
      if (this.writes.has(sticky)) args.wasWrite = true;
      const r = resolveTool(args);
      if (r.policy.kind === "write") this.writes.add(sticky);
      for (const w of r.warnings) this.warn(w);
      entry.resolved.set(t.name, r);
    }
    for (const w of missingToolWarnings(server, entry.config, entry.preset?.preset, seen)) this.warn(w);
    entry.presetMissing = presetMissingTools(entry.config, entry.preset?.preset, seen);
    this.recompute();
    return JSON.stringify(this.exposed.map((e) => e.def)) !== before;
  }

  /** Records why a server is unavailable, or clears it. */
  setProblem(server: string, problem: string | undefined): void {
    const entry = this.entries.get(server);
    if (!entry) return;
    if (problem === undefined) delete entry.problem;
    else entry.problem = problem;
  }

  private recompute(): void {
    const list: UpstreamName[] = [];
    for (const e of this.entries.values()) for (const t of e.tools) list.push({ server: e.name, tool: t.name });
    const naming = computeExposedNames(list);
    for (const w of naming.warnings) this.warn(w);
    this.byExposed = naming.byExposed;
    this.byUpstream = new Map(naming.entries.map((n) => [`${n.server}\u0000${n.tool}`, n.exposed]));
    const out: ExposedEntry[] = [];
    for (const n of naming.entries) {
      const entry = this.entries.get(n.server)!;
      const def = entry.tools.find((t) => t.name === n.tool)!;
      const resolved = entry.resolved.get(n.tool)!;
      const opts: { exposedName: string; inject: boolean; note?: string } = { exposedName: n.exposed, inject: entry.config.inject !== false };
      if (resolved.note) opts.note = resolved.note;
      const ex = exposeTool(def, resolved.policy, opts);
      out.push({ ...ex, server: n.server, tool: n.tool, resolved });
    }
    this.exposed = out;
  }

  // PolicySource

  policy(server: string, tool: string): ToolPolicy | undefined {
    return this.entries.get(server)?.resolved.get(tool)?.policy;
  }

  servers(): string[] {
    return [...this.entries.keys()];
  }

  serverProblem(server: string): string | undefined {
    const e = this.entries.get(server);
    if (!e) return `There is no server named "${server}" in this proxy.`;
    return e.problem;
  }

  resolveExposedName(name: string): { server: string; tool: string } | undefined {
    const hit = this.byExposed.get(name);
    return hit ? { server: hit.server, tool: hit.tool } : undefined;
  }

  exposedName(server: string, tool: string): string {
    return this.byUpstream.get(`${server}\u0000${tool}`) ?? tool;
  }

  // For the proxy and the check command

  /** Upstream tools as the agent sees them: servers in config order, tools in upstream order. */
  exposedTools(): ExposedEntry[] {
    return this.exposed;
  }

  resolved(server: string, tool: string): ResolvedTool | undefined {
    return this.entries.get(server)?.resolved.get(tool);
  }

  presetFor(server: string): PresetMatch | undefined {
    return this.entries.get(server)?.preset;
  }

  /**
   * The scope of a server in words: its name plus the config file it comes from, or
   * the directory the proxy was started in, or the shared name the config gives it.
   */
  scope(server: string): string | undefined {
    const entry = this.entries.get(server);
    if (!entry) return undefined;
    const shared = entry.config.scope;
    if (typeof shared === "string" && shared.trim() !== "") return `${server} (shared scope "${shared.trim()}")`;
    if (this.scopeBase.configFile) return `${server} (config ${this.scopeBase.configFile})`;
    if (this.scopeBase.directory) return `${server} (directory ${this.scopeBase.directory})`;
    return server;
  }

  /** Tools the matched preset has settings for that this server version does not have. Not a warning. */
  presetMissingTools(server: string): string[] {
    return this.entries.get(server)?.presetMissing ?? [];
  }

  serverConfig(server: string): ServerConfig | undefined {
    return this.entries.get(server)?.config;
  }

  hasListed(server: string): boolean {
    return this.entries.get(server)?.listed ?? false;
  }
}
