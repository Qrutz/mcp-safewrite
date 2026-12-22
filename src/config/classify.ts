/**
 * Read or write, and the full policy of one upstream tool. DESIGN sections 3 and 4.
 */

import { DEFAULTS, type KindSource, type Preset, type SafewriteConfig, type ServerConfig, type ToolConfig, type ToolPolicy } from "../types.js";
import { parseDuration, parseKeyWindow } from "./duration.js";

/** The parts of an upstream tool definition that classification reads. */
export interface ToolShape {
  name: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; [k: string]: unknown };
}

export interface Classification {
  kind: "read" | "write";
  source: KindSource;
  /** In words: why. */
  why: string;
}

/** Glob with * and ?. Whole-name match, case sensitive. */
export function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .split("")
        .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
        .join("") +
      "$",
    "s",
  );
  return re.test(name);
}

function firstGlob(patterns: string[] | undefined, name: string): string | undefined {
  return patterns?.find((p) => globMatch(p, name));
}

/** Words a read-looking tool name starts with. DESIGN section 4. */
export const READ_WORDS = [
  "get",
  "list",
  "read",
  "search",
  "find",
  "query",
  "fetch",
  "show",
  "describe",
  "check",
  "count",
  "status",
  "view",
  "lookup",
  "whoami",
  "ping",
  "echo",
] as const;

/** Splits a tool name on "_", "-", "." and camelCase. "getUser_byID" gives ["get", "user", "by", "id"]. */
export function splitWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_.\-/:]+/)
    .filter((w) => w !== "")
    .map((w) => w.toLowerCase());
}

export function isReadLookingName(name: string): boolean {
  const first = splitWords(name)[0];
  return first !== undefined && (READ_WORDS as readonly string[]).includes(first);
}

/**
 * First match wins:
 * 1. config: the tool's own kind, then the server's writes and reads globs (writes wins when both match),
 * 2. the preset: its tool entry, then its writes and reads globs,
 * 3. readOnlyHint: true (unless trustAnnotations is false),
 * 4. write.
 */
export function classifyTool(tool: ToolShape, server: ServerConfig, preset?: Preset): Classification {
  const name = tool.name;
  const entry = server.tools?.[name];
  const own = entry?.kind;
  if (own) return { kind: own, source: "config", why: `the config sets kind "${own}" for this tool` };
  // A tool entry that asks for approval, or declares a key, an undo, a lookup or a dry
  // run, is about a write. An annotation from the upstream must not switch that off.
  const writeOnly = entry ? WRITE_ONLY_FIELDS.filter((f) => (f === "approve" ? entry.approve === true : entry[f] !== undefined)) : [];
  if (writeOnly.length > 0) {
    return { kind: "write", source: "config", why: `the config sets ${writeOnly.map((f) => `"${f}"`).join(", ")} for this tool, which only a write has` };
  }
  const w = firstGlob(server.writes, name);
  if (w) return { kind: "write", source: "config", why: `the config lists it in "writes" (${w})` };
  const r = firstGlob(server.reads, name);
  if (r) return { kind: "read", source: "config", why: `the config lists it in "reads" (${r})` };
  if (preset) {
    const pk = preset.tools?.[name]?.kind;
    if (pk) return { kind: pk, source: "preset", why: `the ${preset.name} preset sets kind "${pk}"` };
    const pw = firstGlob(preset.writes, name);
    if (pw) return { kind: "write", source: "preset", why: `the ${preset.name} preset lists it in "writes" (${pw})` };
    const pr = firstGlob(preset.reads, name);
    if (pr) return { kind: "read", source: "preset", why: `the ${preset.name} preset lists it in "reads" (${pr})` };
  }
  if (tool.annotations?.readOnlyHint === true) {
    if (server.trustAnnotations === false) {
      return { kind: "write", source: "default", why: `the server marks it read-only, but trustAnnotations is false, so it counts as a write` };
    }
    return { kind: "read", source: "annotation", why: `the server marks it read-only (readOnlyHint)` };
  }
  return { kind: "write", source: "default", why: `nothing marks it as a read, so it counts as a write` };
}

