#!/usr/bin/env node
// Makes the pictures in the README from a real run: docs/img/demo.svg (a
// terminal card) and, when Chrome is installed, docs/img/approval-page.png (a
// screenshot of the local approval page). Every line of text in them comes from
// the running proxy. Run with: npm run build && node demo/render-assets.mjs

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist/cli/main.js");
const OUT = join(ROOT, "docs/img");
if (!existsSync(CLI)) {
  console.error("The proxy is not built. Run: npm run build");
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });

// A tidy fixed path, because the approval page shows where the config lives.
const dir = "/tmp/acme-shop";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const stub = (name) => ({
  command: process.execPath,
  args: [join(ROOT, "test/stubs", `${name}-server.mjs`)],
  env: { STUB_STATE: join(dir, `${name}.json`) },
});
const config = {
  state: join(dir, "state"),
  approval: { wait: "20s" },
  servers: {
    billing: { ...stub("payments"), tools: { create_invoice: { unique: ["order_id"], undo: { tool: "void_invoice", args: { id: "$result.id" } } } } },
    mail: { ...stub("email"), tools: { send_email: { approve: true, undo: false, stays: ["The email was delivered to $args.to."] } } },
  },
};
const configFile = join(dir, "safewrite.json");
writeFileSync(configFile, JSON.stringify(config, null, 2));

const textOf = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const argText = (a) => JSON.stringify(a).replace(/"([a-z_]+)":/g, "$1: ").replace(/,/g, ", ");
const writeId = (r) => /\bw_[A-Za-z0-9_-]{8}\b/.exec(textOf(r))?.[0];
/** The proxy's own note in an answer, without its prefix. */
const noteOf = (r) => {
  const t = textOf(r);
  const at = t.indexOf("[mcp-safewrite]");
  return at < 0 ? "" : t.slice(at + "[mcp-safewrite]".length).trim();
};
/** The upstream's own answer, on one line. */
const upstreamOf = (r) => {
  const t = textOf(r);
  const at = t.indexOf("[mcp-safewrite]");
  return (at < 0 ? t : t.slice(0, at)).trim().split("\n")[0] ?? "";
};

function admin(args) {
  return new Promise((res) => {
    const child = spawn(process.execPath, [CLI, ...args, "--state", config.state], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => res({ code, out }));
  });
}
async function waitPending() {
  for (let i = 0; i < 100; i++) {
    const p = await admin(["pending", "--json"]);
    try {
      const id = JSON.parse(p.out)[0]?.id;
      if (id) return id;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("No pending approval appeared.");
}

const steps = [];
const client = new Client({ name: "demo-agent", version: "1.0.0" });
let ui;
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "--config", configFile], stderr: "ignore" }));
  const call = (name, args) => client.callTool({ name, arguments: args }, { timeout: 30_000 });

  const order = { order_id: "O-1001", amount: 120, currency: "EUR" };
  const first = await call("create_invoice", order);
  steps.push({ title: "The agent creates an invoice", call: `create_invoice(${argText(order)})`, upstream: upstreamOf(first), note: noteOf(first), tone: "ok" });

  const again = await call("create_invoice", order);
  steps.push({ title: "It retries the same call", call: `create_invoice(${argText(order)})`, upstream: upstreamOf(again), note: noteOf(again), tone: "held" });

  const dry = { ...order, order_id: "O-1002", dry_run: true };
  const preview = await call("create_invoice", dry);
  steps.push({ title: "It previews another one", call: `create_invoice(${argText(dry)})`, upstream: "", note: noteOf(preview), tone: "held" });

  const mail = { to: "customer@example.test", subject: "Invoice O-1001", body: "Your invoice is attached." };
  const pending = call("send_email", mail);
  const id = await waitPending();
  const approved = await admin(["approve", id, "--force"]);
  if (approved.code !== 0) throw new Error(`approve failed: ${approved.out}`);
  const sent = await pending;
  steps.push({
    title: "An email waits for a person",
    call: `send_email(${argText({ to: mail.to, subject: mail.subject })})`,
    person: `# a person, in another terminal:  mcp-safewrite approve ${id}`,
    upstream: upstreamOf(sent),
    note: noteOf(sent),
    tone: "ok",
  });

  const undone = await call("undo_write", { id: writeId(first) });
  steps.push({ title: "\"Take that invoice back\"", call: `undo_write(${argText({ id: writeId(first) })})`, upstream: "", note: noteOf(undone), tone: "ok" });

  const refused = await call("undo_write", { id: writeId(sent) ?? id });
  const refusedText = noteOf(refused);
  const stays = refusedText.split("\n").find((l) => /delivered/.test(l)) ?? "";
  steps.push({
    title: "\"Take the email back too\"",
    call: `undo_write(${argText({ id: writeId(sent) ?? id })})`,
    upstream: "",
    note: `${refusedText.split("\n")[0]} What stays: ${stays.replace(/^- /, "")}`,
    tone: "refused",
  });

  writeFileSync(join(OUT, "demo.svg"), renderSvg(steps));
  console.log(`wrote docs/img/demo.svg (${steps.length} steps)`);

  // The approval page, with one call waiting and the log behind it.
  const chrome = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
  if (!chrome) {
    console.log("Chrome was not found. Skipped docs/img/approval-page.png.");
  } else {
    const waiting = call("send_email", { to: "customer@example.test", subject: "Payment reminder for invoice O-1001", body: "Your invoice is 14 days overdue." });
    waiting.catch(() => {});
    await waitPending();
    ui = spawn(process.execPath, [CLI, "ui", "--state", config.state, "--port", "4478"], { stdio: ["ignore", "pipe", "pipe"] });
    const url = await new Promise((res, rej) => {
      let out = "";
      const seen = (d) => {
        out += d;
        const m = /http:\/\/[^\s]+/.exec(out);
        if (m) res(m[0]);
      };
      ui.stdout.on("data", seen);
      ui.stderr.on("data", seen);
      setTimeout(() => rej(new Error("The page did not start.")), 8000);
    });
    const png = join(OUT, "approval-page.png");
    const shot = spawnSync(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2", "--window-size=1000,490", "--virtual-time-budget=5000", `--screenshot=${png}`, url], { stdio: "ignore", timeout: 30_000 });
    console.log(shot.status === 0 && existsSync(png) ? "wrote docs/img/approval-page.png" : "Chrome could not take the screenshot.");
  }
} catch (e) {
  console.error(`Failed: ${e?.message ?? e}`);
  process.exitCode = 1;
}
ui?.kill();
await client.close().catch(() => {});
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(process.exitCode ?? 0);

