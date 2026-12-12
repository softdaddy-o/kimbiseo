# Held and Waiting

Design for task #1977. Status: proposal, no code yet. It changes the meaning of `held` (V15, V16), turns a wake into a `time` wait (V26, V27, V12), adds a way for a person to put a task into a wait (V34, V35) with a precedence command over V21, and states the board and report wording. Rule numbers continue the core numbering (V32 and V33 are taken by set-tier and release-import-hold; V29 to V31 by vcs-conflicts.md).

## Executive Summary

- **Goal.** `held` and `waiting` must mean what the chair reads on the board. Today task 189 (a 03:00 build wake) and task 1851 (after task 1966 frees the editor) both show as held, because the ledger has no way for a person to say "wait for X": the only ways to stop a task are V15 hold and a wake field that hides inside any state. Chair: "Most of these are waiting."
- **Rule.** `held` = a person deliberately stopped the task, with a reason and a **resume decider** (who decides to start it again). Everything that waits on a condition is `waiting`, with exactly one open wait (I1, I4) that says what it waits for: a time, other tasks, a resource lease, a file, an external signal, a judgment, or a VCS conflict.
- **Scope.** (1) V15 needs a decider; code never holds a task. (2) A wake is a `time` wait; the task fields `wakeAt`, `wakeEverySec`, `wakeNote` and `holdUntil` go away, and V27 is retired. (3) V34 `set-wait` and V35 `clear-wait` let the owner, a coordinator or a session put a not-running task into a wait or take it out. (4) `kim task after <id> <other...>` sets `blockedBy` (V21) and the `task` wait in one transaction. (5) One derived label function for the board, the CLI and the reports. (6) A migration of the four held tasks. (7) A separate, recommended stage moves "waits for an answer" from `running` to `waiting`, which NOD 28 already implies.
- **Impact.** 189 shows "대기 — 03:00까지", 1851 "대기 — #1966 끝나면", 23 and 1843 "보류 — 담당: 의장님 — <이유>". A coordinator says "1851 after 1966" with one command, and the task starts by itself when 1966 is done.
- **Risk.** (a) Removing the wake fields touches 8 files (ledger, dispatcher, CLI, web, chat page); every reader moves to the open wait. (b) A wake set on a running task, accepted and deferred today, is refused (no such task exists now). (c) Stage W3 changes I4 to I6 and the after-state of V5, V9, V13e and V29a; it is staged separately and asked as open question 1.

## Non-Obvious Decisions

