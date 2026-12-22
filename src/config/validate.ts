/**
 * Shape checks for config files and presets. Every problem becomes one sentence
 * that names the server, the tool and the field.
 */

import { parseDuration } from "./duration.js";
import type { DryRunConfig, LookupConfig, ToolCallSpec, ToolConfig, UndoConfig } from "../types.js";

/** Thrown for a config or preset that cannot be used. The message lists every problem, one per line. */
export class ConfigError extends Error {
  constructor(public readonly problems: string[], intro?: string) {
    super((intro ? intro + "\n" : "") + problems.map((p) => (problems.length > 1 ? "- " + p : p)).join("\n"));
    this.name = "ConfigError";
  }
}

/** Collects problems while a config is checked. */
export class Problems {
  readonly list: string[] = [];
  add(where: string, text: string): void {
    this.list.push(where ? `${where}: ${text}` : capitalize(text));
  }
  throwIfAny(intro?: string): void {
    if (this.list.length > 0) throw new ConfigError(this.list, intro);
  }
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function describeType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "object") return "an object";
  if (typeof v === "string") return `the text ${JSON.stringify(v)}`;
  return `${typeof v} ${String(v)}`;
}

/** Edit distance, for "did you mean". */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[n]!;
}

/** The closest known name, when it is close enough to be a typo. */
export function closest(name: string, known: readonly string[]): string | undefined {
  const lower = name.toLowerCase();
  let best: string | undefined;
  let bestD = Infinity;
  for (const k of known) {
    const d = editDistance(lower, k.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  const limit = Math.max(1, Math.min(3, Math.floor(name.length / 3)));
  return bestD <= limit ? best : undefined;
}

export function checkUnknownFields(
  obj: Record<string, unknown>,
  known: readonly string[],
  where: string,
  problems: Problems,
  what = "field",
): void {
  for (const key of Object.keys(obj)) {
    if (known.includes(key)) continue;
    const near = closest(key, known);
    problems.add(
      where,
      `unknown ${what} "${key}".` + (near ? ` Did you mean "${near}"?` : ` Known ${what}s: ${known.join(", ")}.`),
    );
  }
}

export function checkString(v: unknown, field: string, where: string, problems: Problems): v is string {
  if (typeof v === "string" && v.trim() !== "") return true;
  problems.add(where, `"${field}" must be a non-empty text, got ${describeType(v)}.`);
  return false;
}

export function checkBoolean(v: unknown, field: string, where: string, problems: Problems): v is boolean {
  if (typeof v === "boolean") return true;
  problems.add(where, `"${field}" must be true or false, got ${describeType(v)}.`);
  return false;
}

export function checkStringList(v: unknown, field: string, where: string, problems: Problems, example: string): v is string[] {
  if (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== "")) return true;
  problems.add(where, `"${field}" must be a list of texts, like ${example}. Got ${describeType(v)}.`);
  return false;
}

export function checkStringMap(v: unknown, field: string, where: string, problems: Problems): v is Record<string, string> {
  if (isPlainObject(v) && Object.values(v).every((x) => typeof x === "string")) return true;
  problems.add(where, `"${field}" must be an object of names to texts, like {"API_KEY": "\${API_KEY}"}. Got ${describeType(v)}.`);
  return false;
}

export function checkDuration(v: unknown, field: string, where: string, problems: Problems): boolean {
  if (typeof v !== "number" && typeof v !== "string") {
    problems.add(where, `"${field}" must be a number of milliseconds or a duration like "90s" or "5m". Got ${describeType(v)}.`);
    return false;
  }
  try {
    parseDuration(v, `"${field}"`);
    return true;
  } catch (err) {
    problems.add(where, (err as Error).message);
    return false;
  }
}

/** A duration, or "forever". */
export function checkKeyWindow(v: unknown, field: string, where: string, problems: Problems): boolean {
  if (typeof v === "string" && v.trim().toLowerCase() === "forever") return true;
  if (typeof v !== "number" && typeof v !== "string") {
    problems.add(where, `"${field}" must be a duration like "24h", a number of milliseconds, or "forever". Got ${describeType(v)}.`);
    return false;
  }
  return checkDuration(v, field, where, problems);
}

const TOOL_FIELDS = ["kind", "unique", "approve", "dryRun", "undo", "stays", "lookup", "redact", "timeout", "dedupeWindow", "keyWindow", "note"] as const;

function checkCallSpec(v: unknown, field: string, where: string, problems: Problems): v is ToolCallSpec {
  if (!isPlainObject(v)) {
    problems.add(where, `"${field}" must be an object like {"tool": "get_item", "args": {"id": "$args.id"}}. Got ${describeType(v)}.`);
    return false;
  }
  checkUnknownFields(v, ["tool", "args"], `${where}, "${field}"`, problems);
  return checkString(v["tool"], `${field}.tool`, where, problems);
}

/** Checks one tool entry of a server config or a preset. */
export function validateToolConfig(v: unknown, where: string, problems: Problems): v is ToolConfig {
  if (!isPlainObject(v)) {
    problems.add(where, `a tool entry must be an object, got ${describeType(v)}.`);
    return false;
  }
  const before = problems.list.length;
  checkUnknownFields(v, TOOL_FIELDS, where, problems);
  if (v["kind"] !== undefined && v["kind"] !== "read" && v["kind"] !== "write") {
    problems.add(where, `"kind" must be "read" or "write", got ${describeType(v["kind"])}.`);
  }
  if (v["unique"] !== undefined) checkStringList(v["unique"], "unique", where, problems, '["order_id"]');
  if (v["approve"] !== undefined) checkBoolean(v["approve"], "approve", where, problems);
  if (v["stays"] !== undefined) checkStringList(v["stays"], "stays", where, problems, '["The email was delivered to $args.to."]');
  if (v["redact"] !== undefined) checkStringList(v["redact"], "redact", where, problems, '["card_number"]');
  if (v["timeout"] !== undefined) checkDuration(v["timeout"], "timeout", where, problems);
  if (v["dedupeWindow"] !== undefined) checkDuration(v["dedupeWindow"], "dedupeWindow", where, problems);
  if (v["keyWindow"] !== undefined) checkKeyWindow(v["keyWindow"], "keyWindow", where, problems);
  if (v["note"] !== undefined) checkString(v["note"], "note", where, problems);
  if (v["dryRun"] !== undefined) validateDryRun(v["dryRun"], where, problems);
  if (v["undo"] !== undefined) validateUndo(v["undo"], where, problems);
  if (v["lookup"] !== undefined) validateLookup(v["lookup"], where, problems);
  return problems.list.length === before;
}

function validateDryRun(v: unknown, where: string, problems: Problems): v is DryRunConfig {
  if (isPlainObject(v) && typeof v["arg"] === "string") {
    checkUnknownFields(v, ["arg", "value"], `${where}, "dryRun"`, problems);
    return true;
  }
  if (isPlainObject(v) && typeof v["tool"] === "string") {
    checkUnknownFields(v, ["tool", "args"], `${where}, "dryRun"`, problems);
    return true;
  }
  problems.add(
    where,
    `"dryRun" must be {"arg": "dry_run", "value": true} for a tool with its own dry-run argument, or {"tool": "validate_x", "args": {...}} for a separate check tool. Got ${describeType(v)}.`,
  );
  return false;
}

function validateUndo(v: unknown, where: string, problems: Problems): v is UndoConfig {
  if (v === false) return true;
  if (isPlainObject(v) && "restore" in v) {
    checkUnknownFields(v, ["restore"], `${where}, "undo"`, problems);
    const r = v["restore"];
    if (!isPlainObject(r)) {
      problems.add(where, `"undo.restore" must be {"read": {...}, "write": {...}}, got ${describeType(r)}.`);
      return false;
    }
    checkUnknownFields(r, ["read", "write"], `${where}, "undo.restore"`, problems);
    const a = checkCallSpec(r["read"], "undo.restore.read", where, problems);
    const b = checkCallSpec(r["write"], "undo.restore.write", where, problems);
    return a && b;
  }
  if (isPlainObject(v) && "tool" in v) return checkCallSpec(v, "undo", where, problems);
  problems.add(
    where,
    `"undo" must be false, {"tool": "void_invoice", "args": {...}}, or {"restore": {"read": {...}, "write": {...}}}. Got ${describeType(v)}.`,
  );
  return false;
}

function validateLookup(v: unknown, where: string, problems: Problems): v is LookupConfig {
  if (!isPlainObject(v)) {
    problems.add(where, `"lookup" must be an object like {"tool": "find_invoice", "args": {"order_id": "$args.order_id"}}. Got ${describeType(v)}.`);
    return false;
  }
  checkUnknownFields(v, ["tool", "args", "found", "settle"], `${where}, "lookup"`, problems);
  const ok = checkString(v["tool"], "lookup.tool", where, problems);
  if (v["settle"] !== undefined) checkDuration(v["settle"], "lookup.settle", where, problems);
  if (v["found"] !== undefined) checkString(v["found"], "lookup.found", where, problems);
  return ok;
}