function renderSvg(steps) {
  const COLS = 92;
  const CH = 7.85;
  const LH = 19;
  const PAD = 22;
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
  /** Wraps on spaces to COLS, at most `max` lines. Ends on a whole sentence when it has to cut. */
  const wrap = (s, indent, max) => {
    const width = COLS - indent;
    const lines = [];
    let line = "";
    for (const word of s.replace(/\s+/g, " ").split(" ")) {
      if ((line + " " + word).trim().length > width) {
        lines.push(line);
        line = word;
      } else line = (line + " " + word).trim();
    }
    if (line) lines.push(line);
    if (lines.length <= max) return lines;
    const kept = lines.slice(0, max).join(" ");
    const end = kept.lastIndexOf(". ");
    return wrap(end > 40 ? kept.slice(0, end + 1) : cut(kept, width * max), indent, max);
  };
  const color = { ok: "#7ee787", held: "#e3b341", refused: "#ff7b72" };
  const rows = [];
  const add = (text, fill, opts = {}) => rows.push({ text, fill, ...opts });
  for (const [i, s] of steps.entries()) {
    if (i > 0) add("", "");
    add(`${i + 1}. ${s.title}`, "#8b949e");
    add(`> ${cut(s.call, COLS - 2)}`, "#e6edf3", { bold: true });
    if (s.person) add(`  ${s.person}`, "#79c0ff");
    if (s.upstream) add(`  ${cut(s.upstream, COLS - 2)}`, "#6e7681");
    for (const l of wrap(s.note, 2, 3)) add(`  ${l}`, color[s.tone]);
  }
  const width = Math.round(PAD * 2 + COLS * CH);
  const top = 46;
  const height = top + rows.length * LH + PAD;
  const text = rows
    .map((r, i) => (r.text === "" ? "" : `<text x="${PAD}" y="${top + i * LH + 13}" fill="${r.fill}"${r.bold ? ' font-weight="600"' : ""} xml:space="preserve">${esc(r.text)}</text>`))
    .filter(Boolean)
    .join("\n  ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="A real mcp-safewrite session: a retried write is answered from the log, a dry run sends nothing, an email waits for approval, one write is undone and one undo is refused.">
  <rect width="${width}" height="${height}" rx="10" fill="#0d1117"/>
  <rect width="${width}" height="32" rx="10" fill="#161b22"/>
  <rect y="22" width="${width}" height="10" fill="#161b22"/>
  <circle cx="20" cy="16" r="5.5" fill="#ff5f57"/><circle cx="38" cy="16" r="5.5" fill="#febc2e"/><circle cx="56" cy="16" r="5.5" fill="#28c840"/>
  <text x="${width / 2}" y="20.5" fill="#8b949e" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" text-anchor="middle">an agent, talking to two MCP servers through mcp-safewrite</text>
  <g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="13">
  ${text}
  </g>
</svg>
`;
}
