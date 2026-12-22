/**
 * Adversarial: does a secret argument reach disk. Every test writes through the real
 * pipeline, then reads the raw bytes of every file in the state dir.
 * Tests marked HOLE fail today.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { storeArgs } from "../../src/core/redact.js";
import { FakeUpstream, makeWorld, meta, ok, policy, type World } from "../unit/core/helpers.js";

/** Everything on disk, WAL included. */
function disk(w: World): string {
  w.core.store.db.exec("PRAGMA wal_checkpoint(FULL)");
  return readdirSync(w.dir)
    .map((f) => readFileSync(join(w.dir, f)).toString("latin1"))
    .join("\n");
}

/** A Luhn-valid number of `len` digits that starts with `prefix`. */
function card(prefix: string, len: number): string {
  let body = prefix;
  while (body.length < len - 1) body += String((body.length * 7) % 10);
  for (let d = 0; d < 10; d++) {
    const digits = body + d;
    let sum = 0;
    let alt = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let x = digits.charCodeAt(i) - 48;
      if (alt) {
        x *= 2;
        if (x > 9) x -= 9;
      }
      sum += x;
      alt = !alt;
    }
    if (sum % 10 === 0) return digits;
  }
  throw new Error("no check digit");
}

describe("secrets on disk", () => {
  // HOLE R1 (high). `redact: ["customer_ref"]` hides the argument in the stored arguments,
  // but the same value is written in clear to the key_label column when the field is also
  // in `unique`. deriveKey() checks the label with the built-in names only and never sees
  // the tool's own redact list. The label is also shown on the approval page and in the CLI.
  it("HOLE R1: a field in the tool's redact list does not leak through the key label", async () => {
    const w = makeWorld([policy("charge", { unique: ["customer_ref"], redact: ["customer_ref"] })]);
    await w.call("charge", { customer_ref: "REF-PRIVATE-88213", amount: 5 });
    const row = w.core.store.list({})[0]!;
    expect(JSON.stringify(row.args)).not.toContain("REF-PRIVATE-88213");
    expect(row.keyLabel ?? "").not.toContain("REF-PRIVATE-88213");
    expect(disk(w)).not.toContain("REF-PRIVATE-88213");
  });

  // HOLE R2 (medium). A secret that is a JSON number is kept: the name rule for password,
  // secret, token, otp only hides strings and objects ("a number such as max_tokens stays").
  it("HOLE R2: a numeric password, otp or secret is not written to disk", async () => {
    const w = makeWorld([policy("login")]);
    await w.call("login", { user: "ann", password: 83910274, otp: 492817, secret: 7741209 });
    const d = disk(w);
    expect(d).not.toContain("83910274");
    expect(d).not.toContain("492817");
    expect(d).not.toContain("7741209");
  });

  // HOLE R3 (medium). Card numbers: only 15 or 16 digits in a row are matched. A card sent
  // as a JSON number, and 13 or 19 digit cards, reach disk whole.
  it("HOLE R3: card numbers as a JSON number or with 19 digits are not written to disk", async () => {
    const w = makeWorld([policy("pay")]);
    const asNumber = Number(card("4", 16));
    const long = card("62", 19);
    await w.call("pay", { cc: asNumber, memo: `card ${long} on file` });
    const d = disk(w);
    expect(d).not.toContain(String(asNumber));
    expect(d).not.toContain(long);
  });

  // HOLE R4 (medium). A result whose text is prose followed by JSON ("Created user: {...}")
  // is not parsed, so secret key names inside it are not seen. Same for key=value text.
  it("HOLE R4: a password inside a text result that is not pure JSON is not written to disk", async () => {
    const up = new FakeUpstream();
    const w = makeWorld([policy("create_user")], { upstream: up });
    up.on("create_user", () => ok('Created user: {"id": 7, "password": "Temp-hunter2-xyz"}\nlogin with password=Zx81-plain-pass'));
    await w.call("create_user", { name: "ann" });
    const d = disk(w);
    expect(d).not.toContain("Temp-hunter2-xyz");
    expect(d).not.toContain("Zx81-plain-pass");
  });

  // HOLE R5 (low). An argument named __proto__ is silently dropped from the stored copy
  // (walk() assigns out["__proto__"], which sets the prototype). The stored arguments are
  // then marked exact, so the approval page and the log show a call without an argument
  // that is sent upstream.
  it("HOLE R5: an argument named __proto__ is shown to the approver or the copy is marked inexact", () => {
    const args = JSON.parse('{"to": "ann", "__proto__": {"amount": 1000000}}') as Record<string, unknown>;
    const stored = storeArgs(args);
    const shown = JSON.stringify(stored.value).includes("1000000");
    expect(shown || stored.exact === false).toBe(true);
  });

  it("pin: the usual secret shapes never reach disk, in arguments, results, prior values, undo rows, pending rows or details", async () => {
    const up = new FakeUpstream();
    const SECRETS = ["hunter2-PW-aaa", "sk_live_abcdefgh12345678", "ghp_abcdefghijklmnopqrstuvwx12", "nested-PW-bbb", "result-TOKEN-ccc", "prior-PW-ddd", "undo-KEY-eee", "pending-PW-fff", "Bearer-zzz999888777", card("4", 16)];
    const w = makeWorld(
      [
        policy("a"),
        policy("set", { dedupeWindowMs: 0, undo: { restore: { read: { tool: "get", args: {} }, write: { tool: "set", args: { v: "$prior" } } } } }),
        policy("get", { kind: "read" }),
        policy("mk", { undo: { tool: "rm", args: { api_key: "undo-KEY-eee", n: "$args.n" } } }),
        policy("rm"),
        policy("ask", { approve: true }),
        policy("boom"),
      ],
      { upstream: up, core: { approvalWaitMs: 10 } },
    );
    up.on("a", () => ({ content: [{ type: "text", text: JSON.stringify({ access_token: "result-TOKEN-ccc" }) }], structuredContent: { session: { token: "result-TOKEN-ccc" } } }));
    up.on("get", () => ok({ v: 1, password: "prior-PW-ddd" }));
    await w.call("a", {
      password: SECRETS[0],
      note: `key ${SECRETS[1]} and ${SECRETS[2]}`,
      blob: JSON.stringify({ deep: { passWord: SECRETS[3] } }),
      header: "Authorization: Bearer Bearer-zzz999888777",
      card: `${SECRETS[9]!.slice(0, 4)} ${SECRETS[9]!.slice(4, 8)} ${SECRETS[9]!.slice(8, 12)} ${SECRETS[9]!.slice(12)}`,
      idempotency_key: "sk_live_abcdefgh12345678",
    });
    await w.call("set", { v: 2 });
    const made = await w.call("mk", { n: 1 });
    await w.own("undo_write", { id: String(meta(made)["id"]) });
    await w.call("ask", { n: 1, client_secret: "pending-PW-fff" });
    const d = disk(w);
    for (const s of SECRETS) expect(d.includes(s), s).toBe(false);
    expect(d).not.toContain(SECRETS[9]!);
  });

  it("pin: the state file is 0600", () => {
    const w = makeWorld([policy("a")]);
    for (const f of readdirSync(w.dir)) expect((statSync(join(w.dir, f)).mode & 0o077).toString(8), f).toBe("0");
  });
});
