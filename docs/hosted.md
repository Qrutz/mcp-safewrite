# A hosted version (not built)

None of this page is built. It describes what a paid hosted version could be, and which parts of the local design keep that possible. The local proxy is complete without it and stays free under Apache-2.0.

## What it would add

- A shared log. Several machines and several teammates write to one log. A key taken on one laptop holds on another, so "one invoice per order" holds across a team.
- Approval from a phone. A pending write shows up as a notification. Approve or reject from there, with the same rules as the CLI.
- Retention controls. Set retention per server or per tool, export the log, delete on request.
- A team view of every write, undo and decision, with who decided.

## Price

A proposal: 12 USD per seat per month. The shared log is worth more with each person whose agent writes through it, and the amount is small enough for a team lead to pay on a card.

## What the local design must not block

These come from DESIGN.md section 12 and the code as it is today.

- Ids are random (`w_` plus 8 characters), not counters. Rows made on different machines do not collide by design.
- Every state change is a row transition that any process can make: `pending` to `approved`, `approved` to `running`, `running` to `ok` and so on. No step depends on the process that started the call still being alive.
- Time is stored as UTC milliseconds.
- The CLI and the local page work through one `Store` interface (get, list, approve, reject, resolve, sweep, prune). A hosted store would be another implementation of it.
- The request digest is an HMAC with a per-install secret. A shared log would need a shared secret so that equal calls from two machines compare equal.
- Redaction happens before anything is written. A hosted store would receive only redacted values.

## What it would not change

- Reads would still pass through locally and never be sent to the hosted log.
- The local SQLite store would stay the default. Nothing would require an account.
