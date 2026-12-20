# KimBiseo Core Schema, Transitions and Invariants

This file continues [core.md](core.md). It holds the data model (section 5), then the sections that follow it. Section numbers match the whole design, so references such as "5.3", "I6" and "V14" point into this file.

## 5. Schema and transition tables

### 5.1 Collections

| Collection | Owner | Fields (value ranges) |
|---|---|---|
| `tasks` | ledger | `id` (opaque string), `wakeAt` (timestamp or null; the next scheduled wake, set only by V26 and V27; indexed), `wakeEverySec` (300 to 31536000 or null; repeat interval in seconds), `wakeNote` (text or null; at most 500 characters), `assignees` (a JSON array of 1 to 8 actor references `<kind>:<id>` or the class form `<kind>:*`, or null; null inherits the project's `settings.assignees`, else `kimbiseo:auto`; I14: a set that holds an autonomous actor holds only that entry; set only by V25; assignee-model.md), `executor` (the old column, always null since schema 14; a read derives `kim` or `external` from `assignees`), `importOutcome` (`succeeded`, `failed`, `cancelled`, `abandoned` or null; set only by `ledger.importTask` from the portable file, null for every task that was not imported; kept when the task is reopened; refused with a state other than `done`; not the outcome of a run; MG2c), `state` (`backlog`, `ready`, `running`, `waiting`, `held`, `done`. There is no "user's turn" value. A question wait is `running` + an open question, NOD 6), `rev` (int, +1 per transition; `note`, V21, V22 and V24 do not raise it), `lane` (`fast`, `normal`), `priority` (0 to 1000), `title`, `body` (json), `nextStep` (a discriminated json or null: work `{kind: work, text, by, at, reviewArtifact?}`, review `{kind: review, resultArtifact, authorRunId, by, at, text?}`. The `step` of the next run is decided by `kind` (a run with `review` is a review run). Preservation per transition: V7 keeps `kind` and the fields of that kind and changes only `text`, `by` and `at` (if there was no `nextStep`, `kind=work`); V7r writes anew with `kind=review`; V7c writes anew with `kind=work` and clears the review fields; V5 and V6 clear it to null), `tier` (`small`, `large`), `nextRunAt` (timestamp or null, retry backoff. Indexed), `blockedBy` (array of ids, the only source of truth for precedence), `project` (string or null), `origin` (`local`, `tracker:<id>`, set at creation and immutable), `heldFrom` (state or null), `heldAt` (timestamp or null), `needs` (json array `[{resource|kind, mode}]`, default empty array, 4.15.2), `kind` (opaque string, a key into `spec-templates.json`), `milestone` (id or null), `spec` (json or null), `specRev`, `specState` (the task specification, its tiers and inheritance: 5.3b) |
| `waits` | ledger | `id`, `taskId`, `taskRev`, `kind` (`time`, `task`, `lease`, `file`, `external`, `judgment`, `composite`, `vcs`), `on` (json, a schema per kind. For `task` only `{mode}`), `createdAt`, `span` (int seconds, set at creation as `max(until₀ − createdAt, spanMin)` and not changed), `until` (timestamp, required), `escalateAfter` (timestamp, set at creation as `createdAt + max(3 × span, escalateMin)`. Immutable; the single exception is the hold-period correction of V16), `onExpire` (`recheck_extend`, `escalate_user`, `judgment`, `fail`), `extendCount` (int, for metrics), `wakeKey` (unique among unresolved), `label`, `resolvedAt`, `resolution` (`met`, `expired`, `cancelled`) |
| `inbox` | ledger | `id`, `at`, `by` (role id), `text`, `channel`, `status` (`new`, `clarifying`, `routed`, `created`, `dropped`), `reply` (the one sentence the assistant said back: the question of `clarify`, or the optional reply of `create`, `route` and `drop`; empty when none), `reason` (why a `drop` dropped the entry, empty otherwise), `taskId` (after processing), `runId` (the judgment run that processed it) |
| `asks` | ledger | `id`, `taskId`, `kind` (`direction`, `decision`, `user_action`, `result_review`, `spec_gap`; for a question owned by a milestone, `taskId` is null and `ownerKind='milestone'` with `ownerId` name the owner; a `spec_gap` question of a task keeps its `taskId`; 5.3b), `subject` (question key), `question`, `options`, `recommend`, `reversible`, `status` (`open`, `answered`, `cancelled`), `answeredAt`, `answer` (json), `answeredBy`, `fromWait` (json or null: for a question created by escalation, the `kind`, `on` and `span` of the closed wait) |
| `projects` | ledger | `id`, `title`, `status` (`planned`, `active`, `parked`, `retired`, `done`; the transitions are in 5.1a), `goal` (json: goal, deliverables, definition of success; an import also keeps `order`, `legacyStatus` and `legacySettings` there), `settings` (json, only the keys of `ProjectSettings`). There is no workspace field (it is a machine property, `machines.json`, 4.15.1) |
| `milestones` | ledger | `id`, `projectId`, `order`, `status` (`pending`, `active`, `done`, `dropped`), `goal` (json: `title`, `goal`, `deliverable`, `success`; `goal` and `deliverable` may be null, and every reader treats a missing or null part as absent), `dependsOn` (array of ids), `spec` (json or null, the full specification that its tasks inherit), `specRev`, `specState` (`draft`, `proposed`, `approved`) (5.3b), `importedBy` (null, or `import:<source>` while the milestone is as an import wrote it; any other write clears it; J4 does not draft a marked milestone) |
| `artifacts` | ledger | `id`, `taskId` (null for the report of a project), `projectId` (null unless the artifact is a `report` of a project; indexed), `runId`, `kind` (`result`, `report`, `evidence`, `change`, `review`, 4.15.11), `path`, `hash`, `meta` (json: `change` is `{vcs, ref, state}`, `review` is `{verdict}`; an imported `report` is `{legacyId, status, createdAt, statusAt, origin, note?, refKind}` with `refKind` `url` or `path`, `path` the ref as given and `hash` empty), `registeredAt` |
| `imports` | ledger | `id` (the JSON of `[source, sourceId]`), `taskId`, `importedRev` (the task `rev` right after the last import), `profile` (`full` or `history`, derived once at the first import: `history` only for a V2 portable file whose legacy state is `done`; every other import, including every V1 file, gives `full`; never changed by a later import, and the only stored place of the profile; MG2c), `entries` (content keys of the thread entries already imported), `artifacts` (keys of the artifacts already imported), `at`. Written only by `ledger.importTask` (roadmap MG1): a task of another system is stored with its original state, times, thread entries and report files; a re-run adds only unseen entries and artifacts, and moves the state forward only while `rev == importedRev` and the source is newer. The transition log records `rule=import`, `actor=import:<source>`, and one `task.imported` event is written |
| `thread` | ledger | `taskId`, `seq`, `at`, `by` (role id), `kind` (`comment`, `note`, `system`, and for imported entries `decision`, `question`, `answer`, `result`; an imported `question` entry is only a thread entry and creates no `asks` row; MG2c), `text`, `runId`, `ref` (json or null: an external comment `{tracker, externalCommentId}`) |
| `transitions` (log) | ledger | `seq`, `taskId`, `from`, `to`, `event`, `actor`, `rev`, `evidence`, `commandId`, `at` |
| `events` (log) | ledger | `seq`, `type`, `taskId`, `actor`, `payload`, `at` |
| `<package>.commands` | each package (one per namespace) | `commandId` (unique), `result` (json), `at`. Idempotency records |
| `runs` | sessions | `id`, `taskId` (null for a judgment run), `taskIds` (the tasks a judgment run looked at), `wakeKey`, `taskRev`, `step`, `runKey` (`taskId:taskRev:step` or `judgment:wakeKey:seq`, unique), `kind` (`work`, `judgment`, `command`, 4.15.8), `status` (`reserved`, `launching`, `running`, `unknown`, `ended`, `lost`, `cancelled`), `machine` (the linked machine the run was placed on, set once at reserve time; null for the local machine), `step` (`staging`, `spawning`, `awaiting-receipt`, `collecting`, `finalizing`; null for a local run), `pendingCancel`, `endCause` (`workspace-busy`, `workspace-lease-ended`, `start-refused`; stored with a cancel that is not a failed start, sessions schema 5; null otherwise), `provider`, `model`, `profile`, `account`, `reservationId`, `leaseIds`, `runDir`, `host`, `sessionId`, `pid`, `bornAt`, `attempt`, `outcome` (`result`, `next`, `wait`, `ask`, `fail`, `invalid`, `policy`), `result` (json), `reservedAt`, `startedAt`, `heartbeatAt`, `endedAt` |
| `cursors` | each module (`<module>.cursors` in its own namespace) | `consumer`, `afterSeq` |
| `schedule_state` | dispatcher | `id` (the schedule key, `<packId>/<id>` for pack schedules), `lastSlot` (the last slot fired or skipped), `updatedAt` (execution state only). The definition (`every` or `cron`, `template`, `missedPolicy`) is the settings file `schedules/*.json`, which is the source of truth (4.7) |
| `notify.taskChannels` | notify | `taskId`, `channelId`, `events` (array of `done`, `question`, `failure`; default all three), `createdAt`. Unique: (`taskId`, `channelId`). The per-task channel choice (`--notify`), written through the notify contract after the task is created (idempotent by a commandId derived from the task's). The ledger does not know it (no `tasks` field). Covered by the `_schema` version of the notify namespace (4.18) |
| `deliveries` | notify | `eventSeq`, `channel`, `dedupeKey` (unique), `status` (`sent`, `failed`), `at` |
| `resources` | resources | `id`, `observed` (json of the state the plugin saw), `observedAt`. The definition (`plugin`, `match`, `capacity`, `exclusiveWith`, `userProtected`) is the settings file `resources.d/*.json`, which is the source of truth (4.7) |
| `directives` | resources | `id`, `resource`, `kind` (`release`), `reason`, `requestedBy`, `state` (`requested`, `acked`, `done`, `failed`, `expired`, `escalated`, `cancelled`), `ackBy`, `doneBy` (timestamps), `ackedBy`, `result` (json), `at` |
| `links` | tracker | `taskId`, `tracker`, `externalId`, `externalUrl`, `linkedAt`, `remoteVersion`, `fieldHashes` (json: hash of the last synchronized value per field, for echo detection), `syncState` (`ok`, `lagging`, `conflict`, `unlinked`), `lastPullAt`, `lastPushAt`, `conflictCount`, `error`, `overwrites` (json: per field, the times of overwrites inside the cap window), `attempts`, `failingSince`, `nextAttemptAt` (retry backoff), `mark` (the value the chat assignment wrote on the external issue), `dirty` (a local event is not yet pushed), `threadSeq` (last local thread row pushed), `commentPairs` (json: external comment id to local reference). Unique: (`tracker`, `externalId`), (`taskId`, `tracker`) |
| `trace` | trace | `seq`, `at`, `component`, `kind` (`decision`, `action`, `failure`), `name`, `actor`, `taskId`, `runId`, `leaseId`, `directiveId`, `commandId`, `correlationId`, `transitionSeq`, `reason` (code), `inputs` (json), `outcome`, `durationMs`, `error` (json, redaction applied) |
| `tracker.assignments` | tracker | `commandId` (unique), `tracker`, `externalId`, `via` (user entry id), `state` (`assigning`, `done`, `cancelled`), `at`, `taskId` (after ③). The local intent record of a chat assignment (4.10, S5) |
| `<module>.trace_outbox` | each module | `outboxSeq` and the `TraceEvent` fields (without `seq`). Deleted after `trace` moves them (4.4) |
| `leases` | resources | `id`, `resource`, `holder`, `state` (`requested`, `granted`, `released`, `expired`, `revoked`), `priority`, `requestedAt`, `grantedAt`, `startBy`, `expiresAt`, `heartbeatAt`, `endedAt`, `endReason` |
| `accounts` | tokens | `id`, `provider` (an opaque provider plugin id, no enumeration), `status` (`available`, `limited`, `disabled`), `observedAt`. The account list itself is the settings file `accounts/*.json` (4.7), and this row is the observed state |
| `reservations` | tokens | `id`, `runKey`, `taskId`, `account`, `provider`, `tier`, `estimate` (tokens), `state` (`held`, `settled`, `released`), `at`, `expiresAt` |
| `windows` | tokens | `account`, `kind` (an opaque name the provider plugin declared in `manifest.windows`, no enumeration), `source`, `usedPct`, `resetAt`, `observedAt`. Unique: (`account`, `kind`, `source`). The effective value is derived (4.15.16) |
| `usage` | tokens | `runId`, `account`, `provider`, `model`, `input`, `cachedInput`, `output`, `costUsd`, `costBasis` (`reported`, `priced`), `at` |

- Invariants (the ledger checks them at the end of every write transaction, and a violation rolls back). "Open wait" = a `waits` row without `resolvedAt`. "Open question" = an `asks` row with `status='open'` and `taskId` not null and `kind` other than `spec_gap` (5.3b; the invariants I10 and I11 cover `spec_gap` and the questions of a milestone).
  - I1: a task has 0 or 1 open waits. Several conditions are made into one `composite`.
  - I2: a task has 0 or 1 open questions.
  - I3: an open wait and an open question do not exist at the same time.
  - I4: `state='waiting'` ⇔ exactly 1 open wait and not `held`. 1 open wait ⇒ `state ∈ {waiting, held}`.
  - I5: 1 open question ⇒ `state ∈ {running, held}`. There is no user's-turn state (NOD 6). A task waiting for a question is `running`, and the open question is the source of truth.
  - I6: `state='running'` and 0 open questions ⇔ the evidence of the last V4 transition has a `runId` and no run-result transition (V5 to V11) came after it. The ledger does not read `runs` (namespaces are separate). Agreement with the run state is the cross-module invariant D1 between ledger and sessions, and the coordinator reconciles it with the 4.14 decision table (`saga.inconsistency_age`).
  - When V15 or V17 happens during a run (`running`, 0 questions), cancelling the run is not in the same transaction. The ledger makes the transition and emits an event. The dispatcher receives the event and calls `sessions.cancel`, and sessions sets the run to `cancelled` and kills the pid tree (S3). A result that arrives in the meantime is refused because of the `taskRev` mismatch. The existing rev check is enough for this.
  - I7: `state ∈ {done, backlog, ready}` ⇒ 0 open waits and 0 open questions.
  - Owner (a derived value, not stored): an open question exists → `user`, running (`running`, 0 questions) → `worker`, a `judgment` wait → `coordinator`, otherwise none. The user's to-do list on screen is the list of open questions.
  - I8: for a task with `origin ≠ 'local'`, the externally owned fields (`title`, `body`, `priority`, the 4.10 table) are changed only by writes with `actor='tracker:<origin>'` (V1 import, V22); `priority` may also be written by V24 and `title` by V36 (the owner or a coordinator).
  - I12: an artifact has exactly one owner, `taskId` or `projectId`, and only a `report` may have `projectId`. `registerArtifact` refuses a request that breaks it (`artifact-owner-missing`, `artifact-owner-both`, `artifact-project-needs-report`) and the stored row is checked again in the same transaction.
  - I9: every id in `blockedBy` exists in the KimBiseo ledger. A precedence relation with an external issue is not put in `blockedBy` (4.10).
- Waits during `held`: the release decision (5.2) keeps running and writes `resolvedAt` on a satisfied wait. The state is not changed (V12 applies only from `waiting`). While `held`, the expiry handling (V13) is not done.
- Hold period and escalation time (decision): the hold period is subtracted from the escalation clock. In the same transaction, V16 moves the open wait: `escalateAfter += now − heldAt`, `until = max(until, now + span)`. Reason: if a task that the user held on purpose creates an escalation question as soon as it resumes, that question only re-asks what the user already knows, which is noise. This is the single exception to "`escalateAfter` is immutable", and V16 is the only actor that changes it. For this, `tasks.heldAt` (timestamp or null, written by V15 and cleared by V16) exists. On V16 resume, if an open wait remains the state is `waiting`, if an open question remains it is `running` (question wait), and if neither remains it is `ready`. So `heldFrom` is only a record, and the resume state is computed from the remaining waits and questions. The full cross-check of transitions and invariants is in 5.3a.
- There are several `windows` per account. The reset times of a 5-hour window and a weekly window are not mixed in one field.

### 5.1a Project status transitions

`putProject` is the only writer of `projects.status`. It is reached by a person's command, by a coordinator and by an import, and by no worker run and no judgment op (`JUDGMENT_OPS` has none of it). A refused change returns `project-status-terminal` and writes nothing. The table lives in `PROJECT_TRANSITIONS` of the contracts; the ledger and `kim import roadmap` read it.

| From \ To | `planned` | `active` | `parked` | `retired` | `done` |
|---|---|---|---|---|---|
| `planned` | - | yes | yes | yes | yes |
| `active` | yes | - | yes | yes | yes |
| `parked` | yes | yes | - | yes | yes |
| `retired` | no | no | no | - | yes (correction) |
| `done` | no | no | no | no | - |

- `retired` means given up; `done` means finished. Both end the project and neither goes back. The one exception is `retired -> done`: before `done` existed a finished project could only be stored as `retired`, and the roadmap import corrects those.
- The same status is always accepted, so a title, goal or settings change of an ended project is allowed.

### 5.2 Release decision per wait kind (all code)

| kind | `on` | Release condition | Decision trigger |
|---|---|---|---|
| `time` | `{at}` | `now >= at` | round (index `until`) |
| `task` | `{mode: all|any}`. The targets are the task's `blockedBy` (the only source of truth) | all: every `blockedBy` is `done`. any: at least one is `done` | `transition` event |
| `lease` | `{leaseIds}` | all `granted` | `resources` event |
| `file` | `{path, after}` | the file exists and mtime ≥ `after` | round |
| `external` | `{source, key}` | a signal with the same `source` and `key` arrives | the adapter's `signal(source, key, version)` |
| `judgment` | `{question}` | result of a judgment run | judgment run only |
| `composite` | `{mode, parts}` depth 1 | all or any of the parts | a combination of the rules above |

- There is no `ask` wait kind. Waiting for a user's answer is owned by `asks` (V9). The same fact is not expressed twice as a wait (the one source of truth principle).
- Expiry handling at `until` (decided only from the stored fields `until`, `span` and `escalateAfter`):
  - `recheck_extend`: re-decide the condition once. If satisfied, V12. If not satisfied and `until < escalateAfter`, `until = min(until + span, escalateAfter)` and `extendCount + 1`. If not satisfied and `until ≥ escalateAfter`, `escalate_user`. No LLM is called. Because of the `min`, escalation happens exactly at `escalateAfter`.
  - Lower bound `spanMin` of `span` (setting, default 15 minutes): even if a session produces a short wait such as `until=now+1 minute`, rechecks happen every 15 minutes. Without the lower bound, an event would be created every minute until `escalateAfter` (at least 24 hours), which is 1,440 events a day.
  - This policy was derived anew from failure scenarios and does not use the extension rule of the previous system (fixed 24 hours + per-task hash spread + a cap of 7 times) (NOD 11):
    - A code-decided wait was read by an LLM at every deadline and only extended. In this design `until` is not the release trigger but the time at which a "silent stall" is detected. Release is done by events (5.6 step 1).
    - Expired waits piled up without a handler, or repeated with the same event. Every kind has an `onExpire`, and one expiry handling produces one event.
    - Extension interval: reuse the expected length (`span`, stored at creation) set by whoever created the wait. A fixed 24 hours is too long for short waits (minutes) and means frequent rechecks for long waits (builds, external answers).
    - No spreading: the old spreading was meant to share the load of LLM re-evaluations crowding at one time. Here a recheck is an index lookup, so crowding costs little.
    - Escalation to the user: by accumulated time and not by count, `escalateAfter = createdAt + max(3 × span, escalateMin)` (setting, `escalateMin` default 24 hours). The basis: a stall that is shown late to a person is the problem. Three times, 24 hours and 15 minutes are **provisional values to calibrate**: "if it is not resolved even after three times the expected time, the expectation was wrong". They are tuned in M6 with the metrics "share of waits resolved without user action after escalation" and "recheck events per wait".
  - `escalate_user` (V13e): in one transaction (1) close the wait with `resolution='expired'`, (2) create the question with `subject='wait-expired:<waitId>'`, `fromWait={kind, on, span}`, `options=[keep-waiting, hold, close, proceed]`, and (3) go to `running` (question wait). Because the wait is closed, I3 and I4 hold. The same wait is not asked twice (the question key is unique).
  - Answer to an escalation question (V14): `keep-waiting` → create a new wait from `fromWait` (`createdAt=now`, same `span`, new `escalateAfter`) → `waiting`. If the new wait fails creation validation (for example `fromWait.kind=task` but `blockedBy` became empty meanwhile through V21), replace it by `proceed`, go to `ready`, and record the reason as a `system` thread entry. The same substitution rule applies to all kinds. `hold` → `held`. `close` → `done` (the user's answer is the evidence). `proceed` → `ready` (the next run sees the situation without a wait).
  - `judgment`: leave the wait open and put it in the judgment queue, and in the same transaction update `until = min(until + span, escalateAfter)` (staying `waiting`). So 5.6 step 2 does not pick up the same wait again until the next `until`. A judgment run yields one of `met`, `extend` and `escalate` with `resolve-judgment`. The `until` of `extend` is cut to `min(requested value, escalateAfter)`, and if the requested value is missing or ≤ `now`, `min(now + span, escalateAfter)` is used. If `until ≥ escalateAfter`, `escalate_user` happens without a judgment.
  - Values of a `judgment` wait: a `judgment` wait created by V11, V8 or `keep-waiting` has `span = max(requested length, spanMin, judgmentSpanMin)` (setting `judgmentSpanMin`, default 60 minutes, at least `judgmentMinGapMin`), `until = createdAt + span`, `escalateAfter = createdAt + max(3 × span, escalateMin)`. V11 has no requested length, so `span = max(spanMin, judgmentSpanMin)`.
  - `fail`: close the wait as `expired` and return to `ready` so the next run sees the failure.
- Defaults: `time` has `until=at` (arrival is release). `task`, `lease`, `file` and `external` use `recheck_extend`. `judgment` uses `judgment`. `composite` uses the latest `until` among its parts and the policy `recheck_extend`.
- Cyclic dependency: for transitions that use `blockedBy` and on entering a `task` wait, the `blockedBy` graph is checked for cycles and refused.
- A `task` wait is refused if `blockedBy` is empty. Only the dedicated command (`ledger.setBlockedBy`) changes `blockedBy`, and no other transition clears `blockedBy` (an acceptance scenario).

### 5.3 Task transitions (`ledger.transition`)

A `rev` mismatch is refused. Every row is recorded in `transitions`.

| # | From | Event | Condition (decided by code) | To | Actor |
|---|---|---|---|---|---|
| V1 | (none) | `create` | if `lane=fast`, `actor=user` is required | fast: `ready`. Otherwise: `backlog` or the requested `ready` | user, tracker chat assignment (`actor=tracker:<id>`, `origin` recorded together, the user entry that handed it over in `evidence.via`), session (`kim create`) |
| V2 | `backlog` | `promote` | — | `ready` | owner or coordinator (class user), judgment run result. `kim task promote`; a session or declared caller is `not-owner` |
| V3 | `ready` | `demote` | not running | `backlog` | owner or coordinator (class user), judgment run result. `kim task demote`; a session or declared caller is `not-owner` |
| V4 | `ready` | `run-start` | `runs` row `running`, a receipt (pid, bornAt), `task.rev == run.taskRev`. `blockedBy` is decided at candidate selection (5.6 step 6) and not looked at again in V4 (so that V21 does not cancel a run that was just launched) | `running` | dispatcher |
| V5 | `running` | `run-end:result` | deliverable exists, `ack=user`, or the result's `kind` is `blocked` (a blocked result is never V6 and never reviewed: the owner is asked, with no recommendation; #1998). For a `requireReview` task, only when the review run (`step=review`) has `verdict=approve` (evidence = original deliverable + review deliverable) | `running` (+ a `result_review` question. The run has ended and the task waits for the question) | dispatcher |
| V6 | `running` | `run-end:result` | `ack=auto` is allowed as a task property. For a `requireReview` task, the same review condition as V5 | `done` | dispatcher |
| V7 | `running` | `run-end:next` | `next.text` exists | `ready` (records `text`, `by` and `at` of `nextStep`. `kind`, `resultArtifact`, `authorRunId` and `reviewArtifact` are kept, 5.1) | dispatcher |
| V7p | `running` | `run-end:result` | the result's `kind` is `progress` and the run is the expected work step (not a review run). Whatever `ack` and `requireReview` say: a progress result is not a finished deliverable, so it is not reviewed and not accepted (#1998) | `ready` (`nextStep` as V7 with the result summary as `text`; the result artifact is kept; no question) | dispatcher |
| V7r | `running` | `run-end:result` | a `requireReview` task, run `step≠review`, deliverable exists | `ready` (`nextStep = {kind: review, resultArtifact, authorRunId, by, at}`) | dispatcher |
| V7c | `running` | `run-end:result` | run `step=review`, `review.verdict=changes` | `ready` (`nextStep = {kind: work, text: review summary, reviewArtifact, by, at}`, review fields cleared) | dispatcher |
| V8 | `running` | `run-end:wait` | passes the `wait` schema (one wait; `composite` for several conditions) | `waiting` (+ 1 `waits` row) | dispatcher |
| V9 | `running` | `run-end:ask`, or the run has `policyAsk` (regardless of the reported `outcome`, 4.15.4) | passes the `ask` schema (for `policyAsk`, a question made with `subject='policy:<action>:<key>'`), no answer exists for the same `subject` | `running` (+ 1 `asks` row, `open`. Question wait). If an answer already exists, `ready` as in V7 | dispatcher |
| V10 | `running` | `run-end:fail`, `invalid`, `lost` | `retryable` and `attempt < 3` | `ready` (task `nextRunAt = now + 5 min × 2^attempt`, cap 1 hour) | dispatcher |
| V11 | `running` | the same events, or detection of a forbidden model (`policy`) | cap reached, `retryable=false`, or `policy` | `waiting` (+ 1 `judgment` wait, `span = max(spanMin, judgmentSpanMin)`, `until = now + span`) | dispatcher |
| V12 | `waiting` | `wait-met` | the open wait is satisfied (`resolvedAt` recorded) | `ready` | dispatcher |
| V13r | `waiting` | `wait-expired` | `until ≤ now`, policy `recheck_extend` or `judgment`, not satisfied, `until < escalateAfter` | `waiting`. For both policies `until = min(until + span, escalateAfter)`. `judgment` is also put in the judgment queue | dispatcher |
| V13e | `waiting` | `wait-expired` | policy `escalate_user`, or `until ≥ escalateAfter` and not satisfied | close the wait as `expired` + escalation question → `running` (question wait) | dispatcher |
| V13f | `waiting` | `wait-expired` | policy `fail` | close the wait as `expired` → `ready` | dispatcher |
| V14 | `running` (1 open question) | `answer` | an explicit response to the open question, matched by the question id (`askId`); the task `rev` is not compared, because SV11 can raise it while a question is open. The question becomes `answered` | default `ready`. `result_review` approval → `done`. For an escalation question, by the answer: `waiting` (new wait), `held`, `done`, `ready` (5.2) | user (screen, CLI, tracker answer-command comment), judgment run (relaying a user chat entry, the source entry id is required) |
| V15 | not done | `hold` | a reason is required, optional `until`. If running (`running`, 0 questions), the dispatcher calls `sessions.cancel` from the event (S3; a late result is refused by the rev mismatch) | `held` (`heldFrom` and `heldAt` recorded). Open waits and questions remain | user, judgment run, tracker synchronization (disconnection) |
| V16 | `held` | `resume`, `hold-expired` | explicit resume, or `until` arrives | open wait exists → `waiting` (`escalateAfter` and `until` corrected by the hold period), open question exists → `running` (question wait), neither → `ready`. `heldAt` cleared | user, dispatcher |
| V17 | not done | `close` | evidence is required. If an open question exists, only `actor=user` or `actor=tracker:<origin>` (a person closed or cancelled it externally, the evidence is the external version). If running (`running`, 0 questions), the dispatcher calls `sessions.cancel` from the event (S3; a late result is refused by the rev mismatch) | `done`. The open wait becomes `cancelled` and the open question gets `status=cancelled`, closed in the same transaction | user, judgment run, tracker synchronization |
| V18 | `done` | `reopen` | in the same transaction as a user entry (`by=user`), or `actor=tracker:<origin>` (an external reopen, the evidence is the external version) | `ready` | ledger, tracker synchronization |
| V21 | not done (running excluded) | `set-blocked-by` | the dedicated command `ledger.setBlockedBy`. No cycle, I9. It does not raise `rev` (4.14 decision table) | state unchanged (an open `task` wait is re-decided with the new `blockedBy`) | user, judgment run |
| V22 | any state | `sync-update` | `origin ≠ local`, `actor=tracker:<origin>`, only the externally owned fields (`title`, `body`, `priority`) | state unchanged. It does not raise `rev` (so a run result is not discarded by a rev mismatch). The new value is used from the next context bundle | tracker synchronization |
| V23 | (none), or `backlog`, `ready`, `held` while `rev == importedRev` | `import`, `import-sync` | `ledger.importTask`. `import-sync` never applies to a `done` task (reopening is V18); a re-run of a done task adds only new thread entries and artifacts. The target state is `backlog`, `ready`, `held` or `done`; a task that was running or waiting in the source is mapped by the adapter to `ready` or `held` before the call. No run, wait or question is created. `import-sync` applies only when the source time is newer and the task has had no change here | the target state (`held` records `heldFrom` and `heldAt`). `origin` is `local`, `lane` is `normal`, `blockedBy` is empty. The original times are kept in `createdAt` and `updatedAt` | import adapter (`actor=import:<source>`) |
| V24 | any state | `set-priority` | `ledger.setPriority`. The actor is the bound principal and must be `user` or `coordinator:<guid>` (`isOwnerActor`), otherwise `not-owner` and nothing changes. Evidence `{priority, reason}`: `priority` an integer 0 to 1000, `reason` a non-empty string of at most 500 characters after trimming, otherwise `evidence-invalid:<field>` | state unchanged. `tasks.priority` is set, one `note` entry by the actor on the task thread (`priority <old> -> <new>: <reason>`) and a `task.priority.changed` event are written in the same transaction. It does not raise `rev` and does not compare it (an absolute set, like V22). The same value again answers ok and writes no thread entry and no `task.priority.changed` event (the transition row is still stored) | user, coordinator |
| V36 | any state | `set-title` | `ledger.setTitle`, `kim task title <id> <title...> [--reason]` and the rename form of the task page. The actor is the bound principal and must be `user` or `coordinator:<guid>` (`isOwnerActor`), otherwise `not-owner` and nothing changes. Evidence `{title, reason}`: `title` one line of 1 to 200 characters (no control character, no line or paragraph separator) after trimming, else `evidence-invalid:title`; `reason` optional, at most 500 characters after trimming | state unchanged. `tasks.title` is set, one `note` entry by the actor on the task thread (`title "<old>" -> "<new>"[: <reason>]`) and a `task.title.changed` event `{from, to, reason}` are written in the same transaction; the result carries `title: {from, to}`. It does not raise `rev` and does not compare it (an absolute set, like V24). The same title again answers ok and writes no thread entry and no event (the transition row is still stored). It writes no `spec.source_changed` (only V22 does) | user, coordinator |
| V37 | backlog, ready, waiting, held, done | `set-body` | `ledger.setBody`, `kim task body <id> <text...>` and the description editor of the roadmap page (web-edit.md). The actor is the bound principal and must be `user` or `coordinator:<guid>` (`isOwnerActor`), otherwise `not-owner`. Evidence `{description, expect?, reason?}`: `description` at most 20000 characters (no control character other than tab and line breaks); `expect`, when given, must equal the stored `body.description`, else `stale`. Refused for a task whose origin is not `local` (`tracker-owned`: a tracker owns the request text) and while a run holds the task (`running-task`: the run was started from that text) | state unchanged. `tasks.body.description` is set and the other keys of `body` stay; one `note` entry by the actor on the task thread (`description changed (<old length> -> <new length> characters)`) and a `task.body.changed` event `{from, to, reason}` are written in the same transaction. It does not raise `rev` and does not compare it (an absolute set, like V24). The same text again answers ok and writes no entry and no event | user, coordinator |
| V25 | any state but `running` | `set-assignees` | `ledger.setAssignees`; the CLI (`kim task assign`, `kim task executor`) goes through `dispatcher.setAssignees` and `dispatcher.setExecutor`, which also refuse while any run of the task is live; the old commands `ledger.setExecutor` and `dispatcher.setExecutor` (which also refuse while any run of the task is live) map `kim` to `[kimbiseo:auto]`, `external` and `session` to `[session:*, llm:*, person:*]`, null to null. The actor must be `user` or `coordinator:<guid>`, otherwise `not-owner`. Evidence `{assignees, reason}`: a set that is empty, longer than 8 or holds a malformed reference fails the request schema (a validation error); a set that breaks the rest of I14 is refused with its name (`duplicate`, `unknown-actor-kind`, `class-on-autonomous`, `autonomous-exclusive`); a task that a run holds is refused `running-task` | state unchanged. `tasks.assignees` is set, one `note` entry (`assignees <old> -> <new>[: <reason>]`) and a `task.assignees.changed` event are written; the same members again change nothing; `rev` is neither raised nor compared. The effective set is `tasks.assignees`, else `project.settings.assignees`, else `kimbiseo:auto` (`effectiveAssignees`, never stored). The dispatcher starts only tasks whose effective set is one autonomous actor (`autonomousOf`; V4 refuses another with `executor-external`) | user, coordinator |
| V32 | any state but `running` | `set-tier` | `ledger.setTier` (the CLI goes through `dispatcher.setTier`, which also refuses while any run of the task is live). The actor must be `user` or `coordinator:<guid>`, otherwise `not-owner`. Evidence `{tier, reason}`: `tier` is `small` or `large`, `reason` at most 500 characters. The same value again changes nothing (`V32:same`). Not while a run holds the task (`running-task`). | state unchanged; `rev` is not raised; writes `tier`, one `task.tier.changed` event and one `note` thread entry | user, coordinator |
| V33 | `held` | `release-import-hold` | `ledger.releaseImportHold`, `kim task release-imported [--dry-run]`. Owner or coordinator only. Allowed only when every history row of the task is an `import` row or the bulk hold of the import (`V15` with reason `import-hold`); else `touched-since-import`. Evidence `{reason}`. | `backlog` (`heldFrom`, `heldAt`, `holdUntil` cleared); `rev` raised; one `note` thread entry | owner, coordinator |
| V26 | any state | `set-wake` | `ledger.setWake`. Any caller of the user class and a judgment run (no owner check; a wake only says when to look again). Evidence `{at?, everySec?, note?, clear?}`: `clear` alone removes the wake; otherwise `at` (later than now, else `wake-in-past`) and/or `everySec` (300 to 31536000, else `evidence-invalid:everySec`); `everySec` without `at` starts one interval from now; `note` at most 500 characters | state unchanged. `tasks.wakeAt`, `wakeEverySec` and `wakeNote` are set (or all null), one `note` entry and a `task.wake.changed` event are written; `rev` is neither raised nor compared. The same wake again writes nothing | user, judgment |
| V27 | `backlog`, `ready`, `waiting`, `held`, `done` | `wake` | The dispatcher fires a wake with `wakeAt <= now` (`ledger.find` filter `wakeDue`). Evidence `{wakeAt}` must equal the stored value (else `wake-changed`); `running` is refused `running-task` and tried again next round; a time not reached is `not-due`; no wake is `no-wake` | by state: `done` to `ready` (V18-like) with `nextStep` = the note (or "Woken on schedule"); `held` as V16, and `nextStep` when it becomes `ready`; `backlog` to `ready` through the V2 gate (a refusal keeps `backlog`); `ready` gets a `nextStep` when it has none; `waiting` only an entry. One `system` thread entry `woken: <note>` and a `task.woken` event. A one-time wake is cleared; a repeating one moves to the first `wakeAt + k * everySec` later than now (one catch-up after an outage). `rev` rises only when the state or `nextStep` changes | dispatcher |
| V28 | any state but `running` | `set-project` | `ledger.setProject` (CLI `kim task project <id> <project|none>`). The actor must be `user` or `coordinator:<guid>`, otherwise `not-owner`. Evidence `{project, reason}`: `project` is the id of an existing project that is not `retired` or `done`, or null (none); `reason` text of at most 500 characters. Refused: `running-task` (a run holds the task), `milestone-linked` (the milestone belongs to the project of the task, so a task with a milestone must leave it first), `no-such-project`, `project-ended` | state unchanged. `tasks.project` is set, one `note` entry (`project <old> -> <new>[: <reason>]`) and a `task.project.changed` event are written; `rev` is neither raised nor compared. The same value writes nothing. The pin of the defaults revision (`pin.defaultsRev`) is set again to the newest revision of the new project (revisions are counted per project; 0 for none); the template revision is per kind and stays. The gate of the new project is not re-checked for a task that is already `ready` | user, coordinator |
| V29 | `running` (a run ended) or `ready` (at prepare) | `run-end:conflict`, `conflict-cleared` | dispatcher only. The disposition (retry, wait, ask, re-plan) is `disposeConflicts` of `contracts`, read here from the task's own V29 rows; rows V29t, V29w, V29a, V29r and V29c are specified in `vcs-conflicts.md` 4.2 and listed in `TRANSITION_TABLE` | as in `vcs-conflicts.md` 4.2 (new wait kind `vcs`; question subject `vcs-conflict:<setKey>:<n>`) | dispatcher |

Ledger schema 12 (migration 11 to 12) applies V7p once to a question that was opened for a progress result before V7p existed: the open `accept-result` question whose `conclusion.resultKind` or result artifact `kind` is `progress` is `cancelled`, and its task (`running`, no run) becomes `ready` with the result summary as the `work` next step. One transition row is written (`V7p`, event `run-end:result`, actor `ledger`, evidence `migration` and `askId`); no person answers.

Ledger schema 14 (migration 13 to 14) moves `tasks.executor` and `settings.executor` into `assignees` (assignee-model.md 3.3). Ledger schema 13 (migration 12 to 13) is a one-time repair: three named open `accept-result` questions (ask ids in `ONE_TIME_WITHDRAWALS`, `packages/core/ledger/src/index.ts`) are withdrawn as a `changes` answer by the ledger (one V14 row, actor `ledger`). The task goes to `ready`; one named task continues, two are superseded and then held (V15 row, decider owner). A named question whose task is not `running` without a run, or has another open question, is skipped. The reasons in detail are posted to the task threads by the coordinator's session.

- Ordinary entries (`comment`, `note`) do not change state, and neither do the imported kinds `decision`, `question`, `answer` and `result`. The only exception is V18. The rows V19a to V19c and V20 (ledger move) were removed (NOD 10). Numbers are not reused.
- When a judgment run relays a user instruction, `actor` is `user` and the source entry id is kept in `via`. This prevents the problem where a user's instruction is lost because the author changed to the system.
- The only transitions a judgment run can request are V1 (normal), V2, V3, V12, V13r, V13e (judgment wait), V14, V15 and V17 (the 4.3 judgment run result schema), plus the specification transitions SV1, SV2 and SV5 of 5.3b (a model drafts and relays; code gates and decides).

#### 5.3a Cross-check of transitions against invariants

Columns: the number of open waits (W) and open questions (Q) after the transition, and the decision of each invariant. ✓ = holds by the transition definition alone, "condition" = a condition in the table guarantees it. When a new transition is added, add a row to this table, and the M1 tests check "I1 to I9 checks pass after the transition" for every row. `setBlockedBy` (V21) is allowed also in non-`waiting` not-done states and changes none of state, W or Q.

| Transition | State after | W | Q | I1 W≤1 | I2 Q≤1 | I3 ¬(W∧Q) | I4 waiting⇔W | I5 Q⇒running·held | I6 running∧Q=0⇔runId evidence | I7 done·backlog·ready⇒W=Q=0 | I8 externally owned fields | I9 blockedBy |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| V1 create | backlog, ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | condition: if `origin≠local`, `actor=tracker:<origin>` | condition: create checks that the ids exist |
| V2 promote | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (backlog is also 0) | ✓ | ✓ |
| V3 demote | backlog | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | condition: not running | ✓ | ✓ | ✓ |
| V4 run-start | running | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | condition: run `running` and receipt | ✓ | ✓ | ✓ |
| V5 result (user) | running | 0 | 1 | ✓ | ✓ | ✓ | ✓ | ✓ (question created) | ✓ (Q=1 so no run evidence needed, run ended) | ✓ | ✓ | ✓ |
| V6 result (auto) | done | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V7 next | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V7p progress | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V7r review-pending | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (waiting for review is `nextStep`, not a question or wait) | ✓ | ✓ |
| V7c review-changes | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V8 wait | waiting | 1 | 0 | condition: one wait | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V9 ask | running, ready | 0 | 1, 0 | ✓ | condition: one question | ✓ | ✓ | ✓ | ✓ | ✓ (Q=0 if ready) | ✓ | ✓ |
| V10 retry | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V11 judgment | waiting | 1 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V12 wait-met | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ (wait closed) | ✓ | ✓ | ✓ | ✓ | ✓ |
| V13r extend, judgment | waiting | 1 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V13e escalate | running | 0 | 1 | ✓ | ✓ | ✓ (wait closed, question opened) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V13f fail | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V14 answer → ready | ready | 0 | 0 | ✓ | ✓ (question answered) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V14 answer → done | done | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V14 keep-waiting | waiting | 1 | 0 | ✓ (one new wait) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V14 keep-waiting recreation failed → proceed | ready | 0 | 0 | ✓ | ✓ (question answered) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V14 hold | held | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| V15 hold | held | 0, 1 | 0, 1 | ✓ (kept) | ✓ (kept) | ✓ (the previous state already satisfied it) | ✓ (held allowed) | ✓ (held allowed) | ✓ (not running; the dispatcher cancels the run) | ✓ | ✓ | ✓ |
| V16 resume | waiting, running (question), ready | what remains | what remains | ✓ | ✓ | ✓ | ✓ (computed from W, only times corrected) | ✓ (computed from Q) | ✓ | ✓ (ready only when both are 0) | ✓ | ✓ |
| V17 close | done | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (not running; the dispatcher cancels the run) | ✓ (both closed) | ✓ | ✓ |
| V18 reopen | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (done has W=Q=0) | ✓ | ✓ |
| V21 set-blocked-by | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | condition: only ids of the KimBiseo ledger |
| V22 sync-update | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | condition: `actor=tracker:<origin>`, externally owned fields only | ✓ |
| V23 import | backlog, ready, held, done | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (never `running`) | ✓ | ✓ (`origin=local`) | ✓ (`blockedBy` is empty) |
| V24 set-priority | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | condition: changes `priority` only (V24 may not change `title` or `body`) | ✓ |
| V36 set-title | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | condition: changes `title` only (V36 may not change `body` or `priority`) | ✓ |
| V37 set-body | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | condition: changes `body` of a local task only (V37 may not change `title` or `priority`) | ✓ |
| wait release during `held` | held | 1→0 | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SV9 promote (spec gate) | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SV11 breaking (0 questions) | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | condition: the run is cancelled in the same decision (as V15) | ✓ | ✓ | ✓ |
| SV11 breaking (1 question) | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (no run) | ✓ | ✓ | ✓ |
| SV15 result (criteria pass) | done, or running (V5) | 0 | 0, 1 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (as V5, V6) | ✓ | ✓ | ✓ |
| SV16 criteria fail, retry | ready | 0 | 0 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SV18 (retired by SP1e) | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SV19 criteria fail, cap | running | 0 | 1 | ✓ | ✓ | ✓ | ✓ | ✓ (question created) | ✓ (Q=1, run ended) | ✓ | ✓ | ✓ |
| SV6 spec gate, second use (milestone `propose-split`) | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SV21 (retired by SP1e) | unchanged | unchanged | unchanged | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SV3, SV5, SV20 `spec_gap` question | unchanged | unchanged | unchanged (a `spec_gap` question is not counted) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (I10 checked in the same transaction) |

- **V24, the owner sets the priority.** A tracker sets the priority at import and on a new external version (V22), but the person who owns the work must be able to override it. V24 writes `tasks.priority` for the owner or a coordinator, with a reason that stays on the thread, so the ledger stays the single source and the web only shows the value. Invariant I8 allows V24 to change `priority` and nothing else. So that the next tracker pull does not undo the owner, the pull is three-way: it writes the external priority only when it differs from the value pulled last time (`fieldHashes.priority` of the link); with no stored value (a link from before this rule) the task follows the external value as before unless the owner already set it (a V24 row of the task), and the current external value becomes the baseline.
- **V36, the owner renames a task.** The same reasoning as V24 for `tasks.title`: the owner or a coordinator renames, the thread keeps the old and the new title, and the web's rename form calls the same command. For a linked task the pull keeps the owner's title until the tracker's own title changes: the link stores the hash of the external title after each pull (`fieldHashes.title`), and a link made before that (no stored hash) follows the tracker unless a V36 row exists and the titles differ, which then keeps the owner's title and stores the hash. Like V24, a repeat of the same title also counts as a V36 row there. A title is one line: control characters and line or paragraph separators are refused.
- I8 checks only writes that change the externally owned fields (`title`, `body`, `priority`). V2 to V21 do not change those fields, so they are ✓. V1 needs `origin` and `actor` to match, and after that the only transition that changes those fields is V22. V24 changes `priority` only (the owner's choice; see below).
- Review stage: V7r and V7c are transitions to `ready`, so W=Q=0 and the decision is the same as V7. The V5 and V6 rows after a review `approve` are unchanged (only the condition grew). A policy `ask` opens a question only through V9 when it happens during a run (after the run ends), and opens no ledger question when it happens outside a run, so I2, I5, I6 and I7 have no new case.
- Contradictions this cross-check fixed: (1) escalation going to a question state while leaving the wait open (V13e now closes the wait), (2) the `ask` wait kind (it duplicated the question ledger and was removed), (3) V12 and V16 decisions that were ambiguous when there were several open waits or questions (I1, I2), (4) V17 leaving open waits and questions (they are closed in the same transaction), (5) V13 escalating during `held` and breaking `held` (no expiry handling during `held`).
- Further fixes: (6) I6 had to read another module's collection (`runs`) (now it looks only at the `runId` evidence, and agreement is the dispatcher's D1), (7) the `until` of a `judgment` wait was undefined or did not advance, so it was picked up every round (the V11 and V13r rows), (8) the answer was not applied when recreation of keep-waiting failed (the proceed substitution row), (9) escalation right after a hold ended (the V16 correction). The invariant decisions did not change, and only value definitions and boundary cases were added.
- The user's-turn state (`user_turn`) was removed (NOD 6). A question wait is `running` + an open question. I5 reads "open question ⇒ running or held" and I6 reads "running and 0 questions ⇔ run evidence". The after-state of V5, V9 and V13e, the before-state of V14 and the resume state of V16 became `running`. The W and Q columns are unchanged, so the I1 to I4 and I7 decisions do not change. The I5 column is ✓ because the after-state of every row with Q=1 is `running` or `held`. V21 does not raise rev, and V4 does not look at `blockedBy` again (protecting a run that was just launched, 4.14 decision table). The before-state `running` of V5 to V11 means only 0 questions (a running task, I6).
- Module contracts and sagas: I1 to I9 are all checks inside the `ledger` namespace, so the decisions did not change. The table entries "condition: run `running` and receipt" (V4) and "the dispatcher cancels the run" (V15, V17) are now facts of another module (`sessions`), so sagas S1 and S3 reconcile them. The conditions in the transition definitions are unchanged, and facts of other modules are seen only through the evidence carried in the V4 request (`runId`, receipt).
- Ledger separation: the rows V19a to V19c and V20 were removed (no move). I8 changed from an owner-state (`owner`) check to an externally-owned-field check. The V22 row was added, and V17 and V18 allow `actor=tracker:<origin>`. Only actors grew, and state, W and Q are the same, so the decisions stay. I9 changed only in wording, from "the same ledger" to "the KimBiseo ledger". The W, Q and I1 to I7 decisions of the other rows did not change.

#### 5.3b Task specifications: tiers, inheritance, gate and transitions

Why: a worker should receive one complete brief and no conversation, and the weight of a brief must follow the weight of the work. A one-line "read this for me" is a task like any other here, so a full specification on every task would make small work heavy. Evidence and the sources behind each choice: [one-shot-task-specs.md](../research/one-shot-task-specs.md). This section is the data and transition definition; the units are SP1 to SP5 in [roadmap.md](roadmap.md). The transitions are named SV1 and up, because S1 to S8 are the sagas of core 4.14.

**Principles.** (1) The full specification is owned by the milestone, the unit of work that is reviewed and merged on its own. (2) A task inherits it by reference and never copies it. (3) The specification tier (`specTier`) of a task is a derived value, computed from stored attributes by one pure function, and is never stored. It is not the stored `tasks.tier` (`small`, `large`), which is the size of a run; in this section and in the SP units "tier" always means `specTier`. (4) Completeness is decided by code (the gate); a model only drafts. (5) During a run nothing is asked or sent: exceptions follow a table, a changed brief is a new version read at checkpoints, and success is the recorded result of the brief's own checks. (6) Until the check runner of SP4a exists, no check is executed by code and completion (V5, V6) behaves as before; SP1 to SP1c only write and gate specifications.

**Fields added to 5.1.**

| Collection | Field | Value range and meaning |
|---|---|---|
| `milestones` | `spec` | json, the full specification (below) or null. The one source of truth for everything the tasks of the milestone inherit |
| `milestones` | `specRev` | int, +1 per `ledger.setSpec` that changes `spec` |
| `milestones` | `specState` | `draft`, `proposed`, `approved`. A milestone becomes `active` only when `approved` and the gate passes |
| `projects` | settings keys `specDefaults`, `specGate` | keys of the existing project settings object (`ProjectSettings`, which already carries `requireReview`). `specDefaults`: an append-only list of revisions (`rev`, int), each a partial specification (`exceptions`, `scope`, `defaults`, `budget`) that milestones and tasks inherit when their own value is absent. `specGate`: `off`, `warn`, `strict` (`warn` writes a `decision` event and lets the task through) |
| `tasks` | `kind` | opaque string, a key into the template file below (shipped: `quick`, `work`; an unknown key uses the template `default`). Code never branches on the name (decision 22): it only looks the key up |
| `tasks` | `milestone` | milestone id or null. Set at creation, changed only by `ledger.setMilestone` (+1 `rev`) |
| `tasks` | `spec` | json or null. For `light`: `{goal, check}` only (the check has the implicit criterion id `task`). For `micro`: null (the template applies). A task never carries a full specification: that is written on its milestone (SP1e) |
| `tasks` | `specRev`, `specState` | as for milestones; `specState` is meaningful for milestones only; a task's stays `draft` and nothing reads it (SP1e) |
| `runs` | `specSeen` | json `{taskSpecRev, milestoneSpecRev, defaultsRev, templateRev}`, written at run start and at each checkpoint read; `effectiveSpec` takes these versions as input, so a past run can be reproduced |
| `tasks`, `milestones` | `pin` | json `{defaultsRev, templateRev}`: the revision of the project `specDefaults` and of the template that the owner was created or last re-pinned against. A `light` task uses the pin of its milestone for the defaults |
| `asks` | `kind`, `ownerKind`, `ownerId`, `items` | adds `spec_gap` to the kinds in 5.1; `items` (json, null for other kinds) is the list `{path, reason, recommend?}` of a `spec_gap` question (SP1b). A question owned by a milestone (a `spec_gap`, or the `direction` question of SV17) has `taskId` null and `ownerKind='milestone'`, `ownerId`; a question of a task keeps `taskId` |
| `artifacts` | `meta` (kind `evidence`) | for a check result: `{criterionId, status, checkedBy, specRev}` (the `criteriaResults`) |
| settings file | `spec-templates.json` | an append-only list of revisions (`rev`); per `kind` in each: a skeleton specification (goal from the request text, one criterion, `output.artifactKind`). Source of truth for micro tasks; not stored in the ledger |

The number of rounds an owner has used is derived (the count of its `spec_gap` questions), not stored. The existing `body.purpose`, `body.successDefinition` and `body.detail` are replaced by `spec`: `purpose` and `detail` become `goal` and `detail`, and `successDefinition` becomes the `text` of one criterion (the mapping of the import in SV8). `body` keeps `userWords` and the fields an external tracker owns (decision 21).

**Specification object.**

| Field | Value range | Rule |
|---|---|---|
| `goal`, `detail` | non-empty strings | `goal` is one sentence |
| `successCriteria[]` | `{id, text, required, check}` | at least one `required` for a full specification |
| `check.kind` | `command`, `file`, `artifact-field`, `review`, `user-ack`, `none` | `none` means "no code check; V5 or V6 decides as today". It is allowed in a template, in a `light` task and in an imported draft; the gate refuses it in an approved `milestone` or `full` specification |
| `check` arguments | `command`: `{cmd, expectExit}`; `file`: `{path, exists | hash}`; `artifact-field`: `{artifactKind, jsonPath, op, value}`; `review`: `{profile}`; `user-ack`: none | `user-ack` means a person must confirm (the V5 path). A `command` check runs only under the guards of the run profile (SP4a). A `command` check whose `basis.source` is not `user` is `risk` (SV3); it runs without approval only when the command is on the allow-list of the run profile. A `light` task never asks a question, so a task whose check is such a `command` is promoted to `full` by the tier function (below) |
| `exceptions[]` | `{id, when:{kind, match?}, action, params?, reversible}` | `when.kind`: `tool-fail`, `timeout`, `missing-input`, `out-of-scope`, `budget`, `conflict`, `other`. `action`: `retry`, `fallback`, `skip-record`, `hold`, `fail`, `ask`. A row with `when.kind='other'` is mandatory and its action is `fail`, `hold` or `ask`, never a silent continue |
| `scope` | `{allow[], forbid[]}` | |
| `defaults[]` | `{key, value, reason}` | decisions made in advance so that nothing has to be asked |
| `output` | `{artifactKind, format}` | `artifactKind`: `result`, `report` or `change` |
| `budget` | `{maxTurns, maxMinutes, maxTokens?}` | |
| `basis` | path to `{source, ref, risk}` | `source`: `ledger`, `repo`, `import`, `user`, `inferred`. `risk` is set by code (see SV3) |

The review stage has one source of truth: the criteria. The project setting `requireReview` is read as "the effective specification has an implicit required `review` criterion"; V5 to V7c are unchanged (SP4b).

**Specification tier function `specTierOf(task)` (pure; inputs are stored attributes only).**

| Order | Condition | specTier | Specification the task carries |
|---|---|---|---|
| 1 | `milestone` is not null | `light` | `{goal, check}`; inherits the rest from the milestone |
| 2 | otherwise | `micro` | none; the template for its `kind` |

A `micro` task asks zero questions. A `light` task asks zero questions: if the model gives no check, the template check of its `kind` is used, and there is no question path for it at all. Only a milestone can have a `spec_gap` question. There is no `full` task tier (SP1e, from the user's direction of 2026-12-09: a task stays micro, the result specification lives on the milestone and its roadmap). A declared `change` output or a registered `change` artifact does not change the tier; whether a command may run is decided by the runner of SP4a, not by the tier.

**Effective specification `effectiveSpec(task)` (computed, never stored).** For a `light` task: `goal` and the single success check come from the task; `exceptions`, `scope`, `defaults`, `budget` and a missing `output` come from the milestone `spec`, then from the project `specDefaults`. A task is `done` when its own check passes; the criteria of the milestone are judged by SV17. For a `micro` task: the template, then `specDefaults`.

**Gate `specGate(spec, owner) -> pass | missing[path, reason]` (pure function).**

| Owner | Pass conditions |
|---|---|
| milestone | `goal`, `detail`, `output` and `budget` non-empty; at least one `required` criterion; every required `check.kind` is neither `none` nor missing its arguments; a mandatory `other` exception row with an allowed action; every `action='ask'` row has `reversible=false` or a note why no default can decide it; no `TBD` placeholder |
| `light` task | `goal` non-empty and a `check` with its arguments (else the template check is substituted and a `decision` event is written) |
| `micro` task | always passes |

**Elicitation of a milestone specification (SV2 to SV7).** The order is fixed: (1) gather: a judgment run reads the ledger and the repository for facts, with no question; (2) draft: the same run writes the specification and marks each assumed field with `basis.source='inferred'`; (3) gate: code lists the missing paths and the high-risk inferred paths and asks one `spec_gap` question that carries the list, an option set and a `recommend` for each item and an `approve` item, so that "as recommended" fills and approves in one answer; (4) approval. A large milestone goes brainstorm, design document, implementation specification as three successive drafts of the same object. If approval is not reached after 2 questions, code requests a judgment action `propose-split` and the milestone is split (see G1 in the roadmap).

**Transition table.** The rows add to the table in 5.3. "Owner" is the milestone or the task whose `spec` changes. Only the owner of a task may change its `spec`: `ledger.setSpec` is refused for a session that is running that task (a worker cannot rewrite its own brief).

| ID | From | Event | Condition (code) | To | Who |
|---|---|---|---|---|---|
| SV1 | not running | `spec-set` | `ledger.setSpec(ownerKind, ownerId, spec, expectSpecRev)`; `specRev` +1. `specState` is kept for a compatible change (the superset rule of SV10) that adds no risky path (the SV3 definition: a command check, an irreversible exception row, a write outside `scope`, a forbid list or a budget that a person did not write) and leaves the gate passing, and becomes `draft` otherwise. Only a user can write `basis.<path>.source='user'`: for any other actor the mark is stored as `inferred` unless the stored path already had it with the same value. Refused for the session that runs the task. No state moves: an `active` milestone stays `active` and is asked by SV3 | unchanged | user, judgment run, import mapper |
| SV2 | owner `draft` | `draft-written` | a judgment run wrote `spec` with `basis`; no question was asked in steps (1) and (2) | `draft` | judgment run |
| SV3 | owner `draft` (a milestone not `done` or `dropped`) | `gate-eval` | evaluated after SV4 and SV6 do not apply: `missing` is non-empty, or a path has `basis.source` other than `user` and `risk`. `risk` is true for `scope.forbid`, `budget`, an irreversible exception row, any `command` check not written by a user and not on the allow-list of the run profile, and a `change` output whose target is not inside `scope.allow` (a write outside scope). A milestone that has any of these is never proposed by code alone: SV3 asks one `spec_gap` question that carries an `approve` item, and the answer is the approval; a milestone with none is proposed by SV4 | one `spec_gap` question (`subject='spec-gap:<specRev>'`, `ownerKind`, `ownerId`, items per path, options, `recommend`, an `approve` item); never asked again for the same `specRev`; state unchanged | code |
| SV4 | owner `draft` | `gate-eval` | evaluated first: `missing` is empty and no risky path | `proposed` (a `decision` event and a line in the summary report) | code |
| SV5 | `spec_gap` open | `answer` (the counterpart of V14 for `spec_gap`; matched by `askId`, not by task `rev`; `ledger.answerSpecGap`, `actor=user`; the answer is `{choice?: 'accept-recommended', values?: {path: value}, approve?}`, an item with no `values` entry takes its `recommend` when the choice is `accept-recommended`, and an item with neither refuses the answer) | the answer fills every item, or is `accept-recommended`, which writes each `recommend` with `basis.source='user'`; for a milestone, with `approve` set it runs SV7 in the same transaction with the `specRev` that the answer's SV1 wrote | SV1 with the filled values, then SV3 or SV7 | user |
| SV6 | owner `draft` | `gate-eval` | evaluated second (after SV4, before SV3): `missing` or risk remains and the owner has used 2 `spec_gap` questions | a judgment action `propose-split`; no further `spec_gap` | code |
| SV7 | owner `proposed` or `draft` | `approve` | the only transition into `approved` for a milestone; `actor=user`, `expectSpecRev` equals the current `specRev` | `approved`; a milestone may go `pending` to `active` | user |
| SV8 | (none) | import (V23 extension) | `ledger.importTask`: a pure mapper `draftFromLegacy` writes `spec` from the old fields with `basis.source='import'` (the success text is a criterion that is not required, with `check.kind='none'`), for a task that is still open, at its first import only (event `spec.draft_imported`); The task keeps the mapped state (a `ready` task stays `ready`); there is no gate at the next run start (SP1e), and never at import. The import never asks, never blocks and never fails on the specification | mapped state | import adapter |
| SV9 | `backlog` | `promote` (V2 extension), or V1 with `ready` | `specGate` passes for the task's tier (`light`: an effective goal and a check, else the template check is substituted; `micro`: always). The effective goal of a light task is, in order, its own `spec.goal`, the `spec.goal` of its milestone, the roadmap `goal.goal` text of its milestone (SP1e: the result specification is written on the roadmap and the milestones, so a task of a milestone does not repeat it); none of the three non-empty is `spec-missing:goal`. A goal that comes from the milestone writes nothing to the task (no `check` patch: the template check enters through the effective specification) and no approval is needed; with `specGate=warn` a failure is let through with a `decision` event; otherwise V2 is refused with `missing` and SV3 runs once | `ready` | user, judgment run |
| SV10 | `running` | `spec-set` | compatible: the new effective value is a superset (exception rows or defaults added, budget limits raised to at most 2 times the old value) with no added risky path (SV1); for a `light` task any change to the milestone `goal` or `successCriteria` is also compatible | `running`, `rev` unchanged; the worker reads it at its next checkpoint | code classifies |
| SV11 | `running` | `spec-set` | breaking: any other change to `goal`, `successCriteria`, `scope`, `output`, `exceptions`, `defaults` or `budget` of the effective specification. With 0 open questions: cancel the run (as V15), `rev` +1, `ready`. With 1 open question there is no run to cancel: `rev` +1, the state stays, and the open question is carried to the new `rev` (its answer is matched by `askId`) | `ready`, or unchanged | code classifies |
| SV12 | any | `defaults-changed` | a new revision of the project `specDefaults` or of the template file is appended | no effect on an existing owner: its `pin` keeps the old revision. The new revision applies to owners created afterwards, and re-pins an owner at its next breaking spec change (SV1 with `specState` `draft`, or SV11). A running task is never changed silently | code |
| SV13 | `running` | `exception-hit` | the worker names a row `exceptionId`; the action is `retry`, `fallback` or `skip-record`; `params.max` not exceeded | state unchanged; one `system` thread entry with `exceptionId` | worker reports, code checks |
| SV14 | `running` | `run-end:ask` (V9 limit) | a question for which the effective table has a row with an action other than `ask` is refused as `invalid` with the row id. The question opens only when the matching row is `ask`, or the `other` row is `ask`, or the matter is irreversible | V9 unchanged | dispatcher |
| SV15 | `running` | `run-end:result` (V5, V6 extension) | code or the review run writes `criteriaResults`; every required criterion `pass`. Criteria of kind `none` or no required criterion: V5 or V6 as today. Only `user-ack` criteria remain: V5 | `done` or V5 | dispatcher |
| SV16 | `running` | `run-end:result` | a required criterion `fail` and fewer than 3 failed attempts | `ready`, `nextStep` lists the failed criterion ids (as V7) | dispatcher |
| SV17 | milestone `active` | `tasks-done` | every task of the milestone is `done` and the required criteria of the milestone `pass` (code or review). Otherwise one question of kind `direction` owned by the milestone (`ownerKind='milestone'`, I11) | milestone `done` (its open questions cancelled) | code |
| SV18 | (retired by SP1e) | | A `change` artifact on a `micro` task is no longer refused: the tier does not depend on a change, and what a change may do is decided by the runner of SP4a. The row is kept so that the numbers do not move | | |
| SV19 | `running` | `run-end:result` | a required criterion `fail` and 3 failed attempts | one question of kind `direction` (`subject='criteria-failed:<specRev>'`) as V9; state `running` with the question | dispatcher |
| SV20 | any | `spec-gap-stale` | a `spec_gap` question is open longer than the project setting `specGapStaleDays` (default 3) | the question stays open; one `spec_gap.stale` event (written once per question by `ledger.markStaleSpecGaps`, which the dispatcher calls once a round) and the health signal `ledger.spec_gap_stale` (level `warn`, value = the number of stale questions, reason = owner and days) put it in the report; no state change | code |
| SV21 | (retired by SP1e) | | A task has no specification gate at the run start: only a milestone is asked (SV3 to SV7). The row is kept so that the numbers SV22 and up do not move | | |

**Invariants.** Two are added and one definition is narrowed. I10: a task has no open `spec_gap` question (SP1e; a task is never asked). I11: a milestone has 0 or 1 open questions, and none when it is `done` or `dropped`. In I1 to I9, "open question" means an `asks` row with `status='open'`, a `taskId` and a `kind` other than `spec_gap`: a `spec_gap` question belongs to an owner, not to a task state, so it does not make a task `running` (I5) and is allowed on a `backlog` task (I7). The user's to-do list still includes it. Closing a task (V17), marking it `done`, or setting a milestone `done` or `dropped` cancels the open questions of that owner in the same transaction.

**Cross-check (5.3a).** The rows SV9, SV11, SV15, SV16, SV18, SV19, SV21 and the `spec_gap` rows are in the 5.3a table. SV17 and the questions of a milestone are outside I1 to I9 and are covered by I10 and I11. Every other SV row changes no state, W or Q.

**Tracker tasks (decision 21).** For `origin≠local` the `spec` is the execution definition and belongs to KimBiseo; the tracker keeps the request content (`title`, `body`). The draft `goal` has `basis.source='import'`. A V22 update does not rewrite `spec`; if the tracker changes `title` or `body` of a task that has a specification, a `decision` event `spec.source_changed` lists the fields that really changed (the body is compared by content, not by key order), and the event is shown with the task specification (`kim spec show`). Nothing is asked.

**Flow.** A worker reads the effective specification at run start and at each checkpoint with `kim spec show <task> --since <specSeen>`; it is never sent a message (checkpoint reads need a worker-side read command, SP2). Imported and tracker tasks enter without a question (SV8); no task is ever asked (SP1e): only a milestone is asked (SV3 to SV7), and SV9 and SV21 ask nobody.

**Decided by the coordinator on 2026-12-08 while the owner was away (revisit with the owner).** (1) A model-written `command` check is `risk` (SV3) wherever it is written. A task has no approval (SP1e), so the check of a task runs only when its command is on the allow-list of the run profile; any other command is approved on the owning milestone (the `approve` item of its `spec_gap` question lists the risky paths) or added to the allow-list, and until then the runner writes `fail` for it. (2) `specDefaults` and the templates are versioned, owners are pinned to a revision, and a new revision never changes a running task. (3) A `spec_gap` question is closed with its owner and, when stale, only escalates to the summary report. (4) A milestone with nothing missing is proposed by the gate; with gaps, the answer is the approval; no separate approval turn. (5) An imported `ready` task keeps its state; no gate applies at its run start (SP1e). (6) A milestone with a high-risk element (a `command` check, an irreversible exception row, a write outside `scope`) is not approved by code alone: one `spec_gap` question carries an `approve` item, and nothing separate is asked. (7) A milestone that has used its 2 questions gets `propose-split` and is listed in the summary report. (8) Added in the SP1 review: an approval survives a superset change only when the change adds no risky path (decision 6) and the gate still passes, and a budget may grow to at most 2 times its old value (`BUDGET_GROWTH_LIMIT`); a model's `basis.source='user'` is stored as `inferred`. (10) Follow-up SP1e, from the user's direction (individual tasks stay micro; result specifications are written and kept up on roadmaps and milestones): task tiers simplify to `micro` and `light`, and the rows SV3, SV4, SV6, SV9 and SV21 and decisions 6 and 7 are rewritten for milestones only. Done in SP1e: the tier rule above is the new one, the gate (SV3, SV4, SV6) runs only for a milestone, and a `spec_gap` question of a task cannot exist (I10 is kept for a milestone; the enums of `draft` and `propose-split` name a milestone only). (9) Added in SP1b: the count of questions of an owner is its `spec_gap` questions that are not cancelled; an open question of an older `specRev` is cancelled and replaced and does not count; the defaults a question recommends for a missing path are `SPEC_RECOMMENDED` in `packages/contracts/src/spec.ts` (an `other` exception row with action `hold`, a budget of 30 turns and 120 minutes, a `result` output), and a path with no safe default has no recommendation and must be answered; the answer to SV5 is given only by a user (a judgment run drafts and relays but does not answer, which keeps decision 8 and G1: a model never approves).

**Not decided here (open).** (1) Whether a tracker source change should reopen approval. (2) The mapping from a tracker epic to a milestone. (3) The exact set of checkpoints a worker reads at.

### 5.4 Run transitions (`runs.status`, owned by sessions)

| From | Event | Condition | To |
|---|---|---|---|
| (none) | reservation (`reserveRun`) | the dispatcher calls it after finishing S1 ① and ② (reservation and lease). Sessions only checks that no row with the same `runKey` exists and records `taskRev` and `reservedAt` | `reserved` |
| `reserved` | start | `sessions.start` (`start:<runKey>`, only when `reserved`. If already `launching` or later, it returns the same result and does not start the wrapper again) starts a watcher wrapper for each run. The wrapper argv has `--run-id <runId>`. Unknown arguments are not passed to the provider CLI | `launching` |
| `launching` | receipt | `receipt.json` (wrapper and child pid, bornAt) appears (within 30 seconds) | `running` (task V4) |
| `launching` | timeout | no receipt. Look in the process list for the run id in the wrapper command line. If found, rewrite the receipt with that pid and bornAt and go to `running`. Only when there is positive evidence that it was not found, `lost` | `running` or `lost` |
| `running` | end | `exit.json` exists → the server interprets and validates `stdout.jsonl` with `provider.parse` and writes `result.json` | `ended` + `outcome` |
| `running` | vanished | no heartbeat + no wrapper or child with the same pid and bornAt (positive evidence) + no `exit.json` | `lost` |
| `running` | cannot decide | no evidence, such as a failure to list processes | keep (only the `unknown` metric; no assertion) |
| `reserved`, `launching`, `running` | cancel | `sessions.cancel` (called by the dispatcher in S1 compensation, S3 and S4) | `cancelled` (kill the pid tree if a wrapper exists, through the machine link) |
| `reserved` | reserve refused | the task already has a run in `reserved`, `launching`, `running` or `unknown` (any machine); the answer carries `refused: 'task-has-live-run'` and that run, and nothing is stored | (no new row) |
| `launching` (a linked machine) | start | `sessions.start` stages `spec.json` and starts the process through the link and returns without waiting for the receipt | `launching`, `step` `staging`, then `spawning`, then `awaiting-receipt` |
| `launching` (a linked machine) | staging fails, the launch is refused (`expired`) | no process was started | `lost` (`start-failed`) |
| `launching` (a linked machine) | the launch answers `cancelled`, or a cancel arrived while staging | nothing runs | `cancelled` |
| `launching` (a linked machine) | the launch cannot be judged (machine unreachable, the call failed, an earlier launch left no pid) | a process may exist; nothing is asserted | `unknown`, `step` kept |
| `launching`, `running`, `unknown` (a linked machine) | cancel | the process cannot be seen to stop from here | the status is kept and `pendingCancel` is set; `cancelled` follows only from a status call that shows the process gone |

- The run folder `<runDir>/<runId>/`:
  - The watcher wrapper (a small executable of the `sessions` package, no dependencies) starts detached from the server and without a console window. The wrapper starts the provider CLI as a child and connects the child's stdout and stderr not to pipes but directly to files (`stdout.jsonl`, `stderr.log`). So even if the server dies, the child writes to the end without EPIPE.
  - Files the wrapper writes: `receipt.json` (wrapper and child pid, bornAt), `heartbeat` (mtime updated periodically), `exit.json` (exit code and end time). All are atomic writes.
  - File the server writes: `result.json` (a derived value. It can be rebuilt from `stdout.jsonl` + `exit.json`). The source input of the result is the output and exit files the wrapper left. The in-memory `handle.wait()` is only a fast path.
- To be confirmed (assumption): with Node on Windows there was a known problem that a console window appears with the combination `detached:true` + `windowsHide:true`. Only the wrapper needs to be started hidden, so the problem narrows to one place, the wrapper start. It is an M2 measurement item. If it does not work, use a helper that starts the wrapper with `CREATE_NO_WINDOW`.
- Reattachment at server start (`sessions.adopt`): for each `launching` or `running` row: (1) if `exit.json` exists, reparse `stdout.jsonl`, build `result.json` and apply as `ended` (if structured-result validation failed and the provider capability is `structuredOutput=validated`, the one re-request is done at this time), (2) if not and the wrapper is alive, reattach and watch, (3) if there is positive evidence that the wrapper and child died and there is no `exit.json`, look in `stdout.jsonl` for a result event, apply it if present, otherwise `lost`, (4) if undecidable, keep. So a step that already changed code or committed is not run again because of a server restart (the M4 fault-injection test "run completes during a server restart").
- The remote runner (`apps/runner`, section 9) starts the same wrapper on its machine and reports the run folder content through module contracts (`http` transport).

### 5.5 Lease transitions (`leases.state`)

| From | Event | Condition | To |
|---|---|---|---|
| (none) | `request` | — | `requested` |
| `requested` | grant | capacity of the mode available (`capacity` for write, `readCapacity` for read; both required properties of the resource), no incompatible overlapping lease, `exclusiveWith` empty, first in order among the requests that are not `non-reserving` on the resource (priority only, no waiting-time correction), admission and observation rules of grant-decisions.md R2 to R7 | `granted` (`startBy = grantedAt + startWithinMin` of the resource, none when `null`; `expiresAt = now + ttl` only for a run-bound lease with a ttl) |
| `granted` | not started | `startBy` is set and there is no first heartbeat (`heartbeatAt`) of the holder by `startBy`. `resources` does not know run states | `revoked` (`endReason=not-started`), next candidate |
| `granted` | heartbeat | the holding run is alive | `granted` (`expiresAt` extended) |
| `granted` | expiry | `expiresAt` is set and `now > expiresAt` (a lease with an `eta` has none; it is only reclaimed, grant-decisions.md R11) | `expired` + a reclaim event. The process that a run (`runs`) started is killed by pid by `sessions`. A resource process outside a run (an editor and so on) gets a release directive (4.6). a user-protected resource is not terminated. `resources` itself kills no process |
| `granted` | return | the holding run of a run-bound lease ended (a session grant ends with `release`, grant-decisions.md R12) | `released` |
| `requested` | withdraw | the requester gives up a lease that was never granted (saga compensation, S1 failure after the lease step) | `released` (`endReason=withdrawn`) |

- Queue order is the `priority` field of the request (a whole number), then the first request time, then the id. The priority is given with the request, so there is no lookup that can fail and no unknown priority.
- Lease authority per machine: a resource that has a `machine` can be leased only while this server holds the authority of that machine (`claimAuthority`: one row per machine, so only one authority can exist). A request for such a resource is refused with `no-authority` or `authority-elsewhere`. Moving a machine to KimBiseo is claiming its authority.
- Observation and grant: a lease is granted only when `observe` says `available` (and every resource named in `gatedBy` says so). The resources that others name in `gatedBy` read the user's presence. If that reading fails, or a `gatedBy` names a resource that is not registered or is switched off, the lease is not granted (`blockedReason=presence-unknown`, fail-closed, a `resources.observe.failed` trace is written; the config loader also warns about the unknown name), because a lease on a PC the user is using breaks the rule that `available=false` means no lease. A failed observation of any other resource does not stop the grant (fail-open).
- Every process that holds a resource is recorded in `runs` with pid and bornAt. Ownership is decided by looking up this record, and no text is parsed.
- Grant design (unit RG1a, [grant-decisions.md](grant-decisions.md)): the rows `amend`, `requeue`, `supersede`, `extend`, `hold` and `yield` notices, `reclaim`, `release` with a leftover record and `deny`, the three modes `read`, `write` and `exclusive`, the required resource properties `capacity`, `readCapacity` and `startWithinMin`, and the closed set of hold reasons are specified there and are in the contract and the `resources` module: RG1b-1 (decision functions, table rows, contract values) and RG1b-2 (handlers: `amend`, `requeue`, supersede inside `request`, `extend`, `reclaim`, `deny`, `notice`, `registerActor`, `transferOwner`, `approve`, and `release` with the holder rule and the leftover record). The hold reason of a lease is a stored code (`blockedReason`) with a typed `holdDetail`; the exclusive-with, release-directive and user-presence causes are `resource-lock` with `holdDetail.cause`. Resource files may carry `minimum` (free memory and disk kept after a request's need) and `reclaimable`; admission and reclaim read them. `resources.sweep` also denies a request whose approval wait is over, reclaims an overdue silent session grant, raises an ignored `yield` notice and ends a leftover that is observed gone. Stored data is version 2 (`shared` became `read`; the migration also turns the free-text hold reasons of version 1 into the closed codes with a typed detail, and the pglite storage replaces an old value-list check by the current one, validated after the migration). A request with several resources is granted as a unit (grant-decisions.md R2). The process record of a lease (`attribute` with `processes`) is what reclaim evidence and the leftover of a release read; the activity of other leases' processes is not evidence (D6).

### 5.6 Dispatcher round (`tick`)

The order is the contract. Every step is idempotent (the same input twice → zero writes the second time).

1. Event consumption: read only the events after the cursor and decide only the related waits (no full scan).
2. Time decisions: look up with an index only the waits with `until <= now`, or unresolved waits of `kind ∈ {time, file}`.
3. Lease cleanup: `resources.sweep(now)`.
4. Run monitoring: through the `sessions` contract, check heartbeats and ends of `running` runs and apply results (V5 to V11, saga S2).
4.4. Tracker synchronization (M5): `tracker.sync` pulls the linked issues that are due and pushes the projections of changed tasks. It runs before reconciliation so that the table reads settled links and assignments. A failing or missing plugin never stops the round (fail-open): it only makes the links lag (4.10). It does not continue interrupted assignments; the S5 row of step 4.5 does.
4.5. Reconciliation: find cross-module inconsistencies with read contracts and send the saga steps again (4.14). It runs after step 4 so that it reads the run rows that step 4 just refreshed; otherwise a run that ended a moment ago would look like an inconsistency for one round.
4.6. Periodic jobs: for each `schedules` definition whose slot has come, create its task (a deterministic `commandId` `schedule:<key>:<slot>`, so a repeat or a restart creates nothing twice). The task is a `normal` lane task created by actor `dispatcher` with origin `local` in state `ready`, and `body.schedule` names the schedule. The `fast` lane belongs to the user, so a schedule cannot use it. A slot that is found late is run or skipped by `missedPolicy` (below).
5. Judgment batches: merge `judgment` waits by `wakeKey`, and reserve one judgment run if `judgmentMinGapMin` (default 10 minutes) has passed since the last judgment run, or if there is a user entry. If `judgmentDailyMax` is exceeded, defer to the next day. This is the rule of the wait site J3; the user sites J1 and J2 follow their own settings `judgment.minGapSec` (default 10 seconds) and `judgment.dailyMax` (default 200), and the attempts on one entry are limited by `judgment.maxAttempts` (default 3, content failures only) and `judgment.maxRunFailures` (default 6, started runs that failed), with the backoff `judgment.backoffBaseSec` and `judgment.backoffMaxSec` (core-extensions 4.17).
6. Candidate selection: from `tasks`, those with `state='ready'`, (`nextRunAt` null or `<= now`), satisfied `blockedBy`, and no live run (`reserved`, `launching`, `running`). This keeps the next round from picking up a task that is in the middle of S1. Sort `lane=fast` → `priority` → waiting time.
7. Concurrency: running count < the overall cap (setting, default 16), per-resource-key cap, machine load cap. A waiting task does not use a slot. A candidate that cannot start is left out of the slot count.
8. Reserve and start (saga S1): for each candidate `tokens.reserve` (independent per provider; the estimate is held as a reservation) → `resources.request` → `sessions.reserveRun` (`reserved`) → `sessions.start`. Each step uses a deterministic commandId. Starting is parallel but reserving is serial within a round, so two runs do not pass the same remaining budget together. `record` settles with the real usage and releases the reservation. A reservation that could not start is `release`d.
   - Scope of fail-open: a permit is given only when the account window **cannot be measured** (no observation, or a stale one with no reset time ahead), and a metric with `reasonCode=unmeasured` is emitted. If a measured value exists and exceeds the budget, it is refused. This scope does not use the fail-open of the previous system's `evaluate` and was set anew from the failure scenario (debt accumulation).

- Schedule definition: exactly one of `every` (a whole number and `s`, `m`, `h` or `d`) or `cron` (the standard five fields `minute hour day-of-month month day-of-week` with `*`, numbers, `a-b`, lists and `/step`; names such as `MON` are not supported; 7 means Sunday; when both day fields are restricted, a day matches if either does; read in the local time of the server; the fields are matched against the wall clock minute by minute, so on a daylight-saving change a repeated wall-clock time fires once (first occurrence) and a skipped one fires in the first minute after the change, as in Vixie cron; a day-of-month or day-of-week that starts with `*` such as `*/2` counts as restricted, unlike Vixie cron). The time is cut into slots (for `every`, `floor(now / every)`; for `cron`, the minute of the fire time). A slot is run once. The first run of an `every` schedule is on time by definition; the first run of a `cron` schedule fires only if a fire time is within the last 2 minutes. `missedPolicy` decides a slot that is found late (`every`: more than min(every / 2, 60 s); `cron`: more than 2 minutes): `skip` (default) records it as handled and runs nothing (trace `dispatcher.schedule.skipped`), `catchup-one` runs it once however many slots were missed. An invalid `cron` is reported once (`dispatcher.schedule.invalid`) and that schedule does not run.
- Round triggers: immediately when an event arrives (minimum interval 2 seconds) or a 30-second tick. Target round p95 ≤ 2 seconds.
- Supervision: if one round function exceeds the limit (60 seconds), only that round is discarded and the next round continues. A watchdog that kills processes defers while machine CPU is saturated.

## 6. Dependency packages (install from npm first)

| Use | Package | Reason | Alternative |
|---|---|---|---|
| Default storage | `@electric-sql/pglite` 0.6.1 | Embedded Postgres, async API, no server | — |
| Queries inside storage implementations | `kysely` 0.29.x | The core ships `PGliteDialect`, `SqliteDialect` and `PostgresDialect`. Switching backends is swapping the connection object. Built-in `Migrator` | Drizzle (its schema differs per dialect, which is worse for swapping) |
| Later backends | `better-sqlite3`, `pg` | Drivers of the official Kysely dialects | — |
| Schema validation and types | `zod` 4 | Types and runtime validation in one place, `z.toJSONSchema` generates the LLM result schema | `ajv` (when validating an external JSON Schema as it is) |
| Process execution | Node `child_process.spawn` + `cross-spawn` | Direct control of `windowsHide:true`, handles `.cmd` execution. The defaults of execa for Windows hiding and signal handling may conflict, so it is not used before measurement | `execa` 10 |
| Process list and liveness | `ps-list` 9 | Cross-platform list (pid, name, command line). Start time is supplemented by Windows CIM and `/proc` (own implementation, 20 lines) | `pidusage` |
| Process tree kill | `tree-kill` 1.2.2 | Pid-based tree kill. The last release was in 2022 and it is unmaintained. Measure on Windows in M2, and if it does not work use `taskkill /PID <pid> /T /F` directly | own implementation |
| File lock (data directory) | own (`open wx` + pid and bornAt, 4.1) | Releasing a stale lock by modification time risks PGlite corruption, so it is not used. `proper-lockfile` (last release 2022, time based) is not adopted | — |
| Secrets and personal-information gate | `gitleaks` | Existing tools first. A deny-list of strings is added as custom rules | `trufflehog` |
| HTTP server (optional `transport-http`) | `hono` 4 + `@hono/node-server` | Light, type friendly, web-standard API. Only when a web front end or a runner on another machine is used | `fastify` |
| CLI | `commander` | De facto standard | `citty` |
| Logging | `pino` | JSON logs, child loggers | — |
| id | `ulid` | Time-ordered, for event and command ids | `nanoid` |
| Time zones | `luxon` | IANA time zones, for display (storage is UTC ISO) | `date-fns-tz` |
| Retry | `p-retry` | Provider and HTTP retries (backoff, abort) | — |
| Concurrency | `p-queue` | Limits parallel starts | `p-limit` |
| Atomic file writes | `write-file-atomic` | Result and settings files | — |
| Boundary check | `dependency-cruiser` | CI enforcement of package import rules | `eslint-plugin-boundaries` |
| Versioning and release | `@changesets/cli` | Per-package versions and change logs | — |
| Build and test | `tsup`, `vitest` | Simple bundling, TS tests | `tsc`, `node:test` |

### 6.1 Dependencies per package

| Package | Runtime dependencies | Reason |
|---|---|---|
| `contracts` | `zod`, `ulid`, `luxon` | interface schemas, sortable ids, time-zone display |
| `storage-pglite` | `@electric-sql/pglite`, `kysely` | default storage, dialect-independent queries and migrations. The lock is own implementation (pid and bornAt) |
| `storage-remote` | none (Node built-in `fetch`) | the built-in is enough for a read-only HTTP client |
| `ledger` | `zod` | collection schemas and transition input validation |
| `dispatcher` | `p-queue` | limiting parallel starts. Cron is read by the dispatcher itself (below), so no cron library is needed |
| `sessions` | `cross-spawn`, `ps-list`, `tree-kill`, `zod`, `write-file-atomic` | hidden and detached spawn and `.cmd` handling, liveness checks and run-id command-line search, pid-tree kill, result validation, receipt and result files |
| `provider-*` | none | command assembly and parsers are pure functions |
| `resources` | none | lease arithmetic is pure functions + Storage |
| `tokens` | none | bucket and window arithmetic is pure functions + Storage |
| `notify` | `p-retry` | channel send retries |
| `trace` | none | append-only recording and queries are Storage, export uses Node built-in `zlib` |
| `health` | none | pure computation (percentiles are own implementation) |
| `tracker` | none | the link table and cursors are Storage, retry backoff is `nextAttemptAt` of `contracts` |
| `tracker-jira` | none | the Jira REST API is enough with Node built-in `fetch` |
| `channel-webhook` | none | Node built-in `fetch` |
| `hookd` | none | local sockets and named pipes use Node built-in `net` |
| `hook-client` | none | zero dependencies to cut start cost. Whether it is a single executable is measured in M5 |
| `resource-process` | `ps-list` | process name and command-line match |
| `apps/server` | `pino`, `write-file-atomic` | logs, backup files. HTTP dependencies only in the `transport-http` plugin |
| `apps/cli` | `commander` | subcommands and argument validation |
| `apps/web` | An optional front end. The host that turned on the `http` transport serves it as static files. The framework is decided in M8 (candidate: dependency-free server-rendered HTML + `htmx`) | keep it small |
| development | `typescript`, `tsup`, `vitest`, `dependency-cruiser`, `@changesets/cli`, `gitleaks` (CI binary) | build, test, boundary check, release, public gate |

- The version and license of `croner` have not been looked up (confirm in M0).
- The versions come from an npm registry lookup. `write-file-atomic`, `dependency-cruiser` and `gitleaks` are known only by name and were not looked up (confirm version and license in M0).
- Code is copied only for files judged "reuse" in section 7. The provenance note in the public repository is generalized to the level of "cleaned up and brought over from an earlier private project". No private paths, ticket numbers or commits are written in public files. The correspondence table between public files and original files lives in the private adapter. The public gate (1.5) also scans the prohibited strings in header comments.

## 7. Code reuse policy

Criteria: mostly pure functions, no database, global state or hard-coded paths (or they can be removed), and tests exist. The common cleanup is removing localized wording, ticket-number comments, state and configuration path constants, and instruction-specific wording.

Boundary (NOD 11, provisional rule): pure utilities may be reused, and decision policy is not brought over. If this boundary is set differently by an open question (Q3), the rows marked "policy excluded" change.

| Utility area | Target package | What to bring | Cleanup needed | Judgment |
|---|---|---|---|---|
| provider output parsers and argument assembly (Claude JSON, Codex JSONL), child environment cleanup, process birth-time lookup, pid-tree kill, pid liveness | `sessions`, `provider-claude`, `provider-codex` | the parsers, argument assembly, environment filtering, process lookup, tree kill | split per provider. Replace hard-coded executable paths with settings or PATH lookup. Remove model-ban policy, editor-MCP and terminal-handle terminology | reuse (decomposed) |
| process liveness verdict (pid + start time + host → alive, exited, unknown), birth time, command arguments | `sessions` | the verdict function | remove the dependency on a session ledger and heartbeat ledger writes. Add a non-Windows implementation | reuse (partial) |
| pid-file lock (`acquire`, `isStale`, `takeOver`) | `storage-pglite` (data-directory lock) | the three functions | inject bornAt comparison instead of PID-reuse guessing. Remove the time-based release branch (4.1) | reuse |
| agent limit-message detection (regular expressions) | `provider-*` | the `detect` regular expressions | remove localized wording, write new tests | reuse |
| API error extraction (429, 5xx, retry time) | `provider-*` | about 20 lines | the rest is not used | excerpt |
| API-error resume pattern | `provider-claude` | one `ERROR_RE` line | exclude screen scraping and persona regular expressions | excerpt |
| token bucket pacing, cost computation, calibration | `tokens` | `pace`, `costUsd`, `calibrate` | move file I/O to Storage, remove fixed-time-zone assumptions, inject the price table. The permit decision with its fail-open (`evaluate`) is decision policy and is not brought over. The decision here is newly defined in 5.6 step 8 (reservation + fail-open only when unmeasurable) | reuse (utilities only, policy excluded) |
| usage extraction from transcripts (separate 5-minute and 1-hour cache, max per message id) | `tokens` | `fromEntry`, `sum` | move the price table to a data file, delete screen rendering | reuse (partial) |
| 10-minute bucket aggregation of usage | `tokens` | `claudeRows`, `codexRows` | remove hard-coded folder names, write new tests | reuse |
| incremental transcript scanning (byte prefilter, offset strategy, attributing sub-agents to parents) | `tokens` | `eventOf`, the incremental offset strategy | remove database, session-label and state-file code | reuse (partial) |
| incremental line-boundary reading | `sessions` | `feedLine` | turn module-global caches into instances | reuse (partial) |
| last-turn context size measurement by reading only the tail of a transcript | `sessions` | the tail reader | remove settings files and environment variables | reuse (partial) |
| load average counters | `resources` | `counters`, `busy`, `readLoad` | pass the state-file path as an argument | reuse |
| alert throttling | `contracts` | `decide` (re-alert interval) | remove file I/O, make defaults options | reuse |
| secret redaction patterns | `contracts` | the `redact` pattern table | make the masking text an option | reuse |
| wait contract and wait expiry of an earlier design | `ledger` | none (code). The list of required fields per kind is read only as input for scenarios. Cycle detection of the dependency graph | validation is replaced by zod schemas (5.1 and 5.2). Spreading of extensions is decision policy, and this design does not spread (5.2). Parsing ticket numbers out of sentences does not apply here (`blockedBy` is the source of truth). The extension cap is decision policy and is not brought over (newly derived in 5.2) | ideas only (policy excluded); only cycle detection is reused |
| fake agent CLI for tests (`SLEEP`, `EXIT`, no-session-id modes) | `sessions` tests | the fake CLI | rename environment variables, add a Gemini-shaped mode | reuse |
| quota pace formula | `tokens` | the `paceOf` formula | remove coupling to proxies and remote collection | ideas only |
| plan and apply separation, event folding, marker watching, tier to provider column, recurring reservations, incremental summing, two-stage decisions | each | the ideas | coupling is large, so no code is brought | ideas only |

- Large pieces that are not reused: the earlier dispatcher and state modules, session resume modules, registries, direct-SQLite database access, terminal-multiplexer control, parked-session and auto-start helpers, and wait-condition modules. Reason: several responsibilities were mixed in one file, and they were tied to direct SQLite access, localized sentence-based decisions and a terminal screen model.
- Things that do not exist yet (write anew): a Gemini parser, the lease module, a shared retry utility (→ `p-retry`), a hidden spawn helper (5 lines), atomic writes (→ `write-file-atomic`), time-zone utilities (→ `luxon`).

## 8. Acceptance scenarios and exception-handling design

- Failure scenarios from earlier operation are generalized into "problem" and "acceptance scenario" statements. For each, the design has a mechanism that prevents it, and the scenario is part of the success definition of a milestone ([roadmap.md](roadmap.md)). No decision policy of the previous system was adopted (NOD 11).
- Tests run deterministically with `storage-memory`, a fake clock and a fake provider CLI.
- Token and account category (M3): (1) a full account window is never reserved against, and several reservations in one round never pass the remaining budget; (2) a measurement that is missing, or stale with no reset time ahead, or past its reset never blocks work (fail-open only for what cannot be measured); a stale value whose reset time is still ahead counts as a lower bound, and a failing usage reader never stops a run; (3) a refused reservation is decided again when the budget changes, so a task is not locked out by an old refusal; (4) the same measurement from a reader and from a person is one fact: the newest wins and an older one never overwrites it; (5) a model permission whose period has passed is refused before the run and after it; (6) the tokens of a finished run count against the window until the next measurement contains them. Tests: `packages/core/tokens/test` (the decision table, one row per case) and `usage-slot.test.ts`.

## 9. Sessions (short-lived runs) and the assistant role

- Next step (after V7): a new session. The previous session id is not used.
- Retry of the same step (V10, `reason=api`): resume if a session id exists, it is the same machine, and the last-turn context is below the cap (setting, default 60k). Otherwise a new session.
- Long work (builds and so on): the session produces `wait kind=file|external` and ends. When the completion signal arrives, it continues as a new step. A session is not kept alive to poll.
- Background processes never open a console window (`windowsHide:true`; the combination with detached execution is measured in M2, 5.4). Termination is by pid only.
- The run result's source input is the output and exit files that the watcher wrapper leaves in the run folder. Results do not disappear when the server restarts (5.4).
- The core has only one built-in persona, `kimbiseo`, and the core judgment sites call only it. Additional roles such as a conversation assistant or a supervisor are decided by packs (4.17, packs.md).
- The assistant is not a resident conversation session. One user chat entry = one event. An entry about a task goes into that task's `thread`, and an entry without a task goes into `inbox`. Buttons and structured commands make transitions directly by code. Only entries that need interpretation call a `judgment` run, and a judgment run requests only the actions of the 4.3 judgment run result schema. Conversation continuity is carried by the thread and inbox (the ledger).
- Running on other machines (M7): the pid and bornAt liveness decision works only locally. So each machine has a remote runner (`apps/runner`). The runner receives run assignments through module contracts (`http` transport), starts them with local `sessions`, and reports the receipt, heartbeat and result through the same contracts. The server knows from `runs.host` which runner is responsible for the liveness decision. If the connection between a runner and the server drops, runs on that machine stay `unknown` (undecidable) and nothing is asserted.

## 10. Fast track

### 10.1 Definition

- A task that the user explicitly marks "do it now". Only `lane=fast` and `actor=user` create it (V1).
- It is at the very front of candidate sorting, with no per-round count limit. It takes a slot first within the concurrency cap, and at the cap it blocks new starts of ordinary tasks (running ones stay).
- First record: if there is no thread entry within 2 minutes of the start, the dispatcher writes the cause (`not-started`, `launch-failed`, `silent`) from the `runs` state into the thread.

### 10.2 First flow

```mermaid
sequenceDiagram
  participant U as user
  participant C as kim / apps/web
  participant S as apps/server
  participant L as ledger
  participant D as dispatcher
  participant T as tokens
  participant R as sessions+provider
  U->>C: fast-track request (kim, optionally a web button)
  C->>S: create(lane=fast, actor=user). The id is issued by KimBiseo
  S->>L: V1 → ready
  L-->>D: event
  D->>T: reserve(provider, tier, estimate)
  T-->>D: allow(account, reservationId)
  D->>R: start(profile, packet, schema)
  R-->>D: receipt → V4 running
  R-->>D: result JSON (outcome=result)
  D->>L: V5 → running + result_review question (owner user)
  D->>T: record(usage)
  U->>C: approve
  C->>S: answer → done
```

- Judgment run (assistant LLM) turns in this flow: 0.
- Work that comes from a tracker enters as `lane=normal` (4.10). A fast-track task is created by the user from `kim` (or the optional web front end).

## 11. Coexistence with another task ledger

- Two ledgers stay separate for good (NOD 10). An existing system keeps running, and KimBiseo has its own ledger and its own task ids. Tasks of the other ledger are not moved into the KimBiseo ledger. There is no move, freeze, tombstone or reverse mapping.
- Work enters KimBiseo in three ways: (1) tasks created directly in `kim` (or the optional web front end), (2) an issue of another ledger that the user hands over in KimBiseo chat (a chat assignment through a private tracker plugin, 4.10: the link is made on the spot and no other issues come in), and (3) Jira issues (`tracker-jira` chat assignment, M9).
- The two sides never run the same work:
  - KimBiseo side: if the link is cut, that task is set to `held` (4.10).
  - The other system's side: its dispatcher, auto start, resume, wait-expiry and other resume paths exclude issues that carry a link mark from assignment candidates. The mark is written by the chat assignment before the task is created (4.10). It has the same shape as the rule that systems already use not to auto-assign Jira-linked issues. The structural changes that go into the other system are three: this filter, a filter that keeps entries written by the tracker plugin from waking that system's inbox or being forwarded (feedback-loop prevention), and a conditional mark-write command (write the mark only when no live or reserved session exists for that issue, and make that system's session start paths check the mark in the same database transaction). A precondition test in M5 checks all such paths, including "paths that start a session before the item is written".
  - Assignment condition: connect only if the issue has zero live or stopped sessions in the other system and its state is `ready` or `backlog`. Otherwise the reason is answered in chat. An issue that is waiting in the other system is handed over after that system resolves the wait and it becomes `ready`. So no conversion of waits is needed.
  - Verification: "zero double executions" (a live session of the other system and a KimBiseo run at the same time on the same link) is emitted as a daily metric and is part of the M5 and M6 success definitions.
- What shows on the other system's side: the tracker plugin projects the KimBiseo execution state into that system's state (`mapState`) and sends the summary, deliverable links and questions as comments in that system's thread. That system's screen stays as it is, with a link to the KimBiseo task added. There is no screen merging.
- Write path into the other system: the tracker plugin calls only the write commands of that system's core (state transitions, comments). It does not open that system's database directly (this avoids multi-writer problems).
- Precedence: KimBiseo `blockedBy` is only between KimBiseo tasks (I9). Precedence relations between external issues are not imported in the minimal version (4.10 stages). So a `blockedBy` that crosses ledgers cannot occur by construction.
- Rollback: turning off chat assignment in the adapter settings stops new issues from being linked (chat answers with the refusal reason). A task that has already come over either runs to the end in KimBiseo, or goes back to the other system by `/release` in chat, which removes the mark (the KimBiseo side becomes `held`). Since no data was moved, no rollback tool is needed.
- Shared resources: machines and LLM accounts are used by both systems.
  - Machines: lease authority for each machine stays with one system. A lease request from the other system for a machine that has moved to KimBiseo is passed by the adapter as a KimBiseo lease request (`holder` = the reference to the other system's issue) ([roadmap.md](roadmap.md)).
  - Accounts: both deciders read the same external observation (account usage). KimBiseo reserves only while the projected window use stays at or below the account setting `ceilingPct` (default 100; a lower value leaves a share of the window to the other decider, 4.15.16). When the two systems run side by side, the adapter's migration settings must set `ceilingPct` for every shared account (for example 50), and the adapter refuses to start when the value is missing.
- For flows such as fast track, run and resume, waits, resources and grants, tokens and budgets, mailbox and notification, web and chat, and reports and roadmap, the preconditions, conversion, link scope, rollback and verification are decided per flow in the adapter's migration plan.

## 12. Roadmap

- Milestones M0 to M9, parallel groups, estimates, and token goals and the measurement plan are in [roadmap.md](roadmap.md).

## 13. Risks

| Risk | Mitigation |
|---|---|
| PGlite is Alpha (0.6.1), no data-directory lock in Node (issue #1106), no Windows support documentation, benchmarks not confirmed | M0 sets Windows measurement, the exclusive lock and backup restore as the success definition. Because Storage contract tests exist, on failure switch to `storage-sqlite` (no package code change) |
| PGlite is one connection, so one server process is the bottleneck | short transactions (a cap metric), read screens use short queries without caching in the same process. If it overflows, use a server Postgres implementation |
| Two ledgers in parallel for good | the same work runs on one side only (the other system's assignment-exclusion filter, `held` on a cut link, the double-execution metric), per-field source of truth (4.10), each side keeps its own screen |
| Synchronization feedback and ping-pong | skip `actor=tracker:<id>`, echo hashes, an alert and `conflict` after the overwrite cap (4.10) |
| Tracker or plugin failure | fail-open: work continues and only synchronization lags, `tracker.sync_lag` alert (4.10) |
| Two systems use the same machines and account budget | one lease authority per machine, the account setting `ceilingPct`, which the adapter migration settings must state for every shared account (section 11) |
| Information leaks from the public repository | start private, CI scans for prohibited strings and secrets (history included), the owner confirms going public |
| A provider that does not guarantee structured output (`provider-gemini` among the defaults) | capability `validated` → core validation + one re-request, failure is `invalid` → the retry rule |
| Subscription authentication shrinks the start context less | M2 measurement. `--bare` needs an API key and turns off hook safety devices (4.2). Open question Q2 |
| Context shrinking deletes safety devices | per-profile `guards` declaration, combinations that turn them off are refused at command assembly, post-run comparison with the model actually used (4.2) |
| Over-design of a second system | the package and collection lists are fixed. A new collection comes only by revising this document |
| Start latency of short-lived runs | measure fast-track p50 ≤ 30 seconds as the M5 success definition |
| One server is a single point of failure for all writes | hidden scheduled-task supervision and automatic restart, detached runs, result files and reattachment (5.4), the CLI local retry queue (4.1) |
| Running on other machines | the remote runner `apps/runner` (section 9). Until M7, runs on the main PC only |
| Console windows from detached runs on Windows | M2 measurement. If it does not work, a hidden wrapper (5.4) |
| Many observation events grow Storage | retention period and export (4.4), row-count metric per collection |
| Guards drop while the hook daemon is down | guard hooks decide with local cached rules, and if there is no cache only built-in irreversible patterns are blocked and the rest is ended afterward as `policy` (4.5) |
| A flapping health score causes alert fatigue | minimum samples, two consecutive confirmations when going up, threshold settings, calibration reports in M10 (4.9) |
| Nobody carries out a release directive | acknowledgment and completion deadlines, a user question after the deadline, the system never terminates user-protected resources (4.6) |

## Decisions and open questions

- Repository name and npm scope: decided. KimBiseo, `@kimbiseo`, CLI `kim`. Checking name collisions is the first task of M0.
- License: Apache-2.0 (decided; the repository carries the Apache-2.0 LICENSE file).
- How work enters from another ledger: decided. The user hands it over directly while chatting with KimBiseo. There are no attribute-tag rules, and the link is created at the moment of handing over (chat assignment, 4.10 and section 11).
- Q2. **How should authentication and safety devices of short-lived runs work?** Keeping a subscription login shrinks the start context less. Using `--bare` + an API key costs separately and turns off hook-based safety devices (for example a version-control submission guard). Decide together whether to keep safety devices in hooks or move them to the core policy layer (4.2, NOD 14).
- Q3. **What is the scope of "do not use solutions of the previous system"?** The document currently follows a provisional rule (pure utilities are reused, decision policy is derived anew, NOD 11). Depending on the answer, the "policy excluded" rows in section 7 change.

## Estimates and remaining confirmations

- Estimate: the number of sessions per milestone. It is calibrated with the actual session count of M0.
- Unconfirmed: PGlite behavior and performance on Windows, the relation between `--setting-sources`, `--system-prompt-file` and CLAUDE.md loading, `tree-kill` on Windows, the combination of detached execution and a hidden window on Windows, and the versions and licenses of `write-file-atomic`, `dependency-cruiser` and `gitleaks`. All are confirmed in M0 and M2.
- Confirmed: Gemini `-o json` has no session id, and it is only in the `init` event of `stream-json`.
