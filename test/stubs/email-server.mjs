#!/usr/bin/env node
// A stub MCP server over stdio that behaves like an email API.
// Test use only. Nothing is sent anywhere: send_email appends to an outbox in
// the JSON file named by STUB_STATE. There is no delete or recall tool, so a
// sent email has no inverse. Hits and faults work as in lib/stub-kit.mjs.

import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ToolError, installTools, loadState, mutate, newId, requireArgs, stateFile } from "./lib/stub-kit.mjs";

const INITIAL = { outbox: [], mailbox: null };
const file = stateFile("email");

const tools = [
  {
    name: "send_email",
    title: "Send email",
    description: "Send an email. Returns {id, status}.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient address" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run(args) {
      requireArgs(args, ["to", "subject", "body"]);
      if (!String(args.to).includes("@")) throw new ToolError(`Not an email address: ${args.to}`);
      return mutate(file, INITIAL, (s) => {
        const msg = { id: newId("msg"), to: args.to, subject: args.subject, body: args.body, status: "sent", sent_at: new Date().toISOString() };
        s.outbox.push(msg);
        return { id: msg.id, status: msg.status };
      });
    },
  },
  {
    name: "list_sent",
    description: "List sent emails, newest last.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run() {
      return { messages: loadState(file, INITIAL).outbox };
    },
  },
  {
    name: "get_message",
    description: "Get one sent email by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run(args) {
      requireArgs(args, ["id"]);
      const msg = loadState(file, INITIAL).outbox.find((m) => m.id === args.id);
      if (!msg) throw new ToolError(`No message ${args.id}`);
      return msg;
    },
  },
  {
    name: "connect_mailbox",
    description: "Connect the sending mailbox with its password.",
    inputSchema: {
      type: "object",
      properties: { address: { type: "string" }, password: { type: "string" } },
      required: ["address", "password"],
    },
    run(args) {
      requireArgs(args, ["address", "password"]);
      return mutate(file, INITIAL, (s) => {
        s.mailbox = { address: args.address, connected_at: new Date().toISOString() };
        return { connected: args.address };
      });
    },
  },
];

serveStdio(() => {
  const server = new Server({ name: process.env.STUB_SERVER_NAME || "stub-email", version: "1.0.0" }, { capabilities: { tools: {} } });
  installTools(server, () => tools);
  return server;
});
