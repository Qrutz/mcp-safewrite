/**
 * Text helpers shared by the admin commands and the local page.
 * Everything here is pure: no store, no process state.
 */

import type { WriteRecord, WriteStatus } from "../types.js";

export const WRITE_STATUSES: readonly WriteStatus[] = [
  "pending",
  "approved",
  "running",
  "ok",
  "failed",
  "unknown",
  "rejected",
  "expired",
  "dry_run",
];

/** A length of time in short words: "40s", "4m", "3h 10m", "2d". */
export function durationInWords(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) {
    const rest = s % 60;
    return m < 10 && rest > 0 ? `${m}m ${rest}s` : `${m}m`;
  }
  const h = Math.floor(m / 60);
  if (h < 24) {
    const rest = m % 60;
    return rest > 0 ? `${h}h ${rest}m` : `${h}h`;
  }
  const d = Math.floor(h / 24);
  const rest = h % 24;
  return d < 7 && rest > 0 ? `${d}d ${rest}h` : `${d}d`;
}

/** How long ago a moment was: "just now", "4m ago". */
export function ageInWords(at: number, now: number): string {
  const ms = now - at;
  if (ms < 5000) return "just now";
  return `${durationInWords(ms)} ago`;
}

/** Time left before a deadline: "4m 10s", "expired", or "no limit". */
export function timeLeftInWords(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return "no limit";
  const ms = expiresAt - now;
  if (ms <= 0) return "expired";
  return durationInWords(ms);
}

/** Cuts text to a width, marking the cut with "...". */
export function cut(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width <= 3) return text.slice(0, width);
  return text.slice(0, width - 3) + "...";
}

/** A value as one line of JSON, cut to a width. Null arguments (removed by retention) read as "(removed)". */
export function oneLineJson(value: unknown, width = Infinity): string {
  let text: string;
  if (value === null || value === undefined) text = "(removed)";
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  // Control characters (newlines inside strings are already escaped by JSON) never reach the terminal raw.
  text = stripControl(text);
  return Number.isFinite(width) ? cut(text, width) : text;
}

/** A value as indented JSON for reading. */
export function prettyJson(value: unknown): string {
  if (value === null || value === undefined) return "(none)";
  try {
    return stripControl(JSON.stringify(value, null, 2) ?? String(value), true);
  } catch {
    return stripControl(String(value), true);
  }
}

/**
 * Removes terminal control characters from text that came from the store.
 * Arguments are written by the agent, so they could carry escape sequences.
 */
export function stripControl(text: string, keepNewlines = false): string {
  // eslint-disable-next-line no-control-regex
  const re = keepNewlines ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g : /[\u0000-\u001f\u007f-\u009f]/g;
  return showInvisible(text.replace(re, (c) => (c === "\t" ? " " : "?")));
}

