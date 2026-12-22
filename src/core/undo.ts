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
import { refuse, say, short, shortResult, span, when, withNote } from "./messages.js";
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

/**
 * The next step in words, for the two audiences: an agent that has the proxy's tools, or
 * a person who ran `mcp-safewrite undo` in a terminal and has commands. A hint names
 * only what its reader can really use.
 */
interface Voice {
  person: boolean;
  /** Where to find write ids. A full sentence. */
  seeIds: string;
  /** How to settle a row with a lost answer. Follows "then" or "first:". */
  resolve(id: string): string;
  /** After a failed undo. A full sentence. */
  tryAgain: string;
  /** Where later changes show. Follows "see". */
  log: string;
  /** How to watch a row end. A full sentence. */
  seeEnd(id: string): string;
  /** What joins an undo that is in flight. */
  realUndo: string;
}

function voiceFor(engine: Engine, person: boolean): Voice {
  if (!person) {
    return {
      person,
      seeIds: "Call recent_writes to see the ids.",
      resolve: (id) => `call resolve_write with id "${id}" and outcome "happened" or "did_not_happen"`,
      tryAgain: "You can call undo_write for it again.",
      log: "recent_writes",
      seeEnd: () => "Call recent_writes to see how it ends.",
      realUndo: "A real undo_write call",
    };
  }
  const f = engine.stateFlag;
  return {
    person,
    seeIds: `Run "mcp-safewrite log${f}" to see the ids.`,
    resolve: (id) => `run "mcp-safewrite resolve ${id} happened${f}" or "mcp-safewrite resolve ${id} not-happened${f}"`,
    tryAgain: "Run the same undo command to try again.",
    log: `"mcp-safewrite log${f}"`,
    seeEnd: (id) => `Run "mcp-safewrite log ${id}${f}" to see how it ends.`,
    realUndo: "A real undo",
  };
}

/** Why this row can never be undone, whatever the config says. Null when it can be looked at further. */
function rowRefusal(engine: Engine, row: WriteRow, v: Voice = voiceFor(engine, false)): string | null {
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
      return `Write ${row.id} waits for approval and was not sent. There is nothing to undo. A person can stop it with "mcp-safewrite reject ${row.id}${engine.stateFlag}".`;
    case "running":
      return `Write ${row.id} is still running. Wait for it to finish, then try the undo again.`;
    case "unknown":
      return `Write ${row.id} was sent and no answer came back, so it is not known whether there is anything to undo. Settle it first: ${v.resolve(row.id)}. Then try the undo again.`;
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
  if (undo === undefined) return { ok: false, why: `no undo is declared for ${row.tool}.`, listStays: true };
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
  const basic = rowRefusal(engine, row);
  if (basic) return { available: false, why: basic };
  if (engine.store.liveUndoOf(row.id)) return { available: false, why: `an undo of write ${row.id} is already in flight.` };
  const p = plan(engine, row);
  return p.ok ? { available: true, why: "" } : { available: false, why: p.why };
}

/** The list of what stays in the outside world after a write that cannot be undone. */
function staysList(engine: Engine, row: WriteRow, v: Voice): string {
  const policy = engine.policies.policy(row.server, row.tool);
  const lines = [
    `- The call ${engine.policies.exposedName(row.server, row.tool)} on server ${row.server}, made ${when(row.createdAt, engine.now())}.`,
    `- Its arguments: ${short(row.args ?? "not kept", 240)}`,
    `- Its result: ${shortResult(row.result, 240)}`,
  ];
  for (const s of renderStays(row, policy)) lines.push(`- ${s}`);
  lines.push(`This list is what the log knows. Later calls may have changed these things: see ${v.log}.`);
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
export function undoAnswer(engine: Engine, o: SendOutcome, v: Voice = voiceFor(engine, false)): ToolResult {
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
    const text = `Undo ${row.id} of write ${target} failed. ${sentence(row.detail)} Write ${target} is still logged as done. ${v.tryAgain}`;
    return o.live ? withNote({ ...o.live, isError: true }, text, { ...meta, undone: false }, "end") : say(text, { ...meta, undone: false }, true);
  }
  if (row.status === "unknown") {
    return say(
      `Undo ${row.id} of write ${target} was sent and no answer came back. It may or may not have happened. ${sentence(row.detail)} A second undo is blocked until this is settled. Check whether the undo happened, then ${v.resolve(row.id)}.`,
      { ...meta, undone: "unknown" },
      true,
    );
  }
  if (v.person) return personApprovalAnswer(engine, row, {}, v);
  if (row.status === "pending" || row.status === "approved" || row.status === "running" || row.status === "rejected" || row.status === "expired") {
    return engine.approvalAnswer(row.id, { joined: false });
  }
  return say(`Undo ${row.id} of write ${target} has status ${row.status}.`, meta);
}

