import { describe, expect, it } from "vitest";
import type { ToolPolicy } from "../../../src/types.js";
import { FakeUpstream, makeWorld, meta, ok, policy, text, tick, until, type World } from "./helpers.js";

/** A small billing API: create_invoice, void_invoice. */
function billing(over: Partial<ToolPolicy> = {}, voidOver: Partial<ToolPolicy> = {}): World & { invoices: Map<string, unknown> } {
  const invoices = new Map<string, unknown>();
  const w = makeWorld([
    policy("create_invoice", { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id", why: "undo of order $args.order_id" } }, ...over }),
    policy("void_invoice", voidOver),
  ]);
  let n = 0;
  w.upstream.on("create_invoice", (a) => {
    const id = `inv_${++n}`;
    invoices.set(id, a);
    return ok({ id });
  });
  w.upstream.on("void_invoice", (a) => {
    invoices.delete(String(a["id"]));
    return ok({ voided: a["id"] });
  });
  return Object.assign(w, { invoices });
}

/** A key-value store: get_value, set_value. */
function kv(extra: Partial<ToolPolicy> = {}): World & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const w = makeWorld([
    policy("set_value", {
      dedupeWindowMs: 0,
      undo: { restore: { read: { tool: "get_value", args: { key: "$args.key" } }, write: { tool: "set_value", args: { key: "$args.key", value: "$prior" } } } },
      ...extra,
    }),
    policy("get_value", { kind: "read" }),
  ]);
  w.upstream.on("get_value", (a) => (data.has(String(a["key"])) ? ok(data.get(String(a["key"]))!) : { content: [] }));
  w.upstream.on("set_value", (a) => {
    data.set(String(a["key"]), String(a["value"]));
    return ok("stored");
  });
  return Object.assign(w, { data });
}

describe("undo with an inverse tool", () => {
  it("calls the inverse with templated arguments as its own row, and frees the key", async () => {
    const w = billing();
    const made = await w.call("create_invoice", { order_id: "O-1" });
    const id = String(meta(made)["id"]);
    expect(text(made)).toContain(`It can be undone: call undo_write with id "${id}".`);
    const undone = await w.own("undo_write", { id });
    expect(w.upstream.calls.at(-1)).toMatchObject({ tool: "void_invoice", args: { id: "inv_1", why: "undo of order O-1" } });
    expect(w.invoices.size).toBe(0);
    const undoId = String(meta(undone)["id"]);
    expect(text(undone)).toContain(`Write ${id} was undone by ${undoId}`);
    expect(meta(undone)).toMatchObject({ kind: "undo", undoes: id, undone: true });
    expect(w.core.store.get(undoId)).toMatchObject({ kind: "undo", undoes: id, status: "ok", tool: "void_invoice", key: null });
    expect(w.core.store.get(id)).toMatchObject({ undoneBy: undoId, holdsKey: false, status: "ok" });
    // The key is free: the same order can be invoiced again.
    const again = await w.call("create_invoice", { order_id: "O-1" });
    expect(meta(again)["replayed"]).toBe(false);
    expect(w.upstream.count("create_invoice")).toBe(2);
  });
  it("dry run shows the inverse call and sends nothing", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    const dry = await w.own("undo_write", { id, dry_run: true });
    expect(text(dry)).toContain(`Dry run of the undo of write ${id}. Nothing was sent.`);
    expect(meta(dry)).toMatchObject({ dryRun: true, sent: false, call: { server: "stub", tool: "void_invoice", arguments: { id: "inv_1" } } });
    expect(w.upstream.count("void_invoice")).toBe(0);
    expect(w.core.store.list()).toHaveLength(1);
  });
  it("refuses a second undo and names the first", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    const first = await w.core.undo({ id });
    const second = await w.core.undo({ id });
    expect(second.isError).toBe(true);
    expect(text(second)).toContain(`Write ${id} was already undone by ${String(meta(first)["id"])}.`);
    expect(w.upstream.count("void_invoice")).toBe(1);
  });
  it("makes two concurrent undos one", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    w.upstream.next("void_invoice", { hold: true });
    const a = w.core.undo({ id });
    const b = w.core.undo({ id });
    await until(() => w.upstream.heldCount() === 1);
    await tick(30);
    w.upstream.release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(w.upstream.count("void_invoice")).toBe(1);
    expect(meta(ra)["id"]).toBe(meta(rb)["id"]);
    expect(w.core.store.list().filter((r) => r.kind === "undo")).toHaveLength(1);
  });
  it("makes two concurrent undos from two cores one", async () => {
    const upstream = new FakeUpstream();
    const pol = [policy("create_invoice", { undo: { tool: "void_invoice", args: { id: "$result.id" } } }), policy("void_invoice")];
    const a = makeWorld(pol, { upstream });
    const b = makeWorld(pol, { upstream, dir: a.dir, clock: a.clock });
    upstream.on("create_invoice", () => ok({ id: "inv_1" }));
    const id = String(meta(await a.call("create_invoice", { order_id: "O-1" }))["id"]);
    upstream.next("void_invoice", { delayMs: 50 });
    const [ra, rb] = await Promise.all([a.core.undo({ id }), b.core.undo({ id })]);
    expect(upstream.count("void_invoice")).toBe(1);
    expect(meta(ra)["id"]).toBe(meta(rb)["id"]);
  });
  it("leaves the original as it was after a failed undo, which can be tried again", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    w.upstream.next("void_invoice", { isError: true });
    const failed = await w.core.undo({ id });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain(`of write ${id} failed.`);
    expect(w.core.store.get(id)).toMatchObject({ undoneBy: null, holdsKey: true });
    const retry = await w.core.undo({ id });
    expect(meta(retry)["undone"]).toBe(true);
    expect(w.upstream.count("void_invoice")).toBe(2);
  });
  it("blocks a second undo while the first has a lost answer, until it is resolved", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    w.upstream.next("void_invoice", { fail: "no_answer" });
    const lost = await w.core.undo({ id });
    const undoId = String(meta(lost)["id"]);
    expect(text(lost)).toContain(`Undo ${undoId} of write ${id} was sent and no answer came back.`);
    const blocked = await w.core.undo({ id });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain(`call resolve_write with id "${undoId}"`);
    expect(w.upstream.count("void_invoice")).toBe(1);
    expect(w.core.store.get(id)).toMatchObject({ undoneBy: null, holdsKey: true });
    const res = await w.own("resolve_write", { id: undoId, outcome: "happened" });
    expect(text(res)).toContain(`Write ${id} counts as undone and its key is free.`);
    expect(w.core.store.get(id)).toMatchObject({ undoneBy: undoId, holdsKey: false });
  });
  it("after a lost undo resolved as not happened, the undo can be sent again", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    w.upstream.next("void_invoice", { fail: "no_answer" });
    const undoId = String(meta(await w.core.undo({ id }))["id"]);
    w.core.store.resolve(undoId, "did_not_happen", "a person");
    expect(meta(await w.core.undo({ id }))["undone"]).toBe(true);
    expect(w.upstream.count("void_invoice")).toBe(2);
  });
  it("refuses to undo an undo and says to run the original again", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    const undoId = String(meta(await w.core.undo({ id }))["id"]);
    const r = await w.core.undo({ id: undoId });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("An undo cannot be undone. To get the effect back, run the original call again");
  });
  it("refuses with the value's name when the template cannot be resolved", async () => {
    const w = billing();
    w.upstream.on("create_invoice", () => ok({ number: 7 }));
    const made = await w.call("create_invoice", { order_id: "O-1" });
    expect(text(made)).toContain("It cannot be undone: the undo needs $result.id");
    const r = await w.core.undo({ id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("the undo needs $result.id, and the logged call has no value for it.");
    expect(w.upstream.count("void_invoice")).toBe(0);
  });
  it("refuses when the undo needs a value the log redacted, and names it", async () => {
    const w = makeWorld([policy("grant", { undo: { tool: "revoke", args: { token: "$args.token" } } }), policy("revoke")]);
    const id = String(meta(await w.call("grant", { token: "tok-very-secret-1", user: "ann" }))["id"]);
    const r = await w.core.undo({ id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("the undo needs $args.token, and the log does not keep that value");
    expect(w.upstream.count("revoke")).toBe(0);
  });
  it("only undoes a write that finished ok", async () => {
    const w = billing();
    w.upstream.next("create_invoice", { isError: true }, { fail: "no_answer" });
    const failed = await w.call("create_invoice", { order_id: "A" });
    expect(text(await w.core.undo({ id: String(meta(failed)["id"]) }))).toContain("failed, so there is nothing the proxy can undo");
    const lost = await w.call("create_invoice", { order_id: "B" });
    const r = await w.core.undo({ id: String(meta(lost)["id"]) });
    expect(text(r)).toContain("Settle it first: call resolve_write");
    expect(text(await w.core.undo({ id: "w_nothere" }))).toContain("No write with id w_nothere");
    expect(w.upstream.count("void_invoice")).toBe(0);
  });
  it("waits for approval when the inverse tool needs it", async () => {
    const w = billing({}, { approve: true });
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    const pending = await w.core.undo({ id });
    const undoId = String(meta(pending)["id"]);
    expect(text(pending)).toContain(`Undo ${undoId} (of write ${id}, void_invoice on stub) waits for a person`);
    expect(w.upstream.count("void_invoice")).toBe(0);
    w.core.store.approve(undoId, "tester");
    const done = await w.own("approval_status", { id: undoId });
    expect(text(done)).toContain(`Write ${id} was undone by ${undoId}`);
    expect(w.upstream.count("void_invoice")).toBe(1);
    expect(w.core.store.get(id)?.undoneBy).toBe(undoId);
  });
  it("a rejected undo leaves the write and can be asked again", async () => {
    const w = billing({}, { approve: true });
    const id = String(meta(await w.call("create_invoice", { order_id: "O-1" }))["id"]);
    const undoId = String(meta(await w.core.undo({ id }))["id"]);
    w.core.store.reject(undoId, "tester", "keep it");
    expect(text(await w.own("approval_status", { id: undoId }))).toContain("was rejected by tester. Reason given: keep it.");
    expect(w.core.store.get(id)).toMatchObject({ undoneBy: null, holdsKey: true });
    const again = await w.core.undo({ id });
    expect(meta(again)["id"]).not.toBe(undoId);
    expect(meta(again)["pending"]).toBe(true);
  });
});

describe("undo refused with what stays", () => {
  it("lists the call, when, its arguments, its result and the stays sentences", async () => {
    const w = makeWorld([policy("send_email", { undo: false, stays: ["The email was delivered to $args.to", "Message id $result.message_id is in the sent folder."] })]);
    w.upstream.on("send_email", () => ok({ message_id: "m_77" }));
    const made = await w.call("send_email", { to: "ann@example.com", subject: "Hi" });
    expect(text(made)).toContain("It cannot be undone: the tool send_email is declared as not undoable.");
    w.clock.t += 120_000;
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    const t = text(r);
    expect(t).toContain("cannot be undone: the tool send_email is declared as not undoable. Nothing was sent.");
    expect(t).toContain("What stays:");
    expect(t).toContain("- The call send_email on server stub, made 2 minutes ago");
    expect(t).toContain('- Its arguments: {"to":"ann@example.com","subject":"Hi"}');
    expect(t).toContain('- Its result: {"message_id":"m_77"}');
    expect(t).toContain("- The email was delivered to ann@example.com.");
    expect(t.trimEnd().endsWith("This list is what the log knows. Later calls may have changed these things: see recent_writes.")).toBe(true);
    expect(t).toContain("- Message id m_77 is in the sent folder.");
  });
  it("refuses when nothing is declared", async () => {
    const w = makeWorld([policy("post")]);
    const r = await w.core.undo({ id: String(meta(await w.call("post", { a: 1 }))["id"]) });
    expect(text(r)).toContain("cannot be undone: no undo is declared for post. Nothing was sent.");
  });
});

describe("undo by restoring the prior value", () => {
  it("captures prior and after, and writes the prior value back", async () => {
    const w = kv();
    w.data.set("color", "red");
    const made = await w.call("set_value", { key: "color", value: "blue" });
    const id = String(meta(made)["id"]);
    expect(w.upstream.calls.map((c) => c.tool)).toEqual(["get_value", "set_value", "get_value"]);
    expect(w.core.store.get(id)).toMatchObject({ prior: "red", after: "blue" });
    expect(text(made)).toContain("It can be undone");
    const undone = await w.core.undo({ id });
    expect(meta(undone)["undone"]).toBe(true);
    expect(w.data.get("color")).toBe("red");
    expect(w.upstream.calls.at(-1)).toMatchObject({ tool: "set_value", args: { key: "color", value: "red" } });
    // The undo is a row of its own. It did not capture snapshots of its own and cannot be undone.
    expect(w.core.store.list().filter((r) => r.kind === "undo")).toHaveLength(1);
  });
  it("refuses when something else changed the value since", async () => {
    const w = kv();
    w.data.set("color", "red");
    const id = String(meta(await w.call("set_value", { key: "color", value: "blue" }))["id"]);
    w.data.set("color", "green");
    const sets = w.upstream.count("set_value");
    const r = await w.core.undo({ id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`The value changed since write ${id}: something else wrote it after that write.`);
    expect(w.upstream.count("set_value")).toBe(sets);
    expect(w.data.get("color")).toBe("green");
    expect(w.core.store.list().filter((x) => x.kind === "undo")).toHaveLength(0);
  });
  it("still sends the write when the prior read finds nothing, records that, and refuses the undo with the reason", async () => {
    const w = kv();
    const made = await w.call("set_value", { key: "new", value: "v" });
    const id = String(meta(made)["id"]);
    expect(w.data.get("new")).toBe("v");
    expect(text(made)).toContain("It cannot be undone: No prior value was captured before the write. The read tool get_value found nothing.");
    const r = await w.core.undo({ id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("No prior value was captured before the write. The read tool get_value found nothing.");
    expect(w.data.get("new")).toBe("v");
  });
  it("still sends the write when the prior read fails", async () => {
    const w = kv();
    w.data.set("k", "old");
    w.upstream.next("get_value", { fail: "no_answer" });
    const made = await w.call("set_value", { key: "k", value: "v" });
    expect(w.data.get("k")).toBe("v");
    const r = await w.core.undo({ id: String(meta(made)["id"]) });
    expect(text(r)).toContain("The read tool get_value did not answer");
  });
  it("refuses when the prior value was redacted in the log", async () => {
    const w = kv();
    w.data.set("k", "Bearer abc.DEF-123456789");
    const made = await w.call("set_value", { key: "k", value: "v" });
    const r = await w.core.undo({ id: String(meta(made)["id"]) });
    expect(text(r)).toContain("the prior value was redacted or cut in the log");
    expect(text(r)).toContain("$prior");
    expect(w.data.get("k")).toBe("v");
  });
  it("checks again right before sending when the undo waited for approval", async () => {
    const w = kv({ approve: true, dedupeWindowMs: 0 });
    w.data.set("color", "red");
    const pendingWrite = await w.call("set_value", { key: "color", value: "blue" });
    const id = String(meta(pendingWrite)["id"]);
    w.core.store.approve(id, "tester");
    await w.own("approval_status", { id });
    expect(w.data.get("color")).toBe("blue");
    const pendingUndo = await w.core.undo({ id });
    const undoId = String(meta(pendingUndo)["id"]);
    expect(meta(pendingUndo)["pending"]).toBe(true);
    w.data.set("color", "green");
    w.core.store.approve(undoId, "tester");
    const r = await w.own("approval_status", { id: undoId });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("The undo was not sent. The value changed since write");
    expect(w.data.get("color")).toBe("green");
  });
});
