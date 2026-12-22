// Fix round 3: a hint is printed only when the thing it names can work.
// Releasing a key, hints picked by what is true for the row, one statement about undo
// in a dry run, and an undo run by a person that waits for approval.
import { describe, expect, it } from "vitest";
import type { ToolPolicy, ToolResult } from "../../../src/types.js";
import { stateFlagFor } from "../../../src/core/pipeline.js";
import { makeWorld, meta, ok, policy, text, tick, until, type World } from "./helpers.js";

const AGENT_TOOLS = /recent_writes|undo_write|approval_status|resolve_write|preview_write/;

function billing(over: Partial<ToolPolicy> = {}, voidOver: Partial<ToolPolicy> = {}, o: Parameters<typeof makeWorld>[1] = {}): World {
  const w = makeWorld([policy("create_invoice", { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } }, ...over }), policy("void_invoice", voidOver)], o);
  let n = 0;
  w.upstream.on("create_invoice", () => ok({ id: `inv_${++n}` }));
  w.upstream.on("void_invoice", (a) => ok({ voided: a["id"] }));
  return w;
}

describe("release: a finished write lets go of its key", () => {
  it("a unique rule on a tool with no undo is freed by a person, and the write stays done", async () => {
    const w = makeWorld([policy("send_report", { unique: ["week"] })]);
    w.upstream.on("send_report", () => ok({ sent: true }));
    const first = await w.call("send_report", { week: "W1" });
    const id = String(meta(first)["id"]);
    expect(meta(await w.call("send_report", { week: "W1" }))["replayed"]).toBe(true);
    expect(w.upstream.count("send_report")).toBe(1);

    const out = w.core.store.release(id, "terminal");
    expect("refused" in out).toBe(false);
    const row = w.core.store.get(id)!;
    expect(row).toMatchObject({ status: "ok", holdsKey: false, undoneBy: null });
    expect(row.detail).toMatch(/Key released by terminal at \d{4}-\d\d-\d\dT[\d:.]+Z\. The write is still logged as done\./);
    expect(row.result).not.toBeNull();

    const again = await w.call("send_report", { week: "W1" });
    expect(meta(again)["replayed"]).toBe(false);
    expect(w.upstream.count("send_report")).toBe(2);
    // The second write holds the key now.
    expect(meta(await w.call("send_report", { week: "W1" }))).toMatchObject({ replayed: true, replayOf: meta(again)["id"] });
  });

  it("keeps what was already in the detail", async () => {
    const w = makeWorld([policy("send_report", { unique: ["week"] })]);
    const id = String(meta(await w.call("send_report", { week: "W1", idempotency_key: "k" }))["id"]);
    w.core.store.release(id, "web page");
    const detail = w.core.store.get(id)!.detail!;
    expect(detail).toContain("The call also carried idempotency_key");
    expect(detail).toContain("Key released by web page at ");
  });

  it("is refused for a row that holds no key", async () => {
    const w = billing({ dedupeWindowMs: 0, unique: [] });
    const noKey = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    expect(w.core.store.release(noKey, "terminal")).toEqual({ refused: expect.stringMatching(/holds no key: it has no key\. There is nothing to release\. Nothing was changed\./) });

    const w2 = billing();
    const id = String(meta(await w2.call("create_invoice", { order_id: "A" }))["id"]);
    await w2.own("undo_write", { id });
    const undone = w2.core.store.release(id, "terminal");
    expect(undone).toEqual({ refused: expect.stringContaining("holds no key: it was undone by") });
    w2.core.store.release(String(meta(await w2.call("create_invoice", { order_id: "B" }))["id"]), "terminal");
    expect(w2.core.store.release("w_nothere1", "terminal")).toEqual({ refused: "No write with id w_nothere1 is in the log." });
  });

  it("is refused twice: the second time the key is already free", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    expect("refused" in w.core.store.release(id, "terminal")).toBe(false);
    expect(w.core.store.release(id, "terminal")).toEqual({ refused: expect.stringContaining("its key is already free") });
  });

  it("is refused for running, pending, approved and unknown rows, and names the command that fits", async () => {
    const w = makeWorld([policy("slow", { unique: ["k"] }), policy("wire", { unique: ["k"], approve: true }), policy("lost", { unique: ["k"] })]);
    w.upstream.next("slow", { hold: true });
    const running = w.call("slow", { k: 1 });
    await until(() => w.upstream.heldCount("slow") === 1);
    const runningId = w.core.store.list({ status: "running" })[0]!.id;
    expect(w.core.store.release(runningId, "terminal")).toEqual({ refused: expect.stringMatching(/is still running.*Wait for it to finish/) });
    w.upstream.release("slow");
    await running;

    const pendingId = String(meta(await w.call("wire", { k: 1 }))["id"]);
    const p = w.core.store.release(pendingId, "terminal") as { refused: string };
    expect(p.refused).toContain(`waits for approval and was not sent. To stop it and free its key, run: mcp-safewrite reject ${pendingId}`);
    expect(w.core.store.get(pendingId)).toMatchObject({ status: "pending", holdsKey: true });

    w.upstream.next("lost", { fail: "no_answer" });
    const unknownId = String(meta(await w.call("lost", { k: 1 }))["id"]);
    const u = w.core.store.release(unknownId, "terminal") as { refused: string };
    expect(u.refused).toContain(`mcp-safewrite resolve ${unknownId} happened`);
    expect(u.refused).toContain(`mcp-safewrite resolve ${unknownId} not-happened`);
    expect(w.core.store.get(unknownId)).toMatchObject({ status: "unknown", holdsKey: true });

    w.core.store.approve(pendingId, "tester");
    // Approved rows are sent at once by the watcher here, so check the sentence on a store without one.
    await until(() => w.core.store.get(pendingId)!.status === "ok");
  });

  it("refuses an approved row that nobody sent yet", async () => {
    const w = makeWorld([policy("wire", { unique: ["k"], approve: true })]);
    const id = String(meta(await w.call("wire", { k: 1 }))["id"]);
    w.core.crash();
    const w2 = makeWorld([policy("wire", { unique: ["k"], approve: true })], { dir: w.dir, clock: w.clock });
    w2.core.store.approve(id, "tester");
    expect(w2.core.store.release(id, "terminal")).toEqual({ refused: expect.stringContaining(`was approved and is not sent yet. To stop it and free its key, run: mcp-safewrite reject ${id}`) });
  });
});

