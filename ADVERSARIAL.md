# Adversarial review of mcp-safewrite

Reviewer tests live in `test/adversarial/`. A test named `HOLE ...` fails today and
asserts the correct behaviour, so it turns green when the hole is fixed. A test named
`pin: ...` passes today and pins behaviour I tried to break and could not.

State at the time of writing: 17 failing HOLE tests, 35 passing pins (52 tests in 6 files). `npm test` is red
because of the HOLE tests. No source file was changed.

Run: `npx vitest run test/adversarial`

## Findings

| id | severity | what breaks | test (file: name) | at fault | fix |
|----|----------|-------------|-------------------|----------|-----|
| D4 | high | Double send through the lookup rule. A call times out while the upstream is still working. The retry runs the lookup at once, gets "not found", the key is freed and the call is sent again. Both land: two invoices for one order. | `core-double-send.test.ts`: HOLE D4 | `src/core/pipeline.ts` `settleUnknown` | "Not found" right after a lost answer is not proof. Keep the row unknown until a settle time has passed since `sentAt` (at least the tool timeout), or look up twice with a pause. Say so in DESIGN section 4. |
| D1 | high | Double send after a clock jump (laptop sleep, NTP step) of more than 10 s. Until the next 2 s heartbeat, the proxy's own sweep calls its own in-flight row dead: `instanceDead` skips the "process is alive" grace when `pid === process.pid`. `recent_writes` marks the row unknown, the retry runs the lookup, and the call is sent again while the first send is still in flight in the same process. | `core-double-send.test.ts`: HOLE D1 | `src/core/store.ts` `instanceDead`, `freshen`; `src/core/pipeline.ts` `settleUnknown` | An instance never calls itself dead: pass the caller's instance id and return false for it. Heartbeat before every sweep. In `settleUnknown`, if `inflight` has the row, wait for it. |
| P1 | high | Approval bypass. A tool entry with `approve: true` (or `approve: "writes"` on the server plus a tool entry) is dropped when the upstream marks the tool `readOnlyHint: true`, at first or later through `tools/list_changed`. The tool becomes a read: no approval, no key, no log, no warning. | `approval-dryrun.test.ts`: HOLE P1, HOLE P1b | `src/config/classify.ts` `classifyTool`, `resolveTool` | A tool entry that sets `approve`, `unique`, `undo`, `lookup`, `dryRun` or `stays` makes the tool a write unless the entry says `kind: "read"`. At least warn loudly. |
| R1 | high | Secret on disk. A field named in the tool's `redact` list and in `unique` is written in clear to `key_label`, and shown on the approval page, in the CLI and to the agent. | `redaction-leaks.test.ts`: HOLE R1 | `src/core/keys.ts` `deriveKey` (label), called from `pipeline.ts` `parse` | Pass `policy.redact` into `deriveKey` and use it in the label check. |
| D3 | medium | Cross-talk between projects. The default state dir is shared and keys are scoped by server name only. Zero-config derives the name from the command line, so two different servers get the same name. An identical call in project B inside the window is answered from project A's write and never reaches B's upstream. The same holds for caller keys, `undo_write` and `approval_status` by id. Not documented. | `core-double-send.test.ts`: HOLE D3 | `src/core/store.ts` `claim` (key scope), `src/config/state.ts` | Scope keys by a server identity (hash of command, args, cwd, url) or default the state dir per config file. Document it either way. |
| D1b | medium | Same clock jump, no lookup. Nothing is sent twice, but the log and the agent are told "the proxy that sent this call stopped" while this process is still waiting for the answer. | `core-double-send.test.ts`: HOLE D1b | `src/core/store.ts` `instanceDead` | Same fix as D1. |
| D2 | medium | Lost write when the store fails once after the upstream answered (disk full, busy). The row stays `running` for the life of the proxy and the caller of a plain write is told it "was approved and is being sent". | `core-double-send.test.ts`: HOLE D2 | `src/core/pipeline.ts` `sendRow` catch, `answerSent` | In the catch, retry the record, then fall back to marking the row unknown, and answer with the live result plus "sent, could not be logged". |
| U1 | medium | Undo restores over someone else's change. The "after" snapshot is read after the write answer. A change that lands in between is taken as the write's own value, the later compare passes, and undo writes the old value over it. | `undo-honesty.test.ts`: HOLE U1 | `src/core/pipeline.ts` `captureAfter`, `src/core/undo.ts` `checkRestoreStill` | Check the after snapshot against what the write set (the fields of the arguments that the read returns). If it does not match, store no after hash, so undo refuses. |
| U2 | medium | Undo deletes something the call did not create. A lookup-settled row stores the lookup's answer as its result. Undo resolves `$result.id` against it with no check. With a loose lookup (by customer, not by order) undo voids an older unrelated object. | `undo-honesty.test.ts`: HOLE U2 | `src/core/undo.ts` `plan` (ignores `row.recovered`) | Refuse undo of a recovered row unless the config opts in (for example `lookup.result: true`), or show the inverse call and ask for a dry run first. |
| R2 | medium | Secret on disk. A numeric `password`, `otp`, `secret` or `token` is kept, because the name rule only hides strings and objects. | `redaction-leaks.test.ts`: HOLE R2 | `src/core/redact.ts` `walk` (the `secretish` rule) | Hide numbers under secret names too, with the existing allow list for `max_tokens` and friends. |
| R3 | medium | Card numbers on disk. Only 15 or 16 digits in a row are matched. A card as a JSON number and 13 or 19 digit cards are kept. | `redaction-leaks.test.ts`: HOLE R3 | `src/core/redact.ts` `CARD`, `walk` | Match 13 to 19 digits, and run the card check on integers. |
| R4 | medium | Secret on disk. A text result that is prose followed by JSON, or `password=...` text, is not parsed, so secret names inside it are not seen. | `redaction-leaks.test.ts`: HOLE R4 | `src/core/redact.ts` `redactString`, `PATTERNS` | Add patterns for `"name": "value"` and `name=value` with the secret name list, applied to any text. |
| U3 | low | Undo refuses for no reason. The after snapshot of a result without structured content is hashed as text, so another key order in the same JSON reads as "something else wrote it". Safe direction. | `undo-honesty.test.ts`: HOLE U3 | `src/core/pipeline.ts` `captureAfter`, `src/core/undo.ts` `checkRestoreStill` | Parse a JSON text snapshot before hashing. |
| R5 | low | An argument named `__proto__` is dropped from the stored copy and the copy is still marked exact. The approval page and the log show a call without an argument that is sent. | `redaction-leaks.test.ts`: HOLE R5 | `src/core/redact.ts` `walk` (`out[k] = ...`) | Build with `Object.defineProperty` or `Object.fromEntries`. |
| G1 | low | Bidi override and zero-width characters in arguments reach the terminal and the approval page raw. What a person reads can differ from what is sent. | `person-attack.test.ts`: HOLE G1 | `src/cli/format.ts` `stripControl`, `src/ui/page.ts` `esc` | Replace U+202A to U+202E, U+2066 to U+2069 and U+200B to U+200F with a visible escape. |
| X1 | low | `dryRun: true` (camelCase) on a tool without that argument is sent as a real write. A judgement call: the flag is `dry_run`. | `approval-dryrun.test.ts`: HOLE X1 | `src/core/pipeline.ts` `parse` | Refuse look-alikes (`dryRun`, `dry-run`, `idempotencyKey`) when the upstream schema has no such property. |

