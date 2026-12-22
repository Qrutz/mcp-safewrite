/**
 * The tool names the agent sees. DESIGN section 9: unchanged when unique;
 * `<server>_<tool>` for every tool whose name is used by more than one server
 * or by one of the proxy's own tools.
 */

import { OWN_TOOL_NAMES } from "../types.js";

export const MAX_NAME_LENGTH = 60;

export interface UpstreamName {
  server: string;
  tool: string;
}

export interface NamingResult {
  /** In the order given. */
  entries: Array<UpstreamName & { exposed: string }>;
  byExposed: Map<string, UpstreamName>;
  warnings: string[];
}

/**
 * Computes exposed names. Input order decides nothing about which tool keeps a
 * plain name: every colliding tool is prefixed. If a prefixed name is itself
 * taken, a number is added ("_2", "_3") in input order.
 */
export function computeExposedNames(tools: UpstreamName[], reserved: readonly string[] = OWN_TOOL_NAMES): NamingResult {
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.tool, (counts.get(t.tool) ?? 0) + 1);
  const reservedSet = new Set(reserved);
  const wanted = tools.map((t) => {
    const collides = (counts.get(t.tool) ?? 0) > 1 || reservedSet.has(t.tool);
    return collides ? `${t.server}_${t.tool}` : t.tool;
  });
  // Names that stay plain are fixed first, so a prefixed name never steals one.
  const taken = new Set<string>(reserved);
  wanted.forEach((w, i) => {
    if (w === tools[i]!.tool) taken.add(w);
  });
  const entries: NamingResult["entries"] = [];
  const byExposed = new Map<string, UpstreamName>();
  const warnings: string[] = [];
  tools.forEach((t, i) => {
    let name = wanted[i]!;
    if (name !== t.tool) {
      let n = 2;
      const base = name;
      while (taken.has(name)) name = `${base}_${n++}`;
      taken.add(name);
    } else if (byExposed.has(name)) {
      // The same server listed the same tool name twice. Keep the first.
      warnings.push(`Server "${t.server}" lists the tool "${t.tool}" more than once. Only the first is used.`);
      return;
    }
    entries.push({ ...t, exposed: name });
    byExposed.set(name, { server: t.server, tool: t.tool });
    if (name.length > MAX_NAME_LENGTH) {
      warnings.push(
        `The tool name "${name}" (server "${t.server}") is ${name.length} characters long. Some clients, such as Cursor, cut or drop names over ${MAX_NAME_LENGTH} characters. A shorter server name helps.`,
      );
    }
  });
  return { entries, byExposed, warnings };
}
