#!/usr/bin/env node
// The payments stub served over streamable HTTP on 127.0.0.1 and an ephemeral port.
// Test use only.
//
// Prints `PORT=<n>` on stdout once listening, and writes the port to
// STUB_PORT_FILE when set. The MCP endpoint is /mcp.
//
// STUB_REQUIRE_HEADER  "name: value". Requests without that exact header get 401
//                      (plain, no OAuth challenge).
// STUB_OAUTH=1         every MCP request gets 401 with an OAuth WWW-Authenticate
//                      challenge, as an OAuth-protected server does. The protected
//                      resource metadata is served too. No sign-in is possible.
// STUB_STATE, STUB_HITS, STUB_CONTROL: as for the stdio stub.

import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { Server, createMcpHandler } from "@modelcontextprotocol/server";
import { installTools } from "./lib/stub-kit.mjs";
import { paymentsTools } from "./lib/payments-tools.mjs";

let handler;
const getTools = paymentsTools(() => {
  handler?.notify?.toolsChanged?.();
});

handler = createMcpHandler(() => {
  const server = new Server({ name: "stub-payments-http", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  installTools(server, getTools);
  return server;
});

const required = process.env.STUB_REQUIRE_HEADER
  ? (() => {
      const i = process.env.STUB_REQUIRE_HEADER.indexOf(":");
      return { name: process.env.STUB_REQUIRE_HEADER.slice(0, i).trim().toLowerCase(), value: process.env.STUB_REQUIRE_HEADER.slice(i + 1).trim() };
    })()
  : null;
const oauth = process.env.STUB_OAUTH === "1";

const http = createServer(async (req, res) => {
  try {
    const origin = `http://127.0.0.1:${http.address().port}`;
    const url = new URL(req.url, origin);

    if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(oauth ? 200 : 404, { "content-type": "application/json" });
      res.end(oauth ? JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/auth`], bearer_methods_supported: ["header"] }) : "{}");
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end("not found");
      return;
    }
    if (oauth) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="invalid_token", error_description="Sign-in required", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
      res.end(JSON.stringify({ error: "invalid_token", error_description: "Sign-in required" }));
      return;
    }
    if (required && req.headers[required.name] !== required.value) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `missing or wrong ${required.name} header` }));
      return;
    }

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
      else if (v !== undefined) headers.set(k, v);
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? "half" : undefined,
      signal: ac.signal,
    });
    const response = await handler.fetch(request);
    const outHeaders = {};
    response.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    res.writeHead(response.status, outHeaders);
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(e?.message ?? e));
  }
});

http.listen(0, "127.0.0.1", () => {
  const port = http.address().port;
  if (process.env.STUB_PORT_FILE) writeFileSync(process.env.STUB_PORT_FILE, String(port));
  process.stdout.write(`PORT=${port}\n`);
});

const stop = () => {
  http.close();
  handler.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
