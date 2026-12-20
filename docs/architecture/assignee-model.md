# Assignees: who performs a task is one general relation, not a mode

Status: design proposal for task #1964, replacing the "two modes" reading of dual-execution.md. The owner rejected the two-mode idea (2026-12-12, relayed by the lead): the only difference is who performs the task; it may be a person, a local LLM, KimBiseo, or several people; it is not "two kinds" either; design it generally. Revised 2026-12-13 after an independent review (decision of the coordinator, following the reviewer: **one actor per run**; several people are several assignees, any of whom may claim). Unit 1 of section 4 (contracts and the ledger: the actor module, A1, I14, ledger schema 14) is built. Unit 2 is built in part: the start rule A2d (`autonomousOf` in `servedActors`, skip reasons `assignee-elsewhere` and `assignee-not-served`, a pin selects its profile), the claim and handover gate A2 (`autonomous-task`, `not-assignee`, owner may claim a review), the worker kind `llm` with `claim --as llm:<label>` and the owner proxy limited to person and owner runs. Unit 3 is built in part: `kim task assign <task> <actors...|inherit>` (through `dispatcher.setAssignees`, which refuses while any run of the task is live, like `setExecutor`) and the effective `assignees` of every row of the queue answer. A5 `handback --to <actors|inherit|kim>` is built (12-20): the set rides on the end of the run (the end result carries `assignTo`, and the ledger's V7 step sets `assignees` with the end, so no other claim can come between the two and a retry of the same command id resumes from the end receipt, `handback:<runId>:<commandId>:end`; another request on the same run cannot resume it), **for the owner or a coordinator only** (the check is made by the handler on the caller's actor; a claimer session cannot set the next assignees; this narrows the row of section 2), refused together with `--to kim` (`to-conflict`) or a wait. R1 is built (12-20): the author is the actor reference of the run named by the review step (`actorOfRun`: `session:<guid>`, `llm:<label>`, `person:<name>`, `person:owner`), so the same `llm` driven by another session cannot review its own result; the flag `noEligibleReviewer` is derived on every read of the dispatcher queue (the only asked actor is the owner and the owner wrote the result) and shown in the report's next section. The author is still read from the review step's `authorRunId`, which the ledger writes from the run that ended with the result. `actorOfRun` and `runMatchesBy` (contracts) are the one reading of a run's actor: `kim ls --by` and `kim sessions --by` take `kim`, `elsewhere`, `<kind>:*` or one actor, and the text listings print the actor reference (built 12-20). The status answer of the dispatcher has no `executor` field (only the queue has, and it carries `assignees`), so nothing there needs replacing. The report rows (running now, held leases) carry `worker.actor` (`actorOfRun`) and the CLI text and the report page print that reference instead of the worker kind and id (built 12-20). Nothing is left of unit 3 except what the decision below closes. Decision (12-20, team lead): there is no handover to an `llm` actor; `release --to llm:<label>` sets the assignee and then the session that drives that model claims with `claim --as llm:<label>` (a session claims for itself; the driving session is the caller of that claim). The schema numbers of this document were 10 and 11 when it was written and are 14 and 15 after the ledger moved on. Where it differs from dual-execution.md sections 3, 4 and 13, **this document wins**; the rest of that document (leases, usage, grants, identity, failure cases) stays as the base.

What of dual-execution.md is already on main: section 3.1 and 3.2 (the executor field, unit 1, live), and units 2 to 5 of section 13.7 (workers on the run, the sagas, the CLI and screens, usage and grants). Stage 5 is on main and waits for the next deploy. This design changes only the task-side field and names the run-side derivation; it does not rebuild any of those units.

## Executive Summary

