/**
 * Reads the config file, or builds a config from the zero-config command line
 * form, and checks every field.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SafewriteConfig, ServerConfig, ToolConfig } from "../types.js";
import { parseJsonc } from "./jsonc.js";
import {
  checkKeyWindow,
  Problems,
  checkBoolean,
  checkDuration,
  checkString,
  checkStringList,
  checkStringMap,
  checkUnknownFields,
  closest,
  describeType,
  isPlainObject,
  validateToolConfig,
} from "./validate.js";
import { presetNames } from "./presets.js";
import { deriveServerName } from "./commandline.js";

export { deriveServerName, packagesInCommandLine, stripVersion } from "./commandline.js";

export { ConfigError } from "./validate.js";

export interface LoadedConfig {
  config: SafewriteConfig;
  /** Absolute path of the config file. Undefined for the command line form. */
  file?: string;
  /** Directory that relative paths in the config are resolved against. */
  dir: string;
}

export interface LoadOptions {
  /** Where ${VAR} values come from. Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** Known preset names. Default: the shipped presets. */
  presets?: readonly string[];
}

const TOP_FIELDS = ["servers", "mcpServers", "state", "retention", "dedupeWindow", "keyWindow", "approval", "notes", "$schema"] as const;
const SERVER_FIELDS = [
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "preset",
  "reads",
  "writes",
  "trustAnnotations",
  "approve",
  "inject",
  "scope",
  "dedupeWindow",
  "keyWindow",
  "timeout",
  "tools",
  // Accepted so a block copied from a client config works as is.
  "type",
  "disabled",
] as const;
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Reads and checks one config file. Throws ConfigError with every problem found. */
export function loadConfig(file: string, opts: LoadOptions = {}): LoadedConfig {
  const path = resolve(file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const problems = new Problems();
    problems.add("", code === "ENOENT" ? `the config file ${path} does not exist.` : `the config file ${path} could not be read: ${(err as Error).message}`);
    problems.throwIfAny();
    throw err;
  }
  let raw: unknown;
  try {
    raw = parseJsonc(text, `The config file ${path}`);
  } catch (err) {
    const problems = new Problems();
    problems.add("", (err as Error).message);
    problems.throwIfAny();
    throw err;
  }
  const config = parseConfig(raw, { ...opts, intro: `The config file ${path} has problems:` });
  return { config, file: path, dir: dirname(path) };
}

/** Checks a config object and expands ${VAR} references. Throws ConfigError. */
export function parseConfig(raw: unknown, opts: LoadOptions & { intro?: string } = {}): SafewriteConfig {
  const env = opts.env ?? process.env;
  const known = opts.presets ?? safePresetNames();
  const problems = new Problems();
  if (!isPlainObject(raw)) {
    problems.add("", `the config must be a JSON object with a "servers" section, got ${describeType(raw)}.`);
    problems.throwIfAny(opts.intro);
  }
  const top = raw as Record<string, unknown>;
  checkUnknownFields(top, TOP_FIELDS, "The config", problems);

  if (top["servers"] !== undefined && top["mcpServers"] !== undefined) {
    problems.add("", `the config has both "servers" and "mcpServers". Use one of them.`);
  }
  const serversRaw = top["servers"] ?? top["mcpServers"];
  const servers: Record<string, ServerConfig> = {};
  if (serversRaw === undefined) {
    problems.add("", `the config has no "servers" section. Add one, like {"servers": {"billing": {"command": "npx", "args": ["-y", "billing-mcp"]}}}.`);
  } else if (!isPlainObject(serversRaw)) {
    problems.add("", `"servers" must be an object of server names to server settings, got ${describeType(serversRaw)}.`);
  } else {
    for (const [name, s] of Object.entries(serversRaw)) {
      const parsed = parseServer(name, s, env, known, problems);
      if (parsed) servers[name] = parsed;
    }
    if (Object.keys(serversRaw).length === 0) problems.add("", `"servers" is empty. List at least one server.`);
  }

  const config: SafewriteConfig = { servers };
  if (top["state"] !== undefined && checkString(top["state"], "state", "The config", problems)) config.state = top["state"] as string;
  if (top["retention"] !== undefined) {
    const r = top["retention"];
    if (typeof r === "string" && r.trim().toLowerCase() === "forever") config.retention = r;
    else if (typeof r === "string" && checkDuration(r, "retention", "The config", problems)) config.retention = r;
    else if (typeof r !== "string") problems.add("The config", `"retention" must be a duration like "30d" or "forever", got ${describeType(r)}.`);
  }
  if (top["dedupeWindow"] !== undefined && checkDuration(top["dedupeWindow"], "dedupeWindow", "The config", problems)) {
    config.dedupeWindow = top["dedupeWindow"] as number | string;
  }
  if (top["keyWindow"] !== undefined && checkKeyWindow(top["keyWindow"], "keyWindow", "The config", problems)) {
    config.keyWindow = top["keyWindow"] as number | string;
  }
  if (top["notes"] !== undefined && checkBoolean(top["notes"], "notes", "The config", problems)) config.notes = top["notes"] as boolean;
  if (top["approval"] !== undefined) {
    const a = top["approval"];
    if (!isPlainObject(a)) {
      problems.add("The config", `"approval" must be an object like {"wait": "45s", "timeout": "10m"}, got ${describeType(a)}.`);
    } else {
      checkUnknownFields(a, ["wait", "timeout"], `The config, "approval"`, problems);
      config.approval = {};
      if (a["wait"] !== undefined && checkDuration(a["wait"], "approval.wait", "The config", problems)) config.approval.wait = a["wait"] as string;
      if (a["timeout"] !== undefined && checkDuration(a["timeout"], "approval.timeout", "The config", problems)) {
        config.approval.timeout = a["timeout"] as string;
      }
    }
  }
  problems.throwIfAny(opts.intro);
  return config;
}

