/** Parses 1500, "1500", "90s", "5m", "2h", "30d" into milliseconds. Throws with a sentence on anything else. */
export function parseDuration(value: number | string, what: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${what} must be zero or more, got ${value}.`);
    return Math.round(value);
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/.exec(value);
  if (!m) throw new Error(`${what} is "${value}". Use a number of milliseconds or a duration like "90s", "5m", "2h", "30d".`);
  const n = Number(m[1]);
  const unit = m[2] ?? "ms";
  const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as "ms" | "s" | "m" | "h" | "d"];
  return Math.round(n * factor);
}

/** A key window: a duration, or "forever", which is null. */
export function parseKeyWindow(value: number | string, what: string): number | null {
  if (typeof value === "string" && value.trim().toLowerCase() === "forever") return null;
  return parseDuration(value, what);
}

/** Like parseDuration, and also takes "forever", which is null. */
export function parseRetention(value: string | undefined, fallbackMs: number): number | null {
  if (value === undefined) return fallbackMs;
  if (value.trim().toLowerCase() === "forever") return null;
  return parseDuration(value, "retention");
}
