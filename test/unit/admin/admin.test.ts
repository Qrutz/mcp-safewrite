import { describe, expect, it } from "vitest";
import { ADMIN_COMMANDS, AdminError, adminHelp, findWrite, formatLogList, parseAdminArgs, parseOutcome, runAdmin, type AdminIO } from "../../../src/cli/admin.js";
import { approvedWords } from "../../../src/cli/format.js";
import { FakeStore } from "./fake-store.js";

const NOW = 1_800_000_000_000;

function harness(store: FakeStore, io: Partial<AdminIO> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const base: Partial<AdminIO> = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    stdinIsTTY: true,
    stdoutIsTTY: false,
    columns: 120,
    readLine: async (q) => {
      asked.push(q);
      return "n";
    },
    openStore: () => store,
    logExists: () => true,
    now: () => NOW,
    ...io,
  };
  return {
    out,
    err,
    asked,
    run: (cmd: string, argv: string[]) => runAdmin(cmd, argv, base),
    text: () => out.join("\n"),
  };
}

describe("argument parsing", () => {
  it("reads flags and positionals", () => {
    const p = parseAdminArgs("reject", ["w_1", "--reason", "too big", "--state", "/tmp/x", "--force"]);
    expect(p.positionals).toEqual(["w_1"]);
    expect(p.values).toMatchObject({ reason: "too big", state: "/tmp/x", force: true });
  });

  it("refuses an unknown flag with exit code 2 and the usage", async () => {
    expect(() => parseAdminArgs("pending", ["--bogus"])).toThrow(AdminError);
    const h = harness(new FakeStore(() => NOW));
    expect(await h.run("pending", ["--bogus"])).toBe(2);
    expect(h.err.join("\n")).toMatch(/Usage: mcp-safewrite pending/);
  });

  it("does not offer approve --all", () => {
    expect(() => parseAdminArgs("approve", ["--all"])).toThrow(AdminError);
  });

  it("refuses an unknown command", async () => {
    const h = harness(new FakeStore(() => NOW));
    expect(await h.run("frobnicate", [])).toBe(2);
  });

  it("checks --limit and --status", async () => {
    const h = harness(new FakeStore(() => NOW));
    expect(await h.run("log", ["--limit", "ten"])).toBe(2);
    expect(await h.run("log", ["--status", "weird"])).toBe(2);
    expect(h.err.join("\n")).toMatch(/not a status/);
  });

  it("reads resolve outcomes", () => {
    expect(parseOutcome("happened")).toBe("happened");
    expect(parseOutcome("not-happened")).toBe("did_not_happen");
    expect(parseOutcome("did_not_happen")).toBe("did_not_happen");
    expect(parseOutcome("maybe")).toBeUndefined();
  });
});

describe("finding a write by id", () => {
  const s = new FakeStore(() => NOW);
  s.add({ id: "w_ab12cd34" });
  s.add({ id: "w_ab99zz00" });
  s.add({ id: "w_ff000000" });

  it("takes the full id", () => expect(findWrite(s, "w_ab12cd34").id).toBe("w_ab12cd34"));
  it("takes the id without w_", () => expect(findWrite(s, "ab12cd34").id).toBe("w_ab12cd34"));
  it("takes a unique prefix", () => {
    expect(findWrite(s, "ab12").id).toBe("w_ab12cd34");
    expect(findWrite(s, "w_ff").id).toBe("w_ff000000");
  });
  it("refuses an ambiguous prefix and names the matches", () => {
    expect(() => findWrite(s, "ab")).toThrow(/matches 2 writes .*w_ab12cd34.*Type more/);
  });
  it("refuses an unknown id", () => expect(() => findWrite(s, "zz")).toThrow(/No write has the id zz/));
});

