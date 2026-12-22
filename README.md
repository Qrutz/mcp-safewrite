# mcp-safewrite

My agent did it twice. It created the invoice twice and emailed the customer twice.

mcp-safewrite is an MCP proxy. Your agent connects to it, and it connects to the MCP servers you already run. Reads pass through unchanged. Writes become safe to repeat, can be previewed before they run, are kept in a local log you can undo from, and can wait for a person to approve them.

It runs on your machine. State is one SQLite file. There is no server to run and no account.

```sh
# put it in front of the server command you already use
npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
```

## The problem, and what changes

A tool call times out. The agent cannot tell whether it ran, so it calls again. The server has no memory of the first call.

```mermaid
sequenceDiagram
    participant A as Agent
    participant S as Billing server
    A->>S: create_invoice(order O-1001)
    S--xA: the answer is lost
    A->>S: create_invoice(order O-1001), again
    S-->>A: invoice created
    Note over S: two invoices for one order
```

With the proxy in between, the second call is answered from the log and never reaches the server.

```mermaid
sequenceDiagram
    participant A as Agent
    participant P as mcp-safewrite
    participant S as Billing server
    A->>P: create_invoice(order O-1001)
    P->>S: create_invoice(order O-1001)
    S--xP: the answer is lost
    Note over P: logged as "sent, no answer"
    A->>P: create_invoice(order O-1001), again
    P-->>A: not sent again, here is what is known
    Note over S: one invoice
```

## What a write gains

| | What it does | How the agent uses it | Without any config |
|---|---|---|---|
| Repeat safety | The same call twice runs once. The second gets the first result and a note. | Nothing, or an `idempotency_key` | Identical calls within 10 minutes |
| Dry run | Shows the exact call and sends nothing. | `dry_run: true`, or `preview_write` | Yes |
| Log and undo | Every write is recorded. Undo runs the inverse you declared, or refuses and says what stays. | `recent_writes`, `undo_write` | The log. Undo needs a rule or a preset. |
| Approval | The call waits until a person says yes or no. | It waits, then gets the outcome | No. One line of config. |

## Demo

A real session against two local stub servers, a billing one and a mail one. Every line below came from the running proxy. Green is done, yellow is held back, red is refused.

![A session through mcp-safewrite: a retried write is answered from the log, a dry run sends nothing, an email waits for approval, one write is undone and one undo is refused](docs/img/demo.svg)

<details>
<summary>The same session as plain text, from <code>npm run demo</code></summary>

```text
mcp-safewrite demo  (proxy: node dist/cli/main.js --config safewrite.json)
config: billing.create_invoice: unique ["order_id"], undo void_invoice; mail.send_email: approve, no undo
> 1. create an invoice create_invoice({order_id: "O-1001",amount: 120,currency: "EUR"})
  {"id":"inv_3da4f4b4","order_id":"O-1001","amount":120,"currency":"EUR","customer_email":null,...
  [mcp-safewrite] Write w_8yph67vh is logged. It can be undone: call undo_write with id "w_8yph...
> 2. same call again (a retry) create_invoice({order_id: "O-1001",amount: 120,currency: "EUR"})
  {"id":"inv_3da4f4b4","order_id":"O-1001","amount":120,"currency":"EUR","customer_email":null,...
  [mcp-safewrite] Nothing was sent: this is the stored result of write w_8yph67vh, made just no...
> 3. dry run of another order create_invoice({order_id: "O-1002",amount: 120,currency: "EUR",dr...)
  [mcp-safewrite] Dry run. Nothing was sent and nothing was logged. The call would be: tool cre...
> 4. send an email (needs approval) send_email({to: "customer@example.test",subject: "Invoice O...)
  [a person, in another terminal] mcp-safewrite approve w_u3cp6b3e
  Approved w_u3cp6b3e. The proxy that asked is running and sends the call within a moment.
  {"id":"msg_d904389b","status":"sent"}
  [mcp-safewrite] Write w_u3cp6b3e is logged. It cannot be undone: the tool send_email is decla...
> 5. undo the invoice undo_write({id: "w_8yph67vh"})
  {"id":"inv_3da4f4b4","order_id":"O-1001","amount":120,"currency":"EUR","customer_email":null,...
  [mcp-safewrite] Write w_8yph67vh was undone by w_g5zbrdgh, through the tool void_invoice. Its...
> 6. undo the email undo_write({id: "w_u3cp6b3e"})
  [mcp-safewrite] Write w_u3cp6b3e cannot be undone: the tool send_email is declared as not und...
  What stays:
  - The call send_email on server mail, made just now (2026-12-22T13:54:46.963Z).
  - Its arguments: {"to":"customer@example.test","subject":"Invoice O-1001","body":"Your invoic...
  - Its result: {"id":"msg_d904389b","status":"sent"}
  - The email was delivered to customer@example.test.
  (1 more lines)
> 7. what happened recent_writes({})
  [mcp-safewrite] safewrite_status: every configured server is connected.
  3 writes, newest first. Reads are not logged.
  w_g5zbrdgh | just now | done | undo of w_8yph67vh with void_invoice | server billing | argume...
  w_u3cp6b3e | just now | done | send_email | server mail | arguments {"to":"customer@example.t...
  w_8yph67vh | just now | done | create_invoice | server billing | arguments {"order_id":"O-100...
```

