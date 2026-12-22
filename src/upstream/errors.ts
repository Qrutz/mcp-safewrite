/**
 * How a failed upstream call ended. Safety critical: core frees a key and lets
 * the call be sent again only for "not_sent" and "answered". Anything that may
 * have reached the server without an answer is "no_answer".
 */

import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client";
import { UpstreamError } from "../types.js";

/** Network error codes that mean the request never reached the server. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ERR_INVALID_URL"]);

function causeChain(err: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur !== undefined && cur !== null; i++) {
    out.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  return out;
}

export function errorCode(err: unknown): string | undefined {
  for (const e of causeChain(err)) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^E[A-Z_]+$/.test(code)) return code;
  }
  return undefined;
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message.replace(/\s+$/, "").replace(/\.$/, "");
  return String(err);
}

/** True when the error says the upstream wants input from the user (elicitation, sampling, roots) in the middle of the call. */
export function isInputRequired(err: unknown): boolean {
  if (!SdkError.isInstance(err)) return false;
  if (err.code === SdkErrorCode.InputRequiredRoundsExceeded) return true;
  if (err.code !== SdkErrorCode.UnsupportedResultType) return false;
  const data = err.data as { resultType?: unknown } | undefined;
  return data?.resultType === "input_required" || /input_required/.test(err.message);
}

/** JSON-RPC code of the 2026-07-28 "missing required client capability" error. */
export const MISSING_CLIENT_CAPABILITY = -32021;

export function elicitationSentence(server: string): string {
  return (
    `${server} asked the user for input in the middle of this call (elicitation). mcp-safewrite does not pass that through yet. Nothing was done. ` +
    `If the server has a setting that skips the question, turn it on in the server's command line or config.`
  );
}

export interface CallContext {
  server: string;
  tool: string;
  /** True when the tools/call request may have left the proxy. */
  written: boolean;
  timeoutMs: number;
}

export function classifyCallError(err: unknown, ctx: CallContext): UpstreamError {
  if (err instanceof UpstreamError) return err;
  const who = `Server "${ctx.server}"`;
  const call = `the call to "${ctx.tool}"`;
  const unknownOutcome = "The server may or may not have done it.";

  // A JSON-RPC error answer: the server saw the call and refused it.
  if (ProtocolError.isInstance(err)) {
    if (!ctx.written) return new UpstreamError("not_sent", `${call} was not sent to ${who}: ${errorText(err)}.`, err.code);
    if (err.code === MISSING_CLIENT_CAPABILITY) {
      // 2026-07-28: the server wanted to ask the user (elicitation, sampling, roots) and saw the proxy cannot.
      return new UpstreamError("answered", `${elicitationSentence(ctx.server)} The server said: ${errorText(err)}.`, err.code);
    }
    return new UpstreamError("answered", `${who} answered ${call} with an error: ${errorText(err)} (JSON-RPC error ${err.code}).`, err.code);
  }

  // The 2026-07-28 multi round trip: the server wants the user asked first. It has not acted yet.
  if (isInputRequired(err)) {
    return new UpstreamError("answered", elicitationSentence(ctx.server));
  }

  if (!ctx.written) {
    return new UpstreamError("not_sent", `${call} was not sent to ${who}: ${errorText(err)}.`);
  }

  // HTTP status answers. A 4xx (other than 408) is the server refusing the request before it runs it.
  const status = SdkHttpError.isInstance(err) ? err.status : undefined;
  if (UnauthorizedError.isInstance(err) || status === 401) {
    return new UpstreamError("answered", `${who} refused ${call}: not authorized (HTTP 401). Check the token in "headers".`, 401);
  }
  if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
    return new UpstreamError("answered", `${who} refused ${call} with HTTP ${status}: ${errorText(err)}.`, status);
  }

  const code = errorCode(err);
  if (code && NEVER_CONNECTED.has(code)) {
    return new UpstreamError("not_sent", `${call} was not sent: ${who} could not be reached (${code}).`);
  }

  if (SdkError.isInstance(err)) {
    switch (err.code) {
      case SdkErrorCode.RequestTimeout:
        return new UpstreamError("no_answer", `${who} did not answer ${call} within ${Math.round(ctx.timeoutMs / 1000)} seconds. ${unknownOutcome}`);
      case SdkErrorCode.ConnectionClosed:
        return new UpstreamError("no_answer", `The connection to ${who} closed after ${call} was sent and before an answer came. ${unknownOutcome}`);
      case SdkErrorCode.InvalidResult:
        return new UpstreamError("no_answer", `${who} answered ${call} with something that is not a valid tool result: ${errorText(err)}. ${unknownOutcome}`);
      default:
        return new UpstreamError("no_answer", `${call} to ${who} ended without an answer: ${errorText(err)}. ${unknownOutcome}`);
    }
  }
  if (err instanceof Error && err.name === "AbortError") {
    return new UpstreamError("no_answer", `mcp-safewrite stopped waiting for ${who} to answer ${call}. ${unknownOutcome}`);
  }
  if (status !== undefined) {
    return new UpstreamError("no_answer", `${who} answered ${call} with HTTP ${status}. ${unknownOutcome}`);
  }
  return new UpstreamError("no_answer", `${call} to ${who} ended without an answer: ${errorText(err)}. ${unknownOutcome}`);
}
