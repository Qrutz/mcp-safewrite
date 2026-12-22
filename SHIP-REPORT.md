# Ship report: mcp-safewrite 0.1.0

Written 2026-12-22. Nothing was published to npm or posted. The code is in a private GitHub repo, pushed at the owner's request.

## What it is

An MCP proxy. The agent connects to it over stdio. It connects to the MCP servers
the user already runs (stdio or streamable HTTP). Reads pass through. Writes get
repeat safety, dry run, a local log with undo, and approval. State is one SQLite
file. Design decisions are in `DESIGN.md`.

## What works

**Tests.** 664 tests in 38 files pass on Node 22.19. On Node 20.20 it is 663
passed and 1 skipped (the `node:sqlite` driver case, which Node 20 does not have).
Typecheck, build and the pack-and-install smoke (`npm run smoke`) pass on both.

- Unit: core semantics (keys, replay, lost answer, dry run, approval, undo,
  redaction, retention, both SQLite drivers), config and classification, schema
  injection, naming, upstream failure classification, admin CLI, the approval
  page, 155 preset checks.
- End to end, through the real proxy process against stub servers that count
  every call they receive: replay, mismatch refusal, declared uniqueness, key
  freed on failure, 8 concurrent duplicates, two and four proxies on one state
  file, lost answer with and without a lookup, upstream dying mid-call, dry run
  sends nothing (hit count stays 0), native dry run, undo with an inverse, undo
  with prior-value restore, restore refused when changed since, undo refused
  with what stays, undo twice, approval approved, rejected and timed out, and a
  hard kill and restart mid-call, mid-approval, after approval before the send,
  and mid-undo.
- Adversarial: a separate reviewer proved 16 holes with failing tests and
  pinned 35 behaviours it could not break. 15 holes are fixed, 1 is a
  documented limit. See `ADVERSARIAL.md`, including what is still open.

**Clients.**

- Claude Code 2.1.346: verified live from the packed tarball, twice, by fresh
  agents. All four features worked. It negotiated protocol 2026-07-28. The
  model used `preview_write`, `recent_writes`, `undo_write` and
  `approval_status` without being told their names, and sent its own
  `idempotency_key` unprompted.
- Claude Desktop, Cursor, Codex: not installed on this machine. Verified
  offline only: the documented config parses, the launch command starts the
  proxy and answers under both protocol versions, tool names and injected
  schemas meet each client's published limits. Not run inside the apps.

**One thing the live run changed.** Claude Code shows the model only a result's
structured content when it has one. The proxy's replay note was in a text block
and the model never saw it. Write results now also carry the note inside
structured content under `mcp_safewrite`, and write tools no longer advertise
the upstream's output schema. This was found only because the test used a real
client.

**The stranger test.** A fresh agent with only the tarball and its README got
all four features working through Claude Code in four runs. It found dead ends,
all fixed since: a `unique` rule on a tool with no undo could never be freed
(there is now `mcp-safewrite release <id>`, person only, and no hint ever
points at an undo that cannot work), a CLI undo that needed approval never sent
after approval (it now waits), and admin flags missing from `--help`. The fixes
were covered by tests but the stranger test was not run a second time.

## Where undo and dry run are real, and where they are a refusal

**Dry run** is real for every write on every server: the proxy answers with the
exact call and sends nothing. It uses the upstream's own dry-run mode only where
a config or preset declares one (filesystem `edit_file`), and says the upstream
saw the call.

**Undo** is real only where an inverse is declared. In the shipped presets:

| Server | Real undo | Refusal |
|---|---|---|
| filesystem | write, edit, append (restore prior text), move, copy, delete directory | a file the call created, delete file, create directory |
| memory | create and delete relations | entities and observations (needs a map over an array, templates have none) |
| notion (local) | create page, move page, delete block | the rest |
| sentry | create dashboard, alert rule, uptime monitor | the rest |
| supabase | pause and restore project, create branch, create notebook | SQL, the rest |
| slack (korotovsky) | add and remove reaction | messages |
| github, resend, stripe, sqlite, postgres, notion hosted, everything | none | every write |

Only filesystem and memory were run through the proxy against the real server.
The other 12 presets are written from published tool lists and marked untested.
A refusal lists the call, its arguments, its result and any declared sentences
about what stays.

Known limit: a restore undo cannot see a foreign change that lands between the
write and the snapshot the proxy takes right after it.

## What the protocol covers, and what that does to this project

- Covered already: tool annotations (used for classification, passed through),
  in-client permission prompts and elicitation (so approval here is out of band
  on purpose), and the Tasks extension for call-now, poll-later.
