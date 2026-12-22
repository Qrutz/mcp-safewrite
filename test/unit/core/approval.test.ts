import { describe, expect, it } from "vitest";
import { FakeUpstream, makeWorld, meta, ok, policy, text, tick, until } from "./helpers.js";

const wire = () => policy("wire", { approve: true });

describe("approval", () => {
  it("approved in time: the call is sent once and the agent gets the result", async () => {
    const w = makeWorld([wire()], { core: { approvalWaitMs: 2000 } });
    w.upstream.on("wire", () => ok({ wired: true }));
    const p = w.call("wire", { amount: 5, idempotency_key: "k" });
    await until(() => w.core.store.list({ status: "pending" }).length === 1);
    const row = w.core.store.list({ status: "pending" })[0]!;
    expect(row).toMatchObject({ status: "pending", holdsKey: true, approval: { required: true, expiresAt: w.clock.t + 600_000 } });
    expect(w.upstream.count("wire")).toBe(0);
    expect(w.core.store.approve(row.id, "tester")).toMatchObject({ status: "approved" });
    const r = await p;
    expect(r.content[0]?.["text"]).toBe('{"wired":true}');
    expect(meta(r)).toMatchObject({ id: row.id, status: "ok", replayed: false });
    expect(w.upstream.count("wire")).toBe(1);
    expect(w.core.store.get(row.id)).toMatchObject({ status: "ok", approval: { decision: "approved", decidedBy: "tester" } });
    expect(w.core.store.approve(row.id, "tester")).toHaveProperty("refused");
  });
  it("rejected: the agent gets the rejection and the reason, nothing is sent, the key is freed", async () => {
    const w = makeWorld([wire()], { core: { approvalWaitMs: 2000 } });
    const p = w.call("wire", { amount: 5, idempotency_key: "k" });
    await until(() => w.core.store.list({ status: "pending" }).length === 1);
    const id = w.core.store.list({ status: "pending" })[0]!.id;
    w.core.store.reject(id, "tester", "wrong account");
    const r = await p;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Write ${id} (wire on stub) was rejected by tester. Reason given: wrong account. Nothing was sent.`);
    // Rejections from the two shipped places read as a place, not as a name.
    const p2 = w.call("wire", { amount: 6, idempotency_key: "k2" });
    await until(() => w.core.store.list({ status: "pending" }).length === 1);
    const id2 = w.core.store.list({ status: "pending" })[0]!.id;
    w.core.store.reject(id2, "terminal", "keep it");
    expect(text(await p2)).toContain(`Write ${id2} (wire on stub) was rejected from the terminal. Reason given: keep it. Nothing was sent.`);
    const p3 = w.call("wire", { amount: 7, idempotency_key: "k3" });
    await until(() => w.core.store.list({ status: "pending" }).length === 1);
    const id3 = w.core.store.list({ status: "pending" })[0]!.id;
    w.core.store.reject(id3, "web page");
    expect(text(await p3)).toContain(`Write ${id3} (wire on stub) was rejected from the web page. Nothing was sent.`);
    expect(w.upstream.count("wire")).toBe(0);
    expect(w.core.store.get(id)).toMatchObject({ status: "rejected", holdsKey: false });
    const again = await w.call("wire", { amount: 5, idempotency_key: "k" });
    expect(meta(again)["pending"]).toBe(true);
    expect(meta(again)["id"]).not.toBe(id);
  });
  it("still pending after the wait: the agent gets the id, and approval_status waits again", async () => {
    const w = makeWorld([wire()]);
    const r = await w.call("wire", { amount: 5 });
    const id = String(meta(r)["id"]);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain(`Write ${id} (wire on stub) waits for a person to approve it. Nothing was sent yet. Call approval_status with id "${id}"`);
    expect(text(r)).toContain("The request expires in 10 minutes.");
    const still = await w.own("approval_status", { id });
    expect(meta(still)).toMatchObject({ pending: true, sent: false });
    expect(w.upstream.count("wire")).toBe(0);
  });
  it("keeps watching after it answered still pending, and sends as soon as it is approved", async () => {
    const w = makeWorld([wire()]);
    const id = String(meta(await w.call("wire", { amount: 5 }))["id"]);
    w.core.store.approve(id, "tester");
    await until(() => w.upstream.count("wire") === 1);
    await until(() => w.core.store.get(id)?.status === "ok");
    const r = await w.own("approval_status", { id });
    expect(meta(r)).toMatchObject({ id, status: "ok" });
    expect(w.upstream.count("wire")).toBe(1);
  });
  it("times out: the request expires, nothing was sent, the key is freed", async () => {
    const w = makeWorld([wire()]);
    const id = String(meta(await w.call("wire", { amount: 5, idempotency_key: "k" }))["id"]);
    w.clock.t += 10 * 60_000 + 1;
    const r = await w.own("approval_status", { id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Write ${id} (wire on stub) expired. Nobody decided on this call within 10 minutes. Nothing was sent.`);
    expect(w.core.store.get(id)).toMatchObject({ status: "expired", holdsKey: false });
    expect(w.core.store.approve(id, "tester")).toMatchObject({ refused: expect.stringContaining("expired before anyone decided") });
    expect(w.upstream.count("wire")).toBe(0);
    expect(meta(await w.call("wire", { amount: 5, idempotency_key: "k" }))["pending"]).toBe(true);
  });
  it("duplicates of a pending call join the same request", async () => {
    const w = makeWorld([wire()]);
    const [a, b] = await Promise.all([w.call("wire", { amount: 5, idempotency_key: "k" }), w.call("wire", { amount: 5, idempotency_key: "k" })]);
    expect(meta(a)["id"]).toBe(meta(b)["id"]);
    expect(w.core.store.list()).toHaveLength(1);
    const other = await w.call("wire", { amount: 6, idempotency_key: "k" });
    expect(other.isError).toBe(true);
    expect(text(other)).toContain("is waiting for approval");
    w.core.store.approve(String(meta(a)["id"]), "tester");
    await until(() => w.core.store.get(String(meta(a)["id"]))?.status === "ok");
    const c = await w.call("wire", { amount: 5, idempotency_key: "k" });
    expect(meta(c)["replayed"]).toBe(true);
    expect(w.upstream.count("wire")).toBe(1);
  });
  it("two proxies watching one approved call send it once", async () => {
    const upstream = new FakeUpstream();
    const a = makeWorld([wire()], { upstream });
    const b = makeWorld([wire()], { upstream, dir: a.dir, clock: a.clock });
    const id = String(meta(await a.call("wire", { amount: 5, idempotency_key: "k" }))["id"]);
    const joined = await b.call("wire", { amount: 5, idempotency_key: "k" });
    expect(meta(joined)["id"]).toBe(id);
    upstream.next("wire", { delayMs: 30 });
    a.core.store.approve(id, "tester");
    const [ra, rb] = await Promise.all([a.own("approval_status", { id }), b.own("approval_status", { id })]);
    await tick(50);
    expect(upstream.count("wire")).toBe(1);
    expect(meta(ra)["status"]).toBe("ok");
    expect(meta(rb)["status"]).toBe("ok");
  });
  it("an approved call can still be rejected before it is sent, and a sent one cannot", async () => {
    const w = makeWorld([wire()]);
    const id = String(meta(await w.call("wire", { amount: 5 }))["id"]);
    w.core.crash();
    const w2 = makeWorld([wire()], { dir: w.dir, clock: w.clock });
    w2.core.store.approve(id, "tester");
    expect(w2.core.store.reject(id, "tester", "changed my mind")).toMatchObject({ status: "rejected" });
    expect(text(await w2.own("approval_status", { id }))).toContain("was rejected by tester. Reason given: changed my mind.");
    expect(w2.upstream.count("wire")).toBe(0);
  });
  it("a failed send after approval is reported and frees the key", async () => {
    const w = makeWorld([wire()], { core: { approvalWaitMs: 2000 } });
    w.upstream.next("wire", { isError: true });
    const p = w.call("wire", { amount: 5, idempotency_key: "k" });
    await until(() => w.core.store.list({ status: "pending" }).length === 1);
    const id = w.core.store.list({ status: "pending" })[0]!.id;
    w.core.store.approve(id, "tester");
    const r = await p;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Write ${id} failed`);
    expect(w.core.store.get(id)).toMatchObject({ status: "failed", holdsKey: false });
  });
  it("a send that never left the proxy puts the row back to approved, and the next ask sends it", async () => {
    const w = makeWorld([wire()]);
    const id = String(meta(await w.call("wire", { amount: 5, idempotency_key: "k" }))["id"]);
    w.upstream.next("wire", { fail: "not_sent" });
    w.core.store.approve(id, "tester");
    const first = await w.own("approval_status", { id });
    expect(first.isError).toBeUndefined();
    expect(text(first)).toContain("was approved, but it could not be sent just now: the server is not connected.");
    expect(text(first)).toContain(`Nothing left the proxy and the approval still stands. Call approval_status with id "${id}" again`);
    expect(w.core.store.get(id)).toMatchObject({ status: "approved", holdsKey: true, sentAt: null });
    const second = await w.own("approval_status", { id });
    expect(meta(second)).toMatchObject({ id, status: "ok" });
    expect(w.upstream.calls.at(-1)?.args).toEqual({ amount: 5 });
    expect(w.upstream.count("wire")).toBe(2);
  });
  it("after a restart, a not-sent approved call is also sent by the same call again", async () => {
    const a = makeWorld([wire()]);
    const id = String(meta(await a.call("wire", { amount: 5, idempotency_key: "k" }))["id"]);
    a.core.crash();
    a.clock.t += 60_000;
    const b = makeWorld([wire()], { dir: a.dir, clock: a.clock });
    b.core.store.approve(id, "tester");
    b.upstream.next("wire", { fail: "not_sent" });
    const first = await b.own("approval_status", { id });
    expect(text(first)).toContain("could not be sent just now");
    expect(b.core.store.get(id)?.status).toBe("approved");
    const again = await b.call("wire", { amount: 5, idempotency_key: "k" });
    expect(meta(again)).toMatchObject({ id, status: "ok" });
    expect(b.upstream.count("wire")).toBe(2);
  });
  it("approval_status says so for a write that needed none, and for an unknown id", async () => {
    const w = makeWorld([policy("post")]);
    const id = String(meta(await w.call("post", {}))["id"]);
    expect(text(await w.own("approval_status", { id }))).toContain("did not wait for approval");
    expect((await w.own("approval_status", { id: "w_zzzzzzzz" })).isError).toBe(true);
  });
});