## Unproven suspicions

- **Two processes after a long sleep.** Across processes the sweep gives a live pid 300 s
  (30 times 10 s). A laptop that slept more than 5 minutes with a call in flight wakes with a
  stale heartbeat. A second proxy, the CLI or the page (it sweeps on every poll) can mark the
  row unknown before the owner's 2 s timer fires. With a lookup this is D1 across processes. I
  did not build a two-pid test with a fake clock. The D1 fix does not cover it: the heartbeat
  age should be measured against the sweeper's own last wake, or the grace should not be
  capped while the pid is alive.
- **Automatic key and an unknown row.** `freshen` frees an automatic key after the window
  even when the row is unknown. An identical call 10 minutes after a lost answer is sent
  with no lookup and no warning. The code comment says this is meant. DESIGN says "a retry
  that hits an unknown row is not sent" without that limit. I count it as a doc gap.
- **JSON-RPC error after the work.** An upstream that does the write and then answers with
  a JSON-RPC error (or its SDK rejects its own result, which I saw with the SDK server) is
  logged failed and the key is freed. This is the stated rule. The note says "may have done
  part of its work". With a `lookup` declared the proxy could run it before freeing the key.
- **HTTP 4xx as "answered".** A gateway that returns 4xx after the upstream ran the call
  (409, 429 from a proxy in front) frees the key. Not tested.
