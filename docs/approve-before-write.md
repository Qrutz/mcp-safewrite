# Human approval before an MCP tool call

You want a person to say yes before the agent sends money, posts a message or deletes something. The approval should be on record, and it should work when the agent runs unattended.

## Why it is hard with MCP tools

- Client permission prompts ask inside the client, per call. Nobody answers them when the agent runs in a script or overnight.
- MCP elicitation also asks inside the same client.
- An allow-list in the client is per tool, not per call, and it is not logged anywhere you can read later.

## The fix

Mark the tools that need a person.

```jsonc
{
  "servers": {
    "payments": {
      "command": "node",
      "args": ["./payments-server.js"],
      "reads": ["get_*", "list_*"],
      "tools": {
        "create_refund": { "approve": true, "unique": ["charge_id"] }
      }
    },
    "github": {
      "command": "npx",
      "args": ["-y", "some-github-mcp-server"],
      "approve": "writes"
    }
  },
  "approval": { "wait": "45s", "timeout": "10m" }
}
```

`approve: true` holds one tool. `approve: "writes"` holds every write on a server.

What happens on a call:

1. The call is logged as `pending` and takes its key. A duplicate of a pending call joins the same request.
2. A person decides from a terminal or the local page.
3. The agent's call waits up to `approval.wait` (default 45 seconds). Approved in time: the call is sent and the agent gets the result. Rejected: the agent gets the reason.
4. Still pending after the wait: the agent gets the id and is told to call `approval_status({ "id": "..." })`, which waits again.
5. After `approval.timeout` (default 10 minutes) the request expires. Nothing was sent and the key is freed.

After the agent's wait ends, the proxy keeps watching and sends the call as soon as it is approved. If that proxy has stopped, the call is sent when the agent next asks. It is sent once.

### Deciding from a terminal

```sh
npx mcp-safewrite pending
npx mcp-safewrite approve w_3kd9x2ab
npx mcp-safewrite reject w_3kd9x2ab --reason "wrong amount"
```

`approve` shows the full call and asks `Approve? [y/N]`. `--yes` skips the question. Both commands refuse to run when stdin is not a terminal.

### Deciding from the local page

```sh
npx mcp-safewrite ui
```

It prints a local address with a secret token in it. Open it in a browser on the same computer. No browser is opened for you. It listens on 127.0.0.1, port 4477 by default. `--port N` picks another.

## What this does not cover

- This is a seat belt. It does not lock anything. `--force` lets the commands run without a terminal, so an agent with a shell can approve its own call. Do not give such an agent a shell if approval must hold.
- The approval wait must be shorter than the client's tool timeout. See [clients.md](clients.md).
- The proxy keeps the full arguments of a pending call in memory, because the log keeps a redacted copy. If the arguments held redacted values and the proxy that received the call stops before the approval, the approved call fails with a sentence that says so. Nothing is sent. The agent sends the call again.
- The decision is stored in the local SQLite file. Approving from another machine or a phone is not built.
- The proxy does not use MCP elicitation, so the client shows no approval prompt of its own.
