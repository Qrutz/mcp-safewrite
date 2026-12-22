# Configuration

mcp-safewrite runs without a config file when you put it in front of one stdio server:

```sh
npx -y mcp-safewrite -- <the command you already run>
```

In this form the wrapped server keeps the whole environment the client gives the proxy. Flags before `--`:

| Flag | Meaning |
|---|---|
| `--name NAME` | The server name. Default: taken from the command, for example `server-memory` for `npx -y @modelcontextprotocol/server-memory`. |
| `--preset NAME` | Use this shipped preset. `none` applies no preset. Default: detect. |
| `--state DIR` | Directory of the log. |

`--state` also works with `--config`, where it wins over `state` in the file.

For more than one server, declared keys, undo, lookup or approval, write one JSON file and start the proxy with it:

```sh
npx -y mcp-safewrite --config /absolute/path/to/safewrite.json
```

The file is JSON with comments allowed. Unknown fields are an error that names the field and suggests the closest known name.

## Top level

| Field | Type | Default | Meaning |
|---|---|---|---|
| `servers` | object | required | Upstream servers by name. `mcpServers` is accepted as an alias. |
| `state` | string | `~/.mcp-safewrite` | Directory of the SQLite file. A relative path is relative to the config file. |
| `retention` | string | `"30d"` | How long arguments and results are kept. `"forever"` keeps them. |
| `dedupeWindow` | number or duration | `"10m"` | The identical-call window for every server. `0` turns it off. |
| `keyWindow` | number, duration or `"forever"` | `"24h"` | How long a caller `idempotency_key` is remembered. After that the same key is a new call. |
| `approval.wait` | number or duration | `"45s"` | How long one call waits for a decision before it answers "still pending". |
| `approval.timeout` | number or duration | `"10m"` | When a pending request expires. |
| `notes` | boolean | `true` | Add a note with the write id to each write result. A replay carries its note whatever this is. |
| `$schema` | string | | Ignored. Allowed so an editor can point at a schema. |

A duration is a number of milliseconds or a string like `"1500ms"`, `"90s"`, `"5m"`, `"2h"`, `"30d"`.

```jsonc
{
  "servers": { "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] } },
  "retention": "7d",
  "dedupeWindow": "2m",
  "approval": { "wait": "30s", "timeout": "1h" },
  "notes": true
}
```

## Server fields

A server has either `command` (stdio) or `url` (streamable HTTP).

| Field | Type | Default | Meaning |
|---|---|---|---|
| `command` | string | | Program to start. |
| `args` | string[] | `[]` | Its arguments. |
| `env` | object | | Environment variables for it. In a config file the server gets only a minimal default environment plus these, so list every variable it needs. |
| `cwd` | string | | Its working directory. |
| `url` | string | | Streamable HTTP endpoint. If it fails with a 4xx on connect, legacy SSE is tried once. |
| `headers` | object | | HTTP headers, for example a static token. |
| `preset` | string or `false` | detect | A shipped preset by name, or `false` for none. |
| `reads` | string[] | | Globs of tool names that are reads. |
| `writes` | string[] | | Globs of tool names that are writes. Wins over annotations and presets. |
| `trustAnnotations` | boolean | `true` | `false` ignores `readOnlyHint`. |
| `approve` | `"writes"` or `false` | `false` | `"writes"` holds every write on this server for a person. |
| `inject` | boolean | `true` | `false` does not add `idempotency_key` and `dry_run` to tool schemas. |
| `scope` | string | server name plus the config file path | Keys and the agent's view of the log are kept apart per project. Give two configs the same `scope` for a server to share its keys between them. |
| `dedupeWindow` | number or duration | top level | Identical-call window for this server. |
| `keyWindow` | number, duration or `"forever"` | top level | How long a caller `idempotency_key` is remembered on this server. |
| `timeout` | number or duration | `5m` writes, `60s` reads | How long to wait for an upstream answer. |
| `tools` | object | | Per tool settings, by upstream tool name. |
| `type` | string | | Accepted so a block copied from a client config works. `stdio`, `http`, `streamable-http`, `streamableHttp` or `sse`. It must agree with `command` or `url`. |
| `disabled` | boolean | | `true` skips the server. |

