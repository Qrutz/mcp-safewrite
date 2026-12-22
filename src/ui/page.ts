/**
 * The HTML of the local approval page. One string, inline CSS and a little
 * inline JavaScript, no external requests.
 *
 * Everything that comes from the store is attacker-controlled text (tool
 * arguments are written by the agent), so it passes through `esc` before it
 * reaches HTML. The client script only ever inserts HTML fragments rendered
 * here, and writes its own messages with textContent.
 */

import type { WriteRecord } from "../types.js";
import { RESOLVE_EXPLAINED, ageInWords, marks, oneLineJson, prettyJson, showInvisible, timeLeftInWords } from "../cli/format.js";

/** Escapes text for HTML element content and quoted attribute values. */
export function esc(value: unknown): string {
  // Control and invisible characters first: a bidi override could make the text a person
  // reads differ from the text that is sent.
  // eslint-disable-next-line no-control-regex
  return showInvisible(String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "?"))
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function ageSpan(at: number, now: number): string {
  return `<span class="age" data-at="${esc(at)}">${esc(ageInWords(at, now))}</span>`;
}

function leftSpan(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return `<span>no time limit</span>`;
  return `<span class="left" data-expires="${esc(expiresAt)}">${esc(timeLeftInWords(expiresAt, now))}</span>`;
}

function argsBlock(r: WriteRecord): string {
  return r.args === null
    ? `<p class="muted">Arguments were removed after the retention period.</p>`
    : `<pre>${esc(prettyJson(r.args))}</pre>`;
}

export function renderPending(rows: WriteRecord[], now: number): string {
  if (rows.length === 0) return `<p class="empty">Nothing is waiting.</p>`;
  return rows
    .map(
      (r) => `<article class="card" data-id="${esc(r.id)}">
  <header><code>${esc(r.id)}</code> <strong>${esc(r.server)} / ${esc(r.tool)}</strong></header>
  <p class="meta">Asked ${ageSpan(r.createdAt, now)}. Expires in ${leftSpan(r.approval.expiresAt, now)}.${r.keyLabel ? ` Key: ${esc(r.keyLabel)}.` : ""}${r.scopeLabel ? ` Scope: ${esc(r.scopeLabel)}.` : ""}</p>
  ${argsBlock(r)}
  <div class="actions">
    <button type="button" class="approve" data-act="approve" data-id="${esc(r.id)}">Approve</button>
    <label class="reason">Reason <input type="text" maxlength="500" autocomplete="off" data-reason-for="${esc(r.id)}" placeholder="optional, shown to the agent"></label>
    <button type="button" class="reject" data-act="reject" data-id="${esc(r.id)}">Reject</button>
  </div>
</article>`,
    )
    .join("\n");
}

export function renderUnknown(rows: WriteRecord[], now: number): string {
  if (rows.length === 0) return `<p class="empty">No write is waiting to be settled.</p>`;
  return rows
    .map(
      (r) => `<article class="card" data-id="${esc(r.id)}">
  <header><code>${esc(r.id)}</code> <strong>${esc(r.server)} / ${esc(r.tool)}</strong>${r.kind === "undo" && r.undoes ? ` <span class="mark">undo of ${esc(r.undoes)}</span>` : ""}</header>
  <p class="meta">Sent ${ageSpan(r.sentAt ?? r.createdAt, now)}.${r.detail ? ` ${esc(r.detail)}` : ""}${r.scopeLabel ? ` Scope: ${esc(r.scopeLabel)}.` : ""}</p>
  ${argsBlock(r)}
  <div class="actions">
    <button type="button" data-act="happened" data-id="${esc(r.id)}">It happened</button>
    <button type="button" data-act="did_not_happen" data-id="${esc(r.id)}">It did not happen</button>
  </div>
</article>`,
    )
    .join("\n");
}

