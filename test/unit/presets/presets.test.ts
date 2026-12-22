/**
 * Checks every shipped preset in presets/*.json.
 *
 * Static checks: each file parses, has the required fields, uses only known keys,
 * names no tool it does not classify, uses only known template roots, and never
 * lists a tool as both a read and a write.
 *
 * Live checks: for the three reference servers installed as devDependencies, take
 * a real tools/list over stdio and compare it with the preset.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Preset, ToolConfig } from "../../../src/types.js";
import { validatePreset } from "../../../src/config/presets.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PRESET_DIR = join(ROOT, "presets");

const PRESET_KEYS = ["name", "title", "match", "testedAgainst", "toolListSource", "reads", "writes", "tools"];
const REQUIRED_KEYS = ["name", "title", "match", "testedAgainst", "toolListSource"];
const MATCH_KEYS = ["serverInfoNames", "packages", "urls"];
const TOOL_KEYS = ["kind", "unique", "approve", "dryRun", "undo", "stays", "lookup", "redact", "timeout", "dedupeWindow", "note"];
const TEMPLATE_ROOTS = ["args", "result", "result_text", "prior", "lookup"];

/**
 * Tools a preset configures on purpose without classifying them, so that the
 * server's own annotation decides. Each needs a reason.
 */
const LEFT_TO_ANNOTATION: Record<string, string[]> = {
  // execute_sql is a write in unrestricted mode and a read in restricted mode, and
  // the server sets readOnlyHint to match the mode it was started in.
  postgres: ["execute_sql"],
};

function loadAll(): { file: string; raw: unknown }[] {
  return readdirSync(PRESET_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({ file, raw: JSON.parse(readFileSync(join(PRESET_DIR, file), "utf8")) as unknown }));
}

function glob(pattern: string, name: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
  return re.test(name);
}

function isRead(p: Preset, tool: string): boolean {
  const k = p.tools?.[tool]?.kind;
  if (k) return k === "read";
  if ((p.writes ?? []).some((g) => glob(g, tool))) return false;
  return (p.reads ?? []).some((g) => glob(g, tool));
}

function isWrite(p: Preset, tool: string): boolean {
  const k = p.tools?.[tool]?.kind;
  if (k) return k === "write";
  return (p.writes ?? []).some((g) => glob(g, tool));
}

function classifies(p: Preset, tool: string): boolean {
  return isRead(p, tool) || isWrite(p, tool);
}

/** Every tool name a preset mentions: exact names in reads and writes, tool entries, and tools named inside rules. */
function mentionedTools(p: Preset): string[] {
  const out = new Set<string>();
  for (const n of [...(p.reads ?? []), ...(p.writes ?? [])]) if (!n.includes("*")) out.add(n);
  for (const [name, tc] of Object.entries(p.tools ?? {})) {
    out.add(name);
    for (const t of referencedTools(tc)) out.add(t.tool);
  }
  return [...out];
}

/** Tools a tool entry calls, with the role each plays. */
function referencedTools(tc: ToolConfig): { tool: string; role: "undo" | "restore.read" | "restore.write" | "lookup" | "dryRun" }[] {
  const out: { tool: string; role: "undo" | "restore.read" | "restore.write" | "lookup" | "dryRun" }[] = [];
  const u = tc.undo;
  if (u && typeof u === "object") {
    if ("tool" in u) out.push({ tool: u.tool, role: "undo" });
    if ("restore" in u) {
      out.push({ tool: u.restore.read.tool, role: "restore.read" });
      out.push({ tool: u.restore.write.tool, role: "restore.write" });
    }
  }
  if (tc.lookup) out.push({ tool: tc.lookup.tool, role: "lookup" });
  if (tc.dryRun && "tool" in tc.dryRun) out.push({ tool: tc.dryRun.tool, role: "dryRun" });
  return out;
}

/** Every "$root..." reference in a JSON value. */
function templateRefs(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") {
    for (const m of v.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) out.push(m[0]);
  } else if (Array.isArray(v)) {
    for (const x of v) templateRefs(x, out);
  } else if (v && typeof v === "object") {
    for (const x of Object.values(v)) templateRefs(x, out);
  }
  return out;
}

const all = loadAll();

