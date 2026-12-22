// Checks the stub servers themselves, with no proxy in between, so a failure in
// the proxy tests is not a stub bug in disguise.
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { EMAIL_STUB, ERAS, PAYMENTS_STUB, Sandbox, jsonOf, sleep, startHttpStub, textOf, waitFor } from "../harness/index.js";

let sb: Sandbox;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
  await sb?.cleanup();
});

async function direct(stub: string, env: Record<string, string>, era: "legacy" | "modern" = "legacy") {
  const client = new Client(
    { name: "stub-check", version: "1" },
    { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
  );
  const transport = new StdioClientTransport({ command: process.execPath, args: [stub], env: { ...env, PATH: process.env.PATH ?? "" }, stderr: "pipe" });
  await client.connect(transport);
  clients.push(client);
  return { client, transport };
}

describe("payments stub", () => {
  for (const era of ERAS) {
    it(`lists tools and creates an invoice (${era})`, async () => {
      sb = Sandbox.create("stub");
      const { client } = await direct(PAYMENTS_STUB, sb.stubEnv("payments"), era);
      const tools = (await client.listTools()).tools;
      const names = tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["create_invoice", "get_invoice", "find_invoices", "list_invoices", "void_invoice", "validate_invoice", "create_charge", "refund_charge", "get_customer", "update_customer", "adjust_balance", "enable_reports"]));
      expect(tools.find((t) => t.name === "adjust_balance")!.inputSchema.oneOf).toBeDefined();
      expect(tools.find((t) => t.name === "get_invoice")!.annotations?.readOnlyHint).toBe(true);
      expect(tools.find((t) => t.name === "list_invoices")!.annotations).toBeUndefined();
      const r = await client.callTool({ name: "create_invoice", arguments: { order_id: "O-1", amount: 10, currency: "EUR" } });
      const inv = jsonOf(r as any);
      expect(inv.id).toMatch(/^inv_/);
      expect(sb.hits("payments", "create_invoice")).toHaveLength(1);
      expect(sb.data().invoices[inv.id].status).toBe("open");
    });
  }

  it("injects isError, JSON-RPC errors, fail-first and delays", async () => {
    sb = Sandbox.create("stub");
    const { client } = await direct(PAYMENTS_STUB, sb.stubEnv("payments"));
    sb.setFaults([
      { tool: "create_invoice", mode: "fail", times: 2 },
      { tool: "void_invoice", mode: "rpc_error" },
      { tool: "get_invoice", mode: "delay", ms: 300 },
    ]);
    const args = { order_id: "O-2", amount: 5, currency: "EUR" };
    expect((await client.callTool({ name: "create_invoice", arguments: args })).isError).toBe(true);
    expect((await client.callTool({ name: "create_invoice", arguments: args })).isError).toBe(true);
    const ok = await client.callTool({ name: "create_invoice", arguments: args });
    expect(ok.isError).toBeFalsy();
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);
    await expect(client.callTool({ name: "void_invoice", arguments: { id: "x" } })).rejects.toThrow(/injected/);
    const t0 = Date.now();
    await client.callTool({ name: "get_invoice", arguments: { id: jsonOf(ok as any).id } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(sb.hits("payments", "create_invoice").map((h) => h.fault ?? null)).toEqual(["fail", "fail", null]);
  });

  it("hang does the write and never answers; exit does the write and dies", async () => {
    sb = Sandbox.create("stub");
    const { client } = await direct(PAYMENTS_STUB, sb.stubEnv("payments"));
    sb.setFaults([{ tool: "create_invoice", mode: "hang", times: 1 }]);
    await expect(client.callTool({ name: "create_invoice", arguments: { order_id: "O-3", amount: 5, currency: "EUR" } }, { timeout: 500 })).rejects.toThrow();
    expect(Object.keys(sb.data().invoices)).toHaveLength(1);

    const second = await direct(PAYMENTS_STUB, sb.stubEnv("payments"));
    sb.setFaults([{ tool: "create_invoice", mode: "exit", times: 1 }]);
    await expect(second.client.callTool({ name: "create_invoice", arguments: { order_id: "O-4", amount: 5, currency: "EUR" } }, { timeout: 5000 })).rejects.toThrow();
    expect(Object.values(sb.data().invoices).map((i: any) => i.order_id).sort()).toEqual(["O-3", "O-4"]);
  });

  it("native dry_run on create_charge charges nothing", async () => {
    sb = Sandbox.create("stub");
    const { client } = await direct(PAYMENTS_STUB, sb.stubEnv("payments"));
    const r = await client.callTool({ name: "create_charge", arguments: { amount: 5, currency: "EUR", customer: "cus_1", dry_run: true } });
    expect(jsonOf(r as any).dry_run).toBe(true);
    expect(Object.keys(sb.data().charges ?? {})).toHaveLength(0);
  });

  for (const era of ERAS) {
    it(`enable_reports announces a tool list change (${era})`, async () => {
      sb = Sandbox.create("stub");
      let changed = 0;
      const client = new Client(
        { name: "stub-check", version: "1" },
        {
          versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
          listChanged: { tools: { onChanged: () => changed++ } },
        },
      );
      clients.push(client);
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [PAYMENTS_STUB], env: { ...sb.stubEnv("payments"), PATH: process.env.PATH ?? "" }, stderr: "pipe" }));
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("get_report");
      await client.callTool({ name: "enable_reports", arguments: {} });
      await waitFor(() => changed > 0, "list_changed", 5000);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("get_report");
    });
  }
});

describe("email stub", () => {
  it("sends into the outbox and has no delete", async () => {
    sb = Sandbox.create("stub");
    const { client } = await direct(EMAIL_STUB, sb.stubEnv("email"));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["send_email", "list_sent", "get_message"]));
    expect(names.some((n) => /delete|recall|unsend/.test(n))).toBe(false);
    const r = await client.callTool({ name: "send_email", arguments: { to: "a@example.test", subject: "Hi", body: "Hello" } });
    expect(jsonOf(r as any).id).toMatch(/^msg_/);
    expect(sb.data("email").outbox).toHaveLength(1);
    expect(sb.hits("email")).toHaveLength(1);
  });
});

describe("payments HTTP stub", () => {
  it("serves both eras, checks the header, and refuses with an OAuth challenge", async () => {
    sb = Sandbox.create("stub");
    const plain = await startHttpStub(sb, { STUB_REQUIRE_HEADER: "x-api-key: k-test" });
    for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
      const c = new Client({ name: "x", version: "1" }, { versionNegotiation: { mode } });
      clients.push(c);
      await c.connect(new StreamableHTTPClientTransport(new URL(plain.url), { requestInit: { headers: { "x-api-key": "k-test" } } }));
      const r = await c.callTool({ name: "create_invoice", arguments: { order_id: "H-1", amount: 1, currency: "EUR" } });
      expect(textOf(r as any)).toContain("H-1");
    }
    const noHeader = await fetch(plain.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(noHeader.status).toBe(401);
    plain.stop();

    const oauth = await startHttpStub(sb, { STUB_OAUTH: "1" });
    const res = await fetch(oauth.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer .*resource_metadata=/);
    oauth.stop();
    await sleep(50);
  });
});
