/**
 * End to end harness: runs the built proxy (`node dist/cli/main.js`) as a child
 * process in front of the stub servers, with all state in one temp directory.
 *
 * Every Sandbox owns a temp dir with:
 *   state/            the proxy's state dir (MCP_SAFEWRITE_HOME and --state)
 *   payments.json     payments stub data       payments.hits  its received calls
 *   email.json        email stub data          email.hits     its received calls
 *   control.json      fault rules for both stubs
 *   pids              pids of every stub process started for this sandbox
 *
 * `sandbox.cleanup()` kills every proxy, admin command and stub it started.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CLI = join(ROOT, "dist/cli/main.js");
export const STUBS = join(ROOT, "test/stubs");
export const PAYMENTS_STUB = join(STUBS, "payments-server.mjs");
export const EMAIL_STUB = join(STUBS, "email-server.mjs");
export const PAYMENTS_HTTP_STUB = join(STUBS, "payments-http.mjs");

export type Era = "legacy" | "modern";
export const ERAS: Era[] = ["legacy", "modern"];

export interface ToolResultLike {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface Hit {
  t: number;
  pid: number;
  tool: string;
  args: Record<string, unknown>;
  fault?: string;
}

export interface FaultRule {
  tool?: string;
  mode: "delay" | "hang" | "exit" | "is_error" | "rpc_error" | "fail" | "exit_before" | "drop";
  times?: number;
  ms?: number;
  match?: Record<string, unknown>;
  message?: string;
}

/** Why the e2e suite cannot run, or undefined when it can. Checked once per file. */
export function proxyUnavailable(): string | undefined {
  if (!existsSync(CLI)) return `the proxy is not built (${CLI} is missing). Run npm run build.`;
  return undefined;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 15_000, stepMs = 50): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await sleep(stepMs);
  }
}

/** All text blocks of a result, joined by newlines. */
export function textOf(r: ToolResultLike | undefined): string {
  return (r?.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => String(b.text ?? ""))
    .join("\n");
}

/**
 * The upstream's own answer: the first text block that parses as JSON. The
 * proxy adds its own note as a text block (after the answer on a first call,
 * before it on a replay), so the position is not fixed.
 */
export function jsonOf<T = any>(r: ToolResultLike): T {
  for (const b of r.content ?? []) {
    if (b.type !== "text") continue;
    try {
      return JSON.parse(String(b.text)) as T;
    } catch {
      // the proxy's note
    }
  }
  throw new Error(`No JSON text block in ${JSON.stringify(r)}`);
}

/** The write id the proxy put in its note (w_ + 8 chars), if any. */
export function writeIdOf(r: ToolResultLike | string): string | undefined {
  const fromMeta = typeof r === "string" ? undefined : findWriteIdInMeta(r._meta);
  if (fromMeta) return fromMeta;
  const t = typeof r === "string" ? r : textOf(r);
  return /\bw_[A-Za-z0-9_-]{8}\b/.exec(t)?.[0];
}

export function allWriteIds(t: string): string[] {
  return [...new Set(t.match(/\bw_[A-Za-z0-9_-]{8}\b/g) ?? [])];
}

function findWriteIdInMeta(meta: Record<string, unknown> | undefined): string | undefined {
  const m = meta?.["mcp-safewrite"] as Record<string, unknown> | undefined;
  if (!m) return undefined;
  for (const k of ["id", "writeId", "write_id"]) if (typeof m[k] === "string") return m[k] as string;
  return undefined;
}

export class ProxyHandle {
  stderrText = "";
  toolListChanges = 0;

  constructor(
    readonly name: string,
    readonly client: Client,
    readonly transport: StdioClientTransport,
    readonly era: Era,
  ) {}

  get pid(): number | null {
    return this.transport.pid;
  }

  async listTools() {
    return (await this.client.listTools()).tools;
  }

  /** Waits until the proxy lists this upstream tool, that is until its server is connected. */
  async ready(tool: string, timeoutMs = 15_000): Promise<void> {
    await waitFor(async () => (await this.listTools()).some((t) => t.name === tool), `${this.name} to list ${tool}`, timeoutMs, 100);
  }

  async call(name: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<ToolResultLike> {
    return (await this.client.callTool({ name, arguments: args }, { timeout: timeoutMs })) as ToolResultLike;
  }

  /** Calls a tool and returns its text. Throws if the result is an error, unless allowError. */
  async text(name: string, args: Record<string, unknown> = {}, allowError = false): Promise<string> {
    const r = await this.call(name, args);
    if (r.isError && !allowError) throw new Error(`${name} answered isError: ${textOf(r)}`);
    return textOf(r);
  }

  /** SIGKILL, no goodbye. The client side sees the connection drop. */
  async kill(): Promise<void> {
    const pid = this.pid;
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
      await waitFor(() => !isAlive(pid), `proxy ${pid} to die`, 5_000);
    }
    await this.client.close().catch(() => {});
  }

