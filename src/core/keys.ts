/**
 * Stable JSON, the request digest, and where a write's key comes from (DESIGN section 4).
 */
import { createHmac } from "node:crypto";
import type { KeySource, ToolPolicy } from "../types.js";
import { redactValue } from "./redact.js";

/** JSON with object keys sorted, so equal values give equal text. Undefined members are left out. */
export function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

/** HMAC of a value with the per-install secret. Equal values compare equal. A short secret cannot be guessed from it. */
export function digest(secret: string, value: unknown): string {
  return createHmac("sha256", secret).update(stableJson(value)).digest("hex");
}

/** Reads "a.b.0" out of a value. Undefined when any step is missing. */
export function getPath(value: unknown, path: string): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, path)) {
    return (value as Record<string, unknown>)[path];
  }
  let cur: unknown = value;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      cur = cur[Number(seg)];
    } else if (typeof cur === "object") {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    } else return undefined;
  }
  return cur;
}

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return false;
}

/** A scalar counts by its text, so 1042 and "1042" are the same order. */
function asText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return stableJson(v);
}

export interface DerivedKey {
  key: string;
  source: KeySource;
  /** In words, what the key stands for. Never holds a value that looks secret. */
  label: string;
  /** The caller's idempotency_key in words, when a declared rule decided instead of it. */
  alsoCarried?: string;
}

export type KeyOutcome = { ok: true; key: DerivedKey | null } | { ok: false; refused: string };

export const MAX_CALLER_KEY = 200;

/**
 * Where the key comes from, first match wins: the tool's declared `unique` values, the
 * caller's idempotency_key, then the digest of the whole argument object when the tool
 * has a dedupe window. Null when the call runs without a key.
 */
export function deriveKey(o: {
  policy: Pick<ToolPolicy, "unique" | "dedupeWindowMs">;
  /** Arguments without the proxy's own two. */
  args: Record<string, unknown>;
  callerKey: unknown;
  argsHash: string;
  secret: string;
  /** The tool's own `redact` names. A value under one of them never shows in the key label. */
  redact?: string[] | undefined;
}): KeyOutcome {
  // The caller's key is checked first so a bad one is refused whatever rule applies.
  let caller: DerivedKey | null = null;
  const ck = o.callerKey;
  if (ck !== undefined && ck !== null && ck !== "") {
    if (typeof ck !== "string" && typeof ck !== "number") {
      return { ok: false, refused: "idempotency_key must be a string. Nothing was sent." };
    }
    const text = String(ck).trim();
    if (text.length > MAX_CALLER_KEY) {
      return { ok: false, refused: `idempotency_key is ${text.length} characters long. The limit is ${MAX_CALLER_KEY}. Nothing was sent.` };
    }
    if (text !== "") {
      const hidden = redactValue(text).changed;
      caller = {
        key: hidden ? `c:h:${digest(o.secret, text)}` : `c:${text}`,
        source: "caller",
        label: hidden ? "idempotency_key (hidden, it looks like a secret)" : `idempotency_key ${JSON.stringify(text)}`,
      };
    }
  }
  // The declared rule wins over a caller key: "one invoice per order" must hold against a
  // caller that makes up a new key for every attempt.
  const unique = (o.policy.unique ?? []).filter((p) => typeof p === "string" && p !== "");
  if (unique.length > 0) {
    const pairs: Array<[string, string]> = [];
    let complete = true;
    for (const path of [...unique].sort()) {
      const v = getPath(o.args, path);
      if (isEmpty(v)) {
        complete = false;
        break;
      }
      pairs.push([path, asText(v)]);
    }
    // A call that leaves a declared value out cannot be the repeat of one that named it.
    // It falls through to the caller key, then to the automatic rule.
    if (complete) {
      const label = pairs
        .map(([path, text]) => {
          const leaf = path.split(".").pop() ?? path;
          // The label reaches disk, the approver and the agent. A value the redaction rules
          // would hide, by the name of its argument or by its shape, is not put in it.
          const names = (o.redact ?? []).map((n) => n.toLowerCase());
          const hidden =
            names.includes(path.toLowerCase()) ||
            names.includes(leaf.toLowerCase()) ||
            redactValue({ [leaf]: text }, o.redact).changed ||
            redactValue({ [leaf]: getPath(o.args, path) }, o.redact).changed;
          const shown = text.length > 80 ? `${text.slice(0, 77)}...` : text;
          return hidden ? `${path} (hidden)` : `${path} ${JSON.stringify(shown)}`;
        })
        .join(", ");
      return {
        ok: true,
        key: { key: `u:${digest(o.secret, pairs)}`, source: "unique", label, ...(caller ? { alsoCarried: caller.label } : {}) },
      };
    }
  }
  if (caller) return { ok: true, key: caller };
  if (o.policy.dedupeWindowMs > 0) {
    return { ok: true, key: { key: `a:${o.argsHash}`, source: "auto", label: "the same arguments" } };
  }
  return { ok: true, key: null };
}

/**
 * The arguments as the request digest sees them. Values named by the tool's `unique` list
 * are replaced by their text, so `order_id: 1042` and `order_id: "1042"` are the same
 * request and the second is a replay, not a mismatch.
 */
export function digestInput(args: Record<string, unknown>, unique: string[] | undefined): Record<string, unknown> {
  if (!unique || unique.length === 0) return args;
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(args);
  } catch {
    return args;
  }
  for (const path of unique) {
    if (typeof path !== "string" || path === "") continue;
    const segs = Object.prototype.hasOwnProperty.call(copy, path) ? [path] : path.split(".");
    let cur: unknown = copy;
    for (let i = 0; i < segs.length - 1 && cur !== null && typeof cur === "object"; i++) cur = (cur as Record<string, unknown>)[segs[i]!];
    const last = segs[segs.length - 1]!;
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, last)) continue;
    const v = (cur as Record<string, unknown>)[last];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") (cur as Record<string, unknown>)[last] = asText(v);
  }
  return copy;
}
