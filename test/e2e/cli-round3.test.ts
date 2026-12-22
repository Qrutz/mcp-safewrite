// Fix round 3, through the built CLI: no hint may send a person to something that
// cannot work. Help, release, an undo that waits for approval, a state directory with
// no log, and the undo usage hint.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { CLI, ROOT, Sandbox, textOf, waitFor, writeIdOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsConfig, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

interface Running {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  done: Promise<number | null>;
}

/** Runs the CLI with exactly these arguments, stdin not a terminal. */
function run(args: string[]): Running {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
  env.NO_COLOR = "1";
  delete env.MCP_SAFEWRITE_HOME;
  const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  sb.track(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (err += d));
  const done = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  return { child, out: () => out, err: () => err, done };
}

describeE2E("fix round 3: the CLI", () => {
  it("--help lists every command with its flags, and each command answers --help", async () => {
    sb = Sandbox.create("r3-help");
    const main = run(["--help"]);
    expect(await main.done).toBe(0);
    const help = main.out();
    for (const line of [
      "mcp-safewrite pending [--json]",
      "mcp-safewrite approve <id> [--yes] [--force]",
      "mcp-safewrite reject <id> [--reason TEXT] [--force]",
      "mcp-safewrite release <id> [--force]",
      "mcp-safewrite log [<id>]",
      "mcp-safewrite resolve <id> happened|not-happened",
      "mcp-safewrite ui [--port N]",
      "mcp-safewrite undo <id> [--dry-run]",
      "mcp-safewrite check (--config FILE | -- <server command>)",
      "--state DIR",
      "approve, reject and release are for a person: they refuse to run without a",
      "terminal. --force lets a script that a person started run them.",
    ]) {
      expect(help).toContain(line);
    }
    for (const cmd of ["pending", "approve", "reject", "release", "log", "resolve", "ui", "undo", "check"]) {
      const r = run([cmd, "--help"]);
      expect(await r.done, cmd).toBe(0);
      expect(r.out(), cmd).toContain(`Usage: mcp-safewrite ${cmd}`);
      expect(r.err(), cmd).toBe("");
    }
    // Nothing was created by asking for help.
    expect(existsSync(sb.path("state/state.db"))).toBe(false);
  });

  it("log and pending on a state directory that does not exist create nothing", async () => {
    sb = Sandbox.create("r3-nolog");
    const dir = sb.path("never-made");
    for (const cmd of ["log", "pending"]) {
      const r = run([cmd, "--state", dir]);
      expect(await r.done).toBe(0);
      expect(r.out().trim()).toBe(`No log at ${dir} yet.`);
    }
    const json = run(["pending", "--json", "--state", dir]);
    expect(await json.done).toBe(0);
    expect(JSON.parse(json.out())).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    // A directory that is there but holds no log: no file is made in it either.
    const empty = run(["log", "--state", sb.stateDir]);
    expect(await empty.done).toBe(0);
    expect(empty.out().trim()).toBe(`No log at ${sb.stateDir} yet.`);
    expect(existsSync(sb.path("state/state.db"))).toBe(false);
  });

  it("undo without --config or a server command says how to give one, with the id in place", async () => {
    sb = Sandbox.create("r3-undo-usage");
    const r = run(["undo", "w_abc23456"]);
    expect(await r.done).toBe(2);
    expect(r.err()).toContain("  mcp-safewrite undo w_abc23456 --config FILE");
    expect(r.err()).toContain("  mcp-safewrite undo w_abc23456 -- <server command>");
    expect(r.err()).not.toContain("mcp-safewrite -- w_abc23456");
    expect(r.out()).toBe("");
  });

  it("a unique rule on a tool with no undo: the agent is told the release command, and it works", async () => {
    sb = Sandbox.create("r3-release");
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: { create_invoice: { unique: ["order_id"] } } }) });
    const first = await proxy.call("create_invoice", invoiceArgs("O-3001"));
    const id = writeIdOf(first)!;
    const replay = await proxy.call("create_invoice", invoiceArgs("O-3001"));
    const command = `mcp-safewrite release ${id} --state ${sb.stateDir}`;
    expect(textOf(replay)).toContain(`This write cannot be undone through the proxy. A person can free the rule with: ${command}`);
    expect(textOf(replay)).not.toContain("undo_write");
    const other = await proxy.call("create_invoice", invoiceArgs("O-3001", 999));
    expect(other.isError).toBe(true);
    expect(textOf(other)).toContain(command);
    expect(textOf(other)).not.toContain("undo_write");
    expect(sb.hitCount("create_invoice")).toBe(1);

    // The command as printed, run by a script: refused without a terminal, then forced.
    const refused = run(command.split(" ").slice(1));
    expect(await refused.done).toBe(1);
    expect(refused.err()).toContain("releasing a key is for a person");
    const released = run([...command.split(" ").slice(1), "--force"]);
    expect(await released.done).toBe(0);
    expect(released.out()).toContain(`Released ${id}.`);
    const rec = await sb.record(id);
    expect(rec).toMatchObject({ status: "ok", holdsKey: false });
    expect(rec.detail).toMatch(/Key released by terminal at /);

    const again = await proxy.call("create_invoice", invoiceArgs("O-3001", 999));
    expect(again.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(2);
    const twice = run(["release", id, "--state", sb.stateDir, "--force"]);
    expect(await twice.done).toBe(1);
    expect(twice.err()).toContain("holds no key");
  });

  it("undo of a tool that needs approval waits, is sent once approved, and prints the result", async () => {
    sb = Sandbox.create("r3-undo-wait");
    const config = paymentsConfig(sb, { tools: paymentsTools({ void_invoice: { approve: true } }), top: { approval: { wait: "1s" } } });
    const file = sb.writeConfig({ state: sb.stateDir, ...config });
    const proxy = await sb.start({ config });
    const id = writeIdOf(await proxy.call("create_invoice", invoiceArgs("O-3101")))!;

    const undo = run(["undo", id, "--config", file]);
    await waitFor(() => /needs a person to approve it/.test(undo.out()), "the undo to say it waits");
    const undoId = /mcp-safewrite approve (w_\w+)/.exec(undo.out())![1]!;
    expect(undo.out()).toContain(`  mcp-safewrite approve ${undoId} --state ${sb.stateDir}`);
    expect(undo.out()).not.toMatch(/approval_status|undo_write|recent_writes|resolve_write/);
    // Longer than the agent's wait: the command is still there and nothing was sent.
    await new Promise((r) => setTimeout(r, 1500));
    expect(undo.child.exitCode).toBeNull();
    expect(sb.hitCount("void_invoice")).toBe(0);

    const approved = await sb.approve(undoId);
    expect(approved.code).toBe(0);
    expect(approved.stdout).toContain(`Approved ${undoId}. The proxy that asked is running and sends the undo within a moment.`);
    expect(await undo.done).toBe(0);
    expect(undo.out()).toContain(`Write ${id} was undone by ${undoId}`);
    expect(undo.out() + undo.err()).not.toMatch(/approval_status|undo_write|recent_writes|resolve_write/);
    expect(sb.hitCount("void_invoice")).toBe(1);
    expect((await sb.record(id)).undoneBy).toBe(undoId);
  });

  it("a rejected undo ends the command with exit code 1", async () => {
    sb = Sandbox.create("r3-undo-reject");
    const config = paymentsConfig(sb, { tools: paymentsTools({ void_invoice: { approve: true } }) });
    const file = sb.writeConfig({ state: sb.stateDir, ...config });
    const proxy = await sb.start({ config });
    const id = writeIdOf(await proxy.call("create_invoice", invoiceArgs("O-3201")))!;
    const undo = run(["undo", id, "--config", file]);
    await waitFor(() => /needs a person to approve it/.test(undo.out()), "the undo to say it waits");
    const undoId = /mcp-safewrite approve (w_\w+)/.exec(undo.out())![1]!;
    await sb.reject(undoId, "keep it");
    expect(await undo.done).toBe(1);
    expect(undo.err()).toContain(`Undo ${undoId} of write ${id} was rejected from the terminal. Reason given: keep it. Nothing was sent.`);
    expect(sb.hitCount("void_invoice")).toBe(0);
  });

  it("Ctrl-C leaves the undo pending; approve says nothing is watching; the same command sends it", async () => {
    sb = Sandbox.create("r3-undo-ctrlc");
    const config = paymentsConfig(sb, { tools: paymentsTools({ void_invoice: { approve: true } }) });
    const file = sb.writeConfig({ state: sb.stateDir, ...config });
    const proxy = await sb.start({ config });
    const id = writeIdOf(await proxy.call("create_invoice", invoiceArgs("O-3301")))!;
    const undo = run(["undo", id, "--config", file]);
    await waitFor(() => /Ctrl-C stops the wait/.test(undo.out()), "the undo to say it waits");
    const undoId = /mcp-safewrite approve (w_\w+)/.exec(undo.out())![1]!;
    undo.child.kill("SIGINT");
    expect(await undo.done).toBe(130);
    expect(undo.out()).toContain(`Stopped waiting. Undo ${undoId} of write ${id} is still pending and nothing was sent.`);
    expect(await sb.status(undoId)).toBe("pending");

    const approved = await sb.approve(undoId);
    expect(approved.stdout).toContain("No running proxy is watching this request, so nothing is sent yet.");
    expect(approved.stdout).toContain(`run the same "mcp-safewrite undo ${id} --state ${sb.stateDir} ..." command again`);
    await new Promise((r) => setTimeout(r, 700));
    expect(sb.hitCount("void_invoice")).toBe(0);
    expect(await sb.status(undoId)).toBe("approved");

    const again = run(["undo", id, "--config", file]);
    expect(await again.done).toBe(0);
    expect(again.out()).toContain("was approved. Sending it now.");
    expect(again.out()).toContain(`Write ${id} was undone by ${undoId}`);
    expect(sb.hitCount("void_invoice")).toBe(1);
  });

  it("a native dry run tells the agent it was logged, and the log has it", async () => {
    sb = Sandbox.create("r3-native-dry");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const r = await proxy.call("create_charge", { amount: 500, currency: "EUR", customer: "cus_1", dry_run: true });
    const id = writeIdOf(r)!;
    expect(textOf(r)).toContain(`It is logged as dry run ${id}, because the upstream saw it.`);
    expect(textOf(r)).not.toMatch(/nothing was logged|cannot be undone/);
    expect(await sb.status(id)).toBe("dry_run");
  });
});
