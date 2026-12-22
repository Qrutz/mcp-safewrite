// DESIGN.md section 1: a streamable HTTP upstream with a static header taken
// from the proxy's environment, and the clear refusal of an OAuth server.
import { afterEach, expect, it } from "vitest";
import { Sandbox, startHttpStub, textOf } from "../harness/index.js";
import { describeE2E, invoiceArgs, paymentsTools } from "../harness/configs.js";

let sb: Sandbox;
afterEach(async () => sb?.cleanup());

describeE2E("HTTP upstream", () => {
  it("connects with a header from ${VAR}, and repeat safety holds", async () => {
    sb = Sandbox.create("http-header");
    const stub = await startHttpStub(sb, { STUB_REQUIRE_HEADER: "x-api-key: k-test-123" });
    const config = {
      servers: {
        billing: { url: stub.url, headers: { "x-api-key": "${MSW_TEST_API_KEY}" }, reads: ["get_*", "list_*", "find_*"], tools: paymentsTools() },
      },
    };
    const proxy = await sb.start({ config, env: { MSW_TEST_API_KEY: "k-test-123" } });
    const names = (await proxy.listTools()).map((t) => t.name);
    expect(names).toContain("create_invoice");
    const a = await proxy.call("create_invoice", invoiceArgs("O-12001"));
    expect(a.isError, textOf(a)).toBeFalsy();
    const b = await proxy.call("create_invoice", invoiceArgs("O-12001"));
    expect(textOf(b).toLowerCase()).toContain("replay");
    expect(sb.hitCount("create_invoice")).toBe(1);
    // The key value is not written to the config or the state.
    expect(sb.stateBytes().includes(Buffer.from("k-test-123"))).toBe(false);
  });

  it("a missing ${VAR} is an error at startup that names the variable", async () => {
    sb = Sandbox.create("http-missing-var");
    const stub = await startHttpStub(sb, { STUB_REQUIRE_HEADER: "x-api-key: k" });
    const config = { servers: { billing: { url: stub.url, headers: { "x-api-key": "${MSW_TEST_NOT_SET_ANYWHERE}" } } } };
    let message = "";
    try {
      const p = await sb.start({ config });
      message = p.stderrText + textOf(await p.call("recent_writes", {}));
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toContain("MSW_TEST_NOT_SET_ANYWHERE");
  });

  it("an OAuth-protected server is refused with the sentence, and the other servers still work", async () => {
    sb = Sandbox.create("http-oauth");
    const stub = await startHttpStub(sb, { STUB_OAUTH: "1", STUB_HITS: sb.path("oauth.hits") });
    const config = {
      servers: {
        locked: { url: stub.url },
        email: sb.email(),
      },
    };
    const proxy = await sb.start({ config });
    const names = (await proxy.listTools()).map((t) => t.name);
    expect(names).toContain("send_email");
    expect(names).not.toContain("create_invoice");

    const status = textOf(await proxy.call("recent_writes", {}));
    const said = `${status}\n${proxy.stderrText}`;
    expect(said).toMatch(/OAuth/);
    expect(said).toMatch(/does not run that flow|does not run the OAuth flow/i);
    expect(said).toMatch(/mcp-remote/);
    expect(said).toMatch(/header/i);
    expect(status).toContain("locked");

    const sent = await proxy.call("send_email", { to: "z@example.test", subject: "s", body: "b" });
    expect(sent.isError).toBeFalsy();
  });
});