function safePresetNames(): string[] {
  try {
    return presetNames();
  } catch {
    return [];
  }
}

function parseServer(
  name: string,
  s: unknown,
  env: NodeJS.ProcessEnv,
  presets: readonly string[],
  problems: Problems,
): ServerConfig | undefined {
  const where = `Server "${name}"`;
  if (!SERVER_NAME.test(name)) {
    problems.add(where, `the name may hold letters, digits, "_", "-" and ".", and must start with a letter or digit.`);
  }
  if (!isPlainObject(s)) {
    problems.add(where, `the settings must be an object with "command" or "url", got ${describeType(s)}.`);
    return undefined;
  }
  checkUnknownFields(s, SERVER_FIELDS, where, problems);
  if (s["disabled"] === true) return undefined;

  const out: ServerConfig = {};
  const hasCommand = s["command"] !== undefined;
  const hasUrl = s["url"] !== undefined;
  if (hasCommand && hasUrl) problems.add(where, `has both "command" and "url". A server is either a command to start (stdio) or a URL (HTTP), not both.`);
  if (!hasCommand && !hasUrl) problems.add(where, `needs "command" (a program to start) or "url" (an HTTP server).`);

  if (s["type"] !== undefined) {
    const t = s["type"];
    const ok = ["stdio", "http", "streamable-http", "streamableHttp", "sse"];
    if (typeof t !== "string" || !ok.includes(t)) problems.add(where, `"type" must be one of ${ok.join(", ")}, got ${describeType(t)}.`);
    else if (t === "stdio" && hasUrl) problems.add(where, `"type" is "stdio" but the server has a "url".`);
    else if (t !== "stdio" && hasCommand) problems.add(where, `"type" is "${t}" but the server has a "command".`);
  }

  if (hasCommand && checkString(s["command"], "command", where, problems)) out.command = s["command"] as string;
  if (s["args"] !== undefined && checkStringList(s["args"], "args", where, problems, '["-y", "some-mcp-server"]')) {
    if (!hasCommand) problems.add(where, `"args" only applies to a server started with "command".`);
    out.args = (s["args"] as string[]).map((a, i) => expandVars(a, env, `${where}, args[${i}]`, problems));
  }
  if (s["env"] !== undefined && checkStringMap(s["env"], "env", where, problems)) {
    if (!hasCommand) problems.add(where, `"env" only applies to a server started with "command". For an HTTP server use "headers".`);
    out.env = mapValues(s["env"] as Record<string, string>, (v, k) => expandVars(v, env, `${where}, env ${k}`, problems));
  }
  if (s["cwd"] !== undefined && checkString(s["cwd"], "cwd", where, problems)) out.cwd = s["cwd"] as string;
  if (hasUrl && checkString(s["url"], "url", where, problems)) {
    const url = expandVars(s["url"] as string, env, `${where}, url`, problems);
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") problems.add(where, `"url" must start with http:// or https://, got "${url}".`);
    } catch {
      if (!url.includes("${")) problems.add(where, `"url" is not a valid URL: "${url}".`);
    }
    out.url = url;
  }
  if (s["headers"] !== undefined && checkStringMap(s["headers"], "headers", where, problems)) {
    if (!hasUrl) problems.add(where, `"headers" only applies to an HTTP server with "url". For a command use "env".`);
    out.headers = mapValues(s["headers"] as Record<string, string>, (v, k) => expandVars(v, env, `${where}, header ${k}`, problems));
  }
  if (s["preset"] !== undefined) {
    const p = s["preset"];
    if (p === false) out.preset = false;
    else if (typeof p === "string" && p.trim() !== "") {
      if (presets.length > 0 && !presets.includes(p)) {
        const near = closest(p, presets);
        problems.add(where, `"preset" is "${p}", which is not a shipped preset.` + (near ? ` Did you mean "${near}"?` : ` Known presets: ${presets.join(", ")}.`));
      } else if (presets.length === 0) {
        problems.add(where, `"preset" is "${p}", but no presets are installed.`);
      }
      out.preset = p;
    } else problems.add(where, `"preset" must be the name of a shipped preset or false, got ${describeType(p)}.`);
  }
  if (s["reads"] !== undefined && checkStringList(s["reads"], "reads", where, problems, '["get_*", "list_*"]')) out.reads = s["reads"] as string[];
  if (s["writes"] !== undefined && checkStringList(s["writes"], "writes", where, problems, '["create_*", "send_*"]')) out.writes = s["writes"] as string[];
  if (s["trustAnnotations"] !== undefined && checkBoolean(s["trustAnnotations"], "trustAnnotations", where, problems)) {
    out.trustAnnotations = s["trustAnnotations"] as boolean;
  }
  if (s["approve"] !== undefined) {
    if (s["approve"] === "writes" || s["approve"] === false) out.approve = s["approve"];
    else problems.add(where, `"approve" must be "writes" (every write waits for a person) or false, got ${describeType(s["approve"])}.`);
  }
  if (s["inject"] !== undefined && checkBoolean(s["inject"], "inject", where, problems)) out.inject = s["inject"] as boolean;
  if (s["scope"] !== undefined && checkString(s["scope"], "scope", where, problems)) out.scope = s["scope"] as string;
  if (s["dedupeWindow"] !== undefined && checkDuration(s["dedupeWindow"], "dedupeWindow", where, problems)) {
    out.dedupeWindow = s["dedupeWindow"] as number | string;
  }
  if (s["keyWindow"] !== undefined && checkKeyWindow(s["keyWindow"], "keyWindow", where, problems)) {
    out.keyWindow = s["keyWindow"] as number | string;
  }
  if (s["timeout"] !== undefined && checkDuration(s["timeout"], "timeout", where, problems)) out.timeout = s["timeout"] as number | string;
  if (s["tools"] !== undefined) {
    const t = s["tools"];
    if (!isPlainObject(t)) {
      problems.add(where, `"tools" must be an object of tool names to tool settings, got ${describeType(t)}.`);
    } else {
      const tools: Record<string, ToolConfig> = {};
      for (const [toolName, tc] of Object.entries(t)) {
        if (validateToolConfig(tc, `Server "${name}", tool "${toolName}"`, problems)) tools[toolName] = tc as ToolConfig;
      }
      out.tools = tools;
    }
  }
  return out;
}

