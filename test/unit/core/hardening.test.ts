/**
 * Behaviour decided after the adversarial review: scopes, the settle time of a lookup,
 * liveness across a clock jump, an answer the log cannot take, undo after a lost answer,
 * redaction shapes, and the dryRun spelling.
 */
import { mkdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { jsonForTerminal, showInvisible, stripControl } from "../../../src/cli/format.js";
import { openDb } from "../../../src/core/db.js";
import { redactText, redactValue, storeArgs } from "../../../src/core/redact.js";
import { SqliteStore } from "../../../src/core/store.js";
import { esc } from "../../../src/ui/page.js";
import { FakeUpstream, makeWorld, meta, ok, policy, tempDir, text, until } from "./helpers.js";

describe("scopes", () => {
  it("two proxies of one project share keys, two projects do not, and a row shows its scope", async () => {
    const up = new FakeUpstream();
    const a = makeWorld([policy("pay")], { upstream: up, scope: "config /p/one.json" });
    const same = makeWorld([policy("pay")], { upstream: up, dir: a.dir, clock: a.clock, scope: "config /p/one.json" });
    const other = makeWorld([policy("pay")], { upstream: up, dir: a.dir, clock: a.clock, scope: "config /p/two.json" });
    await a.call("pay", { n: 1, idempotency_key: "k" });
    expect(meta(await same.call("pay", { n: 1, idempotency_key: "k" }))["replayed"]).toBe(true);
    expect(meta(await other.call("pay", { n: 1, idempotency_key: "k" }))["replayed"]).toBe(false);
    expect(up.count("pay")).toBe(2);
    expect(a.core.store.list({}).map((r) => r.scopeLabel).sort()).toEqual(["stub (config /p/one.json)", "stub (config /p/two.json)"]);
    // A dry run looks in its own scope only.
    expect(meta(await other.call("pay", { n: 2, idempotency_key: "k2", dry_run: true }))["realCallWould"]).toBe("send");
    expect(meta(await same.call("pay", { n: 1, idempotency_key: "k", dry_run: true }))["realCallWould"]).toBe("replay");
  });

  it("an undo row has the scope of the write it undoes, and the CLI may undo across scopes", async () => {
    const pol = [policy("make", { undo: { tool: "unmake", args: { n: "$args.n" } } }), policy("unmake", { dedupeWindowMs: 0 })];
    const a = makeWorld(pol, { scope: "directory /a" });
    const b = makeWorld(pol, { dir: a.dir, clock: a.clock, upstream: a.upstream, scope: "directory /b" });
    const id = String(meta(await a.call("make", { n: 1 }))["id"]);
    expect((await b.core.undo({ id })).isError).toBe(true);
    const undone = await b.core.undo({ id, anyScope: true });
    expect(undone.isError).toBeFalsy();
    const undoRow = a.core.store.list({}).find((r) => r.kind === "undo")!;
    expect(undoRow.scopeLabel).toBe("stub (directory /a)");
  });

  it("a state file from before scopes keeps working, and its rows still hold their keys", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    // A version 1 file: the writes table without the scope columns, and one finished write.
    const first = new SqliteStore(dir);
    first.db.exec("DROP INDEX writes_key_holder");
    first.db.exec("ALTER TABLE writes DROP COLUMN scope");
    first.db.exec("ALTER TABLE writes DROP COLUMN scope_label");
    first.db.exec("ALTER TABLE writes DROP COLUMN lookup_result");
    first.db.exec("CREATE UNIQUE INDEX writes_key_holder ON writes (server, tool, key) WHERE holds_key = 1 AND key IS NOT NULL");
    first.setMeta("schema_version", "1");
    first.close();

    const old = openDb(dir);
    old
      .prepare(
        "INSERT INTO writes (id, kind, server, tool, status, args, args_hash, key, key_source, key_label, holds_key, created_at) VALUES ('w_oldrow22', 'call', 'stub', 'pay', 'ok', '{}', 'h', 'c:k', 'caller', 'idempotency_key k', 1, ?)",
      )
      .run(1_800_000_000_000 - 1000);
    old.close();

    const w = makeWorld([policy("pay")], { dir, scope: "directory /now" });
    expect(w.core.store.getMeta("schema_version")).toBe("2");
    expect(w.core.store.get("w_oldrow22")).toMatchObject({ status: "ok", holdsKey: true, scopeLabel: null });
    // The old row's key is honoured (here with other arguments: a refusal, and nothing is sent).
    const r = await w.call("pay", { n: 1, idempotency_key: "k" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("w_oldrow22");
    expect(w.upstream.count("pay")).toBe(0);
    expect(text(await w.own("recent_writes", {}))).toContain("w_oldrow22");
  });
});

describe("liveness", () => {
  it("after a gap, another proxy is not called dead at the first look, and is at a later one if it stays silent", () => {
    const dir = tempDir();
    const clock = { t: 1_800_000_000_000 };
    const watcher = new SqliteStore(dir, { now: () => clock.t });
    const sender = new SqliteStore(dir, { now: () => clock.t });
    sender.registerInstance("i_sender");
    const row = sender.claim({ kind: "call", server: "s", tool: "t", status: "running", args: {}, argsExact: true, argsHash: "h", instance: "i_sender" }, 0);
    const id = "inserted" in row ? row.inserted.id : "";
    watcher.sweep();
    expect(watcher.get(id)?.status).toBe("running");
    // The laptop sleeps for an hour. Both heartbeats are old when it wakes.
    clock.t += 3_600_000;
    watcher.sweep();
    expect(watcher.get(id)?.status).toBe("running");
    // The sender wakes too and writes its heartbeat: still alive.
    sender.heartbeat("i_sender");
    clock.t += 4_000;
    watcher.sweep();
    expect(watcher.get(id)?.status).toBe("running");
    // Now the sender really stops. Its heartbeat gets old, and stays old over two looks.
    sender.forgetSelf();
    clock.t += 11_000;
    watcher.sweep();
    clock.t += 4_000;
    watcher.sweep();
    // Same pid as this test process, so the "process is still there" rule does not apply.
    expect(watcher.get(id)?.status).toBe("unknown");
    watcher.close();
    sender.close();
  });
});

describe("an answer the log cannot take", () => {
  it("is kept in memory, said to the caller and to a repeat, and recorded when the log works again", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("pay")], { upstream: up });
    up.on("pay", () => ok({ paid: true }));
    const store = w.core.store as unknown as { finish: (...a: unknown[]) => unknown };
    const real = store.finish.bind(store);
    let broken = true;
    store.finish = (...a: unknown[]) => {
      if (broken) throw new Error("database or disk is full");
      return real(...a);
    };
    const r = await w.call("pay", { n: 1 });
    expect(up.count("pay")).toBe(1);
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('{"paid":true}');
    expect(text(r)).toContain("was sent and the upstream answered without error, but the log could not record the answer. Do not send it again.");
    expect(text(r)).not.toMatch(/approved/);
    expect(w.logs.join("\n")).toContain("WRITE NOT LOGGED");
    // The same call again is answered from memory, not sent.
    const again = await w.call("pay", { n: 1 });
    expect(text(again)).toContain("Do not send it again.");
    expect(up.count("pay")).toBe(1);
    // approval_status on a plain write never says "approved".
    expect(text(await w.own("approval_status", { id: String(meta(r)["id"]) }))).not.toMatch(/was approved/);
    broken = false;
    (w.core as unknown as { store: SqliteStore }).store.sweep();
  }, 15_000);
});

