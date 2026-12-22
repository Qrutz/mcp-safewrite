# mcp-safewrite: design note

Written before the build. This is the contract every part of the code follows.
`src/types.ts` holds the same contract as TypeScript.

## What it is

An MCP proxy. The agent connects to the proxy. The proxy connects to the MCP
servers the user already runs. Reads pass through. Writes gain repeat safety,
dry run, a log with undo, and approval.

```
agent client  --stdio-->  mcp-safewrite  --stdio / streamable HTTP-->  upstream servers
                               |
                          SQLite file (~/.mcp-safewrite/state.db)
                               |
                 CLI and local web page (approve, reject, release, log)
```

## 1. Transports and auth

- **Client side:** stdio only. All four target clients (Claude Code, Claude
  Desktop, Cursor, Codex) launch stdio servers. Served with the SDK's
  `serveStdio`, so both protocol eras work (2025-11-25 and 2026-07-28).
  No HTTP listener for agents on day one.
- **Upstream side:** stdio (command, args, env) and streamable HTTP (url,
  headers). If streamable HTTP fails with a 4xx on connect, legacy SSE is tried
  once. The client uses `versionNegotiation: "auto"`.
- **Auth on day one:** environment variables for stdio servers and static
  headers for HTTP servers. Values may reference the proxy's own environment as
  `${VAR}`. A missing variable is an error at startup that names the variable.
- **OAuth-protected servers:** refused. On a 401 with an OAuth challenge the
  proxy says: this server needs an OAuth sign-in, mcp-safewrite does not run
  that flow, use a static token header if the server offers one, or run the
  server through a stdio bridge that does OAuth (for example `mcp-remote`) and
  list that as a stdio upstream.
- A server that fails to connect does not stop the proxy. Its tools are absent
  and the reason is on stderr and in the `safewrite_status` line of
  `recent_writes`.

## 2. How the agent passes a key and asks for a dry run

The model controls only a tool's `arguments`. No client lets the model set
`_meta`. So:

- Every write tool gets two extra optional properties in its `inputSchema`:
  `idempotency_key` (string) and `dry_run` (boolean). The proxy strips them
  before forwarding. Property names without a leading underscore are legal in
  every client and are the names models already know.
- If the upstream schema already has `idempotency_key`, the proxy uses the value
  as its key and also forwards it. If the upstream schema already has `dry_run`
  (or the config names another native argument), that is a native dry run, see
  section 5.
- Models often write `dryRun`. When the upstream schema has no property of that
  name, the proxy takes `dryRun` out of the arguments and reads it as `dry_run`.
- If the upstream schema has a root `anyOf` / `oneOf` / `allOf`, or is not an
  object schema, nothing is injected. The tool still gets declared uniqueness,
  the zero-config rule, the log, undo and approval.
- A companion tool, `preview_write({tool, arguments})`, previews any write. It
  works when injection is off or impossible.
- `inject: false` in the config turns injection off for a server.
- Write tools are listed without their `outputSchema`. The proxy answers some
  calls to a write tool itself (a preview, a pending approval, a refusal) and
  adds a note to the rest, so the upstream's output schema no longer describes
  every answer. A dry run and a pending approval are ordinary answers, not
  errors. A rejection, an expiry, a refusal and a failure are errors.
- Read tools are passed through byte for byte: schema, output schema,
  annotations, result.
- Upstream annotations are preserved on every tool, because clients use them
  (Codex prompts for tools not marked read-only).

## 3. Read or write

For each tool, first match wins:

1. Config: the tool's own `kind`. Then a tool entry that sets `approve: true`,
   `unique`, `undo`, `lookup`, `dryRun` or `stays` makes the tool a write: those
   settings only make sense for a write, and an upstream annotation must not
   switch approval off. Then the server's `reads` and `writes` globs.
2. A shipped preset for a recognised server.
3. Annotation `readOnlyHint: true` means read (`trustAnnotations: false` on a
   server turns this off).
4. Otherwise: write.

One-line override: `"reads": ["get_*", "list_*"]`.

A tool that this proxy process has classified as a write does not become a read
because its annotation changed in a later `tools/list`. It stays a write until
the proxy restarts, and one warning line is printed. A change from read to
write is applied at once.

## 4. Repeat safety

Every write is a row in the log. A row may hold a **key**, scoped to one tool on
one server in one **scope**. A unique index on `(scope, server, tool, key)` over
rows that hold a key decides who runs. There is no read before the write to
lose a race in.

