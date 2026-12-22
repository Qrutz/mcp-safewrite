import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { UpstreamConnection } from "../../../src/upstream/connection.js";
import { UpstreamError } from "../../../src/types.js";

const FAKE = fileURLToPath(new URL("./fake-server.mjs", import.meta.url));

const open: UpstreamConnection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

function hitsFile(): string {
  return join(mkdtempSync(join(tmpdir(), "sw-up-")), "hits.jsonl");
}

function hits(file: string): Array<{ name: string }> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function make(env: Record<string, string> = {}, extra: Partial<ConstructorParameters<typeof UpstreamConnection>[2]> = {}) {
  const logs: string[] = [];
  const conn = new UpstreamConnection(
    "fake",
    { command: process.execPath, args: [FAKE], env },
    { log: (l) => logs.push(l), probeTimeoutMs: 5000, stderr: { write: () => true } as unknown as NodeJS.WritableStream, ...extra },
  );
  open.push(conn);
  return { conn, logs };
}

async function phaseOf(p: Promise<unknown>): Promise<UpstreamError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(UpstreamError);
    return err as UpstreamError;
  }
  throw new Error("the call did not fail");
}

for (const era of ["both", "legacy"] as const) {
  describe(`upstream call phases (${era === "both" ? "2026-07-28" : "2025-11-25"} server)`, () => {
    it("connects and lists tools", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      expect(conn.status).toBe("connected");
      expect(conn.era).toBe(era === "both" ? "modern" : "legacy");
      expect(conn.serverInfo?.name).toBe("fake-upstream");
      expect(conn.tools.map((t) => t.name)).toContain("echo");
    });

    it("an answer resolves with the result", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      const res = await conn.callTool("echo", { text: "hi" }, { timeoutMs: 5000 });
      expect(res.content[0]).toEqual({ type: "text", text: '{"text":"hi"}' });
    });

    it("an isError result resolves (it is a result, not a failure phase)", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      const res = await conn.callTool("is_error", {}, { timeoutMs: 5000 });
      expect(res.isError).toBe(true);
    });

    it("a JSON-RPC error is answered", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      const e = await phaseOf(conn.callTool("rpc_error", {}, { timeoutMs: 5000 }));
      expect(e.phase).toBe("answered");
      expect(e.code).toBe(-32602);
    });

    it("no answer before the timeout is no_answer", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      const e = await phaseOf(conn.callTool("hang", {}, { timeoutMs: 300 }));
      expect(e.phase).toBe("no_answer");
      expect(e.message).toMatch(/may or may not/);
    });

    it("the process dying mid-call is no_answer, and the next call starts it again", async () => {
      const file = hitsFile();
      const { conn } = make({ FAKE_ERA: era, FAKE_HITS: file });
      await conn.connect();
      const e = await phaseOf(conn.callTool("die", {}, { timeoutMs: 5000 }));
      expect(e.phase).toBe("no_answer");
      await new Promise((r) => setTimeout(r, 100));
      expect(conn.status).toBe("down");
      const res = await conn.callTool("echo", { text: "again" }, { timeoutMs: 5000 });
      expect(res.isError).toBeFalsy();
      expect(conn.status).toBe("connected");
    });

    it("a client abort after the request left is no_answer", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const e = await phaseOf(conn.callTool("hang", {}, { timeoutMs: 5000, signal: ac.signal }));
      expect(e.phase).toBe("no_answer");
    });

    it("an abort before sending is not_sent", async () => {
      const file = hitsFile();
      const { conn } = make({ FAKE_ERA: era, FAKE_HITS: file });
      await conn.connect();
      const ac = new AbortController();
      ac.abort();
      const e = await phaseOf(conn.callTool("echo", {}, { timeoutMs: 5000, signal: ac.signal }));
      expect(e.phase).toBe("not_sent");
      expect(hits(file)).toHaveLength(0);
    });

    it("forwards progress", async () => {
      const { conn } = make({ FAKE_ERA: era });
      await conn.connect();
      const seen: unknown[] = [];
      await conn.callTool("slow", { ms: 50 }, { timeoutMs: 5000, onProgress: (p) => seen.push(p) });
      expect(seen).toEqual([{ progress: 1, total: 2, message: "half" }]);
    });

    it("a tool that wants the user asked never comes back as a success", async () => {
      const file = hitsFile();
      const { conn } = make({ FAKE_ERA: era, FAKE_HITS: file });
      await conn.connect();
      let outcome: unknown;
      try {
        outcome = await conn.callTool("ask", {}, { timeoutMs: 5000 });
      } catch (err) {
        outcome = err;
      }
      if (era === "both") {
        // 2026-07-28: the server sees the proxy declared no elicitation capability and refuses with -32021.
        expect(outcome).toBeInstanceOf(UpstreamError);
        expect((outcome as UpstreamError).phase).toBe("answered");
        expect((outcome as UpstreamError).message).toMatch(/asked the user for input .*Nothing was done/);
      } else {
        // 2025-11-25: the server answers a client that cannot be asked with its own isError refusal.
        expect((outcome as { isError?: boolean }).isError).toBe(true);
      }
      expect(hits(file).filter((h) => h.name === "ask").length).toBeGreaterThanOrEqual(1);
    });

    it("passes tools/list_changed up", async () => {
      const lists: string[][] = [];
      const { conn } = make({ FAKE_ERA: era }, { onTools: (t) => lists.push(t.map((x) => x.name)) });
      await conn.connect();
      await conn.callTool("add_tool", {}, { timeoutMs: 5000 });
      for (let i = 0; i < 40 && !lists.some((l) => l.includes("added")); i++) await new Promise((r) => setTimeout(r, 50));
      expect(lists.some((l) => l.includes("added"))).toBe(true);
    });
  });
}

