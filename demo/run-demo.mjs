#!/usr/bin/env node
// A short scripted agent session through the real proxy. Run with `npm run demo`.
//
// It starts the built proxy (dist/cli/main.js) in front of two local stub
// servers (a payments API and an email API, test/stubs/), calls tools as an
// agent would, and prints each call and the proxy's real answer, trimmed to
// fit a terminal. Nothing is sent anywhere: the stubs write to a temp dir,
// which is deleted at the end.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist/cli/main.js");
const WIDTH = Math.min(process.stdout.columns || 100, 110);
const plain = !process.stdout.isTTY || process.env.NO_COLOR;
const dim = (s) => (plain ? s : `\x1b[2m${s}\x1b[0m`);
const bold = (s) => (plain ? s : `\x1b[1m${s}\x1b[0m`);

if (!existsSync(CLI)) {
  console.error("The proxy is not built. Run: npm run build");
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), "mcp-safewrite-demo-"));
const stub = (name) => ({
  command: process.execPath,
  args: [join(ROOT, "test/stubs", `${name}-server.mjs`)],
  env: { STUB_STATE: join(dir, `${name}.json`) },
});
const config = {
  state: join(dir, "state"),
  approval: { wait: "15s" },
  servers: {
    billing: { ...stub("payments"), tools: { create_invoice: { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } } } } },
    mail: { ...stub("email"), tools: { send_email: { approve: true, undo: false, stays: ["The email was delivered to $args.to."] } } },
  },
};
const configFile = join(dir, "safewrite.json");
writeFileSync(configFile, JSON.stringify(config, null, 2));

const fit = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 3))}...` : s);
const trim = (s) => (s.length > WIDTH - 4 ? `${s.slice(0, WIDTH - 7)}...` : s);
function show(text, maxLines = 3) {
  const lines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  for (const l of lines.slice(0, maxLines)) console.log(`  ${trim(l)}`);
  if (lines.length > maxLines) console.log(dim(`  (${lines.length - maxLines} more lines)`));
}
const textOf = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const argText = (a) => JSON.stringify(a).replace(/"([a-z_]+)":/g, "$1: ");

let client;
let failed = false;
const timer = setTimeout(() => {
  console.error("The demo took longer than 20 seconds. Stopping.");
  failed = true;
  cleanup().finally(() => process.exit(1));
}, 20_000);

async function cleanup() {
  clearTimeout(timer);
  await client?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}

async function call(label, tool, args, maxLines) {
  console.log(`${bold(">")} ${dim(label)} ${tool}(${fit(argText(args), WIDTH - tool.length - label.length - 6)})`);
  const r = await client.callTool({ name: tool, arguments: args }, { timeout: 30_000 });
  show(textOf(r), maxLines);
  return r;
}

function admin(args) {
  return new Promise((res) => {
    const child = spawn(process.execPath, [CLI, ...args, "--state", config.state], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => res({ code, out }));
  });
}

const writeId = (r) => /\bw_[A-Za-z0-9_-]{8}\b/.exec(textOf(r))?.[0];

try {
  console.log(bold("mcp-safewrite demo") + dim(`  (proxy: node dist/cli/main.js --config ${configFile.replace(tmpdir(), "$TMPDIR")})`));
  console.log(dim('config: billing.create_invoice: unique ["order_id"], undo void_invoice; mail.send_email: approve, no undo'));
  client = new Client({ name: "demo-agent", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "--config", configFile], stderr: "ignore" }));

  const order = { order_id: "O-1001", amount: 120, currency: "EUR" };
  const first = await call("1. create an invoice", "create_invoice", order, 2);
  await call("2. same call again (a retry)", "create_invoice", order, 2);
  await call("3. dry run of another order", "create_invoice", { ...order, order_id: "O-1002", dry_run: true }, 4);

  const mail = { to: "customer@example.test", subject: "Invoice O-1001", body: "Your invoice is attached." };
  const label4 = "4. send an email (needs approval)";
  console.log(`${bold(">")} ${dim(label4)} send_email(${fit(argText(mail), WIDTH - label4.length - 16)})`);
  const pending = client.callTool({ name: "send_email", arguments: mail }, { timeout: 30_000 });
  let id;
  for (let i = 0; i < 100 && !id; i++) {
    const p = await admin(["pending", "--json"]);
    try {
      const rows = JSON.parse(p.out);
      id = (Array.isArray(rows) ? rows : rows.pending ?? [])[0]?.id;
    } catch {
      // not ready yet
    }
    if (!id) await new Promise((r) => setTimeout(r, 100));
  }
  if (!id) throw new Error("No pending approval appeared.");
  console.log(dim(`  [a person, in another terminal] mcp-safewrite approve ${id}`));
  const approved = await admin(["approve", id, "--force"]);
  if (approved.code !== 0) throw new Error(`approve failed: ${approved.out}`);
  show(approved.out.split("\n").filter((l) => /^Approved/.test(l)).join("\n") || approved.out, 1);
  const sent = await pending;
  show(textOf(sent), 2);

  await call("5. undo the invoice", "undo_write", { id: writeId(first) }, 2);
  await call("6. undo the email", "undo_write", { id: writeId(sent) ?? id }, 6);
  await call("7. what happened", "recent_writes", {}, 8);
} catch (e) {
  failed = true;
  console.error(`Demo failed: ${e?.message ?? e}`);
}
await cleanup();
process.exit(failed ? 1 : 0);
