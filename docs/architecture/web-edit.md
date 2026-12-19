# Editing the roadmap from the web: names, texts and places (#2138)

## Executive Summary

- Goal: the owner tidies the roadmap in the web page: rename a project, a milestone or a task, change their texts, and move them (project order and group, milestone order, a task's milestone and place). Today the web is read-only (`roadmap-view.md` section 5) and only the CLI can rename a task (`kim task title`), rank or group a project (`kim project set`) and link a milestone (`kim task milestone`).
- Scope: two phases. Phase 1: names and texts. Phase 2: places. Every write is a ledger command; the web page and the CLI call the same command.
- Impact: three new ledger commands for texts (`editProject`, `editMilestone`, `setBody`), two for places (`moveMilestone`, `moveProject`), one for task places (`setPriorities`); `kim project set` is rewritten on top of `editProject`. No new stored field, no migration.
- Risk: lost updates (two writers read the same record), the global meaning of task priority, and a drag that needs a rank value between two neighbours. Each has an answer below.

## Non-Obvious Decisions

- **No write path of its own for the web.** The page calls the same ledger commands as the CLI, with the owner's token. A second path would give two places that decide what a write means. Every new command also gets a CLI command, so the CLI and the web stay equal.
- **A narrow command per record, not `putProject` / `putMilestone` from the page.** Those two replace the whole `goal`. A page that read a project, changed one key and wrote the whole record back would erase a concurrent change of any other key. `kim project set` has the same flaw today (read, change a copy, write back); it moves to `editProject`, which merges only the keys it is given and compares the old value (cause removed, not patched).
- **Every edit carries the value it started from (`expect`).** The ledger refuses a write whose `expect` differs from the stored value (`stale`, with the current value). Nothing is silently overwritten. A write of the value that is already stored changes nothing (`same`), so a repeat is harmless.
- **Owner only in the page; the commands keep the rule of their siblings.** The page shows edit controls only when `whoami` says the caller is the owner. The commands enforce the rule themselves: texts of projects and milestones are owner only (as `putProject` is); a task's title, body and priority are owner or coordinator (as `setTitle` and `setPriority` are). A session or a run never reaches them.
- **Task position is its priority.** `priority` is the only ordering key a task has, and the dispatcher reads it. The page does not invent a second order for tasks. A drag between two tasks sets a priority between theirs; when the neighbours leave no room the page says so and offers the numeric edit (section 6).
- **Linked tasks keep their tracker-owned text.** The body of a task that a tracker owns is not edited here (`tracker-owned`); its title follows the existing V36 rule. A milestone or project text has no tracker.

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

## 3. Commands

All new commands take `commandId` (a repeat writes nothing) and `actor` (the bound principal, written by the server).

| Command | Request | Effect, in one transaction |
|---|---|---|
| `editProject` | `{ id, expect: {title?, text?, group?, rank?}, set: {title?, text?, group?, addTags?, removeTags?, rank?} }` | for every key in `expect`: compare it with the stored value; if any differs, refuse (`stale`, with the stored values of those keys); else merge only the keys in `set` into `title` / `goal` (`text`, `group`, `tags`, `order`); tags are added and removed (not replaced, so two tag edits never collide and need no `expect`); validate with the table of `roadmap-view.md` section 1 (one definition, `project-edit.ts` of the contracts); one event `project.edited` with the old and new values and the actor |
| `editMilestone` | `{ id, expect: {title?, goal?, deliverable?, success?}, set: {same keys} }` | same compare-then-merge on the four keys of the milestone's `goal`; status, order, dependencies and specification are untouched; the import mark is cleared (an edit ends the import's hold, as `putMilestone` does); one event `milestone.edited` |
| `setBody` | `{ taskId, expect: <old description>, description }` | refused for a task whose origin is not local (`tracker-owned`); refused for a task that a run holds (`running-task`) so a running task's request text never changes under it; sets `body.description` only (other body keys kept); `rev` is neither compared nor raised (as V24 and V36); one thread note (`description changed (<old length> -> <new length> characters)`, so a long text is not copied into the thread) and one event `task.body.changed` that holds the old and the new text |
| `setTitle` (extended, built) | adds optional `expect: <old title>` | refused `stale` when `expect` is given and differs; without `expect` it behaves as today |
| `moveMilestone` | `{ id, to: {first} \| {after: id} }` | computes the place inside the transaction, shifts the milestones between by one (same method as `insertMilestone`), checks I13 at the end |
| `moveProject` | `{ id, to: {first} \| {last} \| {after: id}, group?: string \| null }` | computes the rank inside the transaction (section 6) and sets `group` in the same write when given |
| `setPriorities` | `{ items: [{taskId, expect: <old priority>, priority}], reason }` | all or nothing; each item follows V24 (same note and event as `setPriority`); refused when any `expect` differs |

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
| move milestone / project | owner | unknown id or anchor | refused `unknown` |
| move milestone | owner | result would give two milestones one order | cannot happen (computed inside, I13 checked at the end); a violation rolls back |
| set priorities | owner or coordinator | all `expect` equal | all applied or none |

