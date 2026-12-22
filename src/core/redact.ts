/**
 * Redaction and result storage rules (DESIGN section 8).
 *
 * Everything that is written to disk goes through here first: arguments, results,
 * prior values, details. What it removes: values under key names that look secret,
 * bearer and basic credentials, common API key shapes, private keys, credentials in
 * URLs, and payment card numbers. It does not find secrets that look like ordinary
 * words under ordinary names. Per tool, `redact: ["field"]` adds names.
 */
import { createHash } from "node:crypto";
import type { ContentBlock, ToolResult } from "../types.js";
import { DEFAULTS } from "../types.js";

export const REDACTED = "[redacted]";
export const CUT_MARK = "[cut by mcp-safewrite";

/** True when a stored value holds a redaction or cut marker somewhere inside it. */
export function holdsMarker(value: unknown): boolean {
  if (typeof value === "string") return value.includes(REDACTED) || value.includes(CUT_MARK) || value.includes("[redacted card]");
  if (Array.isArray(value)) return value.some(holdsMarker);
  if (value && typeof value === "object") return Object.values(value).some(holdsMarker);
  return false;
}

/** Names whose value is hidden whatever its type. */
const ALWAYS = /(^|_)(cvv2?|cvc2?|card_?number|cardnumber|pan|ssn|pin|pin_?code|security_?code|passcode)($|_)/;
/** Names whose value is hidden when it is a string, an object or an array (a number such as max_tokens stays). */
const SECRETISH =
  /pass(word|wd|phrase)?($|_)|secret|token|api_?key|apikey|access_?key|authorization|(^|_)auth($|_)|credential|private_?key|privatekey|client_?key|signing_?key|encryption_?key|session_?id|sessionid|cookie|signature|bearer|otp($|_)|(^|_)pwd($|_)/;
/** Names that contain "token" and are not secrets. */
const NOT_SECRET =
  /^(max_|min_|num_|total_|input_|output_|prompt_|completion_)tokens?(_count|_limit|_usage)?$|^tokens$|^tokens?_(count|limit|usage|type)$|^(next_|prev_|previous_)?page_token$/;

function normalName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s\-.]+/g, "_")
    .toLowerCase();
}