describe("pending", () => {
  it("says nothing is waiting, after a sweep", async () => {
    const store = new FakeStore(() => NOW);
    const h = harness(store);
    expect(await h.run("pending", [])).toBe(0);
    expect(h.text()).toBe("Nothing is waiting.");
    expect(store.sweeps).toBe(1);
    expect(store.closed).toBe(true);
  });

  it("lists waiting calls with age, time left and one-line arguments", async () => {
    const store = new FakeStore(() => NOW - 120_000);
    store.pending("w_aaaa1111", { args: { order_id: "O-1001", note: "a\nb" } });
    store.add({ id: "w_bbbb2222", status: "ok" });
    const h = harness(store);
    expect(await h.run("pending", [])).toBe(0);
    const lines = h.out;
    expect(lines[0]).toMatch(/^ID\s+AGE\s+LEFT\s+SERVER\s+TOOL\s+ARGUMENTS$/);
    expect(lines[1]).toMatch(/^w_aaaa1111\s+2m ago\s+8m\s+billing\s+create_invoice\s+\{"order_id":"O-1001","note":"a\\nb"\}$/);
    expect(h.text()).not.toContain("w_bbbb2222");
  });

  it("does not list a call whose time ran out", async () => {
    const store = new FakeStore(() => NOW - 700_000);
    store.pending("w_old00000");
    const h = harness(store);
    await h.run("pending", []);
    expect(h.text()).toBe("Nothing is waiting.");
  });

  it("prints JSON with --json", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111");
    const h = harness(store);
    await h.run("pending", ["--json"]);
    expect(JSON.parse(h.text())).toHaveLength(1);
  });
});

describe("approve and reject", () => {
  it("refuse without a terminal and leave the row alone", async () => {
    for (const cmd of ["approve", "reject"]) {
      const store = new FakeStore(() => NOW);
      store.pending("w_aaaa1111");
      const h = harness(store, { stdinIsTTY: false });
      expect(await h.run(cmd, ["aaaa1111"])).toBe(1);
      expect(h.err.join("\n")).toMatch(/for a person.*Run it in a terminal, or pass --force if a person really is behind this script/);
      expect(store.get("w_aaaa1111")!.status).toBe("pending");
    }
  });

  it("--force works without a terminal and skips the question", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111");
    const h = harness(store, { stdinIsTTY: false });
    expect(await h.run("approve", ["aaaa", "--force"])).toBe(0);
    expect(h.asked).toEqual([]);
    const r = store.get("w_aaaa1111")!;
    expect(r.status).toBe("approved");
    expect(r.approval.decidedBy).toBe("terminal");
  });

  it("approve shows the call in full, asks, and does nothing on no", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111", { args: { order_id: "O-1001", amount: 4200 } });
    const h = harness(store);
    expect(await h.run("approve", ["w_aaaa1111"])).toBe(1);
    expect(h.asked).toEqual(["Approve? [y/N] "]);
    expect(h.text()).toContain('"amount": 4200');
    expect(h.text()).toContain("billing / create_invoice");
    expect(store.get("w_aaaa1111")!.status).toBe("pending");
  });

  it("approve writes the decision on yes, and --yes skips the question", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111");
    store.pending("w_bbbb2222");
    const h = harness(store, { readLine: async () => "y" });
    expect(await h.run("approve", ["aaaa"])).toBe(0);
    expect(store.get("w_aaaa1111")!.status).toBe("approved");
    const h2 = harness(store, { readLine: async () => { throw new Error("asked"); } });
    expect(await h2.run("approve", ["bbbb", "--yes"])).toBe(0);
    expect(store.get("w_bbbb2222")!.status).toBe("approved");
  });

  it("reject stores the reason without asking", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111");
    const h = harness(store);
    expect(await h.run("reject", ["aaaa", "--reason", "wrong customer"])).toBe(0);
    expect(h.asked).toEqual([]);
    const r = store.get("w_aaaa1111")!;
    expect(r.status).toBe("rejected");
    expect(r.approval.reason).toBe("wrong customer");
    expect(r.approval.decidedBy).toBe("terminal");
  });

  it("prints the store's refusal and exits 1 when already decided", async () => {
    const store = new FakeStore(() => NOW);
    store.add({ id: "w_aaaa1111", status: "ok" });
    const h = harness(store);
    expect(await h.run("approve", ["aaaa", "--yes"])).toBe(1);
    expect(h.err.join("\n")).toBe("w_aaaa1111 is ok, not waiting for approval.");
  });

  it("exits 1 on an unknown id", async () => {
    const h = harness(new FakeStore(() => NOW));
    expect(await h.run("reject", ["nope"])).toBe(1);
    expect(h.err.join("\n")).toMatch(/No write has the id nope/);
  });
});

