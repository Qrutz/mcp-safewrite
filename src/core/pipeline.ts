/**
 * The write pipeline: every upstream tool call from the agent goes through `Engine.call`.
 *
 * Reads are forwarded and nothing else. A write becomes a row in the log first. The
 * insert of that row decides who sends (see `SqliteStore.claim`). What the caller gets
 * back depends on the row: a fresh result, a replay, a wait, or a refusal in words.
 */
import type { CallRequest, Core, CoreOptions, OwnTool, ToolPolicy, ToolResult, UndoRequest, UpstreamCallOptions } from "../types.js";
import { DEFAULTS, DRY_RUN_ALIAS, DRY_RUN_ARG, KEY_ARG, UpstreamError } from "../types.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { dryRunCall } from "./dryrun.js";
import { deriveKey, digest, digestInput, type DerivedKey } from "./keys.js";
import { META_KEY, ago, iso, refuse, resultText, say, short, span, when, withNote } from "./messages.js";
import { buildOwnTools } from "./own-tools.js";
import { describeMissing, storeArgs, storeSnapshot } from "./redact.js";
import { SqliteStore, newInstanceId, type WriteRow } from "./store.js";
import { resolveTemplate, resultData, resultIsEmpty } from "./template.js";
import { canonical, checkRestoreStill, runUndo, undoAnswer, undoAvailability } from "./undo.js";

/** A write call after the proxy's own two arguments were taken out. */
export interface ParsedCall {
  /** Arguments without idempotency_key and dry_run. The request digest is made from these. */
  baseArgs: Record<string, unknown>;
  /** Arguments as they go upstream. */
  forwardArgs: Record<string, unknown>;
  dryRun: boolean;
  argsHash: string;
  key: DerivedKey | null;
}

/** How a call that this process sent ended. `live` is the upstream's own result, not the stored copy. */
export interface SendOutcome {
  row: WriteRow;
  live?: ToolResult;
}

/** `Core` plus what tests and the other core files need. */
export interface CoreInternal extends Core {
  readonly store: SqliteStore;
  readonly instanceId: string;
  /** Stops as a killed process would: timers stop, the file closes, no row is touched. For tests. */
  crash(): void;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Ends a sentence with a full stop when it has none. */
export function sentence(s: string | null | undefined): string {
  const t = (s ?? "").trim();
  if (t === "") return "";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function failurePhase(e: unknown): "not_sent" | "answered" | "no_answer" | undefined {
  if (e instanceof UpstreamError) return e.phase;
  const phase = isObject(e) ? e["phase"] : undefined;
  return phase === "not_sent" || phase === "answered" || phase === "no_answer" ? phase : undefined;
}

function parseFlag(v: unknown): boolean | "bad" {
  if (v === undefined || v === null || v === false || v === "" || v === 0) return false;
  if (v === true || v === 1) return true;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true" || t === "1" || t === "yes") return true;
    if (t === "false" || t === "0" || t === "no") return false;
  }
  return "bad";
}

const MAX_ROUNDS = 6;

/**
 * What a printed admin command needs after it to reach this log: nothing for the default
 * directory, else ` --state DIR`. A command hint without it would point at another log.
 */
export function stateFlagFor(stateDir: string): string {
  if (stateDir === join(homedir(), ".mcp-safewrite")) return "";
  return ` --state ${/^[A-Za-z0-9_@%+=:,./-]+$/.test(stateDir) ? stateDir : `'${stateDir.replace(/'/g, `'\\''`)}'`}`;
}

export class Engine {
  readonly store: SqliteStore;
  readonly instance = newInstanceId();
  readonly policies: CoreOptions["policies"];
  readonly upstream: CoreOptions["upstream"];
  readonly opts: CoreOptions;
  readonly pollMs: number;
  closed = false;
  /** Set at the start of shutdown: no new calls are taken while the ones in flight finish. */
  closing = false;

  /** Calls this process is sending right now, by write id. */
  private readonly inflight = new Map<string, Promise<SendOutcome>>();
  /** The real arguments of calls that wait for approval. The log holds a redacted copy. */
  private readonly pendingArgs = new Map<string, Record<string, unknown>>();
  private readonly watchers = new Map<string, Promise<void>>();
  /** Results of approved calls this process sent, kept a while for the caller that asks next. */
  private readonly sent = new Map<string, SendOutcome>();
  /** Why the last try to send an approved call did not leave the proxy, by write id. */
  private readonly notSent = new Map<string, string>();
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private readonly sleepers = new Set<() => void>();
  private tools: OwnTool[] | undefined;
  /** Outcomes the log could not take (disk full, file locked). Kept for waiters and tried again. */
  private readonly unrecorded = new Map<string, { outcome: SendOutcome; finish: Parameters<SqliteStore["finish"]>[2] }>();
  private readonly scopes = new Map<string, { id: string; label: string }>();
  /** Goes after every admin command the proxy prints, so the command reaches this log. */
  readonly stateFlag: string;

  constructor(opts: CoreOptions) {
    this.opts = opts;
    this.stateFlag = stateFlagFor(opts.stateDir);
    this.policies = opts.policies;
    this.upstream = opts.upstream;
    this.pollMs = Math.max(5, opts.pollMs ?? 250);
    this.store = new SqliteStore(opts.stateDir, { ...(opts.now ? { now: opts.now } : {}), retentionMs: opts.retentionMs });
    this.store.registerInstance(this.instance);
    // Rows left running by a proxy that is gone become unknown. Pending rows past their time expire.
    this.store.sweep();
    this.safely(() => this.store.prune());
    const beat = setInterval(
      () =>
        this.safely(() => {
          this.store.beat(this.instance);
          this.flushUnrecorded();
        }),
      DEFAULTS.heartbeatMs,
    );
    beat.unref();
    this.timers.add(beat);
    const tidy = setInterval(
      () =>
        this.safely(() => {
          this.store.sweep();
          this.store.prune();
        }),
      60 * 60_000,
    );
    tidy.unref();
    this.timers.add(tidy);
  }

  now(): number {
    return this.store.now();
  }

  log(line: string): void {
    try {
      (this.opts.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`mcp-safewrite: ${line}`);
    } catch {
      /* a log that fails must not fail a call */
    }
  }

  private safely(fn: () => void): void {
    if (this.closed || this.store.db.closed) return;
    try {
      fn();
    } catch (e) {
      this.log(`background step failed: ${errorText(e)}`);
    }
  }

