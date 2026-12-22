# Shipped server presets

A preset is a config for one known server. It lives in `presets/<name>.json` and has the same
fields as a server's config: `reads`, `writes` and `tools`. The proxy applies it when it
recognises the server by its `serverInfo.name`, by the package in its launch command, or by the
host of its URL. Your own config always wins over a preset. `"preset": false` turns it off and
`"preset": "<name>"` forces one.

Every preset lists each tool it knows as a read or a write. It does not rely on the server's
annotations, because several servers mark reads as destructive or leave writes unmarked. A tool a
preset does not name falls through to the annotation and then to "write".

What "tested" means below: a preset marked "run" was checked against the installed server's live
tool list. A preset marked "untested" was written from the server's published source or docs. Its
tool names were checked there, but no call was made to the real service.

| Preset | Server | Matched by | Reads | Writes | Uniqueness rules | Undo | Tested |
|---|---|---|---|---|---|---|---|
| `filesystem` | MCP reference filesystem server | name `secure-filesystem-server`, package `@modelcontextprotocol/server-filesystem` | 10 | 8 | none | restore for write, edit, append; inverse for move, copy, delete_directory | run: 1.0.0 through the proxy (write, replay, undo, dry run, move) |
| `memory` | MCP reference memory server | name `memory-server`, package `@modelcontextprotocol/server-memory` | 3 | 6 | none | create_relations and delete_relations | run: 1.0.0 through the proxy (create, replay, undo, restore undo) |
| `everything` | MCP reference test server | name `mcp-servers/everything`, package `@modelcontextprotocol/server-everything` | 21 | 4 | none | none | run: live tool list of 1.0.0 |
| `github` | github/github-mcp-server | name `github-mcp-server`, binary or image `github-mcp-server`, host `api.githubcopilot.com` | 76 | 86 | none | none | untested |
| `notion` | @notionhq/notion-mcp-server (local) | name `Notion API`, package `@notionhq/notion-mcp-server` | 14 | 10 | none | create page, move page, delete block | untested |
| `notion-hosted` | Notion hosted MCP | host `mcp.notion.com` | 36 | 35 | none | none | untested |
| `slack` | korotovsky/slack-mcp-server | package `slack-mcp-server` | 10 | 12 | none | reactions_add and reactions_remove | untested |
| `slack-reference` | @modelcontextprotocol/server-slack (archived) | package `@modelcontextprotocol/server-slack` | 5 | 3 | none | none | untested |
| `resend` | resend-mcp | name `resend`, package `resend-mcp`, host `mcp.resend.com` | 57 | 84 | `send-email` and `send-batch-emails` by `idempotencyKey` | none | untested |
| `sentry` | @sentry/mcp-server | name `Sentry MCP`, package `@sentry/mcp-server`, host `mcp.sentry.dev` | 59 | 32 | none | create dashboard, alert rule, uptime monitor | untested |
| `supabase` | @supabase/mcp-server-supabase | name `supabase`, package `@supabase/mcp-server-supabase`, host `mcp.supabase.com` | 27 | 18 | none | pause and restore project, create branch, create notebook | untested |
| `sqlite` | mcp-server-sqlite (archived, Python) | name `sqlite`, package `mcp-server-sqlite` | 3 | 3 | none | none | untested |
| `postgres` | crystaldba/postgres-mcp | name `postgres-mcp`, package `postgres-mcp` | 8 | 0, plus `execute_sql` by mode | none | none | untested |
| `postgres-reference` | @modelcontextprotocol/server-postgres (archived) | name `example-servers/postgres`, package `@modelcontextprotocol/server-postgres` | 1 | 0 | none | none | untested |
| `stripe` | Stripe hosted MCP | package `@stripe/mcp`, host `mcp.stripe.com` | 9 | 7 | none | none | untested |

There is no Linear preset. Linear publishes no tool list, and names seen in third-party
catalogs do not agree. There is no preset for Slack's official hosted server either, because its
docs describe what it can do but not its tool names.

## How to read the per-tool tables

