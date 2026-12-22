/**
 * The log on SQLite. Implements `Store` from the contract, plus the operations the
 * pipeline needs. Every state change is one BEGIN IMMEDIATE transaction, so it is safe
 * across processes that share the file.
 */
import { randomBytes, randomInt } from "node:crypto";
import { hostname } from "node:os";
import type { KeySource, Store, ToolResult, WriteFilter, WriteRecord, WriteStatus } from "../types.js";
import { DEFAULTS } from "../types.js";
import { openDb, type Db, type SqlRow, type SqlValue } from "./db.js";
import { redactText, storeResult, type ResultInfo } from "./redact.js";

export const SCHEMA_VERSION = 2;

/** Each entry takes the file from version i to i + 1. Add to the end, never edit. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS writes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    server TEXT NOT NULL,
    tool TEXT NOT NULL,
    status TEXT NOT NULL,
    args TEXT,
    args_exact INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    result_partial INTEGER NOT NULL DEFAULT 0,
    result_info TEXT,
    detail TEXT,
    key TEXT,
    key_source TEXT,
    key_label TEXT,
    holds_key INTEGER NOT NULL DEFAULT 0,
    args_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sent_at INTEGER,
    finished_at INTEGER,
    undoes TEXT,
    undo_live INTEGER NOT NULL DEFAULT 0,
    undone_by TEXT,
    prior TEXT,
    prior_exact INTEGER NOT NULL DEFAULT 0,
    prior_note TEXT,
    after TEXT,
    after_hash TEXT,
    approval_required INTEGER NOT NULL DEFAULT 0,
    approval_expires_at INTEGER,
    approval_decided_at INTEGER,
    approval_decision TEXT,
    approval_decided_by TEXT,
    approval_reason TEXT,
    instance TEXT,
    replays INTEGER NOT NULL DEFAULT 0,
    recovered INTEGER NOT NULL DEFAULT 0,
    settled_how TEXT,
    stripped INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS writes_key_holder ON writes (server, tool, key) WHERE holds_key = 1 AND key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS writes_live_undo ON writes (undoes) WHERE undo_live = 1 AND undoes IS NOT NULL;
  CREATE INDEX IF NOT EXISTS writes_created ON writes (created_at);
  CREATE INDEX IF NOT EXISTS writes_status ON writes (status);
  CREATE TABLE IF NOT EXISTS instances (
    id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    host TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL
  );
  `,
  // Version 2: every row belongs to a scope (a server as one project configured it), and
  // the key index is per scope. Rows from version 1 keep the empty scope, which every
  // proxy with a server of that name still honours. The lookup tool's answer for a write
  // whose own answer was lost gets its own column.
  `
  ALTER TABLE writes ADD COLUMN scope TEXT NOT NULL DEFAULT '';
  ALTER TABLE writes ADD COLUMN scope_label TEXT;
  ALTER TABLE writes ADD COLUMN lookup_result TEXT;
  DROP INDEX IF EXISTS writes_key_holder;
  CREATE UNIQUE INDEX IF NOT EXISTS writes_key_holder ON writes (scope, server, tool, key) WHERE holds_key = 1 AND key IS NOT NULL;
  `,
];

/** A log row with the fields the pipeline needs beyond the contract. */
export interface WriteRow extends WriteRecord {
  /** The stored arguments equal the real ones (nothing redacted or cut). */
  argsExact: boolean;
  resultInfo: ResultInfo | null;
  /** The stored prior value equals the real one. */
  priorExact: boolean;
  /** Why no prior value was captured. Null when one was, or when the tool has no restore rule. */
  priorNote: string | null;
  /** HMAC of the value read right after the write. */
  afterHash: string | null;
  /** The result is the answer of the lookup tool, not of the call itself. */
  recovered: boolean;
  /** How the row reached its status: "answer", "lookup", "resolve", "dead", "shutdown". */
  settledHow: string | null;
  /** Retention removed the arguments and the result. */
  stripped: boolean;
  /** For kind "undo": this undo still counts (not failed, rejected or expired). */
  undoLive: boolean;
  /** A short HMAC of the scope label. Empty for rows written before scopes. */
  scope: string;
  /** The lookup tool's answer, for a write whose own answer was lost and that the lookup found. */
  lookupResult: ToolResult | null;
}

const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** `w_` and 8 characters that are easy to type and hard to confuse (no i, l, o, 0, 1). */
export function newWriteId(): string {
  let s = "w_";
  for (let i = 0; i < 8; i++) s += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return s;
}

export function newInstanceId(): string {
  return `i_${randomBytes(6).toString("hex")}`;
}

const IN_FLIGHT: WriteStatus[] = ["pending", "approved", "running"];

function json(v: unknown): string | null {
  return v === null || v === undefined ? null : JSON.stringify(v);
}
function parse<T>(v: unknown): T | null {
  if (typeof v !== "string") return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}
