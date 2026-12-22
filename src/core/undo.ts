/**
 * Undo (DESIGN section 6). An undo is its own row (`kind: "undo"`, `undoes: <id>`) and is
 * sent through the same send, approval and lost-answer code as any write.
 *
 * What it does: calls the declared inverse tool, or writes back the value that was read
 * before the write. What it does not do: take back anything the inverse tool does not
 * take back. Those effects are listed from the tool's `stays` sentences.
 */
import type { ToolCallSpec, ToolPolicy, ToolResult, UndoRequest } from "../types.js";
import { digest } from "./keys.js";
import { refuse, say, short, shortResult, when, withNote } from "./messages.js";
import { sentence, type Engine, type SendOutcome } from "./pipeline.js";
import { storeArgs } from "./redact.js";
import type { WriteRow } from "./store.js";
import { firstText, resolveTemplate, resultData, type TemplateContext } from "./template.js";

type Restore = { read: ToolCallSpec; write: ToolCallSpec };

type Plan =
  | { ok: true; tool: string; args: Record<string, unknown>; restore?: Restore }
  /** `listStays`: the refusal should list what stays in the outside world. */
  | { ok: false; why: string; listStays: boolean };

function isRestore(u: ToolPolicy["undo"]): u is { restore: Restore } {
  return typeof u === "object" && u !== null && "restore" in u;
}

function contextOf(row: WriteRow): TemplateContext {
  const ctx: TemplateContext = {};
  if (row.args) ctx.args = row.args;
  if (row.lookupResult) {
    const found = resultData(row.lookupResult);
    if (found !== undefined) ctx.lookup = found;
  }
  if (row.result) {
    const data = resultData(row.result);
    if (data !== undefined) ctx.result = data;
    const text = firstText(row.result);
    if (text !== undefined) ctx.result_text = text;
  }
  if (row.prior !== null && row.prior !== undefined) ctx.prior = row.prior;
  return ctx;
}

/** Why this row can never be undone, whatever the config says. Null when it can be looked at further. */
function rowRefusal(row: WriteRow): string | null {
  if (row.kind === "undo") {
    return `${row.id} is itself an undo (of write ${row.undoes}). An undo cannot be undone. To get the effect back, run the original call again: its key is free.`;
  }
  switch (row.status) {
    case "ok":
      break;
    case "dry_run":
      return `Write ${row.id} was a dry run. It wrote nothing, so there is nothing to undo.`;
    case "failed":
      return `Write ${row.id} failed, so there is nothing the proxy can undo. A failed call may still have done part of its work. Check the upstream by hand.`;
    case "pending":
    case "approved":
      return `Write ${row.id} waits for approval and was not sent. There is nothing to undo. A person can stop it with "mcp-safewrite reject ${row.id}".`;
    case "running":
      return `Write ${row.id} is still running. Wait for it to finish, then try the undo again.`;
    case "unknown":
      return `Write ${row.id} was sent and no answer came back, so it is not known whether there is anything to undo. Settle it first: call resolve_write with id "${row.id}" and outcome "happened" or "did_not_happen". Then try the undo again.`;
    case "rejected":
    case "expired":
      return `Write ${row.id} was ${row.status} before it was sent. Nothing was written, so there is nothing to undo.`;
  }
  if (row.undoneBy) return `Write ${row.id} was already undone by ${row.undoneBy}. Nothing was sent.`;
  if (row.stripped || !row.args) {
    return `Write ${row.id} is older than the retention time. Its arguments and result were removed from the log, so the proxy cannot build the undo.`;
  }
  return null;
}

