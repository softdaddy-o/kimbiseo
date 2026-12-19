# Editing the roadmap from the web: names, texts and places (#2138)

## Executive Summary

- Goal: the owner tidies the roadmap in the web page: rename a project, a milestone or a task, change their texts, and move them (project order and group, milestone order, a task's milestone and place). Today the web is read-only (`roadmap-view.md` section 5) and only the CLI can rename a task (`kim task title`), rank or group a project (`kim project set`) and link a milestone (`kim task milestone`).
- Scope: two phases. Phase 1: names and texts. Phase 2: places. Every write is a ledger command; the web page and the CLI call the same command.
- Impact: two new ledger commands for texts (`editProject`, `editMilestone`), one new transition V37 (`setBody`, see below), two for places (`moveMilestone`, `moveProject`), one batch for task places (`setPriorities`, a batch of existing V24 transitions); `kim project set` is rewritten on top of `editProject`. No new stored field, no migration.
- `setBody` is V37 of `core-schema.md` (one definition, one command). This work introduces it; it is not a second `setBody` next to an older one: `origin/main` has no V37 before this work (the first version of this document called it "N" only because it was written before the code). Section 3 states the V37 contract as implemented and nothing else about it.
- Risk: lost updates (two writers read the same record), the global meaning of task priority, and a drag that needs a rank value between two neighbours. Each has an answer below.

## Non-Obvious Decisions

- **No write path of its own for the web.** The page calls the same ledger commands as the CLI, with the owner's token. A second path would give two places that decide what a write means. Every new command also gets a CLI command, so the CLI and the web stay equal.
- **A narrow command per record, not `putProject` / `putMilestone` from the page.** Those two replace the whole `goal`. A page that read a project, changed one key and wrote the whole record back would erase a concurrent change of any other key. `kim project set` has the same flaw today (read, change a copy, write back); it moves to `editProject`, which merges only the keys it is given and compares the old value (cause removed, not patched).
- **Every edit carries the value it started from (`expect`).** The ledger refuses a write whose `expect` differs from the stored value (`stale`, with the current value). Nothing is silently overwritten. A write of the value that is already stored changes nothing (`same`), so a repeat is harmless.
- **The server decides who may write; the page does not guess.** The commands enforce the rule: texts and places of projects and milestones are owner only (as `putProject` is); a task's title, body, priority and milestone are owner or coordinator (as `setTitle`, `setPriority` and `setBody` are). A session or a run never reaches them. The page is entered with the owner's entrance token (the transport maps it to the `user` principal); any other credential can be entered too, so the page shows every edit control and shows the server's refusal (`not-owner`) in the editor, keeping the draft. It does not hide controls by `whoami`: one rule in one place (the ledger), no second copy in the page that could disagree.
- **Task position is its execution order.** `priority` is the only ordering key a task has, and the dispatcher starts ready tasks by lane (fast first), then priority (higher first), then creation time (older first; `packages/core/dispatcher/src/index.ts`, the sort in the start round, and the ready-queue read in the ledger). The page does not invent a second order for tasks, and says so on the list (section 6). A drag between two tasks sets a priority between theirs; when the neighbours leave no room the page says so and offers the numeric edit.
- **Linked tasks.** The body of a task that a tracker owns is not edited here (`tracker-owned`). Its title (V36) and priority (V24) can be edited, because the owner may override them (I8), but a tracker pull writes the external value again when the tracker's own value changes (the three-way pull of V24 / V36). The page shows a line beside each such field: "A later change of this value in the tracker replaces your edit." A milestone or project text has no tracker.

## 1. What the web may write

| Record | Field | Command (new = N) | Phase |
|---|---|---|---|
| project | title | `editProject` (N) | 1 |
| project | goal text (`goal.text`) | `editProject` (N) | 1 |
| project | group, tags | `editProject` (N) | 2 |
| project | order (rank) | `moveProject` (N) | 2 |
| milestone | title, goal, deliverable, success (the four keys of `goal`) | `editMilestone` (N) | 1 |
| milestone | order | `moveMilestone` (N) | 2 |
| milestone | status | `putMilestone` as `kim roadmap status` does (unchanged) | 1 |
| task | title | `setTitle` (V36, existing; gains `expect`) | 1 |
| task | body text (`body.description`) | `setBody` (N, V37) | 1 |
| task | milestone | `setMilestone` (existing) | 2 |
| task | place (priority) | `setPriority` (V24, existing) or `setPriorities` (N, batch) | 2 |

Not written from the web: a project's `status` and `settings`, milestone `dependsOn` and `spec`, task `state`, assignees, tier and executor, anything of a run. They keep their CLI commands.

## 2. Who writes

| Command | Allowed caller | Refused with |
|---|---|---|
| `editProject`, `editMilestone`, `moveProject`, `moveMilestone` | owner (`user` principal) | `not-owner` |
| `setBody`, `setTitle`, `setPriority`, `setPriorities`, `setMilestone` | owner or coordinator (`isOwnerActor`); `setMilestone` also a judgment run as today | `not-owner` |

The page reads `server whoami`; when the kind is not `user` it renders no edit control. The server is the check, the page only hides what would be refused.

Caller binding. The `actor` field of every command is a claim that the transport replaces with the connection's principal (`bindCaller`, `caller-identity.md`); the web and the CLI send `user` as every other command does. `editProject` and `editMilestone` do not rely on that replacement alone: they read the caller through `callerOf(req.actor, ctx)`, which is the principal of the connection whenever there is one (only a call of the host itself, or a call with no context, keeps the name it gives), and `actor` is a required field with no default. So a credential that is not the owner cannot become the owner by writing `actor: user` or by leaving it out. Tests: `edit.test.ts` (a session that claims `user` is refused), `apps/server/test/http.test.ts` (a session credential over HTTP is refused, the owner token is accepted). Projects and milestones have no transition engine (it is task-only); their writes use the path of `putProject` and `putMilestone`: one storage transaction, `commandId` replay (`replayed` / `remember`), and an event row per change.

## 3. Commands

All new commands take `commandId` (a repeat writes nothing) and `actor` (the bound principal, written by the server).

| Command | Request | Effect, in one transaction |
|---|---|---|
| `editProject` | `{ id, expect: {title?, text?, group?, rank?}, set: {title?, text?, group?, addTags?, removeTags?, rank?} }` | for every key in `expect`: compare it with the stored value; if any differs, refuse (`stale`, with the stored values of those keys); else merge only the keys in `set` into `title` / `goal` (`text`, `group`, `tags`, `order`); tags are added and removed (not replaced, so two tag edits never collide and need no `expect`); validate with the table of `roadmap-view.md` section 1 (one definition, `project-edit.ts` of the contracts); one event `project.edited` with the old and new values and the actor |
| `editMilestone` | `{ id, expect: {title?, goal?, deliverable?, success?}, set: {same keys} }` | same compare-then-merge on the four keys of the milestone's `goal`; status, order, dependencies and specification are untouched; the import mark is cleared (an edit ends the import's hold, as `putMilestone` does); one event `milestone.edited` |
| `setBody` (V37, `core-schema.md` row V37; the only definition) | `{ commandId, taskId, actor, description, expect?, reason? }` | exactly the V37 row: owner or coordinator (`not-owner`); refused for a task whose origin is not `local` (`tracker-owned`) and while a run holds the task (`running-task`); `expect`, when given, must equal the stored `body.description` (`stale`); `description` at most 20000 characters, no control character except tab and line breaks; sets `body.description` only (other keys of `body` kept); `rev` neither compared nor raised; one thread note (`description changed (<old length> -> <new length> characters)`) and one event `task.body.changed {from, to, reason}` in the same transaction; the same text writes nothing. What this work adds to it beyond V37 as written: nothing. The page sends `expect` always; `kim task body` sends it too (it reads the task first) |
| `setTitle` (extended, built) | adds optional `expect: <old title>` | refused `stale` when `expect` is given and differs; without `expect` it behaves as today |
| `moveMilestone` | `{ commandId, id, to: {first} \| {after: id}, actor }` | section 6.1 |
| `moveProject` | `{ commandId, id, to: {first} \| {last} \| {after: id}, group?: string \| null, actor }` | section 6.2 |
| `setPriorities` | `{ commandId, actor, reason, items: [{commandId, taskId, expect, priority}] }` | section 6.3 |

