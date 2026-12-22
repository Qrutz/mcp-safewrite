/**
 * One upstream MCP server: stdio or streamable HTTP (with one legacy SSE try).
 * Owns the SDK client, the child process, reconnects and the failure phases of calls.
 */

import { createInterface } from "node:readline";
import { isAbsolute, resolve } from "node:path";
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type FetchLike,
  type jsonSchemaValidator,
  type Transport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { UpstreamError, type ServerConfig, type ToolResult, type UpstreamCallOptions } from "../types.js";
import type { ToolDef } from "../proxy/inject.js";
import { packageVersion } from "../proxy/version.js";
import { classifyCallError, errorCode, errorText } from "./errors.js";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "down" | "closed";

export interface ConnectionOptions {
  /** Directory that a relative `cwd` is resolved against. */
  baseDir?: string;
  /** stdio only: pass the proxy's whole environment to the child, not only the safe default. */
  inheritEnv?: boolean;
  log?: (line: string) => void;
  /** Called with the new tool list after connect, reconnect and list_changed. */
  onTools?: (tools: ToolDef[], serverInfoName: string | undefined) => void;
  onPromptsChanged?: () => void;
  onResourcesChanged?: () => void;
  /** Called when the connection goes up or down. */
  onStatus?: (status: ConnectionStatus, problem: string | undefined) => void;
  connectTimeoutMs?: number;
  /** How long the 2026-07-28 probe waits on stdio before falling back to the 2025 handshake. */
  probeTimeoutMs?: number;
  /** Where the child's stderr goes. Default: the proxy's stderr. */
  stderr?: NodeJS.WritableStream;
}

export const OAUTH_REFUSAL =
  "needs an OAuth sign-in. mcp-safewrite does not run that flow. Use a static token header if the server offers one, or run the server through a stdio bridge that does OAuth (for example mcp-remote) and list that as a stdio upstream.";

/** A JSON Schema validator that accepts everything. The proxy passes results through and never judges them. */
const passThroughValidator: jsonSchemaValidator = {
  getValidator: (() => (input: unknown) => ({ valid: true, data: input, errorMessage: undefined })) as unknown as jsonSchemaValidator["getValidator"],
};

interface CallTicket {
  name: string;
  argsJson: string;
  claimed: boolean;
  written: boolean;
}

interface HttpSeen {
  status?: number;
  challenge?: string;
}

export class UpstreamConnection {
  status: ConnectionStatus = "idle";
  problem: string | undefined;
  /** True when retrying cannot help (OAuth). */
  permanent = false;
  serverInfo: { name: string; version?: string } | undefined;
  era: "legacy" | "modern" | undefined;
  tools: ToolDef[] = [];
  capabilities: { tools?: unknown; resources?: unknown; prompts?: unknown } = {};

  private client: Client | undefined;
  private connecting: Promise<void> | undefined;
  private lastAttempt = 0;
  private tickets: CallTicket[] = [];
  private closing = false;
  private readonly log: (line: string) => void;

  constructor(
    readonly name: string,
    readonly config: ServerConfig,
    private readonly opts: ConnectionOptions = {},
  ) {
    this.log = opts.log ?? ((line) => process.stderr.write(`mcp-safewrite: ${line}\n`));
  }

  get kind(): "stdio" | "http" {
    return this.config.url ? "http" : "stdio";
  }

  /** Connects (or reconnects). Never throws: a failure is recorded in `problem`. */
  connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private isClosed(): boolean {
    return this.status === "closed";
  }

  private setStatus(status: ConnectionStatus, problem: string | undefined): void {
    this.status = status;
    this.problem = problem;
    this.opts.onStatus?.(status, problem);
  }