</details>

## Install

Node 20 or later. On Node 22.13 and later the log uses the built-in `node:sqlite`. On older Node it uses the optional `better-sqlite3` package, which npm installs with the proxy when it can. If neither is available, the proxy cannot keep its log.

Put `mcp-safewrite --` in front of the command you already use to start a server.

Claude Code, one line:

```sh
claude mcp add --transport stdio --scope project memory -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
```

Claude Code `.mcp.json`, Claude Desktop `claude_desktop_config.json` and Cursor `.cursor/mcp.json` all use this shape:

```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "mcp-safewrite", "--", "npx", "-y", "@modelcontextprotocol/server-memory"]
    }
  }
}
```

Codex CLI, `~/.codex/config.toml`:

```toml
[mcp_servers.memory]
command = "npx"
args = ["-y", "mcp-safewrite", "--", "npx", "-y", "@modelcontextprotocol/server-memory"]
```

Claude Code asks you to approve a project `.mcp.json` the first time you run `claude` in that project. Headless runs (`claude -p`) need `--mcp-config .mcp.json`.

Tested end to end with Claude Code 2.1.346. Claude Desktop, Cursor and Codex use the same stdio launch; their configs were checked offline (the launch command, both protocol versions, tool names and schemas), not inside the apps. See [docs/clients.md](docs/clients.md) for file locations, name length limits and timeouts.

With no config file you get the write log, protection while a call is in flight, the lost-answer rule, `dry_run` and the 10-minute identical-call rule. A shipped preset is applied when the server is recognised ([docs/servers.md](docs/servers.md)). The wrapped server keeps the environment your client gives the proxy. `--name` sets the server name and `--preset NAME` or `--preset none` picks a preset.

To see how the proxy classifies each tool without starting it for a client:

```sh
npx -y mcp-safewrite check -- npx -y @modelcontextprotocol/server-memory
```

For declared keys, undo, approval and more than one server, write a config file and start the proxy with it:

```json
{
  "mcpServers": {
    "safewrite": {
      "command": "npx",
      "args": ["-y", "mcp-safewrite", "--config", "/absolute/path/to/safewrite.json"]
    }
  }
}
```

## Repeat safety

Every write tool gets an optional `idempotency_key` argument. Two calls with the same key run once. The second call gets the first call's stored result and a note that says nothing was sent and how old the first call is. A key is remembered for 24 hours (`keyWindow`). After that the same key is a new call.

```json
{ "name": "create_invoice", "arguments": { "order_id": "O-1001", "amount": 4200, "idempotency_key": "invoice-for-order-O-1001" } }
```