function mapValues(o: Record<string, string>, f: (v: string, k: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) out[k] = f(v, k);
  return out;
}

/**
 * Expands ${VAR} and ${VAR:-default} from the proxy's environment. A missing
 * variable without a default is a problem that names the variable and where it is used.
 */
export function expandVars(value: string, env: NodeJS.ProcessEnv, where: string, problems: Problems): string {
  return value.replace(/\$\{([^}]*)\}/g, (whole, inner: string) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/s.exec(inner);
    if (!m) {
      problems.add(where, `"${whole}" is not a variable reference. Use \${NAME} or \${NAME:-default}.`);
      return whole;
    }
    const name = m[1]!;
    const fallback = m[2];
    const v = env[name];
    if (fallback !== undefined) return v === undefined || v === "" ? fallback : v;
    if (v === undefined) {
      problems.add(where, `uses \${${name}}, but ${name} is not set in the environment of mcp-safewrite. Set it, or write \${${name}:-default}.`);
      return "";
    }
    return v;
  });
}

// ---------------------------------------------------------------------------
// Zero config: mcp-safewrite [--name N] [--preset P] -- <command> [args...]
// ---------------------------------------------------------------------------

export interface CommandLineServer {
  command: string;
  args: string[];
  name?: string;
  preset?: string;
  state?: string;
}

/** The config for the zero-config form: one stdio server. */
export function configFromCommand(o: CommandLineServer, opts: LoadOptions = {}): LoadedConfig {
  const problems = new Problems();
  if (o.command.trim() === "") problems.add("", "the command after -- is empty.");
  const name = o.name ?? deriveServerName(o.command, o.args);
  if (!SERVER_NAME.test(name)) {
    problems.add(`--name "${name}"`, `the name may hold letters, digits, "_", "-" and ".", and must start with a letter or digit.`);
  }
  // Arguments are passed as given. ${VAR} is not expanded here: the shell already did that.
  const server: ServerConfig = { command: o.command, args: [...o.args] };
  if (o.preset !== undefined) {
    if (o.preset === "false" || o.preset === "none") server.preset = false;
    else {
      const known = opts.presets ?? safePresetNames();
      if (!known.includes(o.preset)) {
        const near = closest(o.preset, known);
        problems.add(
          `--preset "${o.preset}"`,
          "this is not a shipped preset." + (near ? ` Did you mean "${near}"?` : known.length ? ` Known presets: ${known.join(", ")}.` : " No presets are installed."),
        );
      }
      server.preset = o.preset;
    }
  }
  problems.throwIfAny();
  const config: SafewriteConfig = { servers: { [name]: server } };
  if (o.state !== undefined) config.state = o.state;
  return { config, dir: process.cwd() };
}
