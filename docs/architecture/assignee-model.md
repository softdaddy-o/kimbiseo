# Assignees: who performs a task is one general relation, not a mode

Status: design proposal for task #1964, replacing the "two modes" reading of dual-execution.md. The owner rejected the two-mode idea (2026-12-12, relayed by the lead): the only difference is who performs the task; it may be a person, a local LLM, KimBiseo, or several people; it is not "two kinds" either; design it generally. Nothing in this document is built. Where it differs from dual-execution.md sections 3, 4 and 13, **this document wins**; the rest of that document (leases, usage, grants, identity, failure cases) stays as the base.

## Executive Summary

- Goal: one relation, "the assignees of a task", for every kind of performer. KimBiseo's dispatcher is one actor among others and has no special field, no special state and no special code path beyond one start rule.
- Change: (1) `tasks.executor` (`kim` or `external`) and `ProjectSettings.executor` become `assignees`, a set of **actor references** (`kind:id`, plus the class form `kind:*`); (2) the facts "who may do it" (task) and "who is doing it now" (the live run) are both sets of actor references, and a run may be held by several actors; (3) the dispatcher starts a run **only when the effective assignee set is exactly the dispatcher itself**; every other actor claims, joins, submits and hands back through the same events; (4) the kinds of actor are a small table (does it hold a lease, who may act for it, is it autonomous), not an enum in the code of each module.
- Scope: `contracts` (actor reference, kind table, `workerOf` becomes `actorsOf`), `ledger` (one field, three events replace V25, X11, X12 for assignment), `sessions` (run `actors`), `dispatcher` (start rule), `cli` (`kim assign`, `claim --as`, `join`, `release`), and a migration. Most of the machinery of dual-execution.md section 13 (runs without a process, leases, submit, handback, usage, grants) is reused as is.
- Cost: about 4 working days in three review units (section 4), after the units of #1972 that are in flight. No new state and no new run kind.
- Risks: the migration rewrites a field that boards and reports read; a set instead of an enum needs every comparison `executor === 'kim'` found and replaced (section 3 lists them); a joint run raises the question of who may submit (section 1.3 answers it by rule, not by trust).

## Non-Obvious Decisions

1. **The assignee is data, not a mode.** An enum on the task says how KimBiseo should behave; a set of actors says who is responsible. Adding "a local LLM" or "two people" to an enum means a code change in every module that compares it; adding an actor means adding a value. The only comparison left in code is "is the assignee set exactly the dispatcher".
2. **Two facts, two places, no copy.** `tasks.assignees` says who is asked to do the task (a preference that may be empty and inherited). `runs.actors` says who is doing it now (a fact of the live run). `running` is still "a live run holds the task" (core NOD 28). Neither is derived from the other: a person may be assigned and not working; an actor that is not in the set can work a run only after the owner adds it (section 2, A6).
3. **The dispatcher is the autonomous actor.** It is the one kind whose runs start by themselves, and the rule "an autonomous actor is the only assignee when it is one" (`autonomous-exclusive`) removes the race between a worker and a person on the same task. A task that should be done by KimBiseo and reviewed by a person is two tasks or two steps (as today: V7r), not one mixed set.
4. **A class assignee is allowed (`session:*`).** The old value `external` meant "any session or person may claim". It is kept as the set `session:*, llm:*, person:*`, so nothing about the old behaviour is lost and no one has to name every worker. An exact actor wins nothing special: any listed actor or any actor of a listed class may claim.
5. **Several people are several actors in one run.** A run has a non-empty `actors` list; the first is the one that opened it. Any actor of the run may submit; a person without a credential is acted for by the owner or a coordinator (as X2d does now). No new state: one live run per task stays, and the task is `running` once.
6. **The principal string stays the proof; the actor is the label.** `claimedBy` today is the principal that opened a run. It becomes `openedBy` and keeps its meaning (the caller that may renew and submit). An actor reference is what screens and reports print; it can be proven (`session:<guid>` from a credential), declared, or a label (`person:<name>`), and the board keeps showing which.
7. **Migration is a rename plus one expansion, in one commit.** Reading both forms for one release is safer than a flag day (section 3.3).