- Goal: one relation, "the assignees of a task", for every kind of performer. KimBiseo's dispatcher is one actor among others and has no special field or state. It has one start rule.
- Change: (1) `tasks.executor` (`kim` or `external`) and `ProjectSettings.executor` become `assignees`, a set of **actor references** (`kind:id`, plus the class form `kind:*` for non-autonomous kinds); (2) the run side needs **no new storage**: the actor of a run is derived from columns the run already has (section 1.3); it gains the kind `llm` as one value; (3) the dispatcher starts a run **only when the effective assignee set is exactly one autonomous actor that this dispatcher serves**; every other actor claims, submits and hands back through the existing events; (4) the kinds of actor are a small table (autonomous, lease, proxy, proof), not an enum repeated in each module.
- Scope: `contracts` (actor reference, kind table, `workerOf` generalised to print an actor reference, `autonomousOf`), `ledger` (one field, one event replaces V25; I14), `dispatcher` (the start guard, `handover` and `release` forms), `cli` (`kim task assign`, `claim --as`, `release`), and a migration of one ledger table and the project settings. The run tables are not migrated.
- The gap named here for unit 1 (a pin to an unserved profile was started with the `auto` choice) is closed by unit 2: the start rule refuses it `assignee-not-served`. `kim task assign` sets a pin.
- Cost: about 3.5 working days in three review units (section 4), after the units of #1972 that are in flight. No new state, no new run kind, no new run column.
- Risks: a set instead of an enum needs every comparison of `executor` found and replaced (section 3.3 lists them all); review steps need an explicit rule so a single assignee cannot deadlock them (section 2, R1).

## Non-Obvious Decisions

1. **The assignee is data, not a mode.** An enum on the task says how KimBiseo should behave; a set of actors says who is asked to do it. Adding "a local LLM" or "two people" to an enum means a code change in every module that compares it; adding an actor is a value. The only comparison left in code is "is the assignee set one autonomous actor that this dispatcher serves".
2. **Two facts, two places, no copy, and no stored copy of what can be derived.** `tasks.assignees` says who is asked (a preference that may be null and inherited). The live run says who is doing it; its actor is **derived** from the run's own columns, never stored a second time (section 1.3). `running` is still "a live run holds the task" (core NOD 28).
3. **One actor per run.** Several people on a task are several assignees; whoever of them claims opens the run, and when that actor releases, another may claim. This keeps every run rule (lease, lapse, submit, opener, self-review) a single-actor rule, as built.
4. **The autonomous actor is exclusive.** The dispatcher starts runs by itself, so an assignee set that contains an autonomous actor contains only that actor (I14), and a class form is refused on an autonomous kind. This removes the race between a worker and a person on one task.
5. **A KimBiseo-run LLM is `kimbiseo:auto` or `kimbiseo:<profile>`.** `kimbiseo:auto` means the dispatcher picks the profile exactly as it does today (by tier and project, the `worker-large@<project>` rule); no profile name is frozen into the ledger. `kimbiseo:<profile>` is an explicit pin to a configured profile (the value a run keeps in `runs.profile`): a pin overrides the choice, while `auto` keeps today's `tierProfile@project` choice in the dispatcher (`dispatcher/src/index.ts:574`) unchanged. Both are one autonomous actor, so the start rule is the same. `kimbiseo:*` is not needed and is refused.
6. **A class assignee is allowed for non-autonomous kinds (`session:*`).** The old value `external` meant "any session or person may claim"; it is kept as the set `session:*, llm:*, person:*`.
7. **The principal string stays the proof; the actor is the label.** `claimedBy` keeps its name and meaning (the exact principal string that may renew and submit; V31 and `sessions.touch` read it). A `declared:` principal is never treated as the proven `session:` principal of the same guid: acting needs the exact string.
8. **Migration is one table and one setting; the old value moves, it is not copied.** After the migration `tasks.executor` is null and `settings.executor` is gone; a task's `executor` is a derived read (`cacheOf`) for the readers that unit 3 has not moved yet.

## 1. Schema

### 1.1 Actor reference (contracts)

`ActorRef` is a string `<kind>:<id>`; a class reference is `<kind>:*`.