/** Tool settings that only make sense for a write. A config entry that has one makes the tool a write. */
const WRITE_ONLY_FIELDS = ["approve", "unique", "undo", "lookup", "dryRun", "stays"] as const;

export interface ResolvedTool {
  policy: ToolPolicy;
  classification: Classification;
  /** The merged tool settings (preset entry, then config entry). */
  merged: ToolConfig;
  /** One sentence for the agent, from the preset or config. */
  note?: string;
  /** Sentences for stderr. */
  warnings: string[];
}

function durationOf(v: number | string | undefined, what: string): number | undefined {
  return v === undefined ? undefined : parseDuration(v, what);
}

export function schemaProperties(schema: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const p = schema?.["properties"];
  return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : undefined;
}

/**
 * Builds the policy of one tool. Merge order: built-in defaults (with the
 * config's top-level dedupeWindow), the preset's tool entry, server-level
 * config, tool-level config.
 */
export function resolveTool(args: {
  serverName: string;
  server: ServerConfig;
  tool: ToolShape;
  preset?: Preset;
  /** This proxy process already classified the tool as a write. An annotation alone does not turn it into a read. */
  wasWrite?: boolean;
  config?: Pick<SafewriteConfig, "dedupeWindow" | "keyWindow">;
}): ResolvedTool {
  const { serverName, server, tool, preset } = args;
  const warnings: string[] = [];
  let classification = classifyTool(tool, server, preset);
  if (args.wasWrite && classification.kind === "read" && classification.source === "annotation") {
    classification = {
      kind: "write",
      source: "default",
      why: "the server now marks it read-only, but it was a write when this proxy started, so it stays a write until the proxy restarts",
    };
    warnings.push(
      `Server "${serverName}", tool "${tool.name}": the server now marks this tool read-only (readOnlyHint), and it was a write before. It stays a write, so approval, keys and the log still apply. To make it a read, set "kind": "read" for it in the config and restart.`,
    );
  }
  const pTool: ToolConfig = preset?.tools?.[tool.name] ?? {};
  const cTool: ToolConfig = server.tools?.[tool.name] ?? {};
  const merged: ToolConfig = { ...pTool, ...cTool };
  const redact = [...new Set([...(pTool.redact ?? []), ...(cTool.redact ?? [])])];
  if (redact.length > 0) merged.redact = redact;
  else delete merged.redact;
  const where = `Server "${serverName}", tool "${tool.name}"`;
  const kind = classification.kind;

  // timeout
  let timeoutMs: number = kind === "read" ? DEFAULTS.readTimeoutMs : DEFAULTS.writeTimeoutMs;
  timeoutMs = durationOf(pTool.timeout, `${where}: the preset timeout`) ?? timeoutMs;
  timeoutMs = durationOf(server.timeout, `Server "${serverName}": timeout`) ?? timeoutMs;
  timeoutMs = durationOf(cTool.timeout, `${where}: timeout`) ?? timeoutMs;

  // dedupe window
  let dedupeWindowMs: number = DEFAULTS.dedupeWindowMs;
  dedupeWindowMs = durationOf(args.config?.dedupeWindow, "dedupeWindow") ?? dedupeWindowMs;
  dedupeWindowMs = durationOf(pTool.dedupeWindow, `${where}: the preset dedupeWindow`) ?? dedupeWindowMs;
  dedupeWindowMs = durationOf(server.dedupeWindow, `Server "${serverName}": dedupeWindow`) ?? dedupeWindowMs;
  if (classification.source === "default" && isReadLookingName(tool.name)) dedupeWindowMs = 0;
  dedupeWindowMs = durationOf(cTool.dedupeWindow, `${where}: dedupeWindow`) ?? dedupeWindowMs;
  if (kind === "read") dedupeWindowMs = 0;

  // caller key window: later levels win, "forever" is null
  let keyWindowMs: number | null = DEFAULTS.keyWindowMs;
  const keyWindows: Array<[number | string | undefined, string]> = [
    [args.config?.keyWindow, "keyWindow"],
    [pTool.keyWindow, `${where}: the preset keyWindow`],
    [server.keyWindow, `Server "${serverName}": keyWindow`],
    [cTool.keyWindow, `${where}: keyWindow`],
  ];
  for (const [v, what] of keyWindows) if (v !== undefined) keyWindowMs = parseKeyWindow(v, what);

  // approval
  let approve = pTool.approve ?? false;
  if (server.approve === "writes") approve = true;
  else if (server.approve === false) approve = false;
  if (cTool.approve !== undefined) approve = cTool.approve;
  if (kind === "read") approve = false;

  const props = schemaProperties(tool.inputSchema);
  if (merged.unique && props) {
    for (const u of merged.unique) {
      const head = u.split(".")[0]!;
      if (!(head in props)) {
        warnings.push(
          `${where}: "unique" names the argument "${u}", but the tool's input schema has no property "${head}". Calls without it get no declared key.`,
        );
      }
    }
  }

  const policy: ToolPolicy = {
    server: serverName,
    tool: tool.name,
    kind,
    kindSource: classification.source,
    dedupeWindowMs,
    keyWindowMs,
    approve,
    timeoutMs,
    upstreamHasIdempotencyKey: props !== undefined && "idempotency_key" in props,
    upstreamHasDryRun: props !== undefined && "dry_run" in props,
    upstreamHasCamelDryRun: props !== undefined && "dryRun" in props,
  };
  if (kind === "write") {
    if (merged.unique) policy.unique = [...merged.unique];
    if (merged.dryRun !== undefined) policy.dryRun = merged.dryRun;
    if (merged.undo !== undefined) policy.undo = merged.undo;
    if (merged.stays) policy.stays = [...merged.stays];
    if (merged.lookup) {
      // The settle time reaches core as milliseconds.
      policy.lookup = { ...merged.lookup, settle: durationOf(merged.lookup.settle, `${where}: lookup.settle`) ?? DEFAULTS.lookupSettleMs };
    }
  }
  if (merged.redact) policy.redact = [...merged.redact];
  const out: ResolvedTool = { policy, classification, merged, warnings };
  if (merged.note) out.note = merged.note;
  return out;
}

