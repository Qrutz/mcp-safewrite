import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

let cached: string | undefined;

/** The package version, read from package.json two levels above this file (src/proxy or dist/proxy). */
export function packageVersion(): string {
  if (cached) return cached;
  try {
    const raw = readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8");
    cached = String((JSON.parse(raw) as { version?: unknown }).version ?? "0.0.0");
  } catch {
    cached = "0.0.0";
  }
  return cached;
}