describe("log", () => {
  function sample() {
    const store = new FakeStore(() => NOW);
    store.add({ id: "w_old00001", createdAt: NOW - 3_600_000, undoneBy: "w_undo0001", replays: 2 });
    store.add({ id: "w_undo0001", createdAt: NOW - 60_000, kind: "undo", undoes: "w_old00001", tool: "void_invoice" });
    store.add({ id: "w_fail0001", createdAt: NOW - 1000, status: "failed", server: "mail", tool: "send_email", args: { to: "x@example.com" } });
    return store;
  }

  it("lists newest first with aligned columns and marks", () => {
    const text = formatLogList(sample().list({ includeDryRuns: true }), NOW, 120);
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^ID\s+AGE\s+STATUS\s+SERVER\s+TOOL\s+ARGUMENTS$/);
    expect(lines[1]).toMatch(/^w_fail0001\s+just now\s+failed\s+mail\s+send_email\s+\{"to":"x@example.com"\}$/);
    expect(lines[2]).toMatch(/^w_undo0001\s+1m ago\s+ok\s+billing\s+void_invoice\s+.*undo of w_old00001$/);
    expect(lines[3]).toMatch(/undone by w_undo0001, replayed 2 times$/);
    // Columns line up.
    const at = lines.map((l) => l.indexOf("  ") + 2 + l.slice(l.indexOf("  ") + 2).search(/\S/));
    expect(new Set(at).size).toBe(1);
  });

  it("cuts long arguments and never prints raw control characters", () => {
    const store = new FakeStore(() => NOW);
    store.add({ id: "w_long0001", args: { text: "x".repeat(500) + "\u001b[31m" } });
    const text = formatLogList(store.list(), NOW, 100);
    expect(text).toContain("...");
    expect(text).not.toContain("\u001b");
    expect(text.split("\n")[1]!.length).toBeLessThanOrEqual(100);
  });

  it("filters by server and status", async () => {
    const h = harness(sample());
    await h.run("log", ["--server", "mail", "--status", "failed"]);
    expect(h.text()).toContain("w_fail0001");
    expect(h.text()).not.toContain("w_old00001");
  });

  it("shows one write in full", async () => {
    const store = sample();
    store.add({
      id: "w_key00001",
      key: "abc",
      keySource: "unique",
      keyLabel: 'order_id "O-1001"',
      holdsKey: true,
      detail: "It worked.",
      approval: { required: true, expiresAt: null, decidedAt: NOW - 5000, decision: "approved", decidedBy: "terminal", reason: null },
    });
    const h = harness(store);
    expect(await h.run("log", ["key0"])).toBe(0);
    const t = h.text();
    expect(t).toContain('order_id "O-1001", made from the tool\'s unique arguments');
    expect(t).toContain("approved by terminal");
    expect(t).toContain("It worked.");
    expect(t).toContain('"text": "done"');
  });

  it("says when the log is empty", async () => {
    const h = harness(new FakeStore(() => NOW));
    await h.run("log", []);
    expect(h.text()).toBe("The log is empty.");
  });

  it("uses bold and dim only when stdout is a terminal", async () => {
    const plainRun = harness(sample());
    await plainRun.run("log", []);
    expect(plainRun.text()).not.toContain("\u001b");
    const tty = harness(sample(), { stdoutIsTTY: true });
    await tty.run("log", []);
    expect(tty.text()).toContain("\u001b[2m");
    expect(tty.text()).not.toMatch(/\u001b\[3\d/);
  });
});

