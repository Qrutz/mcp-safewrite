# Zero config

Put `mcp-safewrite --` in front of the server command you already run. No config file. You get the write log, protection while a call is in flight, the lost-answer rule, the 10-minute identical-call rule, and `dry_run` on write tools. A shipped preset is applied when the server is recognised.

Claude Code:

```sh
claude mcp add --transport stdio --scope project memory -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
claude mcp add --transport stdio --scope project files -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-filesystem /absolute/path/to/folder
```

Codex CLI:

```sh
codex mcp add memory -- npx -y mcp-safewrite -- npx -y @modelcontextprotocol/server-memory
```

Claude Code `.mcp.json`, Claude Desktop `claude_desktop_config.json`, Cursor `.cursor/mcp.json`:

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

Codex `~/.codex/config.toml`:

```toml
[mcp_servers.memory]
command = "npx"
args = ["-y", "mcp-safewrite", "--", "npx", "-y", "@modelcontextprotocol/server-memory"]
```

A server that needs a secret in its environment: the client passes its `env` to the proxy, and the proxy passes its environment to the server it starts.

```json
{
  "mcpServers": {
    "billing": {
      "command": "npx",
      "args": ["-y", "mcp-safewrite", "--", "node", "/absolute/path/to/billing-server.js"],
      "env": { "BILLING_KEY": "set-this-in-your-client-not-in-git" }
    }
  }
}
```

Without a config there is no undo (unless a preset declares it), no approval and no `unique`. See `invoicing.jsonc` for those.
