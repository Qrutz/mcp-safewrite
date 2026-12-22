/**
 * `mcp-safewrite --config FILE` and `mcp-safewrite [--name N] [--preset P] -- <command...>`:
 * runs the proxy. Also `mcp-safewrite check`: shows what the proxy decided for every tool.
 */

import { configFromCommand, loadConfig, type LoadedConfig } from "../config/load.js";
import { ConfigError } from "../config/validate.js";
import { connectUpstreams, startProxy } from "../proxy/start.js";
import { durationWords } from "../proxy/inject.js";
import type { ToolPolicy, UndoConfig } from "../types.js";
import type { PolicyRegistry } from "../config/registry.js";
import type { UpstreamManager } from "../upstream/manager.js";
import { closest } from "../config/validate.js";

// ---------------------------------------------------------------------------
// Argument parsing, hand-rolled, shared with undo.ts
// ---------------------------------------------------------------------------

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface ParsedArgs {
  config?: string;
  name?: string;
  preset?: string;
  state?: string;
  dryRun: boolean;
  /** Words before "--" that are not options. */
  positionals: string[];
  /** Everything after "--": the upstream command and its arguments. */
  command: string[];
}

const VALUE_FLAGS: Record<string, "config" | "name" | "preset" | "state"> = {
  "--config": "config",
  "-c": "config",
  "--name": "name",
  "--preset": "preset",
  "--state": "state",
};
const BOOL_FLAGS = ["--dry-run"];

export function parseArgs(argv: string[], allowed: string[]): ParsedArgs {
  const out: ParsedArgs = { dryRun: false, positionals: [], command: [] };
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  if (sep !== -1) out.command = argv.slice(sep + 1);
  for (let i = 0; i < head.length; i++) {
    let a = head[i]!;
    let inline: string | undefined;
    if (a.startsWith("--") && a.includes("=")) {
      inline = a.slice(a.indexOf("=") + 1);
      a = a.slice(0, a.indexOf("="));
    }
    if (a.startsWith("-") && a !== "-") {
      if (!allowed.includes(a)) {
        const near = closest(a, allowed);
        throw new UsageError(`Unknown option ${a}.` + (near ? ` Did you mean ${near}?` : "") + " Run mcp-safewrite --help for the options.");
      }
      if (BOOL_FLAGS.includes(a)) {
        if (a === "--dry-run") out.dryRun = true;
        continue;
      }
      const key = VALUE_FLAGS[a];
      if (!key) continue;
      const v = inline ?? head[++i];
      if (v === undefined || v === "" || (inline === undefined && v.startsWith("-"))) throw new UsageError(`${a} needs a value.`);
      out[key] = v;
      continue;
    }
    out.positionals.push(a);
  }
  return out;
}

const log = (line: string) => process.stderr.write(`mcp-safewrite: ${line}\n`);

/** Reads --config or the command after --. Throws UsageError or ConfigError. */
export function loadFromArgs(a: ParsedArgs): { loaded: LoadedConfig; inheritEnvFor: string[] } {
  if (a.config && a.command.length > 0) throw new UsageError("Give either --config FILE or a command after --, not both.");
  if (a.config) {
    if (a.name || a.preset) throw new UsageError("--name and --preset go with a command after --. In a config file, set them per server.");
    return { loaded: loadConfig(a.config), inheritEnvFor: [] };
  }
  if (a.command.length === 0) {
    if (a.positionals.length > 0) {
      throw new UsageError(`Put -- before the server command, for example: mcp-safewrite -- ${a.positionals.join(" ")}`);
    }
    throw new UsageError("Give --config FILE, or the server command after --.");
  }
  const o: Parameters<typeof configFromCommand>[0] = { command: a.command[0]!, args: a.command.slice(1) };
  if (a.name) o.name = a.name;
  if (a.preset) o.preset = a.preset;
  const loaded = configFromCommand(o);
  // The wrapped command ran with the user's environment before. It keeps it.
  return { loaded, inheritEnvFor: Object.keys(loaded.config.servers) };
}