export function renderLog(rows: WriteRecord[], now: number): string {
  if (rows.length === 0) return `<p class="empty">The log is empty.</p>`;
  return rows
    .map((r) => {
      const m = marks(r);
      const a = r.approval;
      const facts: string[] = [];
      facts.push(`Status: ${esc(r.status)}.`);
      if (r.keyLabel || r.key) facts.push(`Key: ${esc(r.keyLabel ?? r.key)} (${esc(r.keySource ?? "unknown source")}${r.holdsKey ? "" : ", freed"}).`);
      if (a.required && a.decision) {
        facts.push(`${a.decision === "approved" ? "Approved" : "Rejected"}${a.decidedBy ? ` by ${esc(a.decidedBy)}` : ""}${a.reason ? `: ${esc(a.reason)}` : ""}.`);
      }
      if (r.scopeLabel) facts.push(`Scope: ${esc(r.scopeLabel)}.`);
      if (r.detail) facts.push(esc(r.detail));
      // Only a finished write that holds a key can be released. Other states have their own section or command.
      const release =
        r.holdsKey && r.status === "ok"
          ? `\n    <p class="actions"><button type="button" data-act="release" data-id="${esc(r.id)}">Release key</button> <span class="muted">The write stays logged as done. The same call can then be sent again.</span></p>`
          : "";
      return `<details class="row" data-id="${esc(r.id)}">
  <summary><span class="c-age">${ageSpan(r.createdAt, now)}</span><span class="c-status s-${esc(r.status)}">${esc(r.status)}</span><span class="c-tool">${esc(r.server)} / ${esc(r.tool)}</span><span class="c-args">${esc(oneLineJson(r.args, 80))}</span>${m.length ? `<span class="c-marks">${esc(m.join(", "))}</span>` : ""}</summary>
  <div class="body">
    <p><code>${esc(r.id)}</code> ${facts.join(" ")}</p>${release}
    <h4>Arguments</h4>
    ${argsBlock(r)}
    <h4>Result${r.resultPartial ? " (stored copy is partial)" : ""}</h4>
    ${r.result !== null ? `<pre>${esc(prettyJson(r.result))}</pre>` : r.lookupResult ? `<p class="muted">The call's own answer was lost. This is the lookup tool's answer.</p><pre>${esc(prettyJson(r.lookupResult))}</pre>` : `<p class="muted">No result stored.</p>`}
  </div>
</details>`;
    })
    .join("\n");
}

export interface Section {
  sig: string;
  html: string;
  count: number;
}

export interface PageState {
  now: number;
  pending: Section;
  unknown: Section;
  log: Section;
}

const UNKNOWN_EXPLAINED =
  "These calls were sent and no answer came back, so nobody knows if they ran. " +
  `"It happened": ${RESOLVE_EXPLAINED.happened.replace(/^Marking it as happened: /, "")} ` +
  `"It did not happen": ${RESOLVE_EXPLAINED.did_not_happen.replace(/^Marking it as not happened: /, "")}`;

const CSS = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #16181d; --muted: #555b66; --line: #d5d8de; --card: #f6f7f9;
  --ok: #17663a; --bad: #a8201a; --warn: #7a5300; --btn: #ffffff; --focus: #1d4ed8; }