1. **The wait row is the one record of "what it waits for".** The `waits` table already has the kinds `time`, `task`, `lease`, `file`, `external`, `judgment`, `composite` (and `vcs` from vcs-conflicts.md). Nothing new is added to it except an optional `note` on a `time` wait. The `time` kind already exists; the change is that a wake creates one instead of writing task fields.
2. **The decider is in the hold transition, not on the task.** NOD 28: a task never keeps its own copy of a worker name. V15 evidence already carries the reason; it now also carries `decider`. `ledger.holds` (V33's reader, `holdOrigin`) already derives who held a task and why from the transition log; it derives the decider the same way. A hold written before this rule has no decider and derives `owner`, so the old holds need no write.
3. **Code never holds.** Today the dispatcher holds a task after `maxStartFailures` failed starts, which is a stop no person chose. It becomes a question to the owner (V36), so it is "waiting for an answer", not "held". The tracker's hold on disconnection stays a hold (an external person removed the link), with decider `owner`.
4. **A hold has no end time.** V15's `until` goes away. "Stop until Monday" is a `time` wait; "stop until I say so" is a hold. One way to express each, so the board never has to guess. No task has `holdUntil` set today.
5. **A wake on a task that is already waiting is refused.** Today it only writes a thread entry, which is a reminder that shows nowhere. A second condition would need a `composite` wait with an intent (any or all) that a wake cannot state. The answer names the open wait, and the caller clears it or sets a composite through V34.
6. **Recurring wakes are dropped.** `wakeEverySec` repeats a task on a schedule, which `schedules/*.json` already does (it creates a task per slot). No task uses a repeating wake today (checked 2026-12-12: one task has a wake, task 189, one-time).
7. **`kim task after` is one ledger operation.** V21 alone sets `blockedBy` but leaves a `ready` task `ready`; the dispatcher then skips it every round while the board says "next". The new operation sets `blockedBy` and opens the `task` wait in one transaction, so the state and the board agree at once.

## 1. Definitions

| State | Means | Exactly when (invariants) | Who ends it |
|---|---|---|---|
| `waiting` | the task waits for a condition that code can decide | 1 open wait, not held (I4) | code (V12 when the condition holds; V13 at expiry), or a person (V35) |
| `held` | a person stopped it on purpose | `heldAt` set; V15 evidence has `reason` and `decider` | the decider, the owner or a coordinator (V16) |

- **Resume decider** (`decider`): a worker id in the NOD 28 format: `owner`, `person:<name>` (1 to 64 characters, no spaces) or `session:<principal>`. A coordinator principal is a session. Default when the caller gives none: `owner`.
- Who may resume (V16): the owner, any coordinator, and the decider itself when it is a session principal. A `person:<name>` has no credential (dual-execution.md 13.8 question 2), so the owner or a coordinator records the resume. A judgment run may relay a user entry, as today.

## 2. Wait kinds and what they show

| Kind | `on` | Created by | Released by (5.2, unchanged unless noted) |
|---|---|---|---|
| `time` | `{at, note?}` (note added, at most 500 characters) | V8 (a run's `wait`), V26 (a wake), V34 | `now >= at`; V12 then sets `nextStep = {kind: work, text: note}` when a note exists (what V27 did) |
| `task` | `{mode: all \| any}`, targets `blockedBy` | V8, V34, `kim task after` | the `blockedBy` tasks are done |
| `lease` | `{leaseIds}` | the grant flow (a resource, an editor, a machine) | every lease granted |
| `file`, `external`, `judgment`, `composite` | unchanged | unchanged | unchanged |
| `vcs` | vcs-conflicts.md 4.1 | V29w | `recheck` says cleared |

## 3. Transitions (5.3)

Changed rows replace the existing ones; new rows are added. Actors: "owner" is `user`; "coordinator" is `coordinator:<guid>`; `isOwnerActor` covers both.

| # | From | Event | Condition (decided by code) | To | Actor | Recorded |
|---|---|---|---|---|---|---|
| V15 (changed) | not done | `hold` | evidence `{reason, decider?}`: `reason` non-empty, at most 500 characters; `decider` a worker id (section 1) or absent (`owner`); no `until` (refused `hold-until-removed`, use V34 with `time`). A run holding the task is cancelled as today (S3) | `held` (`heldFrom`, `heldAt`). Open waits and questions remain | owner, coordinator, judgment run relaying a user entry, tracker synchronization (decider `owner`). **Not** the dispatcher | the transition evidence (the one record of reason and decider); a `task.held` event |
| V16 (changed) | `held` | `resume` | the caller is the owner, a coordinator, or the decider when it is a session principal; else `not-decider`. `hold-expired` is removed | open wait → `waiting` (times corrected as today); open question → as today; else, when `blockedBy` has a task that is not done → `waiting` + a `task` wait (`mode=all`); else `ready` | owner, coordinator, decider session | as today |
| V26 (changed) | `backlog`, `ready`, `held`, `done` | `set-wake` | evidence `{at, note?}`, `at` later than now (`wake-in-past`). `everySec` refused (`wake-repeat-removed`). From `backlog`: the V2 gate passes (else its refusal). From `held`: the caller may resume (V16 rule), and the hold ends in the same transaction. From `done`: as V18 (a reopen with a user entry). `waiting` is refused `already-waiting` (the answer names the open wait); `running` is refused `running-task` | `waiting` + 1 `time` wait (`until = at`, `span = max(at − now, spanMin)`, `onExpire` as 5.2 for `time`) | user class, judgment run | one `note` entry `wake <at>: <note>`, a `task.wake.changed` event; `rev` raised |
| V26c (changed) | `waiting` with an open `time` wait | `set-wake` with `clear` | the open wait is `time` | `ready` (as V35) | user class, judgment run | as V35 |
| V27 | — | — | **retired**: a due `time` wait is released by V12 in the wait engine (`dispatcher/src/waits.ts`); `fireWakes` and the `wakeDue` filter are removed | — | — | — |
| V12 (extended) | `waiting` | `wait-met` | as today | `ready`; for a `time` wait with `note`, `nextStep = {kind: work, text: note, by: dispatcher, at}`; one `system` entry `woken: <note>` and a `task.woken` event (what V27 wrote) | dispatcher | as today |
| V34 (new) | `backlog`, `ready`, `held` | `set-wait` | `ledger.setWait`. Evidence `{kind, on, label?, reason}`: `kind` in `time`, `task`, `lease`, `external`, `composite` (the parts of a composite from the same list); `on` passes the kind's schema; a `task` wait needs a non-empty `blockedBy` (5.2) and no cycle. From `backlog`: the V2 gate. From `held`: the V16 caller rule, and the hold ends. Actor owner, coordinator, or the principal `claimedBy` of the task's live `external` run (it may park its own task) | `waiting` + 1 wait (`span`, `until`, `escalateAfter` as 5.2) | owner, coordinator, the claimer of a live external run | one `note` entry `waits for <label>: <reason>`, a `task.wait.set` event; `rev` raised |
| V35 (new) | `waiting` | `clear-wait` | `ledger.clearWait`. Evidence `{reason}`. Same actors as V34 | the open wait `resolution=cancelled`; `ready` | owner, coordinator, the claimer of a live external run | one `note` entry, a `task.wait.cleared` event; `rev` raised |
| V36 (new) | `ready` | `start-failed` | the dispatcher's start of a run failed `maxStartFailures` times in a row (replaces its V15) | `running` + 1 `asks` row `kind=decision`, `subject=start-failed:<rev>`, `options=[retry, hold, close]`, the last failure reason in the question (no worker names). After W3: `waiting` + the question | dispatcher | as V9 |

- **`kim task after`** calls `ledger.waitFor({taskId, after: [ids], mode})`: in one transaction, V21 (adds the ids to `blockedBy`) and then, for a `backlog`, `ready` or `held` task, V34 with `kind=task`. On a `waiting` task whose open wait is a `task` wait, only V21 (the wait is re-decided with the new `blockedBy`, as today). On any other `waiting` task: `already-waiting`. On a `running` task: V21 only, and the task waits after its run (V16's and V12's `blockedBy` rule; the dispatcher already skips a task with an unfinished predecessor at candidate selection). `--clear` empties `blockedBy` (V21) and, when the open wait is a `task` wait, ends it (V35).
- 5.3a rows: V15 and V16 keep their W and Q columns. V26 is V8's row (W=1, Q=0). V34 is V8's row. V35 and V26c are V12's row. V36 is V9's row. No invariant decision changes; I4 and I7 hold because every new wait comes with `waiting`, and the ready, backlog and done sources have W=Q=0 before it.

## 4. CLI

| Command | Transition | Notes |
|---|---|---|
| `kim task after <id> <otherId...> [--any] [--clear] --reason <text>` | `ledger.waitFor` (V21 + V34) | `--any`: ready when one of them is done |
| `kim task wait <id> --until <time> [--note <text>]` | V26 | `<time>` is ISO or local `HH:MM` (the next such time). `kim wake` stays as an alias for one release, then prints the new name |
| `kim task wait <id> --external <source:key> \| --lease <leaseId...>` | V34 | for a grant or a signal a person knows about |
| `kim task wait <id> --clear --reason <text>` | V35 (or V26c) | |
| `kim hold <id> --reason <text> [--decider owner\|person:<name>\|session:<principal>]` | V15 | `--decider` default `owner` |
| `kim resume <id>` | V16 | refused `not-decider` for anyone else |

## 5. Board, CLI and report wording

One pure function in `contracts`, `stateLabel(task, openWait, openAsk, hold)` with `hold` from `ledger.holds`, returns `{state, text}`. The web board, `kim ls`, `kim show`, `kim report away` and `kim report progress` print it and keep no wording of their own (NOD 25). Times are local (KST) `HH:MM` when within the next 24 hours, else `MM-DD HH:MM`.

| Case | Korean (board, reports) | English (CLI) |
|---|---|---|
| `time` | 대기 — 03:00까지 | waiting — until 03:00 |
| `task`, one | 대기 — #1966 끝나면 | waiting — until #1966 is done |
| `task`, all | 대기 — #1966, #1851 모두 끝나면 | waiting — until #1966 and #1851 are done |
| `task`, any | 대기 — #1966 또는 #1851 끝나면 | waiting — until #1966 or #1851 is done |
| `lease` | 대기 — <자원 이름> 비면 | waiting — until <resource> is free |
| `vcs` | 대기 — <파일> 풀리면 (#<보유 일감>) | waiting — until <path> is released (#<task>) |
| `judgment` | 대기 — 김비서 판단 | waiting — for a judgment |
| `external` | 대기 — <source> 신호 | waiting — for a <source> signal |
| `file` | 대기 — 파일 <이름> | waiting — for file <name> |
| `composite` | the parts joined with "그리고" or "또는" | "and" or "or" |
| question (after W3) | 대기 — 의장님 답 | waiting — for your answer |
| held | 보류 — 담당: 의장님 — <이유> | held — decider: owner — <reason> |
| held, person | 보류 — 담당: <이름> — <이유> | held — decider: <name> — <reason> |
| held, session | 보류 — 담당: 세션 <principal 앞 8자> — <이유> | held — decider: session <id8> — <reason> |

Reasons longer than 80 characters are cut on the board with "…"; `kim show` prints them whole.

## 6. Questions as waiting (stage W3, recommended)

- NOD 28 says a task is `running` exactly when a live run holds it, and dual-execution.md builds on that. I5 and NOD 6 say a task with an open question is `running` with no run. The two cannot both hold. The chair's "a person or answer" is also a thing a task waits for.
- Change: I4 becomes "`waiting` ⇔ (exactly 1 open wait or exactly 1 open question) and not held"; I5 becomes "1 open question ⇒ `waiting` or `held`"; I6 becomes "`running` ⇔ the last V4 evidence has a run and no run-end came after". I3 (not both) stays, so the source of truth stays one row. V5, V9, V13e, V29a and V36 go to `waiting`; V14 starts from `waiting`; V16 resumes to `waiting` for an open question.
- Readers that test `state === 'running' && openAsks` (the "review" group on the board, `kim ls --asked`, reports) test `waiting` instead. A migration moves every `running` task with an open question to `waiting` (none today: 0 running tasks on 2026-12-12).
- This stage touches the same ledger and dispatcher code as kim-dual's stage 2, so it goes after that lands.

## 7. Migration of today's data (2026-12-12)

All four rows are ordinary transitions with actor `coordinator:<guid>` and evidence `{via: "#1977", reason}`, run after stages W1 and W2 ship (section 9). Each row is checked again at run time; the condition column decides by code.

| Task | Now | Condition at run time | Transitions | After | Board |
|---|---|---|---|---|---|
| 189 엔진 빌드 버전별 발행 | `held` (from `ready`, 2026-11-19), wake 2026-12-12T18:00Z with a note | the wake is still in the future | V26 from `held` (the hold ends, decider rule passes for a coordinator): `time` wait `{at: 2026-12-12T18:00Z, note: <wakeNote>}` | `waiting` (`time`) | 대기 — 03:00까지 |
| 189 | | the wake already fired (today's V27 resumes it at 18:00Z) | none | whatever V27 left (`ready` or `running`) | — |
| 1851 나이아가라 프리컴파일 | `held` (from `running`, 2026-12-12), "resume after 1966 ends" (thread 2026-12-12 10:03) | 1966 is not `done` | `kim task after 1851 1966`: V21 `blockedBy=[1966]`, V34 `task` wait `mode=all` from `held` (the hold ends) | `waiting` (`task`) | 대기 — #1966 끝나면 |
| 1851 | | 1966 is `done` | V21 `blockedBy=[1966]`, V16 resume | `ready` | — |
| 23 던전 퀘스트 치트 분리 | `held` (from `running`, 2026-12-11) | still `held` | none needed: a hold without `decider` derives `owner`. One `note` entry records the migration | `held`, decider `owner` | 보류 — 담당: 의장님 — <V15 이유> |
| 1843 EasyRain 재질별 실패 | `held` (from `ready`, 2026-12-11) | still `held` | as 23 | `held`, decider `owner` | 보류 — 담당: 의장님 — <V15 이유> |

- Then the schema migration drops `tasks.wakeAt`, `wakeEverySec`, `wakeNote` and `holdUntil`. It refuses to run while any task has a future `wakeAt` or a `holdUntil` (the rows above must be applied first), so no wake is lost.
- Observation for the lead: 1843's thread says it waits for the chair to submit CL 73301 and 73305 and for material from a colleague. That is waiting on people, which W3 can show as "대기 — 의장님 답" with a `user_action` question; it stays held as instructed.

## 8. Test plan

- `contracts`: `stateLabel` per row of section 5; the decider default; reason cut at 80.
- `ledger` (decide and invariants): each changed and new row (V15 without decider, with each decider form, with `until` refused, by the dispatcher refused; V16 by the decider session, by another session `not-decider`, with an unfinished `blockedBy` going `waiting`; V26 from each source state, `already-waiting`, `running-task`, `wake-repeat-removed`, backlog gate refusal; V34 per kind, cycle refused, `task` without `blockedBy` refused; V35; V36). Every row runs the I1 to I13 checks.
- `waitFor`: one transaction (a refused V34 leaves `blockedBy` unchanged); `--any`; `--clear`; on `waiting` with a `task` wait only V21.
- Wait engine: a `time` wait with a note sets `nextStep` and writes `woken:`; no wake is fired twice across a restart (the release is V12's command id `wait-met:<waitId>`).
- Migration: a dry run prints the table above from live data; a second run changes nothing; the schema step refuses while a future `wakeAt` exists.
- W3: every 5.3a row with Q=1 now `waiting`; the board "review" group and `--asked` read `waiting`.

## 9. Rollout

| Stage | Content | Depends on |
|---|---|---|
| W1 hold meaning | V15 decider and no `until`, V16 caller rule and `blockedBy` rule, V36 in place of the dispatcher's hold, `ledger.holds` derives `decider`, `stateLabel`, board and report wording, `kim hold --decider`, `kim resume` | kim-dual stage 2 landed (same ledger and dispatcher files) |
| W2 waits by people and wakes | V34, V35, `ledger.waitFor`, `kim task after`, `kim task wait`, V26 to `time` waits, V12 note, V27 retired, `fireWakes` removed, migration rows, then the schema drop of the four task fields | W1 |
| W3 questions as waiting | section 6 | W2, open question 1 |

## 10. Open questions for the chair

1. **Should "waiting for your answer" also be `waiting` (stage W3), instead of `running` as today?** Recommendation: yes. NOD 28 already defines `running` as "a live run holds it", and the chair counts an answer as something a task waits for. Cost: about 2 days, after kim-dual's stage 2.
2. **Who may resume a task held for a `person:<name>` decider?** Recommendation: the owner or a coordinator records it (a person has no credential yet); the person's name stays a label, as in dual-execution.md 13.8.
3. **May a session (the claimer of a live external run) park its own task with `kim task wait` or `kim task after`?** Recommendation: yes, for its own task only. It ends its run first (handback), so the task is not `running`, and the wait says why on the board instead of the session holding the task silently.
