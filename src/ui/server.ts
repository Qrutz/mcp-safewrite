/**
 * The local approval page, served with node:http on 127.0.0.1 only.
 *
 * Guards, all on every request:
 *  - a random token made at startup (query on first load, then a cookie or the
 *    x-safewrite-token header). State changes accept the header only.
 *  - the Host header must be 127.0.0.1:<port> or localhost:<port>, which stops
 *    DNS rebinding.
 *  - a POST with an Origin header that is not the page's own origin is refused.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Store, WriteRecord } from "../types.js";
import { approvedWords } from "../cli/format.js";
import { renderLog, renderPage, renderPending, renderUnknown, type PageState, type Section } from "./page.js";

export const DEFAULT_UI_PORT = 4477;
/** Who a decision made on the page is recorded as. */
export const WEB_DECIDER = "web page";
export const TOKEN_HEADER = "x-safewrite-token";
const LOG_ROWS = 100;
const MAX_BODY = 16 * 1024;

export interface UiOptions {
  store: Store;
  /** Default 4477. If taken, a free port is used. 0 picks a free port. */
  port?: number;
  now?: () => number;
  /** For tests. Default: random. */
  token?: string;
}

export interface UiHandle {
  /** The address to open, token included. */
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => {
      server.off("listening", onListening);
      reject(e);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function startUi(o: UiOptions): Promise<UiHandle> {
  const now = o.now ?? (() => Date.now());
  const token = o.token ?? randomBytes(24).toString("base64url");
  const tokenBuf = Buffer.from(token);
  let port = 0;

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, { ok: false, message: `The page hit an error: ${(e as Error).message}` });
      else res.end();
    });
  });

  const tokenMatches = (given: string | undefined | null): boolean => {
    if (!given) return false;
    const b = Buffer.from(given);
    return b.length === tokenBuf.length && timingSafeEqual(b, tokenBuf);
  };

  const cookieName = () => `safewrite_${port}`;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host;
    const ownHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!host || !ownHosts.includes(host)) {
      sendText(res, 421, "Refused: this page only answers to 127.0.0.1 or localhost on its own port.");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${host}`);
    const fromHeader = headerValue(req, TOKEN_HEADER);
    const fromQuery = url.searchParams.get("token");
    const fromCookie = readCookie(req, cookieName());

    if (req.method === "POST") {
      // Only the header counts for a change: a cookie is sent by the browser on its own, a header is not.
      if (!tokenMatches(fromHeader)) {
        send(res, 401, { ok: false, message: "Refused: the request has no valid token header." });
        return;
      }
      const origin = headerValue(req, "origin");
      if (origin !== undefined && origin !== `http://${host}`) {
        send(res, 403, { ok: false, message: "Refused: the request came from another site." });
        return;
      }
      const type = headerValue(req, "content-type") ?? "";
      if (!/^application\/json\b/i.test(type)) {
        send(res, 415, { ok: false, message: "Refused: send JSON." });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch (e) {
        send(res, 400, { ok: false, message: (e as Error).message });
        return;
      }
      handlePost(url.pathname, body, res);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("allow", "GET, POST");
      sendText(res, 405, "Method not allowed.");
      return;
    }
    if (!(tokenMatches(fromHeader) || tokenMatches(fromQuery) || tokenMatches(fromCookie))) {
      sendText(res, 401, "Refused: open the address with the token that mcp-safewrite ui printed.");
      return;
    }

    if (url.pathname === "/") {
      const nonce = randomBytes(16).toString("base64");
      const html = renderPage({ token, nonce, state: state() });
      res.statusCode = 200;
      securityHeaders(res);
      res.setHeader(
        "content-security-policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ` +
          "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (tokenMatches(fromQuery)) {
        res.setHeader("set-cookie", `${cookieName()}=${token}; Path=/; HttpOnly; SameSite=Strict`);
      }
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }
    if (url.pathname === "/api/state") {
      send(res, 200, state());
      return;
    }
    sendText(res, 404, "Not found.");
  }

  function state(): PageState {
    const t = now();
    try {
      o.store.sweep(t);
    } catch {
      // A failed sweep must not hide the page. The rows are shown as they are.
    }
    const pending = o.store
      .list({ status: "pending", limit: 1000 })
      .filter((r) => r.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt);
    const unknown = o.store
      .list({ status: "unknown", limit: 1000 })
      .filter((r) => r.status === "unknown")
      .sort((a, b) => a.createdAt - b.createdAt);
    const log = o.store
      .list({ limit: LOG_ROWS, includeDryRuns: true })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, LOG_ROWS);
    return {
      now: t,
      pending: section(pending, renderPending(pending, t)),
      unknown: section(unknown, renderUnknown(unknown, t)),
      log: section(log, renderLog(log, t)),
    };
  }

  function handlePost(path: string, body: Record<string, unknown>, res: ServerResponse): void {
    const id = typeof body["id"] === "string" ? body["id"] : "";
    if (!/^w_[A-Za-z0-9_-]{1,64}$/.test(id)) {
      send(res, 400, { ok: false, message: "Refused: the request has no valid write id." });
      return;
    }
    let out: WriteRecord | { refused: string };
    let done: (r: WriteRecord) => string;
    if (path === "/api/approve") {
      out = o.store.approve(id, WEB_DECIDER);
      done = (r) => approvedWords(r, o.store.isWatched(r.id), now());
    } else if (path === "/api/reject") {
      const raw = typeof body["reason"] === "string" ? body["reason"].trim().slice(0, 500) : "";
      out = o.store.reject(id, WEB_DECIDER, raw === "" ? undefined : raw);
      done = (r) => `Rejected ${r.id}. Nothing was sent.`;
    } else if (path === "/api/release") {
      out = o.store.release(id, WEB_DECIDER);
      done = (r) => `Released ${r.id}. It no longer holds its key. The write stays in the log as done, and the same call can be sent again.`;
    } else if (path === "/api/resolve") {
      const outcome = body["outcome"];
      if (outcome !== "happened" && outcome !== "did_not_happen") {
        send(res, 400, { ok: false, message: 'Refused: outcome must be "happened" or "did_not_happen".' });
        return;
      }
      out = o.store.resolve(id, outcome, WEB_DECIDER);
      done = (r) =>
        outcome === "happened"
          ? `Marked ${r.id} as happened. It is now ${r.status} and keeps its key.`
          : `Marked ${r.id} as not happened. It is now ${r.status} and its key is free.`;
    } else {
      send(res, 404, { ok: false, message: "Not found." });
      return;
    }
    if ("refused" in out && typeof out.refused === "string") {
      send(res, 409, { ok: false, message: out.refused });
      return;
    }
    const rec = out as WriteRecord;
    send(res, 200, { ok: true, message: done(rec), id: rec.id, status: rec.status });
  }

  const requested = o.port ?? DEFAULT_UI_PORT;
  try {
    port = await listen(server, requested);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || requested === 0) throw e;
    port = await listen(server, 0);
  }

  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function section(rows: WriteRecord[], html: string): Section {
  const sig = createHash("sha256").update(JSON.stringify(rows)).digest("base64url").slice(0, 22);
  return { sig, html, count: rows.length };
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Refused: the request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new Error("Refused: the request body is not a JSON object."));
      }
    });
    req.on("error", reject);
  });
}

function securityHeaders(res: ServerResponse): void {
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("cross-origin-resource-policy", "same-origin");
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  securityHeaders(res);
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status;
  securityHeaders(res);
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(text + "\n");
}
