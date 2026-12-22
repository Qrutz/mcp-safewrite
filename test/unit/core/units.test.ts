import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deriveKey, digest, getPath, stableJson } from "../../../src/core/keys.js";
import { holdsMarker, redactText, redactValue, storeArgs, storeResult } from "../../../src/core/redact.js";
import { resolveTemplate, resultData, resultIsEmpty } from "../../../src/core/template.js";
import { ago } from "../../../src/core/messages.js";
import { policy, tempDir } from "./helpers.js";
import { spawn } from "node:child_process";
import { openDb, retryBusy } from "../../../src/core/db.js";
import { SqliteStore } from "../../../src/core/store.js";

/**
 * For child process scripts: `openAny(file)` opens SQLite with node:sqlite when this Node
 * has it (22.13 and later) and with better-sqlite3 otherwise (Node 20).
 */
const BETTER_SQLITE = (() => {
  try {
    return createRequire(import.meta.url).resolve("better-sqlite3");
  } catch {
    return "better-sqlite3";
  }
})();
const OPEN_ANY_DRIVER = `
      const openAny = (file) => {
        try {
          const { DatabaseSync } = require("node:sqlite");
          return new DatabaseSync(file);
        } catch {
          const Better = require(${JSON.stringify(BETTER_SQLITE)});
          return new Better(file);
        }
      };`;