| Part | Rule |
|---|---|
| `kind` | `^[a-z][a-z0-9-]{0,15}$`; must be a key of the kind table (a new kind is one table row) |
| `id` | `^\S{1,64}$`, split at the first colon, so the id of a person may be in any script (today's pattern for a person id); the single character `*` alone is the class form and is reserved |
| Equality | exact string; `k:*` matches every `k:<id>` |

`ACTOR_KINDS` in `contracts` (data, one row per kind):

| kind | Meaning | `autonomous` | `lease` | `proxy` | `proof` (who may act for a run of this kind, `principalsOf`) |
|---|---|---|---|---|---|
| `kimbiseo` | KimBiseo's own worker: id `auto` (the dispatcher chooses the profile as it does today) or a profile name from the configuration (an explicit pin) | yes | no (run supervision applies) | no | no external principal: only the dispatcher module opens, ends and applies it |
| `session` | a local agent session (Claude Code, Codex, any terminal agent) | no | yes (default 3600 s) | no | exactly the run's `claimedBy`, the principal string (`session:<guid>` proven by a credential, or `declared:<guid>` declared); the id of the actor is that guid. The two forms are different principals: a run opened as `declared:<g>` is not acted on as `session:<g>` |
| `llm` | a local model run by the owner outside KimBiseo's providers (the id is a label of the model) | no | yes (renewed by calls of the driving session) | no | exactly the run's `claimedBy`, which is the principal of the **calling session** that drives the model; the actor id is the label given with `--as llm:<label>` |
| `person` | a named person; the owner is `person:owner` | no | no (a `due` time instead) | yes, for `user` only (the owner's principal), as built (`dispatcher/src/index.ts`, `mayAct`) | the principal `user`, through `proxy`; no credential of its own |

- `autonomous`: a run of this kind starts without a call from the actor. Only `kimbiseo`.
- `lease`: the run is kept alive by calls of its principal and lapses when they stop (dual-execution.md 13.4).
- `proxy`: the principal class that may open, renew, submit and hand back for an actor that has no credential. It stays `user` only; a coordinator does not gain it. The coordinator decided a person gets no credential now (section 5); the table allows a later change (the `proof` of `person` becomes a `session:<guid>` principal).
- `kimbiseo` ids: `servedActors(config)` returns `kimbiseo:auto` and `kimbiseo:<p>` for every configured profile. The run's `profile` column is what the dispatcher actually chose; for `auto` it is the chosen profile, for a pin it is the pinned one.

### 1.2 `tasks.assignees` (ledger)

| Field | Type | Range | Canonical place |
|---|---|---|---|
| `assignees` | JSON array of `ActorRef`, nullable | 1 to 8 distinct entries; null means "inherit" | `tasks` row, written only by A1 |

- The **effective** set is derived by `effectiveAssignees(task, project)`: the task's value, else `project.settings.assignees`, else `[kimbiseo:auto]`. Never stored. `TaskView.assignees` is the raw value (null when inherited).
- `ProjectSettings.assignees`: the same type, optional. It replaces `ProjectSettings.executor`.
- **I14** (checked in the ledger transaction with I1 to I13, and by `putProject` for the project value): a set that contains an `autonomous` actor contains exactly that one entry and no class form of any kind (`autonomous-exclusive`); the class form `kind:*` is refused for an `autonomous` kind (`class-on-autonomous`); every entry has a known kind (`unknown-actor-kind`); an empty array is refused (use null).
- The cap of 8: the set is read every round for every ready task, printed on cards, and written to the thread. Eight covers a team of five named people plus the three classes of the migrated `external` set; more people than that is a class, not a list. The cap is a constant in `contracts`.
- `autonomousOf(task, project): ActorRef | null` returns the single autonomous actor when the effective set is that, else null. It is the only predicate readers need ("is this KimBiseo's task or someone else's"); there is no `executorOf`. A task is "elsewhere" when it returns null.

### 1.3 The actor of a run is derived (sessions, contracts)

No column is added to `runs`. `actorOf(run)` is a pure function of columns the run already has:

| Run | `actorOf(run)` |
|---|---|
| kind `work` or `judgment` | `kimbiseo:<run.profile>` (the profile the dispatcher chose; the assignee that caused it, `auto` or a pin, is on the task, not on the run) |
| kind `external`, `workerKind` null or `session` | `session:<guid>`, the guid taken from `claimedBy` (a `session:` or `declared:` principal) |
| kind `external`, `workerKind` `llm` | `llm:<workerId label>` (`workerId` is stored, as for `person`) |
| kind `external`, `workerKind` `person` | `workerId` as stored: it already carries the prefix (`person:<name>`), so `actorOf` returns it as is and never adds the prefix twice |
| kind `external`, `workerKind` `owner` | `person:owner` (legacy rows, whose `workerId` is `owner`; new owner runs store `workerKind` `person` and `workerId` `person:owner`) |

- `workerKind` gains one value, `llm` (a value in the schema and in `RunView`, no data migration). `workerId` stays null for `session` and is stored for `person` and `llm`.
- `claimedBy` is not renamed. It is the principal that opened the run and is the only principal that may renew and submit (rule P below); V31 reads it from the run-start evidence under the same key `claimedBy`, which stays as written.
- `workerOf(run)` in contracts is generalised to return `actorOf(run)`; the screens print it. No evidence, no artifact and no wait stores an actor reference of a run for display; a stored actor reference is an assignee, or the `workerId` of a person or `llm` run as built; the author of a result is derived from the artifact's `runId` (R1).

Rule P (`mayActFor(principal, run)`, one function): the principal string equals `run.claimedBy`; or the principal is `user` and the run's actor kind has `proxy`. Nothing else. A coordinator cannot act for a run another principal opened (unchanged).

## 2. Transitions

"Who" is a class as in dual-execution.md section 4: `code`, `actor` (a principal that is the claimer, or the proxy of a person), `owner` (the user or a coordinator, `isOwnerActor`, where the built rule says so), `judgment`. Every condition is decidable from stored data. The rows below replace V25/X1, X2/X2d (their eligibility test), X11 and X12 (their shape); every other row is unchanged and restated at the end of this section.

| Row | Task state | Run | When | Who | Conditions (all in code) | Result |
|---|---|---|---|---|---|---|
| A1 `assign` (absolute set like V24; `rev` not raised; event `task.assignees.changed`) | any but `running` | none | `kim task assign <id> <actor>... \| inherit` (through `dispatcher.setAssignees`, which refuses while any run is live) | owner (`isOwnerActor`, as V25 today) | task is not `running` (`running-task`); no live run of any kind (`task-has-live-run`, rechecked after the event as X1 does); the set satisfies I14 | `tasks.assignees` set |
| A2 `claim` (dispatcher saga `dispatcher.claim`; ledger step V4) | `ready` -> `running` | new `external` run | `kim claim <id> [--as <person:...>\|<llm:...>]` | the principal of the claiming actor | task `ready`; no live run; the claiming actor is in `effectiveAssignees` or matches a class entry (`not-assignee`); the effective set is not one autonomous actor (`autonomous-task`: use A1 first); `--as person:<name>` needs the `user` principal (rule P), `--as llm:<label>` is made by the driving session whose principal becomes `claimedBy`; the review rule R1 when the next step is a review; the V4 evidence is `{ runId, claimedBy }` as built | run opened with the actor's lease rules; V4 as today |
| A2d `start` (the dispatcher saga `startOne`, guard changed only) | `ready` -> `running` | `work` or `judgment` run, `profile` = the actor's id | the dispatcher round | code | **`autonomousOf(task, project)` is an actor in `servedActors(config)`**; for `kimbiseo:auto` the profile is chosen by the existing tier and project rule, for `kimbiseo:<p>` it is `p` and a profile the configuration no longer has is `assignee-not-served` (else the candidate is skipped with reason `assignee-not-served`; a task with a person or class set is `assignee-elsewhere`); every other start condition as today | as today |
| A5 `release` | `running` -> `ready` (V7) | `ended`, outcome `next` | `kim release <id> [--to <actor>... \| --to inherit] [--note <text>]` (aliases `kim unclaim`, and `kim handback [--to kim]` as `--to kimbiseo:auto`) | rule P; with `--to`, the owner or a coordinator (built that way: the ledger refuses `set-assignees` to a session) | as X5 (V7 ends the run, `nextStep` = the note). With `--to`, the given set is applied by the same V7 step that ends the run (one ledger transition, no second step), so a crash cannot leave the task `ready` with the old set and a claim cannot come in between. The old and new sets go in the thread entry | the task is `ready` with the given set. **A ready gap exists here**: any assignee may claim before the intended one. Use A5h when the person must get the task |
| A5h `handover` (built X12, kept) | `running` -> `ready` -> `running` | old run ended (`next`), new `external` run opened for the target | `kim handover <id> --to <actor>` | rule P on the old run, or the owner for any run | the target is a `person` or an `llm` actor (a session claims for itself; handing to a session is A5 then that session's A2) and is in the effective set or matches a class entry (`not-assignee`); both steps are checked before the first one; steps keyed as built (`handover:<actor>:<commandId>:end`, `claim:<actor>:handover:<commandId>`); no ready gap; the dispatcher skips the task between the steps because the effective set is not autonomous | new run for the target; `nextStep` text as built |
| R1 review claim rule (scope: **A2 and A5h claims only**; a review the dispatcher itself starts, A2d, is unchanged: `isOwnReview` is false for non-external runs, `dispatcher/src/index.ts:1138`; A5h checks R1 as the built handover does at line 1405) | `ready`, next step `review` | none | a claim (A2) of a review step | code | **the author** of the reviewed result is `actorOf(run)` of the run named by the artifact's `runId` (the result artifact already carries the run that wrote it, so nothing new is stored and no copy can disagree). A review claim is refused `self-review` when the claiming actor equals that author; the check is made by the dispatcher saga, which reads both the artifact and the run, as `isOwnReview` does today. **Who may claim a review step**: any actor eligible under A2, **plus** `person:owner` through the `user` principal, minus the authors. When no actor is left (the only assignee wrote the result and the owner is also the author, or the set is one autonomous author), the task stays `ready` with the derived flag `no-eligible-reviewer` on the board and in reports; the owner clears it with A1 (adds an assignee). It is a visible state of the data, never a deadlock | as X2; the review artifact is registered as built |

Rows kept from dual-execution.md, restated for single-actor runs (no change of meaning):

- **X3 renew (one lease rule).** The lease of a claim is one value, `heartbeatAt + spec.leaseTtlSec` of the run, and `heartbeatAt` is written only by X3. X3 fires on **any call of the principal equal to `claimedBy`**, throttled to one write per 30 s, and the calls that count include every call of the grant module made by that principal: `grant request`, the wait for a queued grant, the grant heartbeat, and `grant release`. So a worker that is legitimately waiting on a long bake or a build with a grant held or queued keeps its claim alive through the grant's own heartbeat, and the claim needs no second lifetime. Only for a run whose actor kind has a lease (`session`, `llm`); a person run has no lease and no renewal. Why not make the claim lease follow the grant lease: that would give a claim two lifetimes (its own and the grant's) and a rule for which one wins when a session holds grants for several tasks, and a task with no grant would still need the first rule. One authority is `heartbeatAt`; the grant module only supplies more calls to renew it. The grant module reaches X3 through `sessions.touch({ claimedBy })` with the holder's principal string, so it needs no knowledge of runs.
- **X4 to X6 submit.** Rule P. The result artifact is registered with its `runId` as built; self-review as R1.
- **X7 lapse.** A run with a lease whose `heartbeatAt + ttl` has passed becomes `lost`; V10 puts the task `ready`; the assignees are not touched (a dead session does not change who may do the task). A person run never lapses. A claimer that holds or waits for a grant is alive by X3, so it does not lapse while its grant heartbeat runs; when the grant itself lapses (the holder went silent) the heartbeat stops, the claim lapses `ttl` later at the latest, and both are released by the existing rules. A claim therefore lapses only when its principal made no kim call and no grant call for `ttl`; the long-wait case of 2026-12-12 (workers on bakes and receipts reported as `ready`) is covered by the grant heartbeat, and a worker that waits for something that has no grant (a long local build) has no call to renew with: it either takes a grant for the resource it waits on or issues any cheap `kim` call between steps (there is no `kim ping`; it was dropped with the hook).
- **X7d due and overdue.** A `person` run has `spec.due`, default 7 days after the claim (`--due` overrides); `overdue` is derived (`now > due`), printed on screens, never acted on.
- **X8 force release.** `kim unclaim --force`, owner or coordinator (as built), for any run; `sessions.cancel`, then `run-end:lost`.
- **X9 server start.** Renews `heartbeatAt` of every live run whose actor kind has a lease, before the first call is served.
- **X10 repair.** Tests the run kind `external` (as the built reconcile rows do); it does not read actors.
- **Claim command id.** `claim:<taskId>:<rev>:<claimedBy>` with the exact principal string, so a `declared:<g>` claim and a `session:<g>` claim never share a receipt (as built); a repeat answers from its receipt.

Dispatcher candidate rule (the single place the dispatcher reads assignees): a `ready` task is a candidate only if `autonomousOf(task, project)` is in `servedActors(config)`. The old executor comparison is removed. Settle, reconcile and apply passes use the run kind and lease test as built, not the assignees.

"May the dispatcher start this task": state `ready`; no live run; `autonomousOf` is a served actor; the other conditions (needs, retry delay, grants) as today. All from stored data.

## 3. Mapping of today's model and migration

### 3.1 Today to new

| Today | New |
|---|---|
| `tasks.executor = null` | `tasks.assignees = null` |
| `tasks.executor = 'kim'` | `tasks.assignees = [kimbiseo:auto]` |
| `tasks.executor = 'external'` or the legacy `'session'` | `['session:*', 'llm:*', 'person:*']` |
| `ProjectSettings.executor = 'kim'` or absent | `ProjectSettings.assignees` absent (the default applies) |
| `ProjectSettings.executor = 'external'` or `'session'` (one project today) | `['session:*', 'llm:*', 'person:*']` |
| event V25 `set-executor` | event A1 `assign` (the ledger accepts `set-executor` and maps `kim`, `external`, `session`, `null` as above, until ledger schema 15) |
| `kim task executor <id> kim\|external\|inherit` | `kim task assign` with the mapped set; the old command stays an alias until ledger schema 15 |
| `runs.claimedBy`, `workerKind`, `workerId`, `profile` | unchanged; `actorOf(run)` reads them (section 1.3). A row with kind `external` and no `workerKind` is a `session` run (as `workerOf` reads it today) |
| `kim claim <id> --for person:<name>` / `--for owner` | `kim claim --as person:<name>` / `--as person:owner` (`--for` stays an alias) |
| `kim handback <id> [--to kim]` | A5 `release` (`--to kim` is `--to kimbiseo:auto`) |
| `kim handover <id> --to person:<name>` | A5h, unchanged |
| `kim sessions --by kim\|elsewhere\|<id>` | `kim` = `actorOf` kind `kimbiseo`; `elsewhere` = every other actor; `<id>` exact or `kind:*` |
| screens: `by kimbiseo` / `by session:<id8>` / `by person:<name>` | the printed `actorOf(run)` (a `kimbiseo` run prints the profile that ran, `kimbiseo:<profile>`) |

### 3.2 What stays exactly as it is

Leases by kind (13.4), usage at submit (13.9 5a), grants for workers (13.9 5b; the holder key stays the worker id), identity rules for `declared` and `session` principals (dual-execution.md section 6), VCS conflict rules (V29 to V31: ownership is by task; the acting actor is derived by `actorOf(run)`; V31's live-claimer check reads the V4 evidence key `claimedBy`, unchanged), V4 to V11 and every review and wait row. No transition gets a new state.

### 3.3 Migration (ledger schema 13 to 14; sessions schema stays 4)

Places that read or write the executor and must change in the **same commit** (the list is complete as far as a search of the tree at this commit finds):

- ledger: `ledger/src/model.ts` (evidence schema of `set-executor`), `ledger/src/decide.ts` (V25), `ledger/src/index.ts` (the task row reader at line 153 that maps `session` to `external`, the new-task default `executor: null` at line 369, and the earlier schema-9 migration "executor session is external", which stays as written), `contracts/src/modules/ledger.ts` (event, `TaskView`, `ProjectSettings`);
- dispatcher: `dispatcher/src/index.ts`: the candidate comparisons, the drain of pending tasks (line 1091), `claim` and its `not-external-task` refusal (1151), the queue status (1212), the status ready count (1278), `handover` and its `not-external-task` refusal (1404), `handback --to kim` with its `setExecutor` call (1489, 1490, 1537), `setExecutor`, `heldRun` and `mayAct`; and the dispatcher contract `contracts/src/modules/dispatcher.ts` (`setExecutor` request, `release` request `to`, the queue and status `executor` field at lines 110 to 132, which become `assignees` plus the derived `elsewhere` flag);
- sessions: `contracts/src/modules/sessions.ts` (`workerKind` gains `llm`; `sessions.active({ workerKind, workerId })` and `sessions.touch({ claimedBy })` keep their signatures);
- reports and screens: `reports/src/index.ts` (line 343), `reports/src/overview.ts` (lines 24, 51, 77, 230), `server/src/web/report-logic.ts` (line 191), `server/src/chat-page.ts` (line 73, which prints the worker from the run kind and prints `actorOf(run)` after the change), `cli/src/export-since.ts` (line 179, the export carries `assignees`), `cli/src/main.ts` (the executor commands, `--by`, listings);
- helpers: `effectiveExecutor` is removed; its callers use `autonomousOf` or `effectiveAssignees`.

Steps:

1. **Ledger schema 14.** Add `tasks.assignees` (nullable JSON), move the value of `tasks.executor` into it with the table above and empty the old column, and rewrite `projects.settings.executor` into `settings.assignees` (an `external` project gets the class set; `kim` or absent stays absent; the old key is removed). There is one stored value. The old column stays in the table until schema 15 and is always null; a task's `executor` field on a read is derived from `assignees` (`kim` when the task's own set is one autonomous actor, else `external`, null when it inherits). The old wording is still accepted on input (`ledger.setExecutor`, `dispatcher.setExecutor`, `putProject` with `executor`) and is read as the set it stands for.
2. **Sessions.** No data migration. `workerKind` accepts `llm` (a schema value; an older reader that meets it treats the run as external, which is the safe reading).
3. **Evidence and events.** The V4 evidence key stays `claimedBy`. The ledger event is `set-assignees`; the old event name is gone, and the old wording is accepted only through the commands named in step 1.
4. **Rollback.** A release that does not know schema 14 refuses to start on it (`VersionError`, as for every ledger version), so no older server can write a stale value into a migrated database; going back is a restore of a backup made before the upgrade (the backup manifest records the ledger version). That is why no cache of the old value is kept and no repair pass exists: a second stored copy would only serve a case that cannot occur. (An earlier revision of this section kept a cache and a repair; the review of unit 1 showed the premise false.)
5. **No running task is touched.** A running task's run is read through `actorOf(run)` as it is.

Alias retirement (each alias has the schema that removes it): the `set-executor` event alias, the `kim task executor` command, the `--for` flag and the legacy value `session` (the older alias from the earlier session-to-external rename) are all removed in **ledger schema 15**, shipped in the release after every server has run schema 14. The empty `tasks.executor` column is dropped in the same schema 15.

## 4. Order of work (after the #1972 units now in flight)

1. **Contracts and ledger** (1.5 days): `ActorRef`, `ACTOR_KINDS`, `effectiveAssignees`, `autonomousOf`, `servedActors`, I14 and `putProject` validation, A1 with the alias event, ledger schema 14, one scenario per row of section 2 in the transition-coverage test, the migration test (a database from schema 9 answers the old commands as before).
2. **Sessions and dispatcher** (1 day): `workerKind` `llm`, `actorOf`, rule P with the `llm` and `person` cases, A2 and A2d guards, A5 and A5h, R1 (author from the result artifact's `runId`, the `no-eligible-reviewer` flag), the contract fields of section 3.3.
3. **CLI and screens** (1 day): `kim task assign` (named `kim assign` in the first draft), `claim --as`, `release`, the aliases, `--by`, listings and the report and board readers of section 3.3.

Tests per row: each refusal of section 2 (one test each), the old-to-new mapping of section 3.1, R1 for a lone assignee that wrote the result (owner can review; flag when the owner is the author), R1 not applied to a dispatcher review start, the migration moving the old value (task and project), `declared:` against `session:` of the same guid, an `llm` run driven by a session, a person with a non-Latin name, and the candidate filter for every shape of set (null, one served actor, one unserved actor, class set, mixed, which I14 refuses).

## 5. Decisions and open questions

Decisions already taken by the coordinator (2026-12-13), recorded so they are not asked again:

- One actor per run; several people are several assignees.
- The old `external` value maps to the class set `session:*, llm:*, person:*`.
- A person gets no credential now; people act through the owner (`user`) proxy, as built. The kind table allows a later change.
- The default autonomous actor is `kimbiseo:auto`: the dispatcher picks the profile exactly as today, by tier and project (the `worker-large@<project>` rule), and no profile name is frozen into the ledger. Migrated `kim` tasks get `kimbiseo:auto`. `kimbiseo:<profile>` stays for an explicit pin and is the same single autonomous actor for the start rule and I14.

Open questions for the owner: none.
