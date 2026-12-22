# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-22

First release.

### Added

- An MCP proxy over stdio for agents. It connects to upstream servers over stdio or streamable HTTP, with one fallback attempt to legacy SSE.
- Zero-config mode: `mcp-safewrite -- <server command>` wraps one stdio server. `--name`, `--preset` and `--state` flags.
- Config file mode: `mcp-safewrite --config <file>`, JSON with comments, `servers` or `mcpServers`, `${VAR}` and `${VAR:-default}` references to the proxy's environment.
- Read or write classification from config, shipped presets and the `readOnlyHint` annotation. Reads pass through unchanged and are not logged.
- Repeat safety for writes: `idempotency_key` argument (remembered for 24 hours, `keyWindow`), declared `unique` arguments, and an automatic 10-minute identical-call rule. Keys are scoped per project: the server name plus the config file, or the start directory. One upstream call for concurrent identical calls, in one process or across processes on one machine.
- Lost-answer handling: a sent write with no answer is `unknown`, keeps its key and is not sent again. Optional `lookup` to check (with a settle time before "not found" is believed), and `resolve_write` or `mcp-safewrite resolve` to settle it.
- Dry run: `dry_run` argument on write tools and the `preview_write` tool. Native upstream dry runs through `dryRun`.
- A local write log in SQLite (`node:sqlite` on Node 22.13 and later, `better-sqlite3` otherwise) with redaction, a 256 KB cap on stored results and 30-day retention by default.
- Undo through a declared inverse tool or a read and restore pair. `undo: false` with `stays` sentences for writes that cannot be taken back.
- Approval per tool or per server, decided with `mcp-safewrite approve`, `mcp-safewrite reject` or the local page from `mcp-safewrite ui`. Waits, `approval_status`, expiry.
- The proxy's own tools: `recent_writes`, `undo_write`, `approval_status`, `preview_write`, `resolve_write`.
- Admin commands: `pending`, `approve`, `reject`, `release`, `log`, `resolve`, `ui`. They work on the log file without a running proxy. `log` and `pending` do not create a log where there is none.
- `mcp-safewrite release <id>`: a finished write stops holding its key, so the same call can be sent again. The write stays in the log as done. It is the way out for a `unique` rule on a tool without undo. For a person only, like `approve`. The local page has the same button.
- The note on a repeat and the refusal for different arguments name `undo_write` only when undo can work for that write. Otherwise they give the `release` command for a person.
- `mcp-safewrite check` prints how each tool was classified and what rules apply to it.
- `mcp-safewrite undo <id>` runs an undo from a terminal. If the undo tool needs approval, it waits until a person approves or rejects it, then prints the result. Ctrl-C leaves the request pending.
- `approve` says whether a running proxy is watching the request. If none is, it says what will send the call.
- `--help` lists every command with its flags, and each command answers `--help`.
- `scope` on a server lets two projects share keys for it on purpose.
- A write whose outcome is `unknown` keeps its key until it is resolved, whatever kind of key it is.
- A tool entry with `approve`, `unique`, `undo`, `lookup`, `dryRun` or `stays` is a write, whatever the server's annotation says.
- `dryRun` in a call is read as `dry_run` when the tool has no argument of that name.
- A native dry run is logged, and its answer says so and gives the id. A dry run makes one statement about undo.
- Text shown in a terminal or on the page has invisible characters written as their codes.
- Shipped presets for known servers. See `docs/servers.md`.
- The proxy's note also rides in a write result's structured content, under `mcp_safewrite`, for clients that show the model only that. Write tools are listed without their output schema.
- Resources and prompts pass through. Progress notifications are forwarded.
- A refusal with a sentence for upstream servers that need an OAuth sign-in. OAuth is not supported.
- An error with a sentence when an upstream server asks the user for input in the middle of a call (elicitation, sampling, roots). Passing those through is not supported.

[0.1.0]: https://github.com/OWNER/mcp-safewrite/releases/tag/v0.1.0
