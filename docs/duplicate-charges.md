# My agent charged the customer twice

The agent called the payment tool. The call took a while, or the connection dropped, or the client retried. Then the agent called it again. The customer now has two charges.

## Why it happens with MCP tools

- An MCP client gives up on a slow tool call after its own timeout. The payment server may still finish the charge. The agent sees an error and tries again.
- Since the 2026-07-28 revision of the MCP spec, a broken stream loses the request. The client sends it again with a new request id. The server has no way to tell it is the same charge.
- Models retry on their own when a result looks like an error.
- The `idempotentHint` annotation is a hint for the client. It does not stop a second call.
- Nothing in the MCP spec carries an idempotency key. Most payment APIs accept one, but most MCP servers for them do not pass one through.

## The fix

Put mcp-safewrite in front of the payment server and tell it what makes a charge unique.

`safewrite.json`:

```jsonc
{
  "servers": {
    "payments": {
      "command": "npx",
      "args": ["-y", "your-payments-mcp-server"],
      "env": { "PAYMENTS_API_KEY": "${PAYMENTS_API_KEY}" },
      "reads": ["get_*", "list_*", "find_*"],
      "tools": {
        "create_charge": {
          "unique": ["order_id"],
          "lookup": {
            "tool": "find_charges",
            "args": { "order_id": "$args.order_id" },
            "found": "$lookup.charges.0"
          },
          "undo": { "tool": "refund_charge", "args": { "charge_id": "$result.id" } },
          "timeout": "2m"
        }
      }
    }
  }
}
```

The tool names here are made up. Use the ones your server lists.

Client config (Claude Code `.mcp.json`, Claude Desktop, Cursor):

```json
{ "mcpServers": { "payments": { "command": "npx", "args": ["-y", "mcp-safewrite", "--config", "/absolute/path/to/safewrite.json"] } } }
```

What happens now:

- `create_charge` for order `O-1001` runs once. A repeat with the same arguments gets the stored result, marked as replayed.
- A repeat with a different amount is refused. The refusal names the order and the write that already ran for it.
- Two calls at the same moment produce one upstream call. The second waits for the first.
- If the first call was sent and no answer came back, the row is `unknown`. A retry is not sent. The proxy runs `find_charges` for the order. If a charge is there, the retry gets it. If not, the call is sent.
- `undo_write` on the charge calls `refund_charge`.

Without `unique`, the agent can pass `idempotency_key: "charge-order-O-1001"`. Without either, identical calls within 10 minutes count as one.

## What this does not cover

- If the upstream answered with an error, the key is freed and a retry runs. A payment API can fail after it charged. Check before retrying.
- Keys live in one SQLite file on one machine. Two machines running their own proxies do not see each other's charges.
- An `idempotency_key` from the agent wins over `unique`. An agent that sends a new key gets a new charge. The refusal for a repeat with different arguments says so, so the agent knows what a new key means.
- A different order id is a different charge. The proxy cannot tell that two orders are the same purchase.
- Undo is a refund only if you declare it. Refunds have their own fees and timing in the payment system.
- If your payment API takes its own idempotency key, pass one too. The proxy forwards `idempotency_key` when the upstream schema already has that argument.