@media (prefers-color-scheme: dark) { :root { --bg: #121417; --fg: #eceef2; --muted: #a3a9b4; --line: #343841; --card: #1b1e23;
  --ok: #6fd69a; --bad: #ff8f87; --warn: #f2c264; --btn: #23272e; --focus: #8ab4ff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 960px; margin: 0 auto; padding: 16px; }
h1 { font-size: 1.4rem; margin: 0 0 4px; }
h2 { font-size: 1.15rem; margin: 28px 0 8px; }
h4 { margin: 12px 0 4px; font-size: 0.95rem; }
p { margin: 4px 0; }
.muted, .meta, .empty, .note { color: var(--muted); }
.note { font-size: 0.95rem; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9rem; }
pre { background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 8px; margin: 6px 0;
  white-space: pre-wrap; word-break: break-word; max-height: 24rem; overflow: auto; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin: 10px 0; }
.card header { overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
.reason { display: flex; gap: 6px; align-items: center; flex: 1 1 220px; }
.reason input { flex: 1; min-width: 0; }
button, input { font: inherit; color: var(--fg); background: var(--btn); border: 1px solid var(--line); border-radius: 6px; padding: 6px 12px; }
button { cursor: pointer; font-weight: 600; }
button:disabled { opacity: 0.5; cursor: default; }
button.approve { border-color: var(--ok); color: var(--ok); }
button.reject { border-color: var(--bad); color: var(--bad); }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
#msg { min-height: 1.5em; font-weight: 600; }
#conn { color: var(--bad); }
.row { border-bottom: 1px solid var(--line); }
.row summary { cursor: pointer; padding: 6px 0; display: flex; flex-wrap: wrap; gap: 4px 12px; }
.row .body { padding: 0 0 10px 16px; overflow-wrap: anywhere; }
.c-age { min-width: 6.5em; color: var(--muted); }
.c-status { min-width: 5.5em; font-weight: 600; }
.c-tool { min-width: 10em; overflow-wrap: anywhere; }
.c-args { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85rem; color: var(--muted);
  flex: 1 1 200px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.c-marks, .mark { color: var(--warn); font-size: 0.9rem; }
.s-ok { color: var(--ok); } .s-failed, .s-rejected, .s-expired { color: var(--bad); } .s-unknown, .s-pending { color: var(--warn); }
.count { color: var(--muted); font-weight: normal; }
`;

const SCRIPT = `
(function () {
  "use strict";
  var token = document.querySelector('meta[name="safewrite-token"]').getAttribute("content");
  var skew = 0;
  var msg = document.getElementById("msg");
  var conn = document.getElementById("conn");
  // Keep the token out of the address bar and history once the page has it.
  if (location.search) history.replaceState(null, "", location.pathname);

  function words(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return (m < 10 && s % 60) ? m + "m " + (s % 60) + "s" : m + "m";
    var h = Math.floor(m / 60);
    if (h < 24) return (m % 60) ? h + "h " + (m % 60) + "m" : h + "h";
    var d = Math.floor(h / 24);
    return (d < 7 && h % 24) ? d + "d " + (h % 24) + "h" : d + "d";
  }
  function tick() {
    var now = Date.now() + skew;
    document.querySelectorAll("[data-at]").forEach(function (el) {
      var ms = now - Number(el.getAttribute("data-at"));
      el.textContent = ms < 5000 ? "just now" : words(ms) + " ago";
    });
    document.querySelectorAll("[data-expires]").forEach(function (el) {
      var ms = Number(el.getAttribute("data-expires")) - now;
      el.textContent = ms <= 0 ? "expired" : words(ms);
    });
  }
  function swap(name, part) {
    var box = document.getElementById(name);
    var count = document.getElementById(name + "-count");
    if (count) count.textContent = "(" + part.count + ")";
    if (box.getAttribute("data-sig") === part.sig) return;
    var reasons = {};
    box.querySelectorAll("input[data-reason-for]").forEach(function (i) { reasons[i.getAttribute("data-reason-for")] = i.value; });
    var open = {};
    box.querySelectorAll("details[open]").forEach(function (d) { open[d.getAttribute("data-id")] = true; });
    var active = document.activeElement && box.contains(document.activeElement) ? document.activeElement.getAttribute("data-reason-for") : null;
    box.innerHTML = part.html;
    box.setAttribute("data-sig", part.sig);
    box.querySelectorAll("input[data-reason-for]").forEach(function (i) {
      var id = i.getAttribute("data-reason-for");
      if (reasons[id]) i.value = reasons[id];
      if (active && id === active) i.focus();
    });
    box.querySelectorAll("details[data-id]").forEach(function (d) { if (open[d.getAttribute("data-id")]) d.open = true; });
  }
  function refresh() {
    return fetch("/api/state", { headers: { "x-safewrite-token": token }, cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("status " + r.status);
        return r.json();
      })
      .then(function (s) {
        skew = s.now - Date.now();
        conn.textContent = "";
        swap("pending", s.pending);
        swap("unknown", s.unknown);
        swap("log", s.log);
        tick();
      })
      .catch(function () {
        conn.textContent = "The page lost contact with mcp-safewrite ui. Is it still running?";
      });
  }
  document.addEventListener("click", function (ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest("button[data-act]") : null;
    if (!b) return;
    var act = b.getAttribute("data-act");
    var body = { id: b.getAttribute("data-id") };
    var path = "/api/resolve";
    if (act === "approve") path = "/api/approve";
    else if (act === "release") {
      if (!window.confirm("Release the key of " + body.id + "? The same call can then be sent again.")) return;
      path = "/api/release";
    } else if (act === "reject") {
      path = "/api/reject";
      var card = b.closest(".card");
      var input = card ? card.querySelector("input[data-reason-for]") : null;
      if (input && input.value.trim()) body.reason = input.value.trim();
    } else body.outcome = act;
    b.disabled = true;
    fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-safewrite-token": token }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); })
      .then(function (j) { msg.textContent = j && j.message ? j.message : "No answer."; })
      .catch(function () { msg.textContent = "The request did not reach mcp-safewrite ui."; })
      .then(function () { b.disabled = false; return refresh(); });
  });
  tick();
  setInterval(tick, 1000);
  setInterval(refresh, 2000);
})();
`;

/** The whole page. `nonce` allows the inline style and script under the page's Content-Security-Policy. */
export function renderPage(o: { token: string; nonce: string; state: PageState }): string {
  const s = o.state;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="safewrite-token" content="${esc(o.token)}">
<title>mcp-safewrite</title>
<style nonce="${esc(o.nonce)}">${CSS}</style>
</head>
<body>
<main>
<h1>mcp-safewrite</h1>
<p class="note">Calls waiting for a person, writes with no answer, and the recent log. This page reads and writes the local state file only. It refreshes every 2 seconds.</p>
<p id="msg" role="status" aria-live="polite"></p>
<p id="conn" role="alert"></p>

<h2>Waiting for approval <span class="count" id="pending-count">(${s.pending.count})</span></h2>
<section id="pending" data-sig="${esc(s.pending.sig)}">
${s.pending.html}
</section>

<h2>Sent, no answer <span class="count" id="unknown-count">(${s.unknown.count})</span></h2>
<p class="note">${esc(UNKNOWN_EXPLAINED)}</p>
<section id="unknown" data-sig="${esc(s.unknown.sig)}">
${s.unknown.html}
</section>

<h2>Recent writes <span class="count" id="log-count">(${s.log.count})</span></h2>
<p class="note">The last 100 writes, newest first. Click a row to see its arguments and result. Undo is not done here: the agent calls <code>undo_write</code>, or you run <code>mcp-safewrite undo &lt;id&gt;</code>.</p>
<section id="log" data-sig="${esc(s.log.sig)}">
${s.log.html}
</section>
</main>
<script nonce="${esc(o.nonce)}">${SCRIPT}</script>
</body>
</html>
`;
}
