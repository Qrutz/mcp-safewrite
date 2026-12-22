import { describe, expect, it } from "vitest";
import type { ToolPolicy } from "../../../src/types.js";
import { FakeUpstream, makeWorld, meta, ok, policy, text, tick, until, type World } from "./helpers.js";

/** Kills the first proxy without shutdown and starts a second one on the same state, a minute later. */
function restart(first: World, policies: ToolPolicy[]): World {
  first.core.crash();
  first.clock.t += 60_000;
  return makeWorld(policies, { dir: first.dir, clock: first.clock, upstream: first.upstream });
}

describe("restart in the middle of a call", () => {
  it("the row becomes unknown at startup, keeps its key, and a retry is not sent", async () => {
    const pol = [policy("pay")];
    const a = makeWorld(pol);
    a.upstream.next("pay", { hold: true });
    void a.call("pay", { amount: 5, idempotency_key: "k" });
    await until(() => a.upstream.heldCount() === 1);
    const id = a.core.store.list()[0]!.id;
    const b = restart(a, pol);
    expect(b.core.store.get(id)).toMatchObject({ status: "unknown", holdsKey: true });
    expect(b.core.store.get(id)?.detail).toContain("stopped before the answer came back");
    const retry = await b.call("pay", { amount: 5, idempotency_key: "k" });
    expect(retry.isError).toBe(true);
    expect(text(retry)).toContain(`resolve_write with id "${id}"`);
    expect(b.upstream.count("pay")).toBe(1);
  });
  it("a live proxy's running row is left alone by a second proxy", async () => {
    const pol = [policy("pay")];
    const a = makeWorld(pol);
    a.upstream.next("pay", { hold: true });
    const p = a.call("pay", { amount: 5, idempotency_key: "k" });
    await until(() => a.upstream.heldCount() === 1);
    const b = makeWorld(pol, { dir: a.dir, clock: a.clock, upstream: a.upstream });
    b.core.store.sweep();
    expect(b.core.store.list()[0]?.status).toBe("running");
    a.upstream.release();
    expect(meta(await p)["status"]).toBe("ok");
  });
  it("a waiter in another proxy sees the sender die and does not send", async () => {
    const pol = [policy("pay")];
    const a = makeWorld(pol);
    const clockB = { t: a.clock.t };
    const b = makeWorld(pol, { dir: a.dir, clock: clockB, upstream: a.upstream });
    a.upstream.next("pay", { hold: true });
    void a.call("pay", { amount: 5, idempotency_key: "k" });
    await until(() => a.upstream.heldCount() === 1);
    const waiting = b.call("pay", { amount: 5, idempotency_key: "k" });
    a.core.crash();
    // After a jump of its own clock, B does not call A dead at once: A's heartbeat was
    // fresh at B's look before the jump. A writes no new one, so at a later look it is dead.
    clockB.t += 60_000;
    await tick(60);
    clockB.t += 5_000;
    const r = await waiting;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("no answer came back");
    expect(a.upstream.count("pay")).toBe(1);
  });
  it("with a lookup, the retry after a restart recovers the write instead of sending it twice", async () => {
    const pol = [policy("pay", { unique: ["ref"], lookup: { tool: "find_payment", args: { ref: "$args.ref" }, found: "$lookup.id" } }), policy("find_payment", { kind: "read" })];
    const a = makeWorld(pol);
    a.upstream.next("pay", { hold: true });
    a.upstream.on("find_payment", () => ok({ id: "p_1" }));
    void a.call("pay", { ref: "R1", amount: 5 });
    await until(() => a.upstream.heldCount() === 1);
    const b = restart(a, pol);
    const retry = await b.call("pay", { ref: "R1", amount: 5 });
    expect(meta(retry)).toMatchObject({ replayed: true, recovered: true });
    expect(b.upstream.count("pay")).toBe(1);
  });
});

