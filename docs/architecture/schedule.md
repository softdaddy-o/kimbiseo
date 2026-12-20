# Schedule: planned dates, derived lateness and the schedule dashboard (#2163 M28)

Status: design draft, no code. Written against main `40c7af4`. Schema and transition table come first (section 1 and 2); the surfaces follow from them (section 4). Owner direction: [../direction.md](../direction.md) Part A (the owner asked for a dashboard that shows the whole schedule as a Gantt chart and the completion and report dates of the main tasks, without a request for a report).

## Executive Summary

- Goal: give projects and milestones a planned start, a planned end and a report date, and show them (with the real state of the work) on a web first page and in `kim schedule`.
- Change: one new ledger table `schedules` (typed columns, one row per project or milestone), one write command `ledger.setSchedule`, one read `ledger.schedules`, one pure function `scheduleOf` that derives the state of a row. Nothing derived is stored.
- Surfaces: `kim schedule` (list, `set`, `clear`), a web page `#/schedule` that is also the first page, and a schedule part in `kim report progress`. The CLI and the web call the same operations (core.md NOD 25).
- Impact: ledger schema (one table, one migration). `putProject`, `putMilestone` and the roadmap import are not changed.
- Risk: a project has no event when its status changes (`putProject` writes none), so the actual end of a project is not derivable from events (section 3). The design derives a project's actual end from its milestones and leaves a project with none as "end unknown".

## Non-Obvious Decisions

1. **A separate table, not columns on `projects` and `milestones`.** Every writer of the owner rows is listed in section 3 (F8): `putProject` and `putMilestone` replace the whole row, `insertMilestone` shifts `order` of later rows, the spec writers (`elicit.ts`) update spec columns, and `editProject` and `editMilestone` update only `title` and `goal`. A column would have to be carried or cleared by the replace writers and guarded in the others. A table keyed by owner has one writer (`setSchedule`), and no writer of F8 touches it. The read views still show the schedule next to the project or milestone (a join in the query), so the user sees "fields of the milestone".
2. **Timestamps, not dates.** Values are UTC instants (ISO 8601). A day-level plan is a timestamp at the start of the owner's day in the configured timezone; the timezone is a display setting, never stored with the value. This keeps one comparison rule with `now`.
3. **Late, upcoming and in progress are never stored.** They are computed from the planned values, the status and the event history by one pure function (`scheduleOf`), with the clock passed in. A stored "late" would be a second source that goes stale the moment time passes.
4. **Actual start and actual end are derived from events, not new fields.** The milestone events `milestone.status_changed` (`from`, `to`) already record when a milestone became `active` and `done` (`packages/core/ledger/src/index.ts:1152`, `taskId` = `milestone:<id>`). A project has no such event (finding F1). The design does not add an event to `putProject` in M28; it derives a project's actual end from its milestones (rule P3) and shows "unknown" otherwise.
5. **One report date per owner row.** `reportAt` is the next date the owner expects a report. How often reports repeat is the report policy of M31, not a schedule field; M31 moves `reportAt` forward after a report is delivered through the same `setSchedule`.
6. **Revision on every write.** `setSchedule` compares an expected revision, so two writers (the owner at the web and a coordinator) cannot overwrite each other silently. This is the pattern of `editProject` (`expect` and `stale`).
7. **No backfill.** An owner row without a schedule row is `unscheduled`. Dates are never read out of the free `goal` text.

## 1. Schema

### 1.1 Table `schedules` (ledger namespace, schema version +1)

| Column | Type and range | Meaning |
|---|---|---|
| `ownerKind` | `project` or `milestone` | what the row belongs to |
| `ownerId` | non-empty string | the project id, or the milestone id (`<project>/<name>`) |
| `plannedStartAt` | UTC instant or null | start of the planned interval |
| `plannedEndAt` | UTC instant or null | end of the planned interval (exclusive) |
| `reportAt` | UTC instant or null | the next date the owner expects a report |
| `revision` | integer, at least 1 | +1 for each write that changes a value |
| `updatedAt` | UTC instant | time of the last change |
| `updatedBy` | actor string | who changed it |

