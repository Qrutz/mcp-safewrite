// Reads, zero-config mode, tool list changes, name collisions, recent_writes,
// and what reaches the SQLite file.
import { afterEach, expect, it } from "vitest";
import { PAYMENTS_STUB, Sandbox, jsonOf, sleep, textOf, waitFor, writeIdOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsAndEmailConfig, paymentsConfig } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

describeE2E("pass-through and log", () => {
  it("reads pass through unchanged and are not logged", async () => {
    sb = Sandbox.create("reads");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const inv = jsonOf(await proxy.call("create_invoice", invoiceArgs("O-11001")));
    const before = await sb.log();

    const got = await proxy.call("get_invoice", { id: inv.id });
    expect(got.isError).toBeFalsy();
    expect(got.content).toEqual([{ type: "text", text: JSON.stringify(sb.data().invoices[inv.id]) }]);
    const listed = await proxy.call("list_invoices", {});
    expect(listed.content).toHaveLength(1);
    await proxy.call("get_invoice", { id: inv.id });
    // A read is never answered from memory: every call reaches the upstream.
    expect(sb.hitCount("get_invoice")).toBe(2);
    expect(sb.hitCount("list_invoices")).toBe(1);
    // A read error passes through as is.
    const missing = await proxy.call("get_invoice", { id: "inv_nope" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe("No invoice inv_nope");

    const after = await sb.log();
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after.some((r) => r.tool === "get_invoice" || r.tool === "list_invoices")).toBe(false);
  });

  it("the proxy's own tools work as the very first call after start", async () => {
    sb = Sandbox.create("first-call");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    // No tools/list first: an agent may call a tool it knows from an earlier session.
    const r = await proxy.call("preview_write", { tool: "create_invoice", arguments: invoiceArgs("O-10901") });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).toContain("O-10901");
    expect(sb.hits()).toHaveLength(0);
  });

  it("zero-config mode gives the log and the identical-call rule", async () => {
    sb = Sandbox.create("zero-config");
    const proxy = await sb.start({ args: ["--", process.execPath, PAYMENTS_STUB], env: sb.stubEnv("payments") });
    const a = await proxy.call("create_invoice", invoiceArgs("O-11101"));
    expect(a.isError, textOf(a)).toBeFalsy();
    const b = await proxy.call("create_invoice", invoiceArgs("O-11101"));
    expect(jsonOf(b).id).toBe(jsonOf(a).id);
    expect(textOf(b).toLowerCase()).toContain("replay");
    expect(sb.hitCount("create_invoice")).toBe(1);
    // Different arguments are a different call.
    await proxy.call("create_invoice", invoiceArgs("O-11102"));
    expect(sb.hitCount("create_invoice")).toBe(2);

    // A tool marked read-only is a read: not logged, never replayed.
    await proxy.call("get_invoice", { id: jsonOf(a).id });
    await proxy.call("get_invoice", { id: jsonOf(a).id });
    expect(sb.hitCount("get_invoice")).toBe(2);
    // An unannotated tool with a read-looking name is not answered from memory.
    await proxy.call("list_invoices", {});
    await proxy.call("list_invoices", {});
    expect(sb.hitCount("list_invoices")).toBe(2);

    const log = await sb.log();
    expect(log.filter((r) => r.tool === "create_invoice")).toHaveLength(2);
    expect(log.some((r) => r.tool === "get_invoice")).toBe(false);
  });

  it("a tool list change upstream reaches the client", async () => {
    sb = Sandbox.create("list-changed");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    expect((await proxy.listTools()).map((t) => t.name)).not.toContain("get_report");
    // The proxy may announce its own list once at startup, when the upstream
    // tools arrive. Count only what comes after the change upstream.
    await sleep(1000);
    const before = proxy.toolListChanges;
    const r = await proxy.call("enable_reports", {});
    expect(r.isError).toBeFalsy();
    await waitFor(() => proxy.toolListChanges > before, "notifications/tools/list_changed from the proxy", 10_000);
    const names = (await proxy.listTools()).map((t) => t.name);
    expect(names).toContain("get_report");
    const report = await proxy.call("get_report", {});
    expect(report.isError).toBeFalsy();
    expect(sb.hitCount("get_report")).toBe(1);
  });

  it("two servers with the same tool names: each is exposed as <server>_<tool>", async () => {
    sb = Sandbox.create("collision");
    const config = {
      servers: {
        shop_a: sb.payments({ reads: ["get_*", "list_*", "find_*"] }),
        shop_b: sb.payments({ reads: ["get_*", "list_*", "find_*"] }, { STUB_STATE: sb.path("b.json"), STUB_HITS: sb.path("b.hits") }),
        email: sb.email(),
      },
    };
    const proxy = await sb.start({ config });
    const names = (await proxy.listTools()).map((t) => t.name);
    expect(names).toContain("shop_a_create_invoice");
    expect(names).toContain("shop_b_create_invoice");
    expect(names).not.toContain("create_invoice");
    // Tools that do not collide keep their names.
    expect(names).toContain("send_email");

    const r = await proxy.call("shop_b_create_invoice", invoiceArgs("O-11201"));
    expect(r.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(0);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(sb.path("b.hits"), "utf8").trim().split("\n")).toHaveLength(1);
    const log = await sb.log();
    expect(log[0].server).toBe("shop_b");
    expect(log[0].tool).toBe("create_invoice");
  });

  it("recent_writes lists what happened", async () => {
    sb = Sandbox.create("recent");
    const proxy = await sb.start({ config: paymentsAndEmailConfig(sb) });
    const inv = await proxy.call("create_invoice", invoiceArgs("O-11301"));
    const invId = writeIdOf(inv)!;
    await proxy.call("undo_write", { id: invId });
    const mail = await proxy.call("send_email", { to: "x@example.test", subject: "S", body: "B" });
    const mailId = writeIdOf(mail)!;
    sb.setFaults([{ tool: "update_customer", mode: "is_error", times: 1 }]);
    const failed = await proxy.call("update_customer", { id: "cus_2", name: "Changed" });
    const failedId = writeIdOf(failed);
    await proxy.call("get_invoice", { id: jsonOf(inv).id });

    const r = await proxy.call("recent_writes", {});
    expect(r.isError).toBeFalsy();
    const t = textOf(r);
    for (const id of [invId, mailId]) expect(t).toContain(id);
    if (failedId) expect(t).toContain(failedId);
    expect(t).toContain("create_invoice");
    expect(t).toContain("send_email");
    expect(t).toContain("void_invoice");
    expect(t).not.toContain("get_invoice");
    expect(t.toLowerCase()).toMatch(/undone|undo/);
    expect(t.toLowerCase()).toContain("failed");
  });

  it("a replay of a result with nothing secret in it is whole and does not say values were removed", async () => {
    sb = Sandbox.create("replay-whole");
    const proxy = await sb.start({ config: paymentsConfig(sb) });
    const first = await proxy.call("create_invoice", invoiceArgs("O-11401"));
    const rec = await sb.record(writeIdOf(first)!);
    expect(rec.result.content[0]).toEqual(first.content![0]);
    expect(rec.resultPartial).toBe(false);
    const replay = await proxy.call("create_invoice", invoiceArgs("O-11401"));
    expect(textOf(replay)).not.toMatch(/not the whole result|were removed/);
  });

  it("secrets passed as arguments do not reach the SQLite files", async () => {
    sb = Sandbox.create("secrets");
    const proxy = await sb.start({ config: paymentsAndEmailConfig(sb) });
    const CARD_TOKEN = "tok_SECRETCARDTOKEN9f8e7d6c";
    const PASSWORD = "pw-Hunter2-unique-87341";
    const CARD_NUMBER = "4242424242424242";
    const BEARER = "Bearer abcDEF0123456789abcDEF0123456789xyz";
    const charge = await proxy.call("create_charge", { amount: 50, currency: "EUR", customer: "cus_1", card_token: CARD_TOKEN });
    expect(charge.isError, textOf(charge)).toBeFalsy();
    const mb = await proxy.call("connect_mailbox", { address: "billing@example.test", password: PASSWORD });
    expect(mb.isError, textOf(mb)).toBeFalsy();
    await proxy.call("send_email", { to: "y@example.test", subject: "card", body: `Card ${CARD_NUMBER}, auth ${BEARER}` });
    // Repeats and a dry run go through the same paths.
    await proxy.call("create_charge", { amount: 50, currency: "EUR", customer: "cus_1", card_token: CARD_TOKEN });
    await proxy.call("create_charge", { amount: 50, currency: "EUR", customer: "cus_1", card_token: CARD_TOKEN, dry_run: true });

    // The upstream got the real values.
    expect(sb.hits("payments", "create_charge")[0]!.args.card_token).toBe(CARD_TOKEN);
    expect(sb.hits("email", "connect_mailbox")[0]!.args.password).toBe(PASSWORD);

    const check = () => {
      const bytes = sb.stateBytes();
      expect(bytes.length).toBeGreaterThan(0);
      for (const secret of [CARD_TOKEN, PASSWORD, CARD_NUMBER, "abcDEF0123456789abcDEF0123456789xyz"]) {
        expect(bytes.includes(Buffer.from(secret)), `${secret} found in the state files`).toBe(false);
        expect(bytes.includes(Buffer.from(secret, "utf16le")), `${secret} (utf16) found in the state files`).toBe(false);
      }
    };
    check();
    await proxy.close();
    await sleep(300);
    check();
  });
});
