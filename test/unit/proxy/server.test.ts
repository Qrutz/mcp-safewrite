import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { ProxyServer, AGENT_INSTRUCTIONS, type PassThrough } from "../../../src/proxy/server.js";
import { PolicyRegistry } from "../../../src/config/registry.js";
import type { ToolDef } from "../../../src/proxy/inject.js";
import { OWN_TOOL_NAMES, type CallRequest, type Core, type OwnTool, type ToolResult } from "../../../src/types.js";

class FakeCore implements Core {
  calls: CallRequest[] = [];
  ownCalls: Array<{ name: string; args: unknown }> = [];
  store = {} as Core["store"];
  async call(req: CallRequest): Promise<ToolResult> {
    this.calls.push(req);
    req.onProgress?.({ progress: 1, total: 2, message: "half" });
    if (req.tool === "get_data") return { content: [{ type: "text", text: "data" }], structuredContent: { value: 42 } };
    return { content: [{ type: "text", text: `called ${req.server}/${req.tool}` }] };
  }
  async undo(): Promise<ToolResult> {
    return { content: [{ type: "text", text: "undone" }] };
  }
  ownTools(): OwnTool[] {
    return OWN_TOOL_NAMES.map((name) => ({
      name,
      title: name,
      description: `The ${name} tool.`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: name === "recent_writes" },
      handler: async (args) => {
        this.ownCalls.push({ name, args });
        return { content: [{ type: "text", text: `own ${name}` }] };
      },
    }));
  }
  async shutdown(): Promise<void> {}
}

const passThrough: PassThrough = {
  listResources: async () => [{ uri: "mem://a", name: "a" }],
  listResourceTemplates: async () => [{ uriTemplate: "mem://{x}", name: "x" }],
  readResource: async (p) => ({ contents: [{ uri: p["uri"], text: "content of a" }] }),
  listPrompts: async () => [
    { server: "alpha", prompt: { name: "summarize" } },
    { server: "beta", prompt: { name: "summarize" } },
    { server: "beta", prompt: { name: "only_beta" } },
  ],
  getPrompt: async (server, p) => ({ messages: [{ role: "user", content: { type: "text", text: `${server}:${p["name"]}` } }] }),
};

const tool = (name: string, extra: Partial<ToolDef> = {}): ToolDef => ({ name, inputSchema: { type: "object", properties: { id: { type: "string" } } }, ...extra });

function setup() {
  const registry = new PolicyRegistry({ servers: { alpha: { command: "a" }, beta: { command: "b", reads: ["get_*"] } } }, { presets: [], log: () => {} });
  registry.setTools("alpha", [tool("create_thing"), tool("search", { annotations: { readOnlyHint: true } }), tool("undo_write")]);
  registry.setTools("beta", [
    tool("search", { annotations: { readOnlyHint: true } }),
    tool("get_data", { outputSchema: { type: "object", properties: { value: { type: "number" } } } }),
  ]);
  const core = new FakeCore();
  const proxy = new ProxyServer({ core, registry, upstream: passThrough, log: () => {} });
  return { registry, core, proxy };
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
});

async function connect(proxy: ProxyServer, mode: "legacy" | "auto"): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  proxy.serve(serverSide);
  const notes: string[] = [];
  const client = new Client(
    { name: "test", version: "1" },
    {
      versionNegotiation: { mode },
      listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => notes.push("tools") } },
    },
  );
  (client as unknown as { notes: string[] }).notes = notes;
  await client.connect(clientSide as never);
  clients.push(client);
  return client;
}

