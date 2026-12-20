# Write requests: a worker asks for a write it may not make

Status: design, no code. Task #2132. Written against main `de9bde3` (every line number below is of that commit: `git show de9bde3:<file>`).

## Executive Summary

- Goal: a session that needs a roadmap write it is not allowed to make (add a milestone, change a milestone text, change a project goal) has an official way to ask for it, and the owner or a coordinator has one command to carry it out or refuse it. Nobody has to call `putMilestone` directly to get the work done.
- Change: one new artifact kind, `request`, owned by the requesting task. Its `meta` is a closed schema (`RequestMeta`); its state moves only through four rows (R1 to R4). An open request is shown as an action item (`kind act`) by the existing `todoOf`; no second list. Three operations are in the closed vocabulary `RequestOp`: `milestone.add`, `milestone.set`, `project.goal.set`. The owner and coordinator commands `kim roadmap milestone add|set` and `kim roadmap goal set` are the same operation applied in one step, through the same writer.
- Impact: ledger schema (one enum value, one artifact meta schema), the ledger commands `fileRequest`, `resolveRequest`, `withdrawRequest`, one read (`requests`), CLI `kim request ...`, `kim roadmap milestone ...`, `kim roadmap goal set`, `todoOf` gets one derived source. `putMilestone` without an origin gets a caller check (today none).
- Risk: a request is data that a coordinator applies; the apply re-checks the stored state, so a stale request is refused, never forced. The permission table (section 3) is a recommendation the chair may change: it is one constant.

## Non-Obvious Decisions

1. **The store is the artifact, not a new table and not an ask.** An `asks` row has no payload and models a question; a `request` is a payload with a dry-run result and a resolution. The artifact row already has a state in `meta`, an owner task, a `by` bound to the principal (`registerArtifact` sets `by` from the connection, `index.ts:2328`) and a derived action-item source (change lists, `action-items.md` section 2). A new `requests` collection would be a second place for a fact the artifact owns.
2. **The request carries the operation name and its arguments, not a command line.** A command line is free text that a coordinator would have to read and run (the original incident: a session called the write itself because nothing else existed). With a closed `RequestOp` and a strict argument schema per op, the apply is code: nothing is parsed or executed from the request.
3. **The dry-run is computed by code, twice.** At filing, so a request that can never apply is refused at once (no dead items); at apply, against the stored state at that time, so a stale request is refused `stale` and stays open for the owner to reject. The requester never supplies the dry-run.
4. **Direct commands and apply share one writer.** `kim roadmap milestone add` by a coordinator is "file and apply in one transaction": it stores a request already in state `applied`. So there is one writer path (`applyRequestOp`), one audit shape, and the direct command is not a way around the rules of the request.
5. **A request is not tied to the life of its task.** It stays open when the task ends: it is a question to the owner and a derived item until someone resolves it. (Cancelling it with the task would hide the very case where a session asks and ends.)

## 1. Facts this design is built on (main de9bde3)

| Fact | Where |
|---|---|
| The milestone writer is one function used by `putMilestone` and `putMilestones` | `packages/core/ledger/src/index.ts:1044` (`writeMilestone`), `:1606` (`putMilestone`), `:1690` (`putMilestones`) |
| `putMilestone` has no caller check. The only guard is on the `origin` field: `bindCaller` refuses an `origin` unless the principal is `user` or `coordinator` | `index.ts:2292` (`ORIGIN_OPS`), `:2311` |
| The text edits exist and are owner-only (`caller === 'user'`, a coordinator is refused `not-owner`): `ledger.editProject` (title, text, group, rank, tags) and `ledger.editMilestone` (title, goal, deliverable, success) | `index.ts:1615`, `:1656`; CLI `kim project set`, `kim roadmap edit` |
| No command adds a milestone except the import (`kim import roadmap`, origin required) | `apps/cli/src/import-roadmap.ts` |
| Artifact kinds are a closed enum; an artifact has exactly one owner, a task or a project, and only a `report` may belong to a project (I12) | `packages/contracts/src/modules/ledger.ts:309`; `core-schema.md` I12 |
| `registerArtifact` binds `by` to the principal for every connection | `index.ts:2328` (`if (op === 'registerArtifact') r.by = me`) |
| `todoOf` derives items from stored facts: a `change` artifact in state `submit_ready` is the item `change:<ref>` and ends when the state changes; the item kinds include `act` with completion `observed` | `action-items.md` sections 2 and 4 (T2, T4) |
| The caller is the bound principal; `isOwnerActor` is the user or a coordinator | `caller-identity.md`; `model.ts:309` |

