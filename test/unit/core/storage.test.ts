import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openStore } from "../../../src/core/index.js";
import { OWN_TOOL_NAMES } from "../../../src/types.js";
import { makeWorld, meta, ok, policy, text, until } from "./helpers.js";

const DAY = 86_400_000;

function rawBytes(dir: string): Buffer {
  return Buffer.concat(readdirSync(dir).map((f) => readFileSync(join(dir, f))));
}

describe("redaction on disk", () => {
  it("a secret in arguments, results, prior values, keys and errors never reaches the state files", async () => {
    const secrets = ["hunter2-PW-zzq", "sk_live_QQQQWWWW11112222", "note-PRIVATE-xyz", "Bearer tok.EN-987654321", "4242 4242 4242 4242", "prior-SECRET-val-77"];
    const w = makeWorld([
      policy("login", { redact: ["memo"], unique: ["api_key"], lookup: { tool: "find", args: { password: "$args.password" } } }),
      policy("find", { kind: "read" }),
      policy("set_secret", {
        dedupeWindowMs: 0,
        undo: { restore: { read: { tool: "get_secret", args: {} }, write: { tool: "set_secret", args: { secret: "$prior.secret" } } } },
      }),
      policy("get_secret", { kind: "read" }),
      policy("wire", { approve: true }),
    ]);
    w.upstream.on("login", (a) => ({
      content: [{ type: "text", text: JSON.stringify({ session: "ok", password: a["password"], card: "4242 4242 4242 4242" }) }],
      structuredContent: { echo: a, auth: "Bearer tok.EN-987654321" },
    }));
    w.upstream.on("get_secret", () => ok({ secret: "prior-SECRET-val-77" }));
    const args = { user: "ann", password: "hunter2-PW-zzq", api_key: "sk_live_QQQQWWWW11112222", memo: "note-PRIVATE-xyz", nested: { headers: { Authorization: "Bearer tok.EN-987654321" } } };
    const first = await w.call("login", args);
    // The live result is passed on whole. Only the stored copy is redacted.
    expect(JSON.stringify(first)).toContain("hunter2-PW-zzq");
    const replay = await w.call("login", args);
    expect(meta(replay)["replayed"]).toBe(true);
    for (const s of secrets) expect(JSON.stringify(replay)).not.toContain(s);
    await w.call("login", { ...args, idempotency_key: "sk_live_QQQQWWWW11112222" });
    w.upstream.next("login", { fail: "answered" });
    w.upstream.callTool = ((orig) => async (server, tool, a, o) => {
      if (tool === "login" && a["user"] === "err") throw Object.assign(new Error("bad header Authorization: Bearer tok.EN-987654321"), { phase: "answered" });
      return orig(server, tool, a, o);
    })(w.upstream.callTool.bind(w.upstream));
    await w.call("login", { user: "err", api_key: "other-key-1" });
    await w.call("set_secret", { secret: "hunter2-PW-zzq" });
    await w.call("wire", { password: "hunter2-PW-zzq", iban: "x" });
    await w.own("recent_writes", {});
    expect(w.core.store.list({ includeDryRuns: true }).length).toBeGreaterThanOrEqual(4);
    const check = (): void => {
      const bytes = rawBytes(w.dir);
      for (const s of secrets) {
        expect(bytes.includes(Buffer.from(s, "utf8")), `"${s}" found in the state files`).toBe(false);
        expect(bytes.includes(Buffer.from(s, "utf16le")), `"${s}" found in the state files as utf16`).toBe(false);
      }
      expect(bytes.includes(Buffer.from("ann"))).toBe(true);
    };
    check();
    await w.core.shutdown(100);
    expect(existsSync(join(w.dir, "state.db"))).toBe(true);
    check();
  });
});