function nameVerdict(name: string, extra: Set<string>): "always" | "secretish" | "no" {
  const n = normalName(name);
  if (extra.has(n) || extra.has(name.toLowerCase())) return "always";
  if (ALWAYS.test(n)) return "always";
  if (NOT_SECRET.test(n)) return "no";
  if (SECRETISH.test(n)) return "secretish";
  return "no";
}

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  // A credential has a digit or a symbol in it. Plain words after "Bearer" or "Basic" stay.
  [/\b(Bearer)\s+(?=[A-Za-z0-9._~+/=-]*[0-9._=-])[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\b(Basic)\s+(?=[A-Za-z0-9+/]*[0-9+/])[A-Za-z0-9+/]{12,}={0,2}/g, `$1 ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, REDACTED],
  [/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(re|hf|npm|pat|key|secret|tok)_[A-Za-z0-9]{20,}/g, REDACTED],
  // Starts at the literal "://" and has bounded parts, so a long string costs linear time.
  [/(:\/\/[^\s/:@"']{1,256}:)[^\s/@"']{1,256}@/g, `$1${REDACTED}@`],
  [
    /([?&;](?:access_token|refresh_token|id_token|token|api_key|apikey|key|secret|client_secret|password|passwd|pwd|signature|sig|auth)=)[^&\s"'#]+/gi,
    `$1${REDACTED}`,
  ],
];

/** 15 or 16 digits in a row, or card-style groups (4-4-4-4, 4-6-5, 4-4-4-4-3), starting with 2 to 6. */
const CARD = /(?<![0-9A-Za-z.])[2-6](?:\d{14,15}|\d{3}[ -]\d{4}[ -]\d{4}[ -]\d{4}(?:[ -]\d{1,3})?|\d{3}[ -]\d{6}[ -]\d{5})(?![0-9A-Za-z])/g;

/** Redacts secret-looking parts of one string. */
export function redactText(input: string): string {
  let s = input;
  for (const [re, to] of PATTERNS) s = s.replace(re, to);
  s = s.replace(CARD, (m) => {
    const digits = m.replace(/[ -]/g, "");
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? "[redacted card]" : m;
  });
  return s;
}

function redactString(input: string, extra: Set<string>, depth: number): string {
  // A string that is itself JSON (common in text blocks) is redacted by its key names too.
  const t = input.trimStart();
  if (depth < 4 && (t.startsWith("{") || t.startsWith("[")) && input.length <= 4 * 1024 * 1024) {
    try {
      const parsed: unknown = JSON.parse(input);
      if (parsed && typeof parsed === "object") {
        const before = JSON.stringify(parsed);
        const red = walk(parsed, extra, depth + 1, "");
        const after = JSON.stringify(red);
        return after === before ? input : after;
      }
    } catch {
      /* not JSON, fall through */
    }
  }
  return redactText(input);
}

function walk(value: unknown, extra: Set<string>, depth: number, path: string): unknown {
  if (typeof value === "string") return redactString(value, extra, depth);
  if (Array.isArray(value)) return value.map((v) => walk(v, extra, depth, path));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path === "" ? k : `${path}.${k}`;
      const verdict = extra.has(childPath.toLowerCase()) ? "always" : nameVerdict(k, extra);
      if (verdict === "always" && v !== null && v !== undefined) out[k] = REDACTED;
      else if (verdict === "secretish" && (typeof v === "string" ? v !== "" : v !== null && typeof v === "object")) out[k] = REDACTED;
      else out[k] = walk(v, extra, depth, childPath);
    }
    return out;
  }
  return value;
}

function extraSet(names: string[] | undefined): Set<string> {
  const s = new Set<string>();
  for (const n of names ?? []) {
    s.add(n.toLowerCase());
    s.add(normalName(n));
  }
  return s;
}

/** Redacts any JSON value. `changed` is true when the stored copy differs from the input. */
export function redactValue(value: unknown, extraNames?: string[]): { value: unknown; changed: boolean } {
  const out = walk(value, extraSet(extraNames), 0, "");
  const changed = JSON.stringify(out) !== JSON.stringify(value);
  return { value: out, changed };
}

function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function sha256(s: string | Uint8Array): string {
  return createHash("sha256").update(s).digest("hex");
}

function cutString(s: string, budget: number): string {
  const total = byteLength(s);
  if (total <= budget) return s;
  let keep = s.slice(0, Math.max(0, budget));
  while (byteLength(keep) > budget) keep = keep.slice(0, Math.floor(keep.length * 0.9));
  return `${keep}${CUT_MARK}: ${byteLength(keep)} of ${total} bytes kept, sha256 ${sha256(s)}]`;
}

/** Cuts long strings inside a JSON value until it fits in `maxBytes`. */
export function cutValue(value: unknown, maxBytes: number): { value: unknown; cut: boolean } {
  if (byteLength(JSON.stringify(value) ?? "null") <= maxBytes) return { value, cut: false };
  let limit = Math.max(256, Math.floor(maxBytes / 4));
  let out = value;
  for (let round = 0; round < 12; round++) {
    const l = limit;
    const cutWalk = (v: unknown): unknown => {
      if (typeof v === "string") return cutString(v, l);
      if (Array.isArray(v)) return v.map(cutWalk);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cutWalk(x)]));
      return v;
    };
    out = cutWalk(value);
    if (byteLength(JSON.stringify(out) ?? "null") <= maxBytes) return { value: out, cut: true };
    limit = Math.floor(limit / 2);
    if (limit < 16) break;
  }
  // Many small values: keep a description only.
  const full = JSON.stringify(value) ?? "null";
  return { value: `${CUT_MARK}: value of ${byteLength(full)} bytes not kept, sha256 ${sha256(full)}]`, cut: true };
}

export interface StoredArgs {
  value: Record<string, unknown>;
  /** True when the stored copy equals the real arguments, so a restarted proxy can send from it. */
  exact: boolean;
}

/** Arguments as they go to disk. */
export function storeArgs(args: Record<string, unknown>, extraNames?: string[]): StoredArgs {
  const red = redactValue(args, extraNames);
  const cut = cutValue(red.value, DEFAULTS.maxStoredResultBytes);
  const value = cut.value && typeof cut.value === "object" && !Array.isArray(cut.value) ? (cut.value as Record<string, unknown>) : { value: cut.value };
  return { value, exact: !red.changed && !cut.cut };
}

/** A prior or after snapshot as it goes to disk. */
export function storeSnapshot(value: unknown, extraNames?: string[]): { value: unknown; exact: boolean } {
  const red = redactValue(value, extraNames);
  const cut = cutValue(red.value, DEFAULTS.maxStoredResultBytes);
  return { value: cut.value, exact: !red.changed && !cut.cut };
}

/** What is missing from a stored result. Null when the stored copy is the whole result. */
export interface ResultInfo {
  /** Size of the full result as JSON, in bytes. */
  bytes: number;
  /** sha256 of the full redacted result as JSON. Present when the result was cut. */
  sha256?: string;
  cut?: boolean;
  redacted?: boolean;
  /** How many binary blocks (image, audio, blob) are kept as type, size and digest only. */
  binaryBlocks?: number;
  structuredContentDropped?: boolean;
}

export interface StoredResult {
  result: ToolResult;
  partial: boolean;
  info: ResultInfo | null;
}

function base64Bytes(data: string): number {
  const len = data.length;
  if (len === 0) return 0;
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - pad);
}

function storeBlock(block: ContentBlock, extra: string[] | undefined, count: { binary: number }): ContentBlock {
  if (typeof block["data"] === "string" && block.type !== "text") {
    // image, audio and any other block that carries base64 data
    count.binary++;
    const data = block["data"] as string;
    return {
      type: block.type,
      ...(typeof block["mimeType"] === "string" ? { mimeType: block["mimeType"] } : {}),
      omitted: true,
      bytes: base64Bytes(data),
      sha256: sha256(data),
    };
  }
  const res = block["resource"];
  if (block.type === "resource" && res && typeof res === "object" && typeof (res as Record<string, unknown>)["blob"] === "string") {
    count.binary++;
    const r = res as Record<string, unknown>;
    const blob = r["blob"] as string;
    const { blob: _blob, ...rest } = r;
    return { ...block, resource: { ...(redactValue(rest, extra).value as object), omitted: true, bytes: base64Bytes(blob), sha256: sha256(blob) } };
  }
  return redactValue(block, extra).value as ContentBlock;
}

/** A tool result as it goes to disk: redacted, binary blocks described, cut over the size limit. */
export function storeResult(result: ToolResult, extraNames?: string[], maxBytes: number = DEFAULTS.maxStoredResultBytes): StoredResult {
  const count = { binary: 0 };
  const content = Array.isArray(result.content) ? result.content.map((b) => storeBlock(b, extraNames, count)) : [];
  const stored: ToolResult = { content };
  if (result.structuredContent !== undefined) stored.structuredContent = redactValue(result.structuredContent, extraNames).value as Record<string, unknown>;
  if (result.isError !== undefined) stored.isError = result.isError;
  if (result._meta !== undefined) stored._meta = redactValue(result._meta, extraNames).value as Record<string, unknown>;

  const original = JSON.stringify({ ...result, content: Array.isArray(result.content) ? result.content : [] });
  const full = JSON.stringify(stored);
  const bytes = byteLength(full);
  const info: ResultInfo = { bytes };
  let partial = false;
  // Compare without binary blocks: those are counted on their own.
  if (count.binary > 0) {
    info.binaryBlocks = count.binary;
    partial = true;
  }
  if (count.binary === 0 ? full !== original : redactedBesidesBinary(result, stored)) {
    info.redacted = true;
    partial = true;
  }
  if (bytes > maxBytes) {
    partial = true;
    info.cut = true;
    info.sha256 = sha256(full);
    let budget = Math.floor(maxBytes * 0.8);
    if (stored._meta && byteLength(JSON.stringify(stored._meta)) > 4096) delete stored._meta;
    if (stored.structuredContent !== undefined) {
      const sc = byteLength(JSON.stringify(stored.structuredContent));
      if (sc > budget / 2) {
        delete stored.structuredContent;
        info.structuredContentDropped = true;
      } else budget -= sc;
    }
    const kept: ContentBlock[] = [];
    for (const b of stored.content) {
      if (budget <= 0) {
        kept.push({ type: "text", text: `${CUT_MARK}: a ${b.type} block was not kept]` });
        continue;
      }
      const size = byteLength(JSON.stringify(b));
      if (size <= budget) {
        kept.push(b);
        budget -= size;
      } else {
        const c = cutValue(b, Math.max(512, budget)).value;
        kept.push(c && typeof c === "object" && !Array.isArray(c) ? (c as ContentBlock) : { type: "text", text: String(c) });
        budget = 0;
      }
    }
    stored.content = kept;
  }
  return { result: stored, partial, info: partial ? info : null };
}

function redactedBesidesBinary(original: ToolResult, stored: ToolResult): boolean {
  const o = Array.isArray(original.content) ? original.content : [];
  for (let i = 0; i < o.length; i++) {
    const sb = stored.content[i];
    if (sb && sb["omitted"] === true) continue;
    if (sb && typeof sb["resource"] === "object" && sb["resource"] && (sb["resource"] as Record<string, unknown>)["omitted"] === true) continue;
    if (JSON.stringify(o[i]) !== JSON.stringify(sb)) return true;
  }
  return (
    JSON.stringify(original.structuredContent) !== JSON.stringify(stored.structuredContent) ||
    JSON.stringify(original._meta) !== JSON.stringify(stored._meta)
  );
}

/** In words, what a stored result lacks. Empty when nothing is missing. */
export function describeMissing(info: ResultInfo | null): string {
  if (!info) return "";
  const parts: string[] = [];
  if (info.cut) parts.push(`it was cut to fit the log (the full result was ${info.bytes} bytes)`);
  if (info.structuredContentDropped) parts.push("its structured content was not kept");
  if (info.binaryBlocks) parts.push(`${info.binaryBlocks} binary ${info.binaryBlocks === 1 ? "block is" : "blocks are"} kept as type, size and digest only`);
  if (info.redacted) parts.push("values that look secret were removed");
  return parts.length ? `The stored copy is not the whole result: ${parts.join("; ")}.` : "";
}