Texts are limits-checked before any write: a title is one line of 1 to 200 characters after trimming (the V36 rule, reused for projects and milestones); `description` at most 20000 characters; `goal`, `deliverable`, `success` and `text` at most 8000 characters each. A refusal writes nothing and names the field.

## 4. Transition tables (what changes, when, by whom)

Stored state changes only through the commands above; a page never stores state of its own except a draft in the browser.

| Edit | Who | Condition | Result |
|---|---|---|---|
| rename / change text of a project or milestone | owner | `expect` equals stored | value replaced, event written, thread-equivalent entry in the events view |
| same, `expect` differs | owner | another writer changed it | refused `stale`; the page shows the stored value and offers "take theirs" or "keep mine and write again" (the second sends a new `expect` equal to the stored value) |
| task title | owner or coordinator | any state except a task that does not exist | V36: thread note with old and new title |
| task body | owner or coordinator | local task, no run holds it, `expect` equals stored | V37: body description replaced, note and event |
| task body | owner or coordinator | tracker-owned task | refused `tracker-owned` |
| task body | owner or coordinator | a run holds the task | refused `running-task` |
| move milestone / project | owner | unknown id or anchor, anchor is the moved record itself, or (project) anchor has no rank | refused `unknown`, `same-anchor`, `anchor-unranked` |
| move milestone | owner | result would give two milestones one order | cannot happen (computed inside, I13 checked at the end); a violation rolls back |
| set priorities | owner or coordinator | every item passes V24 and its `expect` equals the stored priority | all applied (one V24 per changed item) or none; first failure is reported with its index (section 6.3) |

