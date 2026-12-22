/**
 * Shipped presets: presets/*.json in the package root. A preset is a config for
 * one known server. It is matched by serverInfo.name, by the npm package in the
 * stdio command line, or by the host of the URL.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Preset, ServerConfig, ToolConfig } from "../types.js";
import { parseJsonc } from "./jsonc.js";
import {
  ConfigError,
  Problems,
  checkString,
  checkStringList,
  checkUnknownFields,
  describeType,
  isPlainObject,
  validateToolConfig,
} from "./validate.js";
import { packagesInCommandLine } from "./commandline.js";

/** presets/ next to dist/ (installed package) or next to src/ (this repo). */
export function defaultPresetDir(): string {
  // This file is src/config/presets.ts or dist/config/presets.js. Both are two levels below the root.
  return fileURLToPath(new URL("../../presets/", import.meta.url));
}

const PRESET_FIELDS = ["name", "title", "match", "testedAgainst", "toolListSource", "reads", "writes", "tools", "$schema"] as const;

/** Checks one preset object. Throws ConfigError. */
export function validatePreset(raw: unknown, source: string): Preset {
  const problems = new Problems();
  const where = `Preset ${source}`;
  if (!isPlainObject(raw)) {
    problems.add(where, `must be a JSON object, got ${describeType(raw)}.`);
    problems.throwIfAny();
  }
  const p = raw as Record<string, unknown>;
  checkUnknownFields(p, PRESET_FIELDS, where, problems);
  checkString(p["name"], "name", where, problems);
  checkString(p["title"], "title", where, problems);
  checkString(p["testedAgainst"], "testedAgainst", where, problems);
  checkString(p["toolListSource"], "toolListSource", where, problems);
  const m = p["match"];
  if (!isPlainObject(m)) {
    problems.add(where, `"match" must be an object with "serverInfoNames", "packages" or "urls", got ${describeType(m)}.`);
  } else {
    checkUnknownFields(m, ["serverInfoNames", "packages", "urls"], `${where}, "match"`, problems);
    for (const k of ["serverInfoNames", "packages", "urls"] as const) {
      if (m[k] !== undefined) checkStringList(m[k], `match.${k}`, where, problems, '["example"]');
    }
    if (m["serverInfoNames"] === undefined && m["packages"] === undefined && m["urls"] === undefined) {
      problems.add(where, `"match" names no server, package or URL, so the preset can only be forced by name.`);
    }
  }
  if (p["reads"] !== undefined) checkStringList(p["reads"], "reads", where, problems, '["get_*"]');
  if (p["writes"] !== undefined) checkStringList(p["writes"], "writes", where, problems, '["create_*"]');
  if (p["tools"] !== undefined) {
    if (!isPlainObject(p["tools"])) problems.add(where, `"tools" must be an object, got ${describeType(p["tools"])}.`);
    else for (const [t, tc] of Object.entries(p["tools"])) validateToolConfig(tc, `${where}, tool "${t}"`, problems);
  }
  problems.throwIfAny();
  return raw as unknown as Preset;
}

export interface PresetSet {
  presets: Preset[];
  /** Preset files that could not be used, one sentence each. */
  problems: string[];
}

const cache = new Map<string, PresetSet>();

/** Loads every preset in the directory. Broken files are skipped and reported. An absent or empty directory is fine. */
export function loadPresets(dir: string = defaultPresetDir()): PresetSet {
  const hit = cache.get(dir);
  if (hit) return hit;
  const out: PresetSet = { presets: [], problems: [] };
  if (existsSync(dir)) {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    const seen = new Set<string>();
    for (const f of files) {
      try {
        const raw = parseJsonc(readFileSync(join(dir, f), "utf8"), `Preset file ${f}`);
        const preset = validatePreset(raw, f);
        if (seen.has(preset.name)) {
          out.problems.push(`Preset ${f}: the name "${preset.name}" is used by another preset file. This one is skipped.`);
          continue;
        }
        seen.add(preset.name);
        out.presets.push(preset);
      } catch (err) {
        out.problems.push(err instanceof ConfigError ? err.message : `Preset ${f}: ${(err as Error).message}`);
      }
    }
  }
  cache.set(dir, out);
  return out;
}

export function presetNames(dir?: string): string[] {
  return loadPresets(dir).presets.map((p) => p.name);
}

export function findPreset(name: string, dir?: string): Preset | undefined {
  return loadPresets(dir).presets.find((p) => p.name === name);
}

export type PresetMatchReason = "forced" | "serverInfo" | "package" | "url";

export interface PresetMatch {
  preset: Preset;
  how: PresetMatchReason;
  /** In words, for `check` and stderr. */
  detail: string;
}

function hostMatches(host: string, pattern: string): boolean {
  let p = pattern.toLowerCase();
  if (p.includes("://")) {
    try {
      p = new URL(p).hostname;
    } catch {
      return false;
    }
  } else {
    p = p.split("/")[0]!.split(":")[0]!;
  }
  const h = host.toLowerCase();
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)) || h === p.slice(2);
  return h === p;
}

/**
 * Picks the preset for a server. `preset: false` disables, `preset: "name"` forces.
 * Otherwise the first match by serverInfo.name, then by package, then by URL host.
 */
export function matchPreset(
  server: ServerConfig,
  serverInfoName: string | undefined,
  presets: readonly Preset[] = loadPresets().presets,
): PresetMatch | undefined {
  if (server.preset === false) return undefined;
  if (typeof server.preset === "string") {
    const p = presets.find((x) => x.name === server.preset);
    return p ? { preset: p, how: "forced", detail: `named in the config` } : undefined;
  }
  if (serverInfoName) {
    const lower = serverInfoName.toLowerCase();
    const p = presets.find((x) => x.match.serverInfoNames?.some((n) => n.toLowerCase() === lower));
    if (p) return { preset: p, how: "serverInfo", detail: `the server calls itself "${serverInfoName}"` };
  }
  if (server.command) {
    const pkgs = packagesInCommandLine(server.command, server.args ?? []);
    for (const p of presets) {
      const hit = p.match.packages?.find((m) => pkgs.includes(m));
      if (hit) return { preset: p, how: "package", detail: `the command runs the package ${hit}` };
    }
  }
  if (server.url) {
    let host: string | undefined;
    try {
      host = new URL(server.url).hostname;
    } catch {
      host = undefined;
    }
    if (host) {
      const p = presets.find((x) => x.match.urls?.some((u) => hostMatches(host, u)));
      if (p) return { preset: p, how: "url", detail: `the URL host is ${host}` };
    }
  }
  return undefined;
}

/** The preset's entry for one tool, if any. */
export function presetTool(preset: Preset | undefined, tool: string): ToolConfig | undefined {
  return preset?.tools?.[tool];
}