/** What a person at a terminal is told about an undo that needed approval and did not end as sent. */
function personApprovalAnswer(engine: Engine, row: WriteRow, o: { stopped?: boolean; notSent?: string }, v: Voice): ToolResult {
  const target = row.undoes ?? "?";
  const f = engine.stateFlag;
  const meta = { ...engine.meta(row), undoes: target, undone: false, sent: false };
  const still = `Write ${target} is still logged as done.`;
  switch (row.status) {
    case "pending":
      return say(
        `Stopped waiting. Undo ${row.id} of write ${target} is still pending and nothing was sent. A person can still approve it with "mcp-safewrite approve ${row.id}${f}". After that, run the same undo command again: that sends it.`,
        { ...meta, pending: true, stoppedWaiting: true },
      );
    case "approved":
      if (o.notSent !== undefined) {
        return say(
          `Undo ${row.id} of write ${target} was approved, but it could not be sent: ${sentence(o.notSent)} Nothing left the proxy and the approval still stands. Run the same undo command again to send it.`,
          { ...meta, pending: true },
          true,
        );
      }
      return say(`Stopped waiting. Undo ${row.id} of write ${target} was approved and is not sent yet. Run the same undo command again: that sends it.`, { ...meta, pending: true, stoppedWaiting: true });
    case "running":
      return say(`Stopped waiting while undo ${row.id} of write ${target} was being sent. ${v.seeEnd(row.id)}`, { ...meta, sent: true, stoppedWaiting: true });
    case "rejected": {
      const by = row.approval.decidedBy;
      const from = by === "terminal" || by === "web page" ? `from the ${by}` : `by ${by ?? "a person"}`;
      const reason = row.approval.reason ? ` Reason given: ${sentence(row.approval.reason)}` : "";
      return say(`Undo ${row.id} of write ${target} was rejected ${from}.${reason} Nothing was sent. ${still}`, meta, true);
    }
    case "expired":
      return say(`Undo ${row.id} of write ${target} expired. ${sentence(row.detail)} ${still} Run the same undo command to ask again.`, meta, true);
    default:
      return say(`Undo ${row.id} of write ${target} has status ${row.status}. ${v.seeEnd(row.id)}`, meta);
  }
}

/**
 * A person ran the undo in a terminal and it needs approval. Says so once, then waits
 * until the request is approved (and sent), rejected or expired. Ctrl-C leaves it pending.
 */
async function waitForPerson(engine: Engine, undoId: string, person: NonNullable<UndoRequest["person"]>, v: Voice): Promise<ToolResult> {
  const first = engine.store.getRow(undoId);
  if (first && (first.status === "pending" || first.status === "approved")) {
    const f = engine.stateFlag;
    const what = `Undo ${first.id} of write ${first.undoes} (${first.tool} on ${first.server})`;
    if (first.status === "pending") {
      const left = first.approval.expiresAt !== null ? ` The request expires in ${span(Math.max(0, first.approval.expiresAt - engine.now()))}.` : "";
      person.onWaiting(
        [
          `${what} needs a person to approve it. Nothing was sent yet.`,
          "Approve it in another terminal:",
          `  mcp-safewrite approve ${first.id}${f}`,
          `or on the page from "mcp-safewrite ui${f}". To refuse it: mcp-safewrite reject ${first.id}${f}`,
          `Waiting for the decision.${left} Ctrl-C stops the wait and leaves the request pending.`,
        ].join("\n"),
      );
    } else {
      person.onWaiting(`${what} was approved. Sending it now.`);
    }
  }
  const end = await engine.untilDecided(undoId, person.signal);
  if (!end.row) return refuse(`Undo ${undoId} is no longer in the log. ${v.seeIds}`);
  const row = end.row;
  if (row.status === "ok" || row.status === "failed" || row.status === "unknown") {
    const live = engine.liveResult(row.id);
    return undoAnswer(engine, { row, ...(live ? { live } : {}) }, v);
  }
  return personApprovalAnswer(engine, row, end, v);
}