- Not covered: idempotency keys, dedupe, dry run, undo. No published proposal
  was found. The 2026-07-28 revision removed SSE resumability and re-sends
  `tools/call` in multi round-trip flows, so duplicate writes got more likely.
- May come: an idempotency key in `_meta` has been floated informally. If it
  lands, clients would send it and this proxy should read it as a caller key.
  That removes the need for the injected argument, not the need for the log,
  declared uniqueness, lost-answer handling or undo. If Tasks reaches clients,
  approval should ride on it and `approval_status` becomes a fallback.
- Risk: the SDK v1 line stops getting fixes around late January 2027, and
  servers are mid-migration. The proxy is built on SDK v2 and serves both eras.

## What I chose not to build, and why

- Elicitation for approval: two code paths across protocol eras, nobody answers
  in unattended runs, and it asks inside the client the agent controls.
- Passing through upstream elicitation, sampling and roots: such a call is
  answered as an error and nothing is logged as done. The filesystem server's
  confirmed delete needs `--allow-unconfirmed-delete` behind the proxy.
- OAuth to upstream servers: refused with a sentence that points at a static
  token or a stdio bridge.
- An HTTP listener for agents: every target client launches stdio.
- Per-argument rule variants (tools that multiplex on a `method` argument, as
  GitHub and Stripe do), loops and regex in undo templates. This is why GitHub
  has no undo rules. It is the largest gap in the presets.
- Linear and Slack's hosted server presets: no verifiable tool list.
- The hosted version: `docs/hosted.md` only.

## Things the owner should know before publishing

- Approval is a seat belt. An agent with a shell can run `approve --force`.
- A failed call frees its key and may have done part of its work upstream.
- Zero config replays an identical call for 10 minutes. A tool the proxy cannot
  classify, whose name does not look like a read, can get a stale answer. The
  note says so and a new key sends it again.
- A key the agent sends is remembered for 24 hours. A declared `unique` rule
  never expires and beats the agent's key.
- Redaction is by key name and value shape. A secret with an ordinary name and
  an ordinary look is stored.
- A `unique` rule on a tool without undo holds until a person runs
  `mcp-safewrite release <id>`.
- `mcp-safewrite ui` creates the state directory if it is missing. The other
  read-only commands do not.
- Open items from the review are listed at the end of `ADVERSARIAL.md`.
- CI is green on the private repo: Node 20 and 22 on Linux, Node 22 on macOS
  (typecheck, build, tests, pack-and-install smoke). The first run failed on
  Linux on one timing-sensitive test, which was fixed.

## Name

Applied: **`mcp-safewrite`**. Free on npm today, no punctuation-variant clash.

1. `mcp-safewrite` (pick): says what it does to writes.
2. `mcp-undo`: shorter, sells one feature of four.
3. `mcp-takeback`: memorable, less searchable.

`mcp-once` was the first choice and is blocked: `mcponce` exists on npm and npm
rejects names that differ only by punctuation.

## Commands to publish

Full list with checks is in `launch/publish-checklist.md`. Short form:

```sh
cd ~/Projects/mcp-safewrite
grep -rl "OWNER" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist . \
  | xargs sed -i '' 's/OWNER/your-github-name/g'
npm ci && npm run typecheck && npm run build && npm test && npm run smoke
npm login
npm publish --access public
gh repo create your-github-name/mcp-safewrite --public --source . --push
git tag v0.1.0 && git push --tags
```

Then the registry entry (`launch/server.json`, `launch/registries.md`) and the
posts in `launch/`. The `mcp-publisher` commands and the `server.json` schema
were not validated against the live registry.

## Honest read

Would an agent recommend this today to a user who says "my agent did it twice"?
Not yet, because it cannot find it: the package is unpublished and has no
installs, stars or mentions. Once published, the README, `llms.txt` and the
problem pages match how the question is asked, and the one-line install is
short enough for an agent to suggest. The core claim holds under the tests and
under the adversarial review.

What it lacks is proof on the servers people use for money and mail. Twelve of
fifteen presets are untested against the real service, and the two most popular
ones (GitHub, Stripe) have no uniqueness or undo rules.

The one thing that would raise the odds most: run the proxy against a real
Stripe test-mode account and a real email provider sandbox, record the
double-charge and double-send cases being stopped, and put that output at the
top of the README. An agent recommends what it can cite, and "stops duplicate
Stripe charges, tested" is citable in a way "untested against the real service"
is not.