/**
 * Tools a preset has settings for that this server does not list. Server versions
 * differ, so this is normal and is not a warning. `check` shows it in one line.
 */
export function presetMissingTools(server: ServerConfig, preset: Preset | undefined, toolNames: Set<string>): string[] {
  if (!preset) return [];
  return Object.keys(preset.tools ?? {}).filter((t) => !toolNames.has(t) && !server.tools?.[t]);
}

/** Tool names a config mentions that the server does not have. One sentence each. */
export function missingToolWarnings(serverName: string, server: ServerConfig, preset: Preset | undefined, toolNames: Set<string>): string[] {
  const out: string[] = [];
  for (const t of Object.keys(server.tools ?? {})) {
    if (!toolNames.has(t)) out.push(`Server "${serverName}": the config has settings for tool "${t}", but the server has no tool by that name.`);
  }
  const refs: Array<[string, string, string]> = [];
  const collect = (owner: string, tc: ToolConfig) => {
    if (tc.lookup) refs.push([owner, "lookup", tc.lookup.tool]);
    if (tc.undo && "tool" in tc.undo) refs.push([owner, "undo", tc.undo.tool]);
    if (tc.undo && "restore" in tc.undo) {
      refs.push([owner, "undo.restore.read", tc.undo.restore.read.tool]);
      refs.push([owner, "undo.restore.write", tc.undo.restore.write.tool]);
    }
    if (tc.dryRun && "tool" in tc.dryRun) refs.push([owner, "dryRun", tc.dryRun.tool]);
  };
  for (const [t, tc] of Object.entries(server.tools ?? {})) if (toolNames.has(t)) collect(t, tc);
  for (const [owner, field, ref] of refs) {
    if (!toolNames.has(ref)) out.push(`Server "${serverName}", tool "${owner}": "${field}" names the tool "${ref}", which this server does not have.`);
  }
  return out;
}
