/**
 * Adversarial: does undo tell the truth. Tests marked HOLE fail today.
 */
import { describe, expect, it } from "vitest";
import { UpstreamError, type ToolResult, type UpstreamCallOptions, type UpstreamCaller } from "../../src/types.js";
import { FakeUpstream, makeWorld, meta, ok, policy, text, until } from "../unit/core/helpers.js";

const restoreRule = { restore: { read: { tool: "get_doc", args: { id: "$args.id" } }, write: { tool: "set_doc", args: { id: "$args.id", body: "$prior.body" } } } };

/** A document store. `afterSet` runs right after a set_doc lands, before the next call. */
class Docs implements UpstreamCaller {
  docs = new Map<string, Record<string, unknown>>();
  sets: Array<Record<string, unknown>> = [];
  afterSet: (() => void) | undefined;
  async callTool(_s: string, tool: string, args: Record<string, unknown>, _o: UpstreamCallOptions): Promise<ToolResult> {
    const id = String(args["id"]);
    if (tool === "get_doc") return this.docs.has(id) ? ok(this.docs.get(id)) : { content: [] };
    if (tool === "set_doc") {
      this.sets.push(structuredClone(args));
      this.docs.set(id, { ...(this.docs.get(id) ?? {}), body: args["body"] });
      const hook = this.afterSet;
      this.afterSet = undefined;
      hook?.();
      return ok("stored");
    }
    throw new UpstreamError("answered", `unknown tool ${tool}`);
  }
}

function docsWorld(extra: Record<string, unknown> = {}) {
  const docs = new Docs();
  const w = makeWorld([policy("set_doc", { dedupeWindowMs: 0, undo: restoreRule, ...extra }), policy("get_doc", { kind: "read", dedupeWindowMs: 0 })], {
    upstream: docs as unknown as FakeUpstream,
  });
  return Object.assign(w, { docs });
}