describe("stable JSON and digest", () => {
  it("ignores key order and tells values apart", () => {
    expect(stableJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(stableJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
    expect(digest("s", { a: 1, b: 2 })).toBe(digest("s", { b: 2, a: 1 }));
    expect(digest("s", { a: 1 })).not.toBe(digest("s", { a: "1" }));
    expect(digest("s", { a: 1 })).not.toBe(digest("other", { a: 1 }));
  });
  it("reads dot paths", () => {
    expect(getPath({ a: { b: [10, { c: 3 }] } }, "a.b.1.c")).toBe(3);
    expect(getPath({ "a.b": 5 }, "a.b")).toBe(5);
    expect(getPath({ a: 1 }, "a.b")).toBeUndefined();
  });
});

describe("key derivation", () => {
  const base = { argsHash: "h", secret: "s" };
  it("prefers the caller key, then declared values, then the automatic key", () => {
    const p = policy("create_invoice", { unique: ["order_id"] });
    const caller = deriveKey({ ...base, policy: policy("x"), args: { order_id: "O-1" }, callerKey: "abc" });
    expect(caller).toMatchObject({ ok: true, key: { source: "caller", key: "c:abc", label: 'idempotency_key "abc"' } });
    const both = deriveKey({ ...base, policy: p, args: { order_id: "O-1" }, callerKey: "abc" });
    expect(both).toMatchObject({ ok: true, key: { source: "unique", label: 'order_id "O-1"', alsoCarried: 'idempotency_key "abc"' } });
    const declared = deriveKey({ ...base, policy: p, args: { order_id: "O-1" }, callerKey: undefined });
    expect(declared).toMatchObject({ ok: true, key: { source: "unique", label: 'order_id "O-1"' } });
    const auto = deriveKey({ ...base, policy: policy("x"), args: { a: 1 }, callerKey: undefined });
    expect(auto).toMatchObject({ ok: true, key: { source: "auto", key: "a:h" } });
    const none = deriveKey({ ...base, policy: policy("x", { dedupeWindowMs: 0 }), args: { a: 1 }, callerKey: undefined });
    expect(none).toEqual({ ok: true, key: null });
  });
  it("counts a scalar by its text and reads dot paths", () => {
    const p = policy("t", { unique: ["order.id", "round"] });
    const a = deriveKey({ ...base, policy: p, args: { order: { id: 1042 }, round: 1, memo: "x" }, callerKey: undefined });
    const b = deriveKey({ ...base, policy: p, args: { order: { id: "1042" }, round: "1", memo: "y" }, callerKey: undefined });
    expect(a.ok && b.ok && a.key?.key === b.key?.key).toBe(true);
    expect(a.ok && a.key?.label).toBe('order.id "1042", round "1"');
  });
  it("derives nothing from a declaration when a value is missing or empty", () => {
    const p = policy("t", { unique: ["order_id"], dedupeWindowMs: 0 });
    for (const args of [{}, { order_id: "" }, { order_id: null }, { order_id: "  " }, { order_id: [] }]) {
      expect(deriveKey({ ...base, policy: p, args, callerKey: undefined })).toEqual({ ok: true, key: null });
    }
  });
  it("refuses a key that is not text or is too long, and hides one that looks secret", () => {
    const p = policy("t");
    expect(deriveKey({ ...base, policy: p, args: {}, callerKey: { a: 1 } }).ok).toBe(false);
    expect(deriveKey({ ...base, policy: p, args: {}, callerKey: "x".repeat(201) }).ok).toBe(false);
    const hidden = deriveKey({ ...base, policy: p, args: {}, callerKey: "sk_live_abcdefgh12345678" });
    expect(hidden.ok && hidden.key?.key.startsWith("c:h:")).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("sk_live_abcdefgh12345678");
  });
  it("hides a declared value that looks secret in the label", () => {
    const k = deriveKey({ ...base, policy: policy("t", { unique: ["api_key"] }), args: { api_key: "hunter2-very-secret" }, callerKey: undefined });
    expect(k.ok && k.key?.label).toBe("api_key (hidden)");
  });
});

describe("redaction", () => {
  it("hides values under secret-looking names at any depth", () => {
    const r = redactValue({ user: "ann", password: "hunter2", nested: [{ apiKey: "abc", Authorization: "x y" }], max_tokens: 100, token: "tkn", cvv: 123 });
    expect(r.changed).toBe(true);
    expect(r.value).toEqual({ user: "ann", password: "[redacted]", nested: [{ apiKey: "[redacted]", Authorization: "[redacted]" }], max_tokens: 100, token: "[redacted]", cvv: "[redacted]" });
  });
  it("hides credentials by shape inside ordinary strings", () => {
    const s = redactText("curl -H 'Authorization: Bearer abc.DEF-123456789' https://bob:pw123@host/x?api_key=zzz999&x=1 sk_live_ABCDEFGH12345678 ghp_abcdefghijklmnopqrstuvwxyz0123");
    for (const secret of ["abc.DEF-123456789", "pw123", "zzz999", "sk_live_ABCDEFGH12345678", "ghp_abcdefghijklmnopqrstuvwxyz0123"]) expect(s).not.toContain(secret);
    expect(s).toContain("x=1");
  });
  it("hides card numbers that pass the Luhn check and leaves other numbers", () => {
    expect(redactText("card 4242 4242 4242 4242 ok")).toBe("card [redacted card] ok");
    expect(redactText("card 4242424242424242")).toBe("card [redacted card]");
    expect(redactText("order 4242424242424243 at 1800000000000")).toBe("order 4242424242424243 at 1800000000000");
  });
  it("leaves plain words alone", () => {
    const v = { note: "Basic information about the bearer of this token count", title: "Pay invoice 1042" };
    expect(redactValue(v)).toEqual({ value: v, changed: false });
  });
  it("redacts JSON carried inside a text block", () => {
    const r = redactValue({ type: "text", text: JSON.stringify({ id: 1, secret: "s3cr3t-value" }) });
    expect(JSON.stringify(r.value)).not.toContain("s3cr3t-value");
    expect(JSON.stringify(r.value)).toContain('\\"id\\":1');
  });
  it("takes extra names per tool", () => {
    expect(redactValue({ memo: "private note", other: 1 }, ["memo"]).value).toEqual({ memo: "[redacted]", other: 1 });
  });
  it("reports whether stored arguments are exact", () => {
    expect(storeArgs({ a: 1 }).exact).toBe(true);
    expect(storeArgs({ password: "x" }).exact).toBe(false);
    const big = storeArgs({ body: "x".repeat(400_000) });
    expect(big.exact).toBe(false);
    expect(JSON.stringify(big.value).length).toBeLessThan(270_000);
    expect(holdsMarker(big.value)).toBe(true);
  });
  it("keeps binary blocks as type, size and digest", () => {
    const data = Buffer.from("hello image bytes").toString("base64");
    const s = storeResult({ content: [{ type: "text", text: "ok" }, { type: "image", data, mimeType: "image/png" }] });
    expect(s.partial).toBe(true);
    expect(s.info?.binaryBlocks).toBe(1);
    expect(s.result.content[1]).toMatchObject({ type: "image", mimeType: "image/png", omitted: true, bytes: 17 });
    expect(JSON.stringify(s.result)).not.toContain(data);
  });
  it("cuts a result over the limit and says so", () => {
    const s = storeResult({ content: [{ type: "text", text: "y".repeat(600_000) }], structuredContent: { big: "z".repeat(300_000) } });
    expect(s.partial).toBe(true);
    expect(s.info).toMatchObject({ cut: true, structuredContentDropped: true });
    expect(s.info?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(s.result))).toBeLessThanOrEqual(256 * 1024);
  });
  it("reports redaction as a fact, not by comparing text", () => {
    const clean = storeResult({ _meta: { b: 1, a: 2 }, isError: false, structuredContent: { z: 1, a: 2 }, content: [{ text: "fine", type: "text" }] } as never);
    expect(clean).toMatchObject({ partial: false, info: null });
    const dirty = storeResult({ _meta: { b: 1 }, content: [{ type: "text", text: "Bearer abc.DEF-123456789" }] });
    expect(dirty.info).toMatchObject({ redacted: true });
    expect(redactValue({ password: "[redacted]" }).changed).toBe(false);
  });
  it("marks a small clean result as whole", () => {
    const s = storeResult({ content: [{ type: "text", text: "fine" }], structuredContent: { id: 7 } });
    expect(s).toMatchObject({ partial: false, info: null });
  });
});

describe("templates", () => {
  const ctx = { args: { order_id: 1042, to: "ann@example.com", nested: { list: ["a", "b"] } }, result: '{"id":"inv_9","n":3}', result_text: "raw text" };
  it("keeps the type of a string that is exactly one reference", () => {
    expect(resolveTemplate({ id: "$args.order_id", all: "$args.nested", item: "$args.nested.list.1" }, ctx).value).toEqual({ id: 1042, all: { list: ["a", "b"] }, item: "b" });
  });
  it("interpolates references inside longer strings as text", () => {
    expect(resolveTemplate("Sent to $args.to. Order $args.order_id, list $args.nested.list", ctx).value).toBe('Sent to ann@example.com. Order 1042, list ["a","b"]');
  });
  it("reads a text result as JSON when a path goes into it", () => {
    expect(resolveTemplate(["$result.id", "$result.n", "$result", "$result_text"], ctx).value).toEqual(["inv_9", 3, '{"id":"inv_9","n":3}', "raw text"]);
  });
  it("reports an unresolved reference by name and never makes it empty", () => {
    const r = resolveTemplate({ a: "$args.missing", b: "x $prior.value y", c: "$lookup" }, ctx);
    expect(r.unresolved.sort()).toEqual(["$args.missing", "$lookup", "$prior.value"]);
    expect(r.value).toEqual({ a: "$args.missing", b: "x $prior.value y", c: "$lookup" });
  });
  it("flags values the log redacted", () => {
    const r = resolveTemplate({ t: "$args.token" }, { args: { token: "[redacted]" } });
    expect(r.hidden).toEqual(["$args.token"]);
  });
  it("leaves other dollar text alone", () => {
    expect(resolveTemplate("costs $100 and $argsx", ctx)).toMatchObject({ value: "costs $100 and $argsx", unresolved: [] });
  });
  it("picks structured content before text, and knows an empty result", () => {
    expect(resultData({ content: [{ type: "text", text: "t" }], structuredContent: { a: 1 } })).toEqual({ a: 1 });
    expect(resultIsEmpty({ content: [] })).toBe(true);
    expect(resultIsEmpty({ content: [{ type: "text", text: " [] " }] })).toBe(true);
    expect(resultIsEmpty({ content: [{ type: "text", text: "x" }] })).toBe(false);
  });
});

describe("words", () => {
  it("says how long ago", () => {
    expect([ago(1000), ago(40_000), ago(180_000), ago(2 * 3_600_000), ago(5 * 86_400_000)]).toEqual(["just now", "40 seconds ago", "3 minutes ago", "2 hours ago", "5 days ago"]);
  });
});

describe("the state file", () => {
  it("is created with mode 0600 in WAL mode", () => {
    const dir = join(tempDir(), "nested", "state");
    const db = openDb(dir);
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
    if (process.platform !== "win32") {
      expect(statSync(db.path).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    db.tx(() => {
      db.exec("CREATE TABLE t (a)");
      db.prepare("INSERT INTO t VALUES (?)").run(1);
    });
    expect(() =>
      db.tx(() => {
        db.prepare("INSERT INTO t VALUES (?)").run(2);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toMatchObject({ n: 1 });
    db.close();
    expect(readFileSync(db.path).subarray(0, 15).toString()).toBe("SQLite format 3");
  });
  it("tries again when SQLite says the file is busy", () => {
    let n = 0;
    const out = retryBusy(() => {
      if (++n < 4) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      return "done";
    });
    expect([out, n]).toEqual(["done", 4]);
    expect(() => retryBusy(() => {
      throw new Error("no such table: x");
    })).toThrow("no such table");
    expect(() => retryBusy(() => {
      throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
    }, 60)).toThrow("busy");
  });
  it("opens a new state directory while another process holds the file locked", async () => {
    const dir = tempDir();
    const file = join(dir, "state.db");
    // The child creates the file, takes an exclusive lock, and lets go after 700 ms.
    const script = `
      ${OPEN_ANY_DRIVER}
      const db = openAny(${JSON.stringify(file)});
      db.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS other (a);");
      console.log("locked");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 700);
    `;
    const child = spawn(process.execPath, ["--no-warnings", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    const locked = await new Promise<boolean>((resolve) => {
      child.stdout.on("data", (d: Buffer) => d.toString().includes("locked") && resolve(true));
      child.on("exit", () => resolve(false));
    });
    expect(locked, "the child process could not open SQLite with either driver").toBe(true);
    const stores = [new SqliteStore(dir), new SqliteStore(dir)];
    expect(stores[0]!.secret).toBe(stores[1]!.secret);
    expect(stores[0]!.getMeta("schema_version")).toBe("1");
    for (const s of stores) s.close();
    await exited;
  });
  it("lets several processes create one new state directory at the same moment", async () => {
    const dir = tempDir();
    const file = join(dir, "state.db");
    // Each child does what a proxy does first: open, switch to WAL, create a table, write.
    const script = `
      ${OPEN_ANY_DRIVER}
      const db = openAny(${JSON.stringify(file)});
      const end = Date.now() + 1500;
      (function go() {
        try {
          db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS noise (a); INSERT INTO noise VALUES (1); COMMIT;");
        } catch { try { db.exec("ROLLBACK"); } catch {} }
        if (Date.now() < end) setTimeout(go, 1); else db.close();
      })();
    `;
    const children = [0, 1, 2].map(() => spawn(process.execPath, ["--no-warnings", "-e", script], { stdio: "ignore" }));
    const codes = Promise.all(children.map((c) => new Promise<number | null>((resolve) => c.on("exit", resolve))));
    await new Promise((r) => setTimeout(r, 150));
    // The children are still at it: a child that could not load a driver would be gone by now.
    expect(children.every((c) => c.exitCode === null)).toBe(true);
    const opened: SqliteStore[] = [];
    for (let i = 0; i < 20; i++) opened.push(new SqliteStore(dir));
    expect(new Set(opened.map((s) => s.secret)).size).toBe(1);
    for (const s of opened) s.close();
    expect(await codes).toEqual([0, 0, 0]);
  });
  it("refuses an unknown driver name with a sentence", () => {
    process.env["MCP_SAFEWRITE_SQLITE"] = "postgres";
    try {
      expect(() => openDb(tempDir())).toThrow(/Use "node" or "better-sqlite3"/);
    } finally {
      delete process.env["MCP_SAFEWRITE_SQLITE"];
    }
  });
});
