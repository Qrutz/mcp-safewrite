import { describe, expect, it } from "vitest";
import { UpstreamError } from "../../../src/types.js";
import { FakeUpstream, SERVER, makeWorld, meta, ok, policy, text, tick, until } from "./helpers.js";

describe("reads", () => {
  it("are forwarded untouched and not logged", async () => {
    const w = makeWorld([policy("get_thing", { kind: "read" })]);
    const answer = { content: [{ type: "text", text: "hello" }], structuredContent: { a: 1 }, _meta: { x: 1 } };
    w.upstream.on("get_thing", () => answer);
    const args = { id: 5, idempotency_key: "k" };
    const r = await w.call("get_thing", args);
    expect(r).toBe(answer);
    expect(w.upstream.calls[0]?.args).toEqual(args);
    expect(w.core.store.list({ includeDryRuns: true })).toHaveLength(0);
    await w.call("get_thing", args);
    expect(w.upstream.count("get_thing")).toBe(2);
  });
  it("stop when the client stops", async () => {
    const w = makeWorld([policy("get_thing", { kind: "read" })]);
    w.upstream.next("get_thing", { hold: true });
    const ac = new AbortController();
    const p = w.call("get_thing", {}, ac.signal);
    await until(() => w.upstream.heldCount() === 1);
    expect(w.upstream.calls[0]?.opts.signal).toBe(ac.signal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(UpstreamError);
  });
  it("refuse dry_run with a sentence", async () => {
    const w = makeWorld([policy("get_thing", { kind: "read" })]);
    const r = await w.call("get_thing", { dry_run: true });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("is a read tool");
    expect(w.upstream.count("get_thing")).toBe(0);
  });
  it("are not answered from memory when a write policy has no dedupe window", async () => {
    const w = makeWorld([policy("list_things", { dedupeWindowMs: 0 })]);
    await w.call("list_things", { q: 1 });
    await w.call("list_things", { q: 1 });
    expect(w.upstream.count("list_things")).toBe(2);
  });
});

describe("a plain write", () => {
  it("strips the proxy arguments, logs the call and adds one note", async () => {
    const w = makeWorld([policy("send")]);
    w.upstream.on("send", () => ({ content: [{ type: "text", text: "sent" }], structuredContent: { id: "m1" }, _meta: { up: 1 } }));
    const r = await w.call("send", { to: "ann", idempotency_key: "k1", dry_run: false });
    expect(w.upstream.calls[0]?.args).toEqual({ to: "ann" });
    expect(w.upstream.calls[0]?.opts.signal).toBeUndefined();
    expect(r.content).toHaveLength(2);
    expect(r.content[0]).toEqual({ type: "text", text: "sent" });
    const m = meta(r);
    // The note also rides in the structured content, for clients that show the model only that.
    expect(r.structuredContent).toEqual({
      id: "m1",
      mcp_safewrite: { note: String(r.content[1]?.["text"]).replace("[mcp-safewrite] ", ""), write_id: m["id"], replayed: false, undo_available: false },
    });
    expect(text(r)).toContain(`Write ${String(m["id"])} is logged.`);
    expect(text(r)).toContain("It cannot be undone: no undo is declared for send.");
    expect(r._meta?.["up"]).toBe(1);
    expect(m).toMatchObject({ status: "ok", replayed: false, undoAvailable: false, key: { source: "caller" } });
    const row = w.core.store.get(String(m["id"]));
    expect(row).toMatchObject({ status: "ok", kind: "call", server: SERVER, tool: "send", args: { to: "ann" }, holdsKey: true, keySource: "caller" });
    expect(String(m["id"])).toMatch(/^w_[abcdefghjkmnpqrstuvwxyz23456789]{8}$/);
  });
  it("adds no note when notes are off, and still sets _meta", async () => {
    const w = makeWorld([policy("send")], { core: { notes: false } });
    const r = await w.call("send", { to: "ann" });
    expect(r.content).toHaveLength(1);
    expect(meta(r)["status"]).toBe("ok");
  });
  it("with notes off: a fresh write's structured content is the upstream's, a replay still says it is one", async () => {
    const w = makeWorld([policy("send")], { core: { notes: false } });
    const upstreamObject = { id: "m1" };
    w.upstream.on("send", () => ({ content: [{ type: "text", text: "sent" }], structuredContent: upstreamObject }));
    const fresh = await w.call("send", { to: "ann" });
    expect(fresh.structuredContent).toEqual({ id: "m1" });
    const again = await w.call("send", { to: "ann" });
    expect(again.content).toHaveLength(2);
    expect(again.structuredContent).toMatchObject({ id: "m1", mcp_safewrite: { write_id: meta(fresh)["id"], replayed: true, undo_available: false } });
    // The upstream's object was never changed.
    expect(upstreamObject).toEqual({ id: "m1" });
  });
  it("says in the structured content when undo is available, and leaves a result without structured content alone", async () => {
    const w = makeWorld([policy("make", { undo: { tool: "unmake", args: { id: "$result.id" } } }), policy("unmake"), policy("plain")]);
    w.upstream.on("make", () => ({ content: [{ type: "text", text: "made" }], structuredContent: { id: "x1" } }));
    const made = await w.call("make", { n: 1 });
    expect(made.structuredContent?.["mcp_safewrite"]).toMatchObject({ replayed: false, undo_available: true });
    const plain = await w.call("plain", { n: 1 });
    expect(plain.structuredContent).toBeUndefined();
    expect((await w.call("plain", { n: 1 })).structuredContent).toBeUndefined();
  });
  it("forwards the upstream's own idempotency_key and uses it as the key", async () => {
    const w = makeWorld([policy("pay", { upstreamHasIdempotencyKey: true })]);
    await w.call("pay", { amount: 5, idempotency_key: "pay-1" });
    expect(w.upstream.calls[0]?.args).toEqual({ amount: 5, idempotency_key: "pay-1" });
    const again = await w.call("pay", { amount: 5, idempotency_key: "pay-1" });
    expect(meta(again)["replayed"]).toBe(true);
    expect(w.upstream.count("pay")).toBe(1);
  });
  it("refuses a dry_run value that is not true or false", async () => {
    const w = makeWorld([policy("send")]);
    const r = await w.call("send", { dry_run: "maybe" });
    expect(r.isError).toBe(true);
    expect(w.upstream.count("send")).toBe(0);
  });
  it("says in words when the tool or server is not there", async () => {
    const w = makeWorld([policy("send")]);
    w.policies.problems.set("billing", "spawn failed");
    const a = await w.core.call({ server: "billing", tool: "x", args: {} });
    expect(text(a)).toContain('Server "billing" is not connected: spawn failed.');
    const b = await w.core.call({ server: SERVER, tool: "nope", args: {} });
    expect(text(b)).toContain('has no tool named "nope"');
    expect(a.isError && b.isError).toBe(true);
  });
});

describe("replay", () => {
  it("answers a repeat from the log and says so first", async () => {
    const w = makeWorld([policy("send")]);
    w.upstream.on("send", () => ({ content: [{ type: "text", text: "sent" }], structuredContent: { id: "m1" } }));
    const first = await w.call("send", { to: "ann", idempotency_key: "k1" });
    w.clock.t += 3 * 60_000;
    const second = await w.call("send", { idempotency_key: "k1", to: "ann" });
    expect(w.upstream.count("send")).toBe(1);
    const id = String(meta(first)["id"]);
    // The upstream's block stays first. The proxy's note is the last block.
    expect(second.content).toHaveLength(2);
    expect(second.content[0]).toEqual({ type: "text", text: "sent" });
    const note = String(second.content[1]?.["text"]);
    expect(note).toContain(`Nothing was sent: the idempotency_key "k1" was first used 3 minutes ago with these arguments, and this is the stored result of that call (write ${id}).`);
    expect(note).toContain("A key is remembered for 24 hours. To send the call again, pass a new idempotency_key.");
    expect(second.structuredContent).toEqual({
      id: "m1",
      mcp_safewrite: { note: note.replace("[mcp-safewrite] ", ""), write_id: id, replayed: true, undo_available: false },
    });
    // The stored copy and the first answer were not changed by the second.
    expect(w.core.store.get(id)?.result?.structuredContent).toEqual({ id: "m1" });
    expect(second.isError).toBeUndefined();
    expect(meta(second)).toMatchObject({ replayed: true, replayOf: id, sent: false });
    expect(w.core.store.get(id)?.replays).toBe(1);
  });
  it("sends again under a new caller key", async () => {
    const w = makeWorld([policy("send")]);
    await w.call("send", { to: "ann", idempotency_key: "k1" });
    const r = await w.call("send", { to: "ann", idempotency_key: "k2" });
    expect(meta(r)["replayed"]).toBe(false);
    expect(w.upstream.count("send")).toBe(2);
  });
  it("scopes a key to one tool", async () => {
    const w = makeWorld([policy("send"), policy("post")]);
    await w.call("send", { idempotency_key: "k" });
    await w.call("post", { idempotency_key: "k" });
    expect(w.upstream.count("post")).toBe(1);
  });
  it("says what a stored copy lacks", async () => {
    const w = makeWorld([policy("render")]);
    w.upstream.on("render", () => ({ content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }, { type: "text", text: "token: sk_live_ABCDEFGH12345678" }] }));
    const first = await w.call("render", { a: 1 });
    expect(JSON.stringify(first)).toContain("aGVsbG8=");
    const again = await w.call("render", { a: 1 });
    expect(text(again)).toContain("The stored copy is not the whole result");
    expect(text(again)).toContain("1 binary block is kept as type, size and digest only");
    expect(JSON.stringify(again)).not.toContain("sk_live_ABCDEFGH12345678");
    expect(meta(again)["partial"]).toBe(true);
  });
});