describe("the hint is picked by what is true for the row", () => {
  it("no undo declared: replay and mismatch name the release command and never undo_write", async () => {
    const w = makeWorld([policy("send_report", { unique: ["week"] })]);
    const id = String(meta(await w.call("send_report", { week: "W1" }))["id"]);
    const release = `This write cannot be undone through the proxy. A person can free the rule with: mcp-safewrite release ${id} --state ${w.dir}`;

    const replay = await w.call("send_report", { week: "W1" });
    expect(text(replay)).toContain(release);
    expect(text(replay)).not.toContain("undo_write");
    expect(meta(replay)["replayed"]).toBe(true);

    const other = await w.call("send_report", { week: "W1", to: "someone else" });
    expect(other.isError).toBe(true);
    expect(text(other)).toContain(release);
    expect(text(other)).not.toContain("undo_write");

    const dry = await w.call("send_report", { week: "W1", dry_run: true });
    expect(text(dry)).toContain(release);
    expect(text(dry)).not.toContain("undo_write");
    expect(text(dry)).not.toMatch(/undo write .* first/);
  });

  it("undo: false is the same", async () => {
    const w = makeWorld([policy("send_email", { unique: ["to"], undo: false })]);
    const id = String(meta(await w.call("send_email", { to: "a@example.com" }))["id"]);
    const replay = await w.call("send_email", { to: "a@example.com" });
    expect(text(replay)).toContain(`mcp-safewrite release ${id}`);
    expect(text(replay)).not.toContain("undo_write");
  });

  it("undo available: replay and mismatch say to undo with undo_write, then send again", async () => {
    const w = billing();
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const replay = await w.call("create_invoice", { order_id: "A" });
    expect(text(replay)).toContain(`To run it again for the same order_id "A", undo it with undo_write (id "${id}"), then send again.`);
    expect(text(replay)).not.toContain("mcp-safewrite release");
    expect(meta(replay)).toMatchObject({ replayed: true });

    const other = await w.call("create_invoice", { order_id: "A", amount: 2 });
    expect(text(other)).toContain(`To change what that write did, undo it with undo_write (id "${id}"), then send again.`);
    expect(text(other)).not.toContain("mcp-safewrite release");

    const dry = await w.call("create_invoice", { order_id: "A", dry_run: true });
    expect(text(dry)).toContain(`To run it again, undo it with undo_write (id "${id}"), then send again.`);
  });

  it("undo declared but not possible for this row: the hint is the release command", async () => {
    // The inverse needs $result.id, and this upstream's answer has none.
    const w = makeWorld([policy("create_invoice", { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } } }), policy("void_invoice")]);
    w.upstream.on("create_invoice", () => ok("created"));
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const replay = await w.call("create_invoice", { order_id: "A" });
    expect(text(replay)).not.toContain("undo_write");
    expect(text(replay)).toContain(`mcp-safewrite release ${id}`);
  });

  it("a mismatch on a row that is not finished names what fits that state, not undo or release", async () => {
    const w = makeWorld([policy("wire", { unique: ["k"], approve: true }), policy("lost", { unique: ["k"] })]);
    const pendingId = String(meta(await w.call("wire", { k: 1 }))["id"]);
    const p = await w.call("wire", { k: 1, amount: 9 });
    expect(text(p)).toContain(`That write waits for a person. Call approval_status with id "${pendingId}"`);
    expect(text(p)).not.toMatch(/undo_write|mcp-safewrite release/);

    w.upstream.next("lost", { fail: "no_answer" });
    const unknownId = String(meta(await w.call("lost", { k: 1 }))["id"]);
    const u = await w.call("lost", { k: 1, amount: 9 });
    expect(text(u)).toContain(`call resolve_write with id "${unknownId}"`);
    expect(text(u)).not.toMatch(/undo_write|mcp-safewrite release/);
  });

  it("the printed command carries --state only when the log is not in the default place", () => {
    expect(stateFlagFor("/tmp/some dir/state")).toBe(" --state '/tmp/some dir/state'");
    expect(stateFlagFor("/tmp/x")).toBe(" --state /tmp/x");
    const w = makeWorld([policy("wire", { approve: true })]);
    return w.call("wire", { k: 1 }).then((r) => expect(text(r)).toContain(`"mcp-safewrite approve ${String(meta(r)["id"])} --state ${w.dir}"`));
  });
});

