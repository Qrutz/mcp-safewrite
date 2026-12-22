import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Where the SQLite file lives. First match wins:
 *  1. an explicit directory (the --state flag),
 *  2. "state" in the config file, relative to that file,
 *  3. the MCP_SAFEWRITE_HOME environment variable,
 *  4. ~/.mcp-safewrite
 */
export function resolveStateDir(o: { flag?: string; configState?: string; configDir?: string } = {}): string {
  if (o.flag) return resolve(o.flag);
  if (o.configState) return isAbsolute(o.configState) ? o.configState : resolve(o.configDir ?? process.cwd(), o.configState);
  const env = process.env["MCP_SAFEWRITE_HOME"];
  if (env && env.trim() !== "") return resolve(env);
  return join(homedir(), ".mcp-safewrite");
}
