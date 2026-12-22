/**
 * The MCP server the agent talks to. Built on the low-level Server class and
 * served with serveStdio, so 2025-11-25 clients (initialize handshake) and
 * 2026-07-28 clients (no handshake, subscriptions/listen) both work.
 */

import { ProtocolError, Server } from "@modelcontextprotocol/server";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { Transport } from "@modelcontextprotocol/server";
import { OWN_TOOL_NAMES, type Core, type ToolResult } from "../types.js";
import type { PolicyRegistry } from "../config/registry.js";
import { computeExposedNames } from "./naming.js";
import { packageVersion } from "./version.js";

export const SERVER_NAME = "mcp-safewrite";

export const AGENT_INSTRUCTIONS = [
  "mcp-safewrite sits between you and the tools listed here. Reads pass through unchanged.",
  "Every write is logged and is safe to repeat.",
  "Write tools take two optional arguments: idempotency_key (a name for one intended write; use the same key when you retry) and dry_run (true shows what would be sent and sends nothing).",
  "A repeated write returns the first result instead of running again. Some writes wait for a person to approve them.",
  "Own tools: recent_writes lists recent writes, undo_write undoes a write when the server has an inverse, approval_status checks a write that waits for approval, preview_write previews any write, resolve_write settles a write whose answer was lost.",
].join(" ");

type Obj = Record<string, unknown>;

/**
 * A tool with an outputSchema must answer with structuredContent unless the
 * answer is an error; clients on 2026-07-28 reject anything else. The proxy's
 * own answers (a dry run, a write that waits for approval) have no structured
 * content, and nothing upstream ran to produce it. Such an answer is marked
 * isError: the tool's output was not produced. The text says why.
 */
export function fitOutputSchema(result: ToolResult, outputSchema: Obj | undefined): ToolResult {
  if (!outputSchema || result.isError || result.structuredContent !== undefined) return result;
  return { ...result, isError: true };
}

/** What the proxy server needs from the upstream side for resources and prompts. */
export interface PassThrough {
  listResources(): Promise<Obj[]>;
  listResourceTemplates(): Promise<Obj[]>;
  readResource(params: Obj): Promise<Obj>;
  listPrompts(): Promise<Array<{ server: string; prompt: Obj }>>;
  getPrompt(server: string, params: Obj): Promise<Obj>;
}

export interface ProxyServerDeps {
  core: Core;
  registry: PolicyRegistry;
  upstream: PassThrough;
  /** Resolves when every upstream has connected or failed once. tools/list waits for it, up to readyWaitMs. */
  ready?: Promise<void>;
  readyWaitMs?: number;
  log?: (line: string) => void;
}

export class ProxyServer {
  private readonly live = new Set<Server>();
  private promptNames = new Map<string, { server: string; name: string }>();
  private readonly log: (line: string) => void;

  constructor(private readonly deps: ProxyServerDeps) {
    this.log = deps.log ?? ((line) => process.stderr.write(`mcp-safewrite: ${line}\n`));
  }

