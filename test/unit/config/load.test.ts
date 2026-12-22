import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonc, stripJsonComments } from "../../../src/config/jsonc.js";
import { ConfigError, configFromCommand, deriveServerName, loadConfig, packagesInCommandLine, parseConfig } from "../../../src/config/load.js";

const presets = ["memory", "filesystem", "stripe"];

function problemsOf(raw: unknown, env: Record<string, string> = {}): string[] {
  try {
    parseConfig(raw, { env, presets });
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).problems;
  }
  return [];
}

describe("comment stripping", () => {
  it("removes line and block comments outside strings", () => {
    const text = `{
      // a line comment
      "a": "http://x.test/path", /* block */ "b": "/* not a comment */",
      "c": "// not a comment either"
    }`;
    expect(parseJsonc(text, "x")).toEqual({ a: "http://x.test/path", b: "/* not a comment */", c: "// not a comment either" });
  });

  it("keeps escaped quotes inside strings", () => {
    expect(parseJsonc(`{"a": "say \\"hi\\" // still text"}`, "x")).toEqual({ a: 'say "hi" // still text' });
  });

  it("tolerates trailing commas, also after comments", () => {
    expect(parseJsonc(`{"a": [1, 2,], "b": {"c": 1, // why
    },}`, "x")).toEqual({ a: [1, 2], b: { c: 1 } });
  });

  it("does not touch a comma inside a string before a bracket", () => {
    expect(parseJsonc(`{"a": ",]"}`, "x")).toEqual({ a: ",]" });
  });

  it("names the line of a syntax error", () => {
    expect(() => parseJsonc(`{\n"a": 1\n"b": 2\n}`, "The file")).toThrow(/line 3/);
  });

  it("keeps line count through block comments", () => {
    expect(stripJsonComments("/*\n\n*/x").split("\n")).toHaveLength(3);
  });
});

describe("config loading", () => {
  it("reads a file with comments and resolves its directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-cfg-"));
    const file = join(dir, "safewrite.json");
    writeFileSync(file, `{
      // billing
      "servers": { "billing": { "command": "npx", "args": ["-y", "billing-mcp"], } },
    }`);
    const loaded = loadConfig(file, { presets });
    expect(loaded.dir).toBe(dir);
    expect(loaded.config.servers["billing"]).toEqual({ command: "npx", args: ["-y", "billing-mcp"] });
  });

  it("says when the file is missing", () => {
    expect(() => loadConfig("/nonexistent/sw.json", { presets })).toThrow(/does not exist/);
  });

  it("accepts mcpServers as an alias of servers", () => {
    const c = parseConfig({ mcpServers: { m: { command: "x" } } }, { presets });
    expect(Object.keys(c.servers)).toEqual(["m"]);
  });

  it("refuses both servers and mcpServers", () => {
    expect(problemsOf({ servers: { a: { command: "x" } }, mcpServers: { b: { command: "y" } } }).join("\n")).toMatch(/both "servers" and "mcpServers"/);
  });

  it("names unknown fields with a did-you-mean, at every level", () => {
    const p = problemsOf({
      servers: {
        billing: {
          command: "x",
          comand: "y",
          tools: { create_invoice: { uniqe: ["order_id"], aprove: true } },
        },
      },
      retension: "30d",
    });
    expect(p).toContain('Server "billing": unknown field "comand". Did you mean "command"?');
    expect(p).toContain('Server "billing", tool "create_invoice": unknown field "uniqe". Did you mean "unique"?');
    expect(p).toContain('Server "billing", tool "create_invoice": unknown field "aprove". Did you mean "approve"?');
    expect(p).toContain('The config: unknown field "retension". Did you mean "retention"?');
  });

  it("checks field types with sentences that name the server, tool and field", () => {
    const p = problemsOf({
      servers: {
        billing: {
          command: "x",
          approve: true,
          tools: {
            create_invoice: { unique: "order_id", kind: "maybe", timeout: "5 minutes", undo: { tool: 3 } },
          },
        },
      },
    });
    const all = p.join("\n");
    expect(all).toMatch(/Server "billing": "approve" must be "writes"/);
    expect(all).toMatch(/Server "billing", tool "create_invoice": "unique" must be a list of texts/);
    expect(all).toMatch(/Server "billing", tool "create_invoice": "kind" must be "read" or "write"/);
    expect(all).toMatch(/Server "billing", tool "create_invoice": "timeout" is "5 minutes"/);
    expect(all).toMatch(/Server "billing", tool "create_invoice": "undo.tool" must be a non-empty text/);
  });

  it("needs command or url, not both", () => {
    expect(problemsOf({ servers: { a: {} } }).join()).toMatch(/needs "command".*or "url"/);
    expect(problemsOf({ servers: { a: { command: "x", url: "http://h.test" } } }).join()).toMatch(/both "command" and "url"/);
  });

  it("checks preset names with a did-you-mean", () => {
    expect(problemsOf({ servers: { a: { command: "x", preset: "memroy" } } }).join()).toMatch(/Did you mean "memory"/);
    expect(problemsOf({ servers: { a: { command: "x", preset: false } } })).toEqual([]);
  });

  it("accepts a client config block as is (type, disabled)", () => {
    const c = parseConfig(
      { mcpServers: { a: { type: "stdio", command: "x", args: [] }, b: { command: "y", disabled: true }, h: { type: "http", url: "https://h.test/mcp" } } },
      { presets },
    );
    expect(Object.keys(c.servers)).toEqual(["a", "h"]);
  });

  it("checks the top-level durations", () => {
    expect(problemsOf({ servers: { a: { command: "x" } }, retention: "forever", approval: { wait: "45s", timeout: "10m" }, dedupeWindow: 0 })).toEqual([]);
    expect(problemsOf({ servers: { a: { command: "x" } }, approval: { wait: "soon" } }).join()).toMatch(/approval.wait/);
  });

  it("takes a server scope and a lookup settle time", () => {
    expect(problemsOf({ servers: { a: { command: "x", scope: "shop", tools: { t: { lookup: { tool: "find", settle: "90s" } } } } } })).toEqual([]);
    expect(problemsOf({ servers: { a: { command: "x", scope: 7 } } }).join()).toMatch(/scope/);
    expect(problemsOf({ servers: { a: { command: "x", tools: { t: { lookup: { tool: "find", settle: "later" } } } } } }).join()).toMatch(/lookup\.settle/);
  });

  it("takes keyWindow at the top, on a server and on a tool, as a duration or forever", () => {
    expect(problemsOf({ keyWindow: "24h", servers: { a: { command: "x", keyWindow: "forever", tools: { t: { keyWindow: 60000 } } } } })).toEqual([]);
    expect(problemsOf({ keyWindow: "a day", servers: { a: { command: "x" } } }).join()).toMatch(/keyWindow/);
    expect(problemsOf({ servers: { a: { command: "x", keyWindow: true } } }).join()).toMatch(/"keyWindow" must be a duration like "24h", a number of milliseconds, or "forever"/);
    expect(problemsOf({ servers: { a: { command: "x", tools: { t: { keyWindow: "sometimes" } } } } }).join()).toMatch(/keyWindow/);
  });
});

