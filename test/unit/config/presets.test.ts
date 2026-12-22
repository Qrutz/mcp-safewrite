import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPresets, matchPreset, validatePreset } from "../../../src/config/presets.js";
import type { Preset } from "../../../src/types.js";

const mk = (name: string, match: Preset["match"]): Preset => ({ name, title: name, match, testedAgainst: "t", toolListSource: "t" });
const all = [
  mk("memory", { serverInfoNames: ["memory-server"], packages: ["@modelcontextprotocol/server-memory"] }),
  mk("github", { packages: ["@modelcontextprotocol/server-github", "ghcr.io/github/github-mcp-server"], urls: ["api.githubcopilot.com"] }),
  mk("notion", { urls: ["https://mcp.notion.com/mcp"] }),
  mk("wild", { urls: ["*.example.test"] }),
];

describe("preset matching", () => {
  it("matches by serverInfo.name, case-insensitive", () => {
    expect(matchPreset({ command: "x" }, "Memory-Server", all)).toMatchObject({ preset: { name: "memory" }, how: "serverInfo" });
  });

  it("matches by the npm package in the command line", () => {
    expect(matchPreset({ command: "npx", args: ["-y", "@modelcontextprotocol/server-memory@latest"] }, undefined, all)).toMatchObject({
      preset: { name: "memory" },
      how: "package",
    });
    expect(matchPreset({ command: "docker", args: ["run", "-i", "ghcr.io/github/github-mcp-server"] }, undefined, all)?.preset.name).toBe("github");
  });

  it("matches by URL host, with full URLs and wildcards in the preset", () => {
    expect(matchPreset({ url: "https://api.githubcopilot.com/mcp/" }, undefined, all)?.preset.name).toBe("github");
    expect(matchPreset({ url: "https://mcp.notion.com/sse" }, undefined, all)?.preset.name).toBe("notion");
    expect(matchPreset({ url: "https://a.example.test/mcp" }, undefined, all)?.preset.name).toBe("wild");
    expect(matchPreset({ url: "https://example.test.evil/mcp" }, undefined, all)).toBeUndefined();
  });

  it("preset: false disables, preset: name forces", () => {
    expect(matchPreset({ command: "npx", args: ["@modelcontextprotocol/server-memory"], preset: false }, "memory-server", all)).toBeUndefined();
    expect(matchPreset({ command: "other", preset: "github" }, "memory-server", all)).toMatchObject({ preset: { name: "github" }, how: "forced" });
  });

  it("no match is undefined", () => {
    expect(matchPreset({ command: "something-else" }, "other", all)).toBeUndefined();
  });
});

describe("preset loading", () => {
  it("an absent or empty directory gives no presets", () => {
    expect(loadPresets(join(tmpdir(), "sw-no-such-dir-xyz"))).toEqual({ presets: [], problems: [] });
    expect(loadPresets(mkdtempSync(join(tmpdir(), "sw-empty-")))).toEqual({ presets: [], problems: [] });
  });

  it("skips broken files with a sentence and keeps good ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-presets-"));
    writeFileSync(join(dir, "good.json"), JSON.stringify(mk("good", { packages: ["good-mcp"] })));
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ name: "bad", title: "Bad", match: { packages: ["x"] }, testedAgainst: "t", toolListSource: "t", tools: { x: { kind: "maybe" } } }));
    writeFileSync(join(dir, "broken.json"), "{ nope");
    const set = loadPresets(dir);
    expect(set.presets.map((p) => p.name)).toEqual(["good"]);
    expect(set.problems).toHaveLength(2);
    expect(set.problems.join("\n")).toMatch(/Preset bad.json, tool "x": "kind" must be "read" or "write"/);
  });

  it("validates the shape", () => {
    expect(() => validatePreset({ name: "x" }, "x.json")).toThrow(/"title" must be a non-empty text/);
    expect(() => validatePreset({ ...mk("x", { packages: ["p"] }), tools: { t: { undo: "yes" } } }, "x.json")).toThrow(/"undo" must be false/);
  });

  it("the shipped presets all load", () => {
    const set = loadPresets();
    expect(set.problems).toEqual([]);
  });
});
