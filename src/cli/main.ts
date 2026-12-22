#!/usr/bin/env node
/**
 * The mcp-safewrite command. stdout is the MCP channel when the proxy runs, so
 * everything else goes to stderr.
 */

import { packageVersion } from "../proxy/version.js";

const HELP = `mcp-safewrite ${packageVersion()}
An MCP proxy that makes agent writes safe to repeat, previewable and undoable.

Run the proxy (your MCP client starts this):
  mcp-safewrite --config FILE
  mcp-safewrite [--name NAME] [--preset NAME] -- <command> [args...]

  --config, -c FILE   JSON config with a "servers" section (comments allowed)
  --name NAME         name of the wrapped server (default: from the command)
  --preset NAME       use this shipped preset, or "none" for no preset
  --state DIR         where the log lives (default: ~/.mcp-safewrite, or MCP_SAFEWRITE_HOME)

See what the proxy decided for each tool, then exit:
  mcp-safewrite check (--config FILE | -- <command...>)

Undo a write:
  mcp-safewrite undo <write id> [--dry-run] (--config FILE | -- <command...>)

Work with the log (no running proxy needed):
  mcp-safewrite pending                 writes waiting for approval
  mcp-safewrite approve <id>            send a waiting write
  mcp-safewrite reject <id> --reason "..."
  mcp-safewrite log                     recent writes
  mcp-safewrite resolve <id> happened|not-happened
  mcp-safewrite ui                      local approval page

  --help, -h          this text
  --version           the version

Example, wrapping a server you already run:
  mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
`;

const ADMIN = ["pending", "approve", "reject", "log", "resolve", "ui"];

export async function main(argv: string[]): Promise<number> {
  const first = argv[0];
  if (first === undefined) {
    process.stderr.write(HELP);
    return 2;
  }
  if (first === "--help" || first === "-h" || first === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (first === "--version" || first === "-V" || first === "-v") {
    process.stdout.write(packageVersion() + "\n");
    return 0;
  }
  if (ADMIN.includes(first)) {
    const admin = await import("./admin.js");
    return admin.runAdmin(first, argv.slice(1));
  }
  if (first === "undo") {
    const { runUndo } = await import("./undo.js");
    return runUndo(argv.slice(1));
  }
  if (first === "check") {
    const { runCheck } = await import("./run.js");
    return runCheck(argv.slice(1));
  }
  if (!first.startsWith("-")) {
    const { closest } = await import("../config/validate.js");
    const near = closest(first, [...ADMIN, "undo", "check"]);
    if (near) {
      process.stderr.write(`mcp-safewrite: unknown command "${first}". Did you mean "${near}"?\n`);
      return 2;
    }
  }
  const { runProxy } = await import("./run.js");
  return runProxy(argv);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
    // Child processes and timers may still hold the event loop. The work is done.
    setTimeout(() => process.exit(code), 50).unref();
  },
  (err: unknown) => {
    process.stderr.write(`mcp-safewrite: ${(err as Error)?.stack ?? String(err)}\n`);
    process.exit(1);
  },
);