  private async waitReady(): Promise<void> {
    if (!this.deps.ready) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.deps.ready,
      new Promise<void>((r) => {
        timer = setTimeout(r, this.deps.readyWaitMs ?? 30_000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /** Tools as listed to the agent: upstream tools in a fixed order, then the proxy's own five. */
  async listTools(): Promise<Obj[]> {
    await this.waitReady();
    const upstream = this.deps.registry.exposedTools().map((e) => e.def as Obj);
    const own = this.deps.core.ownTools().map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    }));
    return [...upstream, ...own];
  }

  private unknownToolMessage(name: string): string {
    const down = this.deps.registry
      .servers()
      .map((s) => [s, this.deps.registry.serverProblem(s)] as const)
      .filter(([, p]) => p !== undefined);
    let msg = `There is no tool named "${name}". Call tools/list to see the tools.`;
    if (down.length > 0) {
      msg += ` These servers are not connected, so some tools may be missing: ${down.map(([s, p]) => `"${s}" (${p!.replace(/\.$/, "")})`).join("; ")}.`;
    }
    return msg;
  }

  /** One tools/call from the agent. */
  async callTool(name: string, args: Obj, opts: { signal?: AbortSignal; onProgress?: (p: { progress: number; total?: number; message?: string }) => void }): Promise<ToolResult> {
    // Every call, the proxy's own tools included, waits for the first connect attempt of
    // every server to settle. Before that, policies and exposed names are not known yet.
    await this.waitReady();
    if ((OWN_TOOL_NAMES as readonly string[]).includes(name)) {
      const own = this.deps.core.ownTools().find((t) => t.name === name);
      if (own) {
        const ctx: { clientSignal?: AbortSignal } = {};
        if (opts.signal) ctx.clientSignal = opts.signal;
        return own.handler(args, ctx);
      }
    }
    const target = this.deps.registry.resolveExposedName(name);
    if (!target) throw new ProtocolError(-32602, this.unknownToolMessage(name));
    const req: Parameters<Core["call"]>[0] = { server: target.server, tool: target.tool, args };
    if (opts.signal) req.clientSignal = opts.signal;
    if (opts.onProgress) req.onProgress = opts.onProgress;
    return this.deps.core.call(req);
  }

  private outputSchemaOf(name: string): Obj | undefined {
    const t = this.deps.registry.resolveExposedName(name);
    if (!t) return undefined;
    const e = this.deps.registry.exposedTools().find((x) => x.server === t.server && x.tool === t.tool);
    return e?.def.outputSchema as Obj | undefined;
  }

  async listPrompts(): Promise<Obj[]> {
    await this.waitReady();
    const all = await this.deps.upstream.listPrompts();
    const naming = computeExposedNames(
      all.map((p) => ({ server: p.server, tool: String(p.prompt["name"]) })),
      [],
    );
    this.promptNames = new Map(naming.entries.map((n) => [n.exposed, { server: n.server, name: n.tool }]));
    return naming.entries.map((n, i) => (n.exposed === n.tool ? all[i]!.prompt : { ...all[i]!.prompt, name: n.exposed }));
  }

  async getPrompt(params: Obj): Promise<Obj> {
    const name = String(params["name"]);
    if (!this.promptNames.has(name)) await this.listPrompts();
    const hit = this.promptNames.get(name);
    if (!hit) throw new ProtocolError(-32602, `There is no prompt named "${name}".`);
    return this.deps.upstream.getPrompt(hit.server, { ...params, name: hit.name });
  }

  /** Builds one Server instance. serveStdio calls this once per connection (and once more for a discarded probe). */
  readonly createServer = (): Server => {
    const server = new Server(
      { name: SERVER_NAME, version: packageVersion() },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
          prompts: { listChanged: true },
        },
        instructions: AGENT_INSTRUCTIONS,
      },
    );
    this.live.add(server);
    server.onclose = () => {
      this.live.delete(server);
    };
    server.setRequestHandler("tools/list", async () => ({ tools: (await this.listTools()) as never }));
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const params = request.params as { name: string; arguments?: Obj; _meta?: { progressToken?: string | number } };
      const token = params._meta?.progressToken;
      const opts: Parameters<ProxyServer["callTool"]>[2] = { signal: ctx.mcpReq.signal };
      if (token !== undefined) {
        opts.onProgress = (p) => {
          ctx.mcpReq
            .notify({ method: "notifications/progress", params: { progressToken: token, ...p } })
            .catch(() => {});
        };
      }
      const result = fitOutputSchema(await this.callTool(params.name, params.arguments ?? {}, opts), this.outputSchemaOf(params.name));
      return server.projectCallToolResult(result as never, this.outputSchemaOf(params.name)) as never;
    });
    server.setRequestHandler("resources/list", async () => {
      await this.waitReady();
      return { resources: (await this.deps.upstream.listResources()) as never };
    });
    server.setRequestHandler("resources/templates/list", async () => {
      await this.waitReady();
      return { resourceTemplates: (await this.deps.upstream.listResourceTemplates()) as never };
    });
    server.setRequestHandler("resources/read", async (request) => {
      await this.waitReady();
      return (await this.deps.upstream.readResource(request.params as Obj)) as never;
    });
    server.setRequestHandler("prompts/list", async () => ({ prompts: (await this.listPrompts()) as never }));
    server.setRequestHandler("prompts/get", async (request) => (await this.getPrompt(request.params as Obj)) as never);
    return server;
  };

  private broadcast(send: (s: Server) => Promise<void>): void {
    for (const s of this.live) {
      send(s).catch(() => {
        // The client may not have finished its handshake yet. It lists tools after that anyway.
      });
    }
  }

  toolsChanged(): void {
    this.broadcast((s) => s.sendToolListChanged());
  }

  promptsChanged(): void {
    this.broadcast((s) => s.sendPromptListChanged());
  }

  resourcesChanged(): void {
    this.broadcast((s) => s.sendResourceListChanged());
  }

  /** Serves over stdio (or the given transport, for tests). */
  serve(transport?: Transport): StdioServerHandle {
    const opts: Parameters<typeof serveStdio>[1] = { onerror: (err) => this.log(`client connection: ${err.message}`) };
    if (transport) opts.transport = transport;
    return serveStdio(this.createServer, opts);
  }
}
