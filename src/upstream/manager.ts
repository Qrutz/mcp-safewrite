/**
 * All upstream servers of one proxy. Implements UpstreamCaller for core and
 * passes resources and prompts through for the proxy server.
 */

import { UpstreamError, type SafewriteConfig, type ToolResult, type UpstreamCallOptions, type UpstreamCaller } from "../types.js";
import type { ToolDef } from "../proxy/inject.js";
import { UpstreamConnection, type ConnectionOptions, type ConnectionStatus } from "./connection.js";
import { errorText } from "./errors.js";

export interface ManagerEvents {
  onTools?: (server: string, tools: ToolDef[], serverInfoName: string | undefined) => void;
  onStatus?: (server: string, status: ConnectionStatus, problem: string | undefined) => void;
  onPromptsChanged?: (server: string) => void;
  onResourcesChanged?: (server: string) => void;
}

export interface ManagerOptions extends Omit<ConnectionOptions, "onTools" | "onStatus" | "onPromptsChanged" | "onResourcesChanged"> {
  /** stdio servers that get the proxy's whole environment (the zero-config form). */
  inheritEnvFor?: string[];
}

// Loose shapes for pass-through. The proxy does not interpret them.
type Obj = Record<string, unknown>;

export class UpstreamManager implements UpstreamCaller {
  readonly connections = new Map<string, UpstreamConnection>();
  /** Which server a resource URI came from, as of the last listing. */
  private resourceOwner = new Map<string, string>();

  constructor(config: SafewriteConfig, events: ManagerEvents = {}, opts: ManagerOptions = {}) {
    for (const [name, sc] of Object.entries(config.servers)) {
      const co: ConnectionOptions = {
        ...opts,
        inheritEnv: opts.inheritEnvFor?.includes(name) ?? false,
        onTools: (tools, info) => events.onTools?.(name, tools, info),
        onStatus: (status, problem) => events.onStatus?.(name, status, problem),
        onPromptsChanged: () => events.onPromptsChanged?.(name),
        onResourcesChanged: () => events.onResourcesChanged?.(name),
      };
      this.connections.set(name, new UpstreamConnection(name, sc, co));
    }
  }

  /** Connects every server at once. Resolves when each has connected or failed. */
  async connectAll(): Promise<void> {
    await Promise.all([...this.connections.values()].map((c) => c.connect()));
  }

  get(server: string): UpstreamConnection | undefined {
    return this.connections.get(server);
  }

  callTool(server: string, tool: string, args: Record<string, unknown>, opts: UpstreamCallOptions): Promise<ToolResult> {
    const c = this.connections.get(server);
    if (!c) return Promise.reject(new UpstreamError("not_sent", `There is no server named "${server}" in this proxy. Nothing was sent.`));
    return c.callTool(tool, args, opts);
  }

  private connected(): UpstreamConnection[] {
    return [...this.connections.values()].filter((c) => c.connectedClient() !== undefined);
  }

  async listResources(): Promise<Obj[]> {
    const out: Obj[] = [];
    const owners = new Map<string, string>();
    for (const c of this.connected()) {
      if (!c.capabilities.resources) continue;
      try {
        const res = await c.connectedClient()!.listResources(undefined, { cacheMode: "bypass" });
        for (const r of res.resources as unknown as Obj[]) {
          const uri = String(r["uri"]);
          if (!owners.has(uri)) owners.set(uri, c.name);
          out.push(r);
        }
      } catch (err) {
        process.stderr.write(`mcp-safewrite: Server "${c.name}": listing resources failed: ${errorText(err)}.\n`);
      }
    }
    this.resourceOwner = owners;
    return out;
  }

  async listResourceTemplates(): Promise<Obj[]> {
    const out: Obj[] = [];
    for (const c of this.connected()) {
      if (!c.capabilities.resources) continue;
      try {
        const res = await c.connectedClient()!.listResourceTemplates(undefined, { cacheMode: "bypass" });
        out.push(...(res.resourceTemplates as unknown as Obj[]));
      } catch (err) {
        process.stderr.write(`mcp-safewrite: Server "${c.name}": listing resource templates failed: ${errorText(err)}.\n`);
      }
    }
    return out;
  }

  /** Reads from the server that listed the URI, else from each server with resources until one answers. */
  async readResource(params: Obj): Promise<Obj> {
    const uri = String(params["uri"]);
    const owner = this.resourceOwner.get(uri);
    const order = this.connected().filter((c) => c.capabilities.resources);
    order.sort((a, b) => (a.name === owner ? -1 : b.name === owner ? 1 : 0));
    let first: unknown;
    for (const c of order) {
      try {
        return (await c.connectedClient()!.readResource(params as { uri: string }, { cacheMode: "bypass" })) as unknown as Obj;
      } catch (err) {
        first ??= err;
        if (c.name === owner) break;
      }
    }
    throw first ?? new Error(`No connected server has the resource ${uri}.`);
  }

  /** Prompts of every server, each with the server it came from. */
  async listPrompts(): Promise<Array<{ server: string; prompt: Obj }>> {
    const out: Array<{ server: string; prompt: Obj }> = [];
    for (const c of this.connected()) {
      if (!c.capabilities.prompts) continue;
      try {
        const res = await c.connectedClient()!.listPrompts(undefined, { cacheMode: "bypass" });
        for (const p of res.prompts as unknown as Obj[]) out.push({ server: c.name, prompt: p });
      } catch (err) {
        process.stderr.write(`mcp-safewrite: Server "${c.name}": listing prompts failed: ${errorText(err)}.\n`);
      }
    }
    return out;
  }

  async getPrompt(server: string, params: Obj): Promise<Obj> {
    const c = this.connections.get(server);
    const client = c?.connectedClient() ?? (c ? await c.ensureConnected() : undefined);
    if (!client) throw new Error(`There is no server named "${server}".`);
    return (await client.getPrompt(params as { name: string })) as unknown as Obj;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.connections.values()].map((c) => c.close()));
  }
}
