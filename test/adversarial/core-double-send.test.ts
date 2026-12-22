/**
 * Adversarial: can the core send a write twice when its rules say once, or lose one.
 * Tests marked HOLE fail today and assert the correct behaviour. The rest pin behaviour.
 */
import { describe, expect, it } from "vitest";
import { UpstreamError, type ToolResult, type UpstreamCallOptions, type UpstreamCaller } from "../../src/types.js";
import { FakeUpstream, makeWorld, meta, ok, policy, text, tick, until, SERVER } from "../unit/core/helpers.js";

/** An upstream whose write can be held open, and whose lookup tells the truth about what has landed. */
class SlowLedger implements UpstreamCaller {
  landed: string[] = [];
  writeHits = 0;
  /** When set, a create gives up with no_answer after this long while the work goes on. */
  timeoutMs: number | undefined;
  private gates: Array<() => void> = [];
  release(): void {
    for (const g of this.gates.splice(0)) g();
  }
  async callTool(_server: string, tool: string, args: Record<string, unknown>, _opts: UpstreamCallOptions): Promise<ToolResult> {
    if (tool === "find_invoice") {
      const found = this.landed.filter((o) => o === args["order_id"]);
      return ok({ items: found.map((o, i) => ({ id: `inv_${i + 1}`, order_id: o })) });
    }
    if (tool === "create_invoice") {
      this.writeHits++;
      const work = new Promise<void>((r) => this.gates.push(r)).then(() => {
        this.landed.push(String(args["order_id"]));
      });
      if (this.timeoutMs === undefined) {
        await work;
        return ok({ id: `inv_${this.landed.length}`, order_id: args["order_id"] });
      }
      // The proxy gives up waiting. The upstream goes on and lands the write later.
      await new Promise((r) => setTimeout(r, this.timeoutMs));
      throw new UpstreamError("no_answer", "the request timed out");
    }
    throw new UpstreamError("answered", `unknown tool ${tool}`);
  }
}

const invoicePolicy = () =>
  policy("create_invoice", {
    unique: ["order_id"],
    lookup: { tool: "find_invoice", args: { order_id: "$args.order_id" }, found: "$lookup.items.0" },
  });