## 1. Schema

### 1.1 Actor reference (contracts)

`ActorRef` is a string `<kind>:<id>`; a class reference is `<kind>:*`.

| Part | Rule |
|---|---|
| `kind` | `^[a-z][a-z0-9-]{0,15}$`; must be a key of the kind table below (a new kind is one table row and no other change) |
| `id` | `^[A-Za-z0-9._-]{1,64}$`, or `*` (class form, only inside `assignees`, never inside `runs.actors`) |
| Equality | exact string; the class form `k:*` matches every `k:<id>` |

The kind table is data in `contracts` (`ACTOR_KINDS`), one row per kind:

| kind | Meaning | `autonomous` | `lease` | `proxy` | `principal` |
|---|---|---|---|---|---|
| `kimbiseo` | this installation's dispatcher; the only id is `dispatcher` | yes | no (the run supervision applies) | no | the dispatcher module |
| `session` | a local agent session (Claude Code, Codex, any terminal agent) | no | yes (default 3600 s) | no | `session:<guid>` or `declared:<guid>`; the id is the guid |
| `llm` | a local model run by the owner outside KimBiseo's providers (a name, e.g. a model on a local server) | no | yes | no | `session:` or `declared:` of whatever drives it; the id is its label |
| `person` | a named person; the owner is `person:owner` | no | no (a `due` time instead) | yes: the owner or a coordinator acts for it | none |

- `autonomous`: a run of this kind starts without a call from the actor (the dispatcher starts it). Only `kimbiseo`.
- `lease`: the run is kept alive by calls of its principals and lapses when they stop (dual-execution.md 13.4). A run has a lease when **any** of its actors has one; the lease is renewed by a call of any actor's principal.
- `proxy`: a person has no credential, so the owner or a coordinator may open, renew, submit and hand back for it (dual-execution.md X2d, X4).
- Open question 2 asks whether a `person` should later get a credential; the table already allows it (`principal` becomes `session:<guid>`).

### 1.2 `tasks.assignees` (ledger)

| Field | Type | Range | Canonical place |
|---|---|---|---|
| `assignees` | JSON array of `ActorRef`, nullable | 0 to 8 distinct entries; null means "inherit" | `tasks` row, written only by A1 |

- The **effective** set is derived by the contracts helper `effectiveAssignees(task, project)`: the task's value, else `project.settings.assignees`, else `['kimbiseo:dispatcher']`. Never stored. `TaskView.assignees` is the raw value (null when inherited), as `executor` is today.
- `ProjectSettings.assignees`: the same type, optional. It replaces `ProjectSettings.executor`.
- Invariant I14 (checked in the same transaction as I1 to I13): an assignee set that contains an `autonomous` actor contains nothing else (`autonomous-exclusive`).
- An empty array is refused: "nobody" is not an assignee, it is `inherit` (null).

### 1.3 `runs.actors` (sessions)

| Column | Before (dual-execution.md 13.2) | Now |
|---|---|---|
| `claimedBy` | principal that opened the run | renamed `openedBy`, same meaning: the principal that may renew, submit and hand back, and the only name V31 (vcs-conflicts.md) checks as the live claimer |
| `workerKind`, `workerId` | one worker | removed after the migration; derived from `actors` |
| `actors` (new, JSON array of `ActorRef`, never empty, no class form) | none | who is working the run now. For a run the dispatcher started: `['kimbiseo:dispatcher']` (derived from the run kind, stored for uniformity). For a claim: the claimer's own actor (`session:<guid>`), or the `--as` list for persons |
| `spec.leaseTtlSec` | null for a person or owner | null when **no** actor has a lease |

