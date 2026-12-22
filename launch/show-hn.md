# Show HN draft

Not posted. Read against the final README before posting.

## Title

```
Show HN: mcp-safewrite, a proxy that stops MCP agents from doing writes twice
```

## Body

```
An agent calls create_invoice. The call times out, the agent retries, and the server had already done it. Now there are two invoices. MCP has no idempotency keys, dry run or undo, and since the 2026-07-28 spec a broken stream means the client resends the request with a new id.

mcp-safewrite is a local proxy you put in front of the MCP servers you already run. Reads pass through. Writes get an idempotency_key argument, an optional "one per order_id" rule, and a 10-minute identical-call rule by default. A call sent with no answer is marked unknown and is not sent again until it is checked. Every write tool gets dry_run. Writes go to a local SQLite log, with undo where you declare the inverse. Some tools can wait for a person to approve from a terminal or a local page.

It does not do OAuth to upstream servers, it does not share the log across machines, and undo only exists where you configure it.

Try it in Claude Code:

claude mcp add --transport stdio --scope project memory -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory

Tested against the reference servers and local stubs, not real payment or email services.

https://github.com/OWNER/mcp-safewrite
```
