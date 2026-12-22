// Shared parts of the stub MCP servers used by the end to end tests.
//
// Plain JavaScript (ESM) so the proxy can start a stub with `node <file>.mjs`
// and no build step.
//
// Environment:
//   STUB_STATE    path of the JSON file that holds the stub's data (default: a file in the OS temp dir)
//   STUB_HITS     path of an append-only file, one JSON line per tools/call received
//   STUB_CONTROL  path of a JSON control file for fault injection, read on every call
//   STUB_DELAY_MS answer every tools/call after this many ms
//   STUB_FAULT    one fault mode applied to every write call (see below)
//   STUB_FAIL_FIRST  answer the first K tools/call of this process with isError
//   STUB_FAULT_TOOL  limit STUB_FAULT and STUB_FAIL_FIRST to one tool name
//
// Control file shape:
//   { "rules": [ { "tool": "create_invoice", "mode": "hang", "times": 1, "match": { "order_id": "O-1" }, "ms": 500 } ] }
// A rule applies to a call when `tool` (if set) equals the tool name and every
// `match` entry equals the argument of that name. `times` (if set) counts down
// and the rule stops applying at 0. The first applying rule wins.
//
// Fault modes:
//   delay      wait `ms`, then work normally
//   hang       do the write, then never answer (lost answer)
//   exit       do the write, then exit the process (connection dies mid-call)
//   is_error   answer with isError: true, write nothing
//   rpc_error  answer with a JSON-RPC error, write nothing
//   fail       same as is_error; use with `times` for "fail the first K calls"
//   exit_before  exit the process without writing
//   drop       write nothing and never answer (the call got lost before it did anything)

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { ProtocolError } from "@modelcontextprotocol/server";

// STUB_PIDS: when set, each stub process appends its pid, so a test can kill
// every stub it caused to start, even after the proxy that started them died.
if (process.env.STUB_PIDS) {
  try {
    mkdirSync(dirname(process.env.STUB_PIDS), { recursive: true });
    appendFileSync(process.env.STUB_PIDS, `${process.pid}\n`);
  } catch {
    // best effort
  }
}

export function stateFile(defaultName) {
  return process.env.STUB_STATE || join(tmpdir(), `mcp-safewrite-stub-${defaultName}-${process.pid}.json`);
}

export function loadState(file, initial) {
  if (!existsSync(file)) return structuredClone(initial);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return structuredClone(initial);
  }
}

export function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, file);
}

/** Read, change and write the state file in one synchronous step. */
export function mutate(file, initial, fn) {
  const state = loadState(file, initial);
  const out = fn(state);
  saveState(file, state);
  return out;
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(4).toString("hex")}`;
}

export function recordHit(tool, args, extra = {}) {
  const file = process.env.STUB_HITS;
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ t: Date.now(), pid: process.pid, tool, args, ...extra }) + "\n");
}

let processCalls = 0;

/** Finds the fault for this call, from the control file first, then from the environment. */
export function pickFault(tool, args) {
  processCalls++;
  const control = process.env.STUB_CONTROL;
  if (control && existsSync(control)) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(control, "utf8"));
    } catch {
      doc = null;
    }
    const rules = Array.isArray(doc?.rules) ? doc.rules : [];
    for (const rule of rules) {
      if (rule.tool && rule.tool !== tool) continue;
      if (rule.match && !Object.entries(rule.match).every(([k, v]) => JSON.stringify(args?.[k]) === JSON.stringify(v))) continue;
      if (typeof rule.times === "number") {
        if (rule.times <= 0) continue;
        rule.times -= 1;
        writeFileSync(control, JSON.stringify(doc, null, 2));
      }
      return { mode: rule.mode, ms: rule.ms ?? 0, message: rule.message };
    }
  }
  const onlyTool = process.env.STUB_FAULT_TOOL;
  if (onlyTool && onlyTool !== tool) return null;
  const failFirst = Number(process.env.STUB_FAIL_FIRST || 0);
  if (failFirst > 0 && processCalls <= failFirst) return { mode: "fail", ms: 0 };
  if (process.env.STUB_FAULT) return { mode: process.env.STUB_FAULT, ms: Number(process.env.STUB_DELAY_MS || 0) };
  if (process.env.STUB_DELAY_MS) return { mode: "delay", ms: Number(process.env.STUB_DELAY_MS) };
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function text(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}

export function errorResult(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Builds the `tools/list` and `tools/call` handlers for a low-level Server.
 * `tools` is a list of { name, description, inputSchema, annotations?, write: boolean, run(args) }.
 * `run` may throw a ToolError for an isError answer.
 */
export class ToolError extends Error {}

export function installTools(server, getTools, opts = {}) {
  server.setRequestHandler("tools/list", async () => ({
    tools: getTools().map((t) => {
      const out = { name: t.name, description: t.description, inputSchema: t.inputSchema };
      if (t.title) out.title = t.title;
      if (t.annotations) out.annotations = t.annotations;
      return out;
    }),
  }));

  server.setRequestHandler("tools/call", async (req) => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};
    const tool = getTools().find((t) => t.name === name);
    const fault = tool ? pickFault(name, args) : null;
    recordHit(name, args, fault ? { fault: fault.mode } : {});
    if (!tool) {
      throw new ProtocolError(-32602, `Unknown tool: ${name}`);
    }
    if (fault) {
      switch (fault.mode) {
        case "delay":
          await sleep(fault.ms);
          break;
        case "is_error":
        case "fail":
          return errorResult(fault.message || `${name} failed: upstream error (injected). Nothing was written.`);
        case "rpc_error":
          throw new ProtocolError(-32000, fault.message || `${name}: internal server error (injected)`);
        case "exit_before":
          process.exit(3);
          break;
        case "drop":
          await new Promise(() => {});
          break;
        case "hang":
        case "exit": {
          await runTool(tool, args);
          if (fault.mode === "exit") {
            process.exit(3);
          }
          await new Promise(() => {});
          break;
        }
        default:
          break;
      }
    }
    const result = await runTool(tool, args);
    if (opts.afterCall) await opts.afterCall(name, args);
    return result;
  });
}

async function runTool(tool, args) {
  try {
    const value = await tool.run(args);
    if (value && typeof value === "object" && Array.isArray(value.content)) return value;
    return text(value);
  } catch (e) {
    if (e instanceof ToolError) return errorResult(e.message);
    throw e;
  }
}

export function requireArgs(args, names) {
  for (const n of names) {
    if (args[n] === undefined || args[n] === null || args[n] === "") throw new ToolError(`Missing required argument: ${n}`);
  }
}
