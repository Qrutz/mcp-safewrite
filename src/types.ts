/**
 * The contract between the parts of mcp-safewrite. See DESIGN.md.
 *
 * core/ depends on nothing from the MCP SDK. It sees upstream servers through
 * `UpstreamCaller` and tool rules through `PolicySource`. proxy/ and upstream/ own
 * the SDK. config/ produces `ToolPolicy` values. cli/ and ui/ use `Store` and `Core`.
 */

// ---------------------------------------------------------------------------
// Tool results, as they travel through the proxy
// ---------------------------------------------------------------------------

/** One content block of a tool result. Kept loose: the proxy does not interpret blocks. */
export type ContentBlock = { type: string; [k: string]: unknown };

/** A tools/call result, in the shape the MCP SDK uses. */
export interface ToolResult {
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Config, as written by the user (one JSON file) or shipped as a preset
// ---------------------------------------------------------------------------

/** A value template: a JSON value in which strings may be references like "$args.order_id". */
export type Template = unknown;

export interface ToolCallSpec {
  tool: string;
  args?: Template;
}

export type UndoConfig =
  /** No inverse exists. Undo refuses and lists what stays. */
  | false
  /** Call the inverse tool. */
  | { tool: string; args?: Template }
  /** Capture the prior value with `read` before the write, put it back with `write`. */
  | { restore: { read: ToolCallSpec; write: ToolCallSpec } };

export type DryRunConfig =
  /** The upstream tool has its own dry-run argument. */
  | { arg: string; value?: unknown }
  /** A separate upstream tool validates the call. */
  | { tool: string; args?: Template };

export interface LookupConfig {
  /** A read tool that can tell whether the write happened. */
  tool: string;
  args?: Template;
  /**
   * How to tell. A reference like "$lookup.id" or "$lookup.items.0": the write happened
   * when it resolves to a value that is not null, false, "" or an empty array.
   * Default: the lookup result is not an error and is not empty.
   */
  found?: string;
  /**
   * Milliseconds or a duration, default 60s, counted from when the call was sent. Before
   * this time has passed, a lookup that does not find the write settles nothing: the
   * first call may still be landing. "Found" settles at any time.
   */
  settle?: number | string;
}

export interface ToolConfig {
  kind?: "read" | "write";
  /** Argument names (dot paths allowed) that make a call unique. "One invoice per order" is ["order_id"]. */
  unique?: string[];
  /** Wait for a person before sending. */
  approve?: boolean;
  dryRun?: DryRunConfig;
  undo?: UndoConfig;
  /** Sentences that say what stays in the outside world after this write. Templates allowed. */
  stays?: string[];
  lookup?: LookupConfig;
  /** Extra argument names whose values never reach disk. */
  redact?: string[];
  /** Milliseconds or "90s", "5m". How long to wait for the upstream answer. */
  timeout?: number | string;
  /** Milliseconds or a duration. 0 turns the identical-call rule off for this tool. */
  dedupeWindow?: number | string;
  /** Milliseconds, a duration, or "forever". How long a caller idempotency_key is remembered. Default 24h. */
  keyWindow?: number | string;
  /** One sentence shown to the agent in the tool description. */
  note?: string;
}

export interface ServerConfig {
  // stdio
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  // streamable HTTP
  url?: string;
  headers?: Record<string, string>;
  /** Name of a shipped preset, or false to apply none. Default: detect. */
  preset?: string | false;
  /** Globs of tool names that are reads. */
  reads?: string[];
  /** Globs of tool names that are writes (wins over annotations and presets). */
  writes?: string[];
  /** Default true. False: ignore readOnlyHint. */
  trustAnnotations?: boolean;
  /** "writes": every write on this server waits for approval. */
  approve?: "writes" | false;
  /**
   * Keys and the log of this server are scoped by the server name plus the config file
   * (or, without one, the directory the proxy was started in). A name here replaces that
   * second part, so two projects that both set it share keys for this server.
   */
  scope?: string;
  /** Default true. False: do not add idempotency_key and dry_run to tool schemas. */
  inject?: boolean;
  dedupeWindow?: number | string;
  /** How long a caller idempotency_key is remembered on this server. A duration or "forever". */
  keyWindow?: number | string;
  timeout?: number | string;
  tools?: Record<string, ToolConfig>;
}

export interface SafewriteConfig {
  servers: Record<string, ServerConfig>;
  /** Directory for the SQLite file. Default ~/.mcp-safewrite, or MCP_SAFEWRITE_HOME. */
  state?: string;
  /** "30d", "forever". Default 30d. */
  retention?: string;
  dedupeWindow?: number | string;
  /** How long a caller idempotency_key is remembered. A duration or "forever". Default 24h. */
  keyWindow?: number | string;
  approval?: {
    /** How long one call waits before answering "still pending". Default 45s. */
    wait?: number | string;
    /** When a pending request expires. Default 10m. */
    timeout?: number | string;
  };
  /** Default true. Add the write id note to write results. */
  notes?: boolean;
}

/** A shipped config for one known server. Lives in presets/<name>.json. */
export interface Preset {
  name: string;
  title: string;
  /** How the proxy recognises the server. */
  match: { serverInfoNames?: string[]; packages?: string[]; urls?: string[] };
  /** Honest line: what this preset was tested against. */
  testedAgainst: string;
  /** Version or date of the tool list the preset was written from. */
  toolListSource: string;
  reads?: string[];
  writes?: string[];
  tools?: Record<string, ToolConfig>;
}

// ---------------------------------------------------------------------------
// Resolved policy: what core/ needs to know about one tool
// ---------------------------------------------------------------------------

export type KindSource = "config" | "preset" | "annotation" | "default";

export interface ToolPolicy {
  server: string;
  /** The upstream tool name. */
  tool: string;
  kind: "read" | "write";
  kindSource: KindSource;
  unique?: string[];
  /** 0 means off. Already 0 for read-looking names of unclassified tools. */
  dedupeWindowMs: number;
  /** How long a caller idempotency_key holds. null: it never lets go. */
  keyWindowMs: number | null;
  approve: boolean;
  dryRun?: DryRunConfig;
  /** undefined: nothing declared. false: declared as not undoable. */
  undo?: UndoConfig;
  stays?: string[];
  lookup?: LookupConfig;
  redact?: string[];
  timeoutMs: number;
  /** True when the upstream schema itself has a property of that name. */
  upstreamHasIdempotencyKey: boolean;
  upstreamHasDryRun: boolean;
  /** True when the upstream schema itself has a property named "dryRun". Otherwise the proxy reads dryRun as dry_run. */
  upstreamHasCamelDryRun?: boolean;
}

/** Looks up the policy of a tool. Returns undefined when the server or tool is not known right now. */
export interface PolicySource {
  policy(server: string, tool: string): ToolPolicy | undefined;
  /** Server names this proxy instance is connected to or configured with. */
  servers(): string[];
  /** Why a server is not available, when it is not. */
  serverProblem(server: string): string | undefined;
  /** The tool name the agent sees (unchanged unless two servers collide) to the upstream server and tool. */
  resolveExposedName(name: string): { server: string; tool: string } | undefined;
  /** The name the agent sees for an upstream tool. Falls back to the upstream name when the tool is gone. */
  exposedName(server: string, tool: string): string;
  /**
   * The scope of a server in words: the server name plus where it is configured, for
   * example `billing (config /home/ann/shop/safewrite.json)`. Keys and the proxy's own
   * tools are limited to the scopes of this proxy. Without this method the scope is
   * the server name.
   */
  scope?(server: string): string | undefined;
}

// ---------------------------------------------------------------------------
// Upstream calls, as core/ sees them
// ---------------------------------------------------------------------------

/**
 * How an upstream call ended when it did not return a result.
 *  - "not_sent":  the request never left (not connected, spawn failed). Safe to retry.
 *  - "answered":  the upstream answered with a JSON-RPC error. It saw the call and refused it.
 *  - "no_answer": the request left and no answer came (timeout, connection closed). Unknown outcome.
 */
export type UpstreamFailurePhase = "not_sent" | "answered" | "no_answer";

export class UpstreamError extends Error {
  constructor(
    public readonly phase: UpstreamFailurePhase,
    message: string,
    public readonly code?: number,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

export interface UpstreamCallOptions {
  timeoutMs: number;
  /** Abort gives up waiting. For writes core never passes a signal tied to the client. */
  signal?: AbortSignal;
  onProgress?: (progress: { progress: number; total?: number; message?: string }) => void;
}

export interface UpstreamCaller {
  /** Resolves with the tool result (which may have isError: true). Rejects only with UpstreamError. */
  callTool(server: string, tool: string, args: Record<string, unknown>, opts: UpstreamCallOptions): Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// The log
// ---------------------------------------------------------------------------

export type WriteStatus =
  /** Waiting for a person. Holds its key. */
  | "pending"
  /** Approved, not yet sent. Holds its key. */
  | "approved"
  /** Sent, waiting for the answer. Holds its key. */
  | "running"
  /** Answered without error. Holds its key until undone. */
  | "ok"
  /** Answered with an error, or never sent. Key freed. */
  | "failed"
  /** Sent, no answer. Holds its key until resolved. */
  | "unknown"
  /** A person said no. Nothing sent. Key freed. */
  | "rejected"
  /** Nobody decided in time. Nothing sent. Key freed. */
  | "expired"
  /** A native dry run. Never holds a key. */
  | "dry_run";

export type KeySource = "caller" | "unique" | "auto";

export interface WriteRecord {
  id: string;
  kind: "call" | "undo";
  server: string;
  tool: string;
  status: WriteStatus;
  /** Redacted. Null after retention removed it. */
  args: Record<string, unknown> | null;
  /** Redacted, possibly cut. Null when there is none. */
  result: ToolResult | null;
  /** True when the stored result is not the whole result (cut, binary dropped, redacted). */
  resultPartial: boolean;
  /** A sentence: why it failed, why it is unknown, why it was rejected. */
  detail: string | null;
  key: string | null;
  keySource: KeySource | null;
  /** In words, what the key stands for: `order_id "O-1001"`. */
  keyLabel: string | null;
  holdsKey: boolean;
  /** HMAC of the unredacted arguments. */
  argsHash: string;
  createdAt: number;
  sentAt: number | null;
  finishedAt: number | null;
  /** For kind "undo": the write it undoes. */
  undoes: string | null;
  /** For kind "call": the undo row that undid it, once that undo is ok. */
  undoneBy: string | null;
  /** Captured before the write for restore-style undo. Redacted. */
  prior: unknown | null;
  /** Captured after the write for restore-style undo. Redacted. */
  after: unknown | null;
  approval: {
    required: boolean;
    expiresAt: number | null;
    decidedAt: number | null;
    decision: "approved" | "rejected" | null;
    decidedBy: string | null;
    reason: string | null;
  };
  /** The proxy instance that is sending or watching this row. */
  instance: string | null;
  /** How many times this row answered a repeat. */
  replays: number;
  /** The scope in words (server and where it is configured). Null for rows written before scopes. */
  scopeLabel: string | null;
  /** The lookup tool's answer, for a write whose own answer was lost and that the lookup found. */
  lookupResult?: ToolResult | null;
}

export interface WriteFilter {
  server?: string;
  tool?: string;
  status?: WriteStatus | WriteStatus[];
  limit?: number;
  /** Only rows created after this time (ms). */
  since?: number;
  includeDryRuns?: boolean;
}

/**
 * What cli/ and ui/ may do to the log without a running proxy. core/ implements it
 * on SQLite. Every method is synchronous and safe across processes.
 */
export interface Store {
  get(id: string): WriteRecord | undefined;
  list(filter?: WriteFilter): WriteRecord[];
  /** pending -> approved. Returns the row, or a sentence that says why not. */
  approve(id: string, by: string): WriteRecord | { refused: string };
  /** pending -> rejected. Frees the key. */
  reject(id: string, by: string, reason?: string): WriteRecord | { refused: string };
  /** unknown -> ok ("happened") or failed ("did_not_happen"). */
  resolve(id: string, outcome: "happened" | "did_not_happen", by: string): WriteRecord | { refused: string };
  /**
   * A finished write stops holding its key, so the same call can be sent again. The write
   * stays in the log as done. Who and when go into the row's detail. Refused for a row
   * that holds no key, and for running, pending, approved and unknown rows.
   */
  release(id: string, by: string): WriteRecord | { refused: string };
  /** True when the proxy instance that made a row has a fresh heartbeat, so an approval is acted on at once. */
  isWatched(id: string): boolean;
  /** Turns pending rows past their time into expired, running rows of dead instances into unknown. */
  sweep(now?: number): void;
  /** Deletes or strips rows past retention. */
  prune(now?: number): { stripped: number; deleted: number };
  close(): void;
}

// ---------------------------------------------------------------------------
// Core: the write pipeline
// ---------------------------------------------------------------------------

export interface CallRequest {
  server: string;
  tool: string;
  /** Arguments as the agent sent them, proxy arguments included. */
  args: Record<string, unknown>;
  /** Fires when the client cancelled or went away. Reads stop. Writes go on in the background. */
  clientSignal?: AbortSignal;
  onProgress?: UpstreamCallOptions["onProgress"];
}

export interface UndoRequest {
  id: string;
  dryRun?: boolean;
  /** The CLI sets this: a person at the terminal may undo a write of any scope the config can reach. */
  anyScope?: boolean;
  /**
   * The CLI sets this: a person runs the undo in a terminal. The answers name commands,
   * not agent tools. An undo that needs approval waits until it is approved, rejected or
   * expired, however long that takes.
   */
  person?: {
    /** Called once with the lines to print when the undo starts to wait for approval. */
    onWaiting(text: string): void;
    /** Fires on Ctrl-C. The wait stops and the request stays pending. */
    signal?: AbortSignal;
  };
}

/** One of the proxy's own tools, ready to be listed and called. */
export interface OwnTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  handler(args: Record<string, unknown>, ctx: { clientSignal?: AbortSignal }): Promise<ToolResult>;
}

export interface Core {
  /** Any upstream tool call from the agent, read or write. Never throws for a refusal: refusals are results with isError. */
  call(req: CallRequest): Promise<ToolResult>;
  /** The undo pipeline. Used by the undo_write tool and by the CLI. */
  undo(req: UndoRequest): Promise<ToolResult>;
  /** The proxy's own tools: recent_writes, undo_write, approval_status, preview_write, resolve_write. */
  ownTools(): OwnTool[];
  readonly store: Store;
  /** Waits for in-flight writes to settle (up to graceMs), marks the rest unknown, stops timers, closes the store. */
  shutdown(graceMs?: number): Promise<void>;
}

export interface CoreOptions {
  /** Directory of the SQLite file. */
  stateDir: string;
  policies: PolicySource;
  upstream: UpstreamCaller;
  retentionMs: number | null;
  approvalWaitMs: number;
  approvalTimeoutMs: number;
  /** Add the write id note to write results. */
  notes: boolean;
  /** For tests. */
  now?: () => number;
  /** How often rows are polled while waiting on another process or on a person. Default 250 ms. */
  pollMs?: number;
  /** Where warnings go. Default stderr. Never stdout: stdout is the MCP channel. */
  log?: (line: string) => void;
}

/** Names of the arguments the proxy adds to write tools. */
export const KEY_ARG = "idempotency_key";
export const DRY_RUN_ARG = "dry_run";
/** Models often write camelCase. Read as dry_run when the upstream tool has no argument of this name. */
export const DRY_RUN_ALIAS = "dryRun";

/** Names of the proxy's own tools. */
export const OWN_TOOL_NAMES = ["recent_writes", "undo_write", "approval_status", "preview_write", "resolve_write"] as const;

export const DEFAULTS = {
  dedupeWindowMs: 10 * 60_000,
  /** How long a caller idempotency_key is remembered. */
  keyWindowMs: 24 * 60 * 60_000,
  writeTimeoutMs: 5 * 60_000,
  readTimeoutMs: 60_000,
  approvalWaitMs: 45_000,
  approvalTimeoutMs: 10 * 60_000,
  retentionMs: 30 * 24 * 60 * 60_000,
  maxStoredResultBytes: 256 * 1024,
  heartbeatMs: 2_000,
  /** An instance with no heartbeat for this long is dead. */
  instanceDeadMs: 10_000,
  /** How long after a call was sent a lookup's "not found" is not yet taken as "did not happen". */
  lookupSettleMs: 60_000,
} as const;