## 2. Schema

```
RequestOp    = 'milestone.add' | 'milestone.set' | 'project.goal.set'      // closed; a new op is a code change

RequestArgs  (strict, one schema per op)
  milestone.add     { projectId, id, title, goal, deliverable, success, dependsOn: string[] }   // order: appended after the last milestone of the project
  milestone.set     { id, set: { title?, goal?, deliverable?, success? }, expect: { exactly the keys of set } }  // the shape of editMilestone; expect is required
  project.goal.set  { id, set: { title?, text?, group?, rank?, addTags?, removeTags? }, expect: { one key per changed field; `tags` stands for addTags and removeTags } }  // the shape of editProject (`editProject` takes addTags and removeTags, not an absolute tag list); expect is required

RequestMeta  (artifact kind 'request', owner = the requesting task, meta below; strict)
  by:          principal string of the requester                          // written by the engine from the bound caller; the artifact row has no `by` column
  op:          RequestOp
  args:        RequestArgs of that op
  state:       'open' | 'applied' | 'rejected' | 'withdrawn'              // the only state; derived views read it
  dryRun:      { ok: boolean, reason: string | null, diff: Record<field, { from: unknown, to: unknown }> }   // written by code at filing
  resolution:  null | { by: principal string, at: ISO time, reason: string | null, result: { ok: boolean, reason: string | null, changed: string[] } }
```

