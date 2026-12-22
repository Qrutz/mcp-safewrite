/**
 * Admin commands: pending, approve, reject, release, log, resolve, ui.
 * They work on the SQLite file directly. No running proxy is needed.
 * Output for people goes to stdout, errors to stderr.
 */

import { parseArgs, type ParseArgsConfig } from "node:util";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "../config/state.js";
import { openStore } from "../core/index.js";
import { DB_FILE } from "../core/db.js";
import { stateFlagFor } from "../core/pipeline.js";
import type { Store, WriteFilter, WriteRecord, WriteStatus } from "../types.js";
import {
  RESOLVE_EXPLAINED,
  WRITE_STATUSES,
  ageInWords,
  approvedWords,
  formatRecord,
  jsonForTerminal,
  listCells,
  makeStyle,
  oneLineJson,
  stripControl,
  table,
  timeLeftInWords,
} from "./format.js";

export const ADMIN_COMMANDS = ["pending", "approve", "reject", "release", "log", "resolve", "ui"] as const;
export type AdminCommand = (typeof ADMIN_COMMANDS)[number];

/** Who a decision made in a terminal is recorded as. No user names on disk. */
export const TERMINAL_DECIDER = "terminal";

/** Everything the commands touch outside themselves. Tests replace parts of it. */
export interface AdminIO {
  out(text: string): void;
  err(text: string): void;
  /** Whether stdin is a terminal. Approve and reject need one. */
  stdinIsTTY: boolean;
  /** Whether stdout is a terminal. Turns on bold and dim. */
  stdoutIsTTY: boolean;
  columns: number;
  /** Asks a question and reads one line from stdin. */
  readLine(question: string): Promise<string>;
  openStore(stateDir: string): Store | Promise<Store>;
  /** Whether a log file is in this state directory. A command that only reads does not create one. */
  logExists(stateDir: string): boolean;
  now(): number;
  /** Resolves when the ui command should stop. Default: Ctrl-C or SIGTERM. */
  untilStopped(): Promise<void>;
}

function defaultIO(): AdminIO {
  return {
    out: (t) => process.stdout.write(t.endsWith("\n") ? t : t + "\n"),
    err: (t) => process.stderr.write(t.endsWith("\n") ? t : t + "\n"),
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    columns: process.stdout.columns && process.stdout.columns > 40 ? process.stdout.columns : 100,
    readLine: (question) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        let answered = false;
        rl.question(question, (answer) => {
          answered = true;
          rl.close();
          resolve(answer);
        });
        rl.on("close", () => {
          if (!answered) resolve("");
        });
      }),
    openStore: loadStore,
    logExists: (stateDir) => existsSync(join(stateDir, DB_FILE)),
    now: () => Date.now(),
    untilStopped: () =>
      new Promise((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      }),
  };
}

/** Opens the real store on the SQLite file. */
function loadStore(stateDir: string): Store {
  return openStore(stateDir);
}

/** An error whose message is a sentence for the person. Exit code 1, or 2 for usage. */
export class AdminError extends Error {
  constructor(
    message: string,
    public readonly exitCode = 1,
  ) {
    super(message);
    this.name = "AdminError";
  }
}

const USAGE: Record<AdminCommand, string> = {
  pending: "mcp-safewrite pending [--state DIR] [--json]",
  approve: "mcp-safewrite approve <id> [--state DIR] [--yes] [--force]",
  reject: 'mcp-safewrite reject <id> [--reason "..."] [--state DIR] [--force]',
  release: "mcp-safewrite release <id> [--state DIR] [--force]",
  log: "mcp-safewrite log [<id>] [--state DIR] [--limit N] [--server S] [--tool T] [--status X] [--json]",
  resolve: "mcp-safewrite resolve <id> happened|not-happened [--state DIR]",
  ui: "mcp-safewrite ui [--state DIR] [--port N]",
};

export const STATE_HELP = "  --state DIR    where the log lives (default: ~/.mcp-safewrite, or MCP_SAFEWRITE_HOME)";
export const TERMINAL_RULE =
  "approve, reject and release are for a person: they refuse to run without a terminal. --force lets a script that a person started run them.";

