# Owner reports: `kim report progress` and `kim report away`

Two read-only reports for the owner. They replace the progress report and the away (morning) report of the legacy system and are the "summary report" that core-schema 5.3b refers to.

- `kim report progress`: where each roadmap stands now, what waits on the owner, and what each machine is doing.
- `kim report away [--since <time>]`: what happened since the owner last wrote: decisions taken for them, finished work, new questions, what runs, what stalled, what waits, machines, problems.

Both read the ledger, the resource manager, the dispatcher and the health report. Nothing is written: no "last report" time is stored, no state moves. Every value in a report is derived from a stored record at the moment it is built (single source rule); a report is never read back as an input.

## 1. Shape

Both commands print text by default and one JSON document with `--json`. The JSON is the contract; the text is a rendering of it. Both take `--http <url>` (read through the web entrance with `KIM_HTTP_TOKEN`) and `--limit <n>` (rows shown per list, default 2 for project lists, 5 for the owner lists).

Common fields:

| Field | Type | Meaning |
|---|---|---|
| `schema` | `"kim.report.progress/2"` or `"kim.report.away/1"` | version of this document |
| `at` | ISO time | when the report was built |
| `partial` | boolean | true when at least one source could not be read |
| `warnings` | `{source, message}[]` | one row per source that failed; a failed source is never shown as empty |

A list that is cut keeps its full size: every list that a limit cuts is `{total, rows}`; the text says "and N more". `machines` is a plain array (it is never cut).

Exit codes: 0 complete, 2 partial (printed, with the warnings), 1 failure (nothing printed but the error).

## 2. `kim report progress`

```
{ schema, at, partial, warnings,
  projects: {total, rows: ProjectProgress[]},  // top N projects (default 5, --projects <n>)
  owner: OwnerTurn,
  machines: MachineState[] }
```

### 2.1 Projects

Which projects: `status = active`, ordered by the highest `priority` of their open tasks (states `backlog`, `ready`, `running`, `waiting`; `held` and `done` do not count), then by the newest `updatedAt` of those tasks, then by id. A project has no priority of its own; the task priority (V24) is the single source, so a project rises when its tasks are raised. An active project with no open task comes last.

`ProjectProgress`:

| Field | Source |
|---|---|
| `id`, `title` | `ledger.projects` |
| `milestones: {done, total}` | `ledger.milestones`: `done` counts `status = done`; `dropped` is left out of both |
| `current` | the first milestone by `order` whose status is `pending` or `active`, as `{id, order, title, status}`; null when the project has none. `title` is `goal.title` when it is a string, else the id |
| `next` | after `current`, the next open milestone, same shape, or null |
| `running` | tasks of the project in `running`, priority descending |
| `candidates` | tasks of the project in `ready` or `backlog`, of the `current` milestone when there is one (else of the project), priority descending, then `createdAt` ascending |
| `blocked` | tasks of the project that cannot go on without something else, each with `why`: `owner` (an open question, 2.2), `wait` (`waiting` with an open wait: its `label` and `until`), `held` (`held`, with `heldFrom` and `holdUntil`) |
| `recent` | the newest thread entries of kind `result`, `decision` or `note` on the project's tasks in the last 24 hours, newest first |

A task row is `{id, title, state, priority}` everywhere in this document; a thread row is `{taskId, title, at, by, kind, text}` with `text` cut to 160 characters.

### 2.2 Owner turn

What waits on the owner, by category:

| Category | Source |
|---|---|
| `submit` | `ledger.submitRequests`: change lists to hand in (`ref`, `description`, `taskId`) |
| `decide` | open asks of kind `direction`, `decision` or `spec_gap` |
| `act` | open asks of kind `user_action` |
| `review` | open asks of kind `result_review` |