/** Works out the inverse call from the config and the logged row. Sends nothing. */
function plan(engine: Engine, row: WriteRow): Plan {
  const policy = engine.policies.policy(row.server, row.tool);
  if (!policy) return { ok: false, why: `the rules for ${row.tool} are not known right now. ${engine.unavailable(row.server, row.tool)}`, listStays: false };
  const undo = policy.undo;
  if (undo === undefined) return { ok: false, why: `no inverse is declared for the tool ${row.tool}.`, listStays: true };
  if (undo === false) return { ok: false, why: `the tool ${row.tool} is declared as not undoable.`, listStays: true };
  const ctx = contextOf(row);

  let tool: string;
  let template: unknown;
  let restore: Restore | undefined;
  if (isRestore(undo)) {
    restore = undo.restore;
    if (row.priorNote) return { ok: false, why: row.priorNote, listStays: true };
    if (row.prior === null || row.prior === undefined) return { ok: false, why: "no prior value was captured before the write.", listStays: true };
    if (!row.priorExact) return { ok: false, why: "the prior value was redacted or cut in the log, so it cannot be written back. The value needed is $prior.", listStays: true };
    if (!row.afterHash) {
      return { ok: false, why: "no snapshot was taken right after the write, so the proxy cannot tell whether something else changed the value since.", listStays: true };
    }
    tool = restore.write.tool;
    template = restore.write.args ?? {};
  } else {
    tool = undo.tool;
    template = undo.args ?? {};
  }
  const t = resolveTemplate(template, ctx);
  // A write settled by the lookup tool or by hand has no answer of its own. An undo built
  // from that answer would act on whatever the lookup matched, or on nothing.
  const lostAnswer = !row.result && (row.settledHow === "lookup" || row.settledHow === "resolve");
  const needsAnswer = t.unresolved.filter((r) => /^\$result(_text)?(?![A-Za-z0-9_])/.test(r));
  if (lostAnswer && needsAnswer.length > 0) {
    const how = row.settledHow === "lookup" ? "the lookup tool found that it happened" : "it was marked as happened by hand";
    return {
      ok: false,
      why: `the answer of write ${row.id} was lost (${how}), and the undo needs ${needsAnswer.join(", ")} from that answer. The proxy does not know what the call created, so this undo must be done by hand.`,
      listStays: true,
    };
  }
  if (t.unresolved.length > 0) {
    return { ok: false, why: `the undo needs ${t.unresolved.join(", ")}, and the logged call has no value for ${t.unresolved.length === 1 ? "it" : "them"}.`, listStays: true };
  }
  if (t.hidden.length > 0) {
    return { ok: false, why: `the undo needs ${t.hidden.join(", ")}, and the log does not keep ${t.hidden.length === 1 ? "that value" : "those values"} (redacted or cut).`, listStays: true };
  }
  if (t.value === null || typeof t.value !== "object" || Array.isArray(t.value)) {
    return { ok: false, why: `the undo arguments for ${tool} are not an object. Check the undo rule in the config.`, listStays: true };
  }
  return { ok: true, tool, args: t.value as Record<string, unknown>, ...(restore ? { restore } : {}) };
}

/** Whether a logged write can be undone now, and if not, why. Sends nothing. */
export function undoAvailability(engine: Engine, row: WriteRow): { available: boolean; why: string } {
  const basic = rowRefusal(row);
  if (basic) return { available: false, why: basic };
  if (engine.store.liveUndoOf(row.id)) return { available: false, why: `an undo of write ${row.id} is already in flight.` };
  const p = plan(engine, row);
  return p.ok ? { available: true, why: "" } : { available: false, why: p.why };
}

/** The list of what stays in the outside world after a write that cannot be undone. */
function staysList(engine: Engine, row: WriteRow): string {
  const policy = engine.policies.policy(row.server, row.tool);
  const lines = [
    `- The call ${engine.policies.exposedName(row.server, row.tool)} on server ${row.server}, made ${when(row.createdAt, engine.now())}.`,
    `- Its arguments: ${short(row.args ?? "not kept", 240)}`,
    `- Its result: ${shortResult(row.result, 240)}`,
  ];
  for (const s of renderStays(row, policy)) lines.push(`- ${s}`);
  lines.push("This list is what the log knows. Later calls may have changed these things: see recent_writes.");
  return `What stays:\n${lines.join("\n")}`;
}

function renderStays(row: WriteRow, policy: ToolPolicy | undefined): string[] {
  const ctx = contextOf(row);
  // A reference that does not resolve is left as written, so the gap is visible.
  return (policy?.stays ?? []).filter((s) => typeof s === "string" && s.trim() !== "").map((s) => sentence(String(resolveTemplate(s, ctx).value)));
}

