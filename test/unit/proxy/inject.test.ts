import { describe, expect, it } from "vitest";
import { DRY_RUN_ARG_DESCRIPTION, KEY_ARG_DESCRIPTION, exposeTool, type ToolDef } from "../../../src/proxy/inject.js";
import { DEFAULTS, type ToolPolicy } from "../../../src/types.js";

function policy(p: Partial<ToolPolicy> = {}): ToolPolicy {
  return {
    server: "s",
    tool: "t",
    kind: "write",
    kindSource: "default",
    dedupeWindowMs: DEFAULTS.dedupeWindowMs,
    keyWindowMs: DEFAULTS.keyWindowMs,
    approve: false,
    timeoutMs: DEFAULTS.writeTimeoutMs,
    upstreamHasIdempotencyKey: false,
    upstreamHasDryRun: false,
    ...p,
  };
}

function upstreamTool(): ToolDef {
  return {
    name: "create_invoice",
    title: "Create invoice",
    description: "Creates an invoice.",
    inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"], additionalProperties: false },
    outputSchema: { type: "object", properties: { id: { type: "string" } } },
    annotations: { destructiveHint: false, title: "Create" },
    _meta: { "example.com/x": 1 },
    icons: [{ src: "https://example.test/i.png" }],
  };
}

describe("schema injection", () => {
  it("adds idempotency_key and dry_run to a write tool and keeps everything else", () => {
    const up = upstreamTool();
    const ex = exposeTool(up, policy(), { exposedName: "create_invoice", inject: true });
    expect(ex.injected).toBe(true);
    const props = ex.def.inputSchema["properties"] as Record<string, { type: string; description: string }>;
    expect(props["idempotency_key"]).toEqual({ type: "string", description: KEY_ARG_DESCRIPTION });
    expect(props["dry_run"]).toEqual({ type: "boolean", description: DRY_RUN_ARG_DESCRIPTION });
    expect(props["order_id"]).toEqual({ type: "string" });
    expect(ex.def.inputSchema["required"]).toEqual(["order_id"]);
    expect(ex.def.inputSchema["additionalProperties"]).toBe(false);
    expect(ex.def.title).toBe("Create invoice");
    // A write tool is listed without its output schema: the proxy answers some calls itself.
    expect(ex.def.outputSchema).toBeUndefined();
    expect("outputSchema" in ex.def).toBe(false);
    expect(up.outputSchema).toBeDefined();
    expect(ex.def.annotations).toEqual(up.annotations);
    expect(ex.def._meta).toEqual(up._meta);
    expect(ex.def["icons"]).toEqual(up["icons"]);
  });

  it("never changes the upstream object", () => {
    const up = upstreamTool();
    const before = JSON.stringify(up);
    exposeTool(up, policy({ unique: ["order_id"], approve: true }), { exposedName: "billing_create_invoice", inject: true, note: "Note." });
    expect(JSON.stringify(up)).toBe(before);
  });

  it("the key description tells the model how to use it", () => {
    expect(KEY_ARG_DESCRIPTION).toBe(
      'Optional. A name for this one intended write, for example "invoice-for-order-1042". The same key with the same arguments returns the first result and sends nothing. Use the same key when you retry. A key is remembered for 24 hours.',
    );
    const props = (w: number | null) =>
      (exposeTool(upstreamTool(), policy({ keyWindowMs: w }), { exposedName: "x", inject: true }).def.inputSchema["properties"] as Record<string, { description: string }>)["idempotency_key"]!.description;
    expect(props(3_600_000)).toContain("A key is remembered for 1 hour.");
    expect(props(null)).toContain("A key is remembered with no time limit.");
    expect(DRY_RUN_ARG_DESCRIPTION).toBe("Optional. true previews this call: shows exactly what would be sent and sends nothing.");
  });

  for (const key of ["anyOf", "oneOf", "allOf"]) {
    it(`skips a schema with a root ${key}`, () => {
      const up = { ...upstreamTool(), inputSchema: { type: "object", [key]: [{ required: ["a"] }, { required: ["b"] }] } };
      const ex = exposeTool(up, policy(), { exposedName: "x", inject: true });
      expect(ex.injected).toBe(false);
      expect(ex.skip).toBe("combinator");
      expect(ex.def.inputSchema).toBe(up.inputSchema);
    });
  }

  it("skips a schema that is not type object", () => {
    const up = { ...upstreamTool(), inputSchema: { type: "string" } };
    expect(exposeTool(up, policy(), { exposedName: "x", inject: true }).skip).toBe("not_object");
  });

  it("skips when the server has inject: false", () => {
    const ex = exposeTool(upstreamTool(), policy(), { exposedName: "x", inject: false });
    expect(ex.skip).toBe("inject_off");
    expect(Object.keys(ex.def.inputSchema["properties"] as object)).toEqual(["order_id"]);
  });

  it("leaves an upstream property of the same name alone", () => {
    const up = upstreamTool();
    up.inputSchema = { type: "object", properties: { idempotency_key: { type: "string", description: "The server's own." } } };
    const ex = exposeTool(up, policy({ upstreamHasIdempotencyKey: true }), { exposedName: "x", inject: true });
    const props = ex.def.inputSchema["properties"] as Record<string, { description: string }>;
    expect(props["idempotency_key"]!.description).toBe("The server's own.");
    expect(props["dry_run"]!.description).toBe(DRY_RUN_ARG_DESCRIPTION);
  });

  it("passes read tools through as the same object", () => {
    const up = upstreamTool();
    const ex = exposeTool(up, policy({ kind: "read" }), { exposedName: up.name, inject: true });
    expect(ex.def).toBe(up);
  });

  it("renames a read tool without changing anything else", () => {
    const up = upstreamTool();
    const ex = exposeTool(up, policy({ kind: "read" }), { exposedName: "s_create_invoice", inject: true });
    expect(ex.def).toEqual({ ...up, name: "s_create_invoice" });
  });
});

describe("the sentence in write tool descriptions", () => {
  it("states the declared uniqueness rule, approval and the note", () => {
    const ex = exposeTool(upstreamTool(), policy({ unique: ["order_id", "customer_id"], approve: true }), {
      exposedName: "x",
      inject: true,
      note: "Invoices are emailed at once.",
    });
    expect(ex.def.description).toBe(
      "Creates an invoice.\n\nSafe to repeat: runs once per order_id and customer_id, and a repeat returns the first result. Asks a person first. Invoices are emailed at once.",
    );
  });

  it("names the key argument when there is no declared rule", () => {
    expect(exposeTool(upstreamTool(), policy(), { exposedName: "x", inject: true }).def.description).toBe(
      "Creates an invoice.\n\nSafe to repeat: a retry with the same idempotency_key runs once.",
    );
  });

  it("names the identical-call rule when no key argument could be added", () => {
    expect(exposeTool(upstreamTool(), policy(), { exposedName: "x", inject: false }).def.description).toBe(
      "Creates an invoice.\n\nSafe to repeat: the same call within 10 minutes runs once.",
    );
  });

  it("adds nothing when there is nothing to say", () => {
    const ex = exposeTool(upstreamTool(), policy({ dedupeWindowMs: 0 }), { exposedName: "x", inject: false });
    expect(ex.def.description).toBe("Creates an invoice.");
  });
});