Key: (`ownerKind`, `ownerId`), unique. A row exists only when at least one of the three instants is set; clearing the last one deletes the row (revision history stays in events, 1.3).

Invariants:

| Id | Rule |
|---|---|
| SC1 | `plannedStartAt <= plannedEndAt` when both are set |
| SC2 | the owner exists (`projects.id`, `milestones.id`), and `ownerKind` matches. Exception: a write that only clears (every key null) is accepted for a missing owner, so an orphan row can always be removed (SC-T6) |
| SC3 | a value is a valid instant, at least 2000-01-01 and at most 2100-01-01 (a typo guard, not a business rule) |
| SC4 | each bound that a milestone sets is compared with the same-named bound of its project when the project has it: `milestone.plannedStartAt >= project.plannedStartAt` and `milestone.plannedEndAt <= project.plannedEndAt`. A bound the project does not have imposes nothing (a project with only an end limits only milestone ends). A write that breaks a compared bound is refused `outside-project` with the bound named. The check is made on the write only; later drift (the project row changes, or a milestone moves to another project through `putMilestone`) is not refused but shown as the flag `outside-project` in the read |
| SC6 | a row never outlives its owner. No command deletes a project or a milestone today (F8, a search of `tx.delete` finds none), so no orphan can arise now. A future delete command must delete the schedule row in the same transaction and carries a test for it; reads ignore a row whose owner is missing |
| SC5 | dependencies: when milestone B depends on A and both have an end and a start, `A.plannedEndAt <= B.plannedStartAt` is **not** enforced; a breach is shown as a warning flag `order-conflict` in the read (the plan may overlap on purpose) |

### 1.2 Derived values (computed, never stored)

`scheduleOf(row, owner, events, now) -> ScheduleView`:

| Field | Rule |
|---|---|
| `actualStartAt` | milestone: the `at` of the **first** `milestone.status_changed` with `to = active` or `done` ever recorded (a later `active → pending → active` does not move it); null when no such event exists (a milestone created `active` has none: shown "start unknown"); project: the earliest `actualStartAt` of its milestones, else null |
| `actualEndAt` | milestone: while the stored status is `done`, the `at` of the **latest** `milestone.status_changed` with `to = done` (so `done → active → done` gives the second completion); while the status is not `done` (including after a reopen) null, and the earlier completion stays in the events only; project: P3 below |
| `state` | see the table below |
| `lateBy` | `now - plannedEndAt` in seconds when `state = late`, else null |
| `reportState` | `none` (no `reportAt`), `due-later`, `due-now` (`reportAt <= now`, no report registered since), `reported` |
| `flags` | `order-conflict` (SC5), `no-end` (has a start but no end), `outside-project` (a stored row that is now outside, after the project row changed) |

Rule P3: a project in status `done` has `actualEndAt` = the latest `actualEndAt` of its milestones, or null (shown "end unknown"). A project that is not `done` has none.

