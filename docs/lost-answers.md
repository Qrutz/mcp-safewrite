# The tool call timed out: did it happen

The agent called a write tool. The client said it timed out, or the connection dropped. You do not know if the invoice exists, if the email went out, or if the row was updated. Retrying might do it twice. Not retrying might mean it never happened.

## Why it happens with MCP tools

- Each client has its own tool timeout. The server keeps working after the client gives up.
- Since the 2026-07-28 spec revision, a broken stream loses the request. There is no way to resume and read the answer.
- A server that gets a cancel may already have done the work. Its answer is thrown away.
- A server process that crashes mid-call takes the answer with it.

## What the proxy does

- The proxy does not abandon a write when the client gives up. It keeps waiting for the upstream, up to the tool's `timeout` (default 5 minutes), and records the answer when it comes. A retry in that time waits for the same answer.
- If no answer comes at all, the row becomes `unknown` and keeps its key until it is resolved. A retry is not sent, however much later it comes. This holds for every kind of key, the 10-minute identical-call rule included.
- A row left `running` by a proxy that died is turned into `unknown` the next time the proxy starts or the row is looked at.

Then one of two things settles it.

With a `lookup` in the config, the proxy checks for you on the retry:

```jsonc
{
  "servers": {
    "billing": {
      "command": "node",
      "args": ["./billing-server.js"],
      "tools": {
        "create_invoice": {
          "unique": ["order_id"],
          "timeout": "90s",
          "lookup": {
            "tool": "find_invoice",
            "args": { "order_id": "$args.order_id" },
            "found": "$lookup.id"
          }
        }
      }
    }
  }
}
```

If `find_invoice` returns an invoice, the row becomes `ok` and the retry gets the lookup's answer, marked as a replay. That settles it at any time.

If it returns nothing, that is believed only when the settle time has passed since the call was sent: 60 seconds by default, or `"settle": "2m"` in the `lookup`. The first call may still be landing, and "not found" right after a timeout proves nothing. Before the settle time the retry is not sent. The answer says the outcome is still unknown and when to ask again. After it, the row is marked failed, the key is freed and the call is sent. Set `settle` at least as long as your server can take to finish a call it already received.

`found` is a reference into the lookup's result. The write counts as found when it resolves to something other than null, false, an empty string or an empty array. Without `found`, the write counts as found when the lookup result is not an error and is not empty.

Without a lookup, the retry is refused with what is known. The agent checks with a read tool and calls:

```json
{ "name": "resolve_write", "arguments": { "id": "w_3kd9x2ab", "outcome": "happened" } }
```

Or a person runs:

```sh
npx mcp-safewrite resolve w_3kd9x2ab happened
npx mcp-safewrite resolve w_3kd9x2ab not-happened
```

`happened` makes the row `ok`. `not-happened` makes it failed and frees the key.

## What this does not cover

- A call that the upstream answered with an error frees its key. The upstream may still have done part of the work.
- The proxy cannot know what happened upstream. A `lookup` is only as good as the read behind it. A lookup that matches by something loose (the customer, not the order) can find an older object and call the write done.
- A write settled by a lookup or by hand has no answer of its own. An undo that needs `$result` is refused for it. An undo rule may use `$lookup` and `$args`.
- A server that finishes a call later than the settle time after it was sent can still get the call twice.
- If you resolve as `not-happened` and it did happen, the next call runs again.
- An `unknown` write cannot be undone until it is resolved.