- **Undo**: the call the proxy makes when you undo. "restore" means the proxy reads the value
  before the write and writes it back on undo. A restore undo is refused if the value changed
  after the write. "none" means undo is refused and the answer says what stays.
- **Lookup**: the read the proxy runs when a call's answer was lost and the agent retries, to
  find out whether the first call happened.
- **Dedupe**: "off" means an identical second call is sent again instead of being answered from
  the first. Every other write keeps the default rule: an identical call within 10 minutes gets
  the first answer back.
- Writes not in a table are classified as writes and get the default rules only.

## filesystem

Tool names come from the installed 1.0.0 and the published 2.5.0. Four tools (`append_file`,
`copy_file`, `delete_file`, `delete_directory`) exist only in 2.5.0. Identity is the path; the
server returns no ids.

| Tool | Undo | Lookup | Dedupe | Notes |
|---|---|---|---|---|
| `write_file` | restore: `read_text_file`, then `write_file` with the old text | | default | |
| `edit_file` | restore, same as `write_file` | | default | dry run uses the server's own `dryRun: true` |
| `append_file` | restore, same as `write_file` | | off | |
| `create_directory` | none | `get_file_info` on the path | default | |
| `move_file` | `move_file` back | | default | |
| `copy_file` | `delete_file` on the destination | | default | 2.5.0 only |
| `delete_file` | none | | default | 2.5.0 only |
| `delete_directory` | `create_directory` | | default | 2.5.0 only |

Limits:

- Restore reads the file as UTF-8 text. A file that held other bytes comes back with
  replacement characters, not its old bytes.
- If the file did not exist before `write_file` or `append_file`, there is no prior value. Undo
  is refused and the file stays. The server's delete tool cannot be chosen only for that case.
- `create_directory` also creates missing parents and succeeds on a directory that already
  existed. Deleting it on undo could remove something that was there before, so there is no undo.
- `delete_file` has no undo. Reading the file first and writing it back would lose non-text
  bytes and the file's permissions.
- `delete_directory` deletes only empty directories, so `create_directory` brings it back as it
  was, except that permissions are the default ones.
- The undo of `copy_file` calls `delete_file`. The 2.5.0 server asks the user to confirm every
  delete through elicitation. Unless it was started with `--allow-unconfirmed-delete`, that undo
  is refused by the server and can be tried again.
- `move_file` and `copy_file` have no lookup: the destination existing after a lost answer does
  not prove the call happened, because the call fails when the destination already exists.

## memory

Identity is by name: an entity is its `name`, a relation is `from`, `to` and `relationType`. The
server skips entities and relations that already exist and reports what it created.

| Tool | Undo | Notes |
|---|---|---|
| `create_relations` | `delete_relations` with the relations in the result | the result lists only the relations created, so undo never deletes one that existed before |
| `delete_relations` | restore: `read_graph`, then `create_relations` with every relation from before | refused if anything in the graph changed since; relations that were not deleted are skipped by the server |
| `create_entities` | none | |
| `add_observations` | none | |
| `delete_entities` | none | |
| `delete_observations` | none | |

Why there is no undo for the others:

- `create_entities`: the inverse is `delete_entities` with the names of the created entities.
  The result holds entity objects, and `delete_entities` takes a list of names. Turning one into
  the other needs a map over the array, which templates do not have. `delete_entities` would also
  delete any relation added to those entities since.
- `add_observations`: the result says `addedObservations`, `delete_observations` wants
  `observations`, per entity. Same missing map.
- `delete_entities`: `create_entities` with the old entities brings them back, but not the
  relations that were deleted with them. That needs a second write.
- `delete_observations`: putting them back needs the result shape mapped to `add_observations`.
- No uniqueness rule: the server already skips names that exist, and "one call per entity list"
  would block creating an entity again after it was deleted.
- `read_graph` reads the whole graph. A graph over 256 KB is stored cut, and the restore undo of
  `delete_relations` is then refused.

## everything

A test server. Most tools return data or ask the client for something (sampling, elicitation,
roots). Those are reads here so that they pass through untouched; they change nothing outside the
session. The list a client sees depends on its capabilities and on the protocol era.

