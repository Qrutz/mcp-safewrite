# X thread draft

Not posted. Five posts, each under 280 characters.

1.

```
An agent calls create_invoice. The call times out. The agent retries. The server had already done the first one, so now the customer has two invoices and two emails. MCP has nothing to stop that.
```

2.

```
mcp-safewrite is a local proxy in front of the MCP servers you already run. Reads pass through. Writes get an idempotency_key, a "one per order_id" rule if you want one, and a 10-minute identical-call rule by default.
```

3.

```
If a write was sent and no answer came back, it is marked unknown and not sent again. The proxy can check with a read tool you name, or you settle it with one command. Every write tool also gets dry_run.
```

4.

```
Every write goes to a local SQLite log. Undo works where you declare the inverse, like void_invoice for create_invoice. Where there is none, undo says so and lists what stays. Tools can also wait for approval from a terminal.
```

5.

```
Other gateways do approval and policy. This one is about writes being safe to repeat and possible to take back. Apache-2.0, no account:

npx -y mcp-safewrite -- <your server command>

https://github.com/OWNER/mcp-safewrite
```
