/**
 * Adversarial: how upstream answers are classified. A wrong "answered" or "not_sent"
 * for a call the upstream did run frees the key, logs the write as failed and lets the
 * retry through. These all PASS today: they pin behaviour I tried to break.
 *
 * The raw server (no SDK on its side) does the work, then answers with a success result
 * of an odd shape. None of these may come back as "answered" or "not_sent".
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { UpstreamConnection } from "../../src/upstream/connection.js";
import { createCore, type CoreInternal } from "../../src/core/index.js";
import { UpstreamError, type UpstreamCaller } from "../../src/types.js";
import { FakePolicies, policy } from "../unit/core/helpers.js";

const RAW = fileURLToPath(new URL("./raw-server.mjs", import.meta.url));

const open: UpstreamConnection[] = [];
const cores: CoreInternal[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of cores.splice(0)) {
    try {
      c.crash();
    } catch {
      /* closed */
    }
  }
  await Promise.all(open.splice(0).map((c) => c.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "sw-adv-up-"));
  dirs.push(d);
  return d;
}

function hits(file: string, name: string): number {
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { name: string })
    .filter((h) => h.name === name).length;
}

async function connect() {
  const hitsFile = join(tmp(), "hits.jsonl");
  const conn = new UpstreamConnection(
    "stub",
    { command: process.execPath, args: [RAW], env: { RAW_HITS: hitsFile } },
    { log: () => {}, probeTimeoutMs: 1500, stderr: { write: () => true } as unknown as NodeJS.WritableStream },
  );
  open.push(conn);
  await conn.connect();
  expect(conn.status).toBe("connected");
  return { conn, hitsFile };
}

const SHAPES = [
  "odd_block",
  "no_content",
  "content_string",
  "text_not_string",
  "schema_no_structured",
  "schema_wrong_structured",
  "structured_array",
  "is_error_string",
];

describe("a success answer of an odd shape, after the upstream did the work", () => {
  it("is a result or no_answer, never answered or not_sent, and a retry is never sent", async () => {
    const { conn, hitsFile } = await connect();
    const upstream: UpstreamCaller = { callTool: (_s, tool, args, opts) => conn.callTool(tool, args, opts) };
    const core = createCore({
      stateDir: tmp(),
      policies: new FakePolicies(SHAPES.map((t) => policy(t, { timeoutMs: 3000 }))),
      upstream,
      retentionMs: null,
      approvalWaitMs: 100,
      approvalTimeoutMs: 60_000,
      notes: true,
      pollMs: 10,
      log: () => {},
    });
    cores.push(core);
    for (const tool of SHAPES) {
      let phase: string | undefined;
      try {
        await conn.callTool(tool, { order: "direct" }, { timeoutMs: 3000 });
      } catch (e) {
        expect(e).toBeInstanceOf(UpstreamError);
        phase = (e as UpstreamError).phase;
      }
      expect(phase === undefined || phase === "no_answer", `${tool}: phase ${phase}`).toBe(true);

      await core.call({ server: "stub", tool, args: { order: "O-1" } });
      await core.call({ server: "stub", tool, args: { order: "O-1" } });
      const rows = core.store.list({ tool });
      expect(rows.length, tool).toBe(1);
      expect(["ok", "unknown"], `${tool}: ${rows[0]!.status}`).toContain(rows[0]!.status);
      // one direct call above, one through the core
      expect(hits(hitsFile, tool), tool).toBe(2);
    }
  });
});