function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}
function str(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function toRow(r: SqlRow): WriteRow {
  return {
    id: String(r["id"]),
    kind: r["kind"] === "undo" ? "undo" : "call",
    server: String(r["server"]),
    tool: String(r["tool"]),
    status: String(r["status"]) as WriteStatus,
    args: parse<Record<string, unknown>>(r["args"]),
    result: parse<ToolResult>(r["result"]),
    resultPartial: Number(r["result_partial"]) === 1,
    resultInfo: parse<ResultInfo>(r["result_info"]),
    detail: str(r["detail"]),
    key: str(r["key"]),
    keySource: str(r["key_source"]) as KeySource | null,
    keyLabel: str(r["key_label"]),
    holdsKey: Number(r["holds_key"]) === 1,
    argsHash: String(r["args_hash"]),
    createdAt: Number(r["created_at"]),
    sentAt: num(r["sent_at"]),
    finishedAt: num(r["finished_at"]),
    undoes: str(r["undoes"]),
    undoneBy: str(r["undone_by"]),
    prior: parse<unknown>(r["prior"]),
    after: parse<unknown>(r["after"]),
    approval: {
      required: Number(r["approval_required"]) === 1,
      expiresAt: num(r["approval_expires_at"]),
      decidedAt: num(r["approval_decided_at"]),
      decision: str(r["approval_decision"]) as "approved" | "rejected" | null,
      decidedBy: str(r["approval_decided_by"]),
      reason: str(r["approval_reason"]),
    },
    instance: str(r["instance"]),
    replays: Number(r["replays"]),
    argsExact: Number(r["args_exact"]) === 1,
    priorExact: Number(r["prior_exact"]) === 1,
    priorNote: str(r["prior_note"]),
    afterHash: str(r["after_hash"]),
    recovered: Number(r["recovered"]) === 1,
    settledHow: str(r["settled_how"]),
    stripped: Number(r["stripped"]) === 1,
    undoLive: Number(r["undo_live"]) === 1,
    scope: str(r["scope"]) ?? "",
    scopeLabel: str(r["scope_label"]),
    lookupResult: parse<ToolResult>(r["lookup_result"]),
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface NewRow {
  kind: "call" | "undo";
  server: string;
  tool: string;
  status: "pending" | "running" | "dry_run";
  args: Record<string, unknown>;
  argsExact: boolean;
  argsHash: string;
  key?: { key: string; source: KeySource; label: string; alsoCarried?: string } | null;
  undoes?: string | null;
  /** For a pending row: when the request expires. */
  approvalExpiresAt?: number | null;
  instance: string | null;
  result?: ToolResult | null;
  detail?: string | null;
  redact?: string[];
  /** The scope the row belongs to. Default: the empty scope. */
  scope?: string;
  scopeLabel?: string | null;
}

export type ClaimOutcome = { inserted: WriteRow } | { holder: WriteRow };
export type UndoClaimOutcome = { inserted: WriteRow } | { existing: WriteRow };

export interface FinishOutcome {
  status: "ok" | "failed" | "unknown";
  result?: ToolResult | null;
  detail?: string | null;
  redact?: string[];
}

export interface StoreOptions {
  now?: () => number;
  /** Written to the file, so the CLI prunes by the same rule. Undefined: keep what the file says. */
  retentionMs?: number | null;
  instanceDeadMs?: number;
}

export class SqliteStore implements Store {
  readonly db: Db;
  private clock: () => number;
  readonly now = (): number => this.clock();
  readonly secret: string;
  private readonly deadMs: number;
  private readonly host = hostname();
  private retentionMs: number | null;
  /** The proxy instance this store belongs to. A proxy never calls itself dead. */
  private self: string | null = null;
  /** When this process judged whether instances are alive: this look and the one before it. */
  private lookNow: number | null = null;
  private lookPrev: number | null = null;

  constructor(stateDir: string, opts: StoreOptions = {}) {
    this.db = openDb(stateDir);
    this.clock = opts.now ?? Date.now;
    this.deadMs = opts.instanceDeadMs ?? DEFAULTS.instanceDeadMs;
    this.migrate();
    this.secret = this.loadSecret();
    if (opts.retentionMs !== undefined) {
      this.setMeta("retention_ms", opts.retentionMs === null ? "forever" : String(opts.retentionMs));
      this.retentionMs = opts.retentionMs;
    } else {
      const stored = this.getMeta("retention_ms");
      this.retentionMs = stored === undefined ? DEFAULTS.retentionMs : stored === "forever" ? null : Number(stored);
    }
  }

  // ----- setup -----------------------------------------------------------------

  private migrate(): void {
    this.db.tx(() => {
      this.db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      const current = Number(this.getMeta("schema_version") ?? 0);
      if (current > SCHEMA_VERSION) {
        throw new Error(
          `The state file ${this.db.path} was written by a newer mcp-safewrite (schema ${current}, this version knows ${SCHEMA_VERSION}). Update mcp-safewrite, or point it at another state directory.`,
        );
      }
      for (let v = current; v < SCHEMA_VERSION; v++) this.db.exec(MIGRATIONS[v]!);
      if (current !== SCHEMA_VERSION) this.setMeta("schema_version", String(SCHEMA_VERSION));
    });
  }

  private loadSecret(): string {
    return this.db.tx(() => {
      this.db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('secret', ?)").run(randomBytes(32).toString("hex"));
      return String(this.getMeta("secret"));
    });
  }

  getMeta(k: string): string | undefined {
    const r = this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k);
    return r ? String(r["v"]) : undefined;
  }

  setMeta(k: string, v: string): void {
    this.db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  // ----- instances -------------------------------------------------------------

  registerInstance(id: string): void {
    const now = this.now();
    this.self = id;
    this.db.tx(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO instances (id, pid, host, started_at, heartbeat_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, process.pid, this.host, now, now);
      // Forget instances that have been gone for a day. Their rows were swept long ago.
      this.db.prepare("DELETE FROM instances WHERE heartbeat_at < ? AND id <> ?").run(now - 24 * 60 * 60_000, id);
    });
  }

  heartbeat(id: string): void {
    this.db.prepare("UPDATE instances SET heartbeat_at = ? WHERE id = ?").run(this.now(), id);
  }

  /** The owner's timer tick: writes the heartbeat and notes that this process is awake. */
  beat(id: string): void {
    const now = this.now();
    this.noteLook(now);
    this.heartbeat(id);
  }

  removeInstance(id: string): void {
    this.db.prepare("DELETE FROM instances WHERE id = ?").run(id);
    if (this.self === id) this.self = null;
  }

  /** The owner stopped without touching its rows (a crash, in tests). Its rows are then judged like anyone's. */
  forgetSelf(): void {
    this.self = null;
  }

  /**
   * Called before instances are judged. It keeps two times: this look, and the look
   * before it (at least one and a half heartbeat periods earlier).
   *
   * Why: when this process was away for a while (the laptop slept, the clock stepped),
   * every heartbeat in the file looks old, although its owner may be alive and about to
   * write a new one. So another instance is called dead only when its heartbeat was
   * already old at the look before this one too. After a gap, that gives every live
   * instance at least one and a half heartbeat periods to show it is there. A process
   * that looks for the first time has no earlier look and goes by the age alone.
   */
  private noteLook(now: number): void {
    if (this.lookNow === null) {
      this.lookNow = now;
      return;
    }
    const gap = now - this.lookNow;
    if (gap >= 0 && gap < DEFAULTS.heartbeatMs * 1.5) return;
    this.lookPrev = this.lookNow;
    this.lookNow = now;
    if ((gap > DEFAULTS.heartbeatMs * 2 || gap < 0) && this.self) {
      // Away for a while: say at once that this process is alive, before its timer does.
      try {
        this.heartbeat(this.self);
      } catch {
        /* the next timer tick writes it */
      }
    }
  }

  /**
   * An instance is dead when it has not heartbeated for `instanceDeadMs`. One exception:
   * when its process is still there on this machine (the laptop slept, the process was
   * paused), it gets 30 times longer before its calls are called lost. Calling a live
   * call lost can lead to it being sent twice.
   */
  instanceDead(instance: string | null, now: number): boolean {
    if (!instance) return true;
    // This process is running this code, so it is alive, whatever the clock says.
    if (instance === this.self) return false;
    const r = this.db.prepare("SELECT pid, host, heartbeat_at FROM instances WHERE id = ?").get(instance);
    if (!r) return true;
    const beat = Number(r["heartbeat_at"]);
    const age = now - beat;
    if (age <= this.deadMs) return false;
    // Old now, but not yet old at the look before this one: this process may have been
    // the one that was away. Judge it at the next look.
    if (this.lookPrev !== null && this.lookPrev - beat <= this.deadMs) return false;
    const pid = Number(r["pid"]);
    if (String(r["host"]) === this.host && pid !== process.pid && age <= this.deadMs * 30 && pidAlive(pid)) return false;
    return true;
  }

  // ----- reading ---------------------------------------------------------------

  getRow(id: string): WriteRow | undefined {
    const r = this.db.prepare("SELECT * FROM writes WHERE id = ?").get(id);
    return r ? toRow(r) : undefined;
  }

  get(id: string): WriteRecord | undefined {
    if (typeof id !== "string" || id === "") return undefined;
    const row = this.getRow(id.trim());
    if (!row) return undefined;
    return this.freshRow(row);
  }

  /** The row after the rules that depend on time were applied to it. */
  freshRow(row: WriteRow, dedupeWindowMs?: number, keyWindowMs?: number | null): WriteRow {
    if (!this.needsFreshen(row, dedupeWindowMs, keyWindowMs)) return row;
    return this.db.tx(() => {
      const again = this.getRow(row.id);
      return again ? this.freshen(again, dedupeWindowMs, keyWindowMs) : row;
    });
  }

  private needsFreshen(row: WriteRow, dedupeWindowMs?: number, keyWindowMs?: number | null): boolean {
    const now = this.now();
    if (row.status === "running") this.noteLook(now);
    if (row.status === "running") return this.instanceDead(row.instance, now);
    if (row.status === "pending") return row.approval.expiresAt !== null && now >= row.approval.expiresAt;
    if (row.status === "approved") return now >= this.approvedDeadline(row);
    return this.keyTimedOut(row, now, dedupeWindowMs, keyWindowMs);
  }

  /**
   * True when the row's key is past its time: an automatic key after the tool's dedupe
   * window, a caller key after the tool's key window. A declared key never times out.
   * Only a finished write lets go on a timer. A write whose outcome is unknown keeps its
   * key until it is resolved: the same call is never sent over an open question.
   */
  private keyTimedOut(row: WriteRow, now: number, dedupeWindowMs?: number, keyWindowMs?: number | null): boolean {
    if (!row.holdsKey || row.status !== "ok") return false;
    const windowMs = row.keySource === "auto" ? dedupeWindowMs : row.keySource === "caller" ? keyWindowMs : undefined;
    return windowMs !== undefined && windowMs !== null && now - row.createdAt >= windowMs;
  }

  /** An approved call that nobody sent expires as long after the decision as the request was given to be decided. */
  private approvedDeadline(row: WriteRow): number {
    const span = row.approval.expiresAt !== null ? Math.max(0, row.approval.expiresAt - row.createdAt) : DEFAULTS.approvalTimeoutMs;
    return (row.approval.decidedAt ?? row.createdAt) + span;
  }

  /**
   * Applies the rules that depend on time to one row. Call inside a transaction.
   *  - running, and its proxy instance stopped heartbeating: unknown. It keeps its key.
   *  - pending past its time: expired. Key freed.
   *  - approved and not sent for as long again: expired. Key freed.
   *  - an automatic key older than the tool's dedupe window lets go.
   *  - a caller key older than the tool's key window lets go.
   */
  freshen(row: WriteRow, dedupeWindowMs?: number, keyWindowMs?: number | null): WriteRow {
    const now = this.now();
    if (row.status === "running") this.noteLook(now);
    if (row.status === "running" && this.instanceDead(row.instance, now)) {
      this.db
        .prepare("UPDATE writes SET status = 'unknown', finished_at = ?, detail = ?, settled_how = 'dead' WHERE id = ? AND status = 'running'")
        .run(now, "The proxy that sent this call stopped before the answer came back. The call may or may not have happened.", row.id);
      row = this.getRow(row.id) ?? row;
    } else if (row.status === "pending" && row.approval.expiresAt !== null && now >= row.approval.expiresAt) {
      const minutes = Math.max(1, Math.round((row.approval.expiresAt - row.createdAt) / 60_000));
      this.db
        .prepare("UPDATE writes SET status = 'expired', finished_at = ?, holds_key = 0, undo_live = 0, detail = ? WHERE id = ? AND status = 'pending'")
        .run(now, `Nobody decided on this call within ${minutes} ${minutes === 1 ? "minute" : "minutes"}. Nothing was sent.`, row.id);
      row = this.getRow(row.id) ?? row;
    } else if (row.status === "approved" && now >= this.approvedDeadline(row)) {
      this.db
        .prepare("UPDATE writes SET status = 'expired', finished_at = ?, holds_key = 0, undo_live = 0, detail = ? WHERE id = ? AND status = 'approved'")
        .run(now, "This call was approved, and no proxy sent it in time. Nothing was sent.", row.id);
      row = this.getRow(row.id) ?? row;
    }
    if (this.keyTimedOut(row, now, dedupeWindowMs, keyWindowMs)) {
      // After the window an identical call, or the same caller key, is a new call. A
      // declared rule never gets here, and neither does a write with an unknown outcome.
      this.db.prepare("UPDATE writes SET holds_key = 0 WHERE id = ?").run(row.id);
      row = this.getRow(row.id) ?? row;
    }
    return row;
  }

  list(filter: WriteFilter = {}): WriteRecord[] {
    return this.listRows(filter);
  }

  /** `scopes`: only rows of these scopes, plus rows written before scopes existed. */
  listRows(filter: WriteFilter & { scopes?: string[] } = {}): WriteRow[] {
    this.sweep();
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter.scopes) {
      where.push(`scope IN (${["''", ...filter.scopes.map(() => "?")].join(", ")})`);
      params.push(...filter.scopes);
    }
    if (filter.server) {
      where.push("server = ?");
      params.push(filter.server);
    }
    if (filter.tool) {
      where.push("tool = ?");
      params.push(filter.tool);
    }
    if (filter.status !== undefined) {
      const list = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (list.length === 0) return [];
      where.push(`status IN (${list.map(() => "?").join(", ")})`);
      params.push(...list);
    } else if (!filter.includeDryRuns) {
      where.push("status <> 'dry_run'");
    }
    if (filter.since !== undefined) {
      where.push("created_at > ?");
      params.push(filter.since);
    }
    const limit = Math.max(1, Math.min(1000, Math.floor(filter.limit ?? 50)));
    const sql = `SELECT * FROM writes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`;
    return this.db
      .prepare(sql)
      .all(...params)
      .map(toRow);
  }

  /** The row that holds a key right now, after the time rules. Read only when nothing needs to change. */
  holder(server: string, tool: string, key: string, dedupeWindowMs?: number, keyWindowMs?: number | null, scope = ""): WriteRow | undefined {
    const r = this.keyHolder(scope, server, tool, key);
    if (!r) return undefined;
    const row = this.freshRow(toRow(r), dedupeWindowMs, keyWindowMs);
    return row.holdsKey ? row : undefined;
  }

  /** The row that holds a key in a scope. A row from before scopes (empty scope) holds it for every scope. */
  private keyHolder(scope: string, server: string, tool: string, key: string, notId?: string): SqlRow | undefined {
    return this.db
      .prepare("SELECT * FROM writes WHERE server = ? AND tool = ? AND key = ? AND holds_key = 1 AND scope IN (?, '') AND id <> ? ORDER BY scope DESC")
      .get(server, tool, key, scope, notId ?? "");
  }

  /** The undo of a write that still counts, if there is one. */
  liveUndoOf(id: string): WriteRow | undefined {
    const r = this.db.prepare("SELECT * FROM writes WHERE undoes = ? AND undo_live = 1").get(id);
    if (!r) return undefined;
    const row = this.freshRow(toRow(r));
    return row.undoLive ? row : undefined;
  }

  // ----- inserting -------------------------------------------------------------

  private insert(n: NewRow): WriteRow {
    const now = this.now();
    const stored = n.result ? storeResult(n.result, n.redact) : null;
    const holds = n.key && n.status !== "dry_run" ? 1 : 0;
    for (let attempt = 0; ; attempt++) {
      const id = newWriteId();
      if (this.db.prepare("SELECT 1 AS x FROM writes WHERE id = ?").get(id)) {
        if (attempt > 20) throw new Error("mcp-safewrite could not make a new write id.");
        continue;
      }
      this.db
        .prepare(
          `INSERT INTO writes (id, kind, server, tool, status, args, args_exact, result, result_partial, result_info, detail,
             key, key_source, key_label, holds_key, args_hash, created_at, sent_at, finished_at, undoes, undo_live,
             approval_required, approval_expires_at, instance, scope, scope_label)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          n.kind,
          n.server,
          n.tool,
          n.status,
          JSON.stringify(n.args),
          n.argsExact ? 1 : 0,
          stored ? JSON.stringify(stored.result) : null,
          stored?.partial ? 1 : 0,
          json(stored?.info ?? null),
          n.detail
            ? redactText(n.detail)
            : n.key?.alsoCarried && n.status !== "dry_run"
              ? `The call also carried ${n.key.alsoCarried}. The declared rule (${n.key.label}) decided, not that key.`
              : null,
          n.status === "dry_run" ? null : (n.key?.key ?? null),
          n.status === "dry_run" ? null : (n.key?.source ?? null),
          n.status === "dry_run" ? null : (n.key?.label ?? null),
          holds,
          n.argsHash,
          now,
          n.status === "pending" ? null : now,
          n.status === "dry_run" ? now : null,
          n.undoes ?? null,
          n.undoes && n.status !== "dry_run" ? 1 : 0,
          n.status === "pending" ? 1 : 0,
          n.status === "pending" ? (n.approvalExpiresAt ?? null) : null,
          n.instance,
          n.scope ?? "",
          n.scopeLabel ?? null,
        );
      return this.getRow(id)!;
    }
  }

  /**
   * The insert is the test. In one transaction: look at the row that holds the key, let
   * it go if the time rules say so, and insert. Whoever inserts runs. Everyone else gets
   * the holder back. The unique index is the backstop.
   */
  claim(n: NewRow, dedupeWindowMs: number, keyWindowMs?: number | null): ClaimOutcome {
    return this.db.tx(() => {
      if (n.instance) this.heartbeat(n.instance);
      const key = n.key?.key;
      if (key) {
        const r = this.keyHolder(n.scope ?? "", n.server, n.tool, key);
        if (r) {
          const h = this.freshen(toRow(r), dedupeWindowMs, keyWindowMs);
          if (h.holdsKey) return { holder: h };
        }
      }
      return { inserted: this.insert(n) };
    });
  }

  /** A row without a key: a native dry run. */
  insertPlain(n: NewRow): WriteRow {
    return this.db.tx(() => this.insert({ ...n, key: null }));
  }

  /** Takes the undo slot of a write. One live undo per write: the second caller gets the first one back. */
  claimUndo(n: NewRow & { undoes: string }): UndoClaimOutcome | { refused: string } {
    return this.db.tx(() => {
      if (n.instance) this.heartbeat(n.instance);
      const orig = this.getRow(n.undoes);
      if (!orig) return { refused: `No write with id ${n.undoes} is in the log.` };
      const r = this.db.prepare("SELECT * FROM writes WHERE undoes = ? AND undo_live = 1").get(n.undoes);
      if (r) {
        const live = this.freshen(toRow(r));
        if (live.undoLive) return { existing: live };
      }
      if (orig.undoneBy) return { refused: `Write ${orig.id} was already undone by ${orig.undoneBy}.` };
      if (orig.status !== "ok") return { refused: `Write ${orig.id} is ${orig.status} now. Only a write that finished without error can be undone.` };
      return { inserted: this.insert({ ...n, key: null }) };
    });
  }

  // ----- transitions -----------------------------------------------------------

  /** approved -> running, once. True for the one caller that may send. */
  claimApproved(id: string, instance: string): boolean {
    return this.db.tx(() => {
      this.heartbeat(instance);
      const row = this.getRow(id);
      if (!row) return false;
      const fresh = this.freshen(row);
      if (fresh.status !== "approved") return false;
      const now = this.now();
      return this.db.prepare("UPDATE writes SET status = 'running', sent_at = ?, instance = ? WHERE id = ? AND status = 'approved'").run(now, instance, id).changes === 1;
    });
  }

  /** approved -> failed, for an approved call that no proxy is able to send. */
  failApproved(id: string, detail: string): boolean {
    return (
      this.db
        .prepare("UPDATE writes SET status = 'failed', finished_at = ?, holds_key = 0, undo_live = 0, detail = ?, settled_how = 'unsendable' WHERE id = ? AND status = 'approved'")
        .run(this.now(), detail, id).changes === 1
    );
  }

  /** A pending row changes hands when its first proxy is gone, so a later one may watch it. */
  adoptPending(id: string, instance: string): void {
    this.db.prepare("UPDATE writes SET instance = ? WHERE id = ? AND status IN ('pending', 'approved')").run(instance, id);
  }

  /**
   * Records how a sent call ended. Only the instance that sent it may do this.
   * An answer that arrives late is still recorded: after the row was called unknown,
   * and after it was settled by a lookup or by hand.
   */
  finish(id: string, instance: string, o: FinishOutcome): WriteRow | undefined {
    return this.db.tx(() => {
      const row = this.getRow(id);
      if (!row || row.instance !== instance) return row;
      const live = row.status === "running";
      const lateOverUnknown = row.status === "unknown" && o.status !== "unknown";
      const lateOverSettled =
        row.kind === "call" &&
        o.status === "ok" &&
        (row.status === "failed" || row.status === "ok") &&
        (row.settledHow === "lookup" || row.settledHow === "resolve") &&
        !row.undoneBy;
      if (!live && !lateOverUnknown && !lateOverSettled) return row;
      const now = this.now();
      const stored = o.result ? storeResult(o.result, o.redact) : null;
      const detail = o.detail ? redactText(o.detail) : null;
      if (o.status === "ok") {
        let holds = row.key ? 1 : 0;
        if (row.key && !row.holdsKey) {
          // The key was freed while the answer was on its way. Take it back unless another call has it.
          if (this.keyHolder(row.scope, row.server, row.tool, row.key, id)) holds = 0;
        }
        const lateNote = live ? detail : `The answer arrived late, after this write was ${row.settledHow === "lookup" || row.settledHow === "resolve" ? "settled another way" : "marked unknown"}. This is the real answer.`;
        this.db
          .prepare(
            "UPDATE writes SET status = 'ok', result = ?, result_partial = ?, result_info = ?, detail = COALESCE(?, CASE WHEN settled_how IS NULL THEN detail END), finished_at = ?, holds_key = ?, recovered = 0, settled_how = 'answer' WHERE id = ?",
          )
          .run(stored ? JSON.stringify(stored.result) : null, stored?.partial ? 1 : 0, json(stored?.info ?? null), lateNote, now, holds, id);
        if (row.kind === "undo" && row.undoes) this.markUndone(row.undoes, id);
      } else if (o.status === "failed") {
        this.db
          .prepare(
            "UPDATE writes SET status = 'failed', result = ?, result_partial = ?, result_info = ?, detail = ?, finished_at = ?, holds_key = 0, undo_live = 0, settled_how = 'answer' WHERE id = ?",
          )
          .run(stored ? JSON.stringify(stored.result) : null, stored?.partial ? 1 : 0, json(stored?.info ?? null), detail, now, id);
      } else {
        this.db.prepare("UPDATE writes SET status = 'unknown', detail = ?, finished_at = ?, settled_how = 'answer' WHERE id = ?").run(detail, now, id);
      }
      return this.getRow(id);
    });
  }

  /**
   * running -> approved, for an approved call whose send never left the proxy (the upstream
   * was not connected). The approval is not used up: the next ask sends it.
   */
  unclaim(id: string, instance: string): WriteRow | undefined {
    return this.db.tx(() => {
      this.db
        .prepare("UPDATE writes SET status = 'approved', sent_at = NULL WHERE id = ? AND instance = ? AND status = 'running' AND approval_required = 1 AND approval_decision = 'approved'")
        .run(id, instance);
      return this.getRow(id);
    });
  }

  private markUndone(originalId: string, undoId: string): void {
    this.db.prepare("UPDATE writes SET undone_by = ?, holds_key = 0 WHERE id = ?").run(undoId, originalId);
  }

  /** unknown -> ok with the lookup tool's answer. */
  recoverUnknown(id: string, lookupResult: ToolResult, redact?: string[]): boolean {
    return this.db.tx(() => {
      const stored = storeResult(lookupResult, redact);
      return (
        this.db
          .prepare(
            "UPDATE writes SET status = 'ok', result = NULL, lookup_result = ?, result_partial = ?, result_info = ?, recovered = 1, settled_how = 'lookup', detail = ?, finished_at = ? WHERE id = ? AND status = 'unknown'",
          )
          .run(
            JSON.stringify(stored.result),
            stored.partial ? 1 : 0,
            json(stored.info),
            "No answer came back from the call. The lookup tool found that it happened. The answer of the call itself was lost. The lookup's answer is stored next to it.",
            this.now(),
            id,
          ).changes === 1
      );
    });
  }

  /** unknown -> failed after the lookup tool did not find the write. Frees the key. */
  failUnknown(id: string, detail: string): boolean {
    return (
      this.db
        .prepare("UPDATE writes SET status = 'failed', holds_key = 0, undo_live = 0, settled_how = 'lookup', detail = ?, finished_at = ? WHERE id = ? AND status = 'unknown'")
        .run(redactText(detail), this.now(), id).changes === 1
    );
  }

  /** running rows of one instance -> unknown. Used at shutdown for calls that did not answer in time. */
  abandonRunning(instance: string, detail: string): number {
    return this.db
      .prepare("UPDATE writes SET status = 'unknown', finished_at = ?, detail = ?, settled_how = 'shutdown' WHERE instance = ? AND status = 'running'")
      .run(this.now(), detail, instance).changes;
  }

  bumpReplays(id: string): void {
    this.db.prepare("UPDATE writes SET replays = replays + 1 WHERE id = ?").run(id);
  }

  setPrior(id: string, o: { value: unknown; exact: boolean } | { note: string }): void {
    if ("note" in o) this.db.prepare("UPDATE writes SET prior = NULL, prior_exact = 0, prior_note = ? WHERE id = ?").run(redactText(o.note), id);
    else this.db.prepare("UPDATE writes SET prior = ?, prior_exact = ?, prior_note = NULL WHERE id = ?").run(JSON.stringify(o.value ?? null), o.exact ? 1 : 0, id);
  }

  setAfter(id: string, value: unknown, hash: string): void {
    this.db.prepare("UPDATE writes SET after = ?, after_hash = ? WHERE id = ?").run(JSON.stringify(value ?? null), hash, id);
  }

  // ----- what a person does ----------------------------------------------------

  approve(id: string, by: string): WriteRecord | { refused: string } {
    return this.db.tx(() => {
      const found = this.getRow(String(id).trim());
      if (!found) return { refused: `No write with id ${id} is in the log.` };
      const row = this.freshen(found);
      if (row.status !== "pending") return { refused: this.notPending(row, "approved") };
      this.db
        .prepare("UPDATE writes SET status = 'approved', approval_decided_at = ?, approval_decision = 'approved', approval_decided_by = ? WHERE id = ? AND status = 'pending'")
        .run(this.now(), by, row.id);
      return this.getRow(row.id)!;
    });
  }

  reject(id: string, by: string, reason?: string): WriteRecord | { refused: string } {
    return this.db.tx(() => {
      const found = this.getRow(String(id).trim());
      if (!found) return { refused: `No write with id ${id} is in the log.` };
      const row = this.freshen(found);
      // An approved call that was not sent yet can still be stopped.
      if (row.status !== "pending" && row.status !== "approved") return { refused: this.notPending(row, "rejected") };
      const why = reason && reason.trim() !== "" ? reason.trim() : null;
      this.db
        .prepare(
          `UPDATE writes SET status = 'rejected', finished_at = ?, holds_key = 0, undo_live = 0, approval_decided_at = ?, approval_decision = 'rejected',
             approval_decided_by = ?, approval_reason = ?, detail = ? WHERE id = ? AND status IN ('pending', 'approved')`,
        )
        .run(this.now(), this.now(), by, why, why ? `Rejected by ${by}: ${why}` : `Rejected by ${by}.`, row.id);
      return this.getRow(row.id)!;
    });
  }

  private notPending(row: WriteRow, verb: string): string {
    const what =
      row.status === "approved"
        ? "was already approved"
        : row.status === "rejected"
          ? "was already rejected"
          : row.status === "expired"
            ? "expired before anyone decided, and nothing was sent"
            : row.status === "running"
              ? "was approved and is being sent"
              : row.approval.required
                ? `was already approved and sent (status ${row.status})`
                : `did not wait for approval (status ${row.status})`;
    return `Write ${row.id} cannot be ${verb}: it ${what}.`;
  }

  resolve(id: string, outcome: "happened" | "did_not_happen", by: string): WriteRecord | { refused: string } {
    return this.db.tx(() => {
      const found = this.getRow(String(id).trim());
      if (!found) return { refused: `No write with id ${id} is in the log.` };
      if (outcome !== "happened" && outcome !== "did_not_happen") {
        return { refused: `The outcome must be "happened" or "did_not_happen". Nothing was changed.` };
      }
      const row = this.freshen(found);
      if (row.status !== "unknown") {
        return { refused: `Write ${row.id} is ${row.status}. Only a write with status unknown (sent, no answer) can be resolved. Nothing was changed.` };
      }
      const now = this.now();
      if (outcome === "happened") {
        this.db
          .prepare("UPDATE writes SET status = 'ok', finished_at = ?, settled_how = 'resolve', detail = ? WHERE id = ? AND status = 'unknown'")
          .run(now, `No answer came back from the call. ${by} marked it as happened. No result was stored.`, row.id);
        if (row.kind === "undo" && row.undoes) this.markUndone(row.undoes, row.id);
      } else {
        this.db
          .prepare("UPDATE writes SET status = 'failed', finished_at = ?, holds_key = 0, undo_live = 0, settled_how = 'resolve', detail = ? WHERE id = ? AND status = 'unknown'")
          .run(now, `No answer came back from the call. ${by} marked it as not happened.`, row.id);
      }
      return this.getRow(row.id)!;
    });
  }

  /**
   * A finished write lets go of its key. The write stays in the log as done. This is the
   * way out for a declared rule on a tool with no undo: a person decides that the same
   * call may run again.
   */
  release(id: string, by: string): WriteRecord | { refused: string } {
    return this.db.tx(() => {
      const found = this.getRow(String(id).trim());
      if (!found) return { refused: `No write with id ${id} is in the log.` };
      const row = this.freshen(found);
      const what = row.kind === "undo" ? "Undo" : "Write";
      switch (row.status) {
        case "running":
          return { refused: `${what} ${row.id} is still running, so its key cannot be released. Wait for it to finish. Nothing was changed.` };
        case "pending":
          return { refused: `${what} ${row.id} waits for approval and was not sent. To stop it and free its key, run: mcp-safewrite reject ${row.id}. Nothing was changed.` };
        case "approved":
          return { refused: `${what} ${row.id} was approved and is not sent yet. To stop it and free its key, run: mcp-safewrite reject ${row.id}. Nothing was changed.` };
        case "unknown":
          return {
            refused: `${what} ${row.id} was sent and no answer came back. Settle it first with: mcp-safewrite resolve ${row.id} happened, or: mcp-safewrite resolve ${row.id} not-happened. "not-happened" frees the key. Nothing was changed.`,
          };
        default:
          break;
      }
      if (!row.holdsKey || !row.key) {
        const why = !row.key ? "it has no key" : row.undoneBy ? `it was undone by ${row.undoneBy} and its key is already free` : `its key is already free (status ${row.status})`;
        return { refused: `${what} ${row.id} holds no key: ${why}. There is nothing to release. Nothing was changed.` };
      }
      const now = this.now();
      const note = `Key released by ${by} at ${new Date(now).toISOString()}. The write is still logged as done. The same call can be sent again.`;
      this.db
        .prepare("UPDATE writes SET holds_key = 0, detail = CASE WHEN detail IS NULL OR detail = '' THEN ? ELSE detail || ' ' || ? END WHERE id = ? AND holds_key = 1")
        .run(note, note, row.id);
      return this.getRow(row.id)!;
    });
  }

  /** True when the proxy instance that made the row heartbeated a moment ago. */
  isWatched(id: string): boolean {
    const row = this.getRow(String(id).trim());
    if (!row || !row.instance) return false;
    const r = this.db.prepare("SELECT heartbeat_at FROM instances WHERE id = ?").get(row.instance);
    if (!r) return false;
    return this.now() - Number(r["heartbeat_at"]) <= this.deadMs;
  }

  sweep(now?: number): void {
    const run = (): void => {
      this.noteLook(this.now());
      const rows = this.db.prepare("SELECT * FROM writes WHERE status IN ('pending', 'approved', 'running')").all().map(toRow);
      if (rows.length === 0) return;
      const stale = rows.filter((r) => this.needsFreshen(r));
      if (stale.length === 0) return;
      this.db.tx(() => {
        for (const r of stale) {
          const again = this.getRow(r.id);
          if (again) this.freshen(again);
        }
      });
    };
    if (now === undefined) return run();
    const saved = this.clock;
    this.clock = () => now;
    try {
      run();
    } finally {
      this.clock = saved;
    }
  }

  /**
   * Retention. A row older than the retention time that is not in flight:
   *  - holds a caller or declared key: its arguments, result and snapshots are removed.
   *    The key and the digest stay, so "one invoice per order" still holds.
   *  - anything else (automatic key, no key, or a key it no longer holds): deleted whole.
   */
  prune(now?: number): { stripped: number; deleted: number } {
    if (this.retentionMs === null) return { stripped: 0, deleted: 0 };
    const cutoff = (now ?? this.now()) - this.retentionMs;
    return this.db.tx(() => {
      const inFlight = IN_FLIGHT.map((s) => `'${s}'`).join(", ");
      const stripped = this.db
        .prepare(
          `UPDATE writes SET args = NULL, args_exact = 0, result = NULL, result_partial = 0, result_info = NULL, prior = NULL, after = NULL, stripped = 1
           WHERE created_at < ? AND stripped = 0 AND holds_key = 1 AND key_source IN ('caller', 'unique') AND status NOT IN (${inFlight})`,
        )
        .run(cutoff).changes;
      const deleted = this.db
        .prepare(
          `DELETE FROM writes WHERE created_at < ? AND status NOT IN (${inFlight})
             AND NOT (holds_key = 1 AND key_source IN ('caller', 'unique'))`,
        )
        .run(cutoff).changes;
      return { stripped, deleted };
    });
  }

  close(): void {
    this.db.close();
  }
}