describe("retention", () => {
  it("strips rows that hold a caller or declared key, deletes the rest, and leaves rows in flight", async () => {
    const w = makeWorld([policy("inv", { unique: ["order_id"] }), policy("post"), policy("free", { dedupeWindowMs: 0 }), policy("wire", { approve: true, dedupeWindowMs: 0 })]);
    const declared = String(meta(await w.call("inv", { order_id: "O-1", note: "n" }))["id"]);
    const caller = String(meta(await w.call("post", { a: 1, idempotency_key: "k" }))["id"]);
    const auto = String(meta(await w.call("post", { a: 2 }))["id"]);
    const none = String(meta(await w.call("free", { a: 3 }))["id"]);
    w.upstream.next("post", { isError: true });
    const failed = String(meta(await w.call("post", { a: 4, idempotency_key: "k2" }))["id"]);
    w.clock.t += 31 * DAY;
    const recent = String(meta(await w.call("post", { a: 5 }))["id"]);
    expect(w.core.store.prune()).toEqual({ stripped: 2, deleted: 3 });
    expect(w.core.store.prune()).toEqual({ stripped: 0, deleted: 0 });
    for (const id of [auto, none, failed]) expect(w.core.store.get(id)).toBeUndefined();
    expect(w.core.store.get(recent)?.args).toEqual({ a: 5 });
    for (const id of [declared, caller]) {
      expect(w.core.store.get(id)).toMatchObject({ args: null, result: null, holdsKey: true, status: "ok" });
      expect(w.core.store.get(id)?.argsHash).toMatch(/^[0-9a-f]{64}$/);
    }
    // "One invoice per order" still holds after retention.
    const again = await w.call("inv", { order_id: "O-1", note: "n" });
    expect(meta(again)["replayed"]).toBe(true);
    expect(text(again)).toContain("Its arguments and result were removed after the retention time.");
    expect((await w.call("inv", { order_id: "O-1", note: "other" })).isError).toBe(true);
    expect(w.upstream.count("inv")).toBe(1);
    expect(text(await w.core.undo({ id: declared }))).toContain("older than the retention time");
  });
  it("keeps a pending request however old, and keeps everything when retention is forever", async () => {
    const w = makeWorld([policy("wire", { approve: true }), policy("post")], { core: { retentionMs: null, approvalTimeoutMs: 400 * DAY } });
    await w.call("wire", { a: 1 });
    await w.call("post", { a: 1 });
    w.clock.t += 365 * DAY;
    expect(w.core.store.prune()).toEqual({ stripped: 0, deleted: 0 });
    w.core.crash();
    const short = makeWorld([policy("wire", { approve: true }), policy("post")], { dir: w.dir, clock: w.clock, core: { retentionMs: DAY, approvalTimeoutMs: 400 * DAY } });
    const rows = short.core.store.list();
    expect(rows.map((r) => r.status)).toEqual(["pending"]);
  });
  it("the CLI's store prunes by the retention the proxy wrote", async () => {
    const w = makeWorld([policy("free", { dedupeWindowMs: 0 })], { core: { retentionMs: 2 * DAY } });
    await w.call("free", {});
    w.core.crash();
    const store = openStore(w.dir);
    expect(store.list()).toHaveLength(1);
    expect(store.prune(Date.now() + 10 * DAY)).toEqual({ stripped: 0, deleted: 0 }); // the row is stamped with the test clock, far ahead
    expect(store.prune(w.clock.t + 3 * DAY)).toEqual({ stripped: 0, deleted: 1 });
    store.close();
  });
});

/** Why a driver cannot be used on this Node, or undefined when it loads. */
function driverMissing(driver: "node" | "better-sqlite3"): string | undefined {
  const req = createRequire(join(process.cwd(), "package.json"));
  try {
    req(driver === "node" ? "node:sqlite" : "better-sqlite3");
    return undefined;
  } catch (e) {
    return driver === "node"
      ? `Node ${process.version} has no node:sqlite (it needs Node 22.13 or later). The better-sqlite3 case covers this Node.`
      : `better-sqlite3 does not load on Node ${process.version}: ${(e as Error).message}`;
  }
}

describe.each(["node", "better-sqlite3"] as const)("the store on the %s driver", (driver) => {
  afterEach(() => {
    delete process.env["MCP_SAFEWRITE_SQLITE"];
  });
  it("runs the whole life of a write", async (ctx) => {
    const missing = driverMissing(driver);
    if (missing) ctx.skip(missing);
    process.env["MCP_SAFEWRITE_SQLITE"] = driver;
    const pol = [policy("pay", { unique: ["ref"] }), policy("wire", { approve: true }), policy("post")];
    const w = makeWorld(pol);
    expect(w.core.store.db.driver).toBe(driver);
    const first = await w.call("pay", { ref: 7, amount: 1 });
    expect(meta(await w.call("pay", { ref: "7", amount: 1 }))["replayed"]).toBe(true);
    expect((await w.call("pay", { ref: 7, amount: 2 })).isError).toBe(true);
    const pending = String(meta(await w.call("wire", { a: 1 }))["id"]);
    expect(w.core.store.approve(pending, "tester")).toMatchObject({ status: "approved" });
    await until(() => w.core.store.get(pending)?.status === "ok");
    w.upstream.next("post", { fail: "no_answer" });
    const lost = String(meta(await w.call("post", { b: 1 }))["id"]);
    expect(w.core.store.resolve(lost, "did_not_happen", "tester")).toMatchObject({ status: "failed", holdsKey: false });
    expect(w.core.store.reject(pending, "tester")).toHaveProperty("refused");
    expect(w.core.store.approve("w_missing1", "tester")).toEqual({ refused: "No write with id w_missing1 is in the log." });
    const rows = w.core.store.list();
    expect(rows.map((r) => r.status)).toEqual(["failed", "ok", "ok"]);
    expect(w.core.store.list({ status: ["failed"], server: "stub", tool: "post", limit: 5, since: 0 })).toHaveLength(1);
    expect(w.core.store.get(String(meta(first)["id"]))).toMatchObject({ replays: 1, createdAt: w.clock.t, keyLabel: 'ref "7"' });
    // Two concurrent calls through two stores on this driver make one call.
    const other = makeWorld(pol, { dir: w.dir, clock: w.clock, upstream: w.upstream });
    w.upstream.next("pay", { delayMs: 30 });
    await Promise.all([w.call("pay", { ref: 8 }), other.call("pay", { ref: 8 })]);
    expect(w.upstream.calls.filter((c) => c.tool === "pay" && c.args["ref"] === 8)).toHaveLength(1);
    await w.core.shutdown(50);
    const cli = openStore(w.dir);
    expect(cli.list()).toHaveLength(4);
    cli.sweep();
    cli.close();
  });
});

