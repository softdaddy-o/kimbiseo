# Owner reports: `kim report progress` and `kim report away`

Read-only reports for the owner. `progress` and `away` replace the progress report and the away (morning) report of the legacy system and are the "summary report" that core-schema 5.3b refers to.

- `kim report progress`: where each roadmap stands now, what waits on the owner, and what each machine is doing.
- `kim report away [--since <time>]`: what happened since the owner last wrote: decisions taken for them, finished work, new questions, what runs, what stalled, what waits, machines, problems.
- `kim report words --since <time>`: what the owner said since then, over every task (ledger query `ownerWords`): their own comments and the words a coordinator's entry records as theirs, by the same rule as question briefs. Read-only.

The documents of a task (a design, a result write-up) are a separate part, section 7: `kim report attach` stores one and the task page opens it. That part writes a file and an artifact; the reports above stay read-only.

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
| `disks` | the signals of the module `machines` of the health report (core-extensions 4.15.15), by machine: `{drive, freeGiB, level, sampledAt, note}`. A disk that was measured but is stale has `freeGiB = null` and level `unknown`. Absent when the machine has no measured disk (or no health report could be read, which adds a note and does not make the report partial): the report then prints `disk: not measured`. A machine that has disks but no resource still gets a row. Memory is not measured: the header says `Machines (memory: not measured)` |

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

- Disk free space of a machine comes from the health report (the stopgap collector or the machine-health pack, core-extensions 4.15.15); a machine without a value says "disk: not measured". Memory is not measured yet.
- Issue-tracker work items for the owner: only questions and change lists are owner turns; a tracker queue is a later source.
- No delivery: the reports print. Sending the morning report to a channel is a pack (`reports`, packs.md) built on this command.

## 5. The web page and the server queries

The reports are built by one package, `@kimbiseo/reports` (`packages/core/reports`): `collect*`, `build*`, `render*` and the two calls `progressDocument` and `awayDocument`. `kim report` and the server use the same calls, so the document is one document (single source rule).

