# Held and Waiting

Design for task #1977. Status: W1 implemented (section 9.1); W2 implemented without the schema drop (section 9.2); W3 is a proposal. It changes the meaning of `held` (V15, V16), turns a wake into a `time` wait (V26, V27, V12), lets a person put a task into a wait (V34, V35) with a precedence command over V21, ends the dispatcher's start-failure hold through V11, and states the board and report wording. Rule numbers continue the core numbering (V29 to V31 are vcs-conflicts.md; V32 and V33 are set-tier and release-import-hold).

## Executive Summary

- **Goal.** `held` and `waiting` must mean what the chair reads on the board. Today task 189 (a 03:00 build wake) and task 1851 (after task 1966 frees the editor) both show as held, because the ledger gives a person no way to say "wait for X": a person can only hold (V15), and a wake is a set of task fields that sits inside any state. Chair: "Most of these are waiting."
- **Rule.** `held` = a person deliberately stopped the task, with a reason and a **resume decider** (who decides to start it again). Everything that waits on a condition is `waiting`, with exactly one open wait (I1, I4) that says what it waits for: a time, other tasks, a resource lease, a file, an external signal, a judgment or a VCS conflict.
- **Scope.** (1) V15 needs a reason and takes a decider; code never holds a task (the dispatcher's start-failure hold becomes V11, as `model.ts` already plans). (2) A wake is a `time` wait; the task fields `wakeAt`, `wakeEverySec`, `wakeNote` and `holdUntil` go away and V27 is retired. (3) V34 `set-wait` (kinds `time` and `task`) and V35 `clear-wait` for the owner or a coordinator. (4) `kim task after <id> <other...>` sets `blockedBy` (V21) and the `task` wait in one transaction. (5) One shared exit rule: a task that leaves a wait or a hold with an unfinished predecessor waits for it instead of becoming `ready`. (6) One derived label function for the board, the CLI and the reports. (7) A migration of the four held tasks. (8) An optional later stage that reverses NOD 6 so "waits for an answer" is `waiting` too (open question 1).
- **Impact.** 189 shows "waiting — until 03:00", 1851 "waiting — until #1966 is done", 23 and 1843 "held — decider: owner — <reason>" (on the Korean board, the chair's own wording from task 1977, through the locale; section 5). A coordinator says "1851 after 1966" with one command, and the task starts by itself when 1966 is done.
- **Risk.** (a) Removing four task fields touches at least 10 source files (section 9) and a storage migration. (b) A wake on a running or waiting task, accepted today, is refused (none exists now). (c) Export (`export-since.ts`, the portable task file) carries no wait, `blockedBy` or decider: an exported waiting task is written as `ready` with a `system` entry, as today; the entry will now name what it waited for. (d) The optional stage W3 reverses NOD 6 and changes I4 to I6.

## Non-Obvious Decisions

1. **The wait row is the one record of "what it waits for".** The `waits` table already has the kinds `time`, `task`, `lease`, `file`, `external`, `judgment`, `composite` (and `vcs` from vcs-conflicts.md). The only addition is an optional `note` on a `time` wait. A wake creates a `time` wait instead of writing task fields.
2. **The decider is in the hold transition, not on the task.** NOD 28: a task never keeps its own copy of a worker name. V15 evidence already carries the reason; it now also carries `decider`. `ledger.holds` (`holdOrigin`, `packages/core/ledger/src/index.ts:772`) already derives who held a task and why from the transition log; it derives the decider the same way. A hold written before this rule has no decider and derives `owner`, so old holds need no write.
3. **Code never holds; the start-failure hold becomes V11.** The dispatcher holds a task after `maxStartFailures` failed starts (`dispatcher/src/index.ts:655`); `model.ts:382` already says this "goes away when V11 replaces it". V11 gives `waiting` + a `judgment` wait. This design extends V11 to start from `ready` for that case, so the task is "waiting for a judgment", not held, and nothing new is invented. The tracker's hold on disconnection stays a hold (an external person removed the link), with decider `owner`; nothing else changes for the tracker (Jira maps `waiting` and `held` to no status, `plugins/tracker/jira/src/mapping.ts:37`).
4. **A hold has no end time.** V15's `until` goes away. "Stop until Monday" is a `time` wait; "stop until I say so" is a hold. No task has `holdUntil` set today.
5. **A wake on a task that is already waiting is refused.** Today it only writes a thread entry, a reminder that shows nowhere. A second condition would need a `composite` wait with an intent (any or all) a wake cannot state. The answer names the open wait.
6. **Recurring wakes are dropped.** `wakeEverySec` repeats a task on a schedule, which `schedules/*.json` already does. No task uses a repeating wake today (checked 2026-12-12: one task has a wake, 189, one-time).
7. **One exit rule for every way out of a wait or a hold.** V21 alone sets `blockedBy` but leaves a `ready` task `ready`; the dispatcher then skips it every round while the board says "next". Rule **X** (section 3.1) sends a task that would become `ready` with an unfinished predecessor into a `task` wait instead. V12, V16, V26c and V35 all use it, so the state and the board agree.
8. **People set only `time` and `task` waits.** `lease` waits belong to the grant flow (the lease ids and their owner are the resource manager's facts), and `external`, `file` and `judgment` waits to the code that knows the signal. Letting a person type them would be a second way to record a grant or a signal.
9. **A session parks its own task by ending its run with a wait.** A task with a live run is `running` (NOD 28), and V34 does not start from `running`. A session that must wait ends its run through the existing V8 (`run-end:wait`), as `kim handback --wait-for <...>` (a dual-execution.md X11 option). A time with a `--note` needs `--for owner|task`, as V26; `owner` sets the assignees in the step that ends the run and is for the owner or a coordinator (else `wake-not-owner`). No new actor rule is needed.

## 1. Definitions

| State | Means | Exactly when | Who ends it |
|---|---|---|---|
| `waiting` | the task waits for a condition code can decide | 1 open wait, not held (I4) | code (V12 when the condition holds, V13 at expiry), or the owner or a coordinator (V35) |
| `held` | a person stopped it on purpose | `heldAt` set; V15 evidence has `reason` and (derived) `decider` | the decider, the owner or a coordinator (V16) |

- **Resume decider** (`decider`): a worker id in the NOD 28 format: `owner`, `person:<name>` (1 to 64 characters, no spaces) or `session:<principal>` (a coordinator is a session). Default `owner`.
- **Who may resume (V16):** actor `user` (the owner, or a judgment run relaying a user entry, which is recorded as `user` with `via`, as V14 does today), any `coordinator:<guid>`, or the decider itself when it is a session principal. A judgment run acting as itself cannot resume. A `person:<name>` has no credential (dual-execution.md 13.8 question 2): the owner or a coordinator records the resume.

## 2. Wait kinds and what they show

| Kind | `on` | Created by | Released by (5.2, unchanged unless noted) |
|---|---|---|---|
| `time` | `{at, note?}` (note added, at most 500 characters) | V8, V26, V34 (V34 without a note) | `now >= at`; V12 then sets `nextStep = {kind: work, text: note}` when a note exists (what V27 did) |
| `task` | `{mode: all \| any}`, targets `blockedBy` | V8, V34, rule X | the `blockedBy` tasks are done |
| `lease` | `{leaseIds}` | the grant flow (a resource, an editor, a machine) | every lease granted |
| `judgment` | `{question}` | V11 (now also from `ready` on start failures) | a judgment run |
| `file`, `external`, `composite` | unchanged | unchanged | unchanged |
| `vcs` | vcs-conflicts.md 4.1 | V29w | `recheck` says cleared |

## 3. Transitions (5.3)

### 3.1 Rule X (shared exit rule)

When a transition would end in `ready` with no open wait and no open question, and `blockedBy` holds a task that is not `done`: it ends in `waiting` with a new `task` wait (`mode=all`, `span = spanMin`, `onExpire = recheck_extend`) instead. Rows that use it: V12, V16, V26c, V35, and V33 is not affected (it goes to `backlog`). The 5.3a row is V8's (W=1, Q=0).

### 3.2 Rows

Changed rows replace the existing ones; new rows are added. "owner" is `user`; "coordinator" is `coordinator:<guid>`.

| # | From | Event | Condition (decided by code) | To | Actor | Recorded |
|---|---|---|---|---|---|---|
| V11 (extended) | `running`, or `ready` on start failures | run end as today; or the dispatcher's start of a run failed `maxStartFailures` times in a row | from `ready`: `rev` matches, no live run | `waiting` + 1 `judgment` wait (as today). The dispatcher's V15 for start failures is removed, and `dispatcher` leaves the `hold` actor list | dispatcher | evidence `{reason: start-failed, failures, lastReason}` |
| V14 `hold` (changed) | `running` (1 open question) | `answer` with `hold` | as today | `held`; the evidence gets `reason = "answer to <subject>"` and `decider = owner` | user | as today |
| V15 (changed) | not done | `hold` | evidence `{reason, decider?}`: `reason` non-empty, at most 500 characters; `decider` a worker id or absent (`owner`). `until` is refused `hold-until-removed` (use a `time` wait). A run holding the task is cancelled as today (S3) | `held` (`heldFrom`, `heldAt`). Open waits and questions remain | owner, coordinator, judgment run relaying a user entry (actor `user`), tracker synchronization (decider `owner`) | the transition evidence is the one record of reason and decider; a `task.held` event |
| V16 (changed) | `held` | `resume` | the caller rule of section 1, else `not-decider`. `hold-expired` is removed | open wait → `waiting` (times corrected as today); open question → as today; else `ready`, through rule X | user, coordinator, decider session | as today |
| V26 (changed) | `backlog`, `ready`, `held`, `done` | `set-wake` | evidence `{at, note?, for?}`, `at` later than now (`wake-in-past`); a `note` needs `for` (`wake-for-required`): `owner` assigns the task to the owner in the same transition (only by the owner or a coordinator, else `not-owner`, as V25), `task` leaves the assignees; who a reminder is for is never read from its text; `everySec` refused (`wake-repeat-removed`). From `backlog`: the V2 gate passes (else its refusal). From `held`: the caller passes the V16 rule (so a judgment run acting as itself is refused `not-decider`), and the hold ends in the same transaction. From `done`: as V18 (a reopen with a user entry). `waiting` is refused `already-waiting` (the answer names the open wait); `running` is refused `running-task` | `waiting` + 1 `time` wait (`until = at`, `span = max(at − now, spanMin)`) | user class, judgment run (not from `held`) | one `note` entry `wake <at>: <note>`, a `task.wake.changed` event; `rev` raised |
| V26c (changed) | `waiting` with an open `time` wait | `set-wake` with `clear` | the open wait is `time` | the wait `resolution=cancelled`; `ready` through rule X | user class, judgment run | one `note` entry, a `task.wait.cleared` event |
| V27 | — | — | **retired.** A due `time` wait is released by V12 in the wait engine (`dispatcher/src/waits.ts`); `fireWakes` and the `wakeDue` filter are removed after the migration (section 7) | — | — | — |
| V12 (extended) | `waiting` | `wait-met` | as today | `ready` through rule X; for a `time` wait with `note`, `nextStep = {kind: work, text: note, by: dispatcher, at}` and one `system` entry `woken: <note>` with a `task.woken` event (what V27 wrote) | dispatcher | as today |
| V34 (new) | `backlog`, `ready`, `held` | `set-wait` | `ledger.setWait`. Actor owner or coordinator, else `not-owner`. Evidence `{kind, on, reason}`: `kind` is `time` (`on = {at}`, `at` later than now; a `note` is refused `wake-for-required`: a reminder is V26) or `task` (`on = {mode}`, `blockedBy` not empty and not all done, else `nothing-to-wait-for`). From `backlog`: the V2 gate. From `held`: the V16 caller rule, and the hold ends. `running` is refused `running-task` (a session ends its run with V8, decision 9) | `waiting` + 1 wait (`span`, `until`, `escalateAfter` as 5.2) | owner, coordinator | one `note` entry `waits for <label>: <reason>`, a `task.wait.set` event; `rev` raised |
| V35 (new) | `waiting` | `clear-wait` | `ledger.clearWait`. Actor owner or coordinator. Evidence `{reason}` | the open wait `resolution=cancelled`; `ready` through rule X (a cleared `task` wait whose `blockedBy` is still unfinished is refused `still-blocked`; clear `blockedBy` first) | owner, coordinator | one `note` entry, a `task.wait.cleared` event; `rev` raised |
| V35u (new) | `waiting` with an open `task` wait, or an open `composite` wait with at least one `task` part | `clear-wait` with `clearBlockedBy: true` | `ledger.clearWait` from `waitFor --clear`. Actor owner or coordinator. Evidence `{reason, clearBlockedBy: true}` | in one plan: `blockedBy=[]`; the open wait `resolution=cancelled`; then the parts that are not `task` decide the state: none left → `ready` (rule X has nothing to do); one left → `waiting` with a new wait of that part's kind and `on`; two or more → `waiting` with a new `composite` wait of the same `mode` and those parts. A new wait keeps the cancelled wait's `createdAt`, `span`, `until` and `escalateAfter`, so clearing the precedence never resets the escalation clock | owner, coordinator | one `note` entry, `task.wait.cleared` and `task.blockedBy.changed` events; `rev` raised |

- **`kim task after`** calls `ledger.waitFor({taskId, after: [ids], mode, reason})`, one transaction:
  - `backlog`, `ready`, `held`: V21 (adds the ids to `blockedBy`), then V34 with `kind=task`.
  - `waiting` with an open `task` wait: V21 only (the wait is re-decided with the new `blockedBy`, as today).
  - any other `waiting`: `already-waiting`.
  - `running`: refused `running-task` (V21 refuses a running task today, `decide.ts:433`).
  - `--clear`: when the open wait is a `task` wait, only V35u (the row above), which cancels the wait, empties `blockedBy` and goes to `ready` in one plan; on a `composite` wait with a `task` part, also V35u, which drops only the `task` part and keeps the task waiting on what remains (a time, a lease, a signal), because the owner who clears a precedence did not ask to drop the other conditions; otherwise V21 with an empty list. Neither V35's `still-blocked` nor V21's `task-wait-needs-blockedBy` (`decide.ts:441`) can be hit.
  - A refusal of any step leaves nothing written.
- 5.3a rows: V11 from `ready` is V11's row (W=1, Q=0). V15 and V16 keep their W and Q columns. V26 and V34 are V8's row. V35, V26c and V12 are V12's row, or V8's when rule X applies. No invariant decision changes: every new wait comes with `waiting`, and the sources `backlog`, `ready`, `done` have W=Q=0 before it.

## 4. CLI

| Command | Transition | Notes |
|---|---|---|
| `kim task after <id> <otherId...> [--any] --reason <text>` | `ledger.waitFor` (V21 + V34) | `--any`: ready when one of them is done |
| `kim task after <id> --clear --reason <text>` | V35u (or V21 when no `task` wait is open) | |
| `kim task wait <id> --until <time> [--note <text> --for owner\|task]` | V26 | `<time>` is ISO or local `HH:MM` (the next such time). `kim wake` stays an alias for one release, then prints the new name |
| `kim task wait <id> --clear --reason <text>` | V35 (or V26c) | |
| `kim hold <id> --reason <text> [--decider owner\|person:<name>\|session:<principal>]` | V15 | `--decider` default `owner` |
| `kim resume <id>` | V16 | `not-decider` for anyone else |

## 5. Board, CLI and report wording

The Korean texts the chair asked for on task 1977 (for example the board's words for "waiting — until 03:00", "waiting — until #1966 is done" and "held — decider: owner — reason") are the translations of these English keys in the private locale, like every other board text (`T()` in `apps/server/src/web`); the public tree carries no Hangul (public gate). One pure function in `contracts`, `stateLabel(task, openWait, openAsk, hold)`, with `hold` from `ledger.holds`, returns `{state, text}`. The web board, `kim ls`, `kim show`, `kim report away` and `kim report progress` print it and keep no wording of their own (NOD 25). A key is always written out in `state-label.ts`, and what changes is a value: a time, an actor (`{who}`), or another label (`{say}`, for the parts of a wait), so the page puts each of them in words by itself and no key is built at run time. Times are local (KST) `HH:MM` within the next 24 hours, else `MM-DD HH:MM`.

| Case | Text (English key) |
|---|---|
| `time` | waiting — until 03:00 |
| `task`, one | waiting — until #1966 is done |
| `task`, all | waiting — until #1966 and #1851 are done |
| `task`, any | waiting — until #1966 or #1851 is done |
| `lease` | waiting — until <resource> is free |
| `vcs` | waiting — until <path> is released (#<task>) |
| `judgment` | waiting — for a judgment |
| `external` | waiting — for a signal from <source> |
| `file` | waiting — for file <name> |
| `composite` | "and" or "or" |
| held | held — decider: owner — <reason> |
| held, person | held — decider: <name> — <reason> |
| held, session | held — decider: session <id8> — <reason> |
| held, no reason (old holds) | held — decider: owner — (no reason) |
| question (only after W3) | waiting — for your answer |

Reasons longer than 80 characters are cut on the board with "…"; `kim show` prints them whole. The exporter's `system` entry for a `waiting` task (`export-since.ts:130`) uses the same text.

## 6. Optional stage W3: reverse NOD 6 (questions as waiting)

- Today a task with an open question is `running` with no run (NOD 6, I5). It is consistent with I6 ("`running` and 0 questions ⇔ run evidence") but not with how the chair reads the board: an answer is something a task waits for. NOD 28's "running means a live run holds it" also reads more simply without the exception.
- Change: I4 becomes "`waiting` ⇔ (1 open wait or 1 open question) and not held"; I5 "1 open question ⇒ `waiting` or `held`"; I6 "`running` ⇔ the last V4 evidence has a run and no run-end came after". I3 stays, so one row is still the source of truth. 5.2's "no `ask` wait kind" stays true: the question row is still the record, only the task state changes. V5, V9, V13e, V29a go to `waiting`; V14 starts from `waiting`; V16 resumes an open question to `waiting`. Readers that test `running` plus an open question (the board's "review" group, `kim ls --asked`, reports) test `waiting`. A migration moves every `running` task with an open question (none on 2026-12-12).
- It touches the same ledger and dispatcher code as kim-dual's stage 2 and goes after it. Asked as open question 1.

## 7. Migration of today's data (2026-12-12)

Rows are ordinary transitions with actor `coordinator:<guid>` and evidence `{via: "#1977", reason}`. They run as the **first step** of the W2 deploy, before `fireWakes` is removed, and each condition is checked again at run time.

| Task | Now | Condition at run time | Transitions | After | Board |
|---|---|---|---|---|---|
| 189 (engine build publishing) | `held` (from `ready`, 2026-11-19), wake 2026-12-12T18:00Z with a note | the wake is still in the future | V26 from `held` (the hold ends): `time` wait `{at, note: <wakeNote>}` | `waiting` (`time`) | waiting — until 03:00 |
| 189 | | the wake is past and not fired | none by the migration: one dispatcher round runs first (V27 and `fireWakes` still exist at this deploy step) and fires it | whatever V27 left | — |
| 189 | | the wake already fired (expected: today's V27 resumes it at 18:00Z, long before W2 ships) | none | whatever V27 left | — |
| 1851 (Niagara precompile) | `held` (from `running`, 2026-12-12), "resume after 1966 ends" (thread 2026-12-12 10:03) | still `held`, 1966 not `done` | `ledger.waitFor(1851, [1966])`: V21 `blockedBy=[1966]`, V34 `task` wait from `held` (the hold ends) | `waiting` (`task`) | waiting — until #1966 is done |
| 1851 | | still `held`, 1966 `done` | V21 `blockedBy=[1966]`, V16 resume | `ready` | — |
| 23 (dungeon quest cheat split) | `held` (from `running`, 2026-12-11) | still `held` | none: a hold without `decider` derives `owner`; one `note` entry records it | `held`, decider `owner` | held — decider: owner — <V15 reason> |
| 1843 (EasyRain material failures) | `held` (from `ready`, 2026-12-11) | still `held` | as 23 | `held`, decider `owner` | held — decider: owner — <V15 reason> |

- **What the migration means for 189 now.** Its wake fires at 03:00 KST tonight under today's V27, which resumes it from `held`. So the 189 row is the planned path for the same case later; today's board fix for 189 comes from the wake firing.
- The schema step then drops `tasks.wakeAt`, `wakeEverySec`, `wakeNote` and `holdUntil`. It refuses to run while any task has a non-null `wakeAt` or `holdUntil` (future or past), so no wake is lost between the code deploy and the migration.
- Observation: 1843's thread says it waits for the chair to submit CL 73301 and 73305 and for material from a colleague. That is waiting on people; after W3 it could be a `user_action` question ("waiting — for your answer"). It stays held as instructed.

## 8. Test plan

- `contracts`: `stateLabel` per row of section 5; decider default; reason cut at 80; no reason on an old hold.
- `ledger` (decide and invariants), each row with the I1 to I13 checks after it:
  - V15 without decider, with each decider form, with `until` refused, by `dispatcher` refused.
  - V16 by the owner, a coordinator, the decider session, another session (`not-decider`), a judgment run as itself (refused); rule X when `blockedBy` is unfinished.
  - V26 from each source state; `already-waiting`, `running-task`, `wake-repeat-removed`, the backlog gate refusal, from `held` by a judgment run refused.
  - V34 `time` and `task`; `task` with all predecessors done refused; any other kind refused; `running` refused.
  - V35 with rule X; `still-blocked`.
  - V11 from `ready` on start failures; V14 `hold` writes reason and decider.
- `waitFor`: one transaction (a refused V34 leaves `blockedBy` unchanged); `--any`; `--clear` on a `task` wait whose predecessor is not done succeeds through V35u (`ready`, `blockedBy=[]`); `--clear` on a `composite` wait: `{all: [task, time]}` gives a `time` wait with the old `until` and `escalateAfter`, `{any: [task, lease, time]}` gives a `composite any` of `lease` and `time`, and `{all: [task]}`-only parts give `ready`; `running` refused.
- Wait engine: a `time` wait with a note sets `nextStep` and writes `woken:`; no wake fires twice across a restart.
- Migration: a dry run prints section 7 from live data; a second run changes nothing; the schema step refuses while any `wakeAt` or `holdUntil` is non-null.
- Dispatcher: start failures at the cap give V11 (`waiting`, `judgment`), never `held`; after a judgment `met` sends the task back to `ready` and the starts fail again, the second V11 opens a new judgment wait (the escalation clock of 5.2 then reaches the owner) and never cycles silently.

## 9. Rollout

| Stage | Content | Depends on |
|---|---|---|
| W1 hold meaning | V15 decider and no `until`, V16 caller rule, rule X in V12 and V16, V11 from `ready` (the dispatcher's hold removed), V14 hold reason, `ledger.holds` derives `decider`, `stateLabel`, board and report wording, `kim hold --decider`, `kim resume` | kim-dual stage 2 landed (same ledger and dispatcher files) |
| W2 waits by people and wakes | V34, V35, `ledger.waitFor`, `kim task after`, `kim task wait`, V26 to `time` waits, V12 note, then (deploy order) the migration rows, removal of `fireWakes` and V27, and the schema drop | W1 |
| W3 (optional) | section 6 | W2 and open question 1 |

### 9.1 W1 as built

- **Events and rows.** A new event `start-failed` (actor `dispatcher`, evidence `{failures, lastReason}`) is row `V11s` of the table (rule V11, `ready` to `waiting` with a `judgment` wait; the transition evidence also records `reason: start-failed`). The dispatcher's two holds are gone: the start-failure hold becomes `start-failed`, and the hold after `retry-exhausted` is removed because the ledger's default `exhaustion` is now `judgment` (the host already used it; `reject` stays for a ledger used without a dispatcher). `hold-expired` keeps its name for stored rows but no actor may send it, and row V16x is removed: no hold has an end time any more.
- **Rule X and `any`.** Rule X is not applied when the wait that V12 releases is itself on the predecessors (a `task` wait, or a `composite` of mode `all` with a `task` part): that wait already decided them, and for a `task` wait of `mode=any` one finished predecessor is enough. A `composite` of mode `any` can be released by another part, so rule X applies to it. Rule X applies to every other V12 release, to the judgment verdict `met` (V12j) and to V16.
- **Resume caller.** The decider matches only a proven session principal (`session:<guid>` equal to the caller); a `declared:` or unknown caller never resumes as the decider.
- **Wakes until W2.** Setting a wake on a held task (V26) already passes the V16 caller rule (`not-decider` otherwise, a judgment run included), because V27 resumes the task when the wake fires. A wake set before the hold still resumes it when it fires; W2 removes this (the wake becomes a `time` wait, which V12h closes while the task stays held).
- **The judgment run's `hold`.** The thread site's `hold` op stays a hold by actor `judgment` with decider `owner` (an `until` in the op is refused `hold-until-removed`); relaying it as `user` with `via`, as `answer` does, is left for later.
- **Wording.** `stateLabel` returns the English `key` with `{name}` slots, its `vals` (a string, or `{at}` for a time the reader formats) and the filled `text`, so the web page translates the key through the locale and formats the time locally. A new ledger query `stateLabels({taskIds?})` gives it for every waiting and held task (the board reads it once per refresh); `holds` takes an optional `taskId`. `kim show` prints a `status:` line, `kim ls` a `[<status>]` suffix, and the progress report's blocked rows carry `text` and `status` (the web report shows `status` when present).

### 9.2 W2 as built

- **Rows.** V26 is four rows: `V26` (set: `backlog`, `ready`, `held`, `done` to `waiting` with a `time` wait `{at, note?}`), `V26c` (clear: the open `time` wait is cancelled, then rule X), `V26l` (clear a wake still in the old task fields: the fields are emptied, state and `rev` unchanged), and V27 is retired (`wake` has no actor; the row is gone). `V34` is `set-wait` (`time` or `task`), `V35` is `clear-wait` (rule X; `still-blocked` while a `task` wait has an unfinished predecessor), `V35u` is `clear-wait` with `clearBlockedBy` (section 3). `set-wait` and `clear-wait` are for the owner or a coordinator; `set-wake` stays open to any caller, with the V16 caller rule from `held`.
- **Wake fields.** No code writes `wakeAt`, `wakeEverySec` or `wakeNote` any more: V26 sets the `time` wait and empties them in the same patch. The dispatcher's `fireWakes` step is removed with the code; the wait engine releases a due `time` wait (V12), and a note on it becomes the next work step with a `woken: <note>` thread entry and a `task.woken` event.
- **Deploy order changed.** Section 7 planned the migration before `fireWakes` was removed. As built they are one release, so the migration runs right after the code deploy: `kim task migrate-wakes` (dry run) then `kim task migrate-wakes --apply`. A future wake becomes a `time` wait at the same time; a past wake becomes a `time` wait one minute from now (in place of "one dispatcher round fires it"); a repeating wake, or a task that is `waiting` or `running`, is reported and left. A second run changes nothing. Until it runs, an old wake does not fire, and `kim task wait <id>` shows it as an old wake.
- **Task 189.** Its wake (2026-12-12T18:00Z) is fired by today's V27 before W2 ships, as section 7 expects. If an old wake is still past and unfired when the migration runs, that row becomes a `time` wait one minute later and the task starts; check `kim task migrate-wakes` before `--apply`.
- **CLI.** `kim task wait <id> --until <time> | --in <duration> [--note <text> --for owner|task]` (V26); `kim task wait <id> --clear` clears the wake (V26c, or the old fields), `--clear --reason <text>` cancels any open wait (V35). `kim wake` is the old name with `--at`; `--every` is refused on both. `kim task after <id> <other...> [--any] --reason <text>` and `--clear --reason <text>` call `ledger.waitFor`.
- **Review fixes and known limits.** From the review: V34 refuses a `done` task (`done-task`; only V26 reopens one); `waitFor` checks the owner rule before its V21 routes and refuses `wait-mode-differs` when `--any` does not match the open `task` wait; a wake met while the task is held keeps its note as the next step; V35u gives the kept wait an empty label. Left as they are: V26 and V26c stay open to any caller as the spec says, so a session can clear a `time` wait that the owner set with V34; a held task with an open wait cannot have that wait cleared (`no-wake`, `not-waiting`) until it is resumed; `waitFor --clear` on a `composite` without a `task` part and a leftover `blockedBy` is refused by V21; the migration's dry run does not predict a refusal by the backlog gate or by an open question on a held task, and a `ready` task with a future old wake becomes `waiting` until that time (under V27 it stayed `ready`).
- **Ending a judgment wait (#1993).** A run that ends failed or stopped by a policy or guard (V11), or a start that keeps failing (V11s), leaves the task in a `judgment` wait. Before W2 nothing but the judgment run could end it: a wake was refused `already-waiting`, a hold and resume went back to `waiting` (V16 follows the open wait), and a claim was refused `not-ready:waiting`. V35 ends a wait of any kind, so the owner or a coordinator runs `kim task wait <id> --clear --reason <text>`: one transition `waiting` to `ready` (rule X), with the caller and the reason in the transition and its trace, and the next round or claim picks the task up. A bare `--clear` on a wait that is not a wake is refused with that hint (unless an old wake in the task fields is left, which it then clears); on a held task the CLI says to resume first, because V35 ends the wait of a `waiting` task only. The test in `apps/server/test/worker-claim.test.ts` drives the live path: the session run ends with outcome `policy`, a dispatcher round applies V11, then the sequence above, the clear, and a new claim.
  - Known limit: the clear does not reset the retry budget. The run attempt counts every run of the task, so after a V11 for `retries-exhausted` one more transient failure sends the task back to a judgment wait without a back-off retry (a judgment `met`, V12j, behaves the same). After a `policy` V11 nothing stops the next run from using the same model: clearing is the owner's decision. Counting attempts from the last V35 or V12j is a possible follow-up.
- **Not in W2.** The schema drop of `wakeAt`, `wakeEverySec`, `wakeNote` and `holdUntil` (and the `wakeDue` filter) is stage W2b, after the migration has run live; it refuses while any of them is non-null. Until then the readers below still show an old wake when one is left, and new wakes show through the state label and the waits list.

Readers of the removed fields that W2 changes: `packages/contracts/src/modules/ledger.ts` (TaskView fields, the `wakeDue` find filter), `packages/core/ledger/src/{decide,index,model}.ts` and the storage migration (with `old-database.test.ts`), `packages/core/dispatcher/src/index.ts` (`fireWakes`), `packages/core/reports/src/index.ts` (`holdUntil` in blocked rows and text), `apps/cli/src/{main,wake}.ts`, `apps/server/src/chat-page.ts`, `packages/core/reports/src/overview.ts` (the scheduled wakes section, which still describes V27 effects for an old wake until the migration runs), `apps/server/src/web/{report-logic,board-view}.ts`. A grep for `wakeAt|wakeEverySec|wakeNote|holdUntil|wakeDue` must be empty outside the migration afterwards.

## 10. Open questions for the chair

Status (2026-12-12): the recommendations below are the **defaults pending the chair**; the design and its stages assume them until the chair answers (task 1977).

1. **Reverse NOD 6, so a task that waits for your answer is `waiting` instead of `running` (stage W3)?** Recommendation: yes. The board then reads the way you described ("most are waiting"), and `running` means only "someone is working on it now" (NOD 28). Cost: about 2 days, after kim-dual's stage 2. (Default: yes.)
2. **Who may resume a task held for a `person:<name>` decider?** Recommendation: the owner or a coordinator records it (a person has no credential yet); the name stays a label, as in dual-execution.md 13.8. (Default: the owner or a coordinator records it.)
3. **Drop repeating wakes (`every 1d`) and use schedules for recurring work?** Recommendation: yes. No task uses one today, schedules already create a task per slot, and a repeating wake cannot be a single `time` wait. (Default: yes.)