describe("restart in the middle of an approval", () => {
  const pol = [policy("wire", { approve: true })];
  it("before the decision: the request survives, and approval_status sends it once approved", async () => {
    const a = makeWorld(pol);
    const id = String(meta(await a.call("wire", { amount: 5, idempotency_key: "k" }))["id"]);
    const b = restart(a, pol);
    expect(b.core.store.get(id)).toMatchObject({ status: "pending", holdsKey: true });
    expect(meta(await b.own("approval_status", { id }))["pending"]).toBe(true);
    b.core.store.approve(id, "tester");
    const r = await b.own("approval_status", { id });
    expect(meta(r)).toMatchObject({ id, status: "ok" });
    expect(b.upstream.calls.at(-1)).toMatchObject({ tool: "wire", args: { amount: 5 } });
    expect(b.upstream.count("wire")).toBe(1);
  });
  it("after approval and before the send: the next ask sends it, once", async () => {
    const a = makeWorld(pol);
    const id = String(meta(await a.call("wire", { amount: 5, idempotency_key: "k" }))["id"]);
    a.core.crash();
    a.clock.t += 60_000;
    const b = makeWorld(pol, { dir: a.dir, clock: a.clock, upstream: a.upstream });
    const c = makeWorld(pol, { dir: a.dir, clock: a.clock, upstream: a.upstream });
    b.core.store.approve(id, "tester");
    expect(b.core.store.get(id)?.status).toBe("approved");
    const [rb, rc] = await Promise.all([b.own("approval_status", { id }), c.call("wire", { amount: 5, idempotency_key: "k" })]);
    expect(a.upstream.count("wire")).toBe(1);
    expect(meta(rb)["status"]).toBe("ok");
    expect(meta(rc)["status"]).toBe("ok");
    expect(b.core.store.get(id)?.status).toBe("ok");
  });
  it("the same call again after a restart joins the request and can send it", async () => {
    const a = makeWorld(pol);
    const id = String(meta(await a.call("wire", { amount: 5, password: "pw-very-secret-9", idempotency_key: "k" }))["id"]);
    const b = restart(a, pol);
    const joined = await b.call("wire", { amount: 5, password: "pw-very-secret-9", idempotency_key: "k" });
    expect(meta(joined)).toMatchObject({ id, pending: true });
    b.core.store.approve(id, "tester");
    await until(() => b.core.store.get(id)?.status === "ok");
    expect(b.upstream.calls.at(-1)?.args).toEqual({ amount: 5, password: "pw-very-secret-9" });
    expect(b.upstream.count("wire")).toBe(1);
  });
  it("arguments that were redacted cannot be sent by a restarted proxy, and it says so", async () => {
    const a = makeWorld(pol);
    const id = String(meta(await a.call("wire", { amount: 5, password: "pw-very-secret-9", idempotency_key: "k" }))["id"]);
    const b = restart(a, pol);
    b.core.store.approve(id, "tester");
    const r = await b.own("approval_status", { id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("it cannot be sent: the proxy that held its arguments stopped, and the log keeps only a redacted copy. Nothing was sent. Send the call again.");
    expect(b.upstream.count("wire")).toBe(0);
    expect(b.core.store.get(id)).toMatchObject({ status: "failed", holdsKey: false });
  });
  it("an approved call that nobody sends expires", async () => {
    const a = makeWorld(pol);
    const id = String(meta(await a.call("wire", { amount: 5 }))["id"]);
    const b = restart(a, pol);
    b.core.store.approve(id, "tester");
    b.clock.t += 10 * 60_000 + 1;
    const r = await b.own("approval_status", { id });
    expect(text(r)).toContain("was approved, and no proxy sent it in time");
    expect(b.upstream.count("wire")).toBe(0);
  });
});

describe("restart in the middle of an undo", () => {
  it("the undo becomes unknown and blocks a second undo until it is resolved", async () => {
    const pol = [policy("create_invoice", { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } } }), policy("void_invoice")];
    const a = makeWorld(pol);
    a.upstream.on("create_invoice", () => ok({ id: "inv_1" }));
    const id = String(meta(await a.call("create_invoice", { order_id: "O-1" }))["id"]);
    a.upstream.next("void_invoice", { hold: true });
    void a.core.undo({ id });
    await until(() => a.upstream.heldCount() === 1);
    const b = restart(a, pol);
    const undoRow = b.core.store.list().find((r) => r.kind === "undo")!;
    expect(undoRow).toMatchObject({ status: "unknown", undoes: id });
    const again = await b.core.undo({ id });
    expect(again.isError).toBe(true);
    expect(text(again)).toContain(`resolve_write with id "${undoRow.id}"`);
    expect(b.upstream.count("void_invoice")).toBe(1);
    // The original still holds its key while the undo is open.
    expect(meta(await b.call("create_invoice", { order_id: "O-1" }))["replayed"]).toBe(true);
    b.core.store.resolve(undoRow.id, "happened", "a person");
    expect(b.core.store.get(id)).toMatchObject({ undoneBy: undoRow.id, holdsKey: false });
    expect(meta(await b.call("create_invoice", { order_id: "O-1" }))["replayed"]).toBe(false);
  });
});