describe("mismatch", () => {
  it("refuses the same caller key with other arguments", async () => {
    const w = makeWorld([policy("send")]);
    const first = await w.call("send", { to: "ann", idempotency_key: "k1" });
    const r = await w.call("send", { to: "bob", idempotency_key: "k1" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`The idempotency_key "k1" belongs to write ${String(meta(first)["id"])}`);
    expect(text(r)).toContain("Nothing was sent.");
    expect(w.upstream.count("send")).toBe(1);
  });
  it("refuses the same declared values with other arguments and states the rule", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"] })]);
    const first = await w.call("create_invoice", { order_id: "O-1001", amount: 10 });
    const r = await w.call("create_invoice", { order_id: "O-1001", amount: 99 });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`create_invoice runs once per order_id "O-1001", and write ${String(meta(first)["id"])} already ran for it`);
    expect(w.upstream.count("create_invoice")).toBe(1);
  });
});

describe("declared uniqueness", () => {
  it("replays the same order, also when the number comes as text, with no time limit", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"] })]);
    await w.call("create_invoice", { order_id: 1042 });
    w.clock.t += 90 * 86_400_000 / 4;
    const r = await w.call("create_invoice", { order_id: 1042 });
    expect(meta(r)).toMatchObject({ replayed: true, key: { source: "unique", label: 'order_id "1042"' } });
    // "1042" as text names the same order and is the same request.
    const asText = await w.call("create_invoice", { order_id: "1042" });
    expect(meta(asText)["replayed"]).toBe(true);
    const other = await w.call("create_invoice", { order_id: "1042", amount: 3 });
    expect(other.isError).toBe(true);
    expect(text(other)).toContain('runs once per order_id "1042"');
    expect(w.upstream.count("create_invoice")).toBe(1);
  });
  it("lets another order through", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"] })]);
    await w.call("create_invoice", { order_id: "A" });
    await w.call("create_invoice", { order_id: "B" });
    expect(w.upstream.count("create_invoice")).toBe(2);
  });
  it("derives no declared key when the value is missing", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"] })]);
    const a = await w.call("create_invoice", { amount: 1 });
    const b = await w.call("create_invoice", { amount: 2 });
    expect(meta(a)["key"]).toMatchObject({ source: "auto" });
    expect(b.isError).toBeUndefined();
    expect(w.upstream.count("create_invoice")).toBe(2);
  });
  it("holds against a caller that sends a new idempotency_key per attempt", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"] })]);
    const first = await w.call("create_invoice", { order_id: "A", idempotency_key: "try-1" });
    const id = String(meta(first)["id"]);
    expect(meta(first)["key"]).toEqual({ source: "unique", label: 'order_id "A"' });
    expect(w.core.store.get(id)?.detail).toContain('The call also carried idempotency_key "try-1".');
    const r = await w.call("create_invoice", { order_id: "A", idempotency_key: "try-2" });
    expect(meta(r)).toMatchObject({ replayed: true, replayOf: id });
    const note = text(r);
    expect(note).toContain('create_invoice runs once per order_id "A".');
    // No undo is declared for this tool, so the note must not send the agent to undo_write.
    expect(note).not.toContain("undo_write");
    expect(note).toContain(`This write cannot be undone through the proxy. A person can free the rule with: mcp-safewrite release ${id} --state ${w.dir}`);
    expect(note).not.toContain("pass a new idempotency_key");
    const other = await w.call("create_invoice", { order_id: "A", amount: 2, idempotency_key: "try-3" });
    expect(other.isError).toBe(true);
    expect(text(other)).not.toContain("pass a new idempotency_key");
    expect(w.upstream.count("create_invoice")).toBe(1);
  });
  it("uses the caller key when the declared value is missing", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"] })]);
    const a = await w.call("create_invoice", { amount: 1, idempotency_key: "k" });
    expect(meta(a)["key"]).toMatchObject({ source: "caller" });
    expect(meta(await w.call("create_invoice", { amount: 1, idempotency_key: "k" }))["replayed"]).toBe(true);
  });
  it("does not say a clean result was redacted, whatever the key order of the result", async () => {
    const w = makeWorld([policy("post")]);
    w.upstream.on("post", () => ({ _meta: { a: 1 }, structuredContent: { z: 1, a: 2 }, content: [{ text: "fine", type: "text" }] }));
    await w.call("post", { a: 1 });
    const again = await w.call("post", { a: 1 });
    expect(meta(again)).toMatchObject({ replayed: true, partial: false });
    expect(text(again)).not.toContain("stored copy");
    expect(again.content[0]).toEqual({ text: "fine", type: "text" });
  });
});