/**
 * A snapshot as it is compared. Text that is JSON is compared as JSON, so the same
 * value printed with another key order or spacing is the same value.
 */
export function canonical(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const t = value.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return value;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return value;
  }
}

/**
 * For a restore-style undo: reads the value now and compares it with the snapshot taken
 * right after the write. Returns a sentence when the undo must not go out, else null.
 */
export async function checkRestoreStill(engine: Engine, originalId: string): Promise<string | null> {
  const orig = engine.store.getRow(originalId);
  if (!orig) return `Write ${originalId} is no longer in the log.`;
  const policy = engine.policies.policy(orig.server, orig.tool);
  if (!policy || !isRestore(policy.undo)) return null;
  if (!orig.args || !orig.afterHash) return `Write ${orig.id} has no snapshot from right after the write, so the proxy cannot tell whether the value changed since.`;
  const snap = await engine.snapshot(orig.server, policy.undo.restore.read, orig.args);
  if ("note" in snap) return `The current value could not be read, so the proxy cannot tell whether it changed since write ${orig.id}. ${snap.note}`;
  if (digest(engine.store.secret, canonical(snap.value)) !== orig.afterHash) {
    return `The value changed since write ${orig.id}: something else wrote it after that write. Putting the old value back now would wipe that change.`;
  }
  return null;
}

/** The answer for an undo row that reached an end. */
export function undoAnswer(engine: Engine, o: SendOutcome): ToolResult {
  const row = o.row;
  const target = row.undoes ?? "?";
  const meta = { ...engine.meta(row), undoes: target };
  if (row.status === "ok") {
    const orig = engine.store.getRow(target);
    const stays = orig ? renderStays(orig, engine.policies.policy(orig.server, orig.tool)) : [];
    const note = [
      `Write ${target} was undone by ${row.id}, through the tool ${row.tool}. Its key is free, so the original call can be made again.`,
      stays.length ? `What stays: ${stays.join(" ")}` : "",
      !o.live && !row.result ? sentence(row.detail) : "",
    ]
      .filter((s) => s !== "")
      .join(" ");
    return withNote(o.live ?? row.result ?? { content: [] }, note, { ...meta, undone: true }, "end", { write_id: row.id, replayed: false, undo_available: false, undoes: target });
  }
  if (row.status === "failed") {
    const text = `Undo ${row.id} of write ${target} failed. ${sentence(row.detail)} Write ${target} is still logged as done. You can call undo_write for it again.`;
    return o.live ? withNote({ ...o.live, isError: true }, text, { ...meta, undone: false }, "end") : say(text, { ...meta, undone: false }, true);
  }
  if (row.status === "unknown") {
    return say(
      `Undo ${row.id} of write ${target} was sent and no answer came back. It may or may not have happened. ${sentence(row.detail)} A second undo is blocked until this is settled. Check whether the undo happened, then call resolve_write with id "${row.id}" and outcome "happened" or "did_not_happen".`,
      { ...meta, undone: "unknown" },
      true,
    );
  }
  if (row.status === "pending" || row.status === "approved" || row.status === "running" || row.status === "rejected" || row.status === "expired") {
    return engine.approvalAnswer(row.id, { joined: false });
  }
  return say(`Undo ${row.id} of write ${target} has status ${row.status}.`, meta);
}