- **`expect` is required for the `set` ops and has one key per changed field** (for `project.goal.set`, `tags` covers `addTags` and `removeTags` and holds the whole stored tag list the requester saw): it is the stored value the requester saw. A filing without it, or with other keys, is refused `expect-required`. The dry-run at filing and at apply compares `expect` with the stored value, so a request is stale exactly when the target changed after the requester looked (the `stale` answer is `editMilestone`'s, `index.ts:1670`).
- **One stale rule, and it changes `editProject` on purpose.** The comparison of `expect` with the stored value is one function, `staleOf(stored, expect)`, used by the request path (filing and apply) and by `editProject` and `editMilestone`. Today `editProject` compares only `title`, `text`, `group` and `rank` against `expect`; `tags` are changed without a stale check (`index.ts` `editProject`, the loop over `['title','text','group','rank']`, and the `tags` diff computed after it). The shared function compares `tags` too (the stored array against `expect.tags`, as canonical JSON), so an `addTags` or `removeTags` change with a stale `expect.tags` is now refused `stale` on **both** paths. `expect.tags` is a new optional key of the `editProject` request in the ledger contract (a minor version); `tagsOfProject` (`packages/contracts/src/project-edit.ts`) is the value a caller reads (`editableOfProject` is unchanged). This is an intentional change of `editProject`: the stale rule has one definition, and the two paths cannot disagree. A caller of `editProject` that sends `expect.tags` today (none in the repo: `kim project set` sends `title` and `text` only, and the web page the same, to be confirmed by a search in step 1) keeps working when the value is current.
- `meta.by` is the requester (the bound principal, written by the engine, never taken from the request). The artifact row has no `by` column (only a `change` keeps its registrant in its meta, the same way), so the fact has one place: the meta.
- `state` is stored once (artifact meta); the action item and every list read it. `dryRun` is a record of what the writer said at filing; the apply never trusts it (decision 3).
- One new enum value `request` in `ArtifactKind` (ledger contract minor version) and `RequestMeta` in `packages/contracts`. No new table; no migration (old rows have no such kind).
- Limits: `args` at most 8 KB serialized; at most 20 `open` requests per requester principal (`request-limit`); the limit is a flood guard, and a count that cannot be read lets the filing through (fail open).

## 3. Who may do what (permission table; a recommendation, one constant `REQUEST_ACTORS`)

| Caller (bound principal) | File (R1) | Withdraw own (R4) | Apply (R2) | Reject (R3) | Direct command (file and apply) | Raw `putMilestone` without origin |
|---|---|---|---|---|---|---|
| owner (`user`) | yes | yes | yes | yes | yes | yes |
| coordinator | yes | yes | yes | yes | yes | yes |
| session, declared | yes | yes (own) | no (`not-owner`) | no (`not-owner`) | no (`not-owner`) | **refused `not-owner` (new)** |
| unknown | refused `identity-required` | no | no | no | no | refused |
| host (`system`: dispatcher, judgment, notifier) | **no** (refused `caller-not-allowed`: no `RequestOp` names the host, and a request needs a requester to withdraw and to answer) | no | no | no | no | yes (unchanged: imports and tests) |

**One meaning of "owner" for R2, R3 and R5.** The authority is on the target of the operation (a milestone or a project), and it is decided by the caller class only: `isOwnerActor(actor)` (the user or a coordinator, `model.ts:309`), the same for every project. It does not depend on who owns the requesting task, and it is not scoped per project in this version (the per-project coordinator is the open point (b) below; adding it later changes only `REQUEST_ACTORS`). `REQUEST_ACTORS` names the three decisions as data: `file: ['user','coordinator','session','declared']`, `resolve: owner-or-coordinator`, `withdraw: requester-or-owner-or-coordinator`.

Open for the chair: (a) whether a coordinator may also change milestone and project texts (today `editMilestone` and `editProject` are `user` only; this design lets a coordinator do it through `request apply` and the direct commands, and leaves `edit*` unchanged); (b) per-project coordinators. The default above is what the original incident needs: the coordinator session that works the roadmap is the one who must be able to write it.

## 4. Transition table

| # | From | Event | Condition (decided by code) | To | Actor | Writes (one transaction) |
|---|---|---|---|---|---|---|
| R1 | none | file | the caller kind is `user`, `coordinator`, `session` or `declared` (`system` is refused `caller-not-allowed`, `unknown` is refused `identity-required`); for a `set` op `expect` is present with the keys of `set` (`expect-required`); `op` in `RequestOp`; `args` valid; the requesting task exists and is not `done`; the writer's dry-run for `args` is `ok` (else refused with its reason, e.g. `milestone-exists`, `unknown-project`, `stale`); fewer than 20 open requests of the caller | `open` | owner, coordinator, session, declared (table in section 3) | artifact row (kind `request`, meta with `dryRun`), event `request.filed`; the command id makes a repeat return the first answer |
| R2 | `open` | apply | caller is owner or coordinator; the dry-run, run again on the stored state, is `ok` (else `stale` or the writer's reason, the request stays `open`); the state change is made first as a **conditional write on the stored row** (see the atomicity rule below), then the writer (same function as the direct commands) writes | `applied` | owner, coordinator | the write itself (a milestone row via `writeMilestone`, or the project/milestone text edit), `meta.state = 'applied'`, `meta.resolution`, event `request.applied` with the changes |
| R3 | `open` | reject | caller is owner or coordinator; `reason` 1 to 500 characters | `rejected` | owner, coordinator | `meta.state`, `meta.resolution`, event `request.rejected`, one structured system line on the requesting task's thread (`{event:'request.rejected', requestId, op, target, by, reason}`; the engine writes no sentence, `question-writers.test.ts`) |
| R4 | `open` | withdraw | caller is the artifact's `by`, or owner or coordinator | `withdrawn` | requester, owner, coordinator | `meta.state`, `meta.resolution`, event `request.withdrawn` |
| R5 | none | direct (`kim roadmap milestone add\|set`, `kim roadmap goal set`) | caller is owner or coordinator; `--task <n>` is required (refused `task-required` otherwise); same checks as R1 and R2 | `applied` | owner, coordinator | R1 and R2 in one transaction, the artifact owned by the named task (I12 allows only a task, or a project for a `report`: the ledger has no ownerless artifact, so a request cannot exist without a task) |

**Atomicity of R2, R3 and R4 (two callers with different command ids on one `open` request).** Each runs in one storage transaction and begins with the same step: read the artifact, require `meta.state = 'open'`, then write the new `meta` with `tx.update('artifacts', id, { meta: next }, { meta: <the meta just read> })` (the conditional write of the storage interface, `packages/contracts/src/storage.ts:61`, the form `applyPlan` uses with `rev` for tasks at `index.ts:638`). When it returns `false`, or the read already shows a terminal state, the answer is `not-open` with the current state and **nothing else is written**: the second caller's transaction writes no milestone, no event and no thread line. The conditional write comes before the milestone write, so the loser never changed the target. Test: two concurrent applies with different command ids give exactly one `applied` and one `not-open`, and the milestone changed once. If the storage cannot compare a JSON column in `expect` (the artifact `meta`, a milestone or project `goal`), step 1 decides it by a storage test first; the fallback is a numeric `rev` column on the row concerned (a schema change, one version bump), and the rest of this section reads the same with `rev` as the guard.

**The target row is guarded by the same technique (R2).** Inside the one transaction, R2 reads the target (the milestone or the project), evaluates `staleOf(stored, expect)` on that read, and writes the target with a conditional write whose `expect` is the very columns it read: `tx.update('milestones', id, patch, { goal: <goal read> })` for `milestone.set`, `tx.update('projects', id, patch, { title: <title read>, goal: <goal read> })` for `project.goal.set`. For `milestone.add` the guard is the primary key: `tx.insert` of an id that exists raises the storage's unique violation (`pglite/src/index.ts:325-326`), which R2 maps to `milestone-exists` and rolls back. A conditional write that returns `false` means the target changed after the read; R2 answers `stale`, the transaction rolls back (so the request artifact stays `open`, because its own conditional write was made in the same transaction), and nothing is written. So a request is applied only on exactly the state its `staleOf` check saw, and this does not depend on the transaction isolation level.

**`milestone.add` and the order of a project (I13).** The order of the new milestone is computed inside R2's transaction as the largest stored `order` of the project plus one, read in that same transaction. Two adds cannot read the same largest order: the second transaction starts only after the first has committed (the measured serialization below), so it reads the first one's milestone and takes the next number. The existing invariant is the second guard and is not new code: after the insert R2 calls `assertMilestoneOrder(tx, projectId)` exactly as `putMilestone` does (`index.ts:1606-1612`; `invariants.ts:102`), and two milestones with one order throw `MilestoneOrderError`, which rolls the whole R2 back (the request stays `open`, answer `milestone-order`). The primary key guards the id, the invariant guards the order, serialization makes the computed order unique; none of the three leans on another.

**The guard columns are the columns `staleOf` reads, from one constant.** `STALE_COLUMNS = { milestone: ['goal'], project: ['title', 'goal'] }` is used by `staleOf` (to read) and by the conditional write (to guard). Why these sets are complete (main de9bde3): a milestone's compared texts `title`, `goal`, `deliverable` and `success` are all keys inside the `goal` JSON column (`MILESTONE_TEXT_KEYS`, `milestoneTextOf`, `project-edit.ts:78-85`); a project's `title` is a column and its compared `text`, `group`, `rank` (stored as `goal.order`) and `tags` are keys inside `goal` (`editableOfProject`, `project-edit.ts:72-75`). Status, order and `dependsOn` of a milestone and status and settings of a project are neither compared nor written by these ops, so a change to them does not affect an apply. A test builds each `expect` key's source column from `STALE_COLUMNS` and fails when a compared key is not inside the guarded columns.

**Serialization, verified by measurement (2026-12-20).** Every ledger write goes through `storage.transaction`, which is `this.core.db.transaction(...)` of the PGlite database (`packages/plugins/storage/pglite/src/index.ts:281-284`). A probe on the test storage (the same PGlite implementation) opened transaction A, started transaction B from inside A without awaiting it, and waited 300 ms inside A: the order of the two bodies was `["A start","A end","B body"]`. So **a second transaction does not run until the first has ended**: between the read of the target and its write inside one R2, no other transaction can commit. The race the finding describes cannot happen in this storage. The probe becomes a permanent test (`storage-serial.test.ts`: the order above), so the claim is pinned: if the storage is ever replaced by one that interleaves, that test fails and this section is reopened.

The conditional writes stay as the second guard (cheap, and they make the correctness local to the statement: a different storage implementation keeps the property), but they are not what the design leans on today.

**The caller is the connection's principal.** For a call through a connection the name in the request is never read. A call of the host's own code (`system`; the command line without a server calls the same way, so the engine cannot tell them apart) keeps the name it gives, as every ledger command does (`callerOf`), and that name must still be a caller that may act: a host name such as `dispatcher` or `judgment` is refused `caller-not-allowed` (file) or `not-owner` (resolve). Binding the local command line to a principal was tried and reverted: it rewrites the caller of every local command and broke 7 existing CLI tests. **A refused command is not remembered**: the same command id sent again is judged again on the state then; only a success is replayed (as for every other ledger command).

States `applied`, `rejected`, `withdrawn` are terminal. `apply` of a request that is not `open` answers `not-open` (a repeat of the same command id answers the stored result). No transition reads free text; `reason` is a record for people.

The action item: while `state = 'open'`, `todoOf` shows `request:<artifactId>` (kind `request`, a new row of `ACTION_KINDS`: completion `observed`, input none, no owner-report bucket because that report lists questions; actors = the owners of the task's project; target `{ type: 'artifact', ref: <id> }`; origin `{ source: 'request', requestId, op, by, target }`; it ends when the state is not `open`). It is derived, never stored; it disappears when R2, R3 or R4 runs.

## 5. Commands

| Command | Row | Caller |
|---|---|---|
| `kim request file <op> --task <n> --args <file.json>` (prints the dry-run and the request id) | R1 | any session, declared, coordinator, owner |
| `kim request show <id>` / `kim request list [--state open] [--task <n>]` | read | any caller (artifact reads are not restricted by caller today, and a request is an artifact: `kim request list` is a filter over `artifactsList`; restricting it is a decision for the chair, not a default of this design) |
| `kim request apply <id>` | R2 | owner, coordinator |
| `kim request reject <id> --reason <text>` | R3 | owner, coordinator |
| `kim request withdraw <id>` | R4 | requester, owner, coordinator |
| `kim roadmap milestone add <project> <id> --title ... --goal ... --deliverable ... --success ... [--depends-on ...]`, `kim roadmap milestone set <id> ...`, `kim roadmap goal set <project> ...` | R5 | owner, coordinator |

A refusal prints the reason and, where the caller can act, the next step (the CLI rule of #2131: a reason alone is not enough).

## 6. Tests the code must have

- Each row of section 4, through the transport with bound principals (`h.as(principal)`; the claimed `actor` is never believed): R1 by session, declared, coordinator, owner; refused for `unknown`; R1 refused with the writer's reason when the dry-run fails (no artifact row is written); R2 and R3 refused `not-owner` for a session and a declared caller; R4 by the requester and refused for another session.
- Serialization is pinned (`storage-serial.test.ts`): transaction B started inside transaction A runs after A ends. This is the evidence that no other transaction can commit between the read and the write of one R2.
- Two `milestone.add` requests for different ids in one project, applied together with `Promise.all`: both are `applied`, the two orders are different and consecutive, and the project passes `assertMilestoneOrder`. With the seam that inserts a milestone with the computed order just before the insert of R2, the invariant throws, R2 answers `milestone-order`, the request stays `open` and nothing is written.
- Concurrent applies: two `apply` calls on one open request, started together with `Promise.all` and different command ids, give exactly one `applied` and one `not-open`, and the target changed once (it also exercises the conditional write of the request row).
- The conditional write of the target, tested as what it is: a seam `unsafeTestBeforeTargetWrite(tx, request)` (the shape of `unsafeTestAfterApply`, called inside R2 between the `staleOf` read and the target write) changes the target through the same transaction handle. This is **not** a race (section 4 shows none can occur); it makes the row differ from the value R2 read, which is the only thing the conditional write checks. For `milestone.set` and `project.goal.set` the write returns `false`, R2 answers `stale`, the target keeps the seam's value, the request is still `open` and no event is written; for `milestone.add` the seam inserts the same id and R2 answers `milestone-exists` with the same effects. The same test with the seam off applies once.
- R2 on a changed state: the stored milestone changed after filing; the apply answers `stale`, the request stays `open`, nothing is written.
- Atomicity: with the event writer made to throw, R2 leaves the milestone, the artifact state and the event all unwritten.
- One writer: a direct command and `apply` give the same stored milestone and the same event for the same arguments (a test that compares the two, so a second writer path fails it).
- The derived item: appears for an `open` request, disappears for each terminal state; `kim todo` lists it for an owner.
- The raw `putMilestone` without origin: refused `not-owner` for a session and a declared caller; allowed for the host, the owner and a coordinator; the import (`origin` set) unchanged.
- Stale rule: an `addTags` or `removeTags` change whose `expect.tags` differs from the stored tags is refused `stale` by `editProject` and by the request path alike (one function); a `title`, `text`, `group`, `rank` or `milestone` text mismatch still is; an `editProject` call without `expect.tags` is unchanged (a key not named in `expect` is not compared).
- Closed vocabulary: an unknown `op`, an `args` key outside the schema and a body over 8 KB are refused, and no free text is executed or written to a thread line by the engine (the source scan of `question-writers.test.ts`).
- Replay: the same command id for R1 to R4 changes nothing and answers the first result.

## 7. Delivery order (each step lands alone, after its review)

1. Contracts, schema and the one stale rule (built): the `request` artifact kind (ledger schema 17, contract 2.25.0), `RequestOp`, `RequestArgs`, `RequestMeta`, `REQUEST_ACTORS` and `missingExpect` in `packages/contracts/src/request.ts`; `staleOfProject`, `staleOfMilestone`, `tagsOfProject` and `STALE_COLUMNS` in `project-edit.ts`, used by `editProject` and `editMilestone` (so `editProject` now compares `tags`, with `expect.tags`); `storage-serial.test.ts`. The extraction of the dry-run and apply functions out of `writeMilestone`, `editMilestone` and `editProject` moves to step 2, where the first caller of them exists (an extraction with no caller cannot be tested for equal behaviour).
2. (built) The extraction: `planProjectEdit`, `planMilestoneEdit`, `planMilestoneAdd` and `dryRunOf` in `packages/core/ledger/src/request-plan.ts`, used by `editProject`, `editMilestone` and the dry-run (the first two behave as before, `edit.test.ts`). R1 (`fileRequest`), R3 (`rejectRequest`), R4 (`withdrawRequest`) in one transaction each, the second two beginning with the conditional write on the request row's `meta`; reads are `artifactsGet` and `artifactsList` (no new query); `kim request file|show|list|reject|withdraw`; the derived `request` action item (ledger contract 2.27.0, no schema change). Refusals added by the code: `unreadable` (a stored row that is not a request meta), `unknown` (no such request, milestone or project), `unknown-project`.
3. R2 and R5 with the one writer; `kim request apply`, `kim roadmap milestone add|set`, `kim roadmap goal set`.
4. The caller check on `putMilestone` (separate commit; the survey of its callers is in #2132). It must not stop `kim roadmap status`, which sessions use (`apps/cli/src/main.ts:1835`, and the web status change, `web-edit.md:30`): both call `putMilestone` with the stored `order`, `goal` and `dependsOn` and a new `status`. The rule, decided by one pure function `isStatusOnlyWrite(stored, req)` in the ledger: the milestone exists, `req.projectId` equals the stored `projectId` (a call that names another project would move the milestone), `req.order` equals the stored order, `canonicalJson(req.goal)` equals the stored goal, `req.dependsOn` as a set equals the stored one, and `req.origin` is absent. A call for which it is true is allowed for every caller as today; a call for which it is false (a new milestone, or any change of order, goal or dependencies) needs `isOwnerActor` for a connection caller (`not-owner` otherwise); the host and a call with `origin` follow today's rules. `putMilestone` takes the call context for this (it takes only the request today). Tests: a table of calls (new milestone; status only; projectId changed only; status plus a changed goal; changed order; changed dependsOn; same values) against the callers (owner, coordinator, session, declared, host), and the two CLI paths with a session credential.

Until step 2, the one-line worker instruction ("a refused write is not worked around: say so on the task and wait") is the stopgap: cause, no request path; removal condition, step 2 landed; owner, #2132.

## 8. Open points

1. Closed: a direct command needs `--task` (section 4, R5); there is no ownerless artifact in the ledger (I12).
2. Whether `milestone.set` may change `dependsOn` and `order` (not in this version: the order is checked by I13 over the whole project and belongs to a later op).
3. The chair's table (section 3, a and b). Default used: coordinators may apply, globally; changing it is one constant.