`reportState = reported` when a `report` artifact registered on the owner row's project, or on a task of the milestone, has `registeredAt >= (the previous reportAt, or the row's updatedAt)`. This is the one place that reads artifacts; it is a read, not a rule that writes.

State of an owner row (`status` is the stored milestone or project status; first matching row wins):

| # | Condition | `state` |
|---|---|---|
| 1 | status `dropped` (milestone) or `retired` (project) | `dropped` |
| 2 | status `done` | `complete` (with `actualEndAt`, and `onTime` = `actualEndAt <= plannedEndAt` when both exist) |
| 3 | no row, or no `plannedStartAt` and no `plannedEndAt` | `unscheduled` |
| 4 | `plannedEndAt` set and `plannedEndAt < now` | `late` |
| 5 | status `active` (or a started interval: `plannedStartAt <= now`) | `in_progress` |
| 6 | otherwise | `upcoming` |

A `parked` project is `upcoming` or `late` by the same rules; the dashboard marks it parked.

### 1.3 Events

One event per write: type `schedule.changed`, `taskId` = `project:<id>` or `milestone:<id>`, `actor`, `payload` = `{from: {plannedStartAt, plannedEndAt, reportAt, revision} | null, to: {... } | null, reason}`. The event is the history; the table is the current value.

## 2. Transition table

`ledger.setSchedule` is the only writer. Request: `{commandId, ownerKind, ownerId, expectRevision (0 when no row exists), set: {plannedStartAt?, plannedEndAt?, reportAt?} (a key given as null clears that value), reason (1 to 500 characters), actor}`.

| Id | From | Event (command) | Guard | To | Who |
|---|---|---|---|---|---|
| SC-T1 | no row | `set` with at least one non-null value | SC1, SC2, SC3, SC4; `expectRevision = 0` | row with `revision = 1`; `schedule.changed` (from null) | owner (`user`), coordinator |
| SC-T2 | row | `set` that changes a value | same guards; `expectRevision = revision` (else `stale`, nothing written) | `revision + 1`; `schedule.changed` | owner, coordinator |
| SC-T3 | row | `set` that clears every value | `expectRevision = revision` | row deleted; `schedule.changed` (to null) | owner, coordinator |
| SC-T4 | row | `set` with the stored values again | none | nothing written (idempotent); same answer as the first | owner, coordinator |
| SC-T5 | any | `set` by another caller (a work session, a judgment run, a run) | none | refused `not-owner`; nothing written | - |
| SC-T6 | row whose owner is missing | `set` that clears every value (SC2 exception) | `expectRevision = revision`; the owner need not exist | row deleted; `schedule.changed` (to null) | owner, coordinator |
| SC-T6a | row whose owner is missing | a read | no write; the row is ignored (SC6) | - | - |
| SC-T7 | row | milestone becomes `done` or `dropped`, or project `done` or `retired` | no write. Status changes never touch the schedule; `state` changes by derivation (rows 1 and 2 above) | - | - |
| SC-T8 | row | the clock passes `plannedEndAt` | no write; `state` becomes `late` by derivation | - | - |

A repeat with the same `commandId` returns the first result (the idempotency table of the ledger, `<package>.commands`). Who may write is `isOwnerActor` (the user or a coordinator), the rule of `setPriority` (V24). A work session that has a planned date to suggest files a write request or puts it into the plan (M30, which fixes the schedule when the owner approves the plan); M28 gives sessions only the read.

## 3. Facts this design is built on (main 40c7af4)

| # | Fact | Where |
|---|---|---|
| F1 | `putProject` writes no event, so a project status change has no time record; `putMilestone` writes `milestone.status_changed` with `from` and `to` | `packages/core/ledger/src/index.ts:1152`; no event at the project write (`:1891` only checks `project-status-terminal`) |
| F2 | `ProjectView` and `MilestoneView` have no date fields; a milestone's `goal` is free JSON | `packages/contracts/src/modules/ledger.ts:267`, `:293` |
| F3 | `editProject` takes `expect` for `title`, `text`, `group`, `rank`, `tags` and refuses a changed value with `stale`; a change writes one `project.edited` event with `payload.changes` (the diff) | contract `packages/contracts/src/modules/ledger.ts:792`, implementation `packages/core/ledger/src/index.ts:1177-1183` (`commitProjectEdit`) and `:1911`. This design reuses the `expect`/`stale` pattern and the one-event-per-write rule; its own event payload is `{from, to}` (1.3), not `changes` |
| F4 | `setPriority` allows only `user` and `coordinator:<guid>` (`isOwnerActor`) | core-schema.md V24 |
| F5 | the progress report lists milestones as `done/total` and a `current` milestone; it has no dates | reports.md 2.1; `apps/server/src/web/pages-view.ts:414` |
| F6 | the web pages are a closed list (`todo`, `roadmap`, `report`, ...) in one table | `apps/server/src/web/pages-logic.ts:22-29` |
| F8 | Writers of the owner rows: `putMilestone` replaces `projectId`, `order`, `status`, `goal`, `dependsOn` (`index.ts:1145-1148`); `putProject` replaces the row (`:1892-1893`); `insertMilestone` updates `order` of later milestones and inserts (`:2066-2067`); `editProject` updates `title` and `goal` (`:1180`); `editMilestone` updates `goal` and `importedBy` (`:1187`); the spec writers update spec columns (`elicit.ts:87,149,190,199`). No `tx.delete` of `projects` or `milestones` exists. None of them reads or writes a schedule row |
| F7 | `events` rows have `seq`, `type`, `taskId`, `actor`, `payload`, `at` and are read by `ledger.events` (`afterSeq`, `limit`) | core-schema.md events row; `ledger.ts:943` |

## 4. Surfaces (derived; no state of their own)

### 4.1 Read: `ledger.schedules`

Request `{projectId?: string}`; answer: for each project (or the one asked) the project row and its milestones in `order`, each as `{ownerKind, ownerId, title, status, schedule: {plannedStartAt, plannedEndAt, reportAt, revision} | null, view: ScheduleView}`. One call serves the CLI table, the web page and the report (a list view reads the events once, not once per row).

### 4.2 `kim schedule`

| Command | Effect |
|---|---|
| `kim schedule` | the table: per project, its milestones with planned start, end, report date, state, `lateBy` and the actual end of finished ones; unscheduled rows last, marked |
| `kim schedule show <owner>` | one project or milestone with the history of `schedule.changed` events |
| `kim schedule set <owner> [--start t] [--end t] [--report t] --reason <text>` | `setSchedule` (the revision is read first and sent as `expectRevision`) |
| `kim schedule clear <owner> --reason <text>` | `setSchedule` with every value null |
| `--json` | the JSON document (the contract; text is a rendering of it) |

### 4.3 Web `#/schedule` (first page)