describe("double send", () => {
  // HOLE D1 (high). The clock jumps forward more than 10 s while a write is in flight
  // (laptop sleep, NTP step). Until the next 2 s heartbeat this proxy looks dead to its own
  // sweep: instanceDead() skips the "process is alive" exception when pid === process.pid.
  // recent_writes (or any list) then marks the proxy's OWN in-flight row unknown. A retry
  // runs the lookup, which says "not found" because the upstream has not finished yet,
  // the key is freed, and the call is sent a second time while the first is still running.
  it("HOLE D1: a clock jump plus recent_writes does not make the proxy re-send its own in-flight write", async () => {
    const ledger = new SlowLedger();
    const w = makeWorld([invoicePolicy(), policy("find_invoice", { kind: "read", dedupeWindowMs: 0 })], { upstream: ledger as unknown as FakeUpstream });
    const first = w.call("create_invoice", { order_id: "O-1", amount: 5 });
    await until(() => ledger.writeHits === 1);

    w.clock.t += 11_000; // the heartbeat timer (real time) has not fired yet
    await w.own("recent_writes", {});
    const second = w.call("create_invoice", { order_id: "O-1", amount: 5 });
    await tick(80);
    const hitsWhileFirstRuns = ledger.writeHits;
    ledger.release();
    await tick(30);
    ledger.release();
    await Promise.all([first, second]);
    expect(hitsWhileFirstRuns, "the same order was sent again while the first send was still in flight").toBe(1);
    expect(ledger.landed).toEqual(["O-1"]);
  });

  // HOLE D4 (high, a gap in the design rule itself). The tool's timeout ends while the
  // upstream is still working. The row is unknown. A retry runs the lookup at once. The
  // lookup says "not found" because the first call has not landed yet, the proxy reads
  // that as "did not happen", frees the key and sends again. Both land. "Not found" right
  // after a lost answer is not proof: the proxy should wait or keep the row unknown.
  it("HOLE D4: a lookup that runs while the lost call is still landing does not lead to a second send", async () => {
    const ledger = new SlowLedger();
    ledger.timeoutMs = 40;
    const w = makeWorld([invoicePolicy(), policy("find_invoice", { kind: "read", dedupeWindowMs: 0 })], { upstream: ledger as unknown as FakeUpstream });
    const first = await w.call("create_invoice", { order_id: "O-7", amount: 5 });
    expect(meta(first)["status"]).toBe("unknown");
    const second = w.call("create_invoice", { order_id: "O-7", amount: 5 }); // the agent retries at once
    await tick(60);
    ledger.release(); // the slow upstream now finishes whatever it was given
    await tick(60);
    ledger.release();
    await second;
    expect(ledger.landed, "two invoices for one order").toEqual(["O-7"]);
  });

  // HOLE D1b (medium). Same trigger, no lookup. Nothing is sent twice, but the proxy tells
  // the agent that the proxy that sent the call "stopped" while it is this very process and
  // the call is still in flight. The row should still be running.
  it("HOLE D1b: a clock jump does not make the proxy call its own live write lost", async () => {
    const up = new FakeUpstream().next("pay", { hold: true });
    const w = makeWorld([policy("pay")], { upstream: up });
    const first = w.call("pay", { n: 1 });
    await until(() => up.heldCount("pay") === 1);
    w.clock.t += 11_000;
    await w.own("recent_writes", {});
    const row = w.core.store.list({})[0]!;
    up.release();
    await first;
    expect(row.status).toBe("running");
  });

  // HOLE D2 (medium, needs a store failure). The upstream answered, and writing the row
  // fails once (disk full, SQLITE_BUSY past the retries). The row stays "running" for as
  // long as the proxy lives, and the caller of a plain write is told it "was approved and
  // is being sent". The upstream did it and neither the log nor the answer says so.
  it("HOLE D2: when recording the answer fails, the caller still learns the write was sent", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("pay")], { upstream: up });
    const store = w.core.store as unknown as { finish: (...a: unknown[]) => unknown };
    const real = store.finish.bind(store);
    let failed = false;
    store.finish = (...a: unknown[]) => {
      if (!failed) {
        failed = true;
        throw new Error("database or disk is full");
      }
      return real(...a);
    };
    const r = await w.call("pay", { n: 1 });
    expect(up.count("pay")).toBe(1);
    expect(text(r)).not.toMatch(/was approved/);
    const row = w.core.store.list({})[0]!;
    // The answer is known to this process. It must not sit as "running" until a restart.
    expect(row.status).not.toBe("running");
  });

  // HOLE D3 (medium). Two projects, one default state dir (~/.mcp-safewrite), and the same
  // server name in both (zero-config derives the name from the command line, so two
  // different filesystem or memory servers get the same name). Keys are scoped by server
  // NAME only. An identical call in project B inside the window is answered from project
  // A's write and never reaches B's upstream. Not documented.
  //
  // Fixed by scopes: a key holds inside one server as one project configured it (the
  // server name plus the config file, or the start directory). The two worlds below say
  // which project they are, as the real proxy does from its config path or directory.
  it("HOLE D3: a write in one project is not swallowed by another project's write on a same-named server", async () => {
    const upA = new FakeUpstream();
    const upB = new FakeUpstream();
    const a = makeWorld([policy("write_note")], { upstream: upA, scope: "directory /home/ann/project-a" });
    const b = makeWorld([policy("write_note")], { upstream: upB, dir: a.dir, clock: a.clock, scope: "directory /home/ann/project-b" });
    await a.call("write_note", { path: "notes.md", text: "hello" });
    const r = await b.call("write_note", { path: "notes.md", text: "hello" });
    expect(upA.count("write_note")).toBe(1);
    expect(upB.count("write_note"), `project B was told: ${text(r).slice(0, 120)}`).toBe(1);
    // Each proxy's own tools see its own project only.
    const idA = a.core.store.list({}).find((row) => row.scopeLabel?.includes("project-a"))!.id;
    expect(text(await b.own("recent_writes", {}))).not.toContain(idA);
    expect((await b.own("undo_write", { id: idA })).isError).toBe(true);
    expect(text(await b.own("undo_write", { id: idA }))).toContain("in the log of this proxy");
    expect((await b.own("resolve_write", { id: idA, outcome: "happened" })).isError).toBe(true);
    expect((await b.own("approval_status", { id: idA })).isError).toBe(true);
    // The shared log, as the CLI and the page read it, has both.
    expect(a.core.store.list({})).toHaveLength(2);
  });
});