**Scope.** The default state directory is shared by every project on the
machine, and two projects can have a server of the same name (in zero-config
mode the name comes from the command). So a server's scope is its name plus
where it is configured: the absolute path of the config file, or in zero-config
mode the directory the proxy was started in. Two proxies started from the same
config file share keys. Two projects do not. The row stores a short HMAC of
this (`scope`) and the readable form (`scope_label`). A server field
`"scope": "shared-name"` replaces the second part, for people who want two
projects to share keys for a server. `recent_writes`, `undo_write`,
`approval_status` and `resolve_write` see only the rows of the proxy's own
scopes. The CLI and the web page see every row and show its scope. Rows written
before scopes existed have the empty scope and count for every proxy that has a
server of that name.

Where the key comes from, first match wins:

1. **Declared:** the tool's `unique` list, for example `["order_id"]`. The key
   is a digest of those argument values. A scalar counts by its text, so `1042`
   and `"1042"` are the same order. If any named argument is missing or empty,
   no key is derived from the declaration. A declared key never expires.
2. **Caller:** `idempotency_key` in the call. It is remembered for `keyWindow`
   (default 24 hours, `"forever"` allowed; top level, per server, per tool).
   After that the same key is a new call, exactly as an automatic key lets go
   after its window. A model that reuses a key name for a new, intended write
   the next day must not get a silent replay.
3. **Automatic (zero config):** a digest of the whole argument object, held for
   `dedupeWindow` (default 10 minutes). After the window the same call is sent
   again. Skipped for tools whose name looks like a read (`get`, `list`, `read`,
   `search`, `find`, `query`, `fetch`, `show`, `describe`, `check`, `count`,
   `status`, `view`, `lookup`, `whoami`, `ping`, `echo` as the first word of
   the name) so that a read the proxy could not classify is never answered
   from memory. `dedupeWindow: 0` turns it off.

Rules, each a decision:

- **Same key, same arguments:** the first row is the answer. The result is the
  stored result plus a note that starts with "Nothing was sent", says how long
  ago the first call was made and names its write id, and says how to send it
  again on purpose (a new `idempotency_key`). For a declared rule the hint is
  picked by what is true for the row: when the row can be undone now, undo it
  with `undo_write` and send again. When it cannot, a person frees the rule with
  `mcp-safewrite release <id>`. `undo_write` is never named for a row that cannot
  be undone.