describe("failure frees the key", () => {
  it.each(["not_sent", "answered"] as const)("after an upstream error in phase %s", async (phase) => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { fail: phase });
    const r = await w.call("pay", { amount: 5, idempotency_key: "k" });
    expect(r.isError).toBe(true);
    const id = String(meta(r)["id"]);
    expect(text(r)).toContain(`Write ${id} failed.`);
    expect(w.core.store.get(id)).toMatchObject({ status: "failed", holdsKey: false });
    if (phase === "answered") expect(text(r)).toContain("may still have done part of its work");
    const again = await w.call("pay", { amount: 5, idempotency_key: "k" });
    expect(meta(again)).toMatchObject({ replayed: false, status: "ok" });
    expect(w.upstream.count("pay")).toBe(2);
  });
  it("after a result with isError, and says that part of the work may be done", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { isError: true });
    const r = await w.call("pay", { amount: 5 });
    expect(r.isError).toBe(true);
    expect(r.content[0]).toEqual({ type: "text", text: "upstream said no" });
    expect(text(r)).toContain("A failed call may still have done part of its work.");
    const row = w.core.store.get(String(meta(r)["id"]));
    expect(row).toMatchObject({ status: "failed", holdsKey: false });
    expect(row?.detail).toContain("may still have done part of its work");
    expect(row?.result?.isError).toBe(true);
    await w.call("pay", { amount: 5 });
    expect(w.upstream.count("pay")).toBe(2);
  });
});