/** What each command does and its flags, for `<command> --help`. */
const ABOUT: Record<AdminCommand, { what: string; flags: string[]; person?: boolean }> = {
  pending: { what: "Lists the calls that wait for a person to approve them.", flags: ["  --json         print the rows as JSON"] },
  approve: {
    what: "Approves one waiting call. It shows the call and asks before it approves.",
    flags: ["  --yes, -y      do not ask", "  --force        run without a terminal, and do not ask"],
    person: true,
  },
  reject: {
    what: "Rejects one waiting call. Nothing is sent and the agent is told.",
    flags: ['  --reason TEXT  why, shown to the agent', "  --force        run without a terminal"],
    person: true,
  },
  release: {
    what:
      "Frees the key of one finished write, so the same call can be sent again. The write stays in the log as done. " +
      "This is the way out for a unique rule on a tool that has no undo.",
    flags: ["  --force        run without a terminal"],
    person: true,
  },
  log: {
    what: "Lists recent writes, newest first. With an id: shows that write in full.",
    flags: [
      "  --limit, -n N  how many rows (default 30)",
      "  --server S     only this server",
      "  --tool T       only this tool",
      `  --status X     only these statuses, comma separated: ${WRITE_STATUSES.join(", ")}`,
      "  --json         print the rows as JSON",
    ],
  },
  resolve: {
    what: "Settles a write whose answer was lost (status unknown), after you checked whether it happened.",
    flags: [],
  },
  ui: {
    what: "Serves the local page for approving, rejecting, settling and releasing. It prints the address and does not open a browser.",
    flags: ["  --port N       the port to listen on (default 4477, or a free one when that is taken)"],
  },
};

/** The text of `mcp-safewrite <command> --help`. */
export function adminHelp(cmd: AdminCommand): string {
  const a = ABOUT[cmd];
  const lines = [`Usage: ${USAGE[cmd]}`, "", a.what, "", ...a.flags, STATE_HELP, "  --help, -h     this text"];
  if (a.person) lines.push("", TERMINAL_RULE.replace(/^approve, reject and release are/, `${cmd} is`).replace("they refuse", "it refuses").replace("run them", "run it"));
  return lines.join("\n");
}

/** The usage line of every admin command, for the main help. */
export function adminUsage(cmd: AdminCommand): string {
  return USAGE[cmd];
}

type Options = NonNullable<ParseArgsConfig["options"]>;

const STATE: Options = { state: { type: "string" }, help: { type: "boolean", short: "h" } };

const OPTIONS: Record<AdminCommand, Options> = {
  pending: { ...STATE, json: { type: "boolean" } },
  approve: { ...STATE, yes: { type: "boolean", short: "y" }, force: { type: "boolean" } },
  reject: { ...STATE, reason: { type: "string" }, yes: { type: "boolean", short: "y" }, force: { type: "boolean" } },
  release: { ...STATE, force: { type: "boolean" } },
  log: {
    ...STATE,
    limit: { type: "string", short: "n" },
    server: { type: "string" },
    tool: { type: "string" },
    status: { type: "string" },
    json: { type: "boolean" },
  },
  resolve: { ...STATE },
  ui: { ...STATE, port: { type: "string" }, "no-open": { type: "boolean" } },
};

export interface ParsedArgs {
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
}

/** Parses the arguments of one admin command. Throws AdminError (exit 2) with a sentence on bad input. */
export function parseAdminArgs(command: AdminCommand, argv: string[]): ParsedArgs {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS[command], allowPositionals: true, strict: true });
    return { values: values as ParsedArgs["values"], positionals };
  } catch (e) {
    const msg = (e as Error).message.replace(/\. To specify a positional argument.*$/s, ".");
    throw new AdminError(`${msg}\nUsage: ${USAGE[command]}`, 2);
  }
}

/**
 * Finds one write from what a person typed: the full id, the id without "w_",
 * or a unique prefix of either.
 */
export function findWrite(store: Pick<Store, "get" | "list">, input: string): WriteRecord {
  const typed = input.trim();
  if (typed === "") throw new AdminError("Give the id of a write, like w_ab12cd34.", 2);
  const full = typed.startsWith("w_") ? typed : `w_${typed}`;
  const exact = store.get(full) ?? (full !== typed ? store.get(typed) : undefined);
  if (exact) return exact;
  const matches = store
    .list({ limit: 1_000_000, includeDryRuns: true })
    .filter((r) => r.id.startsWith(full) || r.id.startsWith(typed));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new AdminError(`No write has the id ${stripControl(typed)}. Run "mcp-safewrite log" to see the ids.`);
  const shown = matches.slice(0, 5).map((r) => r.id).join(", ");
  throw new AdminError(
    `The id ${stripControl(typed)} matches ${matches.length} writes (${shown}${matches.length > 5 ? ", ..." : ""}). Type more of it.`,
  );
}

