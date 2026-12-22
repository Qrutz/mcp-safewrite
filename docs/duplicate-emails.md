# My agent sent the email twice

The agent sent a message to a customer. The send tool was slow, or the answer was lost, and the agent sent it again. The customer got two copies. An email cannot be taken back.

## Why it happens with MCP tools

- The client times out on a slow call and the agent retries. The mail server may already have sent the first one.
- A dropped stream loses the request. The client sends it again with a new id, and the server treats it as a new message.
- An agent that runs again after a crash does not remember it already sent the message.
- Nothing in MCP marks a call as "the same as before".

## The fix

Declare what makes a message unique, and say that it cannot be undone.

`safewrite.json`:

```jsonc
{
  "servers": {
    "mail": {
      "command": "node",
      "args": ["./mail-mcp-server.js"],
      "env": { "MAIL_API_TOKEN": "${MAIL_API_TOKEN}" },
      "reads": ["list_*", "get_*", "search_*"],
      "tools": {
        "send_email": {
          "unique": ["to", "subject"],
          "approve": true,
          "undo": false,
          "stays": ["The email to $args.to with subject \"$args.subject\" was delivered."],
          "lookup": {
            "tool": "search_sent",
            "args": { "to": "$args.to", "subject": "$args.subject" }
          }
        }
      }
    }
  }
}
```

The server and tool names are made up. Use the ones your mail server lists.

Client config:

```json
{ "mcpServers": { "mail": { "command": "npx", "args": ["-y", "mcp-safewrite", "--config", "/absolute/path/to/safewrite.json"] } } }
```

What happens now:

- The first `send_email` to an address with a subject waits for you to approve it. After that, the same address and subject are answered from the log.
- A message with the same address and subject but a different body is refused with a sentence that names the earlier write.
- A send with no answer is `unknown`. The retry runs `search_sent`. If the message is there, the retry gets that answer. If not, it sends.
- `undo_write` is refused and quotes the `stays` sentence, so the agent can tell the user what is out there.
- This rule has no undo, so it holds until you release it. To send to the same address with the same subject again, run `npx mcp-safewrite release <id>` with the id of the first send. The agent is told this command when it meets the rule. The first send stays in the log.

If `to` and `subject` are too coarse (a weekly report with the same subject), drop `unique` and ask the agent to pass `idempotency_key: "weekly-report-2026-W52"`.

## What this does not cover

- If the mail API answered with an error after it queued the message, the key is freed and a retry sends again.
- A lookup that searches sent mail may lag behind the send. A miss then means "sent again".
- The proxy cannot stop a different message with the same content to the same person if its unique fields differ.
- Approval is a seat belt. An agent with a shell can approve its own call with `--force`.