You can also declare which arguments make a call unique, so the agent does not have to send a key:

```jsonc
"tools": {
  "create_invoice": { "unique": ["order_id"] }
}
```

Now a second `create_invoice` for order `O-1001` is answered from the log. If it has different arguments, it is refused with a sentence that names the order and the write that already ran for it.

A declared rule has no time limit. Undoing the first write frees it. A `unique` rule on a tool without undo holds until a person releases it:

```sh
npx mcp-safewrite release w_3kd9x2ab
```

The write stays in the log as done and stops holding its key, so the same call can be sent again. The note on a repeat names this command when undo cannot work for that write, and names `undo_write` only when it can. The agent cannot release a key itself. `release` refuses to run without a terminal, like `approve`.

A call that is still running when its repeat arrives makes the repeat wait and share the same result. This holds across two proxy processes on one machine.

A call that was sent and got no answer is marked `unknown` and keeps its key until it is resolved. A retry is not sent. See [docs/lost-answers.md](docs/lost-answers.md).

## Dry run

Every write tool gets an optional `dry_run` argument. With `dry_run: true` nothing is sent. The answer shows the exact call that would go out, the key it would run under, whether it would be a replay or a refusal, whether it would wait for approval and whether undo would be available.

```json
{ "name": "send_email", "arguments": { "to": "customer@example.com", "subject": "Your invoice", "dry_run": true } }
```

A dry run like this is not logged.

The `preview_write` tool does the same for any write, including tools where the proxy could not add the argument. If the upstream tool has its own dry-run mode, declare it with `dryRun` and the proxy uses it. The upstream sees that call, so it is logged with status `dry_run`, and the answer gives its id. See [docs/preview-a-write.md](docs/preview-a-write.md).

## The log and undo

Every write is a row in a local log with an id like `w_3kd9x2ab`. The agent sees the id in a note at the end of each write result. You see the log with:

```sh
npx mcp-safewrite log
npx mcp-safewrite log w_3kd9x2ab
```

Undo runs an inverse that you declare. For example, voiding an invoice:

```jsonc
"create_invoice": {
  "undo": { "tool": "void_invoice", "args": { "id": "$result.id" } }
}
```

The agent calls `undo_write({ "id": "w_3kd9x2ab" })`. The proxy calls `void_invoice` with the id from the original result and records the undo as its own row.

Where no inverse exists, undo is refused and says what stays:

```jsonc
"send_email": {
  "undo": false,
  "stays": ["The email was delivered to $args.to."]
}
```

The refusal has this form, with the values filled in:

```text
[mcp-safewrite] Write <id> cannot be undone: the tool send_email is declared as not undoable. Nothing was sent.
What stays:
- The call send_email on server <server>, made <when>.
- Its arguments: <arguments>
- Its result: <result>
- The email was delivered to <the to argument>.
This list is what the log knows. Later calls may have changed these things: see recent_writes.
```

From a terminal, `mcp-safewrite undo <id> --config <file>` starts the upstream servers, runs the same undo once and prints the answer. `--dry-run` shows the inverse call and sends nothing. If the undo tool needs approval, the command waits until a person approves or rejects it, then prints the result. Ctrl-C stops the wait and leaves the request pending.

See [docs/undo-agent-actions.md](docs/undo-agent-actions.md).

## Approval

Set `"approve": true` on a tool, or `"approve": "writes"` on a server. A call to it is logged as `pending` and waits for a person.

From a terminal:

```sh
npx mcp-safewrite pending
npx mcp-safewrite approve w_3kd9x2ab
npx mcp-safewrite reject w_3kd9x2ab --reason "wrong customer"
```

Or open the local page:

```sh
npx mcp-safewrite ui
```

![The approval page: a send_email call waiting, with its arguments, an Approve button, a reason field and a Reject button](docs/img/approval-page.png)

