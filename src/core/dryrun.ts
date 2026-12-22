/**
 * Dry run (DESIGN section 5). The default sends nothing and reports what a real call
 * would do. A native dry run calls the upstream in its own dry-run mode and says so.
 * Neither takes a key, and neither is answered from one.
 */
import type { ToolPolicy, ToolResult } from "../types.js";
import { DRY_RUN_ARG, KEY_ARG } from "../types.js";
import { refuse, say, short, span, when, withNote } from "./messages.js";
import type { Engine, ParsedCall } from "./pipeline.js";
import { storeArgs } from "./redact.js";
import { resolveTemplate } from "./template.js";
import { undoAvailability } from "./undo.js";

export interface Foresight {
  /** What a real call would do right now. */
  would: "send" | "wait_for_approval" | "replay" | "refuse" | "wait_for_running" | "join_approval" | "lookup";
  ofWrite?: string;
  text: string;
}

/** Looks at the log, takes nothing, and says what a real call would meet. */
export function foresee(engine: Engine, policy: ToolPolicy, parsed: ParsedCall): Foresight {
  const now = engine.now();
  const holder = parsed.key ? engine.store.holder(policy.server, policy.tool, parsed.key.key, policy.dedupeWindowMs, policy.keyWindowMs, engine.scopeOf(policy.server).id) : undefined;
  if (!holder) {
    return policy.approve
      ? { would: "wait_for_approval", text: `If you make this call for real, it will wait for a person to approve it before it is sent to ${policy.server}.` }
      : { would: "send", text: `If you make this call for real, it will be sent to ${policy.server}.` };
  }
  if (holder.argsHash !== parsed.argsHash) {
    const rule = holder.keySource === "unique" ? `${policy.tool} runs once per ${holder.keyLabel}` : `the ${holder.keyLabel} is taken`;
    return {
      would: "refuse",
      ofWrite: holder.id,
      text: `If you make this call for real, it will be refused: ${rule}, and write ${holder.id} (${holder.status}, made ${when(holder.createdAt, now)}) used it with other arguments.`,
    };
  }
  switch (holder.status) {
    case "ok":
      return {
        would: "replay",
        ofWrite: holder.id,
        text: `If you make this call for real, it will not be sent. It will be answered with the stored result of write ${holder.id}, made ${when(holder.createdAt, now)}. ${holder.keySource === "unique" ? engine.freeRuleHint(holder, holder.kind === "call" && undoAvailability(engine, holder).available, "To run it again") : `To send it anyway, pass a new ${KEY_ARG}.`}`,
      };
    case "running":
      return { would: "wait_for_running", ofWrite: holder.id, text: `If you make this call for real, it will not be sent. It will wait for write ${holder.id}, an identical call that is running now, and get its result.` };
    case "pending":
    case "approved":
      return { would: "join_approval", ofWrite: holder.id, text: `If you make this call for real, it will not make a new request. It will join write ${holder.id}, an identical call that waits for approval.` };
    default:
      return policy.lookup
        ? {
            would: "lookup",
            ofWrite: holder.id,
            text: `If you make this call for real, it will not be sent at once. Write ${holder.id}, an identical call, was sent and got no answer. The proxy will ask the tool ${policy.lookup.tool} whether it happened, then answer with the stored result or send the call.`,
          }
        : {
            would: "refuse",
            ofWrite: holder.id,
            text: `If you make this call for real, it will be refused: write ${holder.id}, an identical call, was sent and got no answer. Settle it with resolve_write first.`,
          };
  }
}

/**
 * Whether the real call could be undone afterwards. One statement, about the real call.
 * `available` is true when an undo rule is declared. For a restore rule the outcome
 * depends on what is there before the write, and the text says so.
 */
export function undoOutlook(policy: ToolPolicy): { available: boolean; text: string } {
  const u = policy.undo;
  if (u === undefined) return { available: false, text: `No undo is declared for ${policy.tool}.` };
  if (u === false) return { available: false, text: `${policy.tool} is declared as not undoable.` };
  if ("restore" in u) {
    return {
      available: true,
      text: `Undo depends on the value before the write: it works if ${u.restore.read.tool} can read it, and is refused if there was nothing there before.`,
    };
  }
  return { available: true, text: `The real call could be undone through the tool ${u.tool}.` };
}

function keyLine(policy: ToolPolicy, parsed: ParsedCall): string {
  const k = parsed.key;
  if (!k) return "Key: none. A repeat of this call would be sent again.";
  if (k.source === "caller") {
    return policy.keyWindowMs === null
      ? `Key: the ${k.label} from the call. It is remembered with no time limit.`
      : `Key: the ${k.label} from the call. It is remembered for ${span(policy.keyWindowMs)}. After that the same key is a new call.`;
  }
  if (k.source === "unique") {
    return `Key: declared. ${policy.tool} runs once per ${k.label}. It has no expiry.${k.alsoCarried ? ` The ${k.alsoCarried} in the call does not change that.` : ""}`;
  }
  return `Key: automatic. An identical call inside ${span(policy.dedupeWindowMs)} is answered from the log and not sent.`;
}

