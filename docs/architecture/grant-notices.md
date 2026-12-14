# Grant notices (GN1)

Status: deferred, not built. A native run gets its lease before it starts (tasks.needs, core-extensions 4.15.2), so it never needs a push; only external sessions during the transition wait for grants, and `kim grant wait` covers them (it ends at once, with the reason, when the request is granted, superseded, withdrawn, denied, revoked or expired). A built GN1a (table, transitions, pull, ack) is kept off main. Take this up again only if external sessions must be told without waiting.

## Executive summary

- Goal: a session that asked for a grant learns, without polling, that its request was granted, refused or ended, and the owner learns when a granted session does not react.
- Scope: the `resources` module writes one notice row per request and event in the same transaction as the lease change; the host delivers pending notices by Orca mail to the terminal that asked; `kim grant status` and `kim grant wait` deliver them by pull.
- Impact: no change to lease states or grant decisions. Two new collections in the `resources` namespace. One new optional field in the `request` call (`terminal`, the Orca terminal handle of the caller). The next minor of the resources contract adds `takeNotices`, `markNotice` and the query `notices`; stored data is version 4.
- Risk: Orca mail to a terminal is not durable after the terminal closes; a notice then stays `pending` and is delivered by pull or ignored (fail-open). Reclaim still frees an unused grant.

## Non-obvious decisions

- The notice row is the only record of "was this session told". Lease rows and trace events stay as they are; the notice is written by the same transaction that changes the lease, so a change is never told twice or lost by a crash between the two.
- One notice per request and event, not per lease: a request with several resources is granted or ended as one unit (R2).
- No PostToolUse or UserPromptSubmit hook (they slow every session). Orca queues mail to a terminal until it can verify the agent there accepts input, so Orca does the busy check; the host does not inject into a terminal and does not read its screen.
- `superseded` is always told, so a session whose request was closed by its own retry, or by a sibling subagent, sees it.
- Delivery is not acknowledgement. Only a holder's use of a granted request (heartbeat, extend, release) acknowledges a `granted` notice. Notices of events that need no action are final on delivery.

## Schema

`grant_recipients` (one row per request; written by `request`):

| Field | Type | Meaning |
| --- | --- | --- |
| id | string | the request key |
| holder | string | the holder key (session id) at request time |
| terminal | string, nullable | the Orca terminal handle (`term_...`) the request came from; null when unknown |
| at | timestamp | when it was recorded |

`grant_notices` (one row per request and event; id `<requestKey>\u001f<event>` (the database refuses a NUL character in text, so the separator is the unit separator), so a second write of the same event is a no-op):

| Field | Type | Values |
| --- | --- | --- |
| requestKey | string | |
| event | string | `granted`, `denied`, `superseded`, `revoked` (not started), `expired`, `reclaimed`, `yield` |
| holder | string | from `grant_recipients`, else the lease holder |
| terminal | string, nullable | from `grant_recipients` |
| text | string | one line, built by code from the lease fields (resource ids, modes, reason) |
| state | string | `pending`, `delivered`, `acked`, `escalated`, `closed` |
| needsAck | boolean | true for `granted` and `yield`, false for the rest |
| sends | int | Orca sends made (0, 1 or 2) |
| lastSentAt | timestamp, nullable | |
| deliveredVia | string, nullable | `orca` or `pull` |
| deliveredAt, ackedAt, escalatedAt, closedAt | timestamp, nullable | |
| error | string, nullable | the last send failure, no secret in it |
| createdAt | timestamp | |

## Transitions

Every row below is a table row in code (`NOTICE_TRANSITIONS`); the tests walk every row and every pair that is not one.

| From | Event | To | Who | When |
| --- | --- | --- | --- | --- |
| none | `create` | `pending` | resources, in the lease transaction | a lease of the request takes `grant`, `deny`, `supersede`, `not-started`, `expire`, `reclaim`, or a `yield` notice is raised |
| `pending` | `send` | `delivered` | host deliverer | `terminal` is set and Orca accepts the mail (`sends` 1, `deliveredVia` orca); a refusal keeps `pending` with `error` and is tried again next round |
| `pending` | `pull` | `delivered` | `kim grant status` or `wait` by the holder | the caller's session is the holder (`deliveredVia` pull) |
| `delivered` | `ack` | `acked` | resources | `needsAck` is false (at once), or the holder sends heartbeat, extend or release of the request |
| `pending` | `ack` | `acked` | resources | the holder uses the request before any delivery |
| `escalated` | `ack` | `acked` | resources | the holder uses the request after the escalation (added in GN1a: a late reaction still ends the matter) |
| `pending` | `send-failed` | `pending` | host deliverer | Orca refuses the mail: `error` is set, `sends` is unchanged (added in GN1a: the failure is a table row so it is traced) |
| `delivered` | `resend` | `delivered` | host deliverer | `needsAck`, no ack, `sends` is 1 and 10 minutes since `lastSentAt` (`sends` 2) |
| `delivered` | `escalate` | `escalated` | host deliverer | `needsAck`, no ack, `sends` is 2 and 10 minutes since `lastSentAt`; one message to the owner's notify channels |
| `pending`, `delivered`, `escalated` | `close` | `closed` | resources | the request ended (released, expired, revoked) before an ack; a newer event of the same request replaces an older `granted` or `yield` notice |

A `pending` notice without a terminal stays `pending` (fail-open): it is delivered by pull, and an unused grant is reclaimed by the existing rule.

## Delivery

- `kim grant request` sends `ORCA_TERMINAL_HANDLE` of its environment as `terminal`. Without it, `terminal` is null and no recipient row is written.
- Pull (GN1a): `takeNotices` delivers the pending notices of a request to its holder; its answer lists every notice of the request and, in `delivered`, the ids this call delivered. `kim grant status` and `kim grant wait` call it for the session (`--session` or `KIM_SESSION_ID`) and print one `notice:` line per delivered notice (JSON mode: a `notices` array). `markNotice` is the call of the deliverer (GN1b) for `send`, `send-failed`, `resend` and `escalate`.
- Ack by use (GN1a): the owner's heartbeat or extend, and the owner's release, move the `pending`, `delivered` and `escalated` notices that need an ack to `acked`. When no lease of the request is open after a release, notices that still wait are closed.
- The deliverer runs after each round, beside the notifier, with its own small budget (at most 20 sends per round). Command: `orca orchestration send --to <terminal> --type status --subject "[KIM-GRANT] <event> <requestKey>" --body <text>`; Orca queues it until the agent in that terminal accepts input.
- The deliverer is a channel plugin (`channel-orca`) so the core starts no process: the core passes the terminal in a new optional `to` field of `ChannelMessage`. The plugin refuses a message without `to`.
- Escalation goes through the notify module's open channels (the owner's channels), one message per notice, dedupe key `grant-notice:<id>`.

## Open checks before GN1b

- Whether Orca wakes an idle Claude or Codex agent for `--type status` mail sent to its terminal, or only for `question`. A probe to a plain shell terminal was queued with "Orca will notify it once it can verify the agent accepts input"; an agent terminal must be checked before GN1b is merged.
