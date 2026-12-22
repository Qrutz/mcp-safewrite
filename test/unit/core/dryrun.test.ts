import { describe, expect, it } from "vitest";
import { makeWorld, meta, ok, policy, text } from "./helpers.js";

describe("dry run", () => {
  it("sends nothing, logs nothing, and reports the call, the key and what a real call would do", async () => {
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } } }), policy("void_invoice")]);
    const r = await w.call("create_invoice", { order_id: "O-1", amount: 5, dry_run: true });
    expect(w.upstream.count("create_invoice")).toBe(0);
    expect(w.core.store.list({ includeDryRuns: true })).toHaveLength(0);
    expect(r.isError).toBeUndefined();
    const t = text(r);
    expect(t).toContain("Dry run. Nothing was sent and nothing was logged.");
    expect(t).toContain('tool create_invoice on server stub with arguments {"order_id":"O-1","amount":5}');
    expect(t).toContain('create_invoice runs once per order_id "O-1"');
    expect(t).toContain("If you make this call for real, it will be sent to stub.");
    expect(t).toContain("The real call could be undone through the tool void_invoice.");
    expect(meta(r)).toMatchObject({
      dryRun: true,
      sent: false,
      native: false,
      realCallWould: "send",
      needsApproval: false,
      undoAvailable: true,
      key: { source: "unique" },
      call: { server: "stub", tool: "create_invoice", arguments: { order_id: "O-1", amount: 5 } },
    });
  });
  it("takes no key: the real call after it is sent", async () => {
    const w = makeWorld([policy("pay")]);
    await w.call("pay", { amount: 1, idempotency_key: "k", dry_run: true });
    const real = await w.call("pay", { amount: 1, idempotency_key: "k" });
    expect(meta(real)).toMatchObject({ replayed: false, status: "ok" });
    expect(w.upstream.count("pay")).toBe(1);
  });
  it("is never answered from a key, and says when the real call would be a replay", async () => {
    const w = makeWorld([policy("pay")]);
    const first = await w.call("pay", { amount: 1, idempotency_key: "k" });
    const dry = await w.call("pay", { amount: 1, idempotency_key: "k", dry_run: true });
    expect(meta(dry)).toMatchObject({ dryRun: true, realCallWould: "replay", ofWrite: meta(first)["id"] });
    expect(text(dry)).toContain(`answered with the stored result of write ${String(meta(first)["id"])}`);
    expect(meta(dry)["replayed"]).toBeUndefined();
    expect(w.upstream.count("pay")).toBe(1);
    expect(w.core.store.get(String(meta(first)["id"]))?.replays).toBe(0);
  });
  it("says when the real call would be refused, would wait for approval, or would meet a lost answer", async () => {
    const w = makeWorld([policy("pay"), policy("wire", { approve: true }), policy("post", { undo: false })]);
    await w.call("pay", { amount: 1, idempotency_key: "k" });
    const refused = await w.call("pay", { amount: 2, idempotency_key: "k", dry_run: true });
    expect(meta(refused)["realCallWould"]).toBe("refuse");
    expect(text(refused)).toContain("If you make this call for real, it will be refused");
    const approval = await w.call("wire", { amount: 2, dry_run: true });
    expect(meta(approval)).toMatchObject({ realCallWould: "wait_for_approval", needsApproval: true });
    w.upstream.next("post", { fail: "no_answer" });
    await w.call("post", { body: "x" });
    const lost = await w.call("post", { body: "x", dry_run: "true" });
    expect(meta(lost)["realCallWould"]).toBe("refuse");
    expect(text(lost)).toContain("Settle it with resolve_write first");
    expect(text(lost)).toContain("post is declared as not undoable.");
    expect(w.upstream.count("post")).toBe(1);
    expect(w.upstream.count("wire")).toBe(0);
  });
  it("native by argument: the upstream is called in that mode, it is logged as dry_run and takes no key", async () => {
    const w = makeWorld([policy("deploy", { dryRun: { arg: "validate_only", value: true } })]);
    w.upstream.on("deploy", (a) => ok({ wouldDeploy: a["validate_only"] === true }));
    const r = await w.call("deploy", { app: "web", dry_run: true, idempotency_key: "d1" });
    expect(w.upstream.calls[0]?.args).toEqual({ app: "web", validate_only: true });
    expect(r.content[0]?.["text"]).toBe('{"wouldDeploy":true}');
    expect(text(r)).toContain("The upstream tool's own dry-run mode was used with validate_only set to true; the upstream saw this call.");
    const id = String(meta(r)["id"]);
    expect(meta(r)).toMatchObject({ dryRun: true, native: true, upstreamSawCall: true, status: "dry_run" });
    expect(w.core.store.get(id)).toMatchObject({ status: "dry_run", key: null, holdsKey: false });
    expect(w.core.store.list()).toHaveLength(0);
    expect(w.core.store.list({ includeDryRuns: true })).toHaveLength(1);
    const real = await w.call("deploy", { app: "web", idempotency_key: "d1" });
    expect(meta(real)["replayed"]).toBe(false);
    expect(w.upstream.calls[1]?.args).toEqual({ app: "web" });
    const undo = await w.core.undo({ id });
    expect(text(undo)).toContain("was a dry run");
  });
  it("native by a separate tool", async () => {
    const w = makeWorld([policy("create_invoice", { dryRun: { tool: "validate_invoice", args: { order: "$args.order_id" } } }), policy("validate_invoice", { kind: "read" })]);
    const r = await w.call("create_invoice", { order_id: "O-1", dry_run: true });
    expect(w.upstream.count("create_invoice")).toBe(0);
    expect(w.upstream.calls[0]).toMatchObject({ tool: "validate_invoice", args: { order: "O-1" } });
    expect(text(r)).toContain("through the tool validate_invoice; the upstream saw this call");
  });
  it("uses the upstream's own dry_run argument when the schema has one and nothing else is configured", async () => {
    const w = makeWorld([policy("apply", { upstreamHasDryRun: true })]);
    const r = await w.call("apply", { plan: "p", dry_run: true });
    expect(w.upstream.calls[0]?.args).toEqual({ plan: "p", dry_run: true });
    expect(text(r)).toContain("own dry-run mode was used with dry_run set to true");
    expect(w.core.store.list({ includeDryRuns: true })[0]?.status).toBe("dry_run");
    await w.call("apply", { plan: "p", dry_run: false });
    expect(w.upstream.calls[1]?.args).toEqual({ plan: "p", dry_run: false });
    expect(w.core.store.list()).toHaveLength(1);
  });
  it("preview_write previews by the name the agent sees, and refuses a read", async () => {
    const w = makeWorld([policy("pay"), policy("get_x", { kind: "read" })]);
    const r = await w.own("preview_write", { tool: "pay", arguments: { amount: 3 } });
    expect(meta(r)).toMatchObject({ dryRun: true, sent: false, realCallWould: "send" });
    expect(w.upstream.count("pay")).toBe(0);
    expect((await w.own("preview_write", { tool: "get_x" })).isError).toBe(true);
    expect(text(await w.own("preview_write", { tool: "nope" }))).toContain('No tool named "nope"');
    expect((await w.own("preview_write", { tool: "pay", arguments: "x" })).isError).toBe(true);
  });
});
