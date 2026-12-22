// DESIGN.md section 5: dry run sends nothing by default, says what would go out,
// and a native dry run says the upstream saw the call.
import { afterEach, expect, it } from "vitest";
import { Sandbox, textOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsConfig, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

describeE2E("dry run", () => {
  it("the injected dry_run argument sends nothing and is not logged", async () => {
    sb = Sandbox.create("dry-injected");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const r = await proxy.call("create_invoice", { ...invoiceArgs("O-7001"), dry_run: true });
    expect(r.isError).toBeFalsy();
    const t = textOf(r);
    expect(t).toContain("create_invoice");
    expect(t).toContain("O-7001");
    expect(t).toMatch(/order_id/);
    expect(sb.hits()).toHaveLength(0);
    expect(await sb.log()).toHaveLength(0);

    // A dry run takes no key: the real call afterwards goes through.
    const real = await proxy.call("create_invoice", invoiceArgs("O-7001"));
    expect(real.isError).toBeFalsy();
    expect(textOf(real).toLowerCase()).not.toContain("replay");
    expect(sb.hitCount("create_invoice")).toBe(1);

    // And a dry run of the same call now says it would be a replay, still sending nothing.
    const again = await proxy.call("create_invoice", { ...invoiceArgs("O-7001"), dry_run: true });
    expect(textOf(again).toLowerCase()).toContain("replay");
    expect(sb.hitCount("create_invoice")).toBe(1);
  });

  it("preview_write sends nothing, also for a tool with no injected arguments", async () => {
    sb = Sandbox.create("dry-preview");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    // See passthrough.test.ts for preview_write as the very first call.
    await proxy.ready("create_invoice");
    const r = await proxy.call("preview_write", { tool: "create_invoice", arguments: invoiceArgs("O-7101") });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).toContain("O-7101");
    const oneOf = await proxy.call("preview_write", { tool: "adjust_balance", arguments: { customer: "cus_1", credit: 5 } });
    expect(oneOf.isError).toBeFalsy();
    expect(textOf(oneOf)).toContain("adjust_balance");
    expect(sb.hits()).toHaveLength(0);
    expect(await sb.log()).toHaveLength(0);
  });

  it("a native dry-run argument reaches the upstream in its own mode and says so", async () => {
    sb = Sandbox.create("dry-native-arg");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const r = await proxy.call("create_charge", { amount: 20, currency: "EUR", customer: "cus_1", dry_run: true });
    expect(r.isError).toBeFalsy();
    expect(textOf(r).toLowerCase()).toContain("upstream saw");
    const hits = sb.hits("payments", "create_charge");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.args.dry_run).toBe(true);
    expect(Object.keys(sb.data().charges)).toHaveLength(0);
    const log = await sb.log();
    expect(log.map((x) => x.status)).toEqual(["dry_run"]);
    expect(log[0].holdsKey).toBe(false);
  });

  it("a native dry-run tool is called instead of the write", async () => {
    sb = Sandbox.create("dry-native-tool");
    const proxy = await sb.start({
      config: paymentsConfig(sb, {
        tools: paymentsTools({
          create_invoice: { dryRun: { tool: "validate_invoice", args: { order_id: "$args.order_id", amount: "$args.amount", currency: "$args.currency" } } },
        }),
      }),
    });
    const r = await proxy.call("create_invoice", { ...invoiceArgs("O-7201"), dry_run: true });
    expect(r.isError).toBeFalsy();
    expect(textOf(r).toLowerCase()).toContain("upstream saw");
    expect(sb.hitCount("create_invoice")).toBe(0);
    expect(sb.hitCount("validate_invoice")).toBe(1);
    expect(sb.hits("payments", "validate_invoice")[0]!.args).toMatchObject({ order_id: "O-7201", amount: 100, currency: "EUR" });
  });

  it("a dry run of a read tool is refused", async () => {
    sb = Sandbox.create("dry-read");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const r = await proxy.call("preview_write", { tool: "get_invoice", arguments: { id: "inv_x" } });
    expect(r.isError).toBe(true);
    expect(sb.hits()).toHaveLength(0);
  });
});
