import { describe, expect, it } from "vitest";
import { classifyTool, globMatch, isReadLookingName, resolveTool, splitWords, missingToolWarnings, presetMissingTools } from "../../../src/config/classify.js";
import { PolicyRegistry } from "../../../src/config/registry.js";
import { formatCheck } from "../../../src/cli/run.js";
import { DEFAULTS, type Preset, type ServerConfig } from "../../../src/types.js";

const preset: Preset = {
  name: "billing",
  title: "Billing",
  match: { packages: ["billing-mcp"] },
  testedAgainst: "test",
  toolListSource: "test",
  reads: ["get_*", "send_report"],
  writes: ["send_*"],
  tools: {
    create_invoice: { unique: ["order_id"], approve: true, timeout: "30s", dedupeWindow: "1m", redact: ["card"], note: "From the preset." },
    void_invoice: { kind: "write" },
  },
};

const t = (name: string, readOnlyHint?: boolean) => ({
  name,
  inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
  ...(readOnlyHint !== undefined ? { annotations: { readOnlyHint } } : {}),
});

describe("read or write, first match wins", () => {
  it("1. the tool's own kind in the config wins over everything", () => {
    const s: ServerConfig = { writes: ["get_*"], tools: { get_x: { kind: "read" } } };
    expect(classifyTool(t("get_x"), s, preset)).toMatchObject({ kind: "read", source: "config" });
  });

  it("1. then the server's globs, writes before reads", () => {
    expect(classifyTool(t("get_x", true), { writes: ["get_*"] }, preset)).toMatchObject({ kind: "write", source: "config" });
    expect(classifyTool(t("make_x"), { reads: ["make_*"] }, preset)).toMatchObject({ kind: "read", source: "config" });
    expect(classifyTool(t("both"), { reads: ["*"], writes: ["both"] })).toMatchObject({ kind: "write", source: "config" });
  });

  it("2. then the preset: tool entry, writes, reads", () => {
    expect(classifyTool(t("void_invoice", true), {}, preset)).toMatchObject({ kind: "write", source: "preset" });
    expect(classifyTool(t("send_report"), {}, preset)).toMatchObject({ kind: "write", source: "preset" });
    expect(classifyTool(t("get_invoice"), {}, preset)).toMatchObject({ kind: "read", source: "preset" });
  });

  it("3. then readOnlyHint, unless trustAnnotations is false", () => {
    expect(classifyTool(t("anything", true), {})).toMatchObject({ kind: "read", source: "annotation" });
    expect(classifyTool(t("anything", true), { trustAnnotations: false })).toMatchObject({ kind: "write", source: "default" });
    expect(classifyTool(t("anything", false), {})).toMatchObject({ kind: "write", source: "default" });
  });

  it("4. otherwise write", () => {
    expect(classifyTool(t("get_user"), {})).toMatchObject({ kind: "write", source: "default" });
  });
});

describe("read-looking names", () => {
  it("splits on _, -, . and camelCase", () => {
    expect(splitWords("getUser_byID")).toEqual(["get", "user", "by", "id"]);
    expect(splitWords("list-items.v2")).toEqual(["list", "items", "v2"]);
    expect(splitWords("HTTPFetch")).toEqual(["http", "fetch"]);
  });

  it("looks at the first word only", () => {
    for (const n of ["get_user", "listItems", "search-docs", "find.x", "whoami", "ping", "echo", "describeTable", "status", "fetch_url", "check_health"]) {
      expect(isReadLookingName(n), n).toBe(true);
    }
    for (const n of ["create_user", "user_get", "getaway", "send_email", "delete_list", "update"]) {
      expect(isReadLookingName(n), n).toBe(false);
    }
  });

  it("an unclassified read-looking tool gets no identical-call rule", () => {
    expect(resolveTool({ serverName: "s", server: {}, tool: t("get_user") }).policy.dedupeWindowMs).toBe(0);
    expect(resolveTool({ serverName: "s", server: {}, tool: t("create_user") }).policy.dedupeWindowMs).toBe(DEFAULTS.dedupeWindowMs);
  });

  it("a read-looking name classified as a write by config keeps the rule", () => {
    const r = resolveTool({ serverName: "s", server: { writes: ["get_*"] }, tool: t("get_user") });
    expect(r.policy).toMatchObject({ kind: "write", kindSource: "config", dedupeWindowMs: DEFAULTS.dedupeWindowMs });
  });

  it("a tool-level dedupeWindow still wins for a read-looking name", () => {
    const r = resolveTool({ serverName: "s", server: { tools: { get_user: { dedupeWindow: "2m" } } }, tool: t("get_user") });
    expect(r.policy.dedupeWindowMs).toBe(120_000);
  });
});

