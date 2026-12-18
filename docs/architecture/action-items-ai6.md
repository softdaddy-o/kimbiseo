# AI-6 design: the `notice` kind, the `work` source and `settings.actors`

Draft for review (unit AI-6 of action-items.md). Written against ba49a86 (landed). The transition table (section 3) comes first; the code follows from it.

## Executive Summary

- Goal: finish the action-items model. Two kinds exist in the table but have no source yet: `read` (an acknowledgement that blocks nothing) and `work` (a task that waits for a non-autonomous actor). The actor settings (`owners`, `submitters`, `escalation`) exist only as defaults. After AI-6 every kind of `ACTION_KINDS` has a source, `kim todo ack` works, and the actors come from settings.
- Scope: `packages/contracts` (ask kind `notice`, `ActionOrigin` source `task`, `ProjectSettings.actors`), `packages/core/ledger` (open, acknowledge, cancel a notice; one list of the ask kinds that do not block a task), `kim todo` (`--project`, `--actor all`), the `#/todo` page (actor picker). Escalation stays a no-op (section 5).
- Impact: **ledger schema 16** (the `asks.kind` enum gains a value). The migration is a no-op like 14 to 15 (the storage layer replaces the enum CHECK when the collection is defined); an older build refuses a schema-16 database. A restart is needed after it lands.
- Risks: a second place that decides "this ask does not block the task" (today four places test `kind !== 'spec_gap'`). Mitigation: one list, `NON_BLOCKING_ASK_KINDS`, used by all of them (AI-6b).

## Non-Obvious Decisions

1. **A notice has two producers: one call and one rule, not a workflow hook.** The call is `ledger.openNotice`. The rule (the real producer in normal use) is V6: when a result is accepted automatically (`ack = auto`, nobody is asked) and the project setting `noticeOnDone` is true, the transition itself opens a notice "task finished" with the run summary, for the owners. The setting defaults to false, so a default installation opens none and the owner list does not grow.
   The hook on the workflow evaluation is not built. The design of action-items.md says code opens a `notice` "when a workflow ask with `need: read` first holds". No ask of the default workflow has `need: read` (`workflow-default.ts` lists only `accept-result`, `escalation`, `vcs-conflict`, `run-question`, all `decide`), so a hook on the evaluation would never fire in a default installation and could not be tested against real data. AI-6 builds the stored row and its transitions and one producer op, `ledger.openNotice`. The workflow hook is listed as not built (section 5, open 2) and needs a workflow that uses `need: read` first.
