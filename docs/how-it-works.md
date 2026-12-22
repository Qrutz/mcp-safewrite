# How it works

The agent's client starts mcp-safewrite over stdio. mcp-safewrite connects to each upstream server over stdio or streamable HTTP and lists their tools as its own, plus five tools of its own.

```
agent client  --stdio-->  mcp-safewrite  --stdio / streamable HTTP-->  upstream servers
                               |
                          SQLite file (~/.mcp-safewrite/state.db)
                               |
                 CLI and local web page (approve, reject, release, log)
```

## Reads

A tool classified as a read is passed through byte for byte: schema, annotations and result. It is not logged.

## Writes

A write tool keeps its upstream input schema and annotations. It is listed without its `outputSchema`: the proxy answers some calls itself (a preview, a pending approval, a refusal) and adds a note to the rest, so that schema no longer describes every answer. Two optional properties are added to its schema, `idempotency_key` and `dry_run`. They are removed before the call is forwarded. They are not added when the schema has a root `anyOf`, `oneOf` or `allOf`, is not an object schema, or the server has `inject: false`.

Each write call becomes one row in the log. The row has an id (`w_` plus 8 random characters), the server, tool, redacted arguments, redacted result, a status, and maybe a key.

## Keys

A key is scoped to one tool on one server in one scope. A unique index in SQLite over the rows that hold a key decides which call runs.

The scope is the server name plus where the server is configured: the absolute path of the config file, or in zero-config mode the directory the proxy was started in. In zero-config mode the server name comes from the command, for example `mcp-server-memory` for `npx -y mcp-safewrite -- mcp-server-memory`, and `--name` sets it. Two proxies started from one config file share keys. Two projects that share the default state directory do not, even with a server of the same name. A server field `"scope": "name"` replaces the second part, so two projects that both set it share keys for that server. The agent's `recent_writes`, `undo_write`, `approval_status` and `resolve_write` see only rows of the proxy's own scopes. The CLI and the local page see every row and show its scope.

The first match gives the key:

| Source | Where it comes from | Expires |
|---|---|---|
| unique | a digest of the arguments named in `unique` | no |
| caller | `idempotency_key` in the call | after `keyWindow`, default 24 hours (`"forever"` allowed) |
| auto | a digest of the whole argument object | after `dedupeWindow`, default 10 minutes |

The automatic key is skipped for tools whose name starts with a read word (`get`, `list`, `read`, `search`, `find`, `query`, `fetch`, `show`, `describe`, `check`, `count`, `status`, `view`, `lookup`, `whoami`, `ping`, `echo`). For `unique`, a number and its text are the same value, and a missing or empty argument means no key is made.

## Row states

| Status | Meaning | Holds its key |
|---|---|---|
| `pending` | Waiting for a person | yes |
| `approved` | Approved, not yet sent | yes |
| `running` | Sent, waiting for the answer | yes |
| `ok` | Answered without error | yes, until undone, released, or its window passed |
| `failed` | Answered with an error, or never sent | no |
| `unknown` | Sent, no answer came back | yes, until resolved |
| `rejected` | A person said no. Nothing was sent | no |
| `expired` | Nobody decided in time. Nothing was sent | no |
| `dry_run` | A native dry run | never takes one |

## What frees a key

- The upstream answered with an error, or the call was never sent.
- A person rejected the approval, or it expired.
- The write was undone.
- A person released it with `mcp-safewrite release <id>` or the button on the local page. The write stays `ok` in the log, and who released it and when is added to its detail. This is the only way to run a call again when a `unique` rule holds it and the tool has no undo. It works on a finished write that holds a key. A `running`, `pending`, `approved` or `unknown` row is refused, and the refusal names the command for that state.
- An `unknown` row was resolved as `did_not_happen`, or its `lookup` found nothing after the settle time (`lookup.settle`, 60 seconds from when the call was sent).
- An automatic key's window passed (`dedupeWindow`), or a caller key's window passed (`keyWindow`). This applies to a finished write only. An `unknown` row keeps its key until it is resolved.

## A repeat call

| The key's row is | The repeat gets |
|---|---|
| `ok`, same arguments | The stored result with a note that nothing was sent and how old the first call is |
| any, different arguments | A refusal that names the earlier write |

For a `unique` rule the note and the refusal end with the way to run the call again, picked by what is true for that row. If the row can be undone now: undo it with `undo_write`, then send again. If it cannot: "This write cannot be undone through the proxy. A person can free the rule with: mcp-safewrite release <id>". `undo_write` is never named for a row that cannot be undone. The other rows:

| The key's row is | The repeat gets |
|---|---|
| `running` | It waits for the first call and gets the same result |
| `pending` or `approved` | It joins the same approval request |
| `unknown` | The `lookup` runs if declared. Found: the lookup's answer, marked as a replay. Not found before the settle time: not sent, ask again. Without a lookup: a refusal with what is known |

Two identical calls at the same moment produce one upstream call, in one proxy process or two on the same machine. In one process the second caller waits on the first. Across processes it polls the row. Every state change runs in `BEGIN IMMEDIATE` with SQLite in WAL mode.

## A lost answer

If the client cancels or disconnects, the proxy keeps waiting for the upstream, up to the tool's `timeout`. If no answer comes, the row is `unknown`. A `running` row whose proxy no longer sends heartbeats becomes `unknown` when the proxy starts or the row is read. A proxy never calls itself dead. After a clock jump or a sleep, another proxy is called dead only when its heartbeat was already old at the look before, so a live proxy gets time to write a new one. See [lost-answers.md](lost-answers.md).

## Undo

An undo is its own row with `kind: "undo"` that points at the original. It goes through the same path, so approval and the lost-answer rules apply. Only one live undo per write is allowed, by a unique index. Only an `ok` write can be undone. See [undo-agent-actions.md](undo-agent-actions.md).

## Approval

A row that needs approval starts as `pending`. A person changes it to `approved` or `rejected` through the CLI or the local page, which write to the same file. The proxy polls the row. Sending is one atomic change from `approved` to `running`, so it happens once even if two proxies watch the same row. When the proxy that took the call has stopped, nothing polls, and the approval says so. The call is then sent when the agent calls `approval_status` or repeats the call, or when the same `mcp-safewrite undo` command is run again for an undo. See [approve-before-write.md](approve-before-write.md).

## Names

Tool names are unchanged when unique. If two servers have a tool with the same name, or a tool has the name of one of the proxy's own tools, each colliding tool is exposed as `<server>_<tool>`. A name over 60 characters prints a warning. When an upstream server's tool list changes, the proxy fetches it again and tells the client.

## Other traffic

Resources and prompts are passed through (list, read, get). Subscriptions are not. Progress notifications from upstream are forwarded. Write results get one extra text block at the end with the write id and whether undo is available. `notes: false` turns that off for fresh writes. A replay always carries its note.

When a write result has structured content, a copy of it gains one key, `mcp_safewrite`, an object with `note`, `write_id`, `replayed` and `undo_available`. Some clients show the model only the structured content and drop the text blocks, so the note has to be there too. With `notes: false` the key is added on replays and left out on fresh writes.