describe("what a dry run and a note say about undo", () => {
  it("nothing declared: 'No undo is declared', never 'declared as not undoable'", async () => {
    const w = makeWorld([policy("post"), policy("mail", { undo: false })]);
    const dry = text(await w.call("post", { body: "x", dry_run: true }));
    expect(dry).toContain("No undo is declared for post.");
    expect(dry).not.toContain("not undoable");
    const made = text(await w.call("post", { body: "x" }));
    expect(made).toContain("It cannot be undone: no undo is declared for post.");
    expect(made).not.toContain("not undoable");
    expect(text(await w.call("mail", { to: "a", dry_run: true }))).toContain("mail is declared as not undoable.");
  });

  it("restore undo: one statement that says what it depends on", async () => {
    const w = makeWorld([
      policy("set_value", { undo: { restore: { read: { tool: "get_value", args: { key: "$args.key" } }, write: { tool: "set_value", args: { key: "$args.key", value: "$prior" } } } } }),
      policy("get_value", { kind: "read" }),
    ]);
    const dry = text(await w.call("set_value", { key: "k", value: "v", dry_run: true }));
    expect(dry).toContain("Undo depends on the value before the write: it works if get_value can read it, and is refused if there was nothing there before.");
    expect(dry).not.toMatch(/cannot be undone|would be available|would not be available/);
    expect(w.upstream.count("get_value")).toBe(0);
  });

  it("a native dry run says it was logged, with its id, and makes one statement about undo", async () => {
    const w = makeWorld([policy("create_charge", { dryRun: { arg: "dry_run", value: true }, undo: { tool: "refund_charge", args: { id: "$result.id" } } }), policy("refund_charge")]);
    const r = await w.call("create_charge", { amount: 5, dry_run: true });
    const id = String(meta(r)["id"]);
    const t = text(r);
    expect(t).toContain(`It is logged as dry run ${id}, because the upstream saw it.`);
    expect(t).toContain("The real call could be undone through the tool refund_charge.");
    expect(t).not.toMatch(/cannot be undone|would be available|nothing was logged/);
    expect(w.core.store.get(id)?.status).toBe("dry_run");
  });

  it("a default dry run still says nothing was logged, and that is true", async () => {
    const w = makeWorld([policy("post")]);
    expect(text(await w.call("post", { dry_run: true }))).toContain("Nothing was sent and nothing was logged.");
    expect(w.core.store.list({ includeDryRuns: true })).toHaveLength(0);
  });
});

describe("isWatched: is a live proxy looking at this row", () => {
  it("is true while the proxy that made the row heartbeats, and false once it is gone", async () => {
    const w = makeWorld([policy("wire", { approve: true })]);
    const id = String(meta(await w.call("wire", { k: 1 }))["id"]);
    expect(w.core.store.isWatched(id)).toBe(true);
    expect(w.core.store.isWatched("w_nothere1")).toBe(false);
    w.core.crash();
    const w2 = makeWorld([policy("wire", { approve: true })], { dir: w.dir, clock: w.clock });
    w.clock.t += 60_000;
    expect(w2.core.store.isWatched(id)).toBe(false);
  });
});