## 5. Concurrency and conflicts

- Every transaction runs under the storage's transaction mutex (see `roadmap-view.md`, insertMilestone), so two commands never interleave; the compare and the write of one command are one step.
- The compare-and-set (`expect`) is what stops a lost update between a page that has been open for an hour and the CLI or a second tab. It is per key, so two edits of different keys of one record both succeed.
- A move computes its place inside the transaction from the current order, so two drags in two tabs end in some order, never in a duplicate (I13 for milestones; for projects the rank rule of section 6).
- A conflict never closes the editor: the page keeps the user's draft, shows the stored value next to it, and the user picks. A network failure leaves the draft and repeats the same `commandId` so a write is made once.

## 6. Drag and drop to rank values

All three commands compute the place inside the transaction from the current stored order. The page sends an anchor (a record id), never a number, except for the task priority edit by number.

### 6.1 `moveMilestone { id, to: {first} | {after: Y} }` (owner)

1. Read the milestones of the project of `id`, sorted by (`order`, id). Unknown `id` or `Y` (or `Y` of another project): refuse `unknown`. `Y == id`: refuse `same-anchor`.
2. Remove X from the list; insert it at index 0 (`first`) or directly after Y.
3. Take the existing `order` values of the project, sorted ascending (the set `V`, `|V| = n`). Give the k-th milestone of the new sequence the k-th value of `V`. The set of order values does not change, so I13 (unique per project) holds by construction; it is still checked at the end of the transaction.
4. Every milestone whose order changed gets one event `milestone.moved {from, to}` (ascending by new order), taskId `milestone:<id>`. Nothing else of a milestone changes (the import mark is kept: a move is not a text edit).
5. Result `{ok: true, id, order, moved: [ids whose order changed]}`; moving to where it already is gives `moved: []` and no event.

### 6.2 `moveProject { id, to: {first} | {last} | {after: Y}, group? }` (owner)

Reading rule (the one the list already uses): projects sorted with the ranked ones first by rank (ties by id), then the unranked ones by id. A rank is `goal.order` when it is an integer. Let R be the ranked projects other than X, in that order, `n = |R|`.

