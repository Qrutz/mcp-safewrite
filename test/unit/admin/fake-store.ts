import type { Store, WriteFilter, WriteRecord } from "../../../src/types.js";

/** A small in-memory Store with the same refusal behaviour the admin code relies on. */
export class FakeStore implements Store {
  rows = new Map<string, WriteRecord>();
  closed = false;
  sweeps = 0;
  constructor(public clock: () => number = () => Date.now()) {}

  add(partial: Partial<WriteRecord> & { id: string }): WriteRecord {
    const r: WriteRecord = {
      kind: "call",
      server: "billing",
      tool: "create_invoice",
      status: "ok",
      args: { order_id: "O-1" },
      result: { content: [{ type: "text", text: "done" }] },
      resultPartial: false,
      detail: null,
      key: null,
      keySource: null,
      keyLabel: null,
      holdsKey: false,
      argsHash: "h",
      createdAt: this.clock(),
      sentAt: null,
      finishedAt: null,
      undoes: null,
      undoneBy: null,
      prior: null,
      after: null,
      instance: null,
      replays: 0,
      scopeLabel: null,
      ...partial,
      approval: {
        required: false,
        expiresAt: null,
        decidedAt: null,
        decision: null,
        decidedBy: null,
        reason: null,
        ...(partial.approval ?? {}),
      },
    };
    this.rows.set(r.id, r);
    return r;
  }

  pending(id: string, extra: Partial<WriteRecord> = {}): WriteRecord {
    return this.add({
      id,
      status: "pending",
      result: null,
      holdsKey: true,
      ...extra,
      approval: { required: true, expiresAt: this.clock() + 600_000, decidedAt: null, decision: null, decidedBy: null, reason: null },
    });
  }

  get(id: string): WriteRecord | undefined {
    const r = this.rows.get(id);
    return r ? structuredClone(r) : undefined;
  }

  list(filter: WriteFilter = {}): WriteRecord[] {
    const statuses = filter.status === undefined ? undefined : Array.isArray(filter.status) ? filter.status : [filter.status];
    return [...this.rows.values()]
      .filter((r) => (filter.server ? r.server === filter.server : true))
      .filter((r) => (filter.tool ? r.tool === filter.tool : true))
      .filter((r) => (statuses ? statuses.includes(r.status) : true))
      .filter((r) => (filter.includeDryRuns ? true : r.status !== "dry_run"))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, filter.limit ?? 50)
      .map((r) => structuredClone(r));
  }

  private decide(id: string, by: string, decision: "approved" | "rejected", reason?: string): WriteRecord | { refused: string } {
    const r = this.rows.get(id);
    if (!r) return { refused: `No write has the id ${id}.` };
    if (r.status !== "pending") return { refused: `${id} is ${r.status}, not waiting for approval.` };
    r.status = decision;
    if (decision === "rejected") r.holdsKey = false;
    r.approval = { ...r.approval, decision, decidedBy: by, decidedAt: this.clock(), reason: reason ?? null };
    return structuredClone(r);
  }

  approve(id: string, by: string) {
    return this.decide(id, by, "approved");
  }
  reject(id: string, by: string, reason?: string) {
    return this.decide(id, by, "rejected", reason);
  }
  resolve(id: string, outcome: "happened" | "did_not_happen", by: string): WriteRecord | { refused: string } {
    const r = this.rows.get(id);
    if (!r) return { refused: `No write has the id ${id}.` };
    if (r.status !== "unknown") return { refused: `${id} is ${r.status}, not unknown.` };
    r.status = outcome === "happened" ? "ok" : "failed";
    r.holdsKey = outcome === "happened";
    r.detail = `Resolved by ${by}.`;
    return structuredClone(r);
  }
  /** Ids of rows whose proxy is alive. */
  watched = new Set<string>();
  isWatched(id: string): boolean {
    return this.watched.has(id);
  }
  release(id: string, by: string): WriteRecord | { refused: string } {
    const r = this.rows.get(id);
    if (!r) return { refused: `No write has the id ${id}.` };
    if (r.status === "pending") return { refused: `Write ${id} waits for approval. Run: mcp-safewrite reject ${id}. Nothing was changed.` };
    if (r.status !== "ok" || !r.holdsKey) return { refused: `Write ${id} holds no key. Nothing was changed.` };
    r.holdsKey = false;
    r.detail = `Key released by ${by} at ${new Date(this.clock()).toISOString()}.`;
    return structuredClone(r);
  }
  sweep(now = this.clock()): void {
    this.sweeps++;
    for (const r of this.rows.values()) {
      if (r.status === "pending" && r.approval.expiresAt !== null && r.approval.expiresAt <= now) {
        r.status = "expired";
        r.holdsKey = false;
      }
    }
  }
  prune() {
    return { stripped: 0, deleted: 0 };
  }
  close(): void {
    this.closed = true;
  }
}