function isRefusal(x: WriteRecord | { refused: string }): x is { refused: string } {
  return typeof (x as { refused?: unknown }).refused === "string";
}

function positiveInt(text: string, what: string): number {
  if (!/^\d+$/.test(text)) throw new AdminError(`${what} must be a whole number, not "${stripControl(text)}".`, 2);
  return Number(text);
}

/** Runs one admin command. Returns the exit code. argv is what follows the command name. */
export async function runAdmin(command: string, argv: string[], io: Partial<AdminIO> = {}): Promise<number> {
  const env: AdminIO = { ...defaultIO(), ...io };
  if (!(ADMIN_COMMANDS as readonly string[]).includes(command)) {
    env.err(`Unknown command "${stripControl(command)}". Admin commands: ${ADMIN_COMMANDS.join(", ")}.`);
    return 2;
  }
  const cmd = command as AdminCommand;
  let store: Store | undefined;
  try {
    const args = parseAdminArgs(cmd, argv);
    if (args.values["help"]) {
      env.out(adminHelp(cmd));
      return 0;
    }
    // The terminal check comes before the store is opened: nothing is read or written without it.
    if ((cmd === "approve" || cmd === "reject" || cmd === "release") && !env.stdinIsTTY && !args.values["force"]) {
      const doing = cmd === "approve" ? "approving a call" : cmd === "reject" ? "rejecting a call" : "releasing a key";
      env.err(
        `Refused: ${doing} is for a person, and this command is not running in a terminal. ` +
          "Run it in a terminal, or pass --force if a person really is behind this script.",
      );
      return 1;
    }
    const stateDir = resolveStateDir({ flag: args.values["state"] as string | undefined });
    // Commands printed for the person carry --state when they gave it, so they reach the same log.
    const flag = typeof args.values["state"] === "string" ? stateFlagFor(stateDir) : "";
    if (cmd === "ui") return await runUi(args, stateDir, env);
    if (!env.logExists(stateDir)) {
      // Nothing was ever logged here. Looking must not create the directory or the file.
      if (cmd === "pending" || cmd === "log") {
        if (args.values["json"]) {
          env.out("[]");
          env.err(`No log at ${stateDir} yet.`);
        } else {
          env.out(`No log at ${stateDir} yet.`);
        }
        return 0;
      }
      env.err(`No log at ${stateDir} yet, so there is no write to ${cmd}. The log is made when the proxy first runs. If it lives somewhere else, pass --state DIR.`);
      return 1;
    }
    store = await env.openStore(stateDir);
    switch (cmd) {
      case "pending":
        return cmdPending(store, args, env, flag);
      case "approve":
      case "reject":
        return await cmdDecide(cmd, store, args, env, flag);
      case "release":
        return cmdRelease(store, args, env, flag);
      case "log":
        return cmdLog(store, args, env);
      case "resolve":
        return cmdResolve(store, args, env);
    }
  } catch (e) {
    if (e instanceof AdminError) {
      env.err(e.message);
      return e.exitCode;
    }
    env.err(`Error: ${(e as Error).message ?? String(e)}`);
    return 1;
  } finally {
    try {
      store?.close();
    } catch {
      // closing twice or after a failure is not worth a second message
    }
  }
}

function cmdPending(store: Store, args: ParsedArgs, env: AdminIO, flag: string): number {
  if (args.positionals.length > 0) throw new AdminError(`pending takes no id.\nUsage: ${USAGE.pending}`, 2);
  store.sweep(env.now());
  const now = env.now();
  const rows = store
    .list({ status: "pending", limit: 1000 })
    .filter((r) => r.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt);
  if (args.values["json"]) {
    env.out(jsonForTerminal(rows));
    return 0;
  }
  if (rows.length === 0) {
    env.out("Nothing is waiting.");
    return 0;
  }
  const style = makeStyle(env.stdoutIsTTY);
  const header = ["ID", "AGE", "LEFT", "SERVER", "TOOL", "ARGUMENTS"];
  const fixed = rows.map((r) => [
    r.id,
    ageInWords(r.createdAt, now),
    timeLeftInWords(r.approval.expiresAt, now),
    stripControl(r.server),
    stripControl(r.tool),
  ]);
  const argsWidth = Math.max(20, env.columns - widthOf([header.slice(0, 5), ...fixed]) - 2);
  const lines = table([header, ...rows.map((r, i) => [...fixed[i]!, oneLineJson(r.args, argsWidth)])]);
  env.out(style.dim(lines[0]!));
  for (const l of lines.slice(1)) env.out(l);
  env.out("");
  env.out(`${rows.length} waiting. Approve with "mcp-safewrite approve <id>${flag}", reject with "mcp-safewrite reject <id> --reason ...${flag}".`);
  return 0;
}

