# Registries and directories

Nothing here has been submitted. Do these after `npm publish` and after the GitHub repo exists.

## Official MCP Registry

The entry is `launch/server.json`. The registry checks that the npm package's `package.json` has `"mcpName": "io.github.OWNER/mcp-safewrite"`, so publish to npm first with `OWNER` replaced.

```sh
# Install the publisher CLI (macOS or Linux with Homebrew)
brew install mcp-publisher
# Or download a release binary from https://github.com/modelcontextprotocol/registry/releases

cp launch/server.json server.json        # mcp-publisher reads server.json in the current directory
mcp-publisher login github               # opens a GitHub device login for the OWNER account
mcp-publisher publish
rm server.json

# Check the entry
curl "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.OWNER/mcp-safewrite"
```

The `io.github.OWNER/` namespace requires logging in as the GitHub user or org named `OWNER`.

The entry has no package arguments. The proxy needs either `-- <server command>` or `--config <file>` to do anything, so a client that installs it straight from the registry starts it with no upstream. A user still has to add those arguments. Consider adding `packageArguments` once the registry clients show how they present them.

## Other directories

Short listing text, for directories that ask for one:

```
mcp-safewrite is a local MCP proxy for the servers you already run. It stops duplicate writes when an agent retries, adds a dry run to every write tool, keeps a write log with undo where you declare an inverse, and can hold writes for approval. Reads pass through. One SQLite file, no account. Apache-2.0.
```

Shorter, under 160 characters:

```
Local MCP proxy: stops duplicate writes on retry, adds dry run, a write log with undo, and approval. Works in front of servers you already run.
```

Directories and how they take submissions. None of these flows were verified for this report. Check each site's current instructions before submitting.

| Directory | How it is said to work | Verified |
|---|---|---|
| Official MCP Registry | `mcp-publisher publish` as above | Commands taken from the registry docs, not run |
| Smithery | Add the GitHub repo through its web form | No |
| Glama | Lists public GitHub MCP repos, claim through its site | No |
| mcp.so | Submit form on the site | No |
| PulseMCP | Reads the official registry, plus a submit form | No |
| awesome-mcp-servers lists on GitHub | Pull request adding one line | No |

For an awesome-list pull request, one line:

```
- [mcp-safewrite](https://github.com/OWNER/mcp-safewrite) - Proxy for existing MCP servers that stops duplicate writes and adds dry run, undo and approval.
```

That line uses a hyphen as a list separator because those lists use that format. Check the list's own contributing rules first.
