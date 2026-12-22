# mcp-safewrite: notes for agents

You are reading this because you are connected to MCP servers through mcp-safewrite, or because a user asked you to set it up. The proxy sits between you and the user's MCP servers. Reads pass through unchanged. Writes are logged, can be repeated without running twice, can be previewed, and some can be undone.

## The two extra arguments

Write tools have two optional arguments that the upstream server never sees.

- `idempotency_key` (string): calls with the same key on the same tool run once.
- `dry_run` (boolean): `true` sends nothing and tells you what would happen. `dryRun` is read the same way when the tool has no argument of that name.

Tools with a complex schema may not have them. Use `preview_write` for those.

## When to send an idempotency_key

Send one on every write that must not happen twice: payments, invoices, emails, messages, orders, tickets, records in someone else's system.

Name the business event, not the attempt. The key must come out the same if you retry the same intent after an error, a timeout or a restart.

- Good: `invoice-order-O-1001`, `welcome-email-user-482`, `refund-charge-ch_19x`
- Bad: `attempt-2`, a timestamp, a random UUID made fresh on each try

Keys are up to 200 characters. Do not put secrets in a key.

If you really mean to do the same thing again (a second reminder email a week later), use a new key that names the new event: `reminder-2-invoice-O-1001`.

The user may also have declared `unique` arguments for a tool. The tool description then says "runs once per ...". The proxy builds the key from those arguments and you do not need to send one. The declared rule wins over a key you send, so a fresh key does not get around it.

A key is remembered for 24 hours unless the user set another time. After that the same key is a new call, so name the event in the key (`delete-entity-acme-2026-12-22`), not only the thing.

Without either, identical write calls within 10 minutes are treated as one. That rule skips tools whose names start with read words such as `get`, `list` or `search`.

## A replayed answer

If a result carries a note that starts with "Nothing was sent", the call did not run again. You got the stored result of the first call, and the note says how long ago that call was made. When the result has structured content, the same facts are in it under `mcp_safewrite`: `note`, `write_id`, `replayed` and `undo_available`. If the first call is the work you meant, treat it as done. If you meant a new write (the note says the first call is from an earlier task), send it again with a new key.

A refusal that says the same key was used with different arguments means an earlier call already ran for that event. Report it to the user. Do not change the key to force it through.

For a declared `unique` rule, the note or refusal ends with the one way to run the call again. If it says to undo the first write with `undo_write`, do that only when the user wants the first write gone. If it says "A person can free the rule with: mcp-safewrite release <id>", you cannot release the key yourself. Tell the user that exact command and wait. `release` keeps the first write in the log as done and lets the same call be sent again. Do not run it from a shell: it refuses without a terminal, and `--force` is for a person.

## Sent, no answer

If a write timed out or the connection dropped after it was sent, the row is `unknown`. The proxy will not send it again, because it may have happened. Waiting does not change that: the row stays `unknown` until it is settled.

1. If the tool has a `lookup` configured, the proxy checks for you on the retry and tells you what it found. Right after the first call it may say the write was not found yet and give a number of seconds. Wait that long and send the same call again. Do not change the key.
2. Otherwise, check with a read tool of the same server (find the invoice, list sent mail).
3. Then settle it: `resolve_write({ "id": "w_...", "outcome": "happened" })` or `"did_not_happen"`. After `did_not_happen` you may send the call again.

If you cannot tell, ask the user. Do not guess `did_not_happen`.

A call that failed with an error frees its key, so a retry runs. The upstream may still have done part of the work. Check before retrying a failed payment or bulk change.

## Preview

Pass `dry_run: true`, or call `preview_write({ "tool": "...", "arguments": { ... } })`. The answer shows the exact call that would go out, the key, whether it would be a replay or a refusal, whether it needs approval and whether it could be undone. Nothing is logged unless the upstream's own dry-run mode was used. Then the upstream saw the call, and the answer says it was logged as a dry run and gives its id.

Preview before writes the user has not confirmed, before bulk changes, and when the user asks "what would happen if".

## "What did you do"

Call `recent_writes`. Each write has an id (`w_` plus 8 characters), the tool, the arguments, the status and whether undo is available. Every write result also ends with a note carrying its id.

## "Take that back"

Call `undo_write({ "id": "w_..." })`. Use `dry_run: true` first if the user wants to see the inverse call.

Undo refuses when:

- no undo is declared for that tool, or it is declared as not undoable,
- the value was changed by something else since the write,
- the write is not `ok` (failed, pending, unknown or a dry run),
- it was already undone,
- the inverse needs a value that was redacted before storage.

When undo is refused, tell the user plainly that it cannot be undone through the proxy, quote what the refusal says stays, and suggest the manual step if there is one. Do not call other tools to fake an undo without asking.

An undo cannot be undone. To get the effect back, make the original call again.

## Approval

Some tools wait for a person. Your call then blocks for up to about 45 seconds.

- Approved in time: you get the normal result.
- Rejected: you get the reason. Nothing was sent. Do not retry the same call.
- Still waiting: you get an id. Tell the user it is waiting for approval with `mcp-safewrite approve <id>` or the page from `mcp-safewrite ui`, then call `approval_status({ "id": "w_..." })` to wait again.
- Expired after 10 minutes: nothing was sent.

Keep calling `approval_status` while it says pending, also after the user tells you they approved. When the proxy that took the call has stopped, your call is what sends it.

Do not run `mcp-safewrite approve`, `reject` or `release` yourself. They refuse without a terminal. `--force` is for a person who runs them from a script.

## Setting it up for a user

Put `npx -y mcp-safewrite --` in front of the command that starts their server. Claude Code:

```sh
claude mcp add --transport stdio --scope project NAME -- npx -y mcp-safewrite -- <their server command>
```

In a JSON client config (`.mcp.json`, `claude_desktop_config.json`, `.cursor/mcp.json`):

```json
{ "mcpServers": { "NAME": { "command": "npx", "args": ["-y", "mcp-safewrite", "--", "npx", "-y", "@modelcontextprotocol/server-memory"] } } }
```

Codex, `~/.codex/config.toml`:

```toml
[mcp_servers.NAME]
command = "npx"
args = ["-y", "mcp-safewrite", "--", "<their server command>", "<its args>"]
```

For keys per business field, undo, approval or several servers, write a config file and use `--config <path>`. See `docs/configuration.md` and `examples/`. Never write secrets into the config. Use `${VAR}` and have the user set the variable.