Order inside a category: the task priority descending (a milestone question takes the highest priority of the milestone's tasks), then the oldest first. An ask row is `{askId, taskId, ownerKind, ownerId, title, kind, question, options, createdAt}`; `title` is the task title, or the milestone title for a milestone question.

### 2.3 Machines

The groups come from the query `resources.machines` (resources contract 2.4): resources, granted leases and requested leases, grouped by machine (`machine` when set, an empty name included, else the part of the id before the first `.`), sorted in the module. This is the one place that groups; `kim machines`, this report and the web pages read the same answer, and the report only adds the task titles and `overdue`. The three reads happen in one transaction (one snapshot). Upgrade note: a CLI of this version asks a server for `resources.machines`; a server older than resources contract 2.4 has no such route and answers "missing route", so upgrade the server first (`kim service upgrade` replaces server and CLI together). `MachineState`:

| Field | Source |
|---|---|
| `id` | the group key |
| `resources` | `{id, kind, present, available, busyReason, observedAt}` per resource; `observedAt = null` is shown as "not observed", never as idle |
| `held` | leases in `granted` on the group's resources: `{leaseId, resourceId, holder, taskId, title, grantedAt, expiresAt, overdue}`; `overdue` is `expiresAt < at` |
| `queued` | leases in `requested`: `{leaseId, resourceId, holder, taskId, title, requestedAt, blockedReason, etaMin}`, oldest first. A queued request is not an approval and has no start time |

## 3. `kim report away`

```
{ schema, at, partial, warnings,
  since: { at, basis },             // basis: "option" | "last-input" | "fallback"
  decisions, done, owner, running, stalled, waiting, machines, problems }
```

### 3.1 Start of the window

- `--since <time>`: an ISO time, a date, or a local time of day (`7`, `07:30`), which means the most recent past such time. `basis = option`.
- Otherwise the newest input of the owner: the latest of (a) an inbox entry whose `by` is `user`, (b) a thread entry by `user`, (c) an ask answered by `user`, looked up in the last 7 days. `user` is the owner principal only (a user credential or the web entrance's owner token); sessions and agents (`declared:`, `session:`, `coordinator:`, `worker:`, `unknown`) are not the owner, so `isHumanActor` is not the rule here. `basis = last-input`.
- None found: 24 hours before `at`, `basis = fallback`, and a warning says the last input could not be found.

Limit: entries written before caller identity was recorded all say `user`, whoever wrote them; an owner who types on the local command line without a user credential is `unknown` and is not found. Both end as the owner uses the web entrance or a user credential.

### 3.2 Sections

| Section | Source | In the window when |
|---|---|---|
| `decisions` | thread entries of kind `decision` not written by `user` (decided for the owner) | `at >= since` |
| `done` | tasks in `done` whose last transition to `done` is in the window, with `rule` and `actor` of that transition and its newest `result` thread entry | transition `at >= since` |
| `owner` | the owner turn of 2.2, each row marked `new` when its `createdAt` (asks) or `registeredAt` (change lists) is in the window | now |
| `running` | tasks in `running`, with `startedAt` (the newest `run-start` transition) and `startedInWindow` | now |
| `stalled` | `running` with no run (`runId = null`), `running` with no thread entry or transition for 2 hours, tasks that became `held` in the window (`heldAt >= since`, with `heldFrom` and the newest `system` thread entry as the reason), dispatcher inconsistencies | now, and `heldAt` in the window |
| `waiting` | tasks in `waiting` with their open waits (`kind`, `label`, `until`, `escalateAfter`) | now |
| `machines` | as in 2.3 | now |
| `problems` | health signals at `yellow` or `red` from the health report, with their reasons. The health report needs a server: without one the section is null and a warning says so, which does not make the report partial | now |

A task appears in one section only, the first of `owner`, `stalled`, `done`, `running`, `waiting` in which it is found.

## 4. Not covered

- `ledger.inbox` and answered `ledger.asks` have no time filter and return the oldest rows first. When either returns a full page (1000), the newest owner input may be missing, so the source is reported as failed and the away report is partial (exit 2). A newest-first or `since` option on those queries removes this.
- Open waits, open questions (1000) and change lists (500) are read in one page too; a full page is a failed source and makes the report partial.
- Tasks are read per state, the newest 1000 of each; a full page of an open state is a warning and makes the report partial.

- Disk free space and memory of a machine: there is no measured value yet (machine-health pack); the report says "not measured".
- Issue-tracker work items for the owner: only questions and change lists are owner turns; a tracker queue is a later source.
- No delivery: the reports print. Sending the morning report to a channel is a pack (`reports`, packs.md) built on this command.

## 5. The web page and the server queries

The reports are built by one package, `@kimbiseo/reports` (`packages/core/reports`): `collect*`, `build*`, `render*` and the two calls `progressDocument` and `awayDocument`. `kim report` and the server use the same calls, so the document is one document (single source rule).

- `server.reportProgress({ at?, limit?, projects? })` answers the document of `kim report progress --json`.
- `server.reportAway({ at?, since?, limit? })` answers the document of `kim report away --json`. `since` is the text of `--since`; the server resolves it the same way.
- `at` is the time of the report (default: now). It exists so that a caller can ask for the same report twice; the document is derived at that time and nothing is stored.
- The server reads its own host (ledger, resources, dispatcher) and measures health itself, so the health part is present when the document comes from a server.
- The web page `#/report` (progress) and `#/report/away` (while away, with a `since` field) draw the fields of that document and print the command line of the tab ("Same in the CLI"). The text rendering is the command's and is not used by the page.
- The CLI keeps its own source (the local backend or `--http`): it works against a server that has no `reportProgress` yet. The gate `apps/cli/test/report-server.test.ts` starts a real server and requires that the document of the command equals the document of the query for the same `at` (the health signals are measured at each call and compared by id and level).
- A date or a time of day in `since` is resolved in the time zone of the server, not of the browser. A `since` the server refuses is not asked again on every refresh: the page returns to the last-input window and shows the reason until the next try.
- The server tells the failure of a read in fixed words (the cause goes to its log), because the document goes to a web caller; the command, which reads on the same machine, shows the message itself.

## 6. The five questions of `kim report progress` (schema `kim.report.progress/2`)

The owner could not tell from the first version what was going on. The document now answers five questions in this order; `projects` and `machines` follow as detail.

| Section | Question | Source (the module that owns the fact) | Notes |
|---|---|---|---|
| `now` | What runs, and who works it? | `sessions.active` | `worker.kind`: `kimbiseo`, `session`, `person`, `owner`. An empty list says `empty: no-live-run`: work a session does without claiming a task is not recorded. |
| `next` | What starts next, what wakes, what is awaited? | `dispatcher.queue`, `ledger.find` (`wakeAt`), `ledger.waits` | `queue` is in dispatch order. The reason a task was passed over is recorded by the round itself (code, text, time); the report never recomputes the decision. A wake states what it does (V27: resume, promote, reopen, note) and whether it can start a KimBiseo run (`external`). |
| `owner` | What waits on the owner? | `dispatcher.pendingChanges`, `ledger.submitRequests`, `ledger.asks` | Lists: `submit` (change lists the ledger holds as ready to hand in), `outside` (all pending change lists of the owner's workspace that pass the P4 check, never cut, each with `registered` true or false; the owner decides which to hand in), `notReady`, and `review`, `decide`, `act`. The P4 check cannot tell a deliverable from a work in progress, so `outside` can be long; it is the reason to register the ones that are deliverables (`kim change register`), `review` (a task whose result waits for the owner), `decide` (other questions that wait for the owner); the report names the state a task is in, not an action. A result review is never worded as an approval. `act` lists what only the owner can do. |
| `blocked` | What is stuck, why, since when, and what happens next? | open judgment waits, `dispatcher.queue` (passed over), queued leases with a blocked reason, tasks held by the system | One row per cause: `reason`, `since`, `next.code`. |
| `held` | Who held what? | `ledger.holds` | `groups` count by `import` (the Song import's bulk hold; shown as "imported from Song, not sorted yet"), `owner`, `coordinator`, `session`, `system`. Only the on-purpose holds are listed. |

Change lists to submit. `dispatcher.pendingChanges` asks each workspace of this machine whose plugin can list change lists (`WorkspaceInstance.pending`, read-only: `p4 changes -s pending`, `opened`, `fstat -Rs`, `fstat -Ru`) for the owner's pending change lists whose description starts with the plugin option `descriptionPrefix`. Only a workspace entry with the option `listPending: true` is asked. A change list passes the P4 check when it has opened files, no shelved copy and nothing left to resolve; the others are listed under `notReady` with what is missing. A change list the ledger has no `change` artifact for is `registered: false` ("made outside KimBiseo"). Change lists the ledger holds as `submit_ready` are in `submit`, with the files and link of the workspace that lists them (`files: null` when none does). The submit link comes from the plugin option `submitLink` (`{change}` is replaced). The answer is kept for 60 seconds, so a polling page does not run p4 on every refresh. When no workspace can list change lists, the report says so in a warning and leaves the ledger's own list.

Held tasks. `ledger.holds` reads each held task's history and names who put it on hold: the last transition into `held` (`import` rows and the bulk hold with reason `import-hold` count as `import`). `untouched` means the whole history is import rows; V33 (`kim task release-imported`) moves such tasks to backlog.

Grants in `machines`. Each held grant carries `worker` (`{kind, id}` as `workerOf` gives it): the lease has no run id, so the report takes the live run of the lease's task from `sessions.active` and reads its worker. `null`: the task has no live run; absent: the runs were not read. Nothing is stored on the lease.

All projects (`projectProgress`; new in `kim.report.progress/2`, its `top` was a plain array in a40edfa and is a list since 63346d5, nothing reads the old shape). One row per project of any status (never cut to the busiest five) and one last row with `id: null`, title `Tasks of no project`, status `none` and group `-` for the tasks that belong to no project. Rows are in the order of `kim roadmap --all` (ended projects count too): groups by the smallest rank they hold (then name, the group `-` last), inside a group by rank then id. Each row: `group` (`goal.group`, else `goal.track`, else `-`), `groupRank` (the place of the group in that order, 0 first; the order comes from the ranks the owner set, no group name is built in), `rank` (`goal.order` or null), `status`, `milestones` done/total, `current` milestone, `counts` of its tasks in every state, and `top`: a list (`total` is every task that is not done, held included, taken from `ledger.counts`; three rows) of the most urgent open tasks, held ones last, each with `state` and `stateLabel`. The label is the state the task is in; only an open question on the task changes it (`In review` for a result question, `Question open` for any other). Counts come from `ledger.counts` (a read of the tasks is cut at a page); the section is absent when the tasks, projects, milestones, questions or counts could not be read.