- **Same key, different arguments:** refused with a sentence. For a declared key
  the sentence states the rule ("runs once per order_id "O-1001", and write
  w_x already ran for it").
- **First call still running:** the second caller waits for it and gets the same
  result, marked replayed. Same process or another process.
- **Failed call frees its key.** Failed means the upstream answered with an
  error (`isError: true` or a JSON-RPC error) or the call was never sent. A
  failed call may still have written part of its work upstream. The note says so.
- **Rejected or expired approval frees the key.** So does an undone write.
- **A person can release a key.** `mcp-safewrite release <id>`, or the button on
  the local page. The write stays in the log as `ok` and stops holding its key,
  so the same call can be sent again. Who and when go into the row's detail. It
  is the way out for a declared rule on a tool with no undo. Refused for a row
  that holds no key, and for `running`, `pending`, `approved` and `unknown`
  rows, which have their own commands. Person only: the same terminal rule as
  `approve`. The agent has no tool for it.
- **A dry run never takes a key and is never answered from one.** It does say
  when the real call would be a replay.
- **How long a key lasts.** A declared key has no expiry. A caller key lasts
  `keyWindow` (24 hours). An automatic key lasts `dedupeWindow` (10 minutes).
  These windows apply to a finished write only. A write whose outcome is
  `unknown` keeps its key until it is resolved, whatever kind of key it is: the
  same call is never sent over an open question on a timer.

### The lost answer

The upstream got the call and no answer came back: timeout, connection dropped,
or the proxy died mid-call. The row becomes `unknown` and **keeps its key**.

- The proxy does not abandon a write when the client gives up. If the client
  cancels or disconnects, the proxy keeps waiting for the upstream (up to the
  tool's `timeout`, default 5 minutes) and records the answer when it comes. A
  retry in the meantime joins the wait.
- A retry that hits an `unknown` row is **not sent**. If the tool declares a
  `lookup` (a read tool and how to tell the write happened), the proxy runs it.
  Found means the row becomes `ok` and the retry gets the lookup's answer,
  marked as a replay. "Found" settles at any time.
- "Not found" right after the call was sent proves nothing: the upstream may
  still be working on it. It frees the key and sends the call again only when
  the settle time has passed since the call was sent (`lookup.settle`, default
  60 seconds). Before that the answer is: the outcome is still unknown, the
  lookup did not find it yet, ask again in N seconds. Nothing is sent.
- The lookup's answer is stored next to the row, not as its result. The call's
  own answer stays lost (see undo, section 6).
- Without a `lookup`, the retry is refused with what is known, and the agent or
  the person settles it: `resolve_write({id, outcome: "happened" | "did_not_happen"})`
  or `mcp-safewrite resolve <id> happened|not-happened`.
- On startup, and whenever a row is looked at, a `running` row whose proxy
  instance no longer heartbeats is turned into `unknown`.
- A proxy never calls itself dead, and never treats a row as lost while its own
  send of that row is still waiting for the answer. A clock jump (laptop sleep,
  NTP step) makes every heartbeat look old at once. So another instance is
  called dead only when its heartbeat was already old at the previous look of
  the same process, at least one and a half heartbeat periods earlier. After a
  gap a process also writes its own heartbeat first.
- If the answer came and the log cannot record it (disk full, file locked), the
  proxy tries a few times with a pause. If that fails, it keeps the outcome in
  memory for the caller and for repeats, says so loudly on stderr, tells the
  caller that the write was sent and could not be logged, and tries again on
  every heartbeat.

### Concurrency

SQLite in WAL mode, `BEGIN IMMEDIATE` for every state change, a unique partial
index as the backstop. Two identical calls at the same moment, in one proxy or
two, produce one upstream call. In one process the second caller awaits the
first caller's promise. Across processes it polls the row.

## 5. Dry run

`dry_run: true` or `preview_write`:

- **Default:** nothing is sent, and the answer is not an error. The answer is the exact call that would go out
  (server, tool, arguments after stripping), the key it would run under and
  where that key comes from, whether it would be a replay or a refusal, whether
  it would wait for approval, and one statement about undo of the real call:
  through which tool, that none is declared, that the tool is declared as not
  undoable, or for a restore rule that it depends on the value before the
  write. Not logged.
- **Native:** if the config or preset declares `dryRun: {arg, value}` or
  `dryRun: {tool, args}`, the proxy calls the upstream in that mode and says so:
  "the upstream tool's own dry-run mode was used; the upstream saw this call".
  A native dry run is logged with status `dry_run` and takes no key. The answer
  says it was logged and gives the id. There is nothing in it to undo.
- Dry run on a read tool is refused with a sentence (nothing to preview).

## 6. Log and undo

Every write row stores: id (`w_` + 8 chars), time, server, tool, arguments,
result, status, key and its source, and undo links. Reads are not logged.

**Undo** is its own row (`kind: "undo"`, `undoes: <id>`). It runs the declared
inverse through the same pipeline, so approval and the lost-answer rules apply.

- `undo: {tool, args}`: call the inverse tool. Arguments are a template over
  `$args` (the original arguments), `$result` (structured content, or the first
  text block parsed as JSON), `$result_text`, `$prior` and `$lookup`.
- A write that was settled by the lookup tool or by hand has no answer of its
  own. An undo whose template uses `$result` or `$result_text` is refused for
  such a row: the sentence says the original answer was lost and the undo must
  be done by hand. A template may use `$lookup` (the lookup tool's answer) and
  `$args`. Whoever writes `$lookup` into an undo rule vouches that the lookup
  finds the object this call made, and no other.
- `undo: {restore: {read, write}}`: before the write, the proxy calls `read`
  and stores the answer as `$prior`. After the write it calls `read` again and
  stores that as the `after` snapshot. Undo reads once more: if the current
  value differs from `after`, something else changed it since, and undo is
  refused with that reason. Otherwise it calls `write` with the prior value.
  Snapshots that are JSON text are compared as JSON, so key order and spacing
  do not count as a change.
- **Limit, not fixable from outside the upstream:** the `after` snapshot is read
  after the write answered. A change by someone else that lands between the
  write and that read is taken as part of the write. Undo then does not see it
  and puts the prior value back over it. The same holds for a change that lands
  between the `$prior` read and the write. Use restore undo for values that one
  agent owns, not for values that many writers change at the same moment.
- A template value that cannot be resolved refuses the undo and names the value.
- No inverse declared, or `undo: false`: undo is refused. The answer lists what
  stays: the call that was made, when, with what, and any `stays` sentences from
  the config ("The email was delivered to $args.to"). The list ends by saying
  that it is what the log knows, and that later calls may have changed things.
- Only a write with status `ok` can be undone. `unknown` is refused until it is
  resolved. A dry run, a failed call and a pending call have nothing to undo.
- Undo twice is refused and names the first undo. A unique index on `undoes`
  over live undo rows makes two concurrent undos one.
- A failed undo leaves the original as it was and can be tried again. An undo
  with a lost answer is `unknown` and blocks a second undo until resolved.
- An undone write frees its key.
- An undo cannot be undone. The answer says to run the original call again.
- `undo_write({id, dry_run: true})` shows the inverse call and sends nothing.

## 7. Approval

`approve: true` on a tool, or `approve: "writes"` on a server.

- The call is logged as `pending`, takes its key, and waits. Duplicates of a
  pending call join the same request.
- A person decides out of band: `mcp-safewrite approve <id>`,
  `mcp-safewrite reject <id> --reason "..."`, or the local page from
  `mcp-safewrite ui`. Both write the decision to the row. The proxy sees it by
  polling the row.
- The call waits up to `approval.wait` (default 45 seconds, under the shortest
  client tool timeout). Approved in time: the call is sent and the agent gets the
  result. Rejected: the agent gets the rejection and the reason. Still pending:
  the agent gets the id and is told to call `approval_status({id})`, which waits
  again.
- After the wait, the proxy that made the request keeps watching and sends the
  call as soon as it is approved. If that proxy is gone, nothing is watching.
  The approve command and the page check the heartbeat of the row's instance
  and say so, with what sends the call: the agent asking (`approval_status`, or
  the same call again), or for an undo started from the CLI, the same undo
  command again. Sending is one atomic claim (`approved` to `running`), so it
  happens once.
- `mcp-safewrite undo <id>` on a tool that needs approval waits in the terminal
  until the request is approved (then it sends and prints the result), rejected
  or expired. Ctrl-C leaves the request pending. Its messages name commands,
  not agent tools. A process that joins a pending undo builds the undo's
  arguments again from the original write, so it can send the undo even when
  the log holds a redacted copy.
- `approval.timeout` (default 10 minutes): the request becomes `expired`. That
  is an outcome the agent is told in words. Nothing was sent. The key is freed.
- The approve, reject and release commands refuse to run without a terminal (so an agent's shell
  does not approve its own call by accident). `--force` overrides it. This is a
  seat belt, not a lock: an agent with a shell can pass `--force`.

Not used: MCP elicitation. It asks inside the same client that runs the agent,
needs two code paths across protocol eras, and nobody answers it in unattended
runs. Clients also already have their own per-call permission prompts.

## 8. What is stored, for how long, and redaction

- One SQLite file. Default `~/.mcp-safewrite/state.db`, directory mode 0700,
  file 0600. `MCP_SAFEWRITE_HOME` or `"state"` in the config moves it.
- Before anything reaches disk, arguments, results and prior values are
  redacted: values under key names that look secret (`password`, `secret`,
  `token`, `api_key`, `authorization`, `credential`, `private_key`, `cvv`,
  `card_number`, ...), values that look like bearer tokens, common API key
  shapes and payment card numbers. Per tool, `redact: ["field"]` adds names.
  A value under a secret-looking name is hidden whatever its type (text,
  number, object, list). True and false stay, and so do counters such as
  `max_tokens`. Card numbers are 13 to 19 digits that pass the Luhn check, as
  text or as a JSON number. Inside any text, `name=value`, `name: value` and
  `"name": "value"` are hidden when the name looks secret.
- A redacted value does not appear in any other column either: not in the key
  label, the detail or a note.
- An argument named `__proto__`, `constructor` or `prototype` is stored and
  shown like any other argument.
- Everything printed to a terminal or shown on the page has control characters
  replaced and invisible characters (bidi overrides and isolates, zero-width
  characters) written as their codes, so what a person reads is what is sent.
  `--json` output escapes them as `\uXXXX`.
- The request digest is an HMAC of the unredacted arguments with a random
  per-install secret, so equal calls compare equal and the digest does not
  reveal a short secret.
- A replayed result is the stored, redacted result. An undo that needs a
  redacted value is refused and says which value.
- Results over 256 KB are stored cut, with size and digest. Binary blocks
  (images, audio) are stored as type, size and digest. A replay of such a
  result says what is missing.
- Retention: 30 days by default (`retention: "30d"`, `"forever"` allowed).
  After that, arguments and results are deleted. A row that still holds a
  caller or declared key keeps its key and digest, so "one invoice per order"
  still holds. Rows with an automatic key or no key are deleted whole.

## 9. Tool lists, names, large results

- On upstream `tools/list_changed` the proxy refetches, reclassifies and tells
  the client. A user config that names a tool that does not exist is a warning
  on stderr, not an error. A preset that has settings for a tool this server
  version does not have prints nothing (versions differ). `check` shows those
  tools in one line.
- Names are unchanged when unique. If two servers have a tool with the same
  name, or a tool collides with one of the proxy's own, each colliding tool is
  exposed as `<server>_<tool>`. A warning is printed if a name passes 60
  characters (Cursor's limit).
- Own tools: `recent_writes`, `undo_write`, `approval_status`, `preview_write`,
  `resolve_write`.
- Results are streamed through unmodified in size. Only the stored copy is cut.
- Write results get one extra text block at the end: the write id and whether
  undo is available. `notes: false` turns it off for fresh writes. A replay and
  a recovered result always carry their note.
- Some clients (Claude Code 2.1.346) show the model only `structuredContent`
  when a result has it, and drop the content blocks. So when a write result has
  structured content, the proxy adds one key to a copy of it, `mcp_safewrite`:
  `{ note, write_id, replayed, undo_available }`. `note` is the sentence of the
  text block. The upstream's object and the stored object are never changed.
  With `notes: false` the key is still added on replays and recoveries, and
  left out on fresh writes.
- Resources and prompts are passed through (list, read, get). No subscriptions.
- Progress notifications from upstream are forwarded.

## 10. Config

One JSON file (comments allowed). `mcp-safewrite --config safewrite.json`.
The `servers` section has the same shape as `mcpServers` in client configs, and
`mcpServers` is accepted as an alias.

```jsonc
{
  "servers": {
    "billing": {
      "command": "npx", "args": ["-y", "billing-mcp"],
      "env": { "BILLING_KEY": "${BILLING_KEY}" },
      "reads": ["get_*", "list_*"],
      "tools": {
        "create_invoice": {
          "unique": ["order_id"],
          "approve": true,
          "undo": { "tool": "void_invoice", "args": { "id": "$result.id" } },
          "lookup": { "tool": "find_invoice", "args": { "order_id": "$args.order_id" } }
        }
      }
    }
  }
}
```

Zero config: `mcp-safewrite -- <the command you already run>` wraps one stdio
server. The server name comes from the command (for example
`mcp-server-memory`), keys and the log are scoped by that name, and `--name`
sets it. It gives the log, in-flight and lost-answer protection, and the
10-minute identical-call rule. A preset is applied when the server is recognised
by its `serverInfo.name` or its npm package name.

## 11. What the protocol already gives, and what we do not rebuild

- Annotations: used for classification and passed through.
- Client permission prompts and elicitation: in-client confirmation exists. We
  add an out-of-band approval that persists and works unattended.
- Tasks extension (`io.modelcontextprotocol/tasks`): call now, fetch later.
  Approval could ride on it once clients support it. Today `approval_status`
  is the portable form.
- Nothing in the spec covers idempotency keys, dry run or undo. The 2026-07-28
  revision removed SSE resumability and re-sends `tools/call` in multi round
  trip flows, so duplicate writes are more likely, not less.

## 12. Hosted later, not blocked now

Ids are random, not counters. Every state change is a row transition any
process can make. Time is UTC milliseconds. The store sits behind one
interface. See `docs/hosted.md`.

## Code map and lanes

```
src/types.ts          the contract (architect)
src/core/             store, keys, pipeline, dry run, undo, approval, own tools, redaction
src/config/           file loading, validation, presets, classification
src/upstream/         connections to upstream servers
src/proxy/            the server the agent talks to: tool list, schema injection, naming
src/cli/              run, approve, reject, release, pending, log, resolve, undo, ui
src/ui/               the local approval page
presets/              shipped server configs (JSON)
test/                 stubs, harness, unit and end-to-end tests
```
