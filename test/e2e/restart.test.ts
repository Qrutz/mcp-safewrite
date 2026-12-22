// Kill the proxy hard (SIGKILL) at the worst moments, start a new one on the
// same state dir, and check that the state is honest and nothing is sent twice.
//
// A running row of a dead proxy becomes unknown once that proxy has missed its
// heartbeat for DEFAULTS.instanceDeadMs (10 s), so these tests take a while.
import { afterEach, expect, it } from "vitest";
import { Sandbox, sleep, textOf, waitFor, writeIdOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsConfig, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

const SLOW = 90_000;
const asResult = (e: unknown) => ({ isError: true, content: [{ type: "text", text: String(e) }] });

describeE2E("restart", () => {
  it(
    "killed mid-call: the new proxy marks the row unknown and does not send the retry",
    async () => {
      sb = Sandbox.create("restart-call");
      const config = paymentsConfig(sb);
      const p1 = await sb.start({ config, name: "before" });
      sb.setFaults([{ tool: "create_invoice", mode: "hang", times: 1 }]);
      const inflight = p1.call("create_invoice", invoiceArgs("O-10001")).catch(asResult);
      await waitFor(() => sb.hitCount("create_invoice") === 1, "the call to reach the upstream");
      await p1.kill();
      await inflight;

      const p2 = await sb.start({ config, name: "after" });
      const retry = await p2.call("create_invoice", invoiceArgs("O-10001")).catch(asResult);
      expect(retry.isError).toBe(true);
      expect(sb.hitCount("create_invoice")).toBe(1);
      const rows = await sb.log(["--tool", "create_invoice"]);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("unknown");
      expect(rows[0].holdsKey).toBe(true);
      expect(textOf(retry)).toContain(rows[0].id);

      // Settled by a person, then the retry is a replay and still not sent.
      expect((await sb.resolveWrite(rows[0].id, "happened")).code).toBe(0);
      const again = await p2.call("create_invoice", invoiceArgs("O-10001"));
      expect(again.isError).toBeFalsy();
      expect(sb.hitCount("create_invoice")).toBe(1);
    },
    SLOW,
  );

  it(
    "killed mid-approval, before the decision: the request survives and is decided after the restart",
    async () => {
      sb = Sandbox.create("restart-pending");
      const config = paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { approve: true } }), top: { approval: { wait: "30s", timeout: "60s" } } });
      const p1 = await sb.start({ config, name: "before" });
      const waiting = p1.call("create_invoice", invoiceArgs("O-10101")).catch(asResult);
      const row = await waitFor(async () => (await sb.log(["--status", "pending"]))[0], "a pending row", 15_000, 150);
      await p1.kill();
      await waiting;
      expect(await sb.status(row.id)).toBe("pending");

      const p2 = await sb.start({ config, name: "after" });
      const reject = await sb.reject(row.id, "changed my mind");
      expect(reject.code, reject.stderr).toBe(0);
      const status = await p2.call("approval_status", { id: row.id });
      expect(textOf(status)).toContain("changed my mind");
      expect(sb.hits()).toHaveLength(0);
      expect(await sb.status(row.id)).toBe("rejected");
    },
    SLOW,
  );

  it(
    "approved while no proxy runs: approval_status as the first call after the restart sends it",
    async () => {
      sb = Sandbox.create("restart-approved-first");
      const config = paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { approve: true } }), top: { approval: { wait: "30s", timeout: "60s" } } });
      const p1 = await sb.start({ config, name: "before" });
      const waiting = p1.call("create_invoice", invoiceArgs("O-10211")).catch(asResult);
      const row = await waitFor(async () => (await sb.log(["--status", "pending"]))[0], "a pending row", 15_000, 150);
      await p1.kill();
      await waiting;
      expect((await sb.approve(row.id)).code).toBe(0);

      // The agent's first call in its new session, with no tools/list before it.
      const p2 = await sb.start({ config, name: "after" });
      const status = await p2.call("approval_status", { id: row.id });
      expect(status.isError, textOf(status)).toBeFalsy();
      expect(textOf(status)).toContain("O-10211");
      expect(sb.hitCount("create_invoice")).toBe(1);
      expect(await sb.status(row.id)).toBe("ok");
    },
    SLOW,
  );

  it(
    "killed mid-approval, approved while no proxy runs: sent once after the restart, even with two proxies asking",
    async () => {
      sb = Sandbox.create("restart-approved");
      const config = paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { approve: true } }), top: { approval: { wait: "30s", timeout: "60s" } } });
      const p1 = await sb.start({ config, name: "before" });
      const waiting = p1.call("create_invoice", invoiceArgs("O-10201")).catch(asResult);
      const row = await waitFor(async () => (await sb.log(["--status", "pending"]))[0], "a pending row", 15_000, 150);
      await p1.kill();
      await waiting;

      // Approved after the proxy died and before any proxy could send it.
      const ok = await sb.approve(row.id);
      expect(ok.code, ok.stderr).toBe(0);
      expect(await sb.status(row.id)).toBe("approved");
      await sleep(300);
      expect(sb.hits()).toHaveLength(0);

      // Started one after the other (two at once on a fresh state dir is its own
      // test), and both connected upstream before the agent asks.
      const p2 = await sb.start({ config, name: "after-a" });
      const p3 = await sb.start({ config, name: "after-b" });
      await Promise.all([p2.ready("create_invoice"), p3.ready("create_invoice")]);
      sb.setFaults([{ tool: "create_invoice", mode: "delay", ms: 800 }]);
      const [a, b] = await Promise.all([p2.call("approval_status", { id: row.id }), p3.call("approval_status", { id: row.id })]);
      await waitFor(async () => (await sb.status(row.id)) === "ok", "the approved row to be ok", 20_000, 200);
      expect(sb.hitCount("create_invoice")).toBe(1);
      expect([textOf(a), textOf(b)].some((t) => t.includes("O-10201"))).toBe(true);

      // The same call again is a replay.
      const again = await p2.call("create_invoice", invoiceArgs("O-10201"));
      expect(again.isError).toBeFalsy();
      expect(sb.hitCount("create_invoice")).toBe(1);
    },
    SLOW,
  );

  it(
    "approved, then killed before the send went out: the restart sends it once",
    async () => {
      sb = Sandbox.create("restart-before-send");
      const config = paymentsConfig(sb, { tools: paymentsTools({ create_invoice: { approve: true } }), top: { approval: { wait: "1s", timeout: "60s" } } });
      const p1 = await sb.start({ config, name: "before" });
      const r = await p1.call("create_invoice", invoiceArgs("O-10251"));
      expect(textOf(r)).toContain("approval_status");
      const row = await waitFor(async () => (await sb.log(["--status", "pending"]))[0], "a pending row", 15_000, 150);
      // Kill first, approve second: the approval lands while no proxy can send it.
      await p1.kill();
      await sb.approve(row.id);
      const p2 = await sb.start({ config, name: "after" });
      // The same call (not approval_status) also sends an approved request.
      const same = await p2.call("create_invoice", invoiceArgs("O-10251"));
      expect(same.isError).toBeFalsy();
      await waitFor(() => sb.hitCount("create_invoice") === 1, "one send");
      await sleep(500);
      expect(sb.hitCount("create_invoice")).toBe(1);
      expect(Object.keys(sb.data().invoices)).toHaveLength(1);
    },
    SLOW,
  );

  it(
    "killed mid-undo: the undo is unknown, a second undo is refused and the inverse is not sent again",
    async () => {
      sb = Sandbox.create("restart-undo");
      const config = paymentsConfig(sb);
      const p1 = await sb.start({ config, name: "before" });
      const created = await p1.call("create_invoice", invoiceArgs("O-10301"));
      const id = writeIdOf(created)!;
      sb.setFaults([{ tool: "void_invoice", mode: "hang", times: 1 }]);
      const undoing = p1.call("undo_write", { id }).catch(asResult);
      await waitFor(() => sb.hitCount("void_invoice") === 1, "the inverse to reach the upstream");
      await p1.kill();
      await undoing;

      const p2 = await sb.start({ config, name: "after" });
      const second = await p2.call("undo_write", { id }).catch(asResult);
      expect(second.isError).toBe(true);
      expect(sb.hitCount("void_invoice")).toBe(1);
      const undoRow = await waitFor(
        async () => (await sb.log(["--status", "unknown"])).find((r) => r.kind === "undo" && r.undoes === id),
        "the undo row to be unknown",
        20_000,
        200,
      );
      expect((await sb.record(id)).status).toBe("ok");

      // The person says the undo happened: the original is undone, a new undo is refused.
      expect((await sb.resolveWrite(undoRow.id, "happened")).code).toBe(0);
      expect((await sb.record(id)).undoneBy).toBe(undoRow.id);
      const third = await p2.call("undo_write", { id });
      expect(third.isError).toBe(true);
      expect(sb.hitCount("void_invoice")).toBe(1);
    },
    SLOW,
  );
});
