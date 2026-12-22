# Undo what an agent did

The agent created the wrong record, overwrote a file or set the wrong value. You want it back as it was. You also want a plain list of what the agent did, and you want to know which of those things cannot be taken back.

## Why it is hard with MCP tools

- MCP has no undo. Each server decides what its tools do, and most have no inverse.
- An agent asked to "undo that" has to guess which tool reverses which, and with what arguments.
- Some writes cannot be reversed at all. An email is delivered. A message is posted.

## The fix

The proxy logs every write with an id like `w_3kd9x2ab`. You declare the inverse once in the config. The agent calls `undo_write`.

`safewrite.json`:

```jsonc
{
  "servers": {
    "crm": {
      "command": "node",
      "args": ["./crm-server.js"],
      "reads": ["get_*", "list_*"],
      "tools": {
        "create_contact": {
          "undo": { "tool": "delete_contact", "args": { "id": "$result.id" } }
        },
        "set_status": {
          "undo": {
            "restore": {
              "read":  { "tool": "get_contact", "args": { "id": "$args.id" } },
              "write": { "tool": "set_status", "args": { "id": "$args.id", "status": "$prior.status" } }
            }
          }
        },
        "send_note": {
          "undo": false,
          "stays": ["The note was sent to $args.to."]
        }
      }
    }
  }
}
```

The tool names are made up. Use the ones your server lists.

Three kinds of undo:

- An inverse tool. `$args` is the original arguments. `$result` is the structured result, or the first text block parsed as JSON. `$result_text` is the text.
- Restore. Before the write, the proxy calls `read` and keeps the answer as `$prior`. After the write it reads again and keeps that too. On undo it reads a third time. If the value changed since the write, undo is refused. JSON text is compared as JSON, so key order does not count as a change. Otherwise it calls `write` with the prior value.
- `undo: false`. Undo is refused and lists what stays: the call, when, with what, and your `stays` sentences.

An undo runs through the same path as any write, so approval and the lost-answer rules apply to it. It is logged as its own row.

To see the log and undo from the agent:

```json
{ "name": "recent_writes", "arguments": {} }
{ "name": "undo_write", "arguments": { "id": "w_3kd9x2ab", "dry_run": true } }
{ "name": "undo_write", "arguments": { "id": "w_3kd9x2ab" } }
```

From a terminal:

```sh
npx mcp-safewrite log
npx mcp-safewrite log w_3kd9x2ab
npx mcp-safewrite undo w_3kd9x2ab --dry-run --config /absolute/path/to/safewrite.json
npx mcp-safewrite undo w_3kd9x2ab --config /absolute/path/to/safewrite.json
```

`undo` connects to the upstream servers in the config, runs the same undo as `undo_write` and prints the answer. It needs `--config FILE`, or the server command after `--`, to reach the server.

If the undo tool needs approval, the command says so, prints the approve command with the id, and waits. It ends when a person approves (the undo is sent and the result printed, exit code 0), rejects, or the request expires (exit code 1). Ctrl-C stops the wait and leaves the request pending. After a later approval, run the same undo command again to send it.

## What this does not cover

- Undo works only where an inverse is declared in your config or a shipped preset. A tool with nothing declared refuses undo and says "no undo is declared". "Declared as not undoable" is said only for `undo: false`.
- A `unique` rule on a tool without undo cannot be freed by undo. A person frees it with `mcp-safewrite release <id>`.
- Only a write with status `ok` can be undone. `unknown` must be resolved first.
- Undo twice is refused and names the first undo. An undo cannot itself be undone.
- Restore undo has a gap it cannot close. The proxy reads the value after the write answered. If someone else changes the value between the write and that read, the proxy takes their value as the result of the write. Undo then sees no change and writes the old value back over their edit. The same holds between the read before the write and the write. The proxy sits outside the server and cannot make the read and the write one step. Use restore undo for values one agent owns.
- A write whose answer was lost, and that a `lookup` or a person settled as happened, has no answer of its own. An undo that uses `$result` or `$result_text` is refused for it, with a sentence that says the answer was lost and the undo must be done by hand. An undo rule may use `$lookup` (the lookup's answer) and `$args` when the lookup finds exactly the object the call made.
- A template value that is missing refuses the undo and names the value. So does a value that was redacted before storage.
- The inverse is what you declared. If `delete_contact` does not remove everything `create_contact` made, undo does not either.
- An undone write frees its key, so the original call can run again.