2. **A notice is outside I2, like `spec_gap`.** It does not block the task's state and does not take the task's one open-ask slot. The four tests of `kind !== 'spec_gap'` become one list, `NON_BLOCKING_ASK_KINDS = ['spec_gap', 'notice']`; a new kind that must not block is one entry, not four edits.
3. **`work` is derived, never stored** (AI3): it exists exactly while the task is `ready` or `running` and one of its effective assignees is not autonomous. With the default assignee `kimbiseo:auto` there is no `work` item at all, so a default installation shows nothing new.
4. **`settings.actors` is per project and has no invented content.** `ProjectSettings.actors = { owners?, submitters?, escalation? }` (strict, all optional). An item resolves through the project of its task (a milestone question through the project of its milestone); no project, or no key, gives the defaults that exist today (`owners` = `DEFAULT_OWNERS`, `submitters` = the owners, `escalation` = none). No person or chain is written by this work.
5. **`escalate` stays a no-op.** Who may answer a question that is addressed to nobody is an open decision of the chair (#2131). A chain that moves a question between actors would make that decision by code, so `dueActionOf` keeps returning `none` for `escalate` until it is decided. The setting is read and shown; it is not acted on.

## 1. What changes in the data (schema 16)

| Item | Before | After |
|---|---|---|
| `asks.kind` enum | `direction, decision, user_action, result_review, spec_gap` | adds `notice` |
| `asks.noticeKey` | none | nullable text, set only on a `notice`; unique together with `taskId` (a null never collides) |
| `AskKind` in contracts (`ASK_KIND_NAMES`) | five names | six; `ACTION_OF_ASK.notice = 'read'` (the compiler refuses a missing row) |
| `ActionOrigin` | `ask`, `change` | adds `{ source: 'task', taskId, state }` for `work` |
| `ProjectSettings` | no `actors` | `actors: { owners?, submitters?, escalation? }`, each a list of `ActorRef`; `noticeOnDone: boolean` (default false) |
| ledger schema | 15 | 16, migration 15 to 16 does nothing (the CHECK is replaced by `define`) |

Migration test: build a schema-15 database (the 14 to 15 test of `versions.test.ts` is the pattern), copy it, open the copy with the new build, check the version is 16, the old rows read unchanged, a `notice` row can be written, and a value outside the list is still refused; opening the copy with the old build refuses it.

## 2. Notice: rows of the transition table

A notice is a stored ask of kind `notice`: `subject = notice:<key>`, `question` is the text, `options = ['seen']`, `reversible = true`, no `decision`. All rows are decidable in code.

| Row | From | To | When | Who | Conditions | Effect |
|---|---|---|---|---|---|---|
| N1a open by rule (T1) | none | open | the V6 transition (a result accepted automatically, `ack = auto`) of a task whose project has `noticeOnDone = true` | code, inside the V6 transition | the run has a summary; no ask of the task has `noticeKey = done:<runId>` (any status) | one `asks` row in the same transaction as the move to `done`: `question` is the task title and the summary, no assignee (the owners), `noticeKey = done:<runId>`, `subject = notice:<noticeKey>`; the move to `done` does not cancel it (N3 skips the ask its own transition opens) |
| N1 open (T1) | none | open, or none (same key) | `ledger.openNotice({ commandId, taskId, key, text, assignee? })` | owner, a coordinator, or code (the dispatcher) | the task exists and is not `done`; **the key is spent once any ask of the task has `noticeKey = key`, whatever its status (open, answered or cancelled)**: the call then returns that ask's id with `outcome = exists` and writes nothing; `assignee`, if given, passes `askActionFlaw` for a caller that may assign; the caller is not a run (a run may not open a notice: it has `result_review` for its result) | one `asks` row with `noticeKey = key`, `subject = notice:<key>`; event `notice.opened` (`askId`, `noticeKey`); the task state does not change |
| N2 acknowledge (T5) | open | answered | `kim todo ack <id>`, `answerTodo({ ack: true })`, the web "Seen" button | an actor of the item (the stored assignee, else the owners), or the owner or a coordinator | AI4 (`answerRefusal`); the ask is a `notice` (every other kind refuses `not-a-notice`) | `status = answered`, `answer = { acked: true }`, `answeredBy` the principal; event `notice.acked`; no task transition, no state change |
| N3 cancel (T9) | open | cancelled | the task moves to `done` | code, in the same transaction as the move | the notice was open before the move (the ask that the same transition opens is not touched) | `status = cancelled`; the open `spec_gap` of that task is cancelled by the same line (one loop over `NON_BLOCKING_ASK_KINDS`) |
| N4 hold, reopen, cancelled run | open | open | the task is held, reopened, or its run is cancelled | none | none | a notice outlives those; only `done` ends it |
| N5 due | open | open | the clock passes `dueAt` | none | `onDue` is `escalate` only (a notice has no default option and is not cancelled by the clock) | derived overdue as for any item |

**Why a key is spent for good.** The key names the thing the owner is told ("this run finished", "this report is ready"). A notice that was answered was seen; one that was cancelled became moot because its task closed. Telling the same thing again is what the key exists to prevent, so a cancelled notice is the same notice. A new telling needs a new key (for a reopened task, a new run gives a new `done:<runId>`). The rule is decidable from stored properties: one lookup of `(taskId, noticeKey)`.

**Two callers with the same key at the same time** (different command ids, so the command-id replay does not catch them). The guarantee is the unique index on `(taskId, noticeKey)` that `define` puts on `asks`, and not the read before the insert: both callers may find nothing, both insert, the second insert fails with the unique violation and its transaction rolls back. The loser then reads the winner's row and answers as for any repeat: the id of that ask with `outcome = exists`; it writes nothing and raises no event. Two things make this safe: the ledger's writes run in `storage.transaction`, which the storage plugin runs one at a time on its one connection (so the two inserts are ordered, and the loser sees the winner's row or the violation, never both rows); and the index holds even if that ever changed. AI-6b checks the second point instead of assuming it: a test that opens the same key from two calls started together and expects one row, and a migration test that the index exists on a copy of a schema-15 database (if `define` does not add a unique index to an existing table, the 15 to 16 migration creates it).

A notice that the owner never acknowledges stays open. It is counted as an item (a `read` item) and shown last in the order of `ACTION_KINDS`.

## 3. Work: derivation rows

| Row | Fact | Item | Ends |
|---|---|---|---|
| W1 appear (T2) | a task is `ready` or `running` and `effectiveAssignees(task, project)` holds at least one actor that is not autonomous | `work:<taskId>`, kind `work`, `actors` = those actors, `title` = the task title, `origin = { source: 'task', taskId, state }`, `input = none`, `reversible = true` | |
| W2 observe (T4) | the task leaves `ready` and `running` | the item is no longer returned | the next read |

No answer button exists for `work` (completion `observed`); the item links to the task.

## 4. Units

| Unit | Content | Tests |
|---|---|---|
| AI-6a | `ProjectSettings.actors`; `todoOf` resolves actors through the item's project; `kim todo --project`, `--actor all` (owner and coordinator only); `#/todo` actor picker (read from the settings, `me` default) | settings strictness; defaults equal today's output; the equality test of the owner turn still passes |
| AI-6b | schema 16; `notice` kind; `NON_BLOCKING_ASK_KINDS`; `ledger.openNotice`; the V6 producer and `noticeOnDone`; ack path; cancel on `done` | N1a to N5 row by row, the V6 producer end to end (a run ends with a result, the task is done, one notice is open, `kim todo ack` closes it, a repeat opens none); migration test on a schema-15 copy; a test that lists every writer of `asks` |
| AI-6c | `work` source and `ActionOrigin.task`; `kim todo` and the page draw it | W1, W2; default assignee gives no item |
| AI-6d | close #2037 and #2039 against this design; the M25 success definition checked | a written check list in #2131 |

## 5. Open (not decided by this work)

1. **Who may answer a question that is addressed to nobody.** Today any caller of the user class may, recorded by name (`answerRefusal` applies only to a question with an `assignee`). Until the chair decides, `escalate` does nothing and no chain is configured.
2. **The workflow hook for `need: read`.** Needs a workflow definition that uses it. Until one exists, notices come from `ledger.openNotice` only.
3. **`owners` per project or one list for the installation.** Built per project (decision 4) because the assignee model is per project; a single global list is a smaller change if the chair prefers it.
