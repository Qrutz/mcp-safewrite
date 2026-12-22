# See what a tool call would do before it runs

You want the agent to show you the exact write before it goes out. Which tool, which arguments, whether it would run at all. MCP tools have no dry-run mode of their own unless the server author added one.

## Why it is hard with MCP tools

- A tool call either runs or it does not. The protocol has no preview.
- Client permission prompts show the tool name and arguments. They do not tell you if the call would be a duplicate, wait for approval, or be undoable.
- The model only controls a tool's arguments. It cannot set protocol metadata, so a preview flag has to be an argument.

## The fix

Every write tool behind the proxy gets an optional `dry_run` argument. With `dry_run: true` the proxy sends nothing. It answers with:

- the server, tool and arguments that would go out, with the proxy's own arguments removed,
- the key the call would run under and where the key comes from,
- whether the real call would be answered from the log or refused,
- whether it would wait for approval,
- whether undo would be available. For a restore-style undo it says that this depends on the value before the write.

A default dry run is not logged. A dry run that uses the upstream's own dry-run mode is logged, because the upstream saw the call. See below.

```json
{ "name": "create_invoice", "arguments": { "order_id": "O-1001", "amount": 4200, "dry_run": true } }
```

For tools where the proxy could not add the argument (a schema with a root `anyOf`, `oneOf` or `allOf`, or `inject: false`), use the companion tool:

```json
{ "name": "preview_write", "arguments": { "tool": "create_invoice", "arguments": { "order_id": "O-1001", "amount": 4200 } } }
```

Zero config is enough for this. The `dry_run` argument is there as soon as the proxy is in front:

```sh
claude mcp add --transport stdio --scope project billing -- npx -y mcp-safewrite -- node ./billing-server.js
```

### The upstream's own dry run

Some servers have a dry-run or validate mode. Declare it and the proxy uses it instead:

```jsonc
{
  "servers": {
    "deploy": {
      "command": "node",
      "args": ["./deploy-server.js"],
      "tools": {
        "apply_changes": { "dryRun": { "arg": "dry_run", "value": true } },
        "create_invoice": { "dryRun": { "tool": "validate_invoice", "args": { "order_id": "$args.order_id", "amount": "$args.amount" } } }
      }
    }
  }
}
```

The answer then says that the upstream tool's own dry-run mode was used and that the upstream saw the call. That call is logged with status `dry_run`, and the answer gives its id. It takes no key, and there is nothing in it to undo. What the answer says about undo is about the real call. If the upstream schema already has a `dry_run` argument, the proxy treats it as native.

`mcp-safewrite log` shows native dry runs. `recent_writes` shows them with `include_dry_runs: true`.

## What this does not cover

- A default dry run predicts what the proxy would do. It does not predict what the upstream would do with the arguments. Only a native dry run asks the upstream.
- A dry run on a read tool is refused. There is nothing to preview.
- The preview reflects the log at that moment. Another call can take the key before the real call runs.
- A dry run never takes a key and is never answered from one.