for (const mode of ["legacy", "auto"] as const) {
  const era = mode === "legacy" ? "2025-11-25" : "2026-07-28";
  describe(`proxy server, ${era} client`, () => {
    it("connects in the expected era with name, version and instructions", async () => {
      const { proxy } = setup();
      const client = await connect(proxy, mode);
      expect(client.getProtocolEra()).toBe(mode === "legacy" ? "legacy" : "modern");
      expect(client.getServerVersion()?.name).toBe("mcp-safewrite");
      expect(client.getInstructions()).toBe(AGENT_INSTRUCTIONS);
    });

    it("lists upstream tools in a fixed order with collisions prefixed, then the five own tools", async () => {
      const { proxy } = setup();
      const client = await connect(proxy, mode);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([
        "create_thing",
        "alpha_search",
        "alpha_undo_write",
        "beta_search",
        "get_data",
        ...OWN_TOOL_NAMES,
      ]);
      const create = tools.find((t) => t.name === "create_thing")!;
      expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(["id", "idempotency_key", "dry_run"]);
      const search = tools.find((t) => t.name === "beta_search")!;
      expect(Object.keys(search.inputSchema.properties ?? {})).toEqual(["id"]);
      expect(search.annotations).toEqual({ readOnlyHint: true });
    });

    it("routes calls by exposed name, with progress, to core", async () => {
      const { proxy, core } = setup();
      const client = await connect(proxy, mode);
      const progress: unknown[] = [];
      const res = await client.callTool({ name: "beta_search", arguments: { id: "1" } }, { onprogress: (p) => progress.push(p) });
      expect(res.content).toEqual([{ type: "text", text: "called beta/search" }]);
      expect(core.calls[0]).toMatchObject({ server: "beta", tool: "search", args: { id: "1" } });
      expect(core.calls[0]!.clientSignal).toBeInstanceOf(AbortSignal);
      expect(progress).toEqual([{ progress: 1, total: 2, message: "half" }]);
      await client.callTool({ name: "alpha_undo_write", arguments: {} });
      expect(core.calls[1]).toMatchObject({ server: "alpha", tool: "undo_write" });
    });

    it("keeps structured content", async () => {
      const { proxy } = setup();
      const client = await connect(proxy, mode);
      const res = await client.callTool({ name: "get_data", arguments: {} });
      expect(res.structuredContent).toEqual({ value: 42 });
    });

    it("own tools go to their handlers", async () => {
      const { proxy, core } = setup();
      const client = await connect(proxy, mode);
      const res = await client.callTool({ name: "undo_write", arguments: { id: "w_1" } });
      expect(res.content).toEqual([{ type: "text", text: "own undo_write" }]);
      expect(core.ownCalls).toEqual([{ name: "undo_write", args: { id: "w_1" } }]);
      expect(core.calls).toHaveLength(0);
    });

    it("an unknown tool is a clear error", async () => {
      const { proxy, registry } = setup();
      registry.setProblem("beta", "the server process exited.");
      const client = await connect(proxy, mode);
      await expect(client.callTool({ name: "nope", arguments: {} })).rejects.toThrow(/no tool named "nope".*"beta" \(the server process exited\)/);
    });

    it("tells the client when an upstream tool list changes", async () => {
      const { proxy, registry } = setup();
      const client = await connect(proxy, mode);
      if (mode === "auto") {
        // 2026-07-28 clients get change notifications over subscriptions/listen.
        await client.listen({ toolsListChanged: true } as never);
      }
      registry.setTools("alpha", [tool("create_thing"), tool("brand_new")]);
      proxy.toolsChanged();
      const notes = (client as unknown as { notes: string[] }).notes;
      for (let i = 0; i < 40 && notes.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(notes).toContain("tools");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("brand_new");
      // alpha no longer has "search", so beta's keeps its plain name.
      expect(tools.map((t) => t.name)).toContain("search");
    });

    it("passes resources and prompts through, prefixing colliding prompt names", async () => {
      const { proxy } = setup();
      const client = await connect(proxy, mode);
      expect((await client.listResources()).resources).toEqual([{ uri: "mem://a", name: "a" }]);
      expect((await client.listResourceTemplates()).resourceTemplates).toEqual([{ uriTemplate: "mem://{x}", name: "x" }]);
      expect((await client.readResource({ uri: "mem://a" })).contents).toEqual([{ uri: "mem://a", text: "content of a" }]);
      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name)).toEqual(["alpha_summarize", "beta_summarize", "only_beta"]);
      const got = await client.getPrompt({ name: "beta_summarize" });
      expect(got.messages[0]!.content).toEqual({ type: "text", text: "beta:summarize" });
    });
  });
}

for (const mode of ["legacy", "auto"] as const) {
  describe(`answers of a write tool whose upstream declares an output schema, ${mode === "legacy" ? "2025-11-25" : "2026-07-28"} client`, () => {
    it("lists the write tool without the schema, and a proxy answer without structured content is not an error", async () => {
      const registry = new PolicyRegistry({ servers: { alpha: { command: "a" } } }, { presets: [], log: () => {} });
      const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
      registry.setTools("alpha", [tool("create_thing", { outputSchema: schema }), tool("get_thing", { outputSchema: schema, annotations: { readOnlyHint: true } })]);
      const core = new FakeCore();
      const client = await connect(new ProxyServer({ core, registry, upstream: passThrough, log: () => {} }), mode);
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === "create_thing")?.outputSchema).toBeUndefined();
      expect(tools.find((t) => t.name === "get_thing")?.outputSchema).toEqual(schema);
      // FakeCore answers with one text block, as the proxy does for a dry run or a pending approval.
      const res = await client.callTool({ name: "create_thing", arguments: { dry_run: true } });
      expect(res.isError).toBeFalsy();
      expect(res.content).toEqual([{ type: "text", text: "called alpha/create_thing" }]);
    });
  });
}

describe("startup", () => {
  it("every tools/call, own tools included, and tools/list wait for the first connect attempt of every server", async () => {
    const { registry, core } = setup();
    let release!: () => void;
    const ready = new Promise<void>((r) => (release = r));
    const proxy = new ProxyServer({ core, registry, upstream: passThrough, ready, log: () => {} });
    const order: string[] = [];
    const own = proxy.callTool("preview_write", {}, {}).then(() => order.push("own"));
    const up = proxy.callTool("create_thing", {}, {}).then(() => order.push("upstream"));
    const list = proxy.listTools().then(() => order.push("list"));
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual([]);
    order.push("ready");
    release();
    await Promise.all([own, up, list]);
    expect(order[0]).toBe("ready");
    expect(order).toHaveLength(4);
  });

  it("the wait is bounded by a startup timeout", async () => {
    const { registry, core } = setup();
    const proxy = new ProxyServer({ core, registry, upstream: passThrough, ready: new Promise(() => {}), readyWaitMs: 50, log: () => {} });
    const res = await proxy.callTool("recent_writes", {}, {});
    expect(res.content[0]).toEqual({ type: "text", text: "own recent_writes" });
  });
});
