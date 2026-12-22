/**
 * Wires config, policies, upstream connections, core and the agent-facing server together.
 */

import type { Transport } from "@modelcontextprotocol/server";
import { createCore } from "../core/index.js";
import { DEFAULTS, type Core, type CoreOptions } from "../types.js";
import { PolicyRegistry } from "../config/registry.js";
import { resolveStateDir } from "../config/state.js";
import { parseDuration, parseRetention } from "../config/duration.js";
import { loadPresets } from "../config/presets.js";
import type { LoadedConfig } from "../config/load.js";
import { UpstreamManager } from "../upstream/manager.js";
import { ProxyServer } from "./server.js";

export interface StartOptions {
  loaded: LoadedConfig;
  /** The --state flag. */
  stateDir?: string;
  /** stdio servers that get the proxy's whole environment. The zero-config form sets this. */
  inheritEnvFor?: string[];
  /** Where log lines go. Default: stderr. Never stdout. */
  log?: (line: string) => void;
  /** For tests: build core another way. */
  createCore?: (opts: CoreOptions) => Core;
  /** For tests: serve over this transport instead of the process's stdio. */
  transport?: Transport;
  /** Do not serve at all (the check and undo commands). */
  serve?: boolean;
}

export interface RunningProxy {
  core: Core;
  registry: PolicyRegistry;
  upstream: UpstreamManager;
  server: ProxyServer;
  stateDir: string;
  /** Resolves when every upstream has connected or failed once. */
  ready: Promise<void>;
  /** Lets in-flight writes settle (up to graceMs), closes upstreams and the client connection. */
  close(graceMs?: number): Promise<void>;
}

const defaultLog = (line: string) => process.stderr.write(`mcp-safewrite: ${line}\n`);

/** The parts that do not need core: policies and upstream connections. Used by `check`. */
export function connectUpstreams(loaded: LoadedConfig, opts: Pick<StartOptions, "inheritEnvFor" | "log"> & { hooks?: { tools?: () => void; prompts?: () => void; resources?: () => void } } = {}) {
  const log = opts.log ?? defaultLog;
  const { config } = loaded;
  const presets = loadPresets();
  for (const p of presets.problems) log(p);
  // Keys and the log are scoped by the server name plus the config file, or without one
  // the directory the proxy was started in.
  const scopeBase = loaded.file ? { configFile: loaded.file } : { directory: process.cwd() };
  const registry = new PolicyRegistry(config, { presets: presets.presets, log, scopeBase });
  const upstream = new UpstreamManager(
    config,
    {
      onTools: (server, tools, info) => {
        if (registry.setTools(server, tools, info)) opts.hooks?.tools?.();
      },
      onStatus: (server, status, problem) => {
        if (status === "connected") registry.setProblem(server, undefined);
        else if (status === "down") registry.setProblem(server, problem);
        else if (status === "connecting" && !registry.hasListed(server)) registry.setProblem(server, problem ?? "it is still starting.");
      },
      onPromptsChanged: () => opts.hooks?.prompts?.(),
      onResourcesChanged: () => opts.hooks?.resources?.(),
    },
    { baseDir: loaded.dir, inheritEnvFor: opts.inheritEnvFor ?? [], log },
  );
  return { registry, upstream };
}

export async function startProxy(opts: StartOptions): Promise<RunningProxy> {
  const log = opts.log ?? defaultLog;
  const { config } = opts.loaded;
  let server: ProxyServer | undefined;
  const { registry, upstream } = connectUpstreams(opts.loaded, {
    inheritEnvFor: opts.inheritEnvFor ?? [],
    log,
    hooks: {
      tools: () => server?.toolsChanged(),
      prompts: () => server?.promptsChanged(),
      resources: () => server?.resourcesChanged(),
    },
  });
  const stateDir = resolveStateDir({
    ...(opts.stateDir !== undefined ? { flag: opts.stateDir } : {}),
    ...(config.state !== undefined ? { configState: config.state } : {}),
    ...(opts.loaded.file ? { configDir: opts.loaded.dir } : {}),
  });
  const coreOptions: CoreOptions = {
    stateDir,
    policies: registry,
    upstream,
    retentionMs: parseRetention(config.retention, DEFAULTS.retentionMs),
    approvalWaitMs: config.approval?.wait !== undefined ? parseDuration(config.approval.wait, "approval.wait") : DEFAULTS.approvalWaitMs,
    approvalTimeoutMs: config.approval?.timeout !== undefined ? parseDuration(config.approval.timeout, "approval.timeout") : DEFAULTS.approvalTimeoutMs,
    notes: config.notes ?? true,
    log,
  };
  const core = (opts.createCore ?? createCore)(coreOptions);

  const ready = upstream.connectAll().then(() => {
    const names = registry.servers();
    const up = names.filter((s) => registry.serverProblem(s) === undefined);
    const tools = registry.exposedTools();
    const writes = tools.filter((t) => t.resolved.policy.kind === "write").length;
    log(
      `connected ${up.length} of ${names.length} server${names.length === 1 ? "" : "s"}: ${tools.length} tools, ${writes} of them writes. Log: ${stateDir}`,
    );
  });
  server = new ProxyServer({ core, registry, upstream, ready, log });
  const handle = opts.serve === false ? undefined : server.serve(opts.transport);

  let closing: Promise<void> | undefined;
  const close = (graceMs = 3000): Promise<void> => {
    closing ??= (async () => {
      await core.shutdown(graceMs).catch((err: unknown) => log(`shutdown: ${(err as Error).message}`));
      await upstream.closeAll();
      await handle?.close().catch(() => {});
    })();
    return closing;
  };
  return { core, registry, upstream, server, stateDir, ready, close };
}