/** Prints a usage or config error and returns the exit code. */
export function reportError(err: unknown): number {
  if (err instanceof UsageError) {
    process.stderr.write(`mcp-safewrite: ${err.message}\n`);
    return 2;
  }
  if (err instanceof ConfigError) {
    process.stderr.write(`mcp-safewrite: ${err.message}\n`);
    return 1;
  }
  process.stderr.write(`mcp-safewrite: ${(err as Error)?.stack ?? String(err)}\n`);
  return 1;
}

export async function runProxy(argv: string[]): Promise<number> {
  let a: ParsedArgs;
  let setup: ReturnType<typeof loadFromArgs>;
  try {
    a = parseArgs(argv, ["--config", "-c", "--name", "--preset", "--state"]);
    if (a.positionals.length > 0 && a.command.length > 0) throw new UsageError(`Unexpected word "${a.positionals[0]}" before --.`);
    setup = loadFromArgs(a);
  } catch (err) {
    return reportError(err);
  }
  process.on("unhandledRejection", (err) => log(`unexpected error: ${(err as Error)?.stack ?? String(err)}`));
  const opts: Parameters<typeof startProxy>[0] = { loaded: setup.loaded, inheritEnvFor: setup.inheritEnvFor, log };
  if (a.state) opts.stateDir = a.state;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  try {
    proxy = await startProxy(opts);
  } catch (err) {
    return reportError(err);
  }
  return new Promise<number>((resolveExit) => {
    let stopping = false;
    const stop = (why: string) => {
      if (stopping) return;
      stopping = true;
      log(`${why}. Stopping.`);
      const hard = setTimeout(() => resolveExit(0), 10_000);
      hard.unref();
      proxy.close().finally(() => {
        clearTimeout(hard);
        resolveExit(0);
      });
    };
    process.stdin.on("end", () => stop("the client closed the connection"));
    process.stdin.on("close", () => stop("the client closed the connection"));
    process.on("SIGINT", () => stop("got SIGINT"));
    process.on("SIGTERM", () => stop("got SIGTERM"));
  });
}

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

export function undoWords(undo: UndoConfig | undefined): string {
  if (undo === undefined) return "none declared";
  if (undo === false) return "not undoable";
  if ("restore" in undo) return `restores the prior value with ${undo.restore.write.tool} (read with ${undo.restore.read.tool})`;
  return `calls ${undo.tool}`;
}

export function repeatWords(p: ToolPolicy, keyArg: boolean): string {
  const parts: string[] = [];
  if (p.unique?.length) parts.push(`once per ${p.unique.join(" + ")}`);
  if (keyArg) parts.push(p.keyWindowMs === null ? "idempotency_key" : `idempotency_key (remembered ${durationWords(p.keyWindowMs)})`);
  if (p.dedupeWindowMs > 0) parts.push(`the same call within ${durationWords(p.dedupeWindowMs)}`);
  else if (!p.unique?.length) parts.push(p.kindSource === "default" ? "no identical-call rule (the name looks like a read)" : "no identical-call rule");
  return parts.join(", or ");
}

function pad(s: string, n: number): string {
  return s.length >= n ? s + " " : s + " ".repeat(n - s.length);
}

