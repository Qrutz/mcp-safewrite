#!/usr/bin/env node
// A stub MCP server over stdio that behaves like a payments and invoicing API.
// Test use only. State lives in the JSON file named by STUB_STATE. Every
// tools/call is appended to STUB_HITS. Faults are set per call through
// STUB_CONTROL or the STUB_* variables, see lib/stub-kit.mjs.

import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { installTools } from "./lib/stub-kit.mjs";
import { paymentsTools } from "./lib/payments-tools.mjs";

const servers = new Set();
const getTools = paymentsTools(() => {
  for (const s of servers) s.sendToolListChanged().catch(() => {});
});

serveStdio(() => {
  const server = new Server(
    { name: process.env.STUB_SERVER_NAME || "stub-payments", version: "1.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  installTools(server, getTools);
  servers.add(server);
  return server;
});