The call waits up to 45 seconds. If nobody has decided by then, the agent gets the id and is told to call `approval_status`. After 10 minutes with no decision the request expires and nothing is sent.

The proxy that got the call keeps watching and sends it as soon as it is approved. `approve` tells you when no running proxy is watching. Then nothing is sent until something asks: the agent calls `approval_status` or makes the same call again, or, for an undo started with `mcp-safewrite undo`, you run that command again.

From a script: `npx mcp-safewrite approve <id> --force`. `approve`, `reject` and `release` refuse to run without a terminal, and `--force` is how a script that a person started runs them.

See [docs/approve-before-write.md](docs/approve-before-write.md).

## How it decides what is a read

For each tool, the first match wins:

1. The config: the tool's own `kind`. Then a tool entry with `approve: true`, `unique`, `undo`, `lookup`, `dryRun` or `stays` makes the tool a write. Then the server's `reads` and `writes` globs.
2. A shipped preset for a recognised server.
3. The tool's `readOnlyHint: true` annotation. Set `trustAnnotations: false` on a server to ignore it.
4. Otherwise it is a write.

A tool the proxy has treated as a write does not become a read because the server later marks it read-only. It stays a write until the proxy restarts, and a warning is printed.

Reads are passed through byte for byte and are not logged. Writes keep their upstream annotations, so client permission prompts still work.

Most servers mark few tools as read-only, so many reads are treated as writes. That is safe but adds log rows. One line fixes it:

```json
"reads": ["get_*", "list_*", "search_*"]
```

The identical-call rule skips tools whose name starts with a read word such as `get`, `list`, `search` or `find`, so a read the proxy could not classify is never answered from memory.

## Config reference

One JSON file, comments allowed. `servers` has the same shape as `mcpServers` in client configs, and `mcpServers` is accepted too. Full reference with examples: [docs/configuration.md](docs/configuration.md).

| Field | Where | Meaning | Default |
|---|---|---|---|
| `command`, `args`, `env`, `cwd` | server | Start a stdio server | |
| `url`, `headers` | server | Connect to a streamable HTTP server | |
| `preset` | server | Preset name, or `false` for none | detect |
| `reads`, `writes` | server | Globs of tool names | |
| `trustAnnotations` | server | Use `readOnlyHint` | `true` |
| `approve` | server | `"writes"`: every write waits for a person | `false` |
| `inject` | server | Add `idempotency_key` and `dry_run` to write schemas | `true` |
| `scope` | server | A shared name, so two projects share keys for this server | server name plus config file or start directory |
| `kind` | tool | `"read"` or `"write"` | |
| `unique` | tool | Argument names that make a call unique | |
| `approve` | tool | Wait for a person | `false` |
| `dryRun` | tool | The upstream's own dry-run argument or tool | |
| `undo` | tool | Inverse tool, restore pair, or `false` | none |
| `stays` | tool | What stays after this write, shown when undo is refused | |
| `lookup` | tool | A read that tells whether a lost write happened. `settle` is how long "not found" is not yet believed | `settle`: `60s` |
| `redact` | tool | Extra argument names never written to disk | |
| `note` | tool | One sentence added to the tool description | |
| `timeout` | top, server, tool | How long to wait for an upstream answer | `5m` for writes |
| `dedupeWindow` | top, server, tool | Identical-call window, `0` is off | `10m` |
| `keyWindow` | top, server, tool | How long an `idempotency_key` is remembered. A duration or `"forever"` | `24h` |
| `state` | top | Directory of the SQLite file | `~/.mcp-safewrite` |
| `retention` | top | `"30d"`, `"forever"` | `30d` |
| `approval.wait` | top | How long one call waits for a decision | `45s` |
| `approval.timeout` | top | When a pending request expires | `10m` |
| `notes` | top | Add the write id note to write results | `true` |

A server's `args`, `env`, `url` and `headers` may use `${VAR}` to read the proxy's environment. A missing variable stops startup and names the variable. In a config file, a stdio server gets only a minimal default environment plus its `env`, so list every variable it needs there.

