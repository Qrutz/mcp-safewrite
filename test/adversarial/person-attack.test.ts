/**
 * Adversarial: hostile tool names, arguments and upstream text against the person at the
 * terminal and at the approval page, and against the SQL. Tests marked HOLE fail today.
 */
import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { formatRecord, listCells } from "../../src/cli/format.js";
import { renderPending } from "../../src/ui/page.js";
import { startUi } from "../../src/ui/server.js";
import { FakeUpstream, makeWorld, meta, policy, text } from "../unit/core/helpers.js";

function raw(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path, headers: { host: `127.0.0.1:${port}`, ...o.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

const EVIL_TOOL = `pay"><script>alert(1)</script>\u001b]0;pwned\u0007\u001b[2J'; DROP TABLE writes;--`;
const EVIL_ARGS = { note: `</pre><img src=x onerror=alert(2)>\u001b[31m\u009b2J`, "<b>k</b>": "'); DELETE FROM writes;--" };

describe("attacks on the person", () => {
  it("pin: hostile tool name and arguments: SQL holds, terminal output has no control bytes, the page has no live markup", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy(EVIL_TOOL, { approve: true }), policy("ok_tool")], { upstream: up, core: { approvalWaitMs: 10 } });
    const pending = await w.call(EVIL_TOOL, EVIL_ARGS);
    const id = String(meta(pending)["id"]);
    await w.call("ok_tool", { n: 1 });
    // SQL: filters with hostile text are plain values
    expect(w.core.store.list({ tool: EVIL_TOOL }).length).toBe(1);
    expect(w.core.store.list({ server: "x' OR '1'='1" }).length).toBe(0);
    expect(w.core.store.list({ status: "ok' OR '1'='1" as never }).length).toBe(0);
    await w.own("recent_writes", { status: "pending' OR 1=1 --", server: "'; DROP TABLE writes;--", limit: "1; DROP TABLE writes" });
    await w.own("recent_writes", { server: "'; DROP TABLE writes;--", limit: Number.NaN });
    expect(w.core.store.list({}).length).toBe(2);
    expect(w.core.store.get("w_x' OR '1'='1")).toBeUndefined();

    const rec = w.core.store.get(id)!;
    const term = formatRecord(rec, w.clock.t) + "\n" + listCells(rec, w.clock.t, 200).join(" ");
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(term)).toBe(false);

    const html = renderPending([rec], w.clock.t);
    expect(html).not.toMatch(/<script>alert|<img src=x|<b>k<\/b>/);

    const ui = await startUi({ store: w.core.store, port: 0, now: () => w.clock.t });
    try {
      const page = await raw(ui.port, { path: `/?token=${ui.token}` });
      expect(page.status).toBe(200);
      expect(page.body).not.toMatch(/<script>alert|<img src=x/);
      expect(String(page.headers["content-security-policy"])).toMatch(/default-src 'none'/);
      expect(String(page.headers["referrer-policy"])).toBe("no-referrer");
      const json = { "content-type": "application/json" };
      const body = JSON.stringify({ id });
      // no token, cookie only, token in the query, wrong Host, cross-site Origin, form post: all refused
      expect((await raw(ui.port, { method: "POST", path: "/api/approve", headers: json, body })).status).toBe(401);
      expect((await raw(ui.port, { method: "POST", path: "/api/approve", headers: { ...json, cookie: `safewrite_${ui.port}=${ui.token}` }, body })).status).toBe(401);
      expect((await raw(ui.port, { method: "POST", path: `/api/approve?token=${ui.token}`, headers: json, body })).status).toBe(401);
      expect((await raw(ui.port, { method: "POST", path: "/api/approve", headers: { ...json, "x-safewrite-token": ui.token, host: `evil.example:${ui.port}` }, body })).status).toBe(421);
      expect((await raw(ui.port, { method: "POST", path: "/api/approve", headers: { ...json, "x-safewrite-token": ui.token, origin: "http://evil.example" }, body })).status).toBe(403);
      expect((await raw(ui.port, { method: "POST", path: "/api/approve", headers: { ...json, "x-safewrite-token": ui.token, origin: `http://localhost:${ui.port + 1}` }, body })).status).toBe(403);
      expect((await raw(ui.port, { method: "POST", path: "/api/approve", headers: { "content-type": "text/plain", "x-safewrite-token": ui.token }, body })).status).toBe(415);
      expect((await raw(ui.port, { path: "/api/state" })).status).toBe(401);
      expect((await raw(ui.port, { path: "/api/state", headers: { host: "attacker.test" , "x-safewrite-token": ui.token } })).status).toBe(421);
      expect(w.core.store.get(id)!.status).toBe("pending");
      expect(up.count(EVIL_TOOL)).toBe(0);
    } finally {
      await ui.close();
    }
  });

  // HOLE G1 (low). Bidirectional override and zero-width characters pass through
  // stripControl and esc. A hostile agent can make the arguments a person reads on the
  // approval screen differ from the bytes that are sent ("Trojan Source" style).
  it("HOLE G1: bidi override characters in arguments do not reach the terminal or the approval page raw", async () => {
    const w = makeWorld([policy("pay", { approve: true })], { core: { approvalWaitMs: 10 } });
    const id = String(meta(await w.call("pay", { to: "ann‮etagerggA⁦ evil​" }))["id"]);
    const rec = w.core.store.get(id)!;
    const bidi = /[‪-‮⁦-⁩​-‏]/;
    expect(bidi.test(formatRecord(rec, w.clock.t))).toBe(false);
    expect(bidi.test(renderPending([rec], w.clock.t))).toBe(false);
  });

  it("pin: the proxy's own tools ignore idempotency_key and dry_run of wrong types without sending", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("pay")], { upstream: up });
    const r1 = await w.own("undo_write", { id: "w_nope", dry_run: "maybe" });
    const r2 = await w.own("resolve_write", { id: { $ne: null }, outcome: "happened" });
    const r3 = await w.own("approval_status", { id: ["w_x"] });
    const r4 = await w.own("preview_write", { tool: "pay", arguments: "not an object" });
    for (const r of [r1, r2, r3, r4]) expect(r.isError, text(r)).toBe(true);
    expect(up.calls.length).toBe(0);
  });
});