describe("upstream connection failures", () => {
  it("a command that does not exist is recorded, and a call is not_sent with both reasons", async () => {
    const logs: string[] = [];
    const conn = new UpstreamConnection("ghost", { command: "mcp-safewrite-no-such-command-xyz" }, { log: (l) => logs.push(l) });
    open.push(conn);
    await conn.connect();
    expect(conn.status).toBe("down");
    expect(conn.problem).toMatch(/was not found/);
    const e = await phaseOf(conn.callTool("anything", {}, { timeoutMs: 1000 }));
    expect(e.phase).toBe("not_sent");
    expect(e.message).toMatch(/tried to connect it again/);
  });

  it("a server that exits at start is down with a reason", async () => {
    const conn = new UpstreamConnection("quits", { command: process.execPath, args: ["-e", "process.exit(2)"] }, { log: () => {}, probeTimeoutMs: 2000 });
    open.push(conn);
    await conn.connect();
    expect(conn.status).toBe("down");
    expect(conn.problem).toBeTruthy();
  });

  it("an HTTP server that answers 401 with an OAuth challenge is refused with the OAuth sentence", async () => {
    const { createServer } = await import("node:http");
    const srv = createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"' });
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const conn = new UpstreamConnection("oauthy", { url: `http://127.0.0.1:${port}/mcp` }, { log: () => {}, connectTimeoutMs: 5000 });
      open.push(conn);
      await conn.connect();
      expect(conn.status).toBe("down");
      expect(conn.problem).toMatch(/needs an OAuth sign-in/);
      expect(conn.permanent).toBe(true);
      const e = await phaseOf(conn.callTool("x", {}, { timeoutMs: 1000 }));
      expect(e.phase).toBe("not_sent");
    } finally {
      srv.close();
    }
  });

  it("an HTTP server that is not there is down, and a call is not_sent", async () => {
    const conn = new UpstreamConnection("nobody", { url: "http://127.0.0.1:9/mcp" }, { log: () => {}, connectTimeoutMs: 3000 });
    open.push(conn);
    await conn.connect();
    expect(conn.status).toBe("down");
    const e = await phaseOf(conn.callTool("x", {}, { timeoutMs: 1000 }));
    expect(e.phase).toBe("not_sent");
  });
});
