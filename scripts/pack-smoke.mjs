#!/usr/bin/env node
// Packs the package, installs the tarball into an empty temp project, and runs
// the installed bin in front of a stub server. Checks the four features in the
// smallest way: replay, dry run, undo refusal, approval timeout.
//
// Needs the network for `npm install` of the dependencies (a read-only install).
// Exits non-zero with one clear line on any failure. Run with `npm run smoke`.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const tmp = mkdtempSync(join(tmpdir(), "mcp-safewrite-smoke-"));
let client;

function fail(line) {
  console.error(`pack-smoke: FAIL: ${line}`);
  client?.close().catch(() => {});
  if (!process.env.SMOKE_KEEP) rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}

async function finish(code) {
  await client?.close().catch(() => {});
  if (!process.env.SMOKE_KEEP) rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}

function check(ok, line) {
  if (!ok) fail(line);
  console.log(`pack-smoke: ok: ${line}`);
}

const textOf = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  if (!existsSync(join(ROOT, "dist/cli/main.js"))) {
    console.log("pack-smoke: building");
    execFileSync(npm, ["run", "build"], { cwd: ROOT, stdio: "inherit" });
  }

  // 1. Pack.
  const packDir = join(tmp, "pack");
  mkdirSync(packDir);
  execFileSync(npm, ["pack", "--pack-destination", packDir, "--silent"], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
  const tarball = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
  if (!tarball) fail("npm pack made no tarball");
  console.log(`pack-smoke: packed ${tarball}`);

  // 2. Install into an empty project.
  const project = join(tmp, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "smoke-project", version: "1.0.0", private: true, type: "module" }));
  execFileSync(npm, ["install", join(packDir, tarball), "--no-audit", "--no-fund", "--loglevel", "error"], { cwd: project, stdio: "inherit" });
  const bin = join(project, "node_modules/.bin", process.platform === "win32" ? "mcp-safewrite.cmd" : "mcp-safewrite");
  check(existsSync(bin), "the installed bin exists at node_modules/.bin/mcp-safewrite");
  const installed = JSON.parse(readFileSync(join(project, "node_modules/mcp-safewrite/package.json"), "utf8"));
  check(installed.license === "Apache-2.0", `installed mcp-safewrite ${installed.version}, license ${installed.license}`);

  // 3. Copy the stubs into the project. They resolve the MCP SDK from the installed dependencies.
  const stubs = join(project, "stubs");
  cpSync(join(ROOT, "test/stubs"), stubs, { recursive: true });

  const help = execFileSync(bin, ["--help"], { cwd: project, encoding: "utf8" });
  check(/mcp-safewrite/.test(help), "mcp-safewrite --help prints usage");

  // 4. Run the installed bin in front of the stubs.
  const hits = join(tmp, "hits");
  const stub = (name) => ({ command: process.execPath, args: [join(stubs, `${name}-server.mjs`)], env: { STUB_STATE: join(tmp, `${name}.json`), STUB_HITS: hits } });
  const config = {
    state: join(tmp, "state"),
    approval: { wait: "1s", timeout: "2s" },
    servers: {
      billing: { ...stub("payments"), tools: { create_invoice: { unique: ["order_id"] }, create_charge: { approve: true } } },
      mail: { ...stub("email"), tools: { send_email: { undo: false, stays: ["The email was delivered to $args.to."] } } },
    },
  };
  const configFile = join(tmp, "safewrite.json");
  writeFileSync(configFile, JSON.stringify(config));
  const countHits = (tool) => (existsSync(hits) ? readFileSync(hits, "utf8").split("\n").filter((l) => l && JSON.parse(l).tool === tool).length : 0);

  client = new Client({ name: "pack-smoke", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: bin, args: ["--config", configFile], cwd: project, stderr: "inherit" }), { timeout: 30_000 });
  const call = (name, args) => client.callTool({ name, arguments: args }, { timeout: 30_000 });

  // Replay.
  const order = { order_id: "S-1", amount: 10, currency: "EUR" };
  const a = await call("create_invoice", order);
  const b = await call("create_invoice", order);
  check(!a.isError && !b.isError && countHits("create_invoice") === 1 && /Nothing was sent: this is the stored result/.test(textOf(b)), "replay: the same order twice reached the upstream once");

  // Dry run.
  const d = await call("create_invoice", { ...order, order_id: "S-2", dry_run: true });
  check(!d.isError && countHits("create_invoice") === 1, "dry run: nothing was sent");

  // Undo refusal.
  const sent = await call("send_email", { to: "smoke@example.test", subject: "s", body: "b" });
  const id = /\bw_[A-Za-z0-9_-]{8}\b/.exec(textOf(sent))?.[0];
  check(Boolean(id), "send_email answered with a write id");
  const undo = await call("undo_write", { id });
  check(undo.isError === true && /smoke@example\.test/.test(textOf(undo)), "undo refusal: undo of send_email was refused and says what stays");

  // Approval timeout.
  const charge = await call("create_charge", { amount: 5, currency: "EUR", customer: "cus_1" });
  const chargeId = /\bw_[A-Za-z0-9_-]{8}\b/.exec(textOf(charge))?.[0];
  check(Boolean(chargeId) && /approval_status/.test(textOf(charge)), "approval: the charge waits for a person");
  await sleep(2500);
  const status = await call("approval_status", { id: chargeId });
  check(/expired/i.test(textOf(status)) && countHits("create_charge") === 0, "approval timeout: the request expired and nothing was sent");

  console.log("pack-smoke: all checks passed");
  await finish(0);
} catch (e) {
  fail(e?.message ?? String(e));
}