export async function runUndo(engine: Engine, req: UndoRequest, signal: AbortSignal | undefined): Promise<ToolResult> {
  const id = typeof req.id === "string" ? req.id.trim() : "";
  if (id === "") return refuse(`undo_write needs the id of a write, like "w_abc23456". Call recent_writes to see the ids. Nothing was sent.`);

  for (let round = 0; round < 4; round++) {
    const found = req.anyScope ? engine.store.getRow(id) : engine.ownRow(id);
    if (!found) return refuse(`No write with id ${id} is in the log${req.anyScope ? "" : " of this proxy"}. Call recent_writes to see the ids. Nothing was sent.`);
    const row = engine.store.freshRow(found);
    const basic = rowRefusal(row);
    if (basic) return refuse(`${basic}${basic.includes("Nothing was sent") ? "" : " Nothing was sent."}`, { id: row.id, status: row.status });

    // One live undo per write. A second caller joins the first.
    const live = engine.store.liveUndoOf(id);
    if (live) {
      if (live.status === "unknown") return undoAnswer(engine, { row: live });
      if (live.status === "ok") return refuse(`Write ${id} was already undone by ${live.id}. Nothing was sent.`, { id, undoneBy: live.id });
      if (req.dryRun) {
        return say(`Dry run. Nothing was sent. Undo ${live.id} of write ${id} is already in flight (${live.status}). A real undo_write call would join it.`, {
          dryRun: true,
          sent: false,
          id,
          undo: live.id,
        });
      }
      if (live.status === "pending" || live.status === "approved") {
        await engine.awaitDecision(live.id, signal);
        return engine.approvalAnswer(live.id, { joined: true });
      }
      const waited = await engine.waitForUndo(live, signal);
      if (waited !== "settled") {
        return say(`Undo ${live.id} of write ${id} is still running. Nothing more was sent. Call recent_writes to see how it ends.`, { id, undo: live.id, status: "running" });
      }
      const after = engine.store.getRow(live.id);
      if (after && after.status !== "failed") return undoAnswer(engine, { row: engine.store.freshRow(after) });
      continue; // the first undo failed: this caller may try
    }

    const p = plan(engine, row);
    if (!p.ok) {
      return refuse(`Write ${id} cannot be undone: ${sentence(p.why)} Nothing was sent.${p.listStays ? `\n${staysList(engine, row)}` : ""}`, {
        id,
        status: row.status,
        undoAvailable: false,
      });
    }
    const inversePolicy = engine.policies.policy(row.server, p.tool);
    if (!inversePolicy) {
      return refuse(`Write ${id} cannot be undone right now: the undo calls the tool ${p.tool}. ${engine.unavailable(row.server, p.tool)}`, { id, undoAvailable: false });
    }

    if (req.dryRun) {
      const lines = [
        `Dry run of the undo of write ${id}. Nothing was sent.`,
        `The undo would call the tool ${p.tool} on server ${row.server} with arguments ${short(p.args, 2000)}.`,
        p.restore
          ? `Before that, the proxy would read the current value with ${p.restore.read.tool}. If it differs from the value right after write ${id}, the undo is refused.`
          : "",
        inversePolicy.approve ? "The undo would wait for a person to approve it." : "",
      ].filter((s) => s !== "");
      return say(lines.join(" "), {
        dryRun: true,
        sent: false,
        id,
        call: { server: row.server, tool: p.tool, arguments: p.args },
        needsApproval: inversePolicy.approve,
      });
    }

    if (p.restore) {
      const problem = await checkRestoreStill(engine, id);
      if (problem) return refuse(`Write ${id} cannot be undone: ${sentence(problem)} Nothing was sent.\n${staysList(engine, row)}`, { id, undoAvailable: false, changedSince: true });
    }

    const stored = storeArgs(p.args, inversePolicy.redact);
    const claim = engine.store.claimUndo({
      kind: "undo",
      server: row.server,
      tool: p.tool,
      status: inversePolicy.approve ? "pending" : "running",
      args: stored.value,
      argsExact: stored.exact,
      argsHash: digest(engine.store.secret, p.args),
      undoes: id,
      scope: row.scope,
      scopeLabel: row.scopeLabel,
      approvalExpiresAt: inversePolicy.approve ? engine.now() + engine.opts.approvalTimeoutMs : null,
      instance: engine.instance,
    });
    if ("refused" in claim) return refuse(`${claim.refused} Nothing was sent.`, { id });
    if ("existing" in claim) continue; // another undo took the slot a moment ago: join it
    const undoRow = claim.inserted;
    if (undoRow.status === "pending") {
      engine.holdArgs(undoRow.id, p.args);
      await engine.awaitDecision(undoRow.id, signal);
      return engine.approvalAnswer(undoRow.id, { joined: false });
    }
    // Like any write, an undo that left is not tied to the client.
    return undoAnswer(engine, await engine.sendRow(undoRow, p.args, inversePolicy, undefined, { restoreChecked: true }));
  }
  return refuse(`The undo of write ${id} kept meeting another undo that failed. Nothing was sent by this request. Call recent_writes, then try again.`, { id });
}
