// DESIGN.md section 4: replay, mismatch refusal, declared uniqueness, failed
// calls free their key, and concurrent duplicates in one proxy and in two.
import { afterEach, expect, it } from "vitest";
import { Sandbox, jsonOf, textOf, writeIdOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsConfig, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

describeE2E("repeat safety", () => {
  it("replays a call with the same idempotency_key and does not send it again", async () => {
    sb = Sandbox.create("replay");
    // No unique rule here, so the caller key is what decides.
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { unique: undefined } }), top: { dedupeWindow: 0 } }) });
    const args = { ...invoiceArgs("O-2001"), idempotency_key: "key-abc" };
    const a = await proxy.call("create_invoice", args);
    const b = await proxy.call("create_invoice", args);
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(jsonOf(b).id).toBe(jsonOf(a).id);
    expect(textOf(b)).toContain("stored result");
    expect(writeIdOf(b)).toBe(writeIdOf(a));
    expect(sb.hitCount("create_invoice")).toBe(1);
    // The key is stripped before the call goes out.
    expect(sb.hits("payments", "create_invoice")[0]!.args).not.toHaveProperty("idempotency_key");
    expect(sb.hits("payments", "create_invoice")[0]!.args).not.toHaveProperty("dry_run");

    // Another key is another call.
    const c = await proxy.call("create_invoice", { ...invoiceArgs("O-2001"), idempotency_key: "key-def" });
    expect(c.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(2);
  });

  it("refuses the same key with different arguments and sends nothing", async () => {
    sb = Sandbox.create("mismatch");
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { unique: undefined } }) }) });
    await proxy.call("create_invoice", { ...invoiceArgs("O-2101", 100), idempotency_key: "k1" });
    const r = await proxy.call("create_invoice", { ...invoiceArgs("O-2101", 250), idempotency_key: "k1" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/k1|key/i);
    expect(sb.hitCount("create_invoice")).toBe(1);
  });

  it("runs once per declared order_id: same order is a replay, other order goes, other amount is refused", async () => {
    sb = Sandbox.create("unique");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const a = await proxy.call("create_invoice", invoiceArgs("O-1001", 100));
    const b = await proxy.call("create_invoice", invoiceArgs("O-1001", 100));
    expect(jsonOf(b).id).toBe(jsonOf(a).id);
    expect(sb.hitCount("create_invoice")).toBe(1);

    const other = await proxy.call("create_invoice", invoiceArgs("O-1002", 100));
    expect(other.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(2);

    const changed = await proxy.call("create_invoice", invoiceArgs("O-1001", 999));
    expect(changed.isError).toBe(true);
    const t = textOf(changed);
    expect(t).toContain("order_id");
    expect(t).toContain("O-1001");
    expect(t).toContain(writeIdOf(a)!);
    expect(sb.hitCount("create_invoice")).toBe(2);

    // A number and its text are the same order: the second never reaches the
    // upstream (a replay or a refusal, the design does not fix which).
    const asNumber = await proxy.call("create_invoice", { order_id: 1001, amount: 5, currency: "EUR" });
    expect(asNumber.isError).toBeFalsy();
    await proxy.call("create_invoice", { order_id: "1001", amount: 5, currency: "EUR" });
    expect(sb.hitCount("create_invoice")).toBe(3);
  });

  it("frees the key when the upstream answers isError", async () => {
    sb = Sandbox.create("freed-iserror");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    sb.setFaults([{ tool: "create_invoice", mode: "is_error", times: 1 }]);
    const a = await proxy.call("create_invoice", invoiceArgs("O-3001"));
    expect(a.isError).toBe(true);
    const b = await proxy.call("create_invoice", invoiceArgs("O-3001"));
    expect(b.isError).toBeFalsy();
    expect(textOf(b)).not.toContain("stored result");
    expect(sb.hitCount("create_invoice")).toBe(2);
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);
  });

  it("frees the key when the upstream answers with a JSON-RPC error", async () => {
    sb = Sandbox.create("freed-rpc");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    sb.setFaults([{ tool: "create_invoice", mode: "rpc_error", times: 2 }]);
    const a = await proxy.call("create_invoice", invoiceArgs("O-3101")).catch((e) => ({ isError: true, content: [{ type: "text", text: String(e) }] }));
    expect(a.isError).toBe(true);
    const b = await proxy.call("create_invoice", invoiceArgs("O-3101")).catch((e) => ({ isError: true, content: [{ type: "text", text: String(e) }] }));
    expect(b.isError).toBe(true);
    const c = await proxy.call("create_invoice", invoiceArgs("O-3101"));
    expect(c.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(3);
    const log = await sb.log(["--tool", "create_invoice"]);
    expect(log.filter((r) => r.status === "failed")).toHaveLength(2);
    expect(log.filter((r) => r.status === "ok")).toHaveLength(1);
  });

  it("eight identical calls at once reach the upstream once", async () => {
    sb = Sandbox.create("concurrent");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    sb.setFaults([{ tool: "create_invoice", mode: "delay", ms: 1500 }]);
    const results = await Promise.all(Array.from({ length: 8 }, () => proxy.call("create_invoice", invoiceArgs("O-4001"))));
    expect(sb.hitCount("create_invoice")).toBe(1);
    const ids = new Set(results.map((r) => jsonOf(r).id));
    expect(ids.size).toBe(1);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(results.filter((r) => textOf(r).includes("stored result"))).toHaveLength(7);
  });

  it("eight identical calls with no rule at all (identical-call rule) reach the upstream once", async () => {
    sb = Sandbox.create("concurrent-auto");
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: {} }) });
    sb.setFaults([{ tool: "create_charge", mode: "delay", ms: 1500 }]);
    const args = { amount: 12, currency: "EUR", customer: "cus_1" };
    const results = await Promise.all(Array.from({ length: 8 }, () => proxy.call("create_charge", args)));
    expect(sb.hitCount("create_charge")).toBe(1);
    expect(new Set(results.map((r) => jsonOf(r).id)).size).toBe(1);
  });

  it("two proxies on one state dir, one call each at the same moment: one upstream call", async () => {
    sb = Sandbox.create("two-proxies");
    const config = paymentsConfig(sb);
    const [p1, p2] = await Promise.all([sb.start({ config, name: "p1" }), sb.start({ config, name: "p2" })]);
    sb.setFaults([{ tool: "create_invoice", mode: "delay", ms: 1500 }]);
    const [a, b] = await Promise.all([p1.call("create_invoice", invoiceArgs("O-5001")), p2.call("create_invoice", invoiceArgs("O-5001"))]);
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(1);
    expect(jsonOf(a).id).toBe(jsonOf(b).id);
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);
  });

  it("four proxies started at the same moment on a fresh state dir all start", async () => {
    // Two MCP clients launched together on first use (for example two editor
    // windows) open the same new SQLite file at once.
    for (let round = 0; round < 3; round++) {
      sb = Sandbox.create(`fresh-${round}`);
      const config = paymentsConfig(sb);
      const started = await Promise.allSettled([1, 2, 3, 4].map((n) => sb.start({ config, name: `p${n}` })));
      const failed = started.filter((s) => s.status === "rejected").map((s) => String((s as PromiseRejectedResult).reason).split("\n").slice(0, 3).join(" "));
      expect(failed, failed.join("\n")).toEqual([]);
      await sb.cleanup();
    }
  });

  it("two proxies with a caller key and no other rule: one upstream call", async () => {
    sb = Sandbox.create("two-proxies-key");
    const config = paymentsConfig(sb, { tools: {}, top: { dedupeWindow: 0 } });
    const [p1, p2] = await Promise.all([sb.start({ config, name: "p1" }), sb.start({ config, name: "p2" })]);
    sb.setFaults([{ tool: "create_charge", mode: "delay", ms: 1500 }]);
    const args = { amount: 7, currency: "EUR", customer: "cus_2", idempotency_key: "charge-1" };
    const [a, b] = await Promise.all([p1.call("create_charge", args), p2.call("create_charge", args)]);
    expect(sb.hitCount("create_charge")).toBe(1);
    expect(jsonOf(a).id).toBe(jsonOf(b).id);
  });

  it("two config files are two projects: each one's call is sent, and each proxy lists only its own writes", async () => {
    sb = Sandbox.create("two-projects");
    // The same server name and the same state dir, from two config files.
    const one = paymentsConfig(sb, { tools: {}, top: { dedupeWindow: "10m" } });
    const two = paymentsConfig(sb, { tools: {}, top: { dedupeWindow: "10m", retention: "29d" } });
    const p1 = await sb.start({ config: one, name: "p1" });
    const p2 = await sb.start({ config: two, name: "p2" });
    const args = { amount: 7, currency: "EUR", customer: "cus_2", idempotency_key: "charge-1" };
    const a = await p1.call("create_charge", args);
    const b = await p2.call("create_charge", args);
    expect(sb.hitCount("create_charge")).toBe(2);
    expect(textOf(b)).not.toContain("stored result");
    const idA = writeIdOf(a)!;
    const idB = writeIdOf(b)!;
    const listed = textOf(await p2.call("recent_writes", {}));
    expect(listed).toContain(idB);
    expect(listed).not.toContain(idA);
    expect((await p2.call("undo_write", { id: idA })).isError).toBe(true);
    // The person's view has both, with the scope of each.
    const log = await sb.cli(["log", idA]);
    expect(log.stdout).toMatch(/scope\s+payments \(config .*config-1\.json\)/);
    expect(await sb.log()).toHaveLength(2);
  });

  it("two config files that give the server the same scope share keys", async () => {
    sb = Sandbox.create("shared-scope");
    const one = paymentsConfig(sb, { tools: {}, server: { scope: "shop" } });
    const two = paymentsConfig(sb, { tools: {}, server: { scope: "shop" }, top: { retention: "29d" } });
    const p1 = await sb.start({ config: one, name: "p1" });
    const p2 = await sb.start({ config: two, name: "p2" });
    const args = { amount: 7, currency: "EUR", customer: "cus_2", idempotency_key: "charge-1" };
    await p1.call("create_charge", args);
    const b = await p2.call("create_charge", args);
    expect(sb.hitCount("create_charge")).toBe(1);
    expect(textOf(b)).toContain("stored result");
  });

  it("an upstream idempotency_key is used as the key and still forwarded", async () => {
    sb = Sandbox.create("native-key");
    const proxy = await sb.start({ config: paymentsConfig(sb, { top: { dedupeWindow: 0 } }) });
    const charge = jsonOf(await proxy.call("create_charge", { amount: 9, currency: "EUR", customer: "cus_1" }));
    const args = { charge_id: charge.id, idempotency_key: "refund-1" };
    const a = await proxy.call("refund_charge", args);
    const b = await proxy.call("refund_charge", args);
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(sb.hitCount("refund_charge")).toBe(1);
    expect(sb.hits("payments", "refund_charge")[0]!.args.idempotency_key).toBe("refund-1");
  });
});
