/**
 * `mcp-safewrite undo <id> [--dry-run] (--config FILE | -- <command...>)`:
 * connects the upstream servers, runs the undo pipeline once and prints the answer.
 */

import { startProxy } from "../proxy/start.js";
import type { ToolResult } from "../types.js";
import { loadFromArgs, parseArgs, reportError, UsageError } from "./run.js";

const log = (line: string) => process.stderr.write(`mcp-safewrite: ${line}\n`);

export function resultText(r: ToolResult): string {
  const parts: string[] = [];
  for (const b of r.content) {
    if (b.type === "text" && typeof b["text"] === "string") parts.push(b["text"]);
    else parts.push(`[${b.type} block]`);
  }
  if (parts.length === 0 && r.structuredContent) parts.push(JSON.stringify(r.structuredContent, null, 2));
  return parts.join("\n");
}

export async function runUndo(argv: string[]): Promise<number> {
  let setup: ReturnType<typeof loadFromArgs>;
  let id: string;
  let dryRun: boolean;
  let state: string | undefined;
  try {
    const a = parseArgs(argv, ["--config", "-c", "--name", "--preset", "--state", "--dry-run"]);
    if (a.positionals.length !== 1) {
      throw new UsageError("Usage: mcp-safewrite undo <write id> [--dry-run] (--config FILE | -- <command...>)");
    }
    id = a.positionals[0]!;
    dryRun = a.dryRun;
    state = a.state;
    setup = loadFromArgs(a);
  } catch (err) {
    return reportError(err);
  }
  const opts: Parameters<typeof startProxy>[0] = { loaded: setup.loaded, inheritEnvFor: setup.inheritEnvFor, log, serve: false };
  if (state) opts.stateDir = state;
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  try {
    proxy = await startProxy(opts);
    await proxy.ready;
    const res = await proxy.core.undo({ id, dryRun, anyScope: true });
    const text = resultText(res);
    if (res.isError) process.stderr.write(text + "\n");
    else process.stdout.write(text + "\n");
    return res.isError ? 1 : 0;
  } catch (err) {
    return reportError(err);
  } finally {
    await proxy?.close();
  }
}
