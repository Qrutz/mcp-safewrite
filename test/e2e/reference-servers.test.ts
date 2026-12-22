// The proxy in front of the official reference servers, installed as dev
// dependencies and run offline. They declare a newer Node in some versions; a
// server that does not start here is skipped with the reason.
import { afterEach, expect, it } from "vitest";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ERAS, ROOT, Sandbox, textOf, writeIdOf } from "../harness/index.js";
import { describeE2E } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

const BIN = (name: string) => join(ROOT, "node_modules/.bin", name);

/** Starts the server directly once. Returns why it cannot run here, or undefined. */
async function cannotStart(command: string, args: string[], env: Record<string, string> = {}): Promise<string | undefined> {
  const client = new Client({ name: "probe", version: "1" });
  let stderr = "";
  const transport = new StdioClientTransport({ command, args, env: { PATH: process.env.PATH ?? "", ...env }, stderr: "pipe" });
  transport.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  try {
    await client.connect(transport, { timeout: 15_000 });
    await client.listTools();
    return undefined;
  } catch (e) {
    return `${command} ${args.join(" ")} did not start on Node ${process.version}: ${(e as Error).message} ${stderr.slice(0, 300)}`;
  } finally {
    await client.close().catch(() => {});
  }
}

describeE2E("reference servers", () => {
  it("memory: create_entities is logged, the same call is a replay, undo is offered or refused in words", async (ctx) => {
    sb = Sandbox.create("ref-memory");
    const memoryFile = sb.path("memory.jsonl");
    const env = { MEMORY_FILE_PATH: memoryFile };
    const why = await cannotStart(BIN("mcp-server-memory"), [], env);
    if (why) ctx.skip(why);

    const proxy = await sb.start({ config: { servers: { memory: { command: BIN("mcp-server-memory"), env } } } });
    const names = (await proxy.listTools()).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["create_entities", "read_graph"]));

    const args = { entities: [{ name: "Test Entity 1", entityType: "test", observations: ["made by the e2e test"] }] };
    const a = await proxy.call("create_entities", args);
    expect(a.isError, textOf(a)).toBeFalsy();
    const id = writeIdOf(a);
    expect(id).toBeTruthy();
    const b = await proxy.call("create_entities", args);
    expect(textOf(b)).toContain("stored result");
    const rows = (await sb.log()).filter((r) => r.tool === "create_entities");
    expect(rows).toHaveLength(1);
    // read_graph is a read: not logged.
    const graph = await proxy.call("read_graph", {});
    expect(textOf(graph)).toContain("Test Entity 1");
    expect((await sb.log()).some((r) => r.tool === "read_graph")).toBe(false);

    const undo = await proxy.call("undo_write", { id: id! });
    if (undo.isError) {
      // No preset inverse: refused, and the answer says what stays.
      expect(textOf(undo)).toContain("create_entities");
    } else {
      const after = await proxy.call("read_graph", {});
      expect(textOf(after)).not.toContain("Test Entity 1");
    }
  });

  for (const era of ERAS) {
    it(`memory, ${era} client: the note rides in structured content, and the client accepts every answer`, async (ctx) => {
      sb = Sandbox.create(`ref-memory-sc-${era}`);
      const env = { MEMORY_FILE_PATH: sb.path("memory.jsonl") };
      const why = await cannotStart(BIN("mcp-server-memory"), [], env);
      if (why) ctx.skip(why);

      // The upstream declares an output schema for its tools and answers with structured content.
      const direct = new Client({ name: "direct", version: "1" });
      await direct.connect(new StdioClientTransport({ command: BIN("mcp-server-memory"), args: [], env: { PATH: process.env.PATH ?? "", ...env }, stderr: "pipe" }));
      const upstreamTools = (await direct.listTools()).tools;
      await direct.close();
      expect(upstreamTools.find((t) => t.name === "create_entities")?.outputSchema).toBeDefined();

      const proxy = await sb.start({ era, config: { servers: { memory: { command: BIN("mcp-server-memory"), env } } } });
      // The client validates structured content against the listed output schema, so list first.
      const tools = await proxy.listTools();
      expect(tools.find((t) => t.name === "create_entities")?.outputSchema).toBeUndefined();
      // A read keeps its schema as the upstream wrote it.
      expect(tools.find((t) => t.name === "read_graph")?.outputSchema).toEqual(upstreamTools.find((t) => t.name === "read_graph")?.outputSchema);

      const args = { entities: [{ name: "Acme", entityType: "company", observations: ["made by the e2e test"] }] };
      const dry = await proxy.call("create_entities", { ...args, dry_run: true });
      expect(dry.isError, textOf(dry)).toBeFalsy();
      expect(textOf(dry)).toContain("If you make this call for real, it will be sent to memory.");

      const first = await proxy.call("create_entities", args);
      expect(first.isError, textOf(first)).toBeFalsy();
      const id = writeIdOf(first);
      const a = first.structuredContent?.["mcp_safewrite"] as Record<string, unknown>;
      expect(a).toMatchObject({ write_id: id, replayed: false });
      expect(typeof a["undo_available"]).toBe("boolean");
      expect(textOf(first)).toContain(String(a["note"]));
      expect(first.structuredContent?.["entities"]).toBeDefined();

      const second = await proxy.call("create_entities", args);
      expect(second.isError, textOf(second)).toBeFalsy();
      const b = second.structuredContent?.["mcp_safewrite"] as Record<string, unknown>;
      expect(b).toMatchObject({ write_id: id, replayed: true });
      expect(String(b["note"])).toContain("Nothing was sent: this is the stored result of an identical call made");
      expect(second.structuredContent?.["entities"]).toEqual(first.structuredContent?.["entities"]);

      // A read is passed through with nothing added.
      const graph = await proxy.call("read_graph", {});
      expect(graph.structuredContent).toBeDefined();
      expect(graph.structuredContent?.["mcp_safewrite"]).toBeUndefined();
    });
  }

  it("filesystem: write_file twice with the same content is one write", async (ctx) => {
    sb = Sandbox.create("ref-fs");
    mkdirSync(sb.path("files"));
    const root = realpathSync(sb.path("files"));
    const why = await cannotStart(BIN("mcp-server-filesystem"), [root]);
    if (why) ctx.skip(why);

    const proxy = await sb.start({ config: { servers: { fs: { command: BIN("mcp-server-filesystem"), args: [root] } } } });
    const file = join(root, "note.txt");
    const args = { path: file, content: "first version" };
    const a = await proxy.call("write_file", args);
    expect(a.isError, textOf(a)).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("first version");
    // Someone edits the file. If the second call were sent, it would overwrite the edit.
    writeFileSync(file, "edited by a person");
    const b = await proxy.call("write_file", args);
    expect(b.isError).toBeFalsy();
    expect(textOf(b)).toContain("stored result");
    expect(readFileSync(file, "utf8")).toBe("edited by a person");
    expect((await sb.log()).filter((r) => r.tool === "write_file")).toHaveLength(1);

    // read_text_file or read_file is a read and is not logged.
    const tools = (await proxy.listTools()).map((t) => t.name);
    const reader = tools.includes("read_text_file") ? "read_text_file" : "read_file";
    const read = await proxy.call(reader, { path: file });
    expect(textOf(read)).toContain("edited by a person");
    expect((await sb.log()).some((r) => r.tool === reader)).toBe(false);
  });

  it("everything: the tool list comes through and one call works", async (ctx) => {
    sb = Sandbox.create("ref-everything");
    const why = await cannotStart(BIN("mcp-server-everything"), ["stdio"]);
    if (why) ctx.skip(why);

    const proxy = await sb.start({ config: { servers: { everything: { command: BIN("mcp-server-everything"), args: ["stdio"] } } } });
    const tools = await proxy.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("echo");
    expect(names).toContain("recent_writes");
    const r = await proxy.call("echo", { message: "hello through the proxy" });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain("hello through the proxy");
  });
});
