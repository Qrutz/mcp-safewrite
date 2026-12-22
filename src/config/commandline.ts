/** Reading a stdio command line: the server name it suggests and the packages it runs. */

import { basename, dirname, extname } from "node:path";

const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx", "pipx", "dlx"]);
const INTERPRETERS = new Set(["node", "nodejs", "python", "python3", "deno", "bun", "tsx", "ts-node", "uv"]);

/** The first package-like argument of a runner command line, for example "@scope/pkg-name@1.2" for `npx -y @scope/pkg-name@1.2`. */
function runnerPackage(command: string, args: string[]): string | undefined {
  const cmd = basename(command).replace(/\.(cmd|exe)$/i, "");
  let rest = args;
  if ((cmd === "pnpm" || cmd === "yarn" || cmd === "npm") && (args[0] === "dlx" || args[0] === "exec")) rest = args.slice(1);
  else if (cmd === "uv" && args[0] === "run") rest = args.slice(1);
  else if (cmd === "uv" && args[0] === "tool" && args[1] === "run") rest = args.slice(2);
  else if (!PACKAGE_RUNNERS.has(cmd)) return undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--package" || a === "-p" || a === "--from") return rest[i + 1];
    if (a.startsWith("--package=")) return a.slice("--package=".length);
    if (a.startsWith("-")) continue;
    return a;
  }
  return undefined;
}

/** "@scope/pkg@1.2.3" -> "@scope/pkg", "pkg@latest" -> "pkg", "image:tag" -> "image". */
export function stripVersion(spec: string): string {
  if (spec.startsWith("@")) {
    const at = spec.indexOf("@", 1);
    return at === -1 ? spec : spec.slice(0, at);
  }
  const at = spec.indexOf("@");
  let out = at === -1 ? spec : spec.slice(0, at);
  const colon = out.lastIndexOf(":");
  if (colon > out.lastIndexOf("/")) out = out.slice(0, colon);
  return out;
}

/** Package names that a stdio command line runs, for preset matching. */
export function packagesInCommandLine(command: string, args: string[] = []): string[] {
  const found = new Set<string>();
  const runner = runnerPackage(command, args);
  if (runner) found.add(stripVersion(runner));
  for (const token of [command, ...args]) {
    const norm = token.replace(/\\/g, "/");
    const i = norm.lastIndexOf("node_modules/");
    if (i !== -1) {
      const parts = norm.slice(i + "node_modules/".length).split("/");
      if (parts[0] === ".bin") continue;
      const pkg = parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
      if (pkg) found.add(pkg);
      continue;
    }
    if (token.startsWith("-")) continue;
    found.add(stripVersion(token));
  }
  return [...found].filter((p) => p !== "");
}

/** A server name from a command line: `npx -y @scope/pkg-name` gives "pkg-name", `/usr/bin/foo` gives "foo". */
export function deriveServerName(command: string, args: string[] = []): string {
  let raw: string | undefined;
  const pkg = runnerPackage(command, args);
  if (pkg) {
    const bare = stripVersion(pkg);
    raw = bare.split("/").pop();
  } else {
    const cmd = basename(command).replace(/\.(cmd|exe)$/i, "");
    if (INTERPRETERS.has(cmd)) {
      const script = args.find((a) => !a.startsWith("-") && a !== "run");
      if (script) {
        const b = basename(script);
        raw = b.slice(0, b.length - extname(b).length);
        if (raw === "index" || raw === "main" || raw === "server") raw = basename(dirname(script)) === "dist" ? basename(dirname(dirname(script))) : basename(dirname(script)) || raw;
      }
    }
    raw ??= cmd.slice(0, cmd.length - extname(cmd).length) || cmd;
  }
  const clean = (raw ?? "server").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").replace(/-+$/, "");
  return clean || "server";
}
