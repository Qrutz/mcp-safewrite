import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { createCore, type CoreInternal } from "../../../src/core/index.js";
import {
  UpstreamError,
  type CoreOptions,
  type PolicySource,
  type ToolPolicy,
  type ToolResult,
  type UpstreamCallOptions,
  type UpstreamCaller,
  type UpstreamFailurePhase,
} from "../../../src/types.js";

export const SERVER = "stub";

export function text(result: ToolResult): string {
  return (result.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => String(b["text"]))
    .join("\n");
}

export function meta(result: ToolResult): Record<string, unknown> {
  return ((result._meta ?? {})["mcp-safewrite"] ?? {}) as Record<string, unknown>;
}

export function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}

type Handler = (args: Record<string, unknown>) => ToolResult;

interface Step {
  /** Wait this long before answering. */
  delayMs?: number;
  /** Reject with an UpstreamError of this phase. With "no_answer" and `afterEffect`, the handler runs first. */
  fail?: UpstreamFailurePhase;
  afterEffect?: boolean;
  /** Answer with isError: true. */
  isError?: boolean;
  /** Do not answer until `release` is called. */
  hold?: boolean;
}

/** An upstream that counts hits per tool and can be slow, fail in each phase, lose the answer, or answer with isError. */
export class FakeUpstream implements UpstreamCaller {
  hits: Record<string, number> = {};
  calls: Array<{ server: string; tool: string; args: Record<string, unknown>; opts: UpstreamCallOptions }> = [];
  private handlers = new Map<string, Handler>();
  private steps = new Map<string, Step[]>();
  private held: Array<{ tool: string; go: () => void }> = [];

  on(tool: string, handler: Handler): this {
    this.handlers.set(tool, handler);
    return this;
  }

  /** Queues behaviour for the next calls of a tool. Calls after the queue is empty answer normally. */
  next(tool: string, ...steps: Step[]): this {
    this.steps.set(tool, [...(this.steps.get(tool) ?? []), ...steps]);
    return this;
  }

  count(tool: string): number {
    return this.hits[tool] ?? 0;
  }

  heldCount(tool?: string): number {
    return this.held.filter((h) => !tool || h.tool === tool).length;
  }

  /** Lets held calls answer. */
  release(tool?: string): void {
    const go = this.held.filter((h) => !tool || h.tool === tool);
    this.held = this.held.filter((h) => !go.includes(h));
    for (const h of go) h.go();
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>, opts: UpstreamCallOptions): Promise<ToolResult> {
    this.hits[tool] = (this.hits[tool] ?? 0) + 1;
    this.calls.push({ server, tool, args: structuredClone(args), opts });
    const step = this.steps.get(tool)?.shift() ?? {};
    const handler = this.handlers.get(tool) ?? ((a: Record<string, unknown>) => ok({ tool, args: a }));
    if (step.fail === "not_sent") throw new UpstreamError("not_sent", "the server is not connected");
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    if (step.hold) {
      await new Promise<void>((resolve, reject) => {
        this.held.push({ tool, go: resolve });
        opts.signal?.addEventListener("abort", () => reject(new UpstreamError("no_answer", "aborted")), { once: true });
      });
    }
    if (step.fail === "answered") throw new UpstreamError("answered", "Invalid params: amount must be positive", -32602);
    if (step.fail === "no_answer") {
      if (step.afterEffect) handler(args);
      throw new UpstreamError("no_answer", "the request timed out");
    }
    const result = handler(args);
    return step.isError ? { content: [{ type: "text", text: "upstream said no" }], isError: true } : result;
  }
}

export function policy(tool: string, over: Partial<ToolPolicy> = {}): ToolPolicy {
  return {
    server: SERVER,
    tool,
    kind: "write",
    kindSource: "default",
    dedupeWindowMs: 10 * 60_000,
    keyWindowMs: 24 * 60 * 60_000,
    approve: false,
    timeoutMs: 5_000,
    upstreamHasIdempotencyKey: false,
    upstreamHasDryRun: false,
    ...over,
  };
}

export class FakePolicies implements PolicySource {
  map = new Map<string, ToolPolicy>();
  problems = new Map<string, string>();
  /** When set: the scope label of every server, as a project would give it. */
  scopeLabel: string | undefined;
  scope(server: string): string | undefined {
    return this.scopeLabel === undefined ? undefined : `${server} (${this.scopeLabel})`;
  }
  constructor(list: ToolPolicy[] = []) {
    for (const p of list) this.set(p);
  }
  set(p: ToolPolicy): this {
    this.map.set(`${p.server}/${p.tool}`, p);
    return this;
  }
  policy(server: string, tool: string): ToolPolicy | undefined {
    return this.map.get(`${server}/${tool}`);
  }
  servers(): string[] {
    return [...new Set([...[...this.map.values()].map((p) => p.server), ...this.problems.keys()])];
  }
  serverProblem(server: string): string | undefined {
    return this.problems.get(server);
  }
  resolveExposedName(name: string): { server: string; tool: string } | undefined {
    for (const p of this.map.values()) if (p.tool === name) return { server: p.server, tool: p.tool };
    return undefined;
  }
  exposedName(_server: string, tool: string): string {
    return tool;
  }
}

export interface Clock {
  t: number;
}

const dirs: string[] = [];
const cores: CoreInternal[] = [];

/** A fresh state directory under the system temp directory. Removed after the test. */
export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "safewrite-core-"));
  dirs.push(d);
  return d;
}

export interface World {
  core: CoreInternal;
  upstream: FakeUpstream;
  policies: FakePolicies;
  clock: Clock;
  dir: string;
  logs: string[];
  call(tool: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  own(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
}

export function makeWorld(
  policies: ToolPolicy[],
  o: { dir?: string; upstream?: FakeUpstream; clock?: Clock; core?: Partial<CoreOptions>; policySource?: FakePolicies; scope?: string } = {},
): World {
  const dir = o.dir ?? tempDir();
  const upstream = o.upstream ?? new FakeUpstream();
  const clock = o.clock ?? { t: 1_800_000_000_000 };
  const source = o.policySource ?? new FakePolicies(policies);
  if (o.scope !== undefined) source.scopeLabel = o.scope;
  const logs: string[] = [];
  const core = createCore({
    stateDir: dir,
    policies: source,
    upstream,
    retentionMs: 30 * 86_400_000,
    approvalWaitMs: 150,
    approvalTimeoutMs: 10 * 60_000,
    notes: true,
    now: () => clock.t,
    pollMs: 10,
    log: (l) => logs.push(l),
    ...o.core,
  });
  cores.push(core);
  return {
    core,
    upstream,
    policies: source,
    clock,
    dir,
    logs,
    call: (tool, args = {}, signal) => core.call({ server: SERVER, tool, args, ...(signal ? { clientSignal: signal } : {}) }),
    own: (name, args = {}) => {
      const t = core.ownTools().find((x) => x.name === name);
      if (!t) throw new Error(`no own tool ${name}`);
      return t.handler(args, {});
    },
  };
}

export async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("condition not reached in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  for (const c of cores.splice(0)) {
    try {
      c.crash();
    } catch {
      /* already closed */
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