  private async doConnect(): Promise<void> {
    if (this.status === "closed") return;
    this.lastAttempt = Date.now();
    const old = this.client;
    this.client = undefined;
    if (old) {
      this.closing = true;
      await old.close().catch(() => {});
      this.closing = false;
    }
    this.setStatus("connecting", this.problem);
    try {
      const client = this.kind === "stdio" ? await this.connectStdio() : await this.connectHttp();
      if (this.isClosed()) {
        await client.close().catch(() => {});
        return;
      }
      this.client = client;
      const info = client.getServerVersion();
      this.serverInfo = info ? { name: info.name, version: info.version } : undefined;
      this.era = client.getProtocolEra();
      this.capabilities = (client.getServerCapabilities() ?? {}) as typeof this.capabilities;
      this.setStatus("connected", undefined);
      await this.refreshTools();
    } catch (err) {
      if (this.isClosed()) return;
      const why = this.describeConnectError(err);
      this.setStatus("down", why);
      this.log(`Server "${this.name}" ${why.startsWith("needs") ? why : `could not be connected: ${why}`}`);
    }
  }

  private newClient(mode: "auto" | "legacy"): Client {
    const client = new Client(
      { name: "mcp-safewrite", version: packageVersion() },
      {
        // No sampling, elicitation or roots: the proxy does not pass those through.
        capabilities: {},
        versionNegotiation: mode === "auto" ? { mode: "auto", probe: { timeoutMs: this.opts.probeTimeoutMs ?? 10_000 } } : { mode: "legacy" },
        inputRequired: { autoFulfill: false },
        jsonSchemaValidator: passThroughValidator,
        logger: { warn: (...a: unknown[]) => this.log(`[${this.name}] ${a.map(String).join(" ")}`) },
        listChanged: {
          tools: {
            onChanged: (error, tools) => {
              if (error) {
                this.log(`Server "${this.name}" changed its tools, and listing them again failed: ${errorText(error)}.`);
                return;
              }
              if (tools) this.setTools(tools as unknown as ToolDef[]);
            },
          },
          prompts: { autoRefresh: false, onChanged: () => this.opts.onPromptsChanged?.() },
          resources: { autoRefresh: false, onChanged: () => this.opts.onResourcesChanged?.() },
        },
      },
    );
    client.onclose = () => {
      if (this.closing || this.client !== client) return;
      this.client = undefined;
      if (this.status === "closed") return;
      const why =
        this.kind === "stdio"
          ? "the server process exited. mcp-safewrite starts it again on the next call."
          : "the connection closed. mcp-safewrite connects again on the next call.";
      this.log(`Server "${this.name}": ${why}`);
      this.setStatus("down", why);
    };
    client.onerror = (err) => {
      if (this.closing) return;
      this.log(`[${this.name}] ${errorText(err)}`);
    };
    return client;
  }

  private stdioEnv(): Record<string, string> {
    return buildStdioEnv(this.config.env, this.opts.inheritEnv === true);
  }

  private async connectStdio(): Promise<Client> {
    const params: ConstructorParameters<typeof StdioClientTransport>[0] = {
      command: this.config.command!,
      args: this.config.args ?? [],
      stderr: "pipe",
    };
    params.env = this.stdioEnv();
    if (this.config.cwd) params.cwd = isAbsolute(this.config.cwd) ? this.config.cwd : resolve(this.opts.baseDir ?? process.cwd(), this.config.cwd);
    const transport = new StdioClientTransport(params);
    this.pipeStderr(transport);
    this.trackSends(transport);
    const client = this.newClient("auto");
    await client.connect(transport, { timeout: this.opts.connectTimeoutMs ?? 60_000 });
    return client;
  }

  private pipeStderr(transport: StdioClientTransport): void {
    const stream = transport.stderr;
    if (!stream) return;
    const out = this.opts.stderr ?? process.stderr;
    const rl = createInterface({ input: stream as unknown as NodeJS.ReadableStream });
    rl.on("line", (line) => out.write(`[${this.name}] ${line}\n`));
    rl.on("error", () => {});
  }

