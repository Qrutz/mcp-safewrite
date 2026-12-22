// The smallest proof that the proxy runs: tools are listed with the injected
// arguments, a write goes through once, and the same call again is a replay.
// Runs in both protocol eras.
import { afterEach, expect, it } from "vitest";
import { ERAS, Sandbox, jsonOf, textOf, writeIdOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsConfig } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

describeE2E("smoke", () => {
  for (const era of ERAS) {
    it(`lists tools, writes once, replays the same call (${era})`, async () => {
      sb = Sandbox.create("smoke");
      const proxy = await sb.start({ config: paymentsConfig(sb), era });
      expect(proxy.client.getNegotiatedProtocolVersion()).toBe(era === "modern" ? "2026-07-28" : "2025-11-25");

      const tools = await proxy.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const own of ["recent_writes", "undo_write", "approval_status", "preview_write", "resolve_write"]) {
        expect(byName.has(own), `own tool ${own}`).toBe(true);
      }
      const create = byName.get("create_invoice")!;
      expect(create).toBeDefined();
      expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["order_id", "amount", "currency", "idempotency_key", "dry_run"]));
      expect(create.annotations?.openWorldHint).toBe(true);
      // A read keeps its schema and annotations.
      const get = byName.get("get_invoice")!;
      expect(get.inputSchema.properties).toEqual({ id: { type: "string" } });
      expect(get.annotations?.readOnlyHint).toBe(true);
      // A root oneOf schema gets nothing injected.
      const adjust = byName.get("adjust_balance")!;
      expect(Object.keys(adjust.inputSchema.properties ?? {})).not.toContain("idempotency_key");
      expect(adjust.inputSchema.oneOf).toBeDefined();

      const first = await proxy.call("create_invoice", invoiceArgs("O-1001"));
      expect(first.isError).toBeFalsy();
      const inv = jsonOf(first);
      expect(inv.id).toMatch(/^inv_/);
      expect(writeIdOf(first)).toMatch(/^w_/);
      expect(sb.hitCount("create_invoice")).toBe(1);

      const second = await proxy.call("create_invoice", invoiceArgs("O-1001"));
      expect(second.isError).toBeFalsy();
      expect(jsonOf(second).id).toBe(inv.id);
      expect(textOf(second).toLowerCase()).toContain("replay");
      expect(sb.hitCount("create_invoice")).toBe(1);
    });
  }
});
