/**
 * The proxy's own five tools. The descriptions say when to call each one, so a model
 * reaches for them without being told.
 */
import type { OwnTool, ToolResult, WriteStatus } from "../types.js";
import { DRY_RUN_ARG } from "../types.js";
import { dryRunCall } from "./dryrun.js";
import { ago, refuse, say, short, textBlock, TAG, META_KEY } from "./messages.js";
import type { Engine } from "./pipeline.js";
import { undoAvailability } from "./undo.js";

const STATUSES: WriteStatus[] = ["pending", "approved", "running", "ok", "failed", "unknown", "rejected", "expired", "dry_run"];

function asId(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function statusWords(status: WriteStatus): string {
  switch (status) {
    case "pending":
      return "waits for approval";
    case "approved":
      return "approved, not sent yet";
    case "running":
      return "running";
    case "ok":
      return "done";
    case "failed":
      return "failed";
    case "unknown":
      return "unknown (sent, no answer)";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    case "dry_run":
      return "dry run";
  }
}

function recentWrites(engine: Engine, args: Record<string, unknown>): ToolResult {
  const limitRaw = Number(args["limit"]);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(50, Math.floor(limitRaw)) : 10;
  const statusArg = typeof args["status"] === "string" ? (args["status"] as string).trim() : "";
  if (statusArg !== "" && !STATUSES.includes(statusArg as WriteStatus)) {
    return refuse(`"${statusArg}" is not a status. Use one of: ${STATUSES.join(", ")}.`);
  }
  const serverArg = typeof args["server"] === "string" ? (args["server"] as string).trim() : "";
  const rows = engine.store.listRows({
    scopes: engine.ownScopes(),
    limit,
    ...(statusArg ? { status: statusArg as WriteStatus } : {}),
    ...(serverArg ? { server: serverArg } : {}),
    includeDryRuns: args["include_dry_runs"] === true,
  });
  const now = engine.now();

  const problems: Array<{ server: string; problem: string }> = [];
  for (const s of engine.policies.servers()) {
    const p = engine.policies.serverProblem(s);
    if (p) problems.push({ server: s, problem: p });
  }
  const lines: string[] = [];
  lines.push(
    problems.length === 0
      ? "safewrite_status: every configured server is connected."
      : `safewrite_status: ${problems.map((p) => `server "${p.server}" is not connected (${p.problem}). Its tools are absent`).join("; ")}.`,
  );
  if (rows.length === 0) lines.push("No writes in the log match.");
  else lines.push(`${rows.length} ${rows.length === 1 ? "write" : "writes"}, newest first. Reads are not logged.`);

  const items = rows.map((row) => {
    const undo = row.kind === "call" && row.status === "ok" ? undoAvailability(engine, row) : { available: false, why: "" };
    const name = engine.policies.exposedName(row.server, row.tool);
    const parts = [
      row.id,
      ago(Math.max(0, now - row.createdAt)),
      statusWords(row.status),
      row.kind === "undo" ? `undo of ${row.undoes} with ${name}` : name,
      `server ${row.server}`,
      row.stripped ? "arguments removed after retention" : `arguments ${short(row.args ?? {}, 160)}`,
    ];
    if (row.keySource && row.keySource !== "auto") parts.push(`key ${row.keyLabel}`);
    if (row.undoneBy) parts.push(`undone by ${row.undoneBy}`);
    else if (row.kind === "call" && row.status === "ok") parts.push(undo.available ? "undo available" : "no undo");
    if (row.replays > 0) parts.push(`answered ${row.replays} ${row.replays === 1 ? "repeat" : "repeats"}`);
    if (row.status === "unknown") parts.push(`settle with resolve_write`);
    if (row.status === "pending") parts.push(`check with approval_status`);
    if ((row.status === "failed" || row.status === "rejected" || row.status === "expired") && row.detail) parts.push(short(row.detail, 160));
    lines.push(parts.join(" | "));
    return {
      id: row.id,
      kind: row.kind,
      tool: name,
      server: row.server,
      status: row.status,
      createdAt: new Date(row.createdAt).toISOString(),
      ageMs: Math.max(0, now - row.createdAt),
      arguments: row.args,
      key: row.keySource ? { source: row.keySource, label: row.keyLabel } : null,
      undoAvailable: undo.available,
      undoes: row.undoes,
      undoneBy: row.undoneBy,
      replays: row.replays,
      detail: row.detail,
    };
  });
  return {
    content: [textBlock(`${TAG} ${lines.join("\n")}`)],
    structuredContent: { servers: { notConnected: problems }, writes: items },
    _meta: { [META_KEY]: { count: rows.length } },
  };
}

async function previewWrite(engine: Engine, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<ToolResult> {
  const name = typeof args["tool"] === "string" ? (args["tool"] as string).trim() : "";
  if (name === "") return refuse(`preview_write needs "tool", the name of the tool you would call, and "arguments". Nothing was sent.`);
  const target = engine.policies.resolveExposedName(name);
  if (!target) return refuse(`No tool named "${name}" is known to the proxy. Use the name from the tool list. Nothing was sent.`);
  const policy = engine.policies.policy(target.server, target.tool);
  if (!policy) return refuse(engine.unavailable(target.server, target.tool));
  if (policy.kind === "read") return refuse(`"${name}" is a read tool. A read changes nothing, so there is nothing to preview. Call it directly.`);
  const raw = args["arguments"];
  if (raw !== undefined && (raw === null || typeof raw !== "object" || Array.isArray(raw))) {
    return refuse(`"arguments" must be an object: the arguments you would pass to ${name}. Nothing was sent.`);
  }
  const callArgs = { ...((raw as Record<string, unknown> | undefined) ?? {}) };
  delete callArgs[DRY_RUN_ARG];
  const parsed = engine.parse(policy, callArgs);
  if ("refused" in parsed) return refuse(parsed.refused);
  return dryRunCall(engine, policy, { ...parsed, dryRun: true }, signal);
}

function resolveWrite(engine: Engine, args: Record<string, unknown>): ToolResult {
  const id = asId(args["id"]);
  if (id === "") return refuse(`resolve_write needs "id" and "outcome". Call recent_writes to see the ids. Nothing was changed.`);
  const raw = typeof args["outcome"] === "string" ? (args["outcome"] as string).trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  const outcome = raw === "happened" ? "happened" : raw === "did_not_happen" || raw === "not_happened" ? "did_not_happen" : undefined;
  if (!outcome) return refuse(`"outcome" must be "happened" or "did_not_happen". Nothing was changed.`);
  if (!engine.ownRow(id)) return refuse(`No write with id ${id} is in the log of this proxy. Call recent_writes to see the ids. Nothing was changed.`, { id });
  const r = engine.store.resolve(id, outcome, "the agent");
  if ("refused" in r) return refuse(r.refused, { id });
  const meta = { id: r.id, status: r.status, kind: r.kind };
  if (r.kind === "undo") {
    return outcome === "happened"
      ? say(`Undo ${r.id} is now marked as happened. Write ${r.undoes} counts as undone and its key is free.`, meta)
      : say(`Undo ${r.id} is now marked as not happened. Write ${r.undoes} is still logged as done. You can call undo_write for it again.`, meta);
  }
  return outcome === "happened"
    ? say(`Write ${r.id} is now marked as happened. It keeps its key, so the same call is answered from the log and not sent again. No result was stored for it.`, meta)
    : say(`Write ${r.id} is now marked as not happened. Its key is free. Send the call again and it will be sent.`, meta);
}

export function buildOwnTools(engine: Engine): OwnTool[] {
  return [
    {
      name: "recent_writes",
      title: "Recent writes",
      description:
        "Lists the writes you made through this proxy, newest first: id, age, status, tool, arguments, and whether undo is available. Call this when the user asks what you did or changed, before you undo something, and after a timeout or error to see whether a write went through. Also shows servers that are not connected.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 50, description: "How many writes to list. Default 10." },
          status: { type: "string", enum: STATUSES, description: "Only writes with this status." },
          server: { type: "string", description: "Only writes on this server." },
          include_dry_runs: { type: "boolean", description: "Also list native dry runs. Default false." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args) => recentWrites(engine, args ?? {}),
    },
    {
      name: "undo_write",
      title: "Undo a write",
      description:
        'Undoes one earlier write by its id. Call this when the user says "take that back", "undo that" or "revert it", or when you made a write by mistake. Get the id from the write\'s result or from recent_writes. If the write cannot be undone, the answer says why and what stays. Pass dry_run: true to see the undo call first.',
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: 'The write id, like "w_abc23456".' },
          dry_run: { type: "boolean", description: "True: show the undo call and send nothing." },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      handler: async (args, ctx) => {
        const flag = (args ?? {})["dry_run"];
        const dry = flag === true || (typeof flag === "string" && ["true", "1", "yes"].includes(flag.trim().toLowerCase()));
        if (flag !== undefined && flag !== null && !dry && flag !== false && !(typeof flag === "string" && ["false", "0", "no", ""].includes(flag.trim().toLowerCase()))) {
          return refuse("dry_run must be true or false. Nothing was sent.");
        }
        return engine.undo({ id: asId((args ?? {})["id"]), dryRun: dry }, ctx?.clientSignal);
      },
    },
    {
      name: "approval_status",
      title: "Approval status",
      description:
        "Waits for a person's decision on a write that needs approval, then returns the result, the rejection, or \"still pending\". Call this when a write answered that it waits for approval, with the id it gave you. Call it again while it is still pending. Do not send the write again under a new key.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: 'The write id from the pending answer, like "w_abc23456".' } },
        required: ["id"],
        additionalProperties: false,
      },
      // It may send the approved call, so it is not read-only.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      handler: async (args, ctx) => {
        const id = asId((args ?? {})["id"]);
        if (id === "") return refuse(`approval_status needs the id of the write that waits, like "w_abc23456". Call recent_writes with status "pending" to find it.`);
        try {
          return await engine.approvalStatus(id, ctx?.clientSignal);
        } catch (e) {
          return refuse(`mcp-safewrite hit an internal error: ${e instanceof Error ? e.message : String(e)}. Call recent_writes to see the state of write ${id}.`);
        }
      },
    },
    {
      name: "preview_write",
      title: "Preview a write",
      description:
        "Shows what a write would do without doing it: the exact call, whether it would be sent, replayed, refused or held for approval, and whether it could be undone. Call this before a write you are unsure about, or when the user asks what would happen. Pass the tool name and the arguments you would use.",
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "The name of the write tool, as it appears in the tool list." },
          arguments: { type: "object", description: "The arguments you would pass to that tool.", additionalProperties: true },
        },
        required: ["tool"],
        additionalProperties: false,
      },
      // Sends nothing by default. Where a tool has its own dry-run mode, the upstream sees the call in that mode.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      handler: async (args, ctx) => {
        try {
          return await previewWrite(engine, args ?? {}, ctx?.clientSignal);
        } catch (e) {
          return refuse(`mcp-safewrite hit an internal error: ${e instanceof Error ? e.message : String(e)}. Nothing was sent by the preview.`);
        }
      },
    },
    {
      name: "resolve_write",
      title: "Resolve an unknown write",
      description:
        'Settles a write whose answer was lost (status "unknown"). Call this after you or the user checked whether it really happened: outcome "happened" keeps it and blocks a repeat, "did_not_happen" frees it so the call can be sent again. Do not guess. Check first, or ask the user.',
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: 'The write id, like "w_abc23456".' },
          outcome: { type: "string", enum: ["happened", "did_not_happen"], description: "What you found when you checked." },
        },
        required: ["id", "outcome"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args) => {
        try {
          return resolveWrite(engine, args ?? {});
        } catch (e) {
          return refuse(`mcp-safewrite hit an internal error: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
        }
      },
    },
  ];
}