/** Width the first columns take in an aligned table, gaps included. */
function widthOf(rows: string[][]): number {
  const widths: number[] = [];
  for (const row of rows) row.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return widths.reduce((a, b) => a + b + 2, 0);
}

async function cmdDecide(cmd: "approve" | "reject", store: Store, args: ParsedArgs, env: AdminIO, flag: string): Promise<number> {
  if (args.positionals.length !== 1) throw new AdminError(`Give exactly one id.\nUsage: ${USAGE[cmd]}`, 2);
  store.sweep(env.now());
  const rec = findWrite(store, args.positionals[0]!);
  const style = makeStyle(env.stdoutIsTTY);
  env.out(formatRecord(rec, env.now(), style));
  env.out("");

  if (rec.status !== "pending") {
    // Let the store word the refusal, so the sentence is the same everywhere.
    const res = cmd === "approve" ? store.approve(rec.id, TERMINAL_DECIDER) : store.reject(rec.id, TERMINAL_DECIDER);
    env.err(isRefusal(res) ? res.refused : `${rec.id} is ${rec.status}, not waiting for a decision.`);
    return 1;
  }

  const force = args.values["force"] === true;
  const yes = args.values["yes"] === true || force;
  if (cmd === "approve" && !yes) {
    const answer = (await env.readLine("Approve? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      env.out("Not approved. Nothing changed.");
      return 1;
    }
  }

  const reason = typeof args.values["reason"] === "string" ? args.values["reason"] : undefined;
  const res = cmd === "approve" ? store.approve(rec.id, TERMINAL_DECIDER) : store.reject(rec.id, TERMINAL_DECIDER, reason);
  if (isRefusal(res)) {
    env.err(res.refused);
    return 1;
  }
  if (cmd === "approve") {
    env.out(approvedWords(res, store.isWatched(res.id), env.now(), flag));
  } else {
    env.out(`Rejected ${res.id}. Nothing was sent. The agent is told${reason ? " the reason" : " it was rejected"}.`);
  }
  return 0;
}

/** Adds the --state flag to the admin commands a sentence from the store names. */
function withStateFlag(text: string, flag: string): string {
  if (flag === "") return text;
  return text.replace(/mcp-safewrite (?:reject|approve|release|resolve) w_[A-Za-z0-9_-]+(?: (?:happened|not-happened))?/g, (m) => `${m}${flag}`);
}

function cmdRelease(store: Store, args: ParsedArgs, env: AdminIO, flag: string): number {
  if (args.positionals.length !== 1) throw new AdminError(`Give exactly one id.\nUsage: ${USAGE.release}`, 2);
  store.sweep(env.now());
  const rec = findWrite(store, args.positionals[0]!);
  env.out(formatRecord(rec, env.now(), makeStyle(env.stdoutIsTTY)));
  env.out("");
  const res = store.release(rec.id, TERMINAL_DECIDER);
  if (isRefusal(res)) {
    env.err(withStateFlag(res.refused, flag));
    return 1;
  }
  const label = res.keyLabel ? stripControl(res.keyLabel) : "its key";
  const again =
    res.keySource === "unique"
      ? `${stripControl(res.tool)} can run again for ${label}.`
      : "The same call is sent again the next time it is made.";
  env.out(`Released ${res.id}. It no longer holds ${res.keyLabel ? `the key ${label}` : "its key"}. The write stays in the log as done. ${again}`);
  return 0;
}

function cmdLog(store: Store, args: ParsedArgs, env: AdminIO): number {
  const now = env.now();
  const style = makeStyle(env.stdoutIsTTY);
  if (args.positionals.length > 1) throw new AdminError(`Give at most one id.\nUsage: ${USAGE.log}`, 2);
  if (args.positionals.length === 1) {
    const rec = findWrite(store, args.positionals[0]!);
    if (args.values["json"]) env.out(jsonForTerminal(rec));
    else env.out(formatRecord(rec, now, style));
    return 0;
  }

  const limit = args.values["limit"] === undefined ? 30 : positiveInt(String(args.values["limit"]), "--limit");
  const filter: WriteFilter = { limit, includeDryRuns: true };
  if (typeof args.values["server"] === "string") filter.server = args.values["server"];
  if (typeof args.values["tool"] === "string") filter.tool = args.values["tool"];
  if (typeof args.values["status"] === "string") {
    const wanted = args.values["status"].split(",").map((s) => s.trim()).filter(Boolean);
    for (const s of wanted) {
      if (!(WRITE_STATUSES as readonly string[]).includes(s)) {
        throw new AdminError(`"${stripControl(s)}" is not a status. Statuses: ${WRITE_STATUSES.join(", ")}.`, 2);
      }
    }
    filter.status = wanted.length === 1 ? (wanted[0] as WriteStatus) : (wanted as WriteStatus[]);
  }
  const rows = store
    .list(filter)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
  if (args.values["json"]) {
    env.out(jsonForTerminal(rows));
    return 0;
  }
  if (rows.length === 0) {
    const filtered = filter.server || filter.tool || filter.status;
    env.out(filtered ? "No write matches." : "The log is empty.");
    return 0;
  }
  env.out(formatLogList(rows, now, env.columns, style));
  return 0;
}

/** The log as aligned text, newest first as given. */
export function formatLogList(rows: WriteRecord[], now: number, columns: number, style = makeStyle(false)): string {
  const header = ["ID", "AGE", "STATUS", "SERVER", "TOOL", "ARGUMENTS", ""];
  const head = rows.map((r) => listCells(r, now, 1_000_000));
  const marksWidth = Math.max(0, ...head.map((c) => c[6]!.length));
  const fixedWidth = widthOf([header.slice(0, 5), ...head.map((c) => c.slice(0, 5))]);
  const argsWidth = Math.max(16, Math.min(60, columns - fixedWidth - marksWidth - 2));
  const cells = rows.map((r) => listCells(r, now, argsWidth));
  const lines = table([header, ...cells]);
  return [style.dim(lines[0]!), ...lines.slice(1)].join("\n");
}

function cmdResolve(store: Store, args: ParsedArgs, env: AdminIO): number {
  if (args.positionals.length !== 2) throw new AdminError(`Give an id and what happened.\nUsage: ${USAGE.resolve}`, 2);
  const [idText, outcomeText] = args.positionals as [string, string];
  const outcome = parseOutcome(outcomeText);
  if (!outcome) {
    throw new AdminError(`"${stripControl(outcomeText)}" is not an outcome. Use "happened" or "not-happened".\nUsage: ${USAGE.resolve}`, 2);
  }
  store.sweep(env.now());
  const rec = findWrite(store, idText);
  env.out(formatRecord(rec, env.now(), makeStyle(env.stdoutIsTTY)));
  env.out("");
  env.out(RESOLVE_EXPLAINED[outcome]);
  const res = store.resolve(rec.id, outcome, TERMINAL_DECIDER);
  if (isRefusal(res)) {
    env.err(res.refused);
    return 1;
  }
  env.out(`${res.id} is now ${res.status}.`);
  return 0;
}

export { RESOLVE_EXPLAINED };

export function parseOutcome(text: string): "happened" | "did_not_happen" | undefined {
  const t = text.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (t === "happened" || t === "yes") return "happened";
  if (t === "not-happened" || t === "did-not-happen" || t === "no") return "did_not_happen";
  return undefined;
}


async function runUi(args: ParsedArgs, stateDir: string, env: AdminIO): Promise<number> {
  if (args.positionals.length > 0) throw new AdminError(`ui takes no id.\nUsage: ${USAGE.ui}`, 2);
  const port = args.values["port"] === undefined ? undefined : positiveInt(String(args.values["port"]), "--port");
  if (port !== undefined && port > 65535) throw new AdminError("--port must be 65535 or less.", 2);
  const { startUi, DEFAULT_UI_PORT } = await import("../ui/server.js");
  const store = await env.openStore(stateDir);
  let ui: Awaited<ReturnType<typeof startUi>>;
  try {
    ui = await startUi({ store, port, now: env.now });
  } catch (e) {
    store.close();
    throw e;
  }
  const wanted = port ?? DEFAULT_UI_PORT;
  if (wanted !== 0 && ui.port !== wanted) env.out(`Port ${wanted} is taken, so the page uses port ${ui.port}.`);
  env.out("The approval page is running. Open this address in a browser on this computer:");
  env.out("");
  env.out(`  ${ui.url}`);
  env.out("");
  env.out("The address carries a secret token. Do not share it. No browser is opened for you. Press Ctrl-C to stop.");
  await env.untilStopped();
  await ui.close();
  store.close();
  return 0;
}