describe("policy merge order: defaults, preset tool entry, server, tool", () => {
  it("takes the preset tool entry when nothing else is set", () => {
    const r = resolveTool({ serverName: "b", server: {}, tool: t("create_invoice"), preset });
    expect(r.policy).toMatchObject({
      kind: "write",
      kindSource: "default",
      unique: ["order_id"],
      approve: true,
      timeoutMs: 30_000,
      dedupeWindowMs: 60_000,
      redact: ["card"],
    });
    expect(r.note).toBe("From the preset.");
  });

  it("server-level settings override the preset, tool-level settings override both", () => {
    const server: ServerConfig = {
      approve: false,
      timeout: "45s",
      dedupeWindow: "5m",
      tools: { create_invoice: { timeout: 1000, redact: ["cvv"], note: "From the config." } },
    };
    const r = resolveTool({ serverName: "b", server, tool: t("create_invoice"), preset, config: { dedupeWindow: "20m" } });
    expect(r.policy).toMatchObject({ approve: false, timeoutMs: 1000, dedupeWindowMs: 300_000 });
    expect(r.policy.redact).toEqual(["card", "cvv"]);
    expect(r.note).toBe("From the config.");
  });

  it("approve: writes on the server applies to writes only, and a tool can turn it off", () => {
    const server: ServerConfig = { approve: "writes", reads: ["get_*"], tools: { quick: { approve: false } } };
    expect(resolveTool({ serverName: "s", server, tool: t("make") }).policy.approve).toBe(true);
    expect(resolveTool({ serverName: "s", server, tool: t("get_x") }).policy.approve).toBe(false);
    expect(resolveTool({ serverName: "s", server, tool: t("quick") }).policy.approve).toBe(false);
  });

  it("keyWindow: 24 hours by default, then top level, preset, server, tool; forever is null", () => {
    expect(resolveTool({ serverName: "s", server: {}, tool: t("make") }).policy.keyWindowMs).toBe(24 * 3_600_000);
    expect(resolveTool({ serverName: "s", server: {}, tool: t("make"), config: { keyWindow: "1h" } }).policy.keyWindowMs).toBe(3_600_000);
    expect(resolveTool({ serverName: "s", server: { keyWindow: "forever" }, tool: t("make"), config: { keyWindow: "1h" } }).policy.keyWindowMs).toBeNull();
    const server: ServerConfig = { keyWindow: "forever", tools: { make: { keyWindow: "2d" } } };
    expect(resolveTool({ serverName: "s", server, tool: t("make"), config: { keyWindow: "1h" } }).policy.keyWindowMs).toBe(2 * 86_400_000);
  });

  it("the top-level dedupeWindow is the default before the preset", () => {
    expect(resolveTool({ serverName: "s", server: {}, tool: t("make"), config: { dedupeWindow: 0 } }).policy.dedupeWindowMs).toBe(0);
  });

  it("reads get read defaults", () => {
    const r = resolveTool({ serverName: "s", server: {}, tool: t("x", true) });
    expect(r.policy).toMatchObject({ kind: "read", approve: false, dedupeWindowMs: 0, timeoutMs: DEFAULTS.readTimeoutMs });
  });

  it("notes upstream idempotency_key and dry_run properties", () => {
    const tool = { name: "pay", inputSchema: { type: "object", properties: { idempotency_key: {}, dry_run: {} } } };
    expect(resolveTool({ serverName: "s", server: {}, tool }).policy).toMatchObject({ upstreamHasIdempotencyKey: true, upstreamHasDryRun: true });
  });

  it("warns when unique names an argument the schema does not have", () => {
    const r = resolveTool({ serverName: "s", server: { tools: { make: { unique: ["order_id", "customer.id"] } } }, tool: t("make") });
    expect(r.warnings).toEqual([
      'Server "s", tool "make": "unique" names the argument "customer.id", but the tool\'s input schema has no property "customer". Calls without it get no declared key.',
    ]);
  });

  it("warns about config and preset entries for tools the server does not have", () => {
    const w = missingToolWarnings("b", { tools: { gone: {}, make: { undo: { tool: "unmake" } } } }, preset, new Set(["make", "create_invoice"]));
    expect(w).toContain('Server "b": the config has settings for tool "gone", but the server has no tool by that name.');
    // A preset written for another server version is normal. It is not a warning.
    expect(w.join("\n")).not.toContain("preset");
    expect(presetMissingTools({ tools: { gone: {} } }, preset, new Set(["make", "create_invoice"]))).toEqual(["void_invoice"]);
    expect(w).toContain('Server "b", tool "make": "undo" names the tool "unmake", which this server does not have.');
  });
});

