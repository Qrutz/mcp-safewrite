/**
 * JSON with comments. Removes // and /* *\/ comments outside strings and
 * trailing commas before } and ], then parses with JSON.parse.
 */

/** Removes comments and trailing commas. Strings are left exactly as written. */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  // Index in `out` of the last comma that may turn out to be trailing, or -1.
  let pendingComma = -1;
  while (i < n) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '"') {
      pendingComma = -1;
      let j = i + 1;
      while (j < n) {
        const d = text[j]!;
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === '"') break;
        j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new SyntaxError("A /* comment is not closed.");
      // Keep line breaks so error positions stay on the right line.
      out += text.slice(i, end + 2).replace(/[^\n]/g, " ");
      i = end + 2;
      continue;
    }
    if (c === ",") {
      pendingComma = out.length;
      out += c;
      i++;
      continue;
    }
    if (c === "}" || c === "]") {
      if (pendingComma !== -1) out = out.slice(0, pendingComma) + " " + out.slice(pendingComma + 1);
      pendingComma = -1;
      out += c;
      i++;
      continue;
    }
    if (!/\s/.test(c)) pendingComma = -1;
    out += c;
    i++;
  }
  return out;
}

/** Parses JSON with comments and trailing commas. Errors name the line. */
export function parseJsonc(text: string, what: string): unknown {
  const clean = stripJsonComments(text.replace(/^﻿/, ""));
  try {
    return JSON.parse(clean);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const pos = /position (\d+)/.exec(msg);
    if (pos) {
      const at = Number(pos[1]);
      const line = clean.slice(0, at).split("\n").length;
      throw new Error(`${what} is not valid JSON near line ${line}: ${msg}`);
    }
    throw new Error(`${what} is not valid JSON: ${msg}`);
  }
}