describe("concurrent duplicates", () => {
  it("in one core make one upstream call, and the second is marked replayed", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { hold: true });
    const calls = Array.from({ length: 8 }, () => w.call("pay", { amount: 5, idempotency_key: "k" }));
    await until(() => w.upstream.heldCount() === 1);
    await tick(40);
    expect(w.upstream.count("pay")).toBe(1);
    w.upstream.release();
    const results = await Promise.all(calls);
    expect(w.upstream.count("pay")).toBe(1);
    expect(results.filter((r) => meta(r)["replayed"] === true)).toHaveLength(7);
    expect(new Set(results.map((r) => meta(r)["id"])).size).toBe(1);
  });
  it("across two cores on one state directory make one upstream call", async () => {
    const upstream = new FakeUpstream();
    const a = makeWorld([policy("pay")], { upstream });
    const b = makeWorld([policy("pay")], { upstream, dir: a.dir, clock: a.clock });
    upstream.next("pay", { hold: true });
    const pa = a.call("pay", { amount: 5, idempotency_key: "k" });
    const pb = b.call("pay", { amount: 5, idempotency_key: "k" });
    await until(() => upstream.heldCount() === 1);
    await tick(60);
    expect(upstream.count("pay")).toBe(1);
    upstream.release();
    const [ra, rb] = await Promise.all([pa, pb]);
    expect(upstream.count("pay")).toBe(1);
    expect(meta(ra)["replayed"]).toBe(false);
    expect(meta(rb)).toMatchObject({ replayed: true, replayOf: meta(ra)["id"] });
  });
  it("many at once across two cores still make one call", async () => {
    const upstream = new FakeUpstream();
    const a = makeWorld([policy("create_invoice", { unique: ["order_id"] })], { upstream });
    const b = makeWorld([policy("create_invoice", { unique: ["order_id"] })], { upstream, dir: a.dir, clock: a.clock });
    upstream.next("create_invoice", { delayMs: 40 });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).call("create_invoice", { order_id: "O-7" })));
    expect(upstream.count("create_invoice")).toBe(1);
    expect(results.filter((r) => meta(r)["replayed"] === false)).toHaveLength(1);
  });
  it("lets a waiter take the key and send when the first call fails", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { hold: true, isError: true });
    const first = w.call("pay", { amount: 5, idempotency_key: "k" });
    const second = w.call("pay", { amount: 5, idempotency_key: "k" });
    await until(() => w.upstream.heldCount() === 1);
    w.upstream.release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.isError).toBe(true);
    expect(meta(r2)).toMatchObject({ status: "ok", replayed: false });
    expect(w.upstream.count("pay")).toBe(2);
  });
  it("lets a waiter in another core take the key when the first call fails", async () => {
    const upstream = new FakeUpstream();
    const a = makeWorld([policy("pay")], { upstream });
    const b = makeWorld([policy("pay")], { upstream, dir: a.dir, clock: a.clock });
    upstream.next("pay", { hold: true, fail: "answered" });
    const first = a.call("pay", { amount: 5, idempotency_key: "k" });
    await until(() => upstream.heldCount() === 1);
    const second = b.call("pay", { amount: 5, idempotency_key: "k" });
    await tick(40);
    upstream.release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.isError).toBe(true);
    expect(meta(r2)).toMatchObject({ status: "ok", replayed: false });
    expect(upstream.count("pay")).toBe(2);
  });
});

