import { request } from "node:http";
import { Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startUi, type UiHandle } from "../../../src/ui/server.js";
import { esc } from "../../../src/ui/page.js";
import { FakeStore } from "./fake-store.js";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A raw request, so the Host and Origin headers are exactly what the test says. */
function raw(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path, headers: { host: `127.0.0.1:${port}`, ...o.headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

let store: FakeStore;
let ui: UiHandle;

beforeEach(async () => {
  store = new FakeStore();
  store.pending("w_pend0001", { args: { to: "a@example.com", body: "<script>alert(1)</script>" } });
  store.pending("w_pend0002", { args: { order_id: "O-2" } });
  store.add({ id: "w_lost0001", status: "unknown", holdsKey: true, tool: "charge" });
  store.add({ id: "w_done0001", status: "ok", args: { note: "<img src=x onerror=alert(2)>" } });
  ui = await startUi({ store, port: 0 });
});

afterEach(async () => {
  await ui.close();
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return raw(ui.port, {
    method: "POST",
    path,
    headers: { "content-type": "application/json", "x-safewrite-token": ui.token, ...headers },
    body: JSON.stringify(body),
  });
}

describe("the approval page", () => {
  it("binds to 127.0.0.1 and prints a URL with the token", () => {
    expect(ui.port).toBeGreaterThan(0);
    expect(ui.url).toBe(`http://127.0.0.1:${ui.port}/?token=${ui.token}`);
    expect(ui.token.length).toBeGreaterThanOrEqual(32);
  });

  it("serves the page with the pending call, escaped, when fetched with the token", async () => {
    const res = await fetch(ui.url);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("w_pend0001");
    expect(html).toContain("a@example.com");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("It did not happen");
    expect(html).toContain("undo_write");
    // Only the page's own inline script, and it carries the nonce.
    expect(html.match(/<script/g)).toHaveLength(1);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    // The inline script parses.
    const script = html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)?.[1] ?? "";
    expect(() => new Script(script)).not.toThrow();
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`^safewrite_${ui.port}=.*HttpOnly; SameSite=Strict`));
  });

  it("refuses requests without the token", async () => {
    expect((await raw(ui.port, { path: "/" })).status).toBe(401);
    expect((await raw(ui.port, { path: "/?token=wrong" })).status).toBe(401);
    expect((await raw(ui.port, { path: "/api/state" })).status).toBe(401);
  });

  it("accepts the token as a cookie or a header on later requests", async () => {
    const byCookie = await raw(ui.port, { path: "/api/state", headers: { cookie: `safewrite_${ui.port}=${ui.token}` } });
    expect(byCookie.status).toBe(200);
    const byHeader = await raw(ui.port, { path: "/api/state", headers: { "x-safewrite-token": ui.token } });
    const state = JSON.parse(byHeader.body);
    expect(state.pending.count).toBe(2);
    expect(state.unknown.count).toBe(1);
    expect(state.log.count).toBe(4);
    expect(state.pending.html).toContain("&lt;script&gt;");
  });

  it("refuses a wrong Host header, even with the token", async () => {
    for (const host of ["evil.example:" + ui.port, "127.0.0.1:1", "localhost", "attacker.test"]) {
      const res = await raw(ui.port, { path: `/?token=${ui.token}`, headers: { host } });
      expect(res.status).toBe(421);
    }
    const ok = await raw(ui.port, { path: `/?token=${ui.token}`, headers: { host: `localhost:${ui.port}` } });
    expect(ok.status).toBe(200);
  });

  it("approves and rejects through the store, recorded as the web page", async () => {
    const a = await post("/api/approve", { id: "w_pend0001" });
    expect(a.status).toBe(200);
    expect(JSON.parse(a.body).ok).toBe(true);
    expect(store.get("w_pend0001")!.status).toBe("approved");
    expect(store.get("w_pend0001")!.approval.decidedBy).toBe("web page");

    const r = await post("/api/reject", { id: "w_pend0002", reason: "not this one" });
    expect(r.status).toBe(200);
    const rec = store.get("w_pend0002")!;
    expect(rec.status).toBe("rejected");
    expect(rec.approval.reason).toBe("not this one");
  });

  it("passes the store's refusal back", async () => {
    await post("/api/approve", { id: "w_pend0001" });
    const again = await post("/api/approve", { id: "w_pend0001" });
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body).message).toBe("w_pend0001 is approved, not waiting for approval.");
  });

  it("releases the key of a finished write, recorded as the web page, and offers the button only where it can work", async () => {
    store.add({ id: "w_held0001", status: "ok", key: "k", keySource: "unique", keyLabel: 'week "W1"', holdsKey: true });
    const page = await raw(ui.port, { path: `/?token=${ui.token}` });
    expect(page.body).toContain('data-act="release" data-id="w_held0001"');
    // Not for a write without a key, and not for rows that have their own buttons.
    expect(page.body).not.toContain('data-act="release" data-id="w_done0001"');
    expect(page.body).not.toContain('data-act="release" data-id="w_lost0001"');
    expect(page.body).not.toContain('data-act="release" data-id="w_pend0001"');

    const r = await post("/api/release", { id: "w_held0001" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).message).toContain("Released w_held0001. It no longer holds its key.");
    expect(store.get("w_held0001")).toMatchObject({ status: "ok", holdsKey: false });
    expect(store.get("w_held0001")!.detail).toContain("Key released by web page");

    const again = await post("/api/release", { id: "w_held0001" });
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body).message).toContain("holds no key");
    expect((await post("/api/release", { id: "w_pend0001" })).status).toBe(409);
  });

  it("after approve, says whether a proxy is watching", async () => {
    const quiet = JSON.parse((await post("/api/approve", { id: "w_pend0001" })).body).message as string;
    expect(quiet).toContain("No running proxy is watching this request, so nothing is sent yet.");
    store.watched.add("w_pend0002");
    const live = JSON.parse((await post("/api/approve", { id: "w_pend0002" })).body).message as string;
    expect(live).toBe("Approved w_pend0002. The proxy that asked is running and sends the call within a moment.");
  });

  it("resolves an unknown write", async () => {
    const r = await post("/api/resolve", { id: "w_lost0001", outcome: "did_not_happen" });
    expect(r.status).toBe(200);
    expect(store.get("w_lost0001")!.status).toBe("failed");
    expect((await post("/api/resolve", { id: "w_lost0001", outcome: "maybe" })).status).toBe(400);
  });

  it("refuses a cross-origin POST", async () => {
    const r = await post("/api/approve", { id: "w_pend0001" }, { origin: "http://evil.example" });
    expect(r.status).toBe(403);
    expect(store.get("w_pend0001")!.status).toBe("pending");
    const same = await post("/api/approve", { id: "w_pend0001" }, { origin: `http://127.0.0.1:${ui.port}` });
    expect(same.status).toBe(200);
  });

  it("refuses a POST that carries the token only as a cookie or in the query", async () => {
    const byCookie = await raw(ui.port, {
      method: "POST",
      path: "/api/approve",
      headers: { "content-type": "application/json", cookie: `safewrite_${ui.port}=${ui.token}` },
      body: JSON.stringify({ id: "w_pend0001" }),
    });
    expect(byCookie.status).toBe(401);
    const byQuery = await raw(ui.port, {
      method: "POST",
      path: `/api/approve?token=${ui.token}`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "w_pend0001" }),
    });
    expect(byQuery.status).toBe(401);
    expect(store.get("w_pend0001")!.status).toBe("pending");
  });

  it("refuses a POST that is not JSON", async () => {
    const r = await raw(ui.port, {
      method: "POST",
      path: "/api/approve",
      headers: { "content-type": "text/plain", "x-safewrite-token": ui.token },
      body: JSON.stringify({ id: "w_pend0001" }),
    });
    expect(r.status).toBe(415);
  });

  it("falls back to a free port when the asked port is taken", async () => {
    const second = await startUi({ store, port: ui.port });
    try {
      expect(second.port).not.toBe(ui.port);
    } finally {
      await second.close();
    }
  });
});

describe("esc", () => {
  it("escapes the five HTML characters", () => {
    expect(esc(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });
});