  async close(): Promise<void> {
    const pid = this.pid;
    await this.client.close().catch(() => {});
    if (pid && isAlive(pid)) {
      await sleep(200);
      if (isAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    }
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface StartOptions {
  /** A config object. Written to the sandbox as JSON and passed with --config. */
  config?: Record<string, unknown>;
  /** Raw CLI arguments instead of --config (for zero-config mode). */
  args?: string[];
  era?: Era;
  env?: Record<string, string>;
  /** Pass --state too (default false: the config's "state" and MCP_SAFEWRITE_HOME carry it). */
  stateFlag?: boolean;
  name?: string;
  /** Wait for a tools/list_changed from the proxy and count it. */
  trackListChanged?: boolean;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class Sandbox {
  readonly dir: string;
  readonly stateDir: string;
  readonly control: string;
  readonly pidsFile: string;
  private proxies: ProxyHandle[] = [];
  private children = new Set<ChildProcess>();
  private configCount = 0;
  private configFiles = new Map<string, string>();

  private constructor(dir: string) {
    this.dir = dir;
    this.stateDir = join(dir, "state");
    this.control = join(dir, "control.json");
    this.pidsFile = join(dir, "pids");
    mkdirSync(this.stateDir, { recursive: true });
  }

  static create(label = "e2e"): Sandbox {
    return new Sandbox(mkdtempSync(join(tmpdir(), `msw-${label}-`)));
  }

  path(name: string): string {
    return join(this.dir, name);
  }

  /** Environment for a stub: its data file, hits file, the shared control file and the pids file. */
  stubEnv(kind: "payments" | "email", extra: Record<string, string> = {}): Record<string, string> {
    return {
      STUB_STATE: this.path(`${kind}.json`),
      STUB_HITS: this.path(`${kind}.hits`),
      STUB_CONTROL: this.control,
      STUB_PIDS: this.pidsFile,
      ...extra,
    };
  }

  /** A server entry for the config file that runs the payments stub. */
  payments(extra: Record<string, unknown> = {}, env: Record<string, string> = {}): Record<string, unknown> {
    return { command: process.execPath, args: [PAYMENTS_STUB], env: this.stubEnv("payments", env), ...extra };
  }

  email(extra: Record<string, unknown> = {}, env: Record<string, string> = {}): Record<string, unknown> {
    return { command: process.execPath, args: [EMAIL_STUB], env: this.stubEnv("email", env), ...extra };
  }

  /**
   * The same config is the same file, as in real use: a proxy that restarts, and two
   * proxies of one project, read one config file. The path of that file is part of the
   * scope of its servers, so a new file would be another project.
   */
  writeConfig(config: Record<string, unknown>): string {
    const text = JSON.stringify(config, null, 2);
    const have = this.configFiles.get(text);
    if (have) return have;
    const file = this.path(`config-${++this.configCount}.json`);
    writeFileSync(file, text);
    this.configFiles.set(text, file);
    return file;
  }

  hits(kind: "payments" | "email" = "payments", tool?: string): Hit[] {
    const file = this.path(`${kind}.hits`);
    if (!existsSync(file)) return [];
    const rows = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Hit);
    return tool ? rows.filter((h) => h.tool === tool) : rows;
  }

  hitCount(tool: string, kind: "payments" | "email" = "payments"): number {
    return this.hits(kind, tool).length;
  }

  /** The stub's own data, as the upstream sees it. */
  data<T = any>(kind: "payments" | "email" = "payments"): T {
    const file = this.path(`${kind}.json`);
    if (!existsSync(file)) return (kind === "payments" ? { invoices: {}, charges: {}, customers: {} } : { outbox: [] }) as T;
    return JSON.parse(readFileSync(file, "utf8")) as T;
  }

  setFaults(rules: FaultRule[]): void {
    writeFileSync(this.control, JSON.stringify({ rules }, null, 2));
  }

  clearFaults(): void {
    this.setFaults([]);
  }

  async start(opts: StartOptions = {}): Promise<ProxyHandle> {
    const era = opts.era ?? "legacy";
    const args: string[] = [CLI];
    if (opts.config) {
      const config = { state: this.stateDir, ...opts.config };
      args.push("--config", this.writeConfig(config));
    }
    if (opts.stateFlag === true) {
      // Flags before a "--" separator belong to the proxy.
      args.push("--state", this.stateDir);
    }
    if (opts.args) args.push(...opts.args);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
    Object.assign(env, { MCP_SAFEWRITE_HOME: this.stateDir, NO_COLOR: "1" }, opts.env ?? {});

    const transport = new StdioClientTransport({ command: process.execPath, args, env, cwd: ROOT, stderr: "pipe" });
    const name = opts.name ?? `proxy-${this.proxies.length + 1}`;
    let handleRef: ProxyHandle | undefined;
    const client = new Client(
      { name: "msw-e2e", version: "1.0.0" },
      {
        versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
        listChanged: {
          tools: {
            onChanged: () => {
              if (handleRef) handleRef.toolListChanges++;
            },
          },
        },
      },
    );
    const handle = new ProxyHandle(name, client, transport, era);
    handleRef = handle;
    transport.stderr?.on("data", (d: Buffer) => {
      handle.stderrText += d.toString();
      if (process.env.MSW_E2E_VERBOSE) process.stderr.write(`[${name}] ${d}`);
    });
    this.proxies.push(handle);
    try {
      await client.connect(transport, { timeout: 20_000 });
    } catch (e) {
      throw new Error(`Proxy did not start: ${(e as Error).message}\nstderr:\n${handle.stderrText}`);
    }
    return handle;
  }

  track(child: ChildProcess): void {
    this.children.add(child);
    child.on("exit", () => this.children.delete(child));
  }

  /** Runs `mcp-safewrite <args>` with this sandbox's state dir, stdin not a terminal. */
  cli(args: string[], timeoutMs = 20_000): Promise<CliResult> {
    return new Promise((resolvePromise, reject) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
      env.MCP_SAFEWRITE_HOME = this.stateDir;
      env.NO_COLOR = "1";
      const child = spawn(process.execPath, [CLI, ...args, "--state", this.stateDir], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
      this.children.add(child);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`mcp-safewrite ${args.join(" ")} did not finish in ${timeoutMs} ms\n${stdout}\n${stderr}`));
      }, timeoutMs);
      child.on("close", (code) => {
        clearTimeout(timer);
        this.children.delete(child);
        resolvePromise({ code, stdout, stderr });
      });
    });
  }

  approve(id: string) {
    return this.cli(["approve", id, "--force"]);
  }

  reject(id: string, reason = "not now") {
    return this.cli(["reject", id, "--reason", reason, "--force"]);
  }

  resolveWrite(id: string, outcome: "happened" | "not-happened") {
    return this.cli(["resolve", id, outcome]);
  }

  /** The log as records, through `mcp-safewrite log --json`. */
  async log(extra: string[] = []): Promise<any[]> {
    const r = await this.cli(["log", "--json", "--limit", "200", ...extra]);
    if (r.code !== 0) throw new Error(`log --json failed (${r.code}): ${r.stderr}`);
    const parsed = JSON.parse(r.stdout || "[]");
    if (Array.isArray(parsed)) return parsed;
    for (const k of ["writes", "records", "rows", "items"]) if (Array.isArray(parsed[k])) return parsed[k];
    throw new Error(`Unexpected log --json shape: ${r.stdout.slice(0, 300)}`);
  }

  async record(id: string): Promise<any> {
    const r = await this.cli(["log", id, "--json"]);
    if (r.code !== 0) throw new Error(`log ${id} --json failed (${r.code}): ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    if (Array.isArray(parsed)) return parsed[0];
    return parsed.record ?? parsed.write ?? parsed;
  }

  async status(id: string): Promise<string> {
    return (await this.record(id))?.status;
  }

  /** Raw bytes of every SQLite file in the state dir (db, wal, shm, journal). */
  stateBytes(): Buffer {
    const parts: Buffer[] = [];
    for (const f of listFiles(this.stateDir)) parts.push(readFileSync(f));
    return Buffer.concat(parts);
  }

  async cleanup(): Promise<void> {
    await Promise.all(this.proxies.map((p) => p.close().catch(() => {})));
    for (const c of this.children) c.kill("SIGKILL");
    this.killStubs();
    if (!process.env.MSW_E2E_KEEP) {
      // A child that is still shutting down can write into the directory while it is being
      // removed. A leftover temp directory is harmless, so cleanup never fails a test.
      try {
        rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* left for the OS to clean */
      }
    }
  }

  killStubs(): void {
    if (!existsSync(this.pidsFile)) return;
    for (const line of readFileSync(this.pidsFile, "utf8").split("\n")) {
      const pid = Number(line);
      if (pid > 0 && isAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    }
  }
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

/** A started HTTP stub: its URL and a stop function. */
export async function startHttpStub(sb: Sandbox, env: Record<string, string> = {}): Promise<{ url: string; port: number; stop: () => void }> {
  const child = spawn(process.execPath, [PAYMENTS_HTTP_STUB], {
    env: { ...process.env, ...sb.stubEnv("payments"), ...env } as Record<string, string>,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise<number>((res, rej) => {
    let out = "";
    const timer = setTimeout(() => rej(new Error("HTTP stub did not print its port")), 10_000);
    child.stdout!.on("data", (d) => {
      out += d;
      const m = /PORT=(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        res(Number(m[1]));
      }
    });
    child.on("exit", (code) => rej(new Error(`HTTP stub exited with ${code}`)));
  });
  sb.track(child);
  return { url: `http://127.0.0.1:${port}/mcp`, port, stop: () => child.kill("SIGKILL") };
}