describe("the lost answer", () => {
  it("without a lookup: the row is unknown, keeps its key, and a retry is refused", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { fail: "no_answer", afterEffect: true });
    const r = await w.call("pay", { amount: 5, idempotency_key: "k" });
    const id = String(meta(r)["id"]);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Write ${id} (pay on stub) was sent`);
    expect(text(r)).toContain("It may or may not have happened.");
    expect(w.core.store.get(id)).toMatchObject({ status: "unknown", holdsKey: true });
    const retry = await w.call("pay", { amount: 5, idempotency_key: "k" });
    expect(retry.isError).toBe(true);
    expect(text(retry)).toContain(`call resolve_write with id "${id}"`);
    expect(w.upstream.count("pay")).toBe(1);
  });
  it("resolved as happened: the retry is a replay and nothing is sent", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { fail: "no_answer" });
    const id = String(meta(await w.call("pay", { amount: 5, idempotency_key: "k" }))["id"]);
    const res = await w.own("resolve_write", { id, outcome: "happened" });
    expect(text(res)).toContain(`Write ${id} is now marked as happened.`);
    const retry = await w.call("pay", { amount: 5, idempotency_key: "k" });
    expect(meta(retry)["replayed"]).toBe(true);
    expect(text(retry)).toContain("the agent marked it as happened");
    expect(w.upstream.count("pay")).toBe(1);
  });
  it("resolved as not happened: the key is free and the retry is sent", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { fail: "no_answer" });
    const id = String(meta(await w.call("pay", { amount: 5, idempotency_key: "k" }))["id"]);
    expect(w.core.store.resolve(id, "did_not_happen", "a person")).toMatchObject({ status: "failed", holdsKey: false });
    const retry = await w.call("pay", { amount: 5, idempotency_key: "k" });
    expect(meta(retry)).toMatchObject({ replayed: false, status: "ok" });
    expect(w.upstream.count("pay")).toBe(2);
    expect(w.core.store.resolve(id, "happened", "a person")).toHaveProperty("refused");
  });
  it("with a lookup that finds the write: the row becomes ok, marked recovered, and is replayed", async () => {
    const lookup = { tool: "find_payment", args: { ref: "$args.ref" }, found: "$lookup.items.0" };
    const w = makeWorld([policy("pay", { lookup, unique: ["ref"] }), policy("find_payment", { kind: "read" })]);
    w.upstream.next("pay", { fail: "no_answer", afterEffect: true });
    w.upstream.on("find_payment", (a) => ok({ items: [{ id: "p_1", ref: a["ref"] }] }));
    const lost = await w.call("pay", { ref: "R1", amount: 5 });
    expect(text(lost)).toContain("the proxy will first ask the tool find_payment");
    const id = String(meta(lost)["id"]);
    const retry = await w.call("pay", { ref: "R1", amount: 5 });
    expect(w.upstream.count("pay")).toBe(1);
    expect(w.upstream.calls.at(-1)).toMatchObject({ tool: "find_payment", args: { ref: "R1" } });
    expect(meta(retry)).toMatchObject({ replayed: true, replayOf: id, recovered: true });
    expect(text(retry)).toContain("answer of the lookup tool");
    expect(text(retry)).toContain("p_1");
    expect(w.core.store.get(id)).toMatchObject({ status: "ok", holdsKey: true });
  });
  it("with a lookup that does not find it: nothing is sent before the settle time, then the row fails, the key is freed and the call is sent", async () => {
    const lookup = { tool: "find_payment", args: { ref: "$args.ref" }, found: "$lookup.items.0" };
    const w = makeWorld([policy("pay", { lookup, unique: ["ref"] }), policy("find_payment", { kind: "read" })]);
    w.upstream.next("pay", { fail: "no_answer" });
    w.upstream.on("find_payment", () => ok({ items: [] }));
    const id = String(meta(await w.call("pay", { ref: "R1", amount: 5 }))["id"]);
    // Right after the call was sent, "not found" proves nothing: it may still be landing.
    w.clock.t += 20_000;
    const early = await w.call("pay", { ref: "R1", amount: 5 });
    expect(early.isError).toBe(true);
    expect(text(early)).toContain("The lookup tool find_payment did not find it yet, but the first call may still be landing.");
    expect(text(early)).toContain("Send the same call again in 40 seconds");
    expect(meta(early)).toMatchObject({ id, sent: false, retryAfterSeconds: 40 });
    expect(w.upstream.count("pay")).toBe(1);
    expect(w.core.store.get(id)).toMatchObject({ status: "unknown", holdsKey: true });
    // 60 seconds after it was sent (the default settle time), "not found" is taken as "did not happen".
    w.clock.t += 40_000;
    const retry = await w.call("pay", { ref: "R1", amount: 5 });
    expect(meta(retry)).toMatchObject({ replayed: false, status: "ok" });
    expect(meta(retry)["id"]).not.toBe(id);
    expect(w.upstream.count("pay")).toBe(2);
    expect(w.core.store.get(id)).toMatchObject({ status: "failed", holdsKey: false });
  });
  it("lookup.settle sets the time, and found settles at once", async () => {
    const lookup = { tool: "find_payment", found: "$lookup.items.0", settle: 5_000 };
    const w = makeWorld([policy("pay", { lookup }), policy("find_payment", { kind: "read" })]);
    w.upstream.next("pay", { fail: "no_answer" }, { fail: "no_answer" });
    let items: unknown[] = [];
    w.upstream.on("find_payment", () => ok({ items }));
    await w.call("pay", { n: 1 });
    w.clock.t += 4_999;
    expect((await w.call("pay", { n: 1 })).isError).toBe(true);
    expect(w.upstream.count("pay")).toBe(1);
    w.clock.t += 1;
    await w.call("pay", { n: 1 }); // sent again, and lost again
    expect(w.upstream.count("pay")).toBe(2);
    items = [{ id: "p_1" }];
    const found = await w.call("pay", { n: 1 });
    expect(meta(found)).toMatchObject({ replayed: true, recovered: true });
    expect(w.upstream.count("pay")).toBe(2);
  });
  it("with a lookup that errors: nothing is sent and the row stays unknown", async () => {
    const w = makeWorld([policy("pay", { lookup: { tool: "find_payment" } }), policy("find_payment", { kind: "read" })]);
    w.upstream.next("pay", { fail: "no_answer" });
    const id = String(meta(await w.call("pay", { amount: 5 }))["id"]);
    w.upstream.next("find_payment", { isError: true }, { fail: "no_answer" });
    for (let i = 0; i < 2; i++) {
      const retry = await w.call("pay", { amount: 5 });
      expect(retry.isError).toBe(true);
      expect(text(retry)).toContain("It stays unknown and nothing was sent.");
    }
    expect(w.upstream.count("pay")).toBe(1);
    expect(w.core.store.get(id)?.status).toBe("unknown");
  });
  it("treats an error it cannot place as a lost answer", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.callTool = async () => {
      throw new Error("socket hang up");
    };
    const r = await w.call("pay", { amount: 5 });
    expect(w.core.store.get(String(meta(r)["id"]))?.status).toBe("unknown");
  });
});

describe("client cancel", () => {
  it("does not abandon a write: the upstream call goes on and its answer is recorded", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { hold: true });
    const ac = new AbortController();
    const p = w.call("pay", { amount: 5, idempotency_key: "k" }, ac.signal);
    await until(() => w.upstream.heldCount() === 1);
    ac.abort();
    const r = await p;
    const id = String(meta(r)["id"]);
    expect(text(r)).toContain(`Write ${id} was already sent and goes on.`);
    expect(w.core.store.get(id)?.status).toBe("running");
    // A retry in the meantime joins the wait.
    const retry = w.call("pay", { amount: 5, idempotency_key: "k" });
    await tick(30);
    expect(w.upstream.count("pay")).toBe(1);
    w.upstream.release();
    const rr = await retry;
    expect(meta(rr)).toMatchObject({ replayed: true, replayOf: id });
    expect(w.core.store.get(id)?.status).toBe("ok");
    expect(w.upstream.count("pay")).toBe(1);
  });
});

describe("the caller key window", () => {
  it("a caller key is remembered for 24 hours, then the same key is a new call", async () => {
    const w = makeWorld([policy("delete_entity", { dedupeWindowMs: 0 })]);
    const first = await w.call("delete_entity", { name: "acme", idempotency_key: "delete-entity-acme" });
    w.clock.t += 23 * 3_600_000;
    const inside = await w.call("delete_entity", { name: "acme", idempotency_key: "delete-entity-acme" });
    expect(meta(inside)["replayed"]).toBe(true);
    expect(text(inside)).toContain('the idempotency_key "delete-entity-acme" was first used 23 hours ago');
    w.clock.t += 61 * 60_000;
    const after = await w.call("delete_entity", { name: "acme", idempotency_key: "delete-entity-acme" });
    expect(meta(after)).toMatchObject({ replayed: false, status: "ok" });
    expect(w.upstream.count("delete_entity")).toBe(2);
    expect(w.core.store.get(String(meta(first)["id"]))?.holdsKey).toBe(false);
    // The new write holds the key now.
    expect(meta(await w.call("delete_entity", { name: "acme", idempotency_key: "delete-entity-acme" }))).toMatchObject({ replayed: true, replayOf: meta(after)["id"] });
  });
  it("after the window the key also takes other arguments", async () => {
    const w = makeWorld([policy("post", { keyWindowMs: 60_000 })]);
    await w.call("post", { body: "a", idempotency_key: "k" });
    expect((await w.call("post", { body: "b", idempotency_key: "k" })).isError).toBe(true);
    w.clock.t += 60_000;
    expect(meta(await w.call("post", { body: "b", idempotency_key: "k" }))).toMatchObject({ replayed: false, status: "ok" });
  });
  it("keyWindow forever never lets go, and the note says so", async () => {
    const w = makeWorld([policy("post", { keyWindowMs: null })]);
    await w.call("post", { body: "a", idempotency_key: "k" });
    w.clock.t += 20 * 86_400_000;
    const r = await w.call("post", { body: "a", idempotency_key: "k" });
    expect(meta(r)["replayed"]).toBe(true);
    expect(text(r)).toContain("A key is remembered with no time limit here.");
  });
  it("a declared unique key does not expire", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"], keyWindowMs: 60_000, dedupeWindowMs: 60_000 })]);
    await w.call("create_invoice", { order_id: "O-1" });
    w.clock.t += 20 * 86_400_000;
    const r = await w.call("create_invoice", { order_id: "O-1", idempotency_key: "new" });
    expect(meta(r)["replayed"]).toBe(true);
    expect(text(r)).toContain("Nothing was sent: this is the stored result of write");
    expect(text(r)).toContain('create_invoice runs once per order_id "O-1". A new idempotency_key does not change that.');
    expect(w.upstream.count("create_invoice")).toBe(1);
  });
  it("the preview names the window and sees an expired key as free", async () => {
    const w = makeWorld([policy("post")]);
    await w.call("post", { body: "a", idempotency_key: "k" });
    const dry = await w.call("post", { body: "a", idempotency_key: "k", dry_run: true });
    expect(text(dry)).toContain('Key: the idempotency_key "k" from the call. It is remembered for 24 hours. After that the same key is a new call.');
    expect(text(dry)).not.toContain("no expiry");
    expect(meta(dry)["realCallWould"]).toBe("replay");
    w.clock.t += 24 * 3_600_000;
    expect(meta(await w.call("post", { body: "a", idempotency_key: "k", dry_run: true }))["realCallWould"]).toBe("send");
  });
});

describe("the automatic key", () => {
  it("replays an identical call inside the window and sends it again after", async () => {
    const w = makeWorld([policy("post", { dedupeWindowMs: 60_000 })]);
    const first = await w.call("post", { body: "hi" });
    w.clock.t += 59_000;
    const inside = await w.call("post", { body: "hi" });
    expect(meta(inside)["replayed"]).toBe(true);
    expect(text(inside)).toContain(`Nothing was sent: this is the stored result of an identical call made 59 seconds ago (write ${String(meta(inside)["id"])}).`);
    expect(text(inside)).toContain("An identical call inside 60 seconds is answered from the log. To send it again on purpose, pass a new idempotency_key.");
    w.clock.t += 2_000;
    const after = await w.call("post", { body: "hi" });
    expect(meta(after)["replayed"]).toBe(false);
    expect(w.upstream.count("post")).toBe(2);
    expect(w.core.store.get(String(meta(first)["id"]))?.holdsKey).toBe(false);
    const other = await w.call("post", { body: "other" });
    expect(meta(other)["replayed"]).toBe(false);
  });
  it("an unknown row keeps its key after the window, until it is resolved", async () => {
    const w = makeWorld([policy("post", { dedupeWindowMs: 60_000, keyWindowMs: 60_000 })]);
    w.upstream.next("post", { fail: "no_answer" }, { fail: "no_answer" });
    const auto = String(meta(await w.call("post", { body: "hi" }))["id"]);
    const keyed = String(meta(await w.call("post", { body: "yo", idempotency_key: "k" }))["id"]);
    w.clock.t += 61_000;
    // Never a second send over an open question, however much time has passed.
    expect((await w.call("post", { body: "hi" })).isError).toBe(true);
    expect((await w.call("post", { body: "yo", idempotency_key: "k" })).isError).toBe(true);
    expect(w.upstream.count("post")).toBe(2);
    expect(w.core.store.get(auto)).toMatchObject({ status: "unknown", holdsKey: true });
    expect(w.core.store.get(keyed)).toMatchObject({ status: "unknown", holdsKey: true });
    await w.own("resolve_write", { id: auto, outcome: "did_not_happen" });
    expect(meta(await w.call("post", { body: "hi" }))).toMatchObject({ status: "ok", replayed: false });
    expect(w.upstream.count("post")).toBe(3);
  });
});

describe("shutdown", () => {
  it("waits for a write in flight inside the grace time", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { delayMs: 60 });
    const p = w.call("pay", { amount: 1 });
    await tick(10);
    await w.core.shutdown(2000);
    const r = await p;
    expect(meta(r)["status"]).toBe("ok");
    const again = makeWorld([policy("pay")], { dir: w.dir, clock: w.clock });
    expect(again.core.store.get(String(meta(r)["id"]))?.status).toBe("ok");
  });
  it("marks what did not answer in time as unknown", async () => {
    const w = makeWorld([policy("pay")]);
    w.upstream.next("pay", { hold: true });
    const p = w.call("pay", { amount: 1, idempotency_key: "k" });
    await until(() => w.upstream.heldCount() === 1);
    await w.core.shutdown(30);
    expect((await w.call("pay", { amount: 2 })).isError).toBe(true);
    const again = makeWorld([policy("pay")], { dir: w.dir, clock: w.clock });
    const rows = again.core.store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "unknown", holdsKey: true });
    expect(rows[0]?.detail).toContain("shut down before the answer came back");
    const retry = await again.call("pay", { amount: 1, idempotency_key: "k" });
    expect(retry.isError).toBe(true);
    expect(again.upstream.count("pay")).toBe(0);
    w.upstream.release();
    await p;
  });
});