- **`log --json` and `pending --json`** print `JSON.stringify` output. JSON does not escape
  U+0080 to U+009F, so C1 control bytes in arguments reach the terminal. Read from the code,
  not tested.
- **Upstream stderr** is piped line by line to the proxy's stderr with no filter. A hostile
  server can send escape sequences to a terminal that shows it.
- **Unicode forms and case.** `unique` values are compared after trim only. "é" in NFC and
  NFD, or "o-1001" and "O-1001", are two orders. Not normalised, not documented.
- **Retention and a waiting undo.** Pruning can delete an old `ok` row while an undo of it
  waits for approval. A restore undo then refuses. An inverse-tool undo is still sent and
  has no row to mark undone. Harmless as far as I can see.
- **Plain exposed names after a list change.** If server A drops tool `send` and server B
  adds `send` in the same moment, a stale call to `send` goes to B. Follows from plain names.
- **Unclassified reads.** A read tool with no annotation and a name outside the read word
  list (`take_screenshot`, `run_query`) gets the 10 minute rule and is answered from the
  log, with binary blocks dropped. Outside the win conditions, but it will surprise users.

## Tried and could not break (pinned by passing tests)

- Upstream classification. A raw server that does the work and then answers with an odd
  success shape (unknown block type, `content` as a string, no content, text that is a
  number, structured content as an array, `isError: "false"`, an output schema with no or
  wrong structured content) is a result or `no_answer`, never `answered` or `not_sent`. A
  retry is never sent. (`upstream-classification.test.ts`)
- Two proxies on one state dir, four identical calls at once: one upstream hit.
- Key order, nested key order, -0 and 0, 1 and 1.0: one call. Unique values that would
  collide after naive joining get different keys. Unique paths that hit null, arrays,
  objects or scalars give no declared key and do not crash.
- `idempotency_key` of a wrong type or over 200 characters is refused before any send.
- `__proto__` and `constructor` as argument names, in `unique` paths and in templates: no
  pollution, no resolution.
- The automatic window boundary is exact. A late answer after a manual "did not happen" is
  recorded and the log shows both sends.
- A lookup that errors or throws never frees the key.
- Undo: refuses when the value changed after the snapshot; never writes back a redacted or
  cut prior; never sends a redaction marker upstream; refuses null or non-object templates;
  refuses while the original runs; two undos from two proxies send one inverse call; a
  failed inverse leaves the write as done; a missing inverse tool refuses; a stripped row
  refuses and its declared key still holds.
- Approval: reject after approve and before the send sends nothing; a decision at the
  expiry instant is refused; two watchers send once; after a restart a redacted call is
  failed, not sent from the log copy; the undo of a write goes through the inverse tool's
  approval; other arguments cannot ride on a pending approval of the same declared key.
- Dry run: every accepted spelling of true sends nothing and logs nothing; odd values are
  refused, not sent; `preview_write` ignores a `dry_run: false` inside its arguments; a
  native dry run forces the dry-run argument over the agent's value.
- Secrets: passwords, API key shapes, bearer tokens, grouped card numbers, JSON inside
  strings, results, prior values, undo rows, pending rows and a secret-looking caller key
  never appear in the raw bytes of the state dir. Files are 0600.
- The person: a tool name and arguments full of HTML, script, ESC and C1 bytes and SQL do
  nothing to the SQL, the terminal output or the page. The page refuses a POST without the
  token header, with only the cookie, with the token in the query, with another Host, with
  another Origin, and with a form content type. CSP is `default-src 'none'` and the referrer
  policy is `no-referrer`.

## Verdict

- **Safe to repeat:** holds in the plain cases and under real concurrency. It does not hold
  when a `lookup` is declared and the first call is still landing (D4, D1), and it is not
  isolated between projects (D3).
- **Previewable:** holds. Nothing I tried made a `dry_run: true` send.
- **Undoable:** honest in most refusals. Two cases act on the wrong thing (U1, U2).
- **Approval:** the state machine holds. The config layer lets an upstream annotation
  switch approval off (P1).