| Step | Rule |
|---|---|
| 1 refuse | unknown `id` or `Y`: `unknown`; `Y == id`: `same-anchor`; `Y` has no rank: `anchor-unranked` (the page offers only ranked anchors, and `last`) |
| 2 index `i` | `first` -> 0; `last` -> n (after the last ranked project; unranked projects stay after it, ordered by id; a move never changes them); `after Y` -> (index of Y in R) + 1 |
| 3 neighbours | `prev = R[i-1].rank` if `i > 0` else none; `next = R[i].rank` if `i < n` else none |
| 4 new rank | none and none (R empty): `10`; only `next` (`first`): `next - 10`; only `prev` (`last`): `prev + 10`; both: if `next - prev >= 2`, `prev + floor((next - prev) / 2)`, else renumber |
| 4b renumber | when the rule asks for it (no integer strictly between `prev` and `next`, which includes equal ranks, or the new value would leave +-1,000,000,000): the sequence R with X inserted at `i` gets ranks `10, 20, 30, ...` in that order |
| 5 group | when `group` is given (a name or null), X's `goal.group` is set to it (null removes the key); no other project's group changes. The group is an attribute; the order is global across groups (the list shows a group by the best rank inside it), so a drag into another group is: set the group, then place X after the anchor, in one write |
| 6 unranked | an unranked project, in any group, stays unranked and is not written, except X, which is ranked by the move |
| 7 events | one `project.edited` per project whose `rank` or `group` changed (the keys changed are in `payload.changes`), in ascending order of the new rank; in the plain case that is X alone |
| 8 result | `{ok: true, id, rank, group, renumbered: [ids of other projects whose rank changed]}`; a move to where X already is (same rank, same group) writes nothing |

### 6.3 `setPriorities { commandId, actor, reason, items }` (owner or coordinator)

- **Not a new transition.** Each item is one existing V24 (`set-priority`) transition, decided and applied by the same code as `setPriority`; the batch only runs several of them in one transaction.
- **Contract.** `items` has 1 to 200 entries; every entry has its own `commandId`, a distinct `taskId` (a repeated `taskId` refuses the whole batch with `duplicate-task` before any write), `expect` (the priority the caller started from) and `priority` (an integer, as V24). The batch `commandId` makes the same batch again return the stored result and write nothing; each item `commandId` is also remembered, so an item replayed alone (for instance from `kim task priority`) returns its own result.
- **Transaction scope.** One storage transaction around the whole batch (the same `db.transaction` as `putMilestones`). Items are applied in the order given. Every item is first checked: task exists (`unknown`), caller allowed (`not-owner`), `expect` equals the stored priority (`stale`), V24's own checks. The first item that fails rolls back everything: nothing of the batch is written.
- **Events and notes.** Each item that changes the priority writes what V24 writes: one thread note by the actor on that task (`priority <from> -> <to>: <reason>`) and one `task.priority.changed {from, to, reason}` event. They appear in the order of `items`, so the sequence numbers of the events follow the array. An item whose priority already equals `priority` is V24:same: no note, no event. `rev` is neither compared nor raised (V24).
- **Result.** Success: `{ok: true, results: [{taskId, from, to, changed}]}` in the order of `items`. Failure: `{ok: false, reason, index, taskId, current?}`; `index` is the position of the failing item, `reason` is one of `unknown`, `not-owner`, `stale` (then `current` is the stored priority), `duplicate-task`, `too-many-items`, or a V24 refusal reason; no item was written.
- **Why a batch at all.** A drop that has no room between two neighbours is refused (below), so a drop changes one task (the usual case) or none; the batch exists for the multi-select drop of several tasks to a place and for the CLI/agents that reorder a list, so a half-applied reorder never shows.

### 6.4 Task lists in the page

- A task's position is its execution order. The page labels the list "Execution order: fast lane first, then higher priority, then older first" and shows the priority next to each task. A drag is offered only inside one lane (a drop cannot put a normal-lane task before a fast-lane one, because priority does not cross lanes), and only on a list sorted by that order.
- A drop between A (priority a) and B (priority b, below a, same lane) sets `priority = floor((a + b) / 2)` when `a - b >= 2`. With `a - b < 2` there is no value between: the page refuses the drop with the reason and shows the numeric field; it does not renumber other tasks (that would change the order of tasks outside the shown list). Tasks with equal priority keep their creation order, so a drop next to a task of equal priority needs `a - b >= 2` against the next different priority, or the numeric edit. Dropping first or last sets one above the top or one below the bottom of the shown list.
- The page sends `expect` (the old priority) with every item, so a task whose priority changed meanwhile is refused (`stale`).

