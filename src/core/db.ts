/**
 * A small synchronous SQLite adapter with two drivers behind one interface.
 *
 * `node:sqlite` is used when it loads (Node 22.13 and later, no flag). Otherwise the
 * optional dependency `better-sqlite3` is used (Node 20). `MCP_SAFEWRITE_SQLITE=node`
 * or `MCP_SAFEWRITE_SQLITE=better-sqlite3` forces one of them.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, unknown>;

export interface Stmt {
  run(...params: SqlValue[]): { changes: number };
  get(...params: SqlValue[]): SqlRow | undefined;
  all(...params: SqlValue[]): SqlRow[];
}

export interface Db {
  readonly driver: "node" | "better-sqlite3";
  readonly path: string;
  exec(sql: string): void;
  /** Prepared statements are cached by their SQL text. */
  prepare(sql: string): Stmt;
  /** Runs `fn` inside BEGIN IMMEDIATE. A call made inside another one joins it. */
  tx<T>(fn: () => T): T;
  close(): void;
  readonly closed: boolean;
}

export const DB_FILE = "state.db";

interface RawStmt {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface RawDb {
  exec(sql: string): void;
  prepare(sql: string): RawStmt;
  close(): void;
}

const require_ = createRequire(import.meta.url);

type DriverName = "node" | "better-sqlite3";

/** Loads node:sqlite and hides only its ExperimentalWarning. Every other warning still prints. */
function withoutSqliteWarning<T>(fn: () => T): T {
  const original = process.emitWarning;
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const text = typeof warning === "string" ? warning : warning?.message ?? "";
    const first = rest[0];
    const type =
      typeof first === "string"
        ? first
        : first && typeof first === "object" && "type" in first
          ? String((first as { type?: unknown }).type)
          : typeof warning === "object" && warning
            ? warning.name
            : "";
    if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
    return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
  try {
    return fn();
  } finally {
    process.emitWarning = original;
  }
}

function openNode(path: string): RawDb {
  return withoutSqliteWarning(() => {
    const mod = require_("node:sqlite") as { DatabaseSync: new (path: string) => RawDb };
    return new mod.DatabaseSync(path);
  });
}

function openBetter(path: string): RawDb {
  const mod = require_("better-sqlite3") as unknown;
  const Ctor = (typeof mod === "function" ? mod : (mod as { default: unknown }).default) as new (path: string) => RawDb;
  return new Ctor(path);
}

function openRaw(path: string): { raw: RawDb; driver: DriverName } {
  const forced = (process.env["MCP_SAFEWRITE_SQLITE"] ?? "").trim().toLowerCase();
  if (forced !== "" && forced !== "node" && forced !== "better-sqlite3") {
    throw new Error(`MCP_SAFEWRITE_SQLITE is "${forced}". Use "node" or "better-sqlite3", or leave it unset.`);
  }
  const reasons: string[] = [];
  if (forced !== "better-sqlite3") {
    try {
      return { raw: openNode(path), driver: "node" };
    } catch (e) {
      reasons.push(`node:sqlite: ${errText(e)}`);
      if (forced === "node") {
        throw new Error(`MCP_SAFEWRITE_SQLITE=node was asked for and node:sqlite did not open ${path}: ${errText(e)}. node:sqlite needs Node 22.13 or later.`);
      }
    }
  }
  try {
    return { raw: openBetter(path), driver: "better-sqlite3" };
  } catch (e) {
    reasons.push(`better-sqlite3: ${errText(e)}`);
  }
  throw new Error(
    `mcp-safewrite could not open SQLite at ${path}. Node 22.13 or later has it built in. ` +
      `On Node 20 the optional dependency better-sqlite3 must have installed: run "npm install better-sqlite3". (${reasons.join("; ")})`,
  );
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Opens (and creates) the state file in `stateDir`. Directory 0700 when created here, file 0600. */
export function openDb(stateDir: string): Db {
  if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, DB_FILE);
  // Create the file with tight permissions before SQLite touches it. SQLite gives the
  // -wal and -shm files the permissions of the main file.
  closeSync(openSync(path, "a", 0o600));
  try {
    chmodSync(path, 0o600);
  } catch {
    /* a file system without modes */
  }
  const { raw, driver } = openRaw(path);
  const cache = new Map<string, Stmt>();
  let depth = 0;
  let closed = false;

  const wrap = (s: RawStmt): Stmt => ({
    run: (...p) => ({ changes: Number(s.run(...p).changes) }),
    get: (...p) => (s.get(...p) as SqlRow | undefined) ?? undefined,
    all: (...p) => s.all(...p) as SqlRow[],
  });

  const db: Db = {
    driver,
    path,
    get closed() {
      return closed;
    },
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      let s = cache.get(sql);
      if (!s) {
        s = wrap(raw.prepare(sql));
        cache.set(sql, s);
      }
      return s;
    },
    tx<T>(fn: () => T): T {
      if (depth > 0) return fn();
      raw.exec("BEGIN IMMEDIATE");
      depth = 1;
      try {
        const out = fn();
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        try {
          raw.exec("ROLLBACK");
        } catch {
          /* the transaction is already gone */
        }
        throw e;
      } finally {
        depth = 0;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      cache.clear();
      try {
        raw.close();
      } catch {
        /* already closed */
      }
    },
  };

  // busy_timeout first, so the pragmas below wait when another process is opening the file.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  // FULL: a committed row survives power loss. The log is small and a lost "sent" row
  // could let a call go out twice.
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}