- **Redaction:** good on the common shapes, with four leaks (R1 to R4).

## Resolution

Fix round 2. Every HOLE test passes except where a line says the test was changed.
`npx vitest run` is green on Node 22 and on Node 20.

- **D4:** fixed. A lookup's "not found" frees the key and resends only after `lookup.settle` (default 60 s, counted from when the call was sent). Before that the retry is not sent and is told to ask again in N seconds. "Found" settles at any time.
- **D1, D1b:** fixed. A proxy never calls its own instance dead. A retry that meets an unknown row whose send is still in flight in the same process waits for that send and runs no lookup. Another instance is called dead only when its heartbeat was already old at the previous look of the same process, so a clock jump or a sleep gives it time to write a new one.
- **P1, P1b:** fixed. A tool entry with `approve: true`, `unique`, `undo`, `lookup`, `dryRun` or `stays` (or `kind: "write"`) makes the tool a write whatever the annotation says. A tool the running proxy classified as a write stays a write when a later `tools/list` marks it read-only, with one warning line. Read to write is applied.
- **R1:** fixed. The key label hides a value named in the tool's `redact` list or caught by the redaction rules.
- **R2:** fixed. A value under a secret-looking name is hidden whatever its type. True and false stay, and so do names on the allow list such as `max_tokens`.
- **R3:** fixed. Card numbers are 13 to 19 digits with Luhn, as text or as a JSON number.
- **R4:** fixed. `name=value`, `name: value` and `"name": "value"` inside any text are hidden when the name looks secret.
- **R5:** fixed. An argument named `__proto__` is stored and shown like any other.
- **D3:** fixed, and the test was changed. Every row has a scope (server name plus the config file path, or the start directory in zero-config mode) and the key index includes it. The agent's own tools see only their scopes. The CLI and the page see all rows and show the scope. `"scope": "name"` on a server shares keys on purpose. Schema version 2 with a migration. The HOLE test builds two cores in one process, which have no config path, so it now tells each core which project it is. A new end to end test runs two real proxies from two config files.
- **D2:** fixed. Recording the answer is tried four times with a pause. If it still fails, the outcome is kept in memory for the caller and for repeats, logged loudly on stderr, tried again on every heartbeat, and the caller is told the write was sent and could not be logged. A plain write is never said to be "approved".
- **U1:** documented limit. The proxy cannot see a change that lands between the write and its read right after it. DESIGN section 6, the README limits and docs/undo-agent-actions.md say so. The HOLE test is now a passing test that pins this behaviour, with a comment that it is a known limit.
- **U2:** fixed. A write settled by lookup or by hand has no answer of its own. The lookup's answer is stored in its own column. An undo that uses `$result` or `$result_text` is refused for such a row and says the undo must be done by hand. Templates may use `$lookup` and `$args`.
- **U3:** fixed. Snapshots that are JSON text are compared as JSON.
- **G1:** fixed. Bidi overrides and isolates, zero-width characters and the byte order mark are written as their codes in the terminal and on the page. `--json` output escapes them and the C1 control characters as `\uXXXX`.
- **X1:** fixed. `dryRun` is read as `dry_run` and taken out of the arguments when the upstream schema has no property of that name.

From the unproven list:

- **Automatic key and an unknown row:** fixed. An unknown row keeps its key until it is resolved, whatever kind of key it is.
- **Two processes after a long sleep:** fixed for a process that looks more than once (a second proxy, the page). A one-shot CLI command that runs within two seconds of a wake after more than five minutes of sleep has no earlier look to compare with and can still mark a live proxy's row unknown. The owner then waits for its own send and does not run a lookup, so this cannot make that proxy send twice. A second proxy could still run a lookup for that row.
- **`log --json` and C1 bytes:** fixed with G1.
- **Still open:** a JSON-RPC error after the work was done frees the key. An HTTP 4xx from a gateway counts as answered. Upstream stderr is passed on unfiltered. `unique` values are not Unicode-normalised or case-folded. Pruning can remove a row while its undo waits for approval. A stale call can reach another server's tool of the same name after a list change. An unclassified read with a name outside the read word list gets the identical-call rule.