## 5. Concurrency and conflicts

- Every transaction runs under the storage's transaction mutex (see `roadmap-view.md`, insertMilestone), so two commands never interleave; the compare and the write of one command are one step.
- The compare-and-set (`expect`) is what stops a lost update between a page that has been open for an hour and the CLI or a second tab. It is per key, so two edits of different keys of one record both succeed.
- A move computes its place inside the transaction from the current order, so two drags in two tabs end in some order, never in a duplicate (I13 for milestones; for projects the rank rule of section 6).
- A conflict never closes the editor: the page keeps the user's draft, shows the stored value next to it, and the user picks. A network failure leaves the draft and repeats the same `commandId` so a write is made once.

## 6. Drag and drop to rank values

- **Milestones**: the order is a dense integer 1..n per project. Dropping milestone X after Y sends `moveMilestone {id: X, to: {after: Y}}`; the ledger renumbers the milestones between the two positions in one transaction. The page sends the anchor, not a number, so a stale list in the page cannot produce a duplicate.
- **Projects**: `goal.order` is a sparse integer, smaller first. `moveProject` sorts the effective order of all projects (the existing rule: ranked first, then by id), places X after Y and gives it the midpoint `floor((rank(Y) + rank(next)) / 2)`. If there is no integer between the two neighbours, it renumbers all projects whose rank is set with step 10 in the same transaction. Unranked projects stay unranked unless they are the moved one. Dropping into another group heading also sets that group.
- **Tasks**: the list a task is shown in is sorted by priority, higher first. A drop between A (priority a) and B (priority b, b below a) sets `priority = floor((a + b) / 2)` when `a - b >= 2`; with `a - b < 2` there is no value between, the page refuses the drop with the reason and shows the numeric field instead. Dropping first or last sets one above the top or one below the bottom of the shown list. The page sends `expect` with the old priority, so a task whose priority changed meanwhile is refused (`stale`). A drop that changes several tasks sends them as one `setPriorities`.
- A task priority is global (the dispatcher reads it), so the page labels the field "priority (higher runs first)" and a drop shows the new number before it is written.

## 7. Page behaviour

- Edit mode per field: the pencil beside a title or text opens an inline editor (single line for titles, text area for texts); Enter or Save writes, Escape discards. Nothing is written on blur.
- After a successful write the page rereads the record (the same read as the list) and shows the stored value; the page never keeps a value the ledger did not return.
- Errors name the reason in plain words (stale, not-owner, tracker-owned, running-task, too long) and keep the draft.
- Reordering is available only on the list sorted by rank (project list) or by order (milestones in the detail); a sorted-by-title list shows no handle.
- Writes are available only to the owner (section 2). Phase 1 shows an Edit button beside every editable text; the page has only the owner's sign-in, and a refusal (`not-owner`) is shown in the editor and keeps the draft. One helper (`editable` in `pages-view.ts`) serves every text: project title and text, the four milestone texts, and the task description; an open editor keeps its draft over a redraw, and a `stale` answer shows the stored text and expects it on the next Save.

## 8. CLI parity

| Command | New CLI |
|---|---|
| `editProject` | `kim project set <id> --title --text --group --tag --untag --rank` (the existing command, now over `editProject`) |
| `editMilestone` | `kim roadmap edit <project> <milestone> [--title --goal --deliverable --success]` |
| `setBody` | `kim task body <task> <text>` |
| `moveMilestone` | `kim roadmap move <project> <milestone> --first \| --after <m>` |
| `moveProject` | `kim project move <id> --first \| --last \| --after <id> [--group g]` |
| `setPriorities` | none (`kim task priority` stays one task at a time) |

## 9. Phases and tests

- Phase 1 (names and texts): `editProject` (title, text), `editMilestone`, `setBody`, `expect` on `setTitle`, the CLI commands, the page's inline editors, `kim project set` moved onto `editProject`. Tests: ledger (each command: ok, same, stale, not-owner, limits, tracker-owned, running-task, one event), CLI, page logic (edit state machine, conflict display, draft kept).
- Phase 2 (places): `moveMilestone`, `moveProject`, `editProject` group and tags, task milestone and priority drops, `setPriorities`, drag handles. Tests: ledger (order result, I13, midpoint and renumber, concurrent moves), page logic (drop to anchor, no-room refusal).
- `roadmap-view.md` section 5 is updated in the commit that lands each phase (the two out-of-scope lines go away as they become true).

## 10. Decisions made without asking, and one open point

- Decided: task position is priority (reason: it is the only ordering key and the dispatcher reads it); a drop with no room is refused rather than renumbering other tasks, because a renumbering would change the order of tasks outside the shown list.
- Decided: a running task's body is not editable (reason: the run was started from that text).
- Open (not blocking phase 1): whether the owner wants a per-milestone task order that does not touch priority. It would need a stored field and a migration; not proposed now.