describe("pins: things I could not break", () => {
  it("two identical calls at once, two proxies on one state dir: one upstream hit", async () => {
    const up = new FakeUpstream().next("pay", { delayMs: 60 });
    const a = makeWorld([policy("pay")], { upstream: up });
    const b = makeWorld([policy("pay")], { upstream: up, dir: a.dir, clock: a.clock });
    const rs = await Promise.all([a.call("pay", { n: 1 }), b.call("pay", { n: 1 }), a.call("pay", { n: 1 }), b.call("pay", { n: 1 })]);
    expect(up.count("pay")).toBe(1);
    expect(rs.filter((r) => meta(r)["replayed"] === true).length).toBe(3);
  });

  it("argument objects that differ only in key order, nested too, are one call", async () => {
    const w = makeWorld([policy("pay")]);
    await w.call("pay", { a: 1, b: { x: [1, { p: 1, q: 2 }], y: null } });
    const r = await w.call("pay", { b: { y: null, x: [1, { q: 2, p: 1 }] }, a: 1 });
    expect(w.upstream.count("pay")).toBe(1);
    expect(meta(r)["replayed"]).toBe(true);
  });

  it("-0 and 0, 1 and 1.0 are one call; 1 and '1' are two calls without a unique rule", async () => {
    const w = makeWorld([policy("pay")]);
    await w.call("pay", JSON.parse('{"n": 0, "m": 1}'));
    await w.call("pay", JSON.parse('{"n": -0, "m": 1.0}'));
    expect(w.upstream.count("pay")).toBe(1);
    await w.call("pay", { n: 0, m: "1" });
    expect(w.upstream.count("pay")).toBe(2);
  });

  it("unique values that would collide after naive joining get different keys", async () => {
    const w = makeWorld([policy("pay", { unique: ["a", "b"] })]);
    await w.call("pay", { a: "x|y", b: "z" });
    await w.call("pay", { a: "x", b: "y|z" });
    await w.call("pay", { a: 'x","y', b: "z" });
    await w.call("pay", { a: ["x", "y"], b: "z" });
    await w.call("pay", { a: '["x","y"]', b: "z" });
    // the array and its JSON text are the same key by the "counts by its text" rule; the rest differ
    expect(w.upstream.count("pay")).toBeGreaterThanOrEqual(4);
  });

  it("a unique path that hits null, an empty array or an empty object gives no declared key and still sends", async () => {
    const w = makeWorld([policy("pay", { unique: ["order.id"], dedupeWindowMs: 0 })]);
    for (const order of [null, [], {}, { id: null }, { id: "" }, { id: [] }, 7, "text"]) await w.call("pay", { order });
    expect(w.upstream.count("pay")).toBe(8);
    expect(w.core.store.list({}).every((r) => r.keySource === null)).toBe(true);
  });

  it("idempotency_key of a wrong type is refused and nothing is sent; a very long key too", async () => {
    const w = makeWorld([policy("pay")]);
    for (const k of [{ a: 1 }, ["k"], true, "x".repeat(201)]) {
      const r = await w.call("pay", { n: 1, idempotency_key: k });
      expect(r.isError).toBe(true);
    }
    expect(w.upstream.count("pay")).toBe(0);
  });

  it("__proto__ and constructor as argument names do not pollute or crash", async () => {
    const w = makeWorld([policy("pay", { unique: ["__proto__.x", "constructor"] })]);
    const args = JSON.parse('{"__proto__": {"x": "polluted"}, "constructor": {"prototype": {"y": 1}}, "n": 1}') as Record<string, unknown>;
    const r = await w.call("pay", args);
    expect(r.isError).not.toBe(true);
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
    expect(({} as Record<string, unknown>)["y"]).toBeUndefined();
    expect(w.upstream.count("pay")).toBe(1);
  });

  it("a retry that lands exactly when the automatic window ends is sent, one ms earlier is replayed", async () => {
    const w = makeWorld([policy("pay", { dedupeWindowMs: 1000 })]);
    await w.call("pay", { n: 1 });
    w.clock.t += 999;
    expect(meta(await w.call("pay", { n: 1 }))["replayed"]).toBe(true);
    w.clock.t += 1;
    await w.call("pay", { n: 1 });
    expect(w.upstream.count("pay")).toBe(2);
  });

  it("a late answer after the row was resolved by hand as not happened is recorded, and the log shows both sends", async () => {
    const up = new FakeUpstream().next("pay", { hold: true });
    const a = makeWorld([policy("pay")], { upstream: up });
    const first = a.call("pay", { n: 1 });
    await until(() => up.heldCount("pay") === 1);
    const id = a.core.store.list({})[0]!.id;
    // another party marks it unknown, then not happened
    a.core.store.db.prepare("UPDATE writes SET status = 'unknown' WHERE id = ?").run(id);
    a.core.store.resolve(id, "did_not_happen", "a person");
    await a.call("pay", { n: 1 });
    up.release();
    await first;
    const rows = a.core.store.list({});
    expect(rows.filter((r) => r.status === "ok").length).toBe(2);
    expect(rows.filter((r) => r.holdsKey).length).toBe(1);
  });

  it("isError from the upstream frees the key, and the answer says the call may have done part of its work", async () => {
    const up = new FakeUpstream().next("pay", { isError: true });
    const w = makeWorld([policy("pay")], { upstream: up });
    const r = await w.call("pay", { n: 1 });
    expect(text(r)).toMatch(/may still have done part of its work/);
    await w.call("pay", { n: 1 });
    expect(up.count("pay")).toBe(2);
  });

  it("a lookup that answers with an error or throws never frees the key", async () => {
    const up = new FakeUpstream().next("pay", { fail: "no_answer", afterEffect: true });
    const w = makeWorld([policy("pay", { lookup: { tool: "find" } }), policy("find", { kind: "read" })], { upstream: up });
    await w.call("pay", { n: 1 });
    up.next("find", { isError: true }, { fail: "no_answer" }, { fail: "not_sent" }, { fail: "answered" });
    for (let i = 0; i < 4; i++) await w.call("pay", { n: 1 });
    expect(up.count("pay")).toBe(1);
    expect(w.core.store.list({})[0]!.status).toBe("unknown");
  });

  it("server name is part of the key: same tool and key on two servers are two writes", async () => {
    const w = makeWorld([policy("pay"), { ...policy("pay"), server: "other" }]);
    await w.core.call({ server: SERVER, tool: "pay", args: { n: 1, idempotency_key: "k" } });
    await w.core.call({ server: "other", tool: "pay", args: { n: 1, idempotency_key: "k" } });
    expect(w.upstream.count("pay")).toBe(2);
  });
});