## The proxy's own tools

| Tool | What it does |
|---|---|
| `recent_writes` | Lists recent writes, newest first, with id, status, arguments and whether undo is available. Optional `limit`, `status`, `server`, `include_dry_runs`. Also names servers that are not connected |
| `undo_write` | Undoes one write by id. `dry_run: true` shows the inverse call and sends nothing |
| `approval_status` | Waits again for a pending approval and returns the outcome |
| `preview_write` | Shows what a write would do without sending it |
| `resolve_write` | Settles a write with a lost answer: `outcome` is `happened` or `did_not_happen` |

If an upstream tool has the same name as one of these, the upstream tool is exposed as `<server>_<tool>`.

## Commands

| Command | What it does |
|---|---|
| `mcp-safewrite --config FILE` | Runs the proxy from a config file. Your MCP client starts this |
| `mcp-safewrite [--name NAME] [--preset NAME] -- <server command>` | Runs the proxy in front of one server |
| `mcp-safewrite check (--config FILE \| -- <server command>)` | Prints what the proxy decided for each tool, then exits |
| `mcp-safewrite undo <id> [--dry-run] (--config FILE \| -- <server command>)` | Undoes one write. Waits if the undo needs approval |
| `mcp-safewrite pending [--json]` | Lists the calls that wait for approval |
| `mcp-safewrite approve <id> [--yes] [--force]` | Approves a waiting call. `--yes` skips the question |
| `mcp-safewrite reject <id> [--reason TEXT] [--force]` | Rejects a waiting call. Nothing is sent |
| `mcp-safewrite release <id> [--force]` | Frees the key of a finished write, so the same call can be sent again |
| `mcp-safewrite log [<id>] [--limit N] [--server S] [--tool T] [--status X] [--json]` | Recent writes, or one write in full |
| `mcp-safewrite resolve <id> happened\|not-happened` | Settles a write whose answer was lost |
| `mcp-safewrite ui [--port N]` | Serves the local page for approve, reject, resolve and release |

Every command takes `--state DIR` when the log is not in the default place, and answers `--help`. The commands from `pending` down work on the log file and need no running proxy. `log` and `pending` do not create a log where there is none. `approve`, `reject` and `release` are for a person: they refuse to run without a terminal, and `--force` lets a script that a person started run them.

## How this differs from what MCP already has

- Tool annotations such as `idempotentHint` and `destructiveHint` are hints. They do not stop a second call. The proxy uses `readOnlyHint` to classify and passes all annotations through.
- Client permission prompts ask inside the client, per call, while someone is watching. Approval here is stored, works when nobody is at the client, and can be decided from another terminal or the local page.
- Elicitation also asks inside the client. The proxy does not use it.
- The Tasks extension lets a client call now and fetch the result later. Client support is thin. `approval_status` is the portable form for now.
- The spec has nothing for idempotency keys, dry run or undo. The 2026-07-28 revision removed stream resumability, so a broken stream loses the request and the client sends it again with a new id. That makes duplicate writes more likely.

## Limits

