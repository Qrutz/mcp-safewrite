# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-22

First release.

### Added

- An MCP proxy over stdio for agents. It connects to upstream servers over stdio or streamable HTTP, with one fallback attempt to legacy SSE.
- Zero-config mode: `mcp-safewrite -- <server command>` wraps one stdio server.
- Config file mode: `mcp-safewrite --config <file>`, JSON with comments, `servers` or `mcpServers`, `${VAR}` references to the proxy's environment.
- Read or write classification from config, shipped presets and the `readOnlyHint` annotation. Reads pass through unchanged and are not logged.
- Repeat safety for writes: `idempotency_key` argument, declared `unique` arguments, and an automatic 10-minute identical-call rule. One upstream call for concurrent identical calls, in one process or across processes on one machine.
- Lost-answer handling: a sent write with no answer is `unknown`, keeps its key and is not sent again. Optional `lookup` to check, and `resolve_write` or `mcp-safewrite resolve` to settle it.
- Dry run: `dry_run` argument on write tools and the `preview_write` tool. Native upstream dry runs through `dryRun`.
- A local write log in SQLite with redaction, a 256 KB cap on stored results and 30-day retention by default.
- Undo through a declared inverse tool or a read and restore pair. `undo: false` with `stays` sentences for writes that cannot be taken back.
- Approval per tool or per server, decided with `mcp-safewrite approve`, `mcp-safewrite reject` or the local page from `mcp-safewrite ui`. Waits, `approval_status`, expiry.
- The proxy's own tools: `recent_writes`, `undo_write`, `approval_status`, `preview_write`, `resolve_write`.
- Admin commands: `pending`, `approve`, `reject`, `log`, `resolve`, `ui`.
- Shipped presets for known servers. See `docs/servers.md`.

[0.1.0]: https://github.com/OWNER/mcp-safewrite/releases/tag/v0.1.0