  /** Resolves after `ms`, or sooner when the signal fires or the core shuts down. */
  sleep(ms: number, o: { signal?: AbortSignal | undefined; background?: boolean } = {}): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.closed || o.signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(t);
        this.sleepers.delete(done);
        o.signal?.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, ms);
      if (o.background) t.unref();
      this.sleepers.add(done);
      o.signal?.addEventListener("abort", done, { once: true });
    });
  }

  // ---------------------------------------------------------------------------
  // Entry
  // ---------------------------------------------------------------------------

  async call(req: CallRequest): Promise<ToolResult> {
    if (this.closed || this.closing) return refuse("The proxy is shutting down. Nothing was sent. Send the call again when it is back.");
    const policy = this.policies.policy(req.server, req.tool);
    if (!policy) return refuse(this.unavailable(req.server, req.tool));
    const args = isObject(req.args) ? req.args : {};
    if (policy.kind === "read") return this.callRead(req, policy, args);
    try {
      return await this.callWrite(req, policy, args);
    } catch (e) {
      this.log(`write ${req.tool} on ${req.server} hit an internal error: ${errorText(e)}`);
      return refuse(
        `mcp-safewrite hit an internal error: ${sentence(errorText(e))} Call recent_writes to see whether this call was logged before you send it again.`,
      );
    }
  }

  unavailable(server: string, tool: string): string {
    const problem = this.policies.serverProblem(server);
    if (problem) return `Server "${server}" is not connected: ${sentence(problem)} Nothing was sent. Try again when it is back.`;
    if (!this.policies.servers().includes(server)) return `No server named "${server}" is configured. Nothing was sent.`;
    return `Server "${server}" has no tool named "${tool}" right now. Nothing was sent.`;
  }

  // ---------------------------------------------------------------------------
  // Scopes
  // ---------------------------------------------------------------------------

  /**
   * The scope of a server: a short HMAC of its label (the server name plus where it is
   * configured). Keys hold inside one scope, so two projects that share the state
   * directory and a server name do not answer each other's calls.
   */
  scopeOf(server: string): { id: string; label: string } {
    const label = this.policies.scope?.(server) ?? server;
    const have = this.scopes.get(server);
    if (have && have.label === label) return have;
    const made = { id: digest(this.store.secret, ["scope", label]).slice(0, 16), label };
    this.scopes.set(server, made);
    return made;
  }

  /** The scopes of every server this proxy has. */
  ownScopes(): string[] {
    return [...new Set(this.policies.servers().map((s) => this.scopeOf(s).id))];
  }

  /** True when a row belongs to this proxy: one of its scopes, or a row from before scopes for one of its servers. */
  inScope(row: WriteRow): boolean {
    if (row.scope === "") return true;
    return this.ownScopes().includes(row.scope);
  }

  /** A row by id, when this proxy may see it. */
  ownRow(id: string): WriteRow | undefined {
    const row = this.store.getRow(id);
    return row && this.inScope(row) ? row : undefined;
  }

  /** Reads are forwarded as they are, stop when the client stops, and are not logged. */
  private callRead(req: CallRequest, policy: ToolPolicy, args: Record<string, unknown>): Promise<ToolResult> | ToolResult {
    if (!policy.upstreamHasDryRun && Object.prototype.hasOwnProperty.call(args, DRY_RUN_ARG) && parseFlag(args[DRY_RUN_ARG]) !== false) {
      return refuse(`"${req.tool}" is a read tool. A read changes nothing, so there is nothing to preview. Call it without ${DRY_RUN_ARG}.`);
    }
    if (!policy.upstreamHasCamelDryRun && Object.prototype.hasOwnProperty.call(args, DRY_RUN_ALIAS) && parseFlag(args[DRY_RUN_ALIAS]) !== false) {
      return refuse(`"${req.tool}" is a read tool. A read changes nothing, so there is nothing to preview. Call it without ${DRY_RUN_ALIAS}.`);
    }
    const o: UpstreamCallOptions = { timeoutMs: policy.timeoutMs };
    if (req.clientSignal) o.signal = req.clientSignal;
    if (req.onProgress) o.onProgress = req.onProgress;
    return this.upstream.callTool(req.server, req.tool, req.args, o);
  }

  /** Takes idempotency_key and dry_run out of the arguments and works out the key. */
  parse(policy: ToolPolicy, args: Record<string, unknown>): ParsedCall | { refused: string } {
    let flag = parseFlag(args[DRY_RUN_ARG]);
    if (flag === "bad") return { refused: `${DRY_RUN_ARG} must be true or false. Nothing was sent.` };
    const baseArgs: Record<string, unknown> = { ...args };
    delete baseArgs[KEY_ARG];
    delete baseArgs[DRY_RUN_ARG];
    // Models often write dryRun. When the upstream tool has no argument of that name, it
    // can only be meant for the proxy: it is taken out and read as dry_run.
    if (!policy.upstreamHasCamelDryRun && Object.prototype.hasOwnProperty.call(args, DRY_RUN_ALIAS)) {
      const alias = parseFlag(args[DRY_RUN_ALIAS]);
      if (alias === "bad") return { refused: `${DRY_RUN_ALIAS} is read as ${DRY_RUN_ARG} and must be true or false. Nothing was sent.` };
      delete baseArgs[DRY_RUN_ALIAS];
      if (alias) flag = true;
    }
    const forwardArgs: Record<string, unknown> = { ...baseArgs };
    // The upstream tool has its own idempotency_key: the value is our key and it is also forwarded.
    if (policy.upstreamHasIdempotencyKey && args[KEY_ARG] !== undefined) forwardArgs[KEY_ARG] = args[KEY_ARG];
    // The upstream tool has its own dry_run and the config names no other mode: it is the tool's
    // argument, so a false value is forwarded as the agent wrote it. A true value takes the
    // native dry-run path.
    if (policy.upstreamHasDryRun && !policy.dryRun && args[DRY_RUN_ARG] !== undefined && flag === false) forwardArgs[DRY_RUN_ARG] = args[DRY_RUN_ARG];
    const argsHash = digest(this.store.secret, digestInput(baseArgs, policy.unique));
    const k = deriveKey({ policy, args: baseArgs, callerKey: args[KEY_ARG], argsHash, secret: this.store.secret, redact: policy.redact });
    if (!k.ok) return { refused: k.refused };
    return { baseArgs, forwardArgs, dryRun: flag, argsHash, key: k.key };
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  private async callWrite(req: CallRequest, policy: ToolPolicy, args: Record<string, unknown>): Promise<ToolResult> {
    const parsed = this.parse(policy, args);
    if ("refused" in parsed) return refuse(parsed.refused);
    if (parsed.dryRun) return dryRunCall(this, policy, parsed, req.clientSignal);

    const stored = storeArgs(parsed.forwardArgs, policy.redact);
    const scope = this.scopeOf(policy.server);
    let failedHolders = 0;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (this.closed) return refuse("The proxy is shutting down. Nothing was sent. Send the call again when it is back.");
      const claim = this.store.claim(
        {
          kind: "call",
          server: policy.server,
          tool: policy.tool,
          status: policy.approve ? "pending" : "running",
          args: stored.value,
          argsExact: stored.exact,
          argsHash: parsed.argsHash,
          key: parsed.key,
          approvalExpiresAt: policy.approve ? this.now() + this.opts.approvalTimeoutMs : null,
          instance: this.instance,
          scope: scope.id,
          scopeLabel: scope.label,
        },
        policy.dedupeWindowMs,
        policy.keyWindowMs,
      );

      if ("inserted" in claim) {
        const row = claim.inserted;
        if (row.status === "pending") {
          this.pendingArgs.set(row.id, parsed.forwardArgs);
          await this.awaitDecision(row.id, req.clientSignal);
          return this.approvalAnswer(row.id, { joined: false });
        }
        const sending = this.sendRow(row, parsed.forwardArgs, policy, req.onProgress);
        return this.answerOrCancelled(sending, row, req.clientSignal);
      }

      const holder = claim.holder;
      if (holder.argsHash !== parsed.argsHash) return this.mismatch(holder, policy);
      switch (holder.status) {
        case "ok":
          return this.replay(holder, policy);
        case "running": {
          // The answer came and the log could not take it: this process still knows it.
          const kept = this.unrecorded.get(holder.id);
          if (kept) return this.answerSent(kept.outcome);
          const waited = await this.waitRunning(holder, policy, req.clientSignal);
          if (waited === "cancelled") {
            return say(`The client stopped waiting. Write ${holder.id} is still being sent by an earlier identical call. Nothing more was sent. Call recent_writes to see how it ended.`, {
              id: holder.id,
              status: "running",
              cancelled: true,
            });
          }
          if (waited === "timeout") {
            return refuse(
              `An identical call, write ${holder.id}, is still running after ${span(policy.timeoutMs)}. Nothing was sent. Call recent_writes to see how it ends, then send this call again if it failed.`,
              { id: holder.id, status: "running" },
            );
          }
          const after = this.store.getRow(holder.id);
          if (after && after.status === "failed") failedHolders++;
          continue;
        }
        case "pending":
        case "approved": {
          // The same call again: this process holds arguments that are equal to the first call's.
          if (!this.pendingArgs.has(holder.id)) this.pendingArgs.set(holder.id, parsed.forwardArgs);
          await this.awaitDecision(holder.id, req.clientSignal);
          return this.approvalAnswer(holder.id, { joined: true });
        }
        case "unknown": {
          // Another process called this row lost while this process is still waiting for
          // its answer. The answer decides, not a lookup.
          if (this.inflight.has(holder.id)) {
            const waited = await this.waitRunning(holder, policy, req.clientSignal);
            if (waited === "settled") continue;
            return say(`Write ${holder.id} is still being sent by an earlier identical call. Nothing more was sent. Call recent_writes to see how it ends.`, { id: holder.id, status: "running" });
          }
          const settled = await this.settleUnknown(holder, policy, parsed.forwardArgs);
          if (settled === "retry") continue;
          return settled;
        }
        default:
          // The row let go of its key between the claim and now.
          continue;
      }
    }
    return refuse(
      `This call kept meeting an identical call that was in flight${failedHolders > 0 ? ` and failed ${failedHolders} ${failedHolders === 1 ? "time" : "times"}` : ""}. Nothing was sent by this request. Call recent_writes to see what happened, then send it again.`,
    );
  }

  /** Waits for a call this process sent. When the client goes away the call goes on and is recorded. */
  private async answerOrCancelled(sending: Promise<SendOutcome>, row: WriteRow, signal: AbortSignal | undefined): Promise<ToolResult> {
    if (!signal) return this.answerSent(await sending);
    const cancelled = new Promise<"cancelled">((resolve) => {
      if (signal.aborted) return resolve("cancelled");
      signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
    });
    const first = await Promise.race([sending, cancelled]);
    if (first !== "cancelled") return this.answerSent(first);
    return say(
      `The client stopped waiting. Write ${row.id} was already sent and goes on. Its answer will be recorded. Call recent_writes to see it. Sending the same call again will wait for this one and will not send twice.`,
      { id: row.id, status: "running", cancelled: true },
    );
  }

  /**
   * Sends one row's call upstream and records how it ended. Never rejects. The upstream
   * call is not tied to any client signal: a write that left is waited for.
   */
  sendRow(
    row: WriteRow,
    args: Record<string, unknown>,
    policy: ToolPolicy | undefined,
    onProgress?: UpstreamCallOptions["onProgress"],
    o: { restoreChecked?: boolean } = {},
  ): Promise<SendOutcome> {
    const p = this.doSend(row, args, policy, onProgress, o).catch((e: unknown): SendOutcome => {
      this.log(`write ${row.id} could not be recorded: ${errorText(e)}`);
      return { row: this.currentRow(row) };
    });
    this.inflight.set(row.id, p);
    void p.then((out) => {
      this.inflight.delete(row.id);
      // A send that never left puts an approved row back. Its arguments are still needed.
      if (out.row.status !== "approved") this.pendingArgs.delete(row.id);
    });
    return p;
  }

  private currentRow(row: WriteRow): WriteRow {
    if (this.store.db.closed) return row;
    try {
      return this.store.getRow(row.id) ?? row;
    } catch {
      return row;
    }
  }

  /**
   * Writes how a sent call ended. The upstream has answered by now, so this must not be
   * lost to one bad moment of the disk: it is tried a few times with a pause. If the log
   * still does not take it, the outcome is kept in memory for this call and for callers
   * that wait on it, said loudly on stderr, and tried again on every heartbeat.
   */
  private async record(row: WriteRow, o: Parameters<SqliteStore["finish"]>[2], live?: ToolResult): Promise<WriteRow> {
    if (this.store.db.closed) return row;
    let last: unknown;
    for (const pause of [0, 50, 250, 1000]) {
      if (pause > 0) await this.sleep(pause, { background: true });
      if (this.store.db.closed) break;
      try {
        return this.store.finish(row.id, this.instance, o) ?? row;
      } catch (e) {
        last = e;
      }
    }
    const why = sentence(errorText(last));
    const said =
      o.status === "ok" ? "The upstream answered without error" : o.status === "failed" ? "The call failed" : "The call was sent and no answer came back";
    this.log(
      `WRITE NOT LOGGED. Write ${row.id} (${row.tool} on ${row.server}): ${said}, and the log could not record it: ${why} The proxy keeps the outcome in memory and tries again. If the proxy stops first, the log will show this write as unknown.`,
    );
    const kept: WriteRow = {
      ...row,
      status: o.status,
      finishedAt: this.now(),
      holdsKey: o.status === "failed" ? false : row.holdsKey,
      detail: `${o.detail ? `${sentence(o.detail)} ` : ""}The log could not record this outcome: ${why} It is kept in the proxy's memory only.`,
    };
    this.unrecorded.set(row.id, { outcome: { row: kept, ...(live ? { live } : {}) }, finish: o });
    return kept;
  }

  /** Tries again to write outcomes the log did not take. */
  private flushUnrecorded(): void {
    for (const [id, kept] of [...this.unrecorded]) {
      try {
        this.store.finish(id, this.instance, kept.finish);
        this.unrecorded.delete(id);
        this.log(`write ${id} is now recorded in the log.`);
      } catch {
        /* still failing: the next tick tries again */
      }
    }
  }

  private async doSend(
    row: WriteRow,
    args: Record<string, unknown>,
    policy: ToolPolicy | undefined,
    onProgress: UpstreamCallOptions["onProgress"] | undefined,
    o: { restoreChecked?: boolean },
  ): Promise<SendOutcome> {
    const redact = policy?.redact;
    const timeoutMs = policy?.timeoutMs ?? DEFAULTS.writeTimeoutMs;

    if (row.kind === "undo" && row.undoes && !o.restoreChecked) {
      // A restore-style undo that waited (for approval, or across a restart) checks once more
      // that nothing else changed the value.
      const problem = await checkRestoreStill(this, row.undoes);
      if (problem) return { row: await this.record(row, { status: "failed", detail: `The undo was not sent. ${problem}` }) };
    }

    const restore = row.kind === "call" && policy && isObject(policy.undo) && "restore" in policy.undo ? policy.undo.restore : undefined;
    if (restore) await this.capturePrior(row, args, restore.read, redact);

    let result: ToolResult;
    try {
      const callOpts: UpstreamCallOptions = { timeoutMs };
      if (onProgress) {
        callOpts.onProgress = (p) => {
          try {
            onProgress(p);
          } catch {
            /* the client is gone */
          }
        };
      }
      result = await this.upstream.callTool(row.server, row.tool, args, callOpts);
    } catch (e) {
      const phase = failurePhase(e);
      const msg = sentence(errorText(e));
      if (phase === "not_sent") {
        if (row.approval.required && !this.store.db.closed) {
          // Nothing left the proxy. The approval still stands and the next ask sends the call.
          const back = this.store.unclaim(row.id, this.instance);
          if (back && back.status === "approved") {
            this.notSent.set(row.id, msg);
            return { row: back };
          }
        }
        return { row: await this.record(row, { status: "failed", detail: `The call was not sent: ${msg}` }) };
      }
      if (phase === "answered") {
        return { row: await this.record(row, { status: "failed", detail: `The upstream refused the call: ${msg} A failed call may still have done part of its work.` }) };
      }
      // "no_answer", and any error we cannot place: the call may have left.
      return { row: await this.record(row, { status: "unknown", detail: `The call was sent and no answer came back: ${msg}` }) };
    }
    if (!isObject(result)) result = { content: [] };
    if (!Array.isArray(result.content)) result = { ...result, content: [] };

    if (result.isError === true) {
      const recorded = await this.record(
        row,
        {
          status: "failed",
          result,
          detail: "The upstream tool answered with an error. A failed call may still have done part of its work.",
          ...(redact ? { redact } : {}),
        },
        result,
      );
      return { row: recorded, live: result };
    }
    let recorded = await this.record(row, { status: "ok", result, ...(redact ? { redact } : {}) }, result);
    if (restore && recorded.status === "ok" && !this.unrecorded.has(row.id)) {
      await this.captureAfter(row, args, restore.read, redact);
      recorded = this.currentRow(recorded);
    }
    return { row: recorded, live: result };
  }

  /** Runs a read tool for a snapshot. Returns the value, or a sentence that says why there is none. */
  async snapshot(server: string, spec: { tool: string; args?: unknown }, args: Record<string, unknown>): Promise<{ value: unknown } | { note: string }> {
    const t = resolveTemplate(spec.args ?? {}, { args });
    if (t.unresolved.length > 0) return { note: `The arguments for the read tool ${spec.tool} could not be built: ${t.unresolved.join(", ")} had no value.` };
    if (t.hidden.length > 0) return { note: `The arguments for the read tool ${spec.tool} need ${t.hidden.join(", ")}, which the log does not keep (redacted or cut).` };
    if (!isObject(t.value)) return { note: `The arguments for the read tool ${spec.tool} are not an object.` };
    let r: ToolResult;
    try {
      r = await this.upstream.callTool(server, spec.tool, t.value, { timeoutMs: this.policies.policy(server, spec.tool)?.timeoutMs ?? DEFAULTS.readTimeoutMs });
    } catch (e) {
      return { note: `The read tool ${spec.tool} did not answer: ${sentence(errorText(e))}` };
    }
    if (!isObject(r)) return { note: `The read tool ${spec.tool} found nothing.` };
    if (r.isError === true) return { note: `The read tool ${spec.tool} answered with an error: ${sentence(resultText(r, 160))}` };
    if (resultIsEmpty(r)) return { note: `The read tool ${spec.tool} found nothing.` };
    return { value: resultData(r) };
  }

  private async capturePrior(row: WriteRow, args: Record<string, unknown>, read: { tool: string; args?: unknown }, redact: string[] | undefined): Promise<void> {
    const snap = await this.snapshot(row.server, read, args);
    if (this.store.db.closed) return;
    if ("note" in snap) this.store.setPrior(row.id, { note: `No prior value was captured before the write. ${snap.note}` });
    else this.store.setPrior(row.id, storeSnapshot(snap.value, redact));
  }

  private async captureAfter(row: WriteRow, args: Record<string, unknown>, read: { tool: string; args?: unknown }, redact: string[] | undefined): Promise<void> {
    const snap = await this.snapshot(row.server, read, args);
    if (this.store.db.closed || "note" in snap) return;
    this.store.setAfter(row.id, storeSnapshot(snap.value, redact).value, digest(this.store.secret, canonical(snap.value)));
  }

  /** Waits for a running call of an identical request: in this process by its promise, otherwise by polling the row. */
  waitForUndo(undoRow: WriteRow, signal: AbortSignal | undefined): Promise<"settled" | "cancelled" | "timeout"> {
    return this.waitRunning(undoRow, { timeoutMs: this.policies.policy(undoRow.server, undoRow.tool)?.timeoutMs ?? DEFAULTS.writeTimeoutMs }, signal);
  }

  private async waitRunning(holder: WriteRow, policy: { timeoutMs: number }, signal: AbortSignal | undefined): Promise<"settled" | "cancelled" | "timeout"> {
    const mine = this.inflight.get(holder.id);
    if (mine) {
      if (!signal) {
        await mine;
        return "settled";
      }
      const first = await Promise.race([mine.then(() => "settled" as const), this.aborted(signal)]);
      return first;
    }
    const startedReal = Date.now();
    const limit = policy.timeoutMs + 30_000;
    for (;;) {
      if (signal?.aborted) return "cancelled";
      if (this.closed) return "timeout";
      await this.sleep(this.pollMs, { signal });
      if (this.closed) return "timeout";
      const row = this.store.getRow(holder.id);
      if (!row) return "settled";
      // A dead sender is found here: its row becomes unknown.
      if (this.store.freshRow(row).status !== "running") return "settled";
      if (Date.now() - startedReal > limit) return "timeout";
    }
  }

  private aborted(signal: AbortSignal): Promise<"cancelled"> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve("cancelled");
      signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
    });
  }

  // ---------------------------------------------------------------------------
  // The lost answer
  // ---------------------------------------------------------------------------

  /**
   * A retry met a row whose answer was lost. It is not sent. With a lookup tool the proxy
   * asks whether the write happened. Without one it refuses and says how to settle it.
   */
  private async settleUnknown(holder: WriteRow, policy: ToolPolicy, args: Record<string, unknown>): Promise<ToolResult | "retry"> {
    const meta = { ...this.meta(holder), sent: false };
    const lookup = policy.lookup;
    if (!lookup) return say(this.unknownText(holder, policy), meta, true);
    const stillOpen = `It stays unknown and nothing was sent. Check whether it happened, then call resolve_write with id "${holder.id}" and outcome "happened" or "did_not_happen".`;
    const t = resolveTemplate(lookup.args ?? {}, { args });
    if (t.unresolved.length > 0 || !isObject(t.value)) {
      return say(
        `Write ${holder.id} was sent ${when(holder.sentAt ?? holder.createdAt, this.now())} and no answer came back. The lookup with ${lookup.tool} could not be built${t.unresolved.length ? `: ${t.unresolved.join(", ")} had no value` : ""}. ${stillOpen}`,
        meta,
        true,
      );
    }
    let found: ToolResult;
    try {
      found = await this.upstream.callTool(policy.server, lookup.tool, t.value, {
        timeoutMs: this.policies.policy(policy.server, lookup.tool)?.timeoutMs ?? DEFAULTS.readTimeoutMs,
      });
    } catch (e) {
      return say(
        `Write ${holder.id} was sent ${when(holder.sentAt ?? holder.createdAt, this.now())} and no answer came back. The lookup tool ${lookup.tool} did not answer either: ${sentence(errorText(e))} ${stillOpen}`,
        meta,
        true,
      );
    }
    if (!isObject(found) || found.isError === true) {
      // An error is not "not found". Treating it as such could send the call twice.
      return say(
        `Write ${holder.id} was sent ${when(holder.sentAt ?? holder.createdAt, this.now())} and no answer came back. The lookup tool ${lookup.tool} answered with an error, which does not say whether the write happened: ${sentence(isObject(found) ? resultText(found, 200) : "no result")} ${stillOpen}`,
        meta,
        true,
      );
    }
    if (this.lookupFound(lookup.found, found, args)) {
      if (!this.store.recoverUnknown(holder.id, found, policy.redact)) return "retry";
      const row = this.store.getRow(holder.id);
      return row ? this.replay(row, policy) : "retry";
    }
    // "Not found" right after the call was sent proves nothing: the upstream may still be
    // working on it. Only after the settle time is it taken as "did not happen".
    const settleMs = typeof lookup.settle === "number" && lookup.settle >= 0 ? lookup.settle : DEFAULTS.lookupSettleMs;
    const waited = this.now() - (holder.sentAt ?? holder.createdAt);
    if (waited < settleMs) {
      const left = Math.max(1, Math.ceil((settleMs - waited) / 1000));
      return say(
        `Write ${holder.id} was sent ${when(holder.sentAt ?? holder.createdAt, this.now())} and no answer came back. The lookup tool ${lookup.tool} did not find it yet, but the first call may still be landing. The outcome is still unknown and nothing was sent. Send the same call again in ${left} ${left === 1 ? "second" : "seconds"}: the proxy will look again, and will send only if the write is still not there. If you know what happened, call resolve_write with id "${holder.id}".`,
        { ...meta, retryAfterSeconds: left },
        true,
      );
    }
    this.store.failUnknown(holder.id, `No answer came back from the call, and the lookup tool ${lookup.tool} did not find the write. It is treated as not happened.`);
    return "retry";
  }

  private lookupFound(found: string | undefined, result: ToolResult, args: Record<string, unknown>): boolean {
    if (found === undefined || found === "") return !resultIsEmpty(result);
    const r = resolveTemplate(found, { lookup: resultData(result), args });
    if (r.unresolved.length > 0) return false;
    const v = r.value;
    if (v === undefined || v === null || v === false || v === "" || v === 0) return false;
    if (Array.isArray(v) && v.length === 0) return false;
    if (isObject(v) && Object.keys(v).length === 0) return false;
    return true;
  }

  unknownText(row: WriteRow, policy: ToolPolicy | undefined): string {
    const head = `Write ${row.id} (${row.tool} on ${row.server}) was sent ${when(row.sentAt ?? row.createdAt, this.now())} and no answer came back. It may or may not have happened. ${sentence(row.detail)}`;
    if (row.kind === "call" && policy?.lookup) {
      return `${head} Nothing more was sent. Send the same call again: the proxy will first ask the tool ${policy.lookup.tool} whether it happened, and will not send twice.`;
    }
    return `${head} The same call will not be sent while this is open. Check whether it happened, then call resolve_write with id "${row.id}" and outcome "happened" or "did_not_happen". After "did_not_happen" the call can be sent again.`;
  }

  // ---------------------------------------------------------------------------
  // Answers
  // ---------------------------------------------------------------------------

  meta(row: WriteRow): Record<string, unknown> {
    return {
      id: row.id,
      kind: row.kind,
      server: row.server,
      tool: row.tool,
      status: row.status,
      replayed: false,
      key: row.keySource ? { source: row.keySource, label: row.keyLabel } : null,
      ...(row.undoes ? { undoes: row.undoes } : {}),
    };
  }

  /** The answer for a call this request caused to be sent. */
  answerSent(o: SendOutcome): ToolResult {
    const row = o.row;
    if (row.kind === "undo") return undoAnswer(this, o);
    const policy = this.policies.policy(row.server, row.tool);
    if (row.status === "ok") {
      const undo = undoAvailability(this, row);
      const note = this.unrecorded.has(row.id)
        ? `Write ${row.id} was sent and the upstream answered without error, but the log could not record the answer. Do not send it again. The proxy keeps trying to record it. Until then recent_writes shows it as running.`
        : this.opts.notes
          ? `Write ${row.id} is logged. ${undo.available ? `It can be undone: call undo_write with id "${row.id}".` : `It cannot be undone: ${sentence(undo.why)}`}`
          : null;
      const base = o.live ?? row.result ?? { content: [] };
      // With notes off, a fresh write goes back as the upstream made it.
      return withNote(base, note, { ...this.meta(row), undoAvailable: undo.available }, "end", { write_id: row.id, replayed: false, undo_available: undo.available });
    }
    if (row.status === "failed") {
      const keyLine = row.key ? " Its key is free, so the same call will be sent again, not replayed." : "";
      if (o.live) {
        return withNote(
          { ...o.live, isError: true },
          `Write ${row.id} failed: the upstream tool answered with an error. A failed call may still have done part of its work. Check before you send it again.${keyLine}`,
          this.meta(row),
          "end",
        );
      }
      return say(`Write ${row.id} failed. ${sentence(row.detail)}${keyLine}`, this.meta(row), true);
    }
    if (row.status === "unknown") return say(this.unknownText(row, policy), this.meta(row), true);
    if (row.status === "pending" || row.status === "approved" || row.status === "running" || row.status === "rejected" || row.status === "expired") {
      return this.approvalAnswer(row.id, { joined: false });
    }
    return say(`Write ${row.id} has status ${row.status}. Call recent_writes for the details.`, this.meta(row));
  }

  /** The stored result of an earlier write, with a first block that says it is a replay. */
  replay(row: WriteRow, policy: ToolPolicy | undefined): ToolResult {
    this.store.bumpReplays(row.id);
    const now = this.now();
    const age = ago(Math.max(0, now - row.createdAt));
    const undo = row.kind === "call" && row.status === "ok" ? undoAvailability(this, row) : { available: false };
    let head: string;
    if (row.keySource === "unique") {
      // A declared rule is not bypassed with a new key. Undoing the first write frees it.
      // Where no undo can work, only a person can free it.
      head = `Nothing was sent: this is the stored result of write ${row.id}, made ${age}. ${row.tool} runs once per ${row.keyLabel}. A new ${KEY_ARG} does not change that. ${this.freeRuleHint(row, undo.available, `To run it again for the same ${row.keyLabel}`)}`;
    } else if (row.keySource === "caller") {
      const windowMs = policy ? policy.keyWindowMs : DEFAULTS.keyWindowMs;
      const held = windowMs === null ? "A key is remembered with no time limit here." : `A key is remembered for ${span(windowMs)}.`;
      head = `Nothing was sent: the ${row.keyLabel} was first used ${age} with these arguments, and this is the stored result of that call (write ${row.id}). ${held} To send the call again, pass a new ${KEY_ARG}.`;
    } else {
      head = `Nothing was sent: this is the stored result of an identical call made ${age} (write ${row.id}). An identical call inside ${span(policy?.dedupeWindowMs ?? DEFAULTS.dedupeWindowMs)} is answered from the log. To send it again on purpose, pass a new ${KEY_ARG}.`;
    }
    const parts = [head];
    const stored = row.result ?? (row.recovered ? row.lookupResult : null);
    if (row.recovered) parts.push("The answer of the first call was lost. The result here is the answer of the lookup tool, which found that the write happened.");
    if (row.stripped) parts.push("Its arguments and result were removed after the retention time. Only the fact that it ran is kept.");
    else if (!stored) parts.push(sentence(row.detail) || "No result was stored.");
    const missing = describeMissing(row.resultInfo);
    if (missing) parts.push(missing);
    const meta = { ...this.meta(row), replayed: true, replayOf: row.id, firstMadeAt: iso(row.createdAt), sent: false, partial: row.resultPartial, recovered: row.recovered };
    // The upstream's blocks come first and the note last, as on a fresh write, so an agent
    // that reads the first block as data keeps working.
    // A replay is never optional to say: the facts go into the structured content whatever `notes` is.
    return withNote(stored ?? { content: [] }, parts.join(" "), meta, "end", { write_id: row.id, replayed: true, undo_available: undo.available });
  }

  /**
   * How to run a call again that a declared rule holds back. The hint is picked by what is
   * true for the row: undo_write is named only when an undo of this row can work now.
   * Otherwise only a person can free the rule, with the release command.
   */
  freeRuleHint(row: WriteRow, undoAvailable: boolean, purpose: string): string {
    if (undoAvailable) return `${purpose}, undo it with undo_write (id "${row.id}"), then send again.`;
    return `This write cannot be undone through the proxy. A person can free the rule with: mcp-safewrite release ${row.id}${this.stateFlag}`;
  }

  private mismatch(holder: WriteRow, policy: ToolPolicy): ToolResult {
    const now = this.now();
    const state =
      holder.status === "ok"
        ? "already ran"
        : holder.status === "running"
          ? "is running"
          : holder.status === "pending" || holder.status === "approved"
            ? "is waiting for approval"
            : "was sent and its outcome is not known";
    const meta = { ...this.meta(holder), sent: false, mismatch: true };
    if (holder.keySource === "unique") {
      // Each state has its own way forward. A hint that cannot work for this row is not printed.
      const next =
        holder.status === "ok"
          ? this.freeRuleHint(holder, undoAvailability(this, holder).available, "To change what that write did")
          : holder.status === "running"
            ? "Wait for that write to finish, then look at it with recent_writes."
            : holder.status === "pending" || holder.status === "approved"
              ? `That write waits for a person. Call approval_status with id "${holder.id}" to follow it.`
              : `Its outcome must be settled first: call resolve_write with id "${holder.id}" and outcome "happened" or "did_not_happen".`;
      return refuse(
        `Refused. Nothing was sent. ${policy.tool} runs once per ${holder.keyLabel}, and write ${holder.id} ${state} for it ${when(holder.createdAt, now)} with other arguments. Call recent_writes to see that write. A new ${KEY_ARG} does not change this rule. ${next}`,
        meta,
      );
    }
    return refuse(
      `Refused. Nothing was sent. The ${holder.keyLabel} belongs to write ${holder.id}, which ${state} ${when(holder.createdAt, now)} with other arguments. Send the same arguments to get that write's result, or pass a new ${KEY_ARG} to make a new write.`,
      meta,
    );
  }

  // ---------------------------------------------------------------------------
  // Approval
  // ---------------------------------------------------------------------------

  /** Remembers the real arguments of a pending row so this process can send it once approved. */
  holdArgs(id: string, args: Record<string, unknown>): void {
    this.pendingArgs.set(id, args);
  }

  /** Waits up to `approvalWaitMs` for a pending row to reach an end. The watcher goes on after that. */
  async awaitDecision(id: string, signal: AbortSignal | undefined): Promise<void> {
    const watcher = this.ensureWatcher(id);
    await Promise.race([watcher, this.sleep(this.opts.approvalWaitMs, { signal })]);
  }

  /**
   * For a person at a terminal: waits until a row that needs approval reaches an end,
   * however long that takes. Stops early when the signal fires (the row stays as it is),
   * or when the row was approved and the call could not leave the proxy.
   */
  async untilDecided(id: string, signal: AbortSignal | undefined): Promise<{ row: WriteRow | undefined; stopped?: boolean; notSent?: string }> {
    for (;;) {
      const found = this.store.db.closed ? undefined : this.store.getRow(id);
      if (!found) return { row: undefined };
      const row = this.store.freshRow(found);
      if (row.status !== "pending" && row.status !== "approved" && row.status !== "running") return { row };
      const why = this.notSent.get(id);
      if (row.status === "approved" && why !== undefined && !this.watchers.has(id)) return { row, notSent: why };
      if (signal?.aborted || this.closed) return { row, stopped: true };
      await Promise.race([this.ensureWatcher(id), this.sleep(this.pollMs, { signal })]);
    }
  }

  /** The upstream's own result of an approved call this process sent, when it is still kept. */
  liveResult(id: string): ToolResult | undefined {
    return this.sent.get(id)?.live;
  }

  private ensureWatcher(id: string): Promise<void> {
    const have = this.watchers.get(id);
    if (have) return have;
    const p = this.watch(id)
      .catch((e: unknown) => this.log(`watching write ${id} failed: ${errorText(e)}`))
      .then(() => {
        this.watchers.delete(id);
      });
    this.watchers.set(id, p);
    return p;
  }

  /**
   * Watches one row that waits for a person. Sends the call when it is approved. Sending is
   * one atomic claim (approved to running), so however many proxies watch, one sends.
   */
  private async watch(id: string): Promise<void> {
    while (!this.closed && !this.store.db.closed) {
      const found = this.store.getRow(id);
      if (!found) return;
      const row = this.store.freshRow(found);
      if (row.status === "approved") {
        const args = this.pendingArgs.get(id) ?? (row.argsExact && row.args ? row.args : undefined);
        if (args) {
          if (this.store.claimApproved(id, this.instance)) {
            const claimed = this.store.getRow(id) ?? row;
            const policy = this.policies.policy(row.server, row.tool);
            if (!policy && row.kind === "call") {
              this.store.finish(id, this.instance, { status: "failed", detail: `The call was not sent: ${this.unavailable(row.server, row.tool)}` });
              return;
            }
            this.notSent.delete(id);
            const outcome = await this.sendRow(claimed, args, policy);
            // Put back to approved (the upstream was not connected): stop here. The next
            // approval_status or repeat of the call tries again.
            if (outcome.row.status !== "approved") this.keepSent(id, outcome);
            return;
          }
        } else if (row.instance === this.instance || this.store.instanceDead(row.instance, this.now())) {
          // The proxy that asked is gone, and the log holds a redacted copy of the arguments.
          this.store.failApproved(
            id,
            "This call was approved, but it cannot be sent: the proxy that held its arguments stopped, and the log keeps only a redacted copy. Nothing was sent. Send the call again.",
          );
          return;
        }
      } else if (row.status === "running") {
        const mine = this.inflight.get(id);
        if (mine) {
          await mine;
          return;
        }
      } else if (row.status !== "pending") {
        return;
      }
      await this.sleep(this.pollMs, { background: true });
    }
  }

  private keepSent(id: string, outcome: SendOutcome): void {
    this.sent.set(id, outcome);
    const t = setTimeout(() => this.sent.delete(id), 10 * 60_000);
    t.unref();
  }

  /** What to tell the agent about a row that needed approval, whatever state it is in now. */
  approvalAnswer(id: string, o: { joined: boolean }): ToolResult {
    const found = this.store.getRow(id);
    if (!found) return refuse(`No write with id ${id} is in the log.`);
    const row = this.store.freshRow(found);
    const meta = this.meta(row);
    const now = this.now();
    const what = row.kind === "undo" ? `Undo ${row.id} (of write ${row.undoes}, ${row.tool} on ${row.server})` : `Write ${row.id} (${row.tool} on ${row.server})`;
    switch (row.status) {
      case "pending": {
        const left = row.approval.expiresAt !== null ? ` The request expires in ${span(Math.max(0, row.approval.expiresAt - now))}.` : "";
        return say(
          `${what} waits for a person to approve it. Nothing was sent yet. Call approval_status with id "${row.id}" to wait for the decision. Do not send it again under another key. A person decides in a terminal with "mcp-safewrite approve ${row.id}${this.stateFlag}" or "mcp-safewrite reject ${row.id}${this.stateFlag}", or on the page from "mcp-safewrite ui${this.stateFlag}".${left}`,
          { ...meta, pending: true, sent: false },
        );
      }
      case "approved":
        if (this.notSent.has(id)) {
          return say(
            `${what} was approved, but it could not be sent just now: ${sentence(this.notSent.get(id))} Nothing left the proxy and the approval still stands. Call approval_status with id "${row.id}" again in a moment.`,
            { ...meta, pending: true, sent: false },
          );
        }
        return say(`${what} was approved and is about to be sent. Call approval_status with id "${row.id}" to get the result.`, { ...meta, pending: true });
      case "running": {
        const kept = this.unrecorded.get(id);
        if (kept) return this.answerSent(kept.outcome);
        if (!row.approval.required) {
          return say(`${what} was sent and its answer is not recorded yet. Do not send it again. Call recent_writes to see how it ends.`, { ...meta, sent: true });
        }
        return say(`${what} was approved and is being sent. Call approval_status with id "${row.id}" to get the result.`, { ...meta, pending: true });
      }
      case "ok": {
        const live = this.sent.get(id);
        if (live && !o.joined) return this.answerSent({ row, ...(live.live ? { live: live.live } : {}) });
        if (o.joined && row.kind === "call") return this.replay(row, this.policies.policy(row.server, row.tool));
        if (row.kind === "undo") return undoAnswer(this, { row });
        const missing = describeMissing(row.resultInfo);
        const by = row.approval.decidedBy ? ` by ${row.approval.decidedBy}` : "";
        return withNote(
          row.result ?? { content: [] },
          `${what} was approved${by} and sent ${when(row.sentAt ?? row.createdAt, now)}. This is its result as stored in the log.${missing ? ` ${missing}` : ""}`,
          meta,
          "end",
          { write_id: row.id, replayed: false, undo_available: undoAvailability(this, row).available },
        );
      }
      case "rejected": {
        const by = row.approval.decidedBy;
        const from = by === "terminal" || by === "web page" ? `from the ${by}` : `by ${by ?? "a person"}`;
        const reason = row.approval.reason ? ` Reason given: ${sentence(row.approval.reason)}` : "";
        return say(`${what} was rejected ${from}.${reason} Nothing was sent. Do not send it again unless the person asks for it.`, { ...meta, sent: false }, true);
      }
      case "expired":
        return say(`${what} expired. ${sentence(row.detail)} Its key is free. Send the call again to ask for approval again.`, { ...meta, sent: false }, true);
      case "failed": {
        const live = this.sent.get(id);
        if (live?.live && !o.joined) return this.answerSent({ row, live: live.live });
        return this.answerSent({ row });
      }
      case "unknown":
        return this.answerSent({ row });
      default:
        return say(`${what} has status ${row.status}. Call recent_writes for the details.`, meta);
    }
  }

  /** The approval_status tool: waits again, and sends the call if it was approved and nobody has sent it. */
  async approvalStatus(id: string, signal: AbortSignal | undefined): Promise<ToolResult> {
    const found = this.ownRow(id);
    if (!found) return refuse(`No write with id ${id} is in the log of this proxy. Call recent_writes to see the ids.`);
    const row = this.store.freshRow(found);
    if (!row.approval.required) {
      return say(`Write ${row.id} did not wait for approval. Its status is ${row.status}. Call recent_writes for the details.`, this.meta(row));
    }
    if (row.status === "pending" || row.status === "approved" || row.status === "running") await this.awaitDecision(row.id, signal);
    return this.approvalAnswer(row.id, { joined: false });
  }

  // ---------------------------------------------------------------------------
  // Core surface
  // ---------------------------------------------------------------------------

  undo(req: UndoRequest, signal?: AbortSignal): Promise<ToolResult> {
    if (this.closed || this.closing) return Promise.resolve(refuse("The proxy is shutting down. Nothing was sent. Try the undo again when it is back."));
    return runUndo(this, req, signal ?? req.person?.signal).catch((e: unknown) => {
      this.log(`undo of ${req.id} hit an internal error: ${errorText(e)}`);
      const look = req.person ? `Run "mcp-safewrite log${this.stateFlag}"` : "Call recent_writes";
      return refuse(`mcp-safewrite hit an internal error: ${sentence(errorText(e))} ${look} to see whether the undo was logged before you try again.`);
    });
  }

  ownTools(): OwnTool[] {
    this.tools ??= buildOwnTools(this);
    return this.tools;
  }

  private stopTimers(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
    for (const wake of [...this.sleepers]) wake();
  }

  async shutdown(graceMs = 5_000): Promise<void> {
    if (this.closed || this.closing) return;
    this.closing = true;
    const sending = [...this.inflight.values()];
    if (sending.length > 0 && graceMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      });
      await Promise.race([Promise.allSettled(sending).then(() => undefined), grace]);
      if (timer) clearTimeout(timer);
    }
    this.closed = true;
    this.stopTimers();
    try {
      const left = this.store.abandonRunning(this.instance, "The proxy shut down before the answer came back. The call may or may not have happened.");
      if (left > 0) this.log(`${left} ${left === 1 ? "write was" : "writes were"} still waiting for an answer at shutdown and ${left === 1 ? "is" : "are"} now marked unknown.`);
      this.store.removeInstance(this.instance);
    } catch (e) {
      this.log(`shutdown could not update the log: ${errorText(e)}`);
    }
    this.store.close();
  }

  crash(): void {
    this.closed = true;
    this.store.forgetSelf();
    this.stopTimers();
    this.store.close();
  }
}

export { META_KEY, ago, short };

/** Builds the write pipeline on the SQLite file in `opts.stateDir`. */
export function createCore(opts: CoreOptions): CoreInternal {
  const engine = new Engine(opts);
  return {
    store: engine.store,
    instanceId: engine.instance,
    call: (req) => engine.call(req),
    undo: (req) => engine.undo(req),
    ownTools: () => engine.ownTools(),
    shutdown: (graceMs) => engine.shutdown(graceMs),
    crash: () => engine.crash(),
  };
}