describe("shipped presets", () => {
  it("there are at least eight", () => {
    expect(all.length).toBeGreaterThanOrEqual(8);
  });

  it("names are unique and match the file name", () => {
    const names = all.map(({ raw }) => (raw as Preset).name);
    expect(new Set(names).size).toBe(names.length);
    for (const { file, raw } of all) expect(`${(raw as Preset).name}.json`).toBe(file);
  });

  for (const { file, raw } of all) {
    describe(file, () => {
      const p = raw as Preset;

      it("passes the loader's own validation", () => {
        expect(() => validatePreset(raw, file)).not.toThrow();
      });

      it("has every required field and only known keys", () => {
        for (const k of REQUIRED_KEYS) expect(p, `missing "${k}"`).toHaveProperty(k);
        for (const k of Object.keys(raw as object)) expect(PRESET_KEYS, `unknown key "${k}"`).toContain(k);
        for (const k of Object.keys(p.match)) expect(MATCH_KEYS, `unknown match key "${k}"`).toContain(k);
        const matchers = [...(p.match.serverInfoNames ?? []), ...(p.match.packages ?? []), ...(p.match.urls ?? [])];
        expect(matchers.length, "match names nothing").toBeGreaterThan(0);
        for (const [tool, tc] of Object.entries(p.tools ?? {})) {
          for (const k of Object.keys(tc)) expect(TOOL_KEYS, `tool ${tool}: unknown key "${k}"`).toContain(k);
        }
      });

      it("says honestly what it was tested against and where the names come from", () => {
        expect(p.testedAgainst.trim().length).toBeGreaterThan(20);
        expect(p.toolListSource.trim().length).toBeGreaterThan(10);
        expect(/^(Run against|Written from)/.test(p.testedAgainst), p.testedAgainst).toBe(true);
        if (p.testedAgainst.startsWith("Written from")) expect(p.testedAgainst).toMatch(/Untested against the real service\./);
      });

      it("never lists a tool as both a read and a write", () => {
        for (const r of p.reads ?? []) for (const w of p.writes ?? []) {
          if (!r.includes("*") && !w.includes("*")) expect(r, `${r} is in reads and writes`).not.toBe(w);
          if (!r.includes("*") && w.includes("*")) expect(glob(w, r), `${r} is a read and matches writes glob ${w}`).toBe(false);
          if (r.includes("*") && !w.includes("*")) expect(glob(r, w), `${w} is a write and matches reads glob ${r}`).toBe(false);
        }
        const exact = [...(p.reads ?? []), ...(p.writes ?? [])].filter((n) => !n.includes("*"));
        expect(new Set(exact).size, "a name is listed twice").toBe(exact.length);
      });

      it("classifies every tool it configures", () => {
        const allowed = LEFT_TO_ANNOTATION[p.name] ?? [];
        for (const tool of Object.keys(p.tools ?? {})) {
          if (allowed.includes(tool)) {
            expect(classifies(p, tool), `${tool} is meant to be left to the annotation`).toBe(false);
            continue;
          }
          expect(classifies(p, tool), `${tool} has rules but is neither a read nor a write`).toBe(true);
        }
      });

      it("only gives write rules to write tools", () => {
        for (const [tool, tc] of Object.entries(p.tools ?? {})) {
          if (!isRead(p, tool)) continue;
          for (const k of ["unique", "undo", "lookup", "dryRun", "dedupeWindow", "approve"] as const) {
            expect(tc[k], `${tool} is a read but sets ${k}`).toBeUndefined();
          }
        }
      });

      it("names no tool it does not classify, and uses each in the right role", () => {
        for (const [tool, tc] of Object.entries(p.tools ?? {})) {
          for (const ref of referencedTools(tc)) {
            const where = `${tool} ${ref.role} -> ${ref.tool}`;
            expect(classifies(p, ref.tool), `${where}: not classified by this preset`).toBe(true);
            if (ref.role === "undo" || ref.role === "restore.write") expect(isWrite(p, ref.tool), `${where}: must be a write`).toBe(true);
            else expect(isRead(p, ref.tool), `${where}: must be a read`).toBe(true);
          }
        }
      });

      it("uses only known template roots", () => {
        for (const [tool, tc] of Object.entries(p.tools ?? {})) {
          for (const ref of templateRefs(tc)) {
            const root = ref.slice(1).split(".")[0]!;
            expect(TEMPLATE_ROOTS, `${tool}: ${ref}`).toContain(root);
          }
          // $prior only exists for restore-style undo.
          const usesPrior = templateRefs(tc).some((r) => r.startsWith("$prior"));
          if (usesPrior) {
            const u = tc.undo;
            expect(u && typeof u === "object" && "restore" in u, `${tool}: $prior without restore`).toBe(true);
          }
        }
      });

      it("explains every write it declares not undoable", () => {
        for (const [tool, tc] of Object.entries(p.tools ?? {})) {
          if (tc.undo === false) expect((tc.stays ?? []).length, `${tool}: undo false needs a stays sentence`).toBeGreaterThan(0);
        }
      });

      it("asks for approval on nothing by default", () => {
        for (const [tool, tc] of Object.entries(p.tools ?? {})) expect(tc.approve, tool).toBeUndefined();
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Live tools/list from the installed reference servers
// ---------------------------------------------------------------------------

/**
 * Names the preset carries that the installed version does not list, each with
 * where it comes from. Anything else the preset names must exist live.
 */
const NOT_IN_INSTALLED: Record<string, Record<string, string>> = {
  filesystem: {
    append_file: "2.5.0",
    copy_file: "2.5.0",
    delete_file: "2.5.0",
    delete_directory: "2.5.0",
  },
  memory: {},
  everything: {
    "get-header-params": "2.5.0",
    "trigger-log-messages": "2.5.0",
    "trigger-list-changed": "2.5.0",
    "trigger-resource-update": "2.5.0",
    "trigger-multi-step-elicitation": "2.5.0",
    "trigger-event": "2.5.0",
    "get-roots-list": "listed only for clients with roots",
    "trigger-elicitation-request": "listed only for clients with elicitation",
    "trigger-elicitation-request-async": "listed only for clients with elicitation and tasks",
    "trigger-url-elicitation": "listed only for clients with URL elicitation",
    "trigger-sampling-request": "listed only for clients with sampling",
    "trigger-sampling-request-async": "listed only for clients with sampling and tasks",
  },
};

const tmp = mkdtempSync(join(tmpdir(), "safewrite-presets-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const LIVE: { preset: string; bin: string; args: string[]; env?: Record<string, string> }[] = [
  { preset: "filesystem", bin: "server-filesystem/dist/index.js", args: [tmp] },
  { preset: "memory", bin: "server-memory/dist/index.js", args: [], env: { MEMORY_FILE_PATH: join(tmp, "memory.jsonl") } },
  { preset: "everything", bin: "server-everything/dist/index.js", args: ["stdio"] },
];

async function liveTools(bin: string, args: string[], env?: Record<string, string>): Promise<{ names: string[]; serverName?: string } | { skip: string }> {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "node_modules/@modelcontextprotocol", bin), ...args],
    env: { ...(process.env as Record<string, string>), ...(env ?? {}) },
    stderr: "pipe",
  });
  const client = new Client({ name: "preset-test", version: "0.0.0" });
  try {
    await client.connect(transport);
    const r = await client.listTools();
    return { names: r.tools.map((t) => t.name), serverName: client.getServerVersion()?.name };
  } catch (err) {
    return { skip: `the server did not start on Node ${process.version}: ${(err as Error).message}` };
  } finally {
    await client.close().catch(() => undefined);
  }
}

describe("live tools/list of the installed reference servers", () => {
  for (const s of LIVE) {
    it(`${s.preset}: every listed tool is classified and every named tool exists`, async (ctx) => {
      const got = await liveTools(s.bin, s.args, s.env);
      if ("skip" in got) {
        ctx.skip(got.skip);
        return;
      }
      const p = all.find(({ raw }) => (raw as Preset).name === s.preset)!.raw as Preset;
      expect(p.match.serverInfoNames).toContain(got.serverName);
      for (const name of got.names) expect(classifies(p, name), `live tool ${name} is not classified`).toBe(true);
      const extra = NOT_IN_INSTALLED[s.preset] ?? {};
      for (const name of mentionedTools(p)) {
        if (name in extra) {
          expect(got.names, `${name} is listed live now; drop it from NOT_IN_INSTALLED`).not.toContain(name);
          continue;
        }
        expect(got.names, `the preset names ${name}, which the server does not list`).toContain(name);
      }
    });
  }
});
