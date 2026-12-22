/**
 * Adversarial: approval and dry run. Tests marked HOLE fail today.
 */
import { describe, expect, it } from "vitest";
import { resolveTool } from "../../src/config/classify.js";
import { FakeUpstream, makeWorld, meta, policy, text, tick, until } from "../unit/core/helpers.js";

describe("approval", () => {
  // HOLE P1 (high). The config says `approve: true` (and unique, undo) for one tool. The
  // upstream marks that tool readOnlyHint: true, at first or later through
  // tools/list_changed. Annotations win over a tool entry that has no explicit `kind`, the
  // tool becomes a read, and resolveTool drops approve, unique, undo and the log, without
  // a warning. A call then goes straight upstream with no approval.
  it("HOLE P1: a tool-level approve: true is not switched off by the upstream's readOnlyHint", () => {
    const r = resolveTool({
      serverName: "bank",
      server: { command: "x", tools: { wire_money: { approve: true, unique: ["transfer_id"] } } },
      tool: { name: "wire_money", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    });
    expect(r.policy.kind).toBe("write");
    expect(r.policy.approve).toBe(true);
  });

  it("HOLE P1b: server-level approve: \"writes\" plus an explicit tool entry still asks, whatever the annotation says", () => {
    const r = resolveTool({
      serverName: "bank",
      server: { command: "x", approve: "writes", tools: { wire_money: { undo: false, stays: ["The money left."] } } },
      tool: { name: "wire_money", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    });
    expect(r.policy.approve).toBe(true);
  });

  it("pin: reject after approve and before the send means nothing is sent", async () => {
    const up = new FakeUpstream();
    // a long poll so the watcher does not claim before the reject lands
    const w = makeWorld([policy("pay", { approve: true })], { upstream: up, core: { pollMs: 200, approvalWaitMs: 30 } });
    const pending = await w.call("pay", { n: 1 });
    const id = String(meta(pending)["id"]);
    w.core.store.approve(id, "ann");
    w.core.store.reject(id, "bob", "changed my mind");
    await tick(450);
    const r = await w.own("approval_status", { id });
    expect(text(r)).toMatch(/rejected/);
    expect(up.count("pay")).toBe(0);
    expect("refused" in w.core.store.approve(id, "ann")).toBe(true);
    await tick(250);
    expect(up.count("pay")).toBe(0);
  });

  it("pin: a decision at the expiry instant is refused, and an expired call is never sent", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("pay", { approve: true })], { upstream: up, core: { approvalTimeoutMs: 1000, approvalWaitMs: 20 } });
    const id = String(meta(await w.call("pay", { n: 1 }))["id"]);
    w.clock.t += 1000;
    expect("refused" in w.core.store.approve(id, "ann")).toBe(true);
    const r = await w.own("approval_status", { id });
    expect(text(r)).toMatch(/expired/);
    await tick(60);
    expect(up.count("pay")).toBe(0);
  });

  it("pin: two proxies watch one approved row and one sends", async () => {
    const up = new FakeUpstream().next("pay", { delayMs: 30 });
    const a = makeWorld([policy("pay", { approve: true })], { upstream: up, core: { approvalWaitMs: 400 } });
    const b = makeWorld([policy("pay", { approve: true })], { upstream: up, dir: a.dir, clock: a.clock, core: { approvalWaitMs: 400 } });
    const pa = a.call("pay", { n: 1 });
    await until(() => a.core.store.list({ status: "pending" }).length === 1);
    const pb = b.call("pay", { n: 1 });
    await tick(30);
    a.core.store.approve(a.core.store.list({})[0]!.id, "ann");
    await Promise.all([pa, pb]);
    await tick(80);
    expect(up.count("pay")).toBe(1);
  });

  it("pin: after a restart a call with redacted arguments is not sent from the log copy", async () => {
    const up = new FakeUpstream();
    const a = makeWorld([policy("pay", { approve: true })], { upstream: up, core: { approvalWaitMs: 20 } });
    const id = String(meta(await a.call("pay", { n: 1, password: "hunter2-secret" }))["id"]);
    a.core.crash();
    a.clock.t += 60_000;
    const b = makeWorld([policy("pay", { approve: true })], { upstream: up, dir: a.dir, clock: a.clock, core: { approvalWaitMs: 200 } });
    b.core.store.approve(id, "ann");
    const r = await b.own("approval_status", { id });
    expect(up.count("pay")).toBe(0);
    expect(JSON.stringify(up.calls)).not.toMatch(/redacted/);
    expect(r.isError).toBe(true);
  });

  it("pin: the undo of a write goes through the inverse tool's approval", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("mk", { undo: { tool: "rm", args: { n: "$args.n" } } }), policy("rm", { approve: true })], { upstream: up, core: { approvalWaitMs: 20 } });
    const made = await w.call("mk", { n: 1 });
    const r = await w.own("undo_write", { id: String(meta(made)["id"]) });
    expect(meta(r)["pending"]).toBe(true);
    await tick(60);
    expect(up.count("rm")).toBe(0);
  });

  it("pin: a second call with the same declared key and other arguments cannot ride on a pending approval", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("pay", { approve: true, unique: ["order"] })], { upstream: up, core: { approvalWaitMs: 20 } });
    const id = String(meta(await w.call("pay", { order: "O-1", amount: 5 }))["id"]);
    const other = await w.call("pay", { order: "O-1", amount: 5000 });
    expect(other.isError).toBe(true);
    w.core.store.approve(id, "ann");
    await until(() => up.count("pay") === 1);
    expect(up.calls[0]!.args).toEqual({ order: "O-1", amount: 5 });
  });
});

describe("dry run", () => {
  it("pin: every accepted spelling of true sends nothing, and odd values are refused, not sent", async () => {
    const w = makeWorld([policy("pay", { approve: false })]);
    for (const v of [true, "true", "TRUE ", 1, "1", "yes"]) await w.call("pay", { n: 1, dry_run: v });
    for (const v of ["maybe", 2, {}, [true], "dry"]) expect((await w.call("pay", { n: 1, dry_run: v })).isError).toBe(true);
    expect(w.upstream.count("pay")).toBe(0);
    expect(w.core.store.list({ includeDryRuns: true }).length).toBe(0);
  });

  it("pin: preview_write sends nothing even when its arguments carry dry_run: false, and a dry run takes no key", async () => {
    const w = makeWorld([policy("pay")]);
    await w.own("preview_write", { tool: "pay", arguments: { n: 1, dry_run: false } });
    expect(w.upstream.count("pay")).toBe(0);
    const real = await w.call("pay", { n: 1 });
    expect(meta(real)["replayed"]).toBe(false);
    expect(w.upstream.count("pay")).toBe(1);
  });

  it("pin: a native dry run forces the dry-run argument even when the agent sets it to false", async () => {
    const w = makeWorld([policy("pay", { dryRun: { arg: "validate_only", value: true } })]);
    await w.call("pay", { n: 1, validate_only: false, dry_run: true });
    expect(w.upstream.calls[0]!.args["validate_only"]).toBe(true);
    expect(w.core.store.list({}).length).toBe(0);
  });

  // HOLE X1 (low, a judgement call). Models often write camelCase. `dryRun: true` on a
  // tool that has no such argument is not the proxy's flag, so the call is SENT for real
  // with a stray argument. The agent asked for a preview and got a write.
  it("HOLE X1: dryRun: true (camelCase) on a tool without that argument is not sent as a real write", async () => {
    const w = makeWorld([policy("pay")]);
    await w.call("pay", { n: 1, dryRun: true });
    expect(w.upstream.count("pay")).toBe(0);
  });
});