- A call that failed may still have done part of its work upstream. Failure frees the key, so a retry runs again. The failure note says this.
- Undo works only where you declared an inverse, or a preset did. Everything else is refused with a list of what stays.
- Restore undo cannot see a change by someone else that lands between the write and the proxy's read right after it. That change is taken as part of the write, and undo puts the old value back over it. The proxy sits outside the server and cannot close this gap. Use restore undo for values one agent owns.
- A write whose answer was lost and that was settled by a `lookup` or by hand has no answer of its own. An undo that needs `$result` is refused for it and must be done by hand.
- After a lost answer, a `lookup` that does not find the write is believed only 60 seconds after the call was sent (`lookup.settle`). Until then a retry is not sent and is told to ask again.
- A declared `unique` rule wins over an `idempotency_key`. Without one, an agent that sends a fresh key on purpose gets a second write. The refusal for different arguments says that a new key makes a second write.
- An `idempotency_key` is remembered for 24 hours. After that the same key with the same arguments is sent again. Set `"keyWindow"` (a duration or `"forever"`) at the top, on a server or on a tool to change it. A declared `unique` key never expires.
- Write tools are listed without their `outputSchema`. The proxy answers some calls to a write tool itself (a preview, a pending approval, a refusal) and adds a note to the rest, so the upstream's output schema no longer describes every answer. Read tools keep theirs.
- When a write result has structured content, the proxy adds one key to it, `mcp_safewrite`, with the note, the write id, `replayed` and `undo_available`. Some clients show the model only the structured content, so the note has to be there too.
- In zero-config mode the server name comes from the command, for example `mcp-server-memory`, and `--name` sets it. Keys and the proxy's own tools are scoped by that name plus the directory the proxy was started in. A client that starts every server in the same directory gives two same-named servers one scope. Use `--name`, or a config file, to keep them apart.
- An approved call whose arguments held redacted values can only be sent by the proxy process that received it. If that process stopped before the approval, the call fails with a sentence that says so, and nothing is sent.
- A `unique` rule on a tool without undo holds until a person runs `mcp-safewrite release <id>`. The agent is told that command and cannot run the release itself.
- Approval is a seat belt. `approve`, `reject` and `release` refuse to run without a terminal, but an agent with a shell can pass `--force`. Do not rely on it against an agent that has shell access and wants to get around it.
- Upstream servers that need an OAuth sign-in are refused with an explanation. Use a static token header if the server offers one, or run an OAuth bridge such as `mcp-remote` as a stdio upstream.
- Upstream servers that ask the user for input in the middle of a call (elicitation, sampling or roots) are not supported. The call ends with an error that says so.
- Secrets are redacted before they reach disk. A replayed result is the stored, redacted copy, so it can differ from the original. Results over 256 KB are stored cut, and images and audio are stored as size and digest only. A replay says what is missing.
- The log is on one machine. Two proxies on the same machine share it. Two machines do not.
- The client side is stdio only. There is no HTTP listener for agents.
- The 10-minute identical-call rule treats two identical write calls within 10 minutes as one. If you really meant to send the same thing twice, the second is answered from the log. The agent can send a new `idempotency_key` to run it again on purpose. Turn the rule off with `"dedupeWindow": 0` at the top, on a server or on a tool.
- Tested with the reference servers and local stub servers. Presets for hosted services are written from published tool lists. Each preset states what it was tested against.

## Where state lives

One SQLite file, `~/.mcp-safewrite/state.db`. The directory is mode 0700 and the file 0600. Set `MCP_SAFEWRITE_HOME` or `"state"` in the config to move it.

It holds the write log with redacted arguments and results. After 30 days arguments and results are deleted. Rows that still hold a caller or declared key keep the key and its digest, so "one invoice per order" still holds.

Every project on the machine uses this one file by default. Rows are kept apart by scope: the server name plus the absolute path of the config file, or without a config file the directory the proxy was started in. A key in one project does not answer a call in another, and the agent's `recent_writes`, `undo_write`, `approval_status` and `resolve_write` see only their own project's rows. The CLI and the local page show every row with its scope. To share keys for a server between two projects on purpose, give it the same `"scope": "name"` in both configs. A file written by an older version is upgraded in place, and its rows still hold their keys.

To delete everything, stop your clients and remove the directory:

```sh
rm -rf ~/.mcp-safewrite
```

## More

- [AGENTS.md](AGENTS.md): for an agent connected through the proxy
- [docs/how-it-works.md](docs/how-it-works.md): row states and keys
- [docs/duplicate-charges.md](docs/duplicate-charges.md), [docs/duplicate-emails.md](docs/duplicate-emails.md)
- [docs/servers.md](docs/servers.md): shipped presets
- [docs/hosted.md](docs/hosted.md): a possible hosted version, not built

## License

Apache-2.0. See [LICENSE](LICENSE).
