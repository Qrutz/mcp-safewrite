/**
 * Value templates: "$args.x.y", "$result...", "$result_text", "$prior...", "$lookup..."
 * inside any JSON value.
 *
 * A string that is exactly one reference becomes the referenced value and keeps its type.
 * References inside a longer string are put in as text. A reference that does not resolve
 * is reported by name. It never becomes an empty string.
 *
 * Templates come from the config and from presets only. Arguments sent by the agent are
 * never treated as templates.
 */
import type { ToolResult } from "../types.js";
import { holdsMarker } from "./redact.js";

export type TemplateRoot = "args" | "result" | "result_text" | "prior" | "lookup";

/** The roots a template may use. A root that is absent (not just undefined inside) does not resolve. */
export type TemplateContext = Partial<Record<TemplateRoot, unknown>>;

const REF = /\$(result_text|args|result|prior|lookup)(?![A-Za-z0-9_])((?:\.[A-Za-z0-9_-]+)*)/g;
const EXACT = /^\$(result_text|args|result|prior|lookup)((?:\.[A-Za-z0-9_-]+)*)$/;

export interface Resolved {
  value: unknown;
  /** References that did not resolve, as written. */
  unresolved: string[];
  /** References whose value was redacted or cut in the log. */
  hidden: string[];
}

function step(cur: unknown, seg: string): unknown {
  // A string that holds JSON (a text block) is read as JSON when a path goes into it.
  if (typeof cur === "string") {
    const t = cur.trim();
    if (!(t.startsWith("{") || t.startsWith("["))) return undefined;
    try {
      cur = JSON.parse(t);
    } catch {
      return undefined;
    }
  }
  if (cur === null || cur === undefined) return undefined;
  if (Array.isArray(cur)) return /^\d+$/.test(seg) ? cur[Number(seg)] : undefined;
  if (typeof cur === "object") return Object.prototype.hasOwnProperty.call(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
  return undefined;
}

function lookupRef(root: string, path: string, ctx: TemplateContext): unknown {
  if (!Object.prototype.hasOwnProperty.call(ctx, root)) return undefined;
  let cur: unknown = ctx[root as TemplateRoot];
  if (path !== "") for (const seg of path.slice(1).split(".")) cur = step(cur, seg);
  return cur;
}

function asText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || typeof v !== "object") return String(v);
  return JSON.stringify(v);
}

/** Resolves every reference in `template`. */
export function resolveTemplate(template: unknown, ctx: TemplateContext): Resolved {
  const unresolved = new Set<string>();
  const hidden = new Set<string>();
  const note = (ref: string, v: unknown): boolean => {
    if (v === undefined || v === null) {
      unresolved.add(ref);
      return false;
    }
    if (holdsMarker(v)) hidden.add(ref);
    return true;
  };
  const walk = (t: unknown): unknown => {
    if (typeof t === "string") {
      const exact = EXACT.exec(t);
      if (exact) {
        const v = lookupRef(exact[1]!, exact[2] ?? "", ctx);
        return note(t, v) ? v : t;
      }
      return t.replace(REF, (ref: string, root: string, path: string) => {
        const v = lookupRef(root, path ?? "", ctx);
        return note(ref, v) ? asText(v) : ref;
      });
    }
    if (Array.isArray(t)) return t.map(walk);
    if (t && typeof t === "object") return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, walk(v)]));
    return t;
  };
  const value = walk(template);
  return { value, unresolved: [...unresolved], hidden: [...hidden] };
}

/** The first text block of a result, or undefined. */
export function firstText(result: ToolResult | null | undefined): string | undefined {
  for (const b of result?.content ?? []) {
    if (b && b.type === "text" && typeof b["text"] === "string") return b["text"] as string;
  }
  return undefined;
}

/**
 * The value "$result", "$prior" and "$lookup" stand for: the structured content when the
 * result has it, otherwise the first text block. A path into a text block reads it as JSON.
 */
export function resultData(result: ToolResult | null | undefined): unknown {
  if (!result) return undefined;
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  return firstText(result);
}

/** True when a result carries nothing: no blocks, or only blank text, "null", "[]" or "{}". */
export function resultIsEmpty(result: ToolResult): boolean {
  if (result.structuredContent && Object.keys(result.structuredContent).length > 0) return false;
  const blocks = result.content ?? [];
  for (const b of blocks) {
    if (b.type !== "text") return false;
    const t = String(b["text"] ?? "").trim();
    if (t !== "" && t !== "null" && t !== "[]" && t !== "{}" && t !== '""') return false;
  }
  return true;
}