describe("undo after a lost answer", () => {
  it("is refused when it needs $result, and may use $lookup and $args", async () => {
    const pols = (undoArgs: Record<string, unknown>) => [
      policy("create_invoice", { unique: ["order_id"], lookup: { tool: "find_invoice", args: { order_id: "$args.order_id" }, found: "$lookup.id" }, undo: { tool: "void_invoice", args: undoArgs } }),
      policy("find_invoice", { kind: "read", dedupeWindowMs: 0 }),
      policy("void_invoice", { dedupeWindowMs: 0 }),
    ];
    const lost = async (undoArgs: Record<string, unknown>) => {
      const up = new FakeUpstream();
      const w = makeWorld(pols(undoArgs), { upstream: up });
      up.on("find_invoice", () => ok({ id: "inv_found" }));
      up.next("create_invoice", { fail: "no_answer", afterEffect: true });
      await w.call("create_invoice", { order_id: "O-1" });
      const settled = await w.call("create_invoice", { order_id: "O-1" });
      expect(meta(settled)).toMatchObject({ replayed: true, recovered: true });
      // The agent still gets the lookup's answer as the result of the replay.
      expect(text(settled)).toContain("inv_found");
      const id = String(meta(settled)["id"]);
      expect(w.core.store.get(id)).toMatchObject({ result: null, lookupResult: { content: [{ type: "text", text: '{"id":"inv_found"}' }] } });
      return { w, up, id };
    };
    const a = await lost({ id: "$result.id" });
    const refused = await a.w.own("undo_write", { id: a.id });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(`the answer of write ${a.id} was lost (the lookup tool found that it happened), and the undo needs $result.id from that answer.`);
    expect(text(refused)).toContain("this undo must be done by hand");
    expect(a.up.count("void_invoice")).toBe(0);

    const b = await lost({ id: "$lookup.id", order: "$args.order_id" });
    const done = await b.w.own("undo_write", { id: b.id });
    expect(done.isError).toBeFalsy();
    expect(b.up.calls.find((c) => c.tool === "void_invoice")?.args).toEqual({ id: "inv_found", order: "O-1" });
  });

  it("a write marked as happened by hand refuses an undo that needs its answer", async () => {
    const w = makeWorld([policy("make", { undo: { tool: "unmake", args: { id: "$result.id" } } }), policy("unmake")]);
    w.upstream.next("make", { fail: "no_answer" });
    const id = String(meta(await w.call("make", { n: 1 }))["id"]);
    await w.own("resolve_write", { id, outcome: "happened" });
    const r = await w.own("undo_write", { id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("it was marked as happened by hand");
    expect(w.upstream.count("unmake")).toBe(0);
  });
});

describe("the dryRun spelling", () => {
  it("is read as dry_run and taken out when the upstream has no such argument", async () => {
    const w = makeWorld([policy("pay")]);
    const dry = await w.call("pay", { n: 1, dryRun: "true" });
    expect(meta(dry)).toMatchObject({ dryRun: true, call: { arguments: { n: 1 } } });
    await w.call("pay", { n: 1, dryRun: false });
    expect(w.upstream.calls[0]?.args).toEqual({ n: 1 });
    expect((await w.call("pay", { n: 1, dryRun: "maybe" })).isError).toBe(true);
    expect(w.upstream.count("pay")).toBe(1);
  });
  it("is the upstream's own argument when its schema has it", async () => {
    const w = makeWorld([policy("pay", { upstreamHasCamelDryRun: true })]);
    await w.call("pay", { n: 1, dryRun: true });
    expect(w.upstream.calls[0]?.args).toEqual({ n: 1, dryRun: true });
  });
  it("is refused on a read, like dry_run", async () => {
    const w = makeWorld([policy("get_thing", { kind: "read", dedupeWindowMs: 0 })]);
    expect((await w.call("get_thing", { dryRun: true })).isError).toBe(true);
    expect(w.upstream.count("get_thing")).toBe(0);
  });
});

describe("redaction shapes", () => {
  it("hides any value type under a secret-looking name, and keeps flags and counters", () => {
    const r = redactValue({ password: 12345, token: ["a"], secret: { a: 1 }, api_key: 0, auth: true, max_tokens: 4096, page_token: "abc", use_secret: false }).value;
    expect(r).toEqual({ password: "[redacted]", token: "[redacted]", secret: "[redacted]", api_key: "[redacted]", auth: true, max_tokens: 4096, page_token: "abc", use_secret: false });
  });
  it("hides card numbers as numbers and of 13 to 19 digits, and leaves other long numbers", () => {
    expect(redactValue({ cc: 4242424242424242 }).value).toEqual({ cc: "[redacted card]" });
    expect(redactText("card 4222222222222 and 6200000000000000000 here")).toBe("card [redacted card] and [redacted card] here");
    // Not Luhn, a timestamp in milliseconds, an id.
    expect(redactValue({ at: 1800000000000, id: 4242424242424243, n: 42 }).changed).toBe(false);
  });
  it('hides name=value and "name": "value" inside text, for secret-looking names only', () => {
    expect(redactText('Created user: {"id": 7, "password": "Temp-hunter2-xyz"} then password=Zx81 and api_key: abc123')).toBe(
      'Created user: {"id": 7, "password": "[redacted]"} then password=[redacted] and api_key: [redacted]',
    );
    const plain = 'status: ok, name=ann, "count": 3, max_tokens=100, time 12:30, use_token=true';
    expect(redactText(plain)).toBe(plain);
    // The tool's own redact names count too.
    expect(redactValue({ note: "iban=DE00123" }, ["iban"]).value).toEqual({ note: "iban=[redacted]" });
  });
  it("keeps an argument named __proto__ as an ordinary argument", () => {
    const args = JSON.parse('{"to": "ann", "__proto__": {"amount": 5}, "constructor": 1, "prototype": "p"}') as Record<string, unknown>;
    const stored = storeArgs(args);
    expect(stored.exact).toBe(true);
    expect(JSON.stringify(stored.value)).toBe('{"to":"ann","__proto__":{"amount":5},"constructor":1,"prototype":"p"}');
    expect(Object.getPrototypeOf(stored.value)).toBe(Object.prototype);
  });
  it("a value under the tool's redact list never shows in a key label, a note or a column", async () => {
    const w = makeWorld([policy("charge", { unique: ["customer.ref"], redact: ["ref"] })]);
    const r = await w.call("charge", { customer: { ref: "REF-PRIVATE-1" }, amount: 5 });
    const again = await w.call("charge", { customer: { ref: "REF-PRIVATE-1" }, amount: 6 });
    const row = w.core.store.list({})[0]!;
    expect(row.keyLabel).toBe("customer.ref (hidden)");
    // The first answer is the upstream's own (the fake echoes its arguments). Everything the proxy
    // says or stores is without the value.
    expect(String(r.content[1]?.["text"])).not.toContain("REF-PRIVATE-1");
    expect(JSON.stringify([r._meta, again, row])).not.toContain("REF-PRIVATE-1");
  });
});

describe("text for a terminal and the page", () => {
  it("shows invisible characters as codes and escapes control characters in JSON", () => {
    expect(showInvisible("ann‮evil⁦x​")).toBe("ann\\u202eevil\\u2066x\\u200b");
    expect(stripControl("a\u001b[31m\u009b‮b")).toBe("a?[31m?\\u202eb");
    expect(esc("a‮<b>\u009b")).toBe("a\\u202e&lt;b&gt;?");
    const json = jsonForTerminal({ note: "x\u009b2J‮\u007f" });
    // eslint-disable-next-line no-control-regex
    expect(/[\u007f-\u009f‪-‮]/.test(json)).toBe(false);
    expect(JSON.parse(json)).toEqual({ note: "x\u009b2J‮\u007f" });
  });
});

describe("a write that is in flight in this process", () => {
  it("is waited for, not looked up, when something else marked its row unknown", async () => {
    const up = new FakeUpstream().next("pay", { hold: true });
    const pol = [policy("pay", { lookup: { tool: "find", found: "$lookup.id", settle: 0 } }), policy("find", { kind: "read", dedupeWindowMs: 0 })];
    const w = makeWorld(pol, { upstream: up });
    up.on("find", () => ok({}));
    const first = w.call("pay", { n: 1 });
    await until(() => up.heldCount("pay") === 1);
    const id = w.core.store.list({})[0]!.id;
    w.core.store.db.prepare("UPDATE writes SET status = 'unknown' WHERE id = ?").run(id);
    const second = w.call("pay", { n: 1 });
    await new Promise((r) => setTimeout(r, 60));
    expect(up.count("pay")).toBe(1);
    expect(up.count("find")).toBe(0);
    up.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.isError).toBeFalsy();
    expect(meta(b)).toMatchObject({ replayed: true, replayOf: id });
    expect(up.count("pay")).toBe(1);
  });
});