A server name may hold letters, digits, `_`, `-` and `.`, and must start with a letter or digit.

```jsonc
"billing": {
  "command": "npx", "args": ["-y", "billing-mcp"],
  "env": { "BILLING_KEY": "${BILLING_KEY}" },
  "reads": ["get_*", "list_*"],
  "approve": "writes"
}
```

## Tool fields

| Field | Type | Meaning | Example |
|---|---|---|---|
| `kind` | `"read"` or `"write"` | Overrides classification. An entry with `approve: true`, `unique`, `undo`, `lookup`, `dryRun` or `stays` and no `kind` is a write, whatever the server's annotation says. | `"kind": "read"` |
| `unique` | string[] | Argument names, dot paths allowed, whose values make the key. The key never expires. Without `undo`, only `mcp-safewrite release <id>` frees it. | `"unique": ["order_id"]` |
| `approve` | boolean | Wait for a person before sending. | `"approve": true` |
| `dryRun` | object | The upstream's own dry run. | `{"arg": "dry_run", "value": true}` or `{"tool": "validate_invoice", "args": {...}}` |
| `undo` | object or `false` | The inverse. | `{"tool": "void_invoice", "args": {"id": "$result.id"}}` |
| `stays` | string[] | What stays after this write. Shown when undo is refused. | `["The email was delivered to $args.to."]` |
| `lookup` | object | A read that tells whether a lost write happened. `settle` (default `"60s"`, counted from when the call was sent) is how long "not found" is not yet believed. | `{"tool": "find_invoice", "args": {"order_id": "$args.order_id"}, "found": "$lookup.id", "settle": "2m"}` |
| `redact` | string[] | Extra argument names whose values never reach disk. | `["iban"]` |
| `timeout` | number or duration | Upstream answer timeout for this tool. | `"90s"` |
| `dedupeWindow` | number or duration | Identical-call window for this tool. `0` is off. | `0` |
| `keyWindow` | number, duration or `"forever"` | How long a caller `idempotency_key` is remembered for this tool. | `"forever"` |
| `note` | string | One sentence added to the tool description the agent sees. | `"Use the order id as idempotency_key."` |

`undo` has three forms:

```jsonc
"undo": false
"undo": { "tool": "void_invoice", "args": { "id": "$result.id" } }
"undo": { "restore": {
  "read":  { "tool": "get_setting", "args": { "name": "$args.name" } },
  "write": { "tool": "set_setting", "args": { "name": "$args.name", "value": "$prior.value" } }
} }
```

A config entry for a tool that does not exist upstream is a warning on stderr, not an error. A preset entry for a tool this server version does not have prints nothing. `mcp-safewrite check` lists those tools in one line.

## Environment references

A server's `args`, `env` values, `url` and `headers` values can contain `${VAR}`. It is replaced with the variable from the proxy's own environment. A missing variable stops startup with a message that names it and where it is used. `${VAR:-default}` uses the default when the variable is unset or empty. Use this for every secret.

```jsonc
"headers": { "Authorization": "Bearer ${CRM_TOKEN}" },
"url": "${CRM_URL:-https://crm.example.com/mcp}"
```

Other fields, such as `command`, `cwd` and `state`, are used as written.

In the zero-config form (`-- <command>`), arguments are passed as given. Your shell has already expanded them.

## Template references

`undo`, `lookup`, native `dryRun` tool calls and `stays` take templates. A template is any JSON value. A string that is exactly one reference is replaced by the value it points to and keeps its type. A reference inside a longer string is put in as text, as in `"The email was delivered to $args.to."`. Paths use dots, and numbers index arrays. When a path goes into a text block that holds JSON, the text is parsed.

Templates come only from the config and presets. Arguments sent by the agent are never read as templates.

| Reference | Value |
|---|---|
| `$args` | The original arguments, without the proxy's own. For undo and `stays`, the stored (redacted) copy. |
| `$result` | The structured content of the result, or else its first text block. A path into the text reads it as JSON. |
| `$result_text` | The first text block of the result. |
| `$prior` | What `undo.restore.read` returned before the write, in the same form as `$result`. |
| `$lookup` | What the lookup tool returned, in the same form as `$result`. |

Which references each template can use:

