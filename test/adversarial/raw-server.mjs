#!/usr/bin/env node
// A raw JSON-RPC MCP server over stdio (2025 handshake, no SDK), so its answers reach
// the proxy exactly as written here. Every tools/call is appended to RAW_HITS first:
// a hit means the upstream did the work. The tool name picks the shape of the answer.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const obj = (props = {}) => ({ type: "object", properties: props });
const out = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const SHAPES = {
  ok_plain: { content: [{ type: "text", text: "charged" }] },
  odd_block: { content: [{ type: "receipt", number: 7 }] },
  no_content: {},
  content_string: { content: "charged" },
  text_not_string: { content: [{ type: "text", text: 7 }] },
  null_result: null,
  schema_no_structured: { content: [{ type: "text", text: "charged, id ch_1" }] },
  schema_wrong_structured: { content: [{ type: "text", text: "charged" }], structuredContent: { charge: 7 } },
  structured_array: { content: [], structuredContent: [1, 2] },
  is_error_string: { content: [{ type: "text", text: "charged" }], isError: "false" },
};
const tools = Object.keys(SHAPES).map((name) => ({
  name,
  description: "Charges a card.",
  inputSchema: obj({ order: { type: "string" } }),
  ...(name.startsWith("schema_") ? { outputSchema: out } : {}),
}));

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined) return;
  if (m.method === "initialize") {
    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "raw-upstream", version: "1.0.0" } } });
  }
  if (m.method === "ping") return send({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools } });
  if (m.method === "tools/call") {
    const name = m.params?.name;
    if (process.env.RAW_HITS) appendFileSync(process.env.RAW_HITS, JSON.stringify({ name, args: m.params?.arguments ?? {} }) + "\n");
    return send({ jsonrpc: "2.0", id: m.id, result: SHAPES[name] });
  }
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
});
