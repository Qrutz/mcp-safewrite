# MCP community post draft

For the MCP community Discord or the GitHub discussions. Not posted.

```
Question for server authors: should idempotency keys be in the protocol?

I built mcp-safewrite, a local proxy that makes writes through existing MCP servers safe to repeat (https://github.com/OWNER/mcp-safewrite). Since models cannot set _meta, it adds an optional idempotency_key argument to each write tool's schema and strips it before forwarding. It also handles "sent, no answer" by refusing to resend until a read tool confirms what happened.

This works, but it is a workaround. With SSE resumability gone in 2026-07-28, a dropped stream means the client resends tools/call with a new id, and the server cannot tell it is the same call.

Would you accept a standard key, in _meta or as a reserved argument, and dedupe on it in your server? Or should this stay outside the protocol, in proxies and in each server? If you already dedupe, how do you key it?
```