/** The check report as text. */
export function formatCheck(registry: PolicyRegistry, upstream: UpstreamManager): string {
  const lines: string[] = [];
  for (const name of registry.servers()) {
    const c = upstream.get(name)!;
    const sc = registry.serverConfig(name)!;
    const where = sc.url ? `HTTP ${sc.url}` : `stdio: ${[sc.command, ...(sc.args ?? [])].join(" ")}`;
    lines.push(`Server "${name}" (${where})`);
    const problem = registry.serverProblem(name);
    if (problem) {
      lines.push(`  Not connected: ${problem}`);
      lines.push("");
      continue;
    }
    const info = c.serverInfo ? `${c.serverInfo.name}${c.serverInfo.version ? " " + c.serverInfo.version : ""}` : "no name given";
    lines.push(`  Connected. The server calls itself ${info}. Protocol: ${c.era === "modern" ? "2026-07-28" : "2025-11-25 (initialize handshake)"}.`);
    const pm = registry.presetFor(name);
    if (pm) lines.push(`  Preset: ${pm.preset.name} (${pm.detail}). Tested against: ${pm.preset.testedAgainst.replace(/\.\s*$/, "")}.`);
    else lines.push(sc.preset === false ? "  Preset: off." : "  Preset: none matched.");
    const absent = registry.presetMissingTools(name);
    if (pm && absent.length > 0) {
      lines.push(`  The preset also has settings for ${absent.length === 1 ? "a tool" : "tools"} this server version does not have: ${absent.join(", ")}. That is normal across versions.`);
    }
    if (sc.inject === false) lines.push("  Injection is off: write tools get no idempotency_key or dry_run argument.");
    const tools = registry.exposedTools().filter((e) => e.server === name);
    if (tools.length === 0) lines.push("  No tools.");
    const width = Math.min(40, Math.max(...tools.map((t) => t.def.name.length), 4) + 2);
    for (const e of tools) {
      const p = e.resolved.policy;
      const shown = e.def.name !== e.tool ? ` (upstream name ${e.tool})` : "";
      lines.push(`  ${pad(e.def.name, width)}${pad(p.kind, 6)}${pad(p.kindSource, 11)}${e.resolved.classification.why}${shown}`);
      if (p.kind === "write") {
        const keyArg = e.injected || p.upstreamHasIdempotencyKey;
        const extra: string[] = [`repeat: ${repeatWords(p, keyArg)}`, `undo: ${undoWords(p.undo)}`, `approval: ${p.approve ? "yes" : "no"}`];
        if (p.lookup) extra.push(`lookup: ${p.lookup.tool}`);
        if (p.dryRun) extra.push(`dry run: ${"arg" in p.dryRun ? `native argument ${p.dryRun.arg}` : `tool ${p.dryRun.tool}`}`);
        if (e.skip === "combinator") extra.push("schema has a root anyOf/oneOf/allOf, so no arguments were added (use preview_write)");
        if (e.skip === "not_object") extra.push("schema is not an object, so no arguments were added (use preview_write)");
        lines.push(`  ${" ".repeat(width)}${extra.join("; ")}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

export const CHECK_USAGE = "mcp-safewrite check (--config FILE | [--name NAME] [--preset NAME] -- <server command>)";

export const CHECK_HELP = `Usage: ${CHECK_USAGE}

Connects to the servers, prints what the proxy decided for every tool (read or
write, and for a write: repeat rule, undo, approval, lookup, dry run), then exits.
Nothing is called and nothing is logged. Exit code 1 when a server did not connect.

  --config, -c FILE  the config to check
  --name NAME        with a command after --: the server name
  --preset NAME      with a command after --: a shipped preset, or "none"
  --help, -h         this text
`;

export async function runCheck(argv: string[]): Promise<number> {
  const sep = argv.indexOf("--");
  if ((sep === -1 ? argv : argv.slice(0, sep)).some((a) => a === "--help" || a === "-h")) {
    process.stdout.write(CHECK_HELP);
    return 0;
  }
  let setup: ReturnType<typeof loadFromArgs>;
  try {
    const a = parseArgs(argv, ["--config", "-c", "--name", "--preset", "--state"]);
    if (a.positionals.length > 0) throw new UsageError(`Unexpected word "${a.positionals[0]}". Usage: ${CHECK_USAGE}`);
    setup = loadFromArgs(a);
  } catch (err) {
    return reportError(err);
  }
  const { registry, upstream } = connectUpstreams(setup.loaded, { inheritEnvFor: setup.inheritEnvFor, log });
  try {
    await upstream.connectAll();
    process.stdout.write(formatCheck(registry, upstream));
    const down = registry.servers().filter((s) => registry.serverProblem(s) !== undefined);
    return down.length > 0 ? 1 : 0;
  } finally {
    await upstream.closeAll();
  }
}