| Tool | Undo | Dedupe | Notes |
|---|---|---|---|
| `gzip-file-as-resource` | none | default | fetches a URL and keeps the result as a session resource |
| `toggle-simulated-logging` | none | off | calling it again flips it back |
| `toggle-subscriber-updates` | none | off | calling it again flips it back |
| `trigger-event` | none | default | 2.5.0 only; events reach subscribed webhooks |

`get-env` is a read, but it returns the server's environment variables.

## github

Names are from the tool snapshots in the repo at commit 82ef04a and the remote-only tools in the
README. Many tools sit in toolsets that are off by default or behind feature flags.

No write has an undo. The reasons:

- Several tools do many things through one `method` argument (`issue_write`, `label_write`,
  `sub_issue_write`, `pull_request_review_write`, `projects_write`, `discussion_comment_write`,
  `actions_run_trigger`). A preset rule applies to the whole tool, not to one method.
- Creates return `{id, url}`, where `id` is the database id. The issue or pull request number
  that later tools take is only in the URL. Getting it out needs a regex.
- There is no tool to delete a branch, a comment or an issue.
- `star_repository`, `hide_*` and `resolve_review_thread` succeed when the state is already set,
  so their opposite tool could undo something that was there before.
- A file write is a commit. A later commit can change the file back, but the first commit stays
  in the history. Restoring needs the old content and the new blob sha together.

No uniqueness rules: GitHub already refuses a second branch or repository with the same name and
a second open pull request for the same head and base, and a declared rule would also block a
legitimate new one after the first is closed or deleted. No lookups: `list_pull_requests`
filters by `head` only in the `owner:branch` form, so a lookup built from the call's arguments
could report a match that is not this call.

## notion

The local server turns each Notion API operation into a tool named `API-<operationId>`. It
returns the API response as JSON text. It returns API errors as normal results with
`"status": "error"`, not as tool errors. The proxy therefore records them as successful writes:
a retry within 10 minutes gets the same error back. Pass a new `idempotency_key` to send it again.

| Tool | Undo | Notes |
|---|---|---|
| `API-post-page` | `API-patch-page` with `in_trash: true` on the new page id | the page goes to the trash, not away |
| `API-move-page` | restore: `API-retrieve-a-page`, then `API-move-page` to the old parent | not to the old position among siblings; refused if the page changed since, which includes Notion re-signing an uploaded cover image URL |
| `API-delete-a-block` | `API-update-a-block` with `archived: false` | Notion archives deleted blocks |
| `API-patch-page` | none | the page read returns properties that cannot be written back |
| `API-update-page-markdown` | none | writing old Markdown back creates new blocks with new ids |
| `API-patch-block-children` | none | removing the new blocks needs one delete per id in the result |
| `API-update-a-block` | none | the block body is keyed by its type, which templates cannot vary |
| `API-create-a-comment` | none | no delete for comments in the API |
| `API-create-a-data-source` | none | no delete for data sources in the API |
| `API-update-a-data-source` | none | |

`API-post-search` and `API-query-data-source` are POST requests that only read. The server marks
them destructive. The preset lists them as reads.

## notion-hosted

Tool names are from Notion's docs. The docs describe arguments in prose and do not give full
schemas, so the preset has classification and notes only, no undo or uniqueness rules. Before
those can be added, take the real `tools/list` after signing in. The hosted server needs OAuth,
which the proxy does not run; use a stdio bridge such as `mcp-remote`.

`notion-delete-pages`, `notion-delete-databases` and `notion-restore-version` do nothing until
the call carries `user_confirmed: true`. The two calls have different arguments, so the proxy's
repeat rules do not get in the way. `notion-send-message-to-session` has dedupe off.

## slack

korotovsky/slack-mcp-server v1.3.0. Write tools are off unless enabled with environment
variables. The research notes listed 19 tools; the v1.3.0 source has 22, adding
`conversations_join`, `conversations_leave` and `channels_me`.