Who may submit, renew, hand back or release a run (rule P, in code, one function `mayActFor(principal, run)`):

1. The principal equals `openedBy`; or
2. the principal is the principal of an actor in `actors` (a joined session); or
3. an actor in `actors` has `proxy` and the principal is the owner or a coordinator (as `isOwnerActor`).

A coordinator cannot act for a run another coordinator opened with a lease (unchanged from X4).

`workerOf(run)` in contracts becomes `actorsOf(run)`: `actors` for stored rows, `['kimbiseo:dispatcher']` for rows written before the migration whose kind is `work` or `judgment`. Screens print the list.

## 2. Transitions

"Who" is a class as in dual-execution.md section 4: `code`, `actor` (a principal that is, or acts for, an assignee), `owner` (the user or a coordinator, `isOwnerActor`), `judgment`. Every condition is decidable from stored data. The rows replace V25/X1 (set the executor), X2/X2d (claim, delegate), X11 (handback) and X12 (handover); the rows not named here are unchanged (V4 to V11, X3 renew, X4 to X6 submit with rule P, X7 lapse, X8 force release, X9, X10).

| Row | Task state | Run | When | Who | Conditions (all in code) | Result |
|---|---|---|---|---|---|---|
| A1 `assign` (absolute set like V24; `rev` not raised; event `task.assignees.changed`) | any but `running` | none | `kim assign <id> <actor>... \| inherit` | owner | task is not `running` (`running-task`); no live run (`task-has-live-run`, rechecked after the event as X1 does); the set satisfies I14 (`autonomous-exclusive`); every entry is a valid `ActorRef` of a known kind (`unknown-actor-kind`) | `tasks.assignees` set |
| A2 `claim` (dispatcher saga `dispatcher.claim`; ledger step V4) | `ready` -> `running` | new `external` run, `actors` = the claiming actors, `openedBy` = the caller | `kim claim <id> [--as <actor>...]` | actor | task `ready`; no live run; **the caller's actor (or each `--as` actor) is in `effectiveAssignees` or matches a class entry** (`not-assignee`); `--as` another actor needs `proxy` on that actor's kind and an owner caller (`proxy-needs-owner`); the effective set has no autonomous actor (`autonomous-task`: the dispatcher owns it; use A1 first); review step: no actor of the claim is in `actors` of the run that wrote the reviewed result (`self-review`); V4 evidence `{ runId, openedBy, actors }` | run opened with lease only when an actor has one (13.4); V4 as today |
| A2d `start` (the dispatcher saga `startOne`, unchanged except for its guard) | `ready` -> `running` | `work` or `judgment` run, `actors` = `['kimbiseo:dispatcher']` | the dispatcher round | code | **`effectiveAssignees(task, project)` equals `['kimbiseo:dispatcher']`** (else the candidate is skipped with reason `assignee-not-dispatcher`); every other start condition as today | as today |
| A3 `join` (new) | `running` | live run, `actors` extended | `kim join <id> [--as <actor>]` | actor | run is `external` and live; the joining actor is in the effective set or matches a class entry; not already in `actors`; actors count after join at most 8 | `actors` gains the actor; no state change; thread note `<actor> joined`; `heartbeatAt` renewed if a lease exists |
| A4 `leave` (new) | `running` | `actors` shrinks | `kim leave <id> [--as <actor>]` | actor in the run (rule P) | at least one actor remains; leaving the last one is `release` (A5) | `actors` loses the actor |
| A5 `release` (replaces X11 and X12, one command) | `running` -> `ready` (V7) | `ended`, outcome `next` | `kim release <id> [--to <actor>... \| --to inherit] [--note <text>]` (aliases: `kim handback`, `kim unclaim`, `kim handover`) | rule P; `--to` requires owner or the principal `openedBy` | as X5 (the V7 step ends the run, `nextStep` = the note); with `--to`, the second step is A1 with the given set, in its own command id `release:<runId>:assign` (a crash between the steps leaves the task `ready` with the old assignees; the retry resumes at the second step because the first answers from its receipt, as X11 does); `--to` must satisfy I14; the old and new sets are written in the thread entry | run ended; the task is `ready` with the new set; the dispatcher starts it only if the new set is exactly the dispatcher |
| A6 `assign-by-claim` (owner only, new) | `ready` | as A2 | `kim claim <id> --as <actor> --force-assign` | owner | as A2 but the actor need not be in the set; A1 is sent first with the set extended by that actor (`assign:<commandId>`) | one extra thread entry |
| A7 `lapse` | `running` -> `ready` (V10) | `lost` | refresh finds `now > heartbeatAt + ttl` | code | the run has a lease | as X7; the assignees are not touched (a dead session does not change who may do the task) |
| A8 `autonomous failure` | as today V11 | as today | as today | code | a run of an autonomous actor | unchanged: a worker run that fails goes by the retry and exhaustion rules; the assignees are not touched |