describe("the proxy's own tools", () => {
  it("are the five named in the contract, with short descriptions that say when to call them", () => {
    const w = makeWorld([policy("post")]);
    const tools = w.core.ownTools();
    expect(tools.map((t) => t.name)).toEqual([...OWN_TOOL_NAMES]);
    for (const t of tools) {
      expect(t.description.split(/\s+/).length, t.name).toBeLessThanOrEqual(62);
      expect(t.description, t.name).toMatch(/Call this (when|before|after)/);
      expect(t.description).not.toMatch(/[—–]/);
      expect(t.inputSchema["type"]).toBe("object");
    }
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations.readOnlyHint]));
    expect(hints).toEqual({ recent_writes: true, undo_write: false, approval_status: false, preview_write: true, resolve_write: false });
    expect(tools.find((t) => t.name === "undo_write")?.annotations.destructiveHint).toBe(true);
  });
  it("recent_writes lists writes with exposed names, age, status, arguments and undo, and servers that are down first", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } } }), policy("void_invoice"), policy("post")]);
    w.policies.problems.set("crm", "connection refused");
    w.policies.exposedName = (server, tool) => (tool === "post" ? `${server}_post` : tool);
    w.upstream.on("create_invoice", () => ok({ id: "inv_1" }));
    const inv = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    w.clock.t += 120_000;
    w.upstream.next("post", { fail: "no_answer" });
    const lost = String(meta(await w.call("post", { body: "x" }))["id"]);
    const r = await w.own("recent_writes", {});
    const lines = text(r).split("\n");
    expect(lines[0]).toBe('[mcp-safewrite] safewrite_status: server "crm" is not connected (connection refused). Its tools are absent.');
    expect(lines[1]).toBe("2 writes, newest first. Reads are not logged.");
    expect(lines[2]).toBe(`${lost} | just now | unknown (sent, no answer) | stub_post | server stub | arguments {"body":"x"} | settle with resolve_write`);
    expect(lines[3]).toBe(`${inv} | 2 minutes ago | done | create_invoice | server stub | arguments {"order_id":"O-1"} | key order_id "O-1" | undo available`);
    expect(r.structuredContent).toMatchObject({ servers: { notConnected: [{ server: "crm", problem: "connection refused" }] }, writes: [{ id: lost, tool: "stub_post", status: "unknown" }, { id: inv, undoAvailable: true }] });
    await w.core.undo({ id: inv });
    const after = text(await w.own("recent_writes", { limit: 1, status: "ok", server: "stub" }));
    expect(after).toContain("safewrite_status: server");
    expect(after).toContain(`undo of ${inv} with void_invoice`);
    expect((await w.own("recent_writes", { status: "nope" })).isError).toBe(true);
    w.policies.problems.clear();
    expect(text(await w.own("recent_writes", { status: "rejected" }))).toBe("[mcp-safewrite] safewrite_status: every configured server is connected.\nNo writes in the log match.");
  });
  it("resolve_write refuses what is not unknown and bad input, in words", async () => {
    const w = makeWorld([policy("post")]);
    const id = String(meta(await w.call("post", {}))["id"]);
    expect(text(await w.own("resolve_write", { id, outcome: "happened" }))).toContain(`Write ${id} is ok. Only a write with status unknown`);
    expect((await w.own("resolve_write", { id, outcome: "maybe" })).isError).toBe(true);
    expect((await w.own("resolve_write", {})).isError).toBe(true);
    expect((await w.own("undo_write", {})).isError).toBe(true);
    expect((await w.own("undo_write", { id, dry_run: "perhaps" })).isError).toBe(true);
  });
});