| Tool | Undo | Notes |
|---|---|---|
| `reactions_add` | `reactions_remove`, same arguments | Slack refuses a reaction that is already there, so a successful add always added it |
| `reactions_remove` | `reactions_add`, same arguments | Slack refuses to remove a reaction that is not there |
| `conversations_add_message` | none | no delete or edit tool |
| `conversations_join`, `conversations_leave` | none | joining a channel you are in succeeds, so leaving is not an exact undo |
| `usergroups_me` | none | join and leave share one tool through `action` |
| `usergroups_create` | none | no delete tool |

Both this server and the archived reference server call themselves `Slack MCP Server`, so neither
preset matches by that name. Both match by package. If you run either one another way, set
`"preset": "slack"` or `"preset": "slack-reference"`.

## slack-reference

The archived `@modelcontextprotocol/server-slack`. It has no tool to delete a message or remove a
reaction, so none of its three writes has an undo.

## resend

All 141 tools of resend-mcp 2.39.2 are classified by name. Reads are the `list-`, `get-` and
`search-` tools.

| Tool | Unique by | Undo | Notes |
|---|---|---|---|
| `send-email` | `idempotencyKey` | none | Resend refuses a second send with the same key; the proxy holds the same rule |
| `send-batch-emails` | `idempotencyKey` | none | same |
| `send-broadcast`, `send-inbox-draft`, `send-new-inbox-email`, `reply-to-inbox-thread-email`, `forward-inbox-thread-email` | | none | a sent email cannot be called back |
| `replay-webhook-event` | | none | dedupe off: replaying on purpose is the point |
| `send-event`, `create-api-key`, `remove-api-key`, `rotate-webhook-signing-secret`, `revoke-oauth-grant`, `remove-domain` | | none | |

Why there is no undo anywhere:

- Results are sentences with the id inside, such as `Email sent successfully! {"id": "..."}` or
  `ID: <id>` in a second text block. Getting the id needs a regex. So `cancel-email` on a
  scheduled email and `remove-<x>` after a `create-<x>` cannot be built from the result.
- `remove-contact` by `$args.email` after `create-contact` would be exact only if Resend refuses
  to create a contact that exists. That was not confirmed, so it is not declared.
- `add-contact-to-segment` takes either `contactId` or `email`. An undo template that names both
  is refused when one is missing, and one that names only one fails for calls that used the other.

## sentry

Names are from the 4.9.0 bundle and the repo's tool definitions. Tools are filtered by the access
groups granted to the connection, so you may see fewer. `find_inbox_items` and `update_attribute`
are marked experimental in the bundle.

| Tool | Undo |
|---|---|
| `create_dashboard` | `delete_dashboard` with `$result.dashboard.id` |
| `create_alert_rule` | `delete_alert_rule` with `$result.alertRule.id` |
| `create_uptime_monitor` | `delete_uptime_monitor` with `$result.monitor.id` and the call's `projectSlug` |
| `update_issue`, `add_issue_note`, `analyze_issue_with_seer`, `create_team`, `create_project`, `create_dsn`, `submit_feedback_to_sentry_team` | none |

The three undos pass the call's `organizationSlug`. If the call left it out (a connection scoped
to one organization), undo is refused because the value is missing. They do not pass
`regionUrl`; for an organization outside the default region, the delete may fail and can be done
by hand. `create_metric_monitor` has no undo here: the delete tool's arguments could not be read
from the bundle. `link_issue` and `add_team_to_project` succeed when the link or team was already
there, so their opposite tools are not exact undos.

## supabase

| Tool | Undo | Dedupe | Notes |
|---|---|---|---|
| `execute_sql` | none | off | SELECTs go through this tool too, so answers are never replayed; pass an `idempotency_key` for statements that change data |
| `pause_project` | `restore_project` | default | |
| `restore_project` | `pause_project` | default | |
| `create_branch` | `delete_branch` with `$result.id` | default | the branch is billed for the time it existed; the result field is the Management API branch object, not read in this package |
| `create_notebook` | `delete_notebook` with `$result.id` | default | |
| `apply_migration`, `create_project`, `merge_branch`, `rebase_branch`, `reset_branch`, `delete_branch`, `deploy_edge_function`, `create_edge_function_secret`, `update_storage_config`, `run_notebook`, `delete_notebook`, `submit_feedback` | none | default | |