describe("an undo run by a person at a terminal", () => {
  function person(signal?: AbortSignal) {
    const said: string[] = [];
    return { said, person: { onWaiting: (t: string) => void said.push(t), ...(signal ? { signal } : {}) } };
  }

  it("waits for approval however long it takes, then sends and gives the result", async () => {
    const w = billing({}, { approve: true }, { core: { approvalWaitMs: 20 } });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const p = person();
    let done: ToolResult | undefined;
    const running = w.core.undo({ id, anyScope: true, person: p.person }).then((r) => (done = r));
    await until(() => p.said.length === 1);
    const undoId = w.core.store.list({ status: "pending" })[0]!.id;
    expect(p.said[0]).toContain(`Undo ${undoId} of write ${id} (void_invoice on stub) needs a person to approve it. Nothing was sent yet.`);
    expect(p.said[0]).toContain(`  mcp-safewrite approve ${undoId} --state ${w.dir}`);
    expect(p.said[0]).toContain(`mcp-safewrite reject ${undoId} --state ${w.dir}`);
    expect(p.said[0]).toContain("Ctrl-C stops the wait and leaves the request pending.");
    expect(p.said[0]).not.toMatch(AGENT_TOOLS);
    // Well past the agent's wait: a person's undo is still waiting.
    await tick(120);
    expect(done).toBeUndefined();
    expect(w.upstream.count("void_invoice")).toBe(0);

    w.core.store.approve(undoId, "terminal");
    await running;
    expect(done!.isError).toBeUndefined();
    expect(text(done!)).toContain(`Write ${id} was undone by ${undoId}, through the tool void_invoice.`);
    expect(text(done!)).toContain('{"voided":"inv_1"}');
    expect(text(done!)).not.toMatch(AGENT_TOOLS);
    expect(w.upstream.count("void_invoice")).toBe(1);
    expect(w.core.store.get(id)?.undoneBy).toBe(undoId);
    expect(p.said).toHaveLength(1);
  });

  it("ends with the rejection and its reason", async () => {
    const w = billing({}, { approve: true });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const p = person();
    const running = w.core.undo({ id, anyScope: true, person: p.person });
    await until(() => p.said.length === 1);
    const undoId = w.core.store.list({ status: "pending" })[0]!.id;
    w.core.store.reject(undoId, "terminal", "keep the invoice");
    const r = await running;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(`Undo ${undoId} of write ${id} was rejected from the terminal. Reason given: keep the invoice. Nothing was sent. Write ${id} is still logged as done.`);
    expect(text(r)).not.toMatch(AGENT_TOOLS);
    expect(w.upstream.count("void_invoice")).toBe(0);
  });

  it("ends when the request expires", async () => {
    const w = billing({}, { approve: true });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const p = person();
    const running = w.core.undo({ id, anyScope: true, person: p.person });
    await until(() => p.said.length === 1);
    w.clock.t += 11 * 60_000;
    const r = await running;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/expired\. Nobody decided on this call within 10 minutes\. Nothing was sent\..*Run the same undo command to ask again\./);
    expect(text(r)).not.toMatch(AGENT_TOOLS);
  });

  it("Ctrl-C leaves the request pending and says so; the same command later sends it once approved", async () => {
    const w = billing({ redact: ["order_id"] }, { approve: true, redact: ["id"] });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const stop = new AbortController();
    const p = person(stop.signal);
    const running = w.core.undo({ id, anyScope: true, person: p.person });
    await until(() => p.said.length === 1);
    const undoId = w.core.store.list({ status: "pending" })[0]!.id;
    stop.abort();
    const stopped = await running;
    expect(meta(stopped)).toMatchObject({ stoppedWaiting: true, pending: true });
    expect(stopped.isError).toBeUndefined();
    expect(text(stopped)).toContain(`Stopped waiting. Undo ${undoId} of write ${id} is still pending and nothing was sent.`);
    expect(text(stopped)).toContain(`"mcp-safewrite approve ${undoId} --state ${w.dir}"`);
    expect(text(stopped)).toContain("run the same undo command again");
    expect(text(stopped)).not.toMatch(AGENT_TOOLS);
    expect(w.core.store.get(undoId)?.status).toBe("pending");

    // The command exits. A person approves. Nothing is watching, so nothing is sent.
    w.core.crash();
    const w2 = billing({ redact: ["order_id"] }, { approve: true, redact: ["id"] }, { dir: w.dir, clock: w.clock });
    w.clock.t += 30_000;
    w2.core.store.approve(undoId, "terminal");
    expect(w2.core.store.isWatched(undoId)).toBe(false);
    await tick(50);
    expect(w2.upstream.count("void_invoice")).toBe(0);

    // The same command again picks the request up and sends it, although the log holds
    // only a redacted copy of the undo's arguments.
    const p2 = person();
    const r = await w2.core.undo({ id, anyScope: true, person: p2.person });
    expect(p2.said[0]).toContain(`Undo ${undoId} of write ${id} (void_invoice on stub) was approved. Sending it now.`);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain(`Write ${id} was undone by ${undoId}`);
    expect(w2.upstream.calls.filter((c) => c.tool === "void_invoice").map((c) => c.args)).toEqual([{ id: "inv_1" }]);
  });

  it("an agent that asks for the same undo again also sends an approved undo nobody was watching", async () => {
    const w = billing({}, { approve: true, redact: ["id"] });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const undoId = String(meta(await w.core.undo({ id }))["id"]);
    w.core.crash();
    const w2 = billing({}, { approve: true, redact: ["id"] }, { dir: w.dir, clock: w.clock });
    w.clock.t += 30_000;
    w2.core.store.approve(undoId, "terminal");
    const r = await w2.own("undo_write", { id });
    expect(text(r)).toContain(`Write ${id} was undone by ${undoId}`);
    expect(w2.upstream.count("void_invoice")).toBe(1);
  });

  it("approved, but the server is not connected: says so and keeps the approval", async () => {
    const w = billing({}, { approve: true });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const p = person();
    const running = w.core.undo({ id, anyScope: true, person: p.person });
    await until(() => p.said.length === 1);
    const undoId = w.core.store.list({ status: "pending" })[0]!.id;
    w.upstream.next("void_invoice", { fail: "not_sent" });
    w.core.store.approve(undoId, "terminal");
    const r = await running;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("was approved, but it could not be sent: the server is not connected.");
    expect(text(r)).toContain("Run the same undo command again to send it.");
    expect(text(r)).not.toMatch(AGENT_TOOLS);
    expect(w.core.store.get(undoId)?.status).toBe("approved");
  });

  it("no answer for a person names an agent tool", async () => {
    const w = makeWorld([policy("post"), policy("lost", { undo: { tool: "unlost", args: {} } }), policy("unlost"), policy("mail", { undo: false, stays: ["It was delivered."] })]);
    const p = person();
    const ask = (id: string, dryRun = false) => w.core.undo({ id, dryRun, anyScope: true, person: p.person });

    const missing = await ask("w_nothere1");
    expect(text(missing)).toContain(`Run "mcp-safewrite log --state ${w.dir}" to see the ids.`);

    const postId = String(meta(await w.call("post", { a: 1 }))["id"]);
    const none = await ask(postId);
    expect(text(none)).toContain("cannot be undone: no undo is declared for post.");
    expect(text(none)).toContain(`see "mcp-safewrite log --state ${w.dir}".`);

    const mailId = String(meta(await w.call("mail", { to: "a" }))["id"]);
    const no = await ask(mailId);
    expect(text(no)).toContain("the tool mail is declared as not undoable.");

    w.upstream.next("lost", { fail: "no_answer" });
    const lostId = String(meta(await w.call("lost", { a: 1 }))["id"]);
    const unknown = await ask(lostId);
    expect(text(unknown)).toContain(`run "mcp-safewrite resolve ${lostId} happened --state ${w.dir}" or "mcp-safewrite resolve ${lostId} not-happened --state ${w.dir}"`);

    w.core.store.resolve(lostId, "happened", "terminal");
    w.upstream.next("unlost", { isError: true });
    const failed = await ask(lostId);
    expect(text(failed)).toContain("Run the same undo command to try again.");
    w.upstream.next("unlost", { fail: "no_answer" });
    const lostUndo = await ask(lostId);
    expect(text(lostUndo)).toMatch(/A second undo is blocked until this is settled\. Check whether the undo happened, then run "mcp-safewrite resolve w_\w+ happened/);

    for (const r of [missing, none, no, unknown, failed, lostUndo]) {
      expect(r.isError).toBe(true);
      expect(text(r)).not.toMatch(AGENT_TOOLS);
    }
    expect(p.said).toHaveLength(0);
  });

  it("the agent's own undo answers are unchanged", async () => {
    const w = billing({}, { approve: true });
    const id = String(meta(await w.call("create_invoice", { order_id: "A" }))["id"]);
    const pending = await w.core.undo({ id });
    expect(text(pending)).toContain("Call approval_status with id");
    expect(text(await w.own("undo_write", { id: "w_nothere1" }))).toContain("Call recent_writes to see the ids.");
  });
});