describe("environment expansion", () => {
  it("expands ${VAR} and ${VAR:-default} in env, headers, args and url", () => {
    const c = parseConfig(
      {
        servers: {
          s: { command: "x", args: ["--token=${TOKEN}", "${MISSING:-fallback}"], env: { KEY: "${TOKEN}", EMPTY: "${EMPTY:-d}" } },
          h: { url: "https://${HOST}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
        },
      },
      { env: { TOKEN: "t0k", HOST: "api.test", EMPTY: "" }, presets },
    );
    expect(c.servers["s"]).toMatchObject({ args: ["--token=t0k", "fallback"], env: { KEY: "t0k", EMPTY: "d" } });
    expect(c.servers["h"]).toMatchObject({ url: "https://api.test/mcp", headers: { Authorization: "Bearer t0k" } });
  });

  it("a missing variable is an error that names the variable and the server", () => {
    const p = problemsOf({ servers: { billing: { command: "x", env: { BILLING_KEY: "${BILLING_KEY}" } } } });
    expect(p).toEqual([
      'Server "billing", env BILLING_KEY: uses ${BILLING_KEY}, but BILLING_KEY is not set in the environment of mcp-safewrite. Set it, or write ${BILLING_KEY:-default}.',
    ]);
  });

  it("an empty variable that is set counts as set", () => {
    expect(problemsOf({ servers: { s: { command: "x", env: { A: "${A}" } } } }, { A: "" })).toEqual([]);
  });

  it("does not expand the command or other fields", () => {
    const c = parseConfig({ servers: { s: { command: "${NOPE}" } } }, { env: {}, presets });
    expect(c.servers["s"]!.command).toBe("${NOPE}");
  });
});

describe("zero config", () => {
  it("derives the name from npx packages, scoped or not", () => {
    expect(deriveServerName("npx", ["-y", "@modelcontextprotocol/server-memory"])).toBe("server-memory");
    expect(deriveServerName("npx", ["-y", "@scope/pkg-name@1.2.3", "--flag"])).toBe("pkg-name");
    expect(deriveServerName("npx", ["billing-mcp@latest"])).toBe("billing-mcp");
    expect(deriveServerName("pnpm", ["dlx", "some-mcp"])).toBe("some-mcp");
    expect(deriveServerName("uvx", ["mcp-server-git"])).toBe("mcp-server-git");
  });

  it("otherwise uses the command's basename", () => {
    expect(deriveServerName("/usr/local/bin/github-mcp-server", ["stdio"])).toBe("github-mcp-server");
    expect(deriveServerName("node_modules/.bin/mcp-server-memory")).toBe("mcp-server-memory");
    expect(deriveServerName("node", ["stubs/payments-server.mjs"])).toBe("payments-server");
  });

  it("builds one stdio server", () => {
    const l = configFromCommand({ command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], preset: "memory" }, { presets });
    expect(l.config.servers).toEqual({ "server-memory": { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], preset: "memory" } });
    expect(l.file).toBeUndefined();
  });

  it("takes --name, and refuses an unknown preset", () => {
    expect(Object.keys(configFromCommand({ command: "x", args: [], name: "pay" }, { presets }).config.servers)).toEqual(["pay"]);
    expect(() => configFromCommand({ command: "x", args: [], preset: "strpe" }, { presets })).toThrow(/Did you mean "stripe"/);
    expect(configFromCommand({ command: "x", args: [], preset: "none" }, { presets }).config.servers["x"]!.preset).toBe(false);
  });

  it("finds package names in a command line", () => {
    expect(packagesInCommandLine("npx", ["-y", "@modelcontextprotocol/server-memory@2025.1.1"])).toContain("@modelcontextprotocol/server-memory");
    expect(packagesInCommandLine("node", ["/x/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js", "/tmp"])).toContain(
      "@modelcontextprotocol/server-filesystem",
    );
    expect(packagesInCommandLine("docker", ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server:latest"])).toContain("ghcr.io/github/github-mcp-server");
  });
});
