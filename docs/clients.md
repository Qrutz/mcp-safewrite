# Clients

mcp-safewrite is a stdio MCP server. Every client below starts it the same way: `npx -y mcp-safewrite` followed by either `--` and the upstream server command, or `--config` and a config file path.

Tested end to end with Claude Code 2.1.346. Claude Desktop, Cursor and Codex use the same stdio launch; their configs were checked offline (the launch command, both protocol versions, tool names and schemas), not inside the apps.

Use an absolute path for `--config`. Clients start servers from different working directories.

## Claude Code

One line, written to `.mcp.json` in the project:

```sh
claude mcp add --transport stdio --scope project memory -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
```

Or edit `.mcp.json` by hand:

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

Claude Code asks you to approve a project `.mcp.json` the first time you run `claude` in that project. Headless runs (`claude -p`) need `--mcp-config .mcp.json`.

Claude Code shows the model only the structured content of a result when it has one. The proxy puts its note there as well, under the key `mcp_safewrite`.

Tools appear as `mcp__memory__<tool>`. The proxy's own tools appear as `mcp__memory__recent_writes` and so on.

## Claude Desktop

Same `mcpServers` shape, in `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

Restart Claude Desktop after editing.

## Cursor

Same `mcpServers` shape, in `.cursor/mcp.json` in the project or `~/.cursor/mcp.json` for all projects.

Cursor limits the server name plus the tool name to about 60 characters. Keep the server name short. The proxy prints a warning on stderr for any tool name it exposes that is over 60 characters. A tool that collides with another server's tool is exposed as `<server>_<tool>`, which makes it longer.

## Codex CLI

In `~/.codex/config.toml`:

```toml
[mcp_servers.memory]
command = "npx"
args = ["-y", "mcp-safewrite", "--", "npx", "-y", "@modelcontextprotocol/server-memory"]
tool_timeout_sec = 120
```

Or:

```sh
codex mcp add memory -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
```

With `default_tools_approval_mode = "writes"`, Codex asks before tools that are not marked read-only. The proxy keeps upstream annotations, so this still works. The proxy's own tools carry their own annotations.

## Timeouts and approval

Each client gives up on a tool call after its own timeout. The proxy does not stop a write when the client gives up. It keeps waiting for the upstream and records the answer. A retry then gets that answer.

For approval, the proxy answers within `approval.wait` (default 45 seconds) with either the result or "still pending, call `approval_status`". Keep `approval.wait` shorter than the client's tool timeout, or the client gives up first and the agent sees an error instead of the pending message. The call is still in the log and still waits for a person.

- Codex: set `tool_timeout_sec` above your `approval.wait`.
- Claude Code: the `MCP_TOOL_TIMEOUT` environment variable sets the tool timeout in milliseconds.
- Claude Desktop and Cursor: check their documentation for the current tool timeout. The default `approval.wait` of 45 seconds was chosen to stay under common defaults.

## Elicitation and permission prompts

The proxy does not use MCP elicitation for approval. Your client's own permission prompt still appears before tool calls, as it does without the proxy.

## Several servers

Zero config wraps one server. For several, either add one proxy entry per server in the client, or list them all in one config file and add one entry with `--config`. With one entry, tool names that collide between servers get a `<server>_` prefix.

Both ways share the same log file, so `mcp-safewrite log` shows all of them.