  /** Wraps transport.send to know whether a tools/call request left the proxy. */
  private trackSends(transport: Transport): void {
    const original = transport.send.bind(transport);
    transport.send = async (message, options) => {
      let ticket: CallTicket | undefined;
      const m = message as { method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
      if (m.method === "tools/call" && m.id !== undefined) {
        const json = JSON.stringify(m.params?.arguments ?? {});
        ticket = this.tickets.find((t) => !t.claimed && t.name === m.params?.name && t.argsJson === json);
        if (ticket) {
          ticket.claimed = true;
          ticket.written = true;
        }
      }
      try {
        return await original(message, options);
      } catch (err) {
        // Only "there is no process or connection" proves nothing left.
        if (ticket && (/not connected/i.test(errorText(err)) || NEVER_SENT_CODES.has(errorCode(err) ?? ""))) ticket.written = false;
        throw err;
      }
    };
  }

  private async connectHttp(): Promise<Client> {
    const url = new URL(this.config.url!);
    const seen: HttpSeen = {};
    const spy: FetchLike = async (input, init) => {
      const res = await fetch(input, init);
      if (res.status >= 400) {
        seen.status ??= res.status;
        if (res.status === 401) seen.challenge = res.headers.get("www-authenticate") ?? "";
      }
      return res;
    };
    const requestInit: RequestInit = this.config.headers ? { headers: { ...this.config.headers } } : {};
    const timeout = this.opts.connectTimeoutMs ?? 30_000;
    const http = new StreamableHTTPClientTransport(url, { requestInit, fetch: spy });
    this.trackSends(http);
    const client = this.newClient("auto");
    try {
      await client.connect(http, { timeout });
      return client;
    } catch (err) {
      await client.close().catch(() => {});
      if (seen.status === 401 || /\b401\b/.test(errorText(err))) throw new HttpAuthError(seen.challenge ?? "", err);
      if (seen.status === undefined || seen.status < 400 || seen.status >= 500 || seen.status === 403) throw err;
      // A 4xx at connect: the server may only speak the older HTTP+SSE transport. Try that once.
      const firstStatus = seen.status;
      const sseSeen: HttpSeen = {};
      const sseSpy: FetchLike = async (input, init) => {
        const res = await fetch(input, init);
        if (res.status >= 400) {
          sseSeen.status ??= res.status;
          if (res.status === 401) sseSeen.challenge = res.headers.get("www-authenticate") ?? "";
        }
        return res;
      };
      const sse = new SSEClientTransport(url, { requestInit, fetch: sseSpy });
      this.trackSends(sse);
      const legacy = this.newClient("legacy");
      try {
        await legacy.connect(sse, { timeout });
        this.log(`Server "${this.name}" answered HTTP ${firstStatus} to streamable HTTP and was connected over the older HTTP+SSE transport.`);
        return legacy;
      } catch (err2) {
        await legacy.close().catch(() => {});
        if (sseSeen.status === 401) throw new HttpAuthError(sseSeen.challenge ?? "", err2);
        throw new Error(`streamable HTTP failed with HTTP ${firstStatus} (${errorText(err)}), and the older HTTP+SSE transport failed too (${errorText(err2)})`);
      }
    }
  }

  private describeConnectError(err: unknown): string {
    if (err instanceof HttpAuthError) {
      this.permanent = true;
      if (/bearer|resource_metadata|oauth/i.test(err.challenge) || err.challenge === "") {
        return OAUTH_REFUSAL;
      }
      return `answered HTTP 401 (not authorized). Check the token in "headers".`;
    }
    const code = errorCode(err);
    if (this.kind === "stdio" && code === "ENOENT") {
      return `the command "${this.config.command}" was not found. Check "command" and the PATH of mcp-safewrite.`;
    }
    if (this.kind === "stdio" && code === "EACCES") {
      return `the command "${this.config.command}" could not be run (permission denied).`;
    }
    if (code === "ECONNREFUSED") return `nothing answered at ${this.config.url} (connection refused).`;
    if (code === "ENOTFOUND") return `the host of ${this.config.url} was not found.`;
    const text = errorText(err);
    if (/\b403\b/.test(text)) return `the server refused access (HTTP 403). Check the token in "headers".`;
    if (this.kind === "stdio" && /closed|exited|EPIPE/i.test(text)) {
      return `the server process exited before it finished starting (${text}). Its own messages are above, marked [${this.name}].`;
    }
    return `${text}.`;
  }

  private setTools(tools: ToolDef[]): void {
    this.tools = tools;
    this.opts.onTools?.(tools, this.serverInfo?.name);
  }

  private async refreshTools(): Promise<void> {
    const client = this.client;
    if (!client) return;
    if (!this.capabilities.tools) {
      this.setTools([]);
      return;
    }
    try {
      const res = await client.listTools(undefined, { cacheMode: "bypass" });
      this.setTools(res.tools as unknown as ToolDef[]);
    } catch (err) {
      this.log(`Server "${this.name}" is connected, but listing its tools failed: ${errorText(err)}.`);
      this.setTools(this.tools);
    }
  }

  /** For a call: when the server is down, try once to connect again, after a short pause. */
  async ensureConnected(): Promise<Client> {
    if (this.status === "connected" && this.client) return this.client;
    if (this.status === "closed") throw new UpstreamError("not_sent", `Server "${this.name}" is shut down.`);
    if (this.permanent) throw new UpstreamError("not_sent", `Server "${this.name}" ${this.problem ?? "is not available."}`);
    const before = this.problem ?? "it is not connected";
    if (this.connecting) {
      await this.connecting;
    } else {
      const wait = Math.min(1000, Math.max(250, this.lastAttempt + 1000 - Date.now()));
      await new Promise((r) => setTimeout(r, wait));
      if (this.status !== "connected") await this.connect();
    }
    if (this.status === "connected" && this.client) {
      this.log(`Server "${this.name}" is connected again.`);
      return this.client;
    }
    throw new UpstreamError(
      "not_sent",
      `Server "${this.name}" is not connected (${trimDot(before)}). mcp-safewrite tried to connect it again for this call and could not: ${trimDot(this.problem ?? "unknown reason")}. Nothing was sent.`,
    );
  }

  async callTool(tool: string, args: Record<string, unknown>, opts: UpstreamCallOptions): Promise<ToolResult> {
    const client = await this.ensureConnected();
    const ticket: CallTicket = { name: tool, argsJson: JSON.stringify(args), claimed: false, written: false };
    this.tickets.push(ticket);
    try {
      const requestOptions: Parameters<Client["callTool"]>[1] = { timeout: opts.timeoutMs, maxTotalTimeout: opts.timeoutMs };
      if (opts.signal) requestOptions.signal = opts.signal;
      const onProgress = opts.onProgress;
      if (onProgress) {
        requestOptions.onprogress = (p) => {
          const out: { progress: number; total?: number; message?: string } = { progress: p.progress };
          if (p.total !== undefined) out.total = p.total;
          if (p.message !== undefined) out.message = p.message;
          onProgress(out);
        };
      }
      const result = await client.callTool({ name: tool, arguments: args }, requestOptions);
      return result as unknown as ToolResult;
    } catch (err) {
      throw classifyCallError(err, { server: this.name, tool, written: ticket.written, timeoutMs: opts.timeoutMs });
    } finally {
      const i = this.tickets.indexOf(ticket);
      if (i !== -1) this.tickets.splice(i, 1);
    }
  }

  /** The connected client for pass-through requests (resources, prompts). Undefined when down. */
  connectedClient(): Client | undefined {
    return this.status === "connected" ? this.client : undefined;
  }

  async close(): Promise<void> {
    this.status = "closed";
    const c = this.client;
    this.client = undefined;
    this.closing = true;
    if (c) await c.close().catch(() => {});
  }
}

/**
 * The environment of a stdio server. Config mode: the SDK's safe default
 * (HOME, LOGNAME, PATH, SHELL, TERM, USER on Unix), with PATH and HOME always
 * carried over so `npx` works, then the server's own `env`. Zero-config mode
 * (inherit): the proxy's whole environment, then `env`. This matches how
 * clients launch servers.
 */
export function buildStdioEnv(own: Record<string, string> | undefined, inherit: boolean, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base: Record<string, string> = {};
  if (inherit) {
    for (const [k, v] of Object.entries(from)) if (v !== undefined) base[k] = v;
  } else {
    Object.assign(base, from === process.env ? getDefaultEnvironment() : {});
    for (const k of process.platform === "win32" ? ["PATH", "Path", "USERPROFILE", "SYSTEMROOT", "APPDATA"] : ["PATH", "HOME"]) {
      const v = from[k];
      if (v !== undefined) base[k] = v;
    }
  }
  return { ...base, ...own };
}

const NEVER_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

function trimDot(s: string): string {
  return s.replace(/\.\s*$/, "");
}

class HttpAuthError extends Error {
  constructor(
    readonly challenge: string,
    cause: unknown,
  ) {
    super(`HTTP 401: ${errorText(cause)}`);
  }
}