export async function runUndo(engine: Engine, req: UndoRequest, signal: AbortSignal | undefined): Promise<ToolResult> {
  const id = typeof req.id === "string" ? req.id.trim() : "";
  const v = voiceFor(engine, req.person !== undefined);
  if (id === "") return refuse(`${v.person ? "The undo" : "undo_write"} needs the id of a write, like "w_abc23456". ${v.seeIds} Nothing was sent.`);

  for (let round = 0; round < 4; round++) {
    const found = req.anyScope ? engine.store.getRow(id) : engine.ownRow(id);
    if (!found) return refuse(`No write with id ${id} is in the log${req.anyScope ? "" : " of this proxy"}. ${v.seeIds} Nothing was sent.`);
    const row = engine.store.freshRow(found);
    const basic = rowRefusal(engine, row, v);
    if (basic) return refuse(`${basic}${basic.includes("Nothing was sent") ? "" : " Nothing was sent."}`, { id: row.id, status: row.status });

    // One live undo per write. A second caller joins the first.
    const live = engine.store.liveUndoOf(id);
    if (live) {
      if (live.status === "unknown") return undoAnswer(engine, { row: live }, v);
      if (live.status === "ok") return refuse(`Write ${id} was already undone by ${live.id}. Nothing was sent.`, { id, undoneBy: live.id });
      if (req.dryRun) {
        return say(`Dry run. Nothing was sent. Undo ${live.id} of write ${id} is already in flight (${live.status}). ${v.realUndo} would join it.`, {
          dryRun: true,
          sent: false,
          id,
          undo: live.id,
        });
      }
      if (live.status === "pending" || live.status === "approved") {
        // The process that asked first may be gone, and the log may hold only a redacted
        // copy of the arguments. This process can build the same call again from the
        // original write, so it can send the undo once it is approved.
        const again = plan(engine, row);
        if (again.ok && again.tool === live.tool && digest(engine.store.secret, again.args) === live.argsHash) engine.holdArgs(live.id, again.args);
        if (req.person) return waitForPerson(engine, live.id, req.person, v);
        await engine.awaitDecision(live.id, signal);
        return engine.approvalAnswer(live.id, { joined: true });
      }
      const waited = await engine.waitForUndo(live, signal);
      if (waited !== "settled") {
        return say(`Undo ${live.id} of write ${id} is still running. Nothing more was sent. ${v.seeEnd(live.id)}`, { id, undo: live.id, status: "running" });
      }
      const after = engine.store.getRow(live.id);
      if (after && after.status !== "failed") return undoAnswer(engine, { row: engine.store.freshRow(after) }, v);
      continue; // the first undo failed: this caller may try
    }

    const p = plan(engine, row);
    if (!p.ok) {
      return refuse(`Write ${id} cannot be undone: ${sentence(p.why)} Nothing was sent.${p.listStays ? `\n${staysList(engine, row, v)}` : ""}`, {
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
      if (problem) return refuse(`Write ${id} cannot be undone: ${sentence(problem)} Nothing was sent.\n${staysList(engine, row, v)}`, { id, undoAvailable: false, changedSince: true });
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
      if (req.person) return waitForPerson(engine, undoRow.id, req.person, v);
      await engine.awaitDecision(undoRow.id, signal);
      return engine.approvalAnswer(undoRow.id, { joined: false });
    }
    // Like any write, an undo that left is not tied to the client.
    return undoAnswer(engine, await engine.sendRow(undoRow, p.args, inversePolicy, undefined, { restoreChecked: true }), v);
  }
  return refuse(`The undo of write ${id} kept meeting another undo that failed. Nothing was sent by this request. ${v.person ? `Look at ${v.log}` : "Call recent_writes"}, then try again.`, { id });
}