/**
 * Characters that change what a person sees without showing themselves: bidi overrides
 * and isolates, zero-width characters, the byte order mark. With them, the arguments a
 * person reads could differ from the arguments that are sent.
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Writes each invisible character as its code, for example \u202e. */
export function showInvisible(text: string): string {
  return text.replace(INVISIBLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * JSON for a terminal. JSON.stringify leaves DEL, the C1 control characters and the
 * invisible characters as they are. Here they are written as \uXXXX escapes, so the
 * output is the same JSON value and no control byte reaches the terminal.
 */
export function jsonForTerminal(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Terminal styling. Off unless stdout is a terminal. Only bold and dim. */
export interface Style {
  bold(s: string): string;
  dim(s: string): string;
}

export function makeStyle(enabled: boolean): Style {
  if (!enabled) return { bold: (s) => s, dim: (s) => s };
  return {
    bold: (s) => `\u001b[1m${s}\u001b[22m`,
    dim: (s) => `\u001b[2m${s}\u001b[22m`,
  };
}

export const plain: Style = makeStyle(false);

/** Aligns columns of plain text. The last column is not padded. */
export function table(rows: string[][], gap = "  "): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join(gap)
      .trimEnd(),
  );
}

/** Short marks for one row of the log: "undone by w_x", "undo of w_y", "replayed 2 times". */
export function marks(r: WriteRecord): string[] {
  const out: string[] = [];
  if (r.kind === "undo" && r.undoes) out.push(`undo of ${r.undoes}`);
  if (r.undoneBy) out.push(`undone by ${r.undoneBy}`);
  if (r.replays > 0) out.push(`replayed ${r.replays} ${r.replays === 1 ? "time" : "times"}`);
  if (r.resultPartial) out.push("result partial");
  return out;
}

const KEY_SOURCE_WORDS: Record<string, string> = {
  caller: "given by the caller (idempotency_key)",
  unique: "made from the tool's unique arguments",
  auto: "made from the whole call (identical-call rule)",
};

function time(ms: number | null): string {
  return ms === null ? "-" : new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

/** One write in full, for `log <id>`, `approve` and `reject`. */
export function formatRecord(r: WriteRecord, now: number, style: Style = plain): string {
  const lines: string[] = [];
  const field = (name: string, value: string) => lines.push(`${style.dim(name.padEnd(10))} ${value}`);

  lines.push(style.bold(`${r.id}  ${stripControl(r.server)} / ${stripControl(r.tool)}`));
  field("status", r.status + (r.kind === "undo" ? " (an undo)" : ""));
  if (r.scopeLabel) field("scope", stripControl(r.scopeLabel));
  field("created", `${time(r.createdAt)} (${ageInWords(r.createdAt, now)})`);
  if (r.sentAt !== null) field("sent", time(r.sentAt));
  if (r.finishedAt !== null) field("finished", time(r.finishedAt));
  if (r.key !== null || r.keySource !== null) {
    const label = r.keyLabel ? stripControl(r.keyLabel) : r.key ? stripControl(r.key) : "-";
    const source = r.keySource ? KEY_SOURCE_WORDS[r.keySource] ?? r.keySource : "unknown source";
    field("key", `${label}, ${source}${r.holdsKey ? "" : ", freed"}`);
  } else {
    field("key", "none");
  }
  if (r.undoes) field("undoes", r.undoes);
  if (r.undoneBy) field("undone by", r.undoneBy);
  if (r.replays > 0) field("replays", `answered ${r.replays} ${r.replays === 1 ? "repeat" : "repeats"} from this row`);

  if (r.approval.required) {
    const a = r.approval;
    if (a.decision === null) {
      field("approval", `waiting, ${a.expiresAt === null ? "no time limit" : `expires in ${timeLeftInWords(a.expiresAt, now)}`}`);
    } else {
      const by = a.decidedBy ? ` by ${stripControl(a.decidedBy)}` : "";
      field("approval", `${a.decision}${by} at ${time(a.decidedAt)}`);
      if (a.reason) field("reason", stripControl(a.reason));
    }
  }
  if (r.detail) field("detail", stripControl(r.detail, true));

  lines.push("");
  lines.push(style.bold("arguments"));
  lines.push(r.args === null ? "(removed after the retention period)" : prettyJson(r.args));

  if (r.result !== null) {
    lines.push("");
    lines.push(style.bold(r.resultPartial ? "result (stored copy is partial)" : "result"));
    lines.push(prettyJson(r.result));
  } else if (r.lookupResult) {
    lines.push("");
    lines.push(style.bold("lookup answer (the call's own answer was lost)"));
    lines.push(prettyJson(r.lookupResult));
  }
  return lines.join("\n");
}

/** One row of a list, as table cells: id, age, status, server, tool, args, marks. */
export function listCells(r: WriteRecord, now: number, argsWidth: number): string[] {
  return [
    r.id,
    ageInWords(r.createdAt, now),
    r.status,
    stripControl(r.server),
    stripControl(r.tool),
    oneLineJson(r.args, argsWidth),
    marks(r).join(", "),
  ];
}

/** One sentence per choice, said before the choice is written. Shared with the page. */
export const RESOLVE_EXPLAINED = {
  happened:
    "Marking it as happened: the write becomes ok and keeps its key, so a retry gets the stored answer and nothing is sent again.",
  did_not_happen:
    "Marking it as not happened: the write becomes failed and its key is freed, so the next retry is sent to the server again.",
} as const;

/**
 * What a person is told after approving. A live proxy that watches the row sends the
 * call at once. When none does, nothing is sent until something asks, and the sentence
 * says what that is. `flag` is ` --state DIR` or empty.
 */
export function approvedWords(r: WriteRecord, watched: boolean, now: number, flag = ""): string {
  const isUndo = r.kind === "undo" && r.undoes;
  if (watched) return `Approved ${r.id}. The proxy that asked is running and sends the ${isUndo ? "undo" : "call"} within a moment.`;
  const a = r.approval;
  const deadline = a.decidedAt !== null && a.expiresAt !== null ? a.decidedAt + Math.max(0, a.expiresAt - r.createdAt) : null;
  const lapse = deadline !== null && deadline > now ? ` If nothing sends it within ${durationInWords(deadline - now)}, the approval expires.` : "";
  const how = isUndo
    ? `It is sent when the undo is asked for again: run the same "mcp-safewrite undo ${r.undoes}${flag} ..." command again, or the agent calls undo_write with id "${r.undoes}".`
    : `It is sent when the agent calls approval_status with id "${r.id}" or makes the same call again.`;
  return `Approved ${r.id}. No running proxy is watching this request, so nothing is sent yet. ${how}${lapse}`;
}
