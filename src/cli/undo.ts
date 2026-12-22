/**
 * `mcp-safewrite undo <id> [--dry-run] (--config FILE | -- <command...>)`:
 * connects the upstream servers, runs the undo pipeline once and prints the answer.
 * An undo that needs approval waits here until a person decides.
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

export const UNDO_USAGE = "mcp-safewrite undo <id> [--dry-run] [--state DIR] (--config FILE | -- <server command>)";

export const UNDO_HELP = `Usage: ${UNDO_USAGE}

Undoes one logged write. It connects to the server, runs the undo that the config
declares for the tool, and prints the answer. Exit code 0 when the undo went through.

  --dry-run          show the undo call and send nothing
  --config, -c FILE  the config the proxy runs with
  --name NAME        with a command after --: the server name the proxy runs with
  --preset NAME      with a command after --: the preset the proxy runs with
  --state DIR        where the log lives (default: ~/.mcp-safewrite, or MCP_SAFEWRITE_HOME)
  --help, -h         this text

If the undo tool needs approval, the command waits until a person approves or rejects
it with "mcp-safewrite approve <id>" or "mcp-safewrite reject <id>" in another terminal,
or on the page from "mcp-safewrite ui". Ctrl-C stops the wait and leaves the request
pending. Run the same command again to pick it up.
`;

function metaOf(r: ToolResult): Record<string, unknown> {
  const m = (r._meta ?? {})["mcp-safewrite"];
  return m !== null && typeof m === "object" ? (m as Record<string, unknown>) : {};
}

/** Takes the proxy's tag off the front of each line: a person in a terminal knows who is speaking. */
function forTerminal(text: string): string {
  return text.replace(/^\[mcp-safewrite\] /gm, "");
}

export interface UndoIO {
  out(text: string): void;
  err(text: string): void;
  /** Fires when the person presses Ctrl-C. Default: SIGINT and SIGTERM of this process. */
  stopSignal?: AbortSignal;
}

export async function runUndo(argv: string[], io: Partial<UndoIO> = {}): Promise<number> {
  const out = io.out ?? ((t: string) => process.stdout.write(t + "\n"));
  const err = io.err ?? ((t: string) => process.stderr.write(t + "\n"));
  if (argv.includes("--help") || argv.includes("-h")) {
    const sep = argv.indexOf("--");
    const at = argv.includes("--help") ? argv.indexOf("--help") : argv.indexOf("-h");
    if (sep === -1 || at < sep) {
      out(UNDO_HELP.trimEnd());
      return 0;
    }
  }
  let setup: ReturnType<typeof loadFromArgs>;
  let id: string;
  let dryRun: boolean;
  let state: string | undefined;
  try {
    const a = parseArgs(argv, ["--config", "-c", "--name", "--preset", "--state", "--dry-run"]);
    if (a.positionals.length !== 1) {
      throw new UsageError(`Give exactly one write id.\nUsage: ${UNDO_USAGE}`);
    }
    id = a.positionals[0]!;
    dryRun = a.dryRun;
    state = a.state;
    if (!a.config && a.command.length === 0) {
      // The undo is sent by the server, so the command needs to know how to reach it.
      throw new UsageError(
        `undo needs the server that made write ${id}. Give the config, or the server command, that the proxy runs with:\n` +
          `  mcp-safewrite undo ${id} --config FILE\n` +
          `  mcp-safewrite undo ${id} -- <server command>`,
      );
    }
    setup = loadFromArgs(a);
  } catch (e) {
    return reportError(e);
  }
  const opts: Parameters<typeof startProxy>[0] = { loaded: setup.loaded, inheritEnvFor: setup.inheritEnvFor, log, serve: false };
  if (state) opts.stateDir = state;
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  // Ctrl-C while the undo waits for approval stops the wait and leaves the request pending.
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  // The handlers go in when the wait starts. Before that Ctrl-C ends the command as usual.
  const onWaiting = (text: string): void => {
    out(text);
    if (io.stopSignal) {
      if (io.stopSignal.aborted) stop.abort();
      else io.stopSignal.addEventListener("abort", onSignal, { once: true });
    } else {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
  };
  try {
    proxy = await startProxy(opts);
    await proxy.ready;
    const res = await proxy.core.undo({ id, dryRun, anyScope: true, person: { onWaiting, signal: stop.signal } });
    const text = forTerminal(resultText(res));
    if (res.isError) err(text);
    else out(text);
    if (metaOf(res)["stoppedWaiting"] === true) return 130;
    return res.isError ? 1 : 0;
  } catch (e) {
    return reportError(e);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await proxy?.close();
  }
}