| Template | References |
|---|---|
| `undo.args`, `undo.restore.write.args`, `stays` | `$args`, `$result`, `$result_text`, `$prior` |
| `undo.restore.read.args` | `$args` |
| `lookup.args` | `$args` |
| `lookup.found` | `$lookup`, `$args` |
| `dryRun.args` (tool form) | `$args`. Default: the call's own arguments. |

Examples: `"$args.order_id"`, `"$result.id"`, `"$result.items.0.id"`, `"$prior.status"`, `"$lookup.invoices.0"`.

A reference that cannot be resolved refuses the undo and names it. It never becomes an empty string. An undo that needs a value that was redacted or cut in the log is refused and names it too. In a `stays` sentence, a reference that does not resolve is left as written.

## How settings combine

- A preset's tool entry is applied first, then your config's tool entry on top of it. `redact` lists from both are joined.
- `timeout`: the tool's config entry, then the server, then the preset entry, then 5 minutes for writes and 60 seconds for reads.
- `dedupeWindow`: the tool's config entry, then the server, then the preset entry, then the top level, then 10 minutes. A tool that is a write only because nothing marked it as a read, and whose name starts with a read word, gets `0` unless its own entry sets one. Reads always get `0`.
- `keyWindow`: the tool's config entry, then the server, then the preset entry, then the top level, then 24 hours. `"forever"` at any level means a caller key never lets go.
- `approve`: the tool's config entry, then the server's `approve`, then the preset entry. Reads never wait.
- `unique`, `dryRun`, `undo`, `stays` and `lookup` apply only to writes.
- If a `unique` argument is missing or empty in a call, that call gets no declared key and falls back to the identical-call rule. A `unique` name that is not in the tool's input schema prints a warning.
- A `unique` key has no time limit. Undoing the write frees it. Warning: a `unique` rule on a tool without undo holds until a person releases it. The command is `mcp-safewrite release <id>` (add `--state DIR` when the log is not in the default place). The write stays in the log as done and stops holding its key, so the same call can be sent again. The agent is told this command in the note on a repeat and cannot run the release itself. If you want such a rule to let go by itself, do not declare `unique`: have the agent send an `idempotency_key` and set `keyWindow`.
- `idempotency_key` longer than 200 characters is refused. A key that looks like a secret is stored as a digest.

## Classification

For each tool, first match wins: the tool's `kind`, then a tool entry with a write-only setting (`approve: true`, `unique`, `undo`, `lookup`, `dryRun`, `stays`), then the server's `reads` and `writes`, then a preset, then `readOnlyHint: true`, otherwise write.

A tool the running proxy has classified as a write stays a write when the server later marks it read-only. The proxy prints one warning. Set `"kind": "read"` and restart to make it a read.

## State, retention and redaction

- Rows are kept apart by scope: the server name plus the absolute path of the config file, or in the `--` form the directory the proxy was started in. A server's `scope` field replaces the second part. The CLI and the page show every row with its scope.
- The SQLite file is `state.db` in the state directory. The directory is created with mode 0700 and the file with mode 0600. Order: the `--state` flag, then `state` in the config, then `MCP_SAFEWRITE_HOME`, then `~/.mcp-safewrite`.
- After `retention`, arguments and results are deleted. A row that still holds a caller key or a `unique` key keeps the key and its digest, so the rule still holds. Other rows are deleted whole. Rows still in flight are left alone. The proxy prunes when it starts and from time to time while it runs.
- Before anything is written to disk, values are redacted: values under names that look secret (`password`, `secret`, `token`, `api_key`, `authorization`, `credential`, `private_key`, `cvv`, `card_number` and similar), bearer and basic credentials, common API key shapes, private key blocks, credentials in URLs and payment card numbers. `redact` adds names per tool. A value under a secret-looking name is hidden whatever its type, except true and false. Card numbers are 13 to 19 digits that pass the Luhn check, as text or as a number. `name=value` and `"name": "value"` inside text are hidden when the name looks secret. A redacted value is also kept out of the key label and the detail.
- Redaction misses secrets that look like ordinary words under ordinary names. Add those names to `redact`.
- Results over 256 KB are stored cut. Images and audio are stored as type, size and digest.
