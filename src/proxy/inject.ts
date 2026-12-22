/**
 * The tool definitions the agent sees. Write tools gain `idempotency_key` and
 * `dry_run` (DESIGN section 2) and one sentence in the description, and lose
 * their `outputSchema`. Read tools pass through unchanged. The upstream object is never changed.
 */

import { DEFAULTS, DRY_RUN_ARG, KEY_ARG, type ToolPolicy } from "../types.js";

/** A tool definition as it travels over MCP. Fields the proxy does not know are kept. */
export interface ToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  [k: string]: unknown;
}

export const KEY_ARG_DESCRIPTION =
  'Optional. A name for this one intended write, for example "invoice-for-order-1042". The same key with the same arguments returns the first result and sends nothing. Use the same key when you retry. A key is remembered for 24 hours.';

/** The key description for a tool, with the tool's own key window in it. */
export function keyArgDescription(keyWindowMs: number | null): string {
  if (keyWindowMs === DEFAULTS.keyWindowMs) return KEY_ARG_DESCRIPTION;
  const held = keyWindowMs === null ? "A key is remembered with no time limit." : `A key is remembered for ${durationWords(keyWindowMs)}.`;
  return KEY_ARG_DESCRIPTION.replace("A key is remembered for 24 hours.", held);
}
export const DRY_RUN_ARG_DESCRIPTION = "Optional. true previews this call: shows exactly what would be sent and sends nothing.";

export type InjectSkipReason = "read" | "inject_off" | "combinator" | "not_object";

/** Why nothing is added to a schema, or undefined when the arguments can be added. */
export function injectSkipReason(schema: unknown, kind: "read" | "write", injectOn: boolean): InjectSkipReason | undefined {
  if (kind === "read") return "read";
  if (!injectOn) return "inject_off";
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return "not_object";
  const s = schema as Record<string, unknown>;
  if ("anyOf" in s || "oneOf" in s || "allOf" in s) return "combinator";
  if (s["type"] !== "object") return "not_object";
  return undefined;
}

export function durationWords(ms: number): string {
  const units: Array<[number, string]> = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1000, "second"],
  ];
  for (const [size, word] of units) {
    if (ms >= size && ms % size === 0) {
      const n = ms / size;
      return `${n} ${word}${n === 1 ? "" : "s"}`;
    }
  }
  if (ms >= 1000) return `${Math.round(ms / 1000)} seconds`;
  return `${ms} ms`;
}

function joinWords(list: string[]): string {
  if (list.length <= 1) return list.join("");
  return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
}

/** The sentence added to a write tool's description, or undefined when there is nothing to say. */
export function writeSentence(policy: ToolPolicy, keyArgAvailable: boolean, note?: string): string | undefined {
  const parts: string[] = [];
  if (policy.unique && policy.unique.length > 0) {
    parts.push(`Safe to repeat: runs once per ${joinWords(policy.unique)}, and a repeat returns the first result.`);
  } else if (keyArgAvailable) {
    parts.push(`Safe to repeat: a retry with the same ${KEY_ARG} runs once.`);
  } else if (policy.dedupeWindowMs > 0) {
    parts.push(`Safe to repeat: the same call within ${durationWords(policy.dedupeWindowMs)} runs once.`);
  }
  if (policy.approve) parts.push("Asks a person first.");
  if (note) parts.push(note.trim());
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export interface ExposedTool {
  def: ToolDef;
  /** True when idempotency_key or dry_run was added to the schema. */
  injected: boolean;
  skip?: InjectSkipReason;
}

/**
 * Builds the definition the agent sees. Read tools: the upstream definition,
 * renamed only when the exposed name differs. Write tools: a copy with the two
 * arguments added (unless skipped) and one sentence appended.
 */
export function exposeTool(upstream: ToolDef, policy: ToolPolicy, opts: { exposedName: string; inject: boolean; note?: string }): ExposedTool {
  if (policy.kind === "read") {
    const def = opts.exposedName === upstream.name ? upstream : { ...upstream, name: opts.exposedName };
    return { def, injected: false, skip: "read" };
  }
  const skip = injectSkipReason(upstream.inputSchema, policy.kind, opts.inject);
  let inputSchema = upstream.inputSchema;
  let injected = false;
  if (skip === undefined) {
    const props = (upstream.inputSchema["properties"] ?? {}) as Record<string, unknown>;
    const nextProps: Record<string, unknown> = { ...props };
    if (!(KEY_ARG in props)) {
      nextProps[KEY_ARG] = { type: "string", description: keyArgDescription(policy.keyWindowMs) };
      injected = true;
    }
    if (!(DRY_RUN_ARG in props)) {
      nextProps[DRY_RUN_ARG] = { type: "boolean", description: DRY_RUN_ARG_DESCRIPTION };
      injected = true;
    }
    inputSchema = { ...upstream.inputSchema, properties: nextProps };
  }
  const keyArgAvailable = skip === undefined || policy.upstreamHasIdempotencyKey;
  const sentence = writeSentence(policy, keyArgAvailable, opts.note);
  const def: ToolDef = { ...upstream, name: opts.exposedName, inputSchema };
  // The proxy answers some calls to a write tool itself (a preview, a pending approval, a
  // refusal) and adds a note to the rest. The upstream's output schema no longer
  // describes every answer, so it is not advertised.
  delete def.outputSchema;
  if (sentence) def.description = upstream.description && upstream.description.trim() !== "" ? `${upstream.description}\n\n${sentence}` : sentence;
  const out: ExposedTool = { def, injected };
  if (skip) out.skip = skip;
  return out;
}
