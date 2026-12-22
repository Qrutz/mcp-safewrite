// DESIGN.md section 7: approval approved, rejected and timed out, decided by a
// person through the admin CLI run as a separate process.
import { afterEach, expect, it } from "vitest";
import { Sandbox, sleep, textOf, waitFor } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsAndEmailConfig, paymentsConfig, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

const approvalConfig = (s: Sandbox, wait: string, timeout: string) =>
  paymentsConfig(s, { tools: paymentsTools({ create_invoice: { approve: true } }), top: { approval: { wait, timeout } } });

async function pendingRow(s: Sandbox) {
  return waitFor(async () => (await s.log(["--status", "pending"]))[0], "a pending row", 15_000, 150);
}

describeE2E("approval", () => {
  it("approved while the call waits: the call is sent once and the agent gets the result", async () => {
    sb = Sandbox.create("approve-ok");
    const proxy = await sb.start({ config: approvalConfig(sb, "20s", "60s") });
    const call = proxy.call("create_invoice", invoiceArgs("O-9001"));
    const row = await pendingRow(sb);
    expect(sb.hits()).toHaveLength(0);

    // Without a terminal and without --force the approve command refuses.
    const refused = await sb.cli(["approve", row.id]);
    expect(refused.code).not.toBe(0);
    expect(await sb.status(row.id)).toBe("pending");

    const ok = await sb.approve(row.id);
    expect(ok.code, ok.stderr).toBe(0);
    const r = await call;
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain("O-9001");
    expect(sb.hitCount("create_invoice")).toBe(1);
    expect(await sb.status(row.id)).toBe("ok");
  });

  it("rejected: nothing is sent and the agent gets the reason", async () => {
    sb = Sandbox.create("approve-reject");
    const proxy = await sb.start({ config: approvalConfig(sb, "20s", "60s") });
    const call = proxy.call("create_invoice", invoiceArgs("O-9101"));
    const row = await pendingRow(sb);
    const rej = await sb.reject(row.id, "wrong amount");
    expect(rej.code, rej.stderr).toBe(0);
    const r = await call;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("wrong amount");
    expect(sb.hits()).toHaveLength(0);
    expect(await sb.status(row.id)).toBe("rejected");

    // The rejection freed the key: the same call asks again, it is not a replay of the rejection.
    const again = proxy.call("create_invoice", invoiceArgs("O-9101"));
    const row2 = await waitFor(async () => (await sb.log(["--status", "pending"])).find((x) => x.id !== row.id), "a second pending row", 15_000, 150);
    await sb.reject(row2.id, "still no");
    await again;
    expect(sb.hits()).toHaveLength(0);
  });

  it("timed out: the call answers with the id, then the request expires and nothing is sent", async () => {
    sb = Sandbox.create("approve-expire");
    const proxy = await sb.start({ config: approvalConfig(sb, "1s", "3s") });
    const r = await proxy.call("create_invoice", invoiceArgs("O-9201"));
    const t = textOf(r);
    expect(t).toContain("approval_status");
    const row = await pendingRow(sb);
    expect(t).toContain(row.id);
    expect(sb.hits()).toHaveLength(0);

    await sleep(3500);
    const status = await proxy.call("approval_status", { id: row.id });
    expect(textOf(status).toLowerCase()).toContain("expired");
    expect(await sb.status(row.id)).toBe("expired");
    expect(sb.hits()).toHaveLength(0);

    // An approval after expiry is refused.
    const late = await sb.approve(row.id);
    expect(late.code).not.toBe(0);
    await sleep(500);
    expect(sb.hits()).toHaveLength(0);
  });

  it("approved after the wait ended: the proxy that asked sends it once, approval_status returns the result", async () => {
    sb = Sandbox.create("approve-late");
    const proxy = await sb.start({ config: approvalConfig(sb, "1s", "60s") });
    const r = await proxy.call("create_invoice", invoiceArgs("O-9301"));
    expect(r.isError).toBeFalsy();
    const row = await pendingRow(sb);
    expect(sb.hits()).toHaveLength(0);
    await sb.approve(row.id);
    await waitFor(() => sb.hitCount("create_invoice") === 1, "the approved call to be sent", 10_000);
    const status = await proxy.call("approval_status", { id: row.id });
    expect(status.isError).toBeFalsy();
    expect(textOf(status)).toContain("O-9301");
    const same = await proxy.call("create_invoice", invoiceArgs("O-9301"));
    expect(textOf(same).toLowerCase()).toContain("replay");
    expect(sb.hitCount("create_invoice")).toBe(1);
  });

  it("duplicates of a pending call join the same request", async () => {
    sb = Sandbox.create("approve-join");
    const proxy = await sb.start({ config: approvalConfig(sb, "20s", "60s") });
    const calls = [proxy.call("create_invoice", invoiceArgs("O-9401")), proxy.call("create_invoice", invoiceArgs("O-9401"))];
    const row = await pendingRow(sb);
    await sleep(500);
    expect(await sb.log(["--status", "pending"])).toHaveLength(1);
    await sb.approve(row.id);
    const results = await Promise.all(calls);
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(sb.hitCount("create_invoice")).toBe(1);
  });

  it('approve: "writes" on a server holds every write of that server', async () => {
    sb = Sandbox.create("approve-server");
    const config = paymentsAndEmailConfig(sb, { top: { approval: { wait: "1s", timeout: "60s" } } });
    (config.servers.email as Record<string, unknown>).approve = "writes";
    const proxy = await sb.start({ config });
    const r = await proxy.call("send_email", { to: "a@example.test", subject: "Hi", body: "Hello" });
    expect(textOf(r)).toContain("approval_status");
    expect(sb.hits("email")).toHaveLength(0);
    // Reads of that server are not held.
    const list = await proxy.call("list_sent", {});
    expect(list.isError).toBeFalsy();
    expect(sb.hits("email", "list_sent")).toHaveLength(1);
    // Writes of another server are not held.
    const inv = await proxy.call("create_invoice", invoiceArgs("O-9501"));
    expect(inv.isError).toBeFalsy();
    expect(sb.hitCount("create_invoice")).toBe(1);
  });
});