Dispatcher candidate rule (the single place the dispatcher looks at assignees): in the round's candidate filter, a `ready` task is a candidate only if `effectiveAssignees(task, project)` equals `['kimbiseo:dispatcher']`. The old executor comparison is removed. Settle, reconcile and apply passes that read live runs of a task use `actorsOf(run)` and the lease test, not a kind comparison.

Decision order for "may this task be started by the dispatcher" (all must hold, all from stored data): state `ready`; no live run; effective assignees equal the dispatcher; the other conditions (needs, retry delay, resource grants) as today.

## 3. Mapping of today's model and migration

### 3.1 Today to new

| Today | New |
|---|---|
| `tasks.executor = null` (inherit) | `tasks.assignees = null` (inherit) |
| `tasks.executor = 'kim'` | `tasks.assignees = ['kimbiseo:dispatcher']` |
| `tasks.executor = 'external'` (legacy `'session'`) | `tasks.assignees = ['session:*', 'llm:*', 'person:*']` |
| `ProjectSettings.executor = 'kim'` or absent | `ProjectSettings.assignees` absent (the default is the dispatcher) |
| `ProjectSettings.executor = 'external'` or `'session'` (one project today) | `ProjectSettings.assignees = ['session:*', 'llm:*', 'person:*']` |
| `effectiveExecutor(task, project)` | `effectiveAssignees(task, project)`; `executorOf(...)` is kept for one release as `dispatcherOwns(task, project) ? 'kim' : 'external'` so readers that print the word still work |
| event V25 `set-executor` | event A1 `assign` (the ledger accepts `set-executor` with `value` as an alias for one release and maps it to the table above) |
| `kim task executor <id> kim\|external\|inherit` | `kim assign <id> kimbiseo:dispatcher \| session:* llm:* person:* \| inherit`; the old command stays as an alias of the same mapping |
| `runs.claimedBy` | `runs.openedBy` (column renamed with a view alias for one release) |
| `runs.workerKind = 'session'`, `workerId` null | `actors = ['session:<id of claimedBy>']`, the id taken from the principal string |
| `runs.workerKind = 'person'`, `workerId = 'person:<name>'` | `actors = ['person:<name>']` |
| `runs.workerKind = 'owner'` | `actors = ['person:owner']` |
| `runs.kind` `work` / `judgment` | `actors = ['kimbiseo:dispatcher']` (derived on read for rows older than the migration; no rewrite needed) |
| `kim claim <id>` | A2 with the caller's own actor |
| `kim claim <id> --for person:<name>` / `--for owner` | A2 with `--as person:<name>` / `--as person:owner` |
| `kim handback <id> [--to kim]` | A5 `release [--to kimbiseo:dispatcher]`; `kim unclaim` is A5 without `--to` |
| `kim handover <id> --to person:<name>` | A5 with `--to person:<name>` |
| `kim sessions --by kim\|elsewhere\|<id>` | `--by` matches an actor: `kim` = kind `kimbiseo`, `elsewhere` = every non-autonomous actor, `<actor>` exact or `kind:*` |
| screens: `by kimbiseo` / `by session:<id8>` / `by person:<name>` | the same text, now the list of `actors` (several people print comma separated) |