describe("resolve", () => {
  it("explains the choice, then resolves", async () => {
    const store = new FakeStore(() => NOW);
    store.add({ id: "w_lost0001", status: "unknown", holdsKey: true });
    const h = harness(store);
    expect(await h.run("resolve", ["lost", "not-happened"])).toBe(0);
    expect(h.text()).toMatch(/Marking it as not happened: .*key is freed/);
    expect(h.text()).toContain("w_lost0001 is now failed.");
    expect(store.get("w_lost0001")!.status).toBe("failed");
  });

  it("refuses a write that is not unknown, with the store's sentence", async () => {
    const store = new FakeStore(() => NOW);
    store.add({ id: "w_done0001", status: "ok" });
    const h = harness(store);
    expect(await h.run("resolve", ["done", "happened"])).toBe(1);
    expect(h.err.join("\n")).toBe("w_done0001 is ok, not unknown.");
  });

  it("refuses a bad outcome", async () => {
    const h = harness(new FakeStore(() => NOW));
    expect(await h.run("resolve", ["w_x", "perhaps"])).toBe(2);
  });
});

describe("what approve says about who sends the call", () => {
  it("a live proxy is watching: it sends within a moment", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111");
    store.watched.add("w_aaaa1111");
    const h = harness(store);
    expect(await h.run("approve", ["aaaa", "--yes"])).toBe(0);
    expect(h.out.at(-1)).toBe("Approved w_aaaa1111. The proxy that asked is running and sends the call within a moment.");
  });

  it("nothing is watching a call: says so, and what sends it", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_aaaa1111");
    const h = harness(store);
    expect(await h.run("approve", ["aaaa", "--yes"])).toBe(0);
    const said = h.out.at(-1)!;
    expect(said).toContain("Approved w_aaaa1111. No running proxy is watching this request, so nothing is sent yet.");
    expect(said).toContain('It is sent when the agent calls approval_status with id "w_aaaa1111" or makes the same call again.');
    expect(said).toContain("If nothing sends it within 10m, the approval expires.");
    expect(said).not.toContain("next time it checks");
  });

  it("nothing is watching an undo: the same undo command sends it", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_undo0001", { kind: "undo", undoes: "w_orig0001", tool: "void_invoice" });
    const h = harness(store);
    expect(await h.run("approve", ["w_undo0001", "--yes", "--state", "/tmp/sw state"])).toBe(0);
    const said = h.out.at(-1)!;
    expect(said).toContain("No running proxy is watching this request, so nothing is sent yet.");
    expect(said).toContain(`run the same "mcp-safewrite undo w_orig0001 --state '/tmp/sw state' ..." command again, or the agent calls undo_write with id "w_orig0001".`);
    expect(said).not.toContain("approval_status");
  });

  it("the page uses the same words", () => {
    const store = new FakeStore(() => NOW);
    const r = store.pending("w_aaaa1111");
    expect(approvedWords(r, true, NOW)).toContain("sends the call within a moment");
    expect(approvedWords({ ...r, kind: "undo", undoes: "w_x" }, true, NOW)).toContain("sends the undo within a moment");
  });
});

