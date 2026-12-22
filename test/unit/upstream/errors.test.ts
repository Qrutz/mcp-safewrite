import { describe, expect, it } from "vitest";
import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { classifyCallError } from "../../../src/upstream/errors.js";

const ctx = { server: "pay", tool: "charge", written: true, timeoutMs: 2000 };

describe("classifyCallError", () => {
  it("a JSON-RPC error answer is answered", () => {
    const e = classifyCallError(new ProtocolError(-32602, "bad"), ctx);
    expect(e.phase).toBe("answered");
    expect(e.code).toBe(-32602);
  });

  it("anything before the request left is not_sent", () => {
    expect(classifyCallError(new SdkError(SdkErrorCode.NotConnected, "Not connected"), { ...ctx, written: false }).phase).toBe("not_sent");
    expect(classifyCallError(new Error("whatever"), { ...ctx, written: false }).phase).toBe("not_sent");
  });

  it("timeouts, closed connections, odd results and unknown errors after sending are no_answer", () => {
    for (const err of [
      new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"),
      new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"),
      new SdkError(SdkErrorCode.InvalidResult, "Invalid result"),
      new SdkError(SdkErrorCode.SendFailed, "send failed"),
      new Error("something new"),
      "a string",
      Object.assign(new Error("aborted"), { name: "AbortError" }),
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "HTTP 502", { status: 502 }),
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "HTTP 408", { status: 408 }),
    ]) {
      expect(classifyCallError(err, ctx).phase).toBe("no_answer");
    }
  });

  it("an HTTP 4xx refusal is answered", () => {
    expect(classifyCallError(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "HTTP 404", { status: 404 }), ctx).phase).toBe("answered");
    expect(classifyCallError(new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "HTTP 401", { status: 401 }), ctx).phase).toBe("answered");
  });

  it("a refused connection is not_sent even if a send was attempted", () => {
    const err = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    expect(classifyCallError(err, ctx).phase).toBe("not_sent");
  });

  it("an input_required answer (the server wants the user asked) is answered with the elicitation sentence", () => {
    const err = new SdkError(SdkErrorCode.UnsupportedResultType, "Unsupported result type 'input_required' for tools/call", { resultType: "input_required" });
    const e = classifyCallError(err, ctx);
    expect(e.phase).toBe("answered");
    expect(e.message).toBe(
      "pay asked the user for input in the middle of this call (elicitation). mcp-safewrite does not pass that through yet. Nothing was done. If the server has a setting that skips the question, turn it on in the server's command line or config.",
    );
    const e2 = classifyCallError(new ProtocolError(-32021, "missing capability"), ctx);
    expect(e2.phase).toBe("answered");
    expect(e2.message).toMatch(/^pay asked the user for input/);
  });
});

describe("stdio environment", () => {
  it("config mode: PATH and HOME are always there, plus the server's own env", async () => {
    const { buildStdioEnv } = await import("../../../src/upstream/connection.js");
    const env = buildStdioEnv({ API_KEY: "k" }, false, { PATH: "/bin", HOME: "/home/x", SECRET: "s" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x", API_KEY: "k" });
    expect(buildStdioEnv(undefined, false)["PATH"]).toBe(process.env["PATH"]);
  });

  it("zero-config mode: the whole environment, then the server's own env", async () => {
    const { buildStdioEnv } = await import("../../../src/upstream/connection.js");
    expect(buildStdioEnv({ A: "2" }, true, { PATH: "/bin", SECRET: "s", A: "1" })).toEqual({ PATH: "/bin", SECRET: "s", A: "2" });
  });
});
