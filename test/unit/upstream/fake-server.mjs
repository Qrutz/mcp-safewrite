#!/usr/bin/env node
// A small MCP server over stdio for the upstream failure phase tests.
// Each tool shows one way a call can end.
//
// Environment:
//   FAKE_ERA    "both" (default, serveStdio: 2025-11-25 and 2026-07-28) or "legacy" (2025 handshake only)
//   FAKE_HITS   file that gets one JSON line per tools/call received
//   FAKE_NAME   serverInfo.name

import { appendFileSync } from "node:fs";
import { Server, ProtocolError, inputRequired } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";

const obj = (props = {}) => ({ type: "object", properties: props });
let extra = false;
const servers = new Set();

function tools() {
  const list = [
    { name: "echo", description: "Answers with its arguments.", inputSchema: obj({ text: { type: "string" } }) },
    { name: "get_thing", description: "A read.", inputSchema: obj({ id: { type: "string" } }), annotations: { readOnlyHint: true } },
    { name: "rpc_error", description: "Answers with a JSON-RPC error.", inputSchema: obj() },
    { name: "is_error", description: "Answers with isError.", inputSchema: obj() },
    { name: "hang", description: "Never answers.", inputSchema: obj() },
    { name: "die", description: "The process exits after it gets the call.", inputSchema: obj() },
    { name: "slow", description: "Sends progress, then answers.", inputSchema: obj({ ms: { type: "number" } }) },
    { name: "ask", description: "Wants the user asked first (elicitation).", inputSchema: obj() },
    { name: "add_tool", description: "Adds a tool and sends list_changed.", inputSchema: obj() },
  ];
  if (extra) list.push({ name: "added", description: "Added later.", inputSchema: obj() });
  return list;
}

function makeServer() {
  const server = new Server(
    { name: process.env.FAKE_NAME || "fake-upstream", version: "1.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  servers.add(server);
  server.onclose = () => servers.delete(server);
  server.setRequestHandler("tools/list", async () => ({ tools: tools() }));
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { name, arguments: args = {} } = request.params;
    if (process.env.FAKE_HITS) appendFileSync(process.env.FAKE_HITS, JSON.stringify({ name, args }) + "\n");
    switch (name) {
      case "echo":
      case "get_thing":
        return { content: [{ type: "text", text: JSON.stringify(args) }] };
      case "rpc_error":
        throw new ProtocolError(-32602, "the stub refuses this call");
      case "is_error":
        return { content: [{ type: "text", text: "it failed" }], isError: true };
      case "hang":
        return new Promise(() => {});
      case "die":
        setTimeout(() => process.exit(3), 20);
        return new Promise(() => {});
      case "slow": {
        const token = request.params._meta?.progressToken;
        const ms = typeof args.ms === "number" ? args.ms : 100;
        if (token !== undefined) {
          await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: 1, total: 2, message: "half" } });
        }
        await new Promise((r) => setTimeout(r, ms));
        return { content: [{ type: "text", text: "done" }] };
      }
      case "ask":
        if (ctx.mcpReq.inputResponses?.confirm) return { content: [{ type: "text", text: "deleted after asking" }] };
        return inputRequired({
          inputRequests: {
            confirm: inputRequired.elicit({ message: "Delete it?", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } }),
          },
        });
      case "add_tool":
        extra = true;
        for (const s of servers) s.sendToolListChanged().catch(() => {});
        return { content: [{ type: "text", text: "added" }] };
      default:
        throw new ProtocolError(-32602, `unknown tool ${name}`);
    }
  });
  return server;
}

if (process.env.FAKE_ERA === "legacy") {
  await makeServer().connect(new StdioServerTransport());
} else {
  serveStdio(() => makeServer());
}
