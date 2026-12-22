import { describe, expect, it } from "vitest";
import { computeExposedNames } from "../../../src/proxy/naming.js";

const names = (r: ReturnType<typeof computeExposedNames>) => r.entries.map((e) => e.exposed);

describe("exposed names", () => {
  it("unique names stay unchanged", () => {
    const r = computeExposedNames([
      { server: "a", tool: "x" },
      { server: "b", tool: "y" },
    ]);
    expect(names(r)).toEqual(["x", "y"]);
    expect(r.warnings).toEqual([]);
  });

  it("every tool in a collision gets <server>_<tool>", () => {
    const r = computeExposedNames([
      { server: "github", tool: "search" },
      { server: "linear", tool: "search" },
      { server: "linear", tool: "create_issue" },
    ]);
    expect(names(r)).toEqual(["github_search", "linear_search", "create_issue"]);
    expect(r.byExposed.get("linear_search")).toEqual({ server: "linear", tool: "search" });
  });

  it("a collision with one of the proxy's own tools is prefixed", () => {
    const r = computeExposedNames([{ server: "db", tool: "recent_writes" }]);
    expect(names(r)).toEqual(["db_recent_writes"]);
  });

  it("is the same for the same input", () => {
    const input = [
      { server: "a", tool: "t" },
      { server: "b", tool: "t" },
      { server: "a", tool: "u" },
    ];
    expect(names(computeExposedNames(input))).toEqual(names(computeExposedNames(input)));
  });

  it("a prefixed name that is already taken gets a number", () => {
    const r = computeExposedNames([
      { server: "a", tool: "t" },
      { server: "x", tool: "a_t" },
      { server: "b", tool: "t" },
    ]);
    expect(names(r)).toEqual(["a_t_2", "a_t", "b_t"]);
  });

  it("warns when a name passes 60 characters", () => {
    const long = "a_really_long_tool_name_that_goes_on_and_on_for_a_while";
    const r = computeExposedNames([
      { server: "server-with-long-name", tool: long },
      { server: "other", tool: long },
    ]);
    expect(r.warnings.some((w) => w.includes("Cursor") && w.includes("server-with-long-name_" + long))).toBe(true);
  });
});