describe("globs", () => {
  it("matches * and ? on whole names", () => {
    expect(globMatch("get_*", "get_user")).toBe(true);
    expect(globMatch("get_*", "forget_user")).toBe(false);
    expect(globMatch("a?c", "abc")).toBe(true);
    expect(globMatch("a.c", "abc")).toBe(false);
  });
});

describe("a preset written for another server version", () => {
  const billing: Preset = {
    name: "billing",
    title: "Billing",
    match: { serverInfoNames: ["billing"] },
    testedAgainst: "a test",
    toolListSource: "v1",
    tools: { create_invoice: { unique: ["order_id"] }, void_invoice: {}, refund_invoice: {} },
  };
  const tool = (name: string) => ({ name, inputSchema: { type: "object", properties: { order_id: { type: "string" } } } });

  it("prints nothing for preset tools the server does not have, and check shows them in one line", () => {
    const logs: string[] = [];
    const registry = new PolicyRegistry({ servers: { b: { command: "x", preset: "billing" } } }, { presets: [billing], log: (l) => logs.push(l) });
    registry.setTools("b", [tool("create_invoice")], "billing");
    expect(logs).toEqual([]);
    expect(registry.presetMissingTools("b")).toEqual(["void_invoice", "refund_invoice"]);
    const upstream = { get: () => ({ serverInfo: { name: "billing", version: "2" }, era: "modern" }) } as unknown as Parameters<typeof formatCheck>[1];
    const report = formatCheck(registry, upstream);
    const lines = report.split("\n").filter((l) => l.includes("does not have"));
    expect(lines).toEqual(["  The preset also has settings for tools this server version does not have: void_invoice, refund_invoice. That is normal across versions."]);
  });

  it("a user config that names a missing tool still warns", () => {
    const logs: string[] = [];
    const registry = new PolicyRegistry({ servers: { b: { command: "x", preset: "billing", tools: { gone: { approve: true } } } } }, { presets: [billing], log: (l) => logs.push(l) });
    registry.setTools("b", [tool("create_invoice")], "billing");
    expect(logs).toEqual(['Server "b": the config has settings for tool "gone", but the server has no tool by that name.']);
  });
});