describe("release", () => {
  const held = (store: FakeStore) =>
    store.add({ id: "w_aaaa1111", status: "ok", tool: "send_report", key: "k1", keySource: "unique", keyLabel: 'week "W1"', holdsKey: true });

  it("refuses without a terminal and leaves the row alone", async () => {
    const store = new FakeStore(() => NOW);
    held(store);
    const h = harness(store, { stdinIsTTY: false });
    expect(await h.run("release", ["aaaa"])).toBe(1);
    expect(h.err.join("\n")).toMatch(/releasing a key is for a person.*Run it in a terminal, or pass --force/);
    expect(store.get("w_aaaa1111")!.holdsKey).toBe(true);
    expect(await h.run("release", ["aaaa", "--force"])).toBe(0);
    expect(store.get("w_aaaa1111")!.holdsKey).toBe(false);
  });

  it("shows the write, frees its key, and records who and when", async () => {
    const store = new FakeStore(() => NOW);
    held(store);
    const h = harness(store);
    expect(await h.run("release", ["w_aaaa1111"])).toBe(0);
    expect(h.text()).toContain("billing / send_report");
    expect(h.out.at(-1)).toBe('Released w_aaaa1111. It no longer holds the key week "W1". The write stays in the log as done. send_report can run again for week "W1".');
    const r = store.get("w_aaaa1111")!;
    expect(r).toMatchObject({ status: "ok", holdsKey: false });
    expect(r.detail).toContain("Key released by terminal at 2027-01-15T08:00:00.000Z");
  });

  it("prints the store's refusal, with --state on the command it names, and exits 1", async () => {
    const store = new FakeStore(() => NOW);
    store.pending("w_pppp1111");
    store.add({ id: "w_free0001", status: "ok" });
    const h = harness(store);
    expect(await h.run("release", ["w_pppp1111", "--state", "/tmp/sw"])).toBe(1);
    expect(h.err.at(-1)).toBe("Write w_pppp1111 waits for approval. Run: mcp-safewrite reject w_pppp1111 --state /tmp/sw. Nothing was changed.");
    expect(await h.run("release", ["w_free0001"])).toBe(1);
    expect(h.err.at(-1)).toContain("holds no key");
  });

  it("needs exactly one id", async () => {
    const h = harness(new FakeStore(() => NOW));
    expect(await h.run("release", [])).toBe(2);
    expect(h.err.join("\n")).toMatch(/Usage: mcp-safewrite release <id> \[--state DIR\] \[--force\]/);
  });
});

describe("--help on each admin command", () => {
  it("prints the usage, what it does and every flag, and touches nothing", async () => {
    for (const cmd of ADMIN_COMMANDS) {
      const h = harness(new FakeStore(() => NOW), {
        stdinIsTTY: false,
        openStore: () => {
          throw new Error("opened the store");
        },
      });
      expect(await h.run(cmd, ["--help"])).toBe(0);
      expect(h.text()).toContain(`Usage: mcp-safewrite ${cmd}`);
      expect(h.text()).toContain("--state DIR");
      expect(h.err).toEqual([]);
    }
    expect(adminHelp("approve")).toMatch(/--yes[\s\S]*--force[\s\S]*approve is for a person: it refuses to run without a terminal\. --force lets a script that a person started run it\./);
    expect(adminHelp("reject")).toMatch(/--reason TEXT[\s\S]*--force/);
    expect(adminHelp("release")).toMatch(/Frees the key of one finished write[\s\S]*--force/);
    expect(adminHelp("ui")).toContain("--port N");
    expect(adminHelp("log")).toMatch(/--limit[\s\S]*--server[\s\S]*--tool[\s\S]*--status[\s\S]*--json/);
    expect(adminHelp("pending")).toContain("--json");
  });
});

describe("a state directory with no log", () => {
  const none = (io: Partial<AdminIO> = {}) =>
    harness(new FakeStore(() => NOW), {
      logExists: () => false,
      openStore: () => {
        throw new Error("opened the store");
      },
      ...io,
    });

  it("log and pending say so, exit 0, and do not open or create anything", async () => {
    for (const cmd of ["log", "pending"]) {
      const h = none();
      expect(await h.run(cmd, ["--state", "/tmp/not-there"])).toBe(0);
      expect(h.out).toEqual(["No log at /tmp/not-there yet."]);
    }
  });

  it("with --json the output is still JSON, and the sentence goes to stderr", async () => {
    const h = none();
    expect(await h.run("pending", ["--json", "--state", "/tmp/not-there"])).toBe(0);
    expect(h.out).toEqual(["[]"]);
    expect(h.err).toEqual(["No log at /tmp/not-there yet."]);
  });

  it("a command that needs a write says there is none and exits 1", async () => {
    for (const [cmd, argv] of [
      ["approve", ["w_x", "--yes"]],
      ["reject", ["w_x"]],
      ["release", ["w_x"]],
      ["resolve", ["w_x", "happened"]],
    ] as const) {
      const h = none();
      expect(await h.run(cmd, [...argv, "--state", "/tmp/not-there"])).toBe(1);
      expect(h.err.join("\n")).toContain("No log at /tmp/not-there yet");
    }
  });
});