When the server is scoped to one project, it removes `project_id` from every tool's arguments.
Undos that pass `$args.project_id` are then refused because the value is missing.
`submit_feedback` returns a `delete_token`. The proxy redacts values under names containing
"token" before storing them, so undo cannot use it. `create_project` and `create_branch` cost
money; consider `"approve": true` for them in your own config.

## sqlite

The archived Python reference server. Results are Python reprs, not JSON. `write_query` returns
no row ids and `create_table` returns a sentence, so no undo can be built. An identical
`write_query` within 10 minutes is answered from the first run; for a statement meant to run
again, pass a new `idempotency_key`.

## postgres

crystaldba/postgres-mcp. `execute_sql` is not classified by the preset on purpose. The server
marks it read-only when started with `--access-mode=restricted` and destructive otherwise, and
that annotation is right. In unrestricted mode it is a write with dedupe off. `explain_query`
with `analyze: true` runs the statement; it is classified as a read.

## postgres-reference

The archived reference server. Its one tool, `query`, runs inside a read-only transaction.

## stripe

Stripe's docs list tool names but no argument names or result shapes, so the preset has
classification only. The 10-minute identical-call rule stays on, so a retry after a lost answer
is not sent twice. Stripe answers some calls (refunds and the money movement tools) with a
confirmation link, and the same call is repeated after the person confirms. That repeat is
answered from the first result unless it carries a new `idempotency_key`. The tool notes tell
the agent so. Consider `"approve": true` on money-moving calls in your own config.

The deprecated `@stripe/mcp` package only forwards to the hosted server. From 2027-01-11 the
hosted server accepts only OAuth or agent API keys.

## Write your own

A complete config for a made-up invoicing server. It shows every rule a preset can carry.

```jsonc
{
  "servers": {
    "invoices": {
      "command": "npx",
      "args": ["-y", "example-invoices-mcp"],
      "env": { "INVOICES_KEY": "${INVOICES_KEY}" },
      "reads": ["get_invoice", "find_invoice", "list_invoices", "get_customer"],
      "writes": ["create_invoice", "void_invoice", "update_customer", "send_invoice"],
      "tools": {
        "create_invoice": {
          // One invoice per order, for as long as the log keeps the row.
          "unique": ["order_id"],
          // Undo calls the inverse tool with the id from the result.
          "undo": { "tool": "void_invoice", "args": { "invoice_id": "$result.id" } },
          // After a lost answer, ask the server before sending again.
          "lookup": {
            "tool": "find_invoice",
            "args": { "order_id": "$args.order_id" },
            "found": "$lookup.invoices.0"
          },
          // The server has its own validation mode.
          "dryRun": { "arg": "validate_only", "value": true },
          "stays": ["A voided invoice keeps its number, so the next invoice number has moved on."]
        },
        "update_customer": {
          // Undo reads the customer before the write and writes the old values back.
          "undo": {
            "restore": {
              "read": { "tool": "get_customer", "args": { "customer_id": "$args.customer_id" } },
              "write": {
                "tool": "update_customer",
                "args": { "customer_id": "$args.customer_id", "email": "$prior.email", "name": "$prior.name" }
              }
            }
          }
        },
        "send_invoice": {
          // A person approves each send out of band.
          "approve": true,
          "undo": false,
          "stays": ["The invoice email went to $args.to."]
        },
        "void_invoice": {
          "undo": false,
          "stays": ["Invoice $args.invoice_id is void. A void invoice cannot be reopened."]
        }
      }
    }
  }
}
```

To ship it as a preset, put the server's `reads`, `writes` and `tools` in `presets/<name>.json`
with `name`, `title`, `match`, `testedAgainst` and `toolListSource`, and run
`npm run test:unit`. The preset checks fail on a tool the preset names but does not classify,
on an unknown template root, and on a tool listed as both a read and a write.