- `server.reportProgress({ at?, limit?, projects? })` answers the document of `kim report progress --json`.
- `server.reportAway({ at?, since?, limit? })` answers the document of `kim report away --json`. `since` is the text of `--since`; the server resolves it the same way.
- `server.ownerCards({})` answers `{ cards, notes }`: the owner card (owner-card.md) of each open item of the owner, by item id, built by the code of `kim todo --full`. The web todo page draws its rows; nothing is stored.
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
| `owner` | What waits on the owner? | `ledger.submitRequests`, `ledger.asks` | Lists: `submit` (the change lists the ledger holds as ready to hand in, each with its task), `review` (a task whose result waits for the owner), `decide` (other questions that wait for the owner), `act` (what only the owner can do). The report names the state a task is in, not an action. A result review is never worded as an approval. The report does not read the version control system: a change list that is not registered in the ledger is not listed. |
| `blocked` | What is stuck, why, since when, and what happens next? | open judgment waits, `dispatcher.queue` (passed over), queued leases with a blocked reason, tasks held by the system | One row per cause: `reason`, `since`, `next.code`. |
| `held` | Who held what? | `ledger.holds` | `groups` count by `import` (the Song import's bulk hold; shown as "imported from Song, not sorted yet"), `owner`, `coordinator`, `session`, `system`. Only the on-purpose holds are listed. |

Change lists to submit. Only what the ledger holds as ready (`ledger.submitRequests`: a deliverable that was shelved, built, tested and reviewed by someone else) is listed. The owner's workspace is not listed, so a change list that is not registered (`kim change register`) does not appear. Each row has a `link`: the plugin option `submitLink` of a workspace entry of this machine (machines file, `{change}` replaced), read by `dispatcher.changeLink`; null without the option. A template with `{workspace}` is for a submit page that serves several workspaces: `dispatcher.changeLink` asks that page (option `submitWorkspaces`: `list` and `check`) which one holds the change list and fills in its id. When none, more than one or no readable workspace answers for it, the link is null and the row stays text. The answer is kept in memory for ten minutes (one minute when nothing was found); a slow page delays a reader by at most three seconds. The page's workspaces are read once a minute, also when that fails; a workspace that does not answer is left out for a minute; a change list that waits longer than half a minute for its turn is asked for at a later load. A change list whose task has no project, or a project that is not known here, gets no link; `dispatcher.changeLink` alone decides this.

Held tasks. `ledger.holds` reads each held task's history and names who put it on hold: the last transition into `held` (`import` rows and the bulk hold with reason `import-hold` count as `import`). `untouched` means the whole history is import rows; V33 (`kim task release-imported`) moves such tasks to backlog.

Grants in `machines`. Each held grant carries `worker` (`{kind, id}` as `workerOf` gives it): the lease has no run id, so the report takes the live run of the lease's task from `sessions.active` and reads its worker. `null`: the task has no live run; absent: the runs were not read. Nothing is stored on the lease.

All projects (`projectProgress`; new in `kim.report.progress/2`, its `top` was a plain array in a40edfa and is a list since 63346d5, nothing reads the old shape). One row per project of any status (never cut to the busiest five) and one last row with `id: null`, title `Tasks of no project`, status `none` and group `-` for the tasks that belong to no project. Rows are in the order of `kim roadmap --all` (ended projects count too): groups by the smallest rank they hold (then name, the group `-` last), inside a group by rank then id. Each row: `group` (`goal.group`, else `goal.track`, else `-`), `groupRank` (the place of the group in that order, 0 first; the order comes from the ranks the owner set, no group name is built in), `rank` (`goal.order` or null), `status`, `milestones` done/total, `current` milestone, `counts` of its tasks in every state, and `top`: a list (`total` is every task that is not done, held included, taken from `ledger.counts`; three rows) of the most urgent open tasks, held ones last, each with `state` and `stateLabel`. The label is the state the task is in; only an open question on the task changes it (`In review` for a result question, `Question open` for any other). Counts come from `ledger.counts` (a read of the tasks is cut at a page); the section is absent when the tasks, projects, milestones, questions or counts could not be read.

## 7. Documents attached to a task

A worker or the owner puts a document on a task so that it can be read from the task page, in the web page and from another machine, without a path on the writer's disk.

**What is stored.** One file and one ledger artifact; nothing else (single source rule). The link, the title shown and the text a reader sees are derived.

| Part | Value |
|---|---|
| File | `<home>/reports/<task>/<name>`, written once, never changed by KimBiseo |
| Artifact | kind `report`, `path = report:<task>/<name>`, `hash` = sha256 of the bytes, `meta = {title, format, bytes, name, by}` |
| Task thread | one note "Report attached: <title> (<name>)" for each new attach (best effort; the artifact is the record) |

**Rules (one function, used by the CLI in local mode and by the server).**

- Name: letters, digits and `. _ -`, starting with a letter or digit, at most 100 characters, no `..`; no path separator, drive or space. The extension gives the format: `md`/`markdown` is markdown, `txt` is text, `html`/`htm` is html. Any other extension is refused.
- Content: text (no NUL), not empty, at most 500,000 bytes (`REPORT_MAX_BYTES`), or 5,000,000 bytes for an html report (`REPORT_HTML_MAX_BYTES`; its pictures are inside it). The http body of `reportAttach` may be as large as the html limit written as six-byte escapes (`REPORT_ATTACH_BODY_MAX_BYTES`); every other call keeps 1 MiB.
- Title: `--title`, else the first heading or non-empty line, else the name.
- The same text under the same name attaches once (the answer says `duplicate`). A different text under a taken name is stored next to it as `<base>-<hash8>.<ext>`; an attached file is never overwritten (the name, then the name with 8 and then 24 hash characters; a name taken by a file of another text is never written over). If the stored file of an already attached report is gone, attaching the same text again writes it again.
- Bytes that are not UTF-8 are refused (`not-text`), never changed, so the stored hash is the hash of the file as it was. A device name of Windows (`con`, `nul`, `com1` ...) is not a name. Names are compared without case.
- The task must exist.

**Opening one.** `server.reportDocument {taskId, artifactId}` finds the artifact of that task with kind `report`, takes the stored name from its path, and opens `<home>/reports/<task>/<name>` only when it is a plain file (not a link) whose real path is inside the reports folder. It answers the text with `hashOk`, which tells whether the file still matches the registered hash; a changed file is shown with that warning, never silently. Refusals: `not-found` (no such report on that task), `not-a-report` (the path is not one this part stored), `unopenable`, `missing-file`, `too-large`.

**Commands.**

| Command | Does |
|---|---|
| `kim report attach <task> <file...> [--title <t>]` | attaches each file; the first refusal stops the rest (earlier files stay); exit 2 on refusal |
| `kim report list <task> [--json]` | the reports of a task with the artifact id the page opens |
| `kim submit <task> ... --report <file>` (repeatable) | attaches the files first; if one cannot be attached nothing is submitted, so a result never names a document that is not there. A submit that the ledger refuses after the attach leaves the reports attached (attaching the same file again is harmless) |

**Web page.** The task page lists the reports (title, format, size, time) above the other files. A report opens at `#/doc/<task>/<artifact>`: markdown and text are drawn as written text (markdown marks only; never markup). An html report is shown as its author wrote it, in a frame that can only open a clicked link in a new tab (below). The page changes no state.

**An html report in a frame.** A report's layout (a left and right comparison of two pictures, diagrams, tables) is part of what it says, so the report is shown with its own style, not rebuilt from a subset.

- Threat model: the report is data written by an agent or a person, shown next to the owner's page, which holds the owner token. A report could run script, load or send something (`<img src>`, `url(...)`, `@import`, `fetch`, a form, a redirect), navigate the page, or cover and imitate it.
- Where it is served: not as `srcdoc` or a blob. A document made in the page inherits the page's content security policy, whose `style-src` is a nonce: the report's own style would be refused, and the policy could not be made looser for the report. The page asks for a signed address and the server serves the stored html there as a page of its own.
  - `POST /frame-ticket` (token required) takes `{key}` (`report:<task>/<artifact>`, a short printable text) and answers `{url}`: `/frame?k=<key>&e=<end time>&s=<signature>`. The signature is an HMAC over the end time and the key with a key made when the server starts, so an address works for ten minutes and stops working at a restart; a changed key, time or signature is refused (403).
  - `GET /frame?...` needs no token header (a frame cannot send one); the signed address is the credential. It gets the same address checks as a page. The server reads the document by the key (`reportDocument`'s reader: only an html report that is a plain file inside the reports folder) and answers 404 for any other key or format.
- Policy of the frame document: `default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox`. The two `allow-` flags are for links only (next point) and are sent only for a document that says its links were made for it (`opensLinks`); a frame document given as plain text gets `sandbox` alone; everything else stays refused: no script, no form, no top navigation, no origin (so no access to the page, its token or its storage), and a `meta` refresh is refused. Only the report's own style and pictures, clips and fonts embedded as `data:` addresses load; a picture by file path or web address is not requested. The frame element repeats the two flags in its `sandbox` attribute.
- Links: a link that opened inside the frame showed a broken box, because other sites (and this server's own page) refuse to be framed. The server therefore serves a copy in which each link says where it opens (`apps/server/src/frame-links.ts`, run one document at a time in a thread of its own, so a large or hostile report does not hold the other requests; calls for a report that is already being made share its result, and beyond 20 waiting reports the frame says that the server is busy); the stored file and its hash do not change, so reports attached earlier work too.
  - An address on the web, `mailto:` and `tel:` open in a new tab, whatever target the report names, with `rel="noopener noreferrer"`. The new tab is an ordinary tab: with `allow-popups` alone the site opened there would inherit the sandbox and not work. The report gains no way to open a tab without a click, since it runs no script.
  - A route of this page (`#/item/...`, `#/doc/...`, `#/decision/...`) opens this server's page in a new tab; so does the same route written as a full address.
  - A jump inside the report (`#section`) stays in the frame.
  - Any other address (`javascript:`, `data:`, `file:`, a file beside the report) is removed from the copy: the text stays, and a click does nothing.
  - What is a link is decided by an html parser that follows the rules of the browsers (`parse5`), not by a pattern: a missed link would keep the target and the `rel=opener` that the report wrote, and the site opened that way could move the owner's tab. A link without an address gets the same `rel`, since an svg animation could give it one. `<base target="_blank">` stands before the content as the default for anything else.
  - Script stays refused by the policy, not by this rewriting: a `javascript:` address does nothing even in a document that was not rewritten.
  - A document nested deeper than 512 elements (the limit of the browsers), or one that takes the parser over 10 seconds, is replaced by a line that says it cannot be shown.
- The page's own policy gets `frame-src 'self'` (the only frames are these documents). Every other policy part is unchanged.
- Chosen over the rebuild (2026-12-19): rebuilding from a list of elements could not keep a class-based layout (the style is not applied), and a grid and flex subset would need a style parser of its own; the frame keeps the layout and takes its safety from the browser. The earlier svg rebuild (diagrams redrawn in the viewer theme) is removed: the svg of a report is drawn by the frame as the report wrote it, so a diagram follows the report's colours, not the viewer's light or dark theme.
- Height: the frame has its own scroll (80% of the window height). The page cannot read a frame without an origin, so it cannot size it to its content.
- Pictures: `kim report attach` says that a picture shows only when it is embedded in the file (`<img src="data:image/png;base64,...">`). A short clip is embedded the same way (`<video controls src="data:video/mp4;base64,...">`); a longer one goes on the task with `kim media attach`, which streams it.

**Server contract.** `server` 1.3.0 adds `reportAttach` and `reportDocument`. A server older than 1.3.0 has neither route; upgrade the server first (`kim service upgrade`).

**Not covered.** Editing or deleting an attached report; links to reports from the away and progress reports (a later step).

**One current report per name.** Reports of a task with the same file name (without the `-<hash>` suffix) or the same title are versions of one report. `reportSlots` (contracts) derives this for the task page and `kim report list`: the newest is shown, earlier ones are folded or marked. Nothing is deleted or stored for it.

**Every new local task has a description** with its purpose and origin (who filed it, when, through which entry, related task numbers); the ledger writes it at creation when the creator gave none (`originDescription`).