Page state table (the page is a pure function of one `ledger.schedules` answer and the clock):

| State | Shown |
|---|---|
| loading | skeleton rows, no stale chart |
| ok | Gantt bars per project and milestone (planned bar; the actual part drawn over it; a vertical "now" line), a report-date marker, `late` rows marked and sorted first within a project, the owner's pending items (from `ledger.todo`) beside it |
| empty (no row has a schedule) | the list of projects with the line "no schedule set" and the command `kim schedule set` |
| error | the error text and the time of the last good read; no chart from old data without that time |

The chart adds no operation: a bar's edit button calls `ledger.setSchedule` with the revision it was drawn from, so a stale edit is refused (`stale`) and the page redraws.

### 4.4 `kim report progress`

Each `ProjectProgress` gains `schedule: {plannedEndAt, state, lateBy, reportAt, reportState}` read from the same `ledger.schedules` answer (schema `kim.report.progress/3`).

## 5. Plan of work (each unit lands alone and keeps the old path working)

| Unit | Content | Done when |
|---|---|---|
| SC-1 | contract (`ScheduleView`, `scheduleOf`) and the transition table as a test fixture (like `fixtures/decision-table.json`); no storage. Tests owned here: the state table rows 1 to 6, the repeated-transition cases (`active → pending → active`, `done → active → done`, a milestone created `active` with no event), SC4 with only one project bound set, `outside-project` drift flag | the table above is a test that code and document agree on |
| SC-2 | table, migration (+1), `setSchedule`, `ledger.schedules`, `schedule.changed` event. Tests owned here: SC-T1 to SC-T6a (an orphan row is built by writing a row, then removing its owner in the test storage, and cleared through the SC2 exception; reads ignore it), SC4 refusal with the bound named, and one test per writer of F8 that a schedule row is unchanged by it | every row SC-T1 to SC-T6a passes on the memory and PGlite storages; `putMilestone` and the import leave rows untouched |
| SC-3 | `kim schedule` | CLI round trip with `--json`; a stale revision is refused |
| SC-4 | web `#/schedule`, first page | the four states render from fixtures; no web-only logic |
| SC-5 | report part (`progress/3`) | the report and the page show the same values for the same answer |

## 6. Open points

1. **Who proposes dates.** Direct writes are owner and coordinator only (SC-T5). Whether a work session may file a schedule proposal as a write request (write-requests.md) before M30 exists is left to the owner; the default taken is no (M30 carries the proposal inside the plan).
2. **Project actual end** (F1): derived from milestones (P3). Adding a `project.status_changed` event would give an exact time; it touches `putProject` and is proposed as a separate small unit, not part of M28.
3. **Display timezone** is a setting (default: the server's local time). The stored value is never in a timezone.
4. **SC4 and SC5 strictness.** SC4 refuses and SC5 only warns. The owner may want both to warn; changing it is one constant.