### 3.2 What stays exactly as it is

Leases and their rules by kind of actor (13.4), usage reporting at submit (13.9 5a), grants for workers (13.9 5b, holder key = the actor reference), identity rules for `declared` and `session` principals (section 6), VCS conflict rules (V29 to V31: ownership is by task, the acting actors are derived by `actorsOf(run)`; V31's live-claimer check reads `openedBy`), V4 to V11 and every review and wait row. No transition gets a new state.

### 3.3 Migration (one ledger schema, one sessions schema, one commit)

1. Ledger schema bump: add `tasks.assignees` (nullable JSON); fill it from `tasks.executor` with the table above; keep `executor` readable for one release and write it as null from then on. Project settings: rewrite `settings.executor` to `settings.assignees` in the same migration (one row today).
2. Sessions schema bump: add `runs.actors` and `runs.openedBy`; fill `actors` from `workerKind` and `workerId` as above; copy `claimedBy` to `openedBy`; keep the old columns for one release.
3. Contracts: enums and comparisons ship in the same commit. Places that compare the executor today (found in section 13.8 of dual-execution.md): `ledger/src/model.ts` (evidence schema), `decide.ts` (V25), `contracts/src/modules/ledger.ts`, `dispatcher/src/index.ts` (two comparisons), `apps/cli/src/main.ts` (three), plus the board and report code that prints the executor.
4. Safety: the dispatcher compares `effectiveAssignees(...)` to the dispatcher set, so an unknown or unreadable value means "skip", never "start". During the one-release alias period the ledger accepts the old event and the old field on input only.
5. Rollback: the old columns are still written in the first release (assignees and actors are written, executor and workerKind are derived and written too), so a deployed older version reads a valid row; the alias period ends in a later schema.
6. No task in `running` is touched by the migration: its run gets `actors` filled and keeps going; `openedBy` equals the old `claimedBy`, so a session that renews or submits is recognised.

## 4. Order of work (after the #1972 units now in flight)

1. **Contracts and ledger** (1.5 days): `ActorRef`, `ACTOR_KINDS`, `effectiveAssignees`, `actorsOf`, I14, A1 with the alias event, the schema migration, the scenarios for every row of section 2 in the transition-coverage test.
2. **Sessions and dispatcher** (1.5 days): `runs.actors` and `openedBy`, rule P (`mayActFor`), A2, A2d guard, A3, A4, A5 (the saga with the two steps), A6, reconcile and apply passes on `actorsOf`, `sessions.active` filters by actor.
3. **CLI and screens** (1 day): `kim assign`, `claim --as`, `join`, `leave`, `release` and the old aliases, `--by` filters, worker text in `kim show`, reports and the web board (one shared read, as 13.5).

Tests per row: each refusal of section 2 (one test each), the old-to-new mapping of section 3.1 (a migrated database answers the old CLI commands the same way), a joint run of two people and a session, release with `--to`, and the dispatcher candidate filter for every shape of set (empty, dispatcher, class, mixed refused).

## 5. Questions for the owner (at most two; recommendations given)

1. **May one run be held by several actors at once (A3, A4)?** Yes in this design, because "several people" was asked for and it costs one column and two small rows. The alternative is one actor per run and a separate task per person, which keeps the run model as it is but cannot show two people working one task. Recommended: **yes, joint runs**, with the cap of 8.
2. **What should the old value `external` become?** The design maps it to the class set `session:*, llm:*, person:*`, so nothing changes for the one project that uses it. A narrower reading (sessions only) would stop persons from claiming. Recommended: **the class set**, and narrow it per project by `kim assign` when wanted.
