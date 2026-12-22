// DESIGN.md section 4, "The lost answer": the upstream got the call and no
// answer came back. The row is unknown and keeps its key.
import { afterEach, expect, it } from "vitest";
import { Sandbox, jsonOf, sleep, textOf, waitFor } from "../harness/index.js";
import { INVOICE_LOOKUP, describeE2E, invoiceArgs, paymentsConfig, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

async function unknownRow(s: Sandbox, tool = "create_invoice") {
  return waitFor(async () => (await s.log(["--tool", tool, "--status", "unknown"]))[0], `an unknown ${tool} row`, 20_000, 200);
}

const asResult = (e: unknown) => ({ isError: true, content: [{ type: "text", text: String(e) }] });

describeE2E("lost answer", () => {
  it("without a lookup: the retry is refused and not sent; resolve_write happened makes it a replay", async () => {
    sb = Sandbox.create("lost-nolookup");
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { timeout: "1500ms" } }) }) });
    sb.setFaults([{ tool: "create_invoice", mode: "hang", times: 1 }]);
    const first = await proxy.call("create_invoice", invoiceArgs("O-6001")).catch(asResult);
    expect(first.isError).toBe(true);
    const row = await unknownRow(sb);
    expect(Object.keys(sb.data().invoices)).toHaveLength(1); // the upstream did write

    const retry = await proxy.call("create_invoice", invoiceArgs("O-6001"));
    expect(retry.isError).toBe(true);
    expect(textOf(retry)).toContain(row.id);
    expect(textOf(retry)).toMatch(/resolve/i);
    expect(sb.hitCount("create_invoice")).toBe(1);

    const resolved = await proxy.call("resolve_write", { id: row.id, outcome: "happened" });
    expect(resolved.isError).toBeFalsy();
    expect(await sb.status(row.id)).toBe("ok");

    const again = await proxy.call("create_invoice", invoiceArgs("O-6001"));
    expect(again.isError).toBeFalsy();
    expect(textOf(again)).toContain("stored result");
    expect(sb.hitCount("create_invoice")).toBe(1);
  });

  it("without a lookup: resolve not-happened from the CLI frees the key and the retry is sent", async () => {
    sb = Sandbox.create("lost-cli");
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { timeout: "1500ms" } }) }) });
    sb.setFaults([{ tool: "create_invoice", mode: "drop", times: 1 }]);
    await proxy.call("create_invoice", invoiceArgs("O-6101")).catch(asResult);
    const row = await unknownRow(sb);
    expect(sb.hitCount("create_invoice")).toBe(1);

    const r = await sb.resolveWrite(row.id, "not-happened");
    expect(r.code, r.stderr).toBe(0);
    expect(await sb.status(row.id)).toBe("failed");

    const retry = await proxy.call("create_invoice", invoiceArgs("O-6101"));
    expect(retry.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(2);
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);
  });

  it("with a lookup that finds the write: the retry is answered from the lookup and not sent", async () => {
    sb = Sandbox.create("lost-found");
    const proxy = await sb.start({
      config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { timeout: "1500ms", lookup: INVOICE_LOOKUP } }) }),
    });
    sb.setFaults([{ tool: "create_invoice", mode: "hang", times: 1 }]);
    await proxy.call("create_invoice", invoiceArgs("O-6201")).catch(asResult);
    const row = await unknownRow(sb);

    const retry = await proxy.call("create_invoice", invoiceArgs("O-6201"));
    expect(retry.isError).toBeFalsy();
    expect(textOf(retry)).toContain("O-6201");
    expect(sb.hitCount("create_invoice")).toBe(1);
    expect(sb.hitCount("find_invoices")).toBeGreaterThanOrEqual(1);
    expect(await sb.status(row.id)).toBe("ok");
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);
  });

  it("with a lookup that finds nothing: not sent before the settle time, then the row fails, the key is freed and the call is sent", async () => {
    sb = Sandbox.create("lost-notfound");
    const proxy = await sb.start({
      config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { timeout: "1500ms", lookup: { ...INVOICE_LOOKUP, settle: "4s" } } }) }),
    });
    sb.setFaults([{ tool: "create_invoice", mode: "drop", times: 1 }]);
    const sentAt = Date.now();
    await proxy.call("create_invoice", invoiceArgs("O-6301")).catch(asResult);
    const row = await unknownRow(sb);

    // Inside the settle time the lookup's "not found" settles nothing.
    const early = await proxy.call("create_invoice", invoiceArgs("O-6301"));
    expect(early.isError).toBe(true);
    expect(textOf(early)).toContain("did not find it yet");
    expect(sb.hitCount("create_invoice")).toBe(1);
    expect(await sb.status(row.id)).toBe("unknown");

    // The settle time counts from when the proxy sent the call, which on a slow machine is
    // later than this test's own clock. Ask again until the settle time has passed.
    await sleep(Math.max(0, sentAt + 4_300 - Date.now()));
    let retry = await proxy.call("create_invoice", invoiceArgs("O-6301"));
    for (let i = 0; i < 20 && retry.isError && textOf(retry).includes("did not find it yet"); i++) {
      await sleep(500);
      retry = await proxy.call("create_invoice", invoiceArgs("O-6301"));
    }
    expect(retry.isError).toBeFalsy();
    expect(jsonOf(retry).order_id).toBe("O-6301");
    expect(sb.hitCount("create_invoice")).toBe(2);
    expect(sb.hitCount("find_invoices")).toBeGreaterThanOrEqual(1);
    expect(await sb.status(row.id)).toBe("failed");
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);
  });

  it("the upstream process dies mid-call: unknown, and the retry is refused and not sent", async () => {
    sb = Sandbox.create("lost-exit");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    sb.setFaults([{ tool: "create_invoice", mode: "exit", times: 1 }]);
    const first = await proxy.call("create_invoice", invoiceArgs("O-6401")).catch(asResult);
    expect(first.isError).toBe(true);
    const row = await unknownRow(sb);
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);

    const retry = await proxy.call("create_invoice", invoiceArgs("O-6401")).catch(asResult);
    expect(retry.isError).toBe(true);
    expect(textOf(retry)).toContain(row.id);
    expect(sb.hitCount("create_invoice")).toBe(1);
  });

  it("an unknown write cannot be undone until it is resolved", async () => {
    sb = Sandbox.create("lost-undo");
    const proxy = await sb.start({ config: paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { timeout: "1500ms" } }) }) });
    sb.setFaults([{ tool: "create_invoice", mode: "hang", times: 1 }]);
    await proxy.call("create_invoice", invoiceArgs("O-6501")).catch(asResult);
    const row = await unknownRow(sb);
    const undo = await proxy.call("undo_write", { id: row.id });
    expect(undo.isError).toBe(true);
    expect(sb.hitCount("void_invoice")).toBe(0);
  });
});