export async function dryRunCall(engine: Engine, policy: ToolPolicy, parsed: ParsedCall, signal: AbortSignal | undefined): Promise<ToolResult> {
  const sight = foresee(engine, policy, parsed);
  const undo = undoOutlook(policy);
  const facts = {
    dryRun: true,
    server: policy.server,
    tool: policy.tool,
    key: parsed.key ? { source: parsed.key.source, label: parsed.key.label } : null,
    realCallWould: sight.would,
    ...(sight.ofWrite ? { ofWrite: sight.ofWrite } : {}),
    needsApproval: policy.approve,
    undoAvailable: undo.available,
  };

  // Native mode: the config names one, or the upstream tool has its own dry_run argument.
  const native = policy.dryRun ?? (policy.upstreamHasDryRun ? { arg: DRY_RUN_ARG, value: true } : undefined);
  if (!native) {
    const text = [
      "Dry run. Nothing was sent and nothing was logged.",
      `The call would be: tool ${policy.tool} on server ${policy.server} with arguments ${short(parsed.forwardArgs, 2000)}.`,
      keyLine(policy, parsed),
      sight.text,
      undo.text,
    ].join(" ");
    return say(text, { ...facts, sent: false, native: false, call: { server: policy.server, tool: policy.tool, arguments: parsed.forwardArgs } });
  }

  let tool = policy.tool;
  let args: Record<string, unknown>;
  if ("arg" in native) {
    args = { ...parsed.forwardArgs, [native.arg]: native.value === undefined ? true : native.value };
  } else {
    tool = native.tool;
    const t = resolveTemplate(native.args === undefined ? "$args" : native.args, { args: parsed.forwardArgs });
    if (t.unresolved.length > 0 || t.value === null || typeof t.value !== "object" || Array.isArray(t.value)) {
      return refuse(
        `The dry run could not be built. The config sends it to the tool ${native.tool}, and ${t.unresolved.length ? `${t.unresolved.join(", ")} had no value` : "its arguments are not an object"}. Nothing was sent.`,
        facts,
      );
    }
    args = t.value as Record<string, unknown>;
  }
  const scope = engine.scopeOf(policy.server);
  const how = "arg" in native ? `with ${native.arg} set to ${short(args[native.arg], 40)}` : `through the tool ${tool}`;
  const stored = storeArgs(args, policy.redact);
  let result: ToolResult;
  try {
    result = await engine.upstream.callTool(policy.server, tool, args, { timeoutMs: policy.timeoutMs, ...(signal ? { signal } : {}) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const row = engine.store.insertPlain({
      kind: "call",
      server: policy.server,
      tool: policy.tool,
      status: "dry_run",
      args: stored.value,
      argsExact: stored.exact,
      argsHash: parsed.argsHash,
      instance: engine.instance,
      scope: scope.id,
      scopeLabel: scope.label,
      detail: `Native dry run ${how}. It did not return a result: ${msg}`,
    });
    return say(
      `Dry run ${row.id}. The upstream tool's own dry-run mode was used ${how}, and it did not return a result: ${msg}. The upstream may have seen this call, so it is logged as dry run ${row.id}. No key was taken. ${sight.text}`,
      { ...facts, id: row.id, status: "dry_run", native: true, upstreamSawCall: true },
      true,
    );
  }
  const row = engine.store.insertPlain({
    kind: "call",
    server: policy.server,
    tool: policy.tool,
    status: "dry_run",
    args: stored.value,
    argsExact: stored.exact,
    argsHash: parsed.argsHash,
    instance: engine.instance,
    scope: scope.id,
    scopeLabel: scope.label,
    result,
    detail: `Native dry run ${how}. The upstream saw this call.`,
    ...(policy.redact ? { redact: policy.redact } : {}),
  });
  const note = [
    `Dry run ${row.id}. The upstream tool's own dry-run mode was used ${how}; the upstream saw this call.`,
    `What the upstream does in that mode is up to the upstream. It is logged as dry run ${row.id}, because the upstream saw it. It took no key.`,
    keyLine(policy, parsed),
    sight.text,
    undo.text,
  ].join(" ");
  return withNote(result && typeof result === "object" ? result : { content: [] }, note, { ...facts, id: row.id, status: "dry_run", native: true, upstreamSawCall: true }, "end", {
    write_id: row.id,
    replayed: false,
    undo_available: false,
    dry_run: true,
  });
}