describe("undo honesty", () => {
  // HOLE U1 (medium). Restore-style undo. Someone else changes the value after the write
  // lands and before the proxy takes its "after" snapshot. The snapshot then holds the
  // other party's value, so the later compare passes, and undo writes the old value over
  // their change. The design promises a refusal "if something else changed it since".
  //
  // KNOWN LIMIT (decided, not fixed). The proxy sits outside the upstream. It can only
  // read the value after the write answered, and it cannot tell its own write from a
  // change that landed in that gap. This is documented in DESIGN section 6, the README
  // limits and docs/undo-agent-actions.md. The test below pins the documented behaviour:
  // the undo goes through and puts the value from before the write back, over the change
  // that landed in the gap.
  it("pin (known limit U1): a change that lands between the write and the after snapshot is not seen, and undo restores over it", async () => {
    const w = docsWorld();
    w.docs.docs.set("d1", { body: "v0" });
    w.docs.afterSet = () => w.docs.docs.set("d1", { body: "someone else's edit" });
    const made = await w.call("set_doc", { id: "d1", body: "v1" });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError, text(r).slice(0, 160)).not.toBe(true);
    expect(w.docs.docs.get("d1")).toEqual({ body: "v0" });
  });

  // HOLE U2 (medium). A write whose answer was lost is settled by the lookup tool. The
  // stored result is then the LOOKUP's answer. Undo resolves $result.id against it with
  // no check. Here the lost call never happened and the lookup matched an older invoice
  // of the same customer: undo voids an invoice this call did not create.
  it("HOLE U2: undo of a lookup-settled write does not act on the lookup's object without saying so", async () => {
    const up = new FakeUpstream();
    const w = makeWorld(
      [
        policy("create_invoice", {
          unique: ["order_id"],
          lookup: { tool: "find_invoice", args: { customer: "$args.customer" } },
          undo: { tool: "void_invoice", args: { id: "$result.id" } },
        }),
        policy("find_invoice", { kind: "read", dedupeWindowMs: 0 }),
        policy("void_invoice", { dedupeWindowMs: 0 }),
      ],
      { upstream: up },
    );
    up.on("find_invoice", () => ok({ id: "inv_OLD_from_last_month", customer: "c1" }));
    up.next("create_invoice", { fail: "no_answer" }); // lost, and it did not happen
    await w.call("create_invoice", { order_id: "O-9", customer: "c1" });
    const settled = await w.call("create_invoice", { order_id: "O-9", customer: "c1" });
    expect(meta(settled)["recovered"]).toBe(true);
    const r = await w.own("undo_write", { id: String(meta(settled)["id"]) });
    const voided = up.calls.filter((c) => c.tool === "void_invoice").map((c) => c.args["id"]);
    expect(voided, text(r).slice(0, 200)).toEqual([]);
  });

  it("pin: restore undo refuses when the value changed after the after snapshot, and sends nothing", async () => {
    const w = docsWorld();
    w.docs.docs.set("d1", { body: "v0" });
    const made = await w.call("set_doc", { id: "d1", body: "v1" });
    w.docs.docs.set("d1", { body: "later edit" });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/changed since/);
    expect(w.docs.sets.length).toBe(1);
    expect(w.docs.docs.get("d1")).toEqual({ body: "later edit" });
  });

  // HOLE U3 (low, the safe direction). The after snapshot of a result without structured
  // content is hashed as TEXT. A server that prints the same JSON with another key order
  // (or a volatile field) makes every undo refuse with "something else wrote it".
  it("HOLE U3: the after compare is not fooled by key order in a JSON text result", async () => {
    const w = docsWorld();
    w.docs.docs.set("d1", { body: "v0", a: 1, b: 2 });
    const made = await w.call("set_doc", { id: "d1", body: "v1" });
    w.docs.docs.set("d1", { b: 2, a: 1, body: "v1" });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).not.toBe(true);
    expect(w.docs.docs.get("d1")!["body"]).toBe("v0");
  });

  it("pin: a redacted or cut prior value is never written back, and no marker goes upstream", async () => {
    for (const prior of [{ body: "v0", password: "hunter2-secret" }, { body: "Bearer abcdef0123456789abcdef" }, { body: "x".repeat(300 * 1024) }]) {
      const w = docsWorld();
      w.docs.docs.set("d1", prior);
      const made = await w.call("set_doc", { id: "d1", body: "v1" });
      const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
      expect(r.isError).toBe(true);
      expect(w.docs.sets.length).toBe(1);
      expect(JSON.stringify(w.docs.sets)).not.toMatch(/redacted|cut by mcp-safewrite/);
    }
  });

  it("pin: an inverse call that needs a redacted argument is refused, the marker is not sent", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("grant", { undo: { tool: "revoke", args: { token: "$args.token", who: "user $args.who with $args.token" } } }), policy("revoke")], { upstream: up });
    const made = await w.call("grant", { token: "tok_live_secret_value", who: "ann" });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(up.count("revoke")).toBe(0);
  });

  it("pin: a template that resolves to null, or an undo args template that is not an object, refuses", async () => {
    const up = new FakeUpstream();
    const w = makeWorld(
      [policy("a", { undo: { tool: "inv", args: { id: "$result.id" } } }), policy("b", { undo: { tool: "inv", args: "$result.id" } }), policy("inv")],
      { upstream: up },
    );
    up.on("a", () => ok({ id: null }));
    up.on("b", () => ok({ id: "x" }));
    for (const t of ["a", "b"]) {
      const made = await w.call(t, { n: 1 });
      const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
      expect(r.isError).toBe(true);
    }
    expect(up.count("inv")).toBe(0);
  });

  it("pin: $args.__proto__ and $result.constructor in a template do not resolve", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("a", { undo: { tool: "inv", args: { p: "$args.__proto__", c: "$result.constructor" } } }), policy("inv")], { upstream: up });
    up.on("a", () => ok({ id: 1 }));
    const made = await w.call("a", { n: 1 });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(up.count("inv")).toBe(0);
  });

  it("pin: undo while the original is still running is refused; two undos at once send one inverse call", async () => {
    const up = new FakeUpstream().next("mk", { hold: true });
    const w = makeWorld([policy("mk", { undo: { tool: "rm", args: { n: "$args.n" } } }), policy("rm", { dedupeWindowMs: 0 })], { upstream: up });
    const first = w.call("mk", { n: 1 });
    await until(() => up.heldCount("mk") === 1);
    const id = w.core.store.list({})[0]!.id;
    expect((await w.own("undo_write", { id })).isError).toBe(true);
    expect(up.count("rm")).toBe(0);
    up.release();
    await first;
    up.next("rm", { delayMs: 40 });
    const b = makeWorld([policy("mk", { undo: { tool: "rm", args: { n: "$args.n" } } }), policy("rm", { dedupeWindowMs: 0 })], { upstream: up, dir: w.dir, clock: w.clock });
    await Promise.all([w.own("undo_write", { id }), b.own("undo_write", { id }), w.own("undo_write", { id })]);
    expect(up.count("rm")).toBe(1);
  });

  it("pin: an inverse that answers isError leaves the write as done and says the undo failed", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("mk", { undo: { tool: "rm", args: { n: "$args.n" } } }), policy("rm", { dedupeWindowMs: 0 })], { upstream: up });
    const made = await w.call("mk", { n: 1 });
    up.next("rm", { isError: true });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(meta(r)["undone"]).toBe(false);
    expect(w.core.store.get(String(meta(made)["id"]))!.undoneBy).toBeNull();
  });

  it("pin: the inverse tool is gone from the server: refused, nothing sent", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("mk", { undo: { tool: "rm_gone", args: {} } })], { upstream: up });
    const made = await w.call("mk", { n: 1 });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(up.count("rm_gone")).toBe(0);
  });

  it("pin: retention strips the row and undo then refuses", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("mk", { unique: ["n"], undo: { tool: "rm", args: { n: "$args.n" } } }), policy("rm")], { upstream: up });
    const made = await w.call("mk", { n: 1 });
    w.clock.t += 31 * 86_400_000;
    w.core.store.prune();
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(r.isError).toBe(true);
    expect(up.count("rm")).toBe(0);
    // and the declared rule still holds after retention
    await w.call("mk", { n: 1 });
    expect(up.count("mk")).toBe(1);
  });
});
