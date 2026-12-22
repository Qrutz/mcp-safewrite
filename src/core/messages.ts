/**
 * The sentences the proxy says, and the small helpers that build results.
 * Plain words, short sentences. Each one names the write and says what to do next.
 */
import type { ContentBlock, ToolResult } from "../types.js";

export const META_KEY = "mcp-safewrite";
export const TAG = "[mcp-safewrite]";

export function textBlock(text: string): ContentBlock {
  return { type: "text", text };
}

/** A result that is the proxy's own words. */
export function say(text: string, meta: Record<string, unknown>, isError = false): ToolResult {
  const r: ToolResult = { content: [textBlock(`${TAG} ${text}`)], _meta: { [META_KEY]: meta } };
  if (isError) r.isError = true;
  return r;
}

/** A refusal: nothing was sent, or nothing was changed. */
export function refuse(text: string, meta: Record<string, unknown> = {}): ToolResult {
  return say(text, { refused: true, ...meta }, true);
}

/**
 * An upstream result with a note block added and the facts in `_meta`. The upstream's
 * blocks and its structured content are passed on as they are.
 */
export function withNote(result: ToolResult, note: string | null, meta: Record<string, unknown>, where: "start" | "end"): ToolResult {
  const content = Array.isArray(result.content) ? [...result.content] : [];
  if (note) {
    if (where === "start") content.unshift(textBlock(`${TAG} ${note}`));
    else content.push(textBlock(`${TAG} ${note}`));
  }
  return { ...result, content, _meta: { ...(result._meta ?? {}), [META_KEY]: meta } };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** "just now", "40 seconds ago", "3 minutes ago", "2 hours ago", "5 days ago". */
export function ago(ms: number): string {
  if (ms < 5_000) return "just now";
  if (ms < 90_000) return `${plural(Math.round(ms / 1000), "second")} ago`;
  if (ms < 90 * 60_000) return `${plural(Math.round(ms / 60_000), "minute")} ago`;
  if (ms < 36 * 3_600_000) return `${plural(Math.round(ms / 3_600_000), "hour")} ago`;
  return `${plural(Math.round(ms / 86_400_000), "day")} ago`;
}

export function span(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 90_000) return plural(Math.round(ms / 1000), "second");
  if (ms < 90 * 60_000) return plural(Math.round(ms / 60_000), "minute");
  if (ms < 36 * 3_600_000) return plural(Math.round(ms / 3_600_000), "hour");
  return plural(Math.round(ms / 86_400_000), "day");
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** "3 minutes ago (2026-01-05T10:00:00.000Z)" */
export function when(at: number, now: number): string {
  return `${ago(Math.max(0, now - at))} (${iso(at)})`;
}

/** A JSON value on one line, cut to `max` characters. */
export function short(value: unknown, max = 200): string {
  let s: string;
  if (value === undefined) s = "nothing";
  else if (typeof value === "string") s = value;
  else {
    try {
      s = JSON.stringify(value) ?? "nothing";
    } catch {
      s = String(value);
    }
  }
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 3))}...` : s;
}

/** A stored result on one line. */
export function shortResult(result: ToolResult | null, max = 200): string {
  if (!result) return "no result stored";
  if (result.structuredContent !== undefined) return short(result.structuredContent, max);
  const texts = (result.content ?? []).filter((b) => b.type === "text" && typeof b["text"] === "string").map((b) => String(b["text"]));
  if (texts.length > 0) return short(texts.join(" "), max);
  const kinds = (result.content ?? []).map((b) => b.type);
  return kinds.length ? `${kinds.join(", ")} (no text)` : "empty result";
}

/** All text of a result, for an error line. */
export function resultText(result: ToolResult, max = 300): string {
  return shortResult({ content: result.content ?? [] }, max);
}
