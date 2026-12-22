// DESIGN.md section 6: undo through a declared inverse, through prior-value
// restore, refusals, and undo twice.
import { afterEach, expect, it } from "vitest";
import { Sandbox, jsonOf, textOf, writeIdOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsAndEmailConfig, paymentsConfig } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

describeE2E("undo", () => {
  it("create then undo calls void_invoice with the invoice id, and frees the key", async () => {
    sb = Sandbox.create("undo-inverse");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const created = await proxy.call("create_invoice", invoiceArgs("O-8001"));
    const inv = jsonOf(created);
    const id = writeIdOf(created)!;
    expect(id).toBeTruthy();
    expect(textOf(created).toLowerCase()).toContain("undo");

    // undo_write with dry_run shows the inverse call and sends nothing.
    const preview = await proxy.call("undo_write", { id, dry_run: true });
    expect(preview.isError).toBeFalsy();
    expect(textOf(preview)).toContain("void_invoice");
    expect(textOf(preview)).toContain(inv.id);
    expect(sb.hitCount("void_invoice")).toBe(0);

    const undo = await proxy.call("undo_write", { id });
    expect(undo.isError).toBeFalsy();
    const voids = sb.hits("payments", "void_invoice");
    expect(voids).toHaveLength(1);
    expect(voids[0]!.args).toEqual({ id: inv.id });
    expect(sb.data().invoices[inv.id].status).toBe("void");
    const rec = await sb.record(id);
    expect(rec.undoneBy).toMatch(/^w_/);

    // The undone write freed its key: the same order can be invoiced again.
    const again = await proxy.call("create_invoice", invoiceArgs("O-8001"));
    expect(again.isError).toBeFalsy();
    expect(jsonOf(again).id).not.toBe(inv.id);
    expect(sb.hitCount("create_invoice")).toBe(2);
  });

  it("undo twice is refused and names the first undo; an undo cannot be undone", async () => {
    sb = Sandbox.create("undo-twice");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const id = writeIdOf(await proxy.call("create_invoice", invoiceArgs("O-8101")))!;
    const first = await proxy.call("undo_write", { id });
    expect(first.isError).toBeFalsy();
    const undoId = (await sb.record(id)).undoneBy as string;
    const second = await proxy.call("undo_write", { id });
    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain(undoId);
    expect(sb.hitCount("void_invoice")).toBe(1);

    const undoOfUndo = await proxy.call("undo_write", { id: undoId });
    expect(undoOfUndo.isError).toBe(true);
    expect(sb.hits().filter((h) => h.tool !== "create_invoice" && h.tool !== "void_invoice")).toHaveLength(0);
    expect(sb.hitCount("void_invoice")).toBe(1);
  });

  it("two undos at the same moment run the inverse once", async () => {
    sb = Sandbox.create("undo-concurrent");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const id = writeIdOf(await proxy.call("create_invoice", invoiceArgs("O-8151")))!;
    sb.setFaults([{ tool: "void_invoice", mode: "delay", ms: 1000 }]);
    await Promise.all([proxy.call("undo_write", { id }), proxy.call("undo_write", { id })]);
    expect(sb.hitCount("void_invoice")).toBe(1);
  });

  it("update_customer then undo puts the old email back", async () => {
    sb = Sandbox.create("undo-restore");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const r = await proxy.call("update_customer", { id: "cus_1", email: "new@example.test" });
    expect(r.isError).toBeFalsy();
    expect(sb.data().customers.cus_1.email).toBe("new@example.test");
    const id = writeIdOf(r)!;
    const undo = await proxy.call("undo_write", { id });
    expect(undo.isError, textOf(undo)).toBeFalsy();
    expect(sb.data().customers.cus_1.email).toBe("old@example.test");
    expect(sb.data().customers.cus_1.name).toBe("Ada Example");
    const writes = sb.hits("payments", "update_customer");
    expect(writes).toHaveLength(2);
    expect(writes[1]!.args).toMatchObject({ id: "cus_1", email: "old@example.test" });
  });

  it("restore is refused when the value changed since, and nothing is written", async () => {
    sb = Sandbox.create("undo-restore-changed");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const id = writeIdOf(await proxy.call("update_customer", { id: "cus_1", email: "new@example.test" }))!;
    // Someone else changes the customer, outside the proxy.
    const data = sb.data();
    data.customers.cus_1.email = "third@example.test";
    const { writeFileSync } = await import("node:fs");
    writeFileSync(sb.path("payments.json"), JSON.stringify(data));

    const undo = await proxy.call("undo_write", { id });
    expect(undo.isError).toBe(true);
    expect(textOf(undo).toLowerCase()).toMatch(/changed|differs/);
    expect(sb.hitCount("update_customer")).toBe(1);
    expect(sb.data().customers.cus_1.email).toBe("third@example.test");
  });

  it("undo of send_email is refused and lists what stays", async () => {
    sb = Sandbox.create("undo-email");
    const proxy = await sb.start({ config: paymentsAndEmailConfig(sb) });
    const sent = await proxy.call("send_email", { to: "customer@example.test", subject: "Your invoice", body: "Attached." });
    expect(sent.isError).toBeFalsy();
    const id = writeIdOf(sent)!;
    const undo = await proxy.call("undo_write", { id });
    expect(undo.isError).toBe(true);
    const t = textOf(undo);
    expect(t).toContain("send_email");
    expect(t).toContain("customer@example.test");
    expect(t).toContain("cannot be recalled");
    expect(sb.hits("email")).toHaveLength(1);
    expect(sb.data("email").outbox).toHaveLength(1);
  });

  it("undo of a tool with nothing declared is refused", async () => {
    sb = Sandbox.create("undo-none");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const r = await proxy.call("adjust_balance", { customer: "cus_1", credit: 5 });
    expect(r.isError).toBeFalsy();
    const undo = await proxy.call("undo_write", { id: writeIdOf(r)! });
    expect(undo.isError).toBe(true);
    expect(sb.hitCount("adjust_balance")).toBe(1);
  });

  it("a failed undo leaves the original as it was and can be tried again", async () => {
    sb = Sandbox.create("undo-failed");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const created = await proxy.call("create_invoice", invoiceArgs("O-8201"));
    const id = writeIdOf(created)!;
    sb.setFaults([{ tool: "void_invoice", mode: "is_error", times: 1 }]);
    const failed = await proxy.call("undo_write", { id });
    expect(failed.isError).toBe(true);
    expect((await sb.record(id)).status).toBe("ok");
    expect((await sb.record(id)).undoneBy).toBeNull();
    const ok = await proxy.call("undo_write", { id });
    expect(ok.isError).toBeFalsy();
    expect(sb.hitCount("void_invoice")).toBe(2);
    expect(sb.data().invoices[jsonOf(created).id].status).toBe("void");
  });
});