## 7. Page behaviour

- Edit mode per field: the Edit button beside a title or text opens an inline editor (single line for titles, text area for texts); Save (or Enter in a single line) writes, Escape or Cancel discards. Nothing is written on blur.
- After a successful write the page rereads the record (the same read as the list) and shows the stored value; the page never keeps a value the ledger did not return.
- Errors name the reason in plain words (stale, not-owner, tracker-owned, running-task, too long) and keep the draft.
- Reordering is available only on the list sorted by rank (project list), by order (milestones in the detail) or by execution order (tasks of a lane; section 6.4); a sorted-by-title list shows no handle.
- A tracker-linked task shows, beside its title and priority fields, "A later change of this value in the tracker replaces your edit."; its description editor is not offered (`tracker-owned`).
- Who may write is decided by the server (section 2). Phase 1 shows an Edit button beside every editable text; the page has only the owner's sign-in, and a refusal (`not-owner`) is shown in the editor and keeps the draft. One helper (`editable` in `pages-view.ts`) serves every text: project title and text, the four milestone texts, and the task description; an open editor keeps its draft over a redraw, and a `stale` answer shows the stored text and expects it on the next Save.

## 7a. Browser writes: origin

The page writes with `POST /api/<module>/v<major>/<op>` and a bearer token in the `Authorization` header (no cookie, so no ambient credential for another site to ride on). What the server transport (`packages/plugins/transport/http`) does today and in this work: a bearer token is required before anything is learned about routes; the socket is bound to one address; the `Host` header must name the bound address or a configured name (DNS rebinding); the page's content-security-policy allows calls to its own origin only (`connect-src 'self'`); the server sends no CORS headers, so a page of another site cannot make a browser send the `Authorization` call (the preflight is refused). This work adds one check to the same place: when a request carries an `Origin` header, it must be the same origin as this server: the scheme this server speaks (http), and the host and port of the `Host` header (default ports left out, IPv6 in brackets), else `403`; `Origin: null` and any other form are refused. A client that is not a browser (the CLI, agents) sends no `Origin` and is unaffected. Test: `http.test.ts`, the Origin case.

## 8. CLI parity

| Command | New CLI |
|---|---|
| `editProject` | `kim project set <id> --title --text --group --tag --untag --rank` (the existing command, now over `editProject`) |
| `editMilestone` | `kim roadmap edit <project> <milestone> [--title --goal --deliverable --success]` |
| `setBody` | `kim task body <task> <text>` |
| `moveMilestone` | `kim roadmap move <project> <milestone> --first \| --after <m>` |
| `moveProject` | `kim project move <id> --first \| --last \| --after <id> [--group g]` |
| `setPriorities` | `kim task priorities <task>=<priority> ... --reason <text>` (expect is read from the ledger at call time; one batch) |

## 9. Phases and tests

- Phase 1 (names and texts): `editProject` (title, text), `editMilestone`, `setBody`, `expect` on `setTitle`, the CLI commands, the page's inline editors, `kim project set` moved onto `editProject`. Tests: ledger (each command: ok, same, stale, not-owner, limits, tracker-owned, running-task, one event), CLI, page logic (edit state machine, conflict display, draft kept).
- Phase 2 (places): `moveMilestone`, `moveProject`, `editProject` group and tags, task milestone and priority drops, `setPriorities`, drag handles. Tests: ledger (order result, I13, midpoint and renumber, concurrent moves), page logic (drop to anchor, no-room refusal).
- `roadmap-view.md` section 5 is updated in the commit that lands each phase (the two out-of-scope lines go away as they become true).

## 10. Decisions made without asking, and one open point

- Decided: task position is priority (reason: it is the only ordering key and the dispatcher reads it); a drop with no room is refused rather than renumbering other tasks, because a renumbering would change the order of tasks outside the shown list.
- Decided: a running task's body is not editable (reason: the run was started from that text).
- Open (not blocking phase 1): whether the owner wants a per-milestone task order that does not touch priority. It would need a stored field and a migration; not proposed now.