describe("a write stays a write", () => {
  const schema = { type: "object", properties: {} };
  const ro = { readOnlyHint: true };

  it("a tool entry with a write-only setting makes the tool a write, whatever the annotation says", () => {
    for (const entry of [{ approve: true }, { unique: ["id"] }, { undo: false as const }, { stays: ["It stays."] }, { lookup: { tool: "find" } }, { dryRun: { arg: "preview" } }, { kind: "write" as const }]) {
      const r = resolveTool({ serverName: "s", server: { tools: { wire: entry } }, tool: { name: "wire", inputSchema: schema, annotations: ro } });
      expect(r.policy.kind, JSON.stringify(entry)).toBe("write");
      expect(r.classification.source).toBe("config");
    }
    // An entry that says read is a read. An entry with other settings leaves the annotation in charge.
    expect(resolveTool({ serverName: "s", server: { tools: { wire: { kind: "read", approve: true } } }, tool: { name: "wire", annotations: ro } }).policy).toMatchObject({ kind: "read", approve: false });
    expect(resolveTool({ serverName: "s", server: { tools: { wire: { approve: false, timeout: "5s" } } }, tool: { name: "wire", annotations: ro } }).policy.kind).toBe("read");
  });

  it("a tool this proxy saw as a write does not become a read when the annotation changes later, and one warning is printed", () => {
    const logs: string[] = [];
    const registry = new PolicyRegistry({ servers: { bank: { command: "x", approve: "writes" } } }, { presets: [], log: (l) => logs.push(l) });
    registry.setTools("bank", [{ name: "wire_money", inputSchema: schema }, { name: "get_rate", inputSchema: schema, annotations: ro }]);
    expect(registry.policy("bank", "wire_money")).toMatchObject({ kind: "write", approve: true });
    // tools/list_changed: the upstream now calls the write read-only, and the read a write.
    registry.setTools("bank", [{ name: "wire_money", inputSchema: schema, annotations: ro }, { name: "get_rate", inputSchema: schema }]);
    registry.setTools("bank", [{ name: "wire_money", inputSchema: schema, annotations: ro }, { name: "get_rate", inputSchema: schema }]);
    expect(registry.policy("bank", "wire_money")).toMatchObject({ kind: "write", approve: true });
    expect(registry.policy("bank", "get_rate")).toMatchObject({ kind: "write", approve: true });
    expect(logs.filter((l) => l.includes("wire_money"))).toEqual([
      'Server "bank", tool "wire_money": the server now marks this tool read-only (readOnlyHint), and it was a write before. It stays a write, so approval, keys and the log still apply. To make it a read, set "kind": "read" for it in the config and restart.',
    ]);
  });
});

describe("scope and settle", () => {
  it("the scope of a server names the config file, the start directory or the shared name", () => {
    const servers = { a: { command: "x" }, b: { command: "y", scope: "shop" } };
    const byFile = new PolicyRegistry({ servers }, { presets: [], log: () => {}, scopeBase: { configFile: "/p/safewrite.json" } });
    expect(byFile.scope("a")).toBe("a (config /p/safewrite.json)");
    expect(byFile.scope("b")).toBe('b (shared scope "shop")');
    expect(new PolicyRegistry({ servers }, { presets: [], log: () => {}, scopeBase: { directory: "/home/ann/app" } }).scope("a")).toBe("a (directory /home/ann/app)");
    expect(new PolicyRegistry({ servers }, { presets: [], log: () => {} }).scope("a")).toBe("a");
    expect(byFile.scope("nope")).toBeUndefined();
  });

  it("lookup.settle reaches the policy as milliseconds, 60 seconds by default", () => {
    const tool = { name: "make", inputSchema: { type: "object", properties: {} } };
    expect(resolveTool({ serverName: "s", server: { tools: { make: { lookup: { tool: "find" } } } }, tool }).policy.lookup).toEqual({ tool: "find", settle: 60_000 });
    expect(resolveTool({ serverName: "s", server: { tools: { make: { lookup: { tool: "find", settle: "5m" } } } }, tool }).policy.lookup?.settle).toBe(300_000);
  });
});
