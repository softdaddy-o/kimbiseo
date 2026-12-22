# Version-Control Conflicts of Workspace Units

Design for task #1972. Status: proposal, no code yet. It extends the workspace slot (core-extensions 4.15.1), the `change` artifact (4.15.11), the run result schema (core 4.3), the wait kinds (core-schema 5.2), the task transitions (5.3) and the run transitions (5.4). Rule numbers (V29 to V31, I13) continue the core numbering.

## Executive Summary

- **Goal.** Every isolation unit a workspace plugin gives a run (a p4 pending change, a Git worktree or branch, an SVN or Mercurial working copy) can collide with another entity that holds the same resource: another change, another run or task, or a person. A collision must come back as a typed, expected value, and KimBiseo must handle each type with a workflow that code alone decides. Today a collision is a thrown `Error` at `prepare` (counted as a start failure; the task is held after `maxStartFailures`), or a `verify` violation that ends the run as `policy` and parks the task in a `judgment` wait. Neither says what is held, by whom, or what to do.
- **Scope.** (1) A VCS-neutral conflict schema with seven kinds. (2) Workspace contract changes: a typed error at `prepare`, `inspect` (a superset of `verify` that returns violations and conflicts), `recheck` and `describeUnit`. (3) One new run outcome (`conflict`), one new wait kind (`vcs`), one question subject family (`vcs-conflict:`), one answer option (`adopt`), transitions V29 to V31 and invariant I13. (4) Ownership of an existing unit through the existing `change` artifact state machine. (5) Tests with fake `p4` and real `git`, and a rollout that starts with p4.
- **Impact.** Task 1966 can declare that it owns CL 73620, and its runs work in it legally. A run that needs a file open in CL 72471 ends `conflict`. When another task owns 72471, 1966 waits on the VCS fact itself (the file leaves 72471) and resumes without a person. When nobody owns 72471, the owner gets one question with the options wait, adopt, hand over, re-plan, close. No conflict is retried blindly or parked as a generic failure.
- **Risk.** (a) A plugin misclassifies a VCS refusal. Mitigation: a refusal it cannot attribute is `holderKind=unknown`, which always asks and never waits. (b) A run claims a conflict to skip work. Mitigation: the plugin confirms every claim, and an unconfirmed claim is a retryable failure. (c) Adoption lets a run edit a change a person still uses. Mitigation: adoption needs the same VCS identity and an explicit choice by the owner or a coordinator, and is never automatic. (d) P1 depends on run-result parsing that does not exist yet (section 7).

## Non-Obvious Decisions

1. **No conflict table and no task field.** The VCS itself is the truth about who holds what. KimBiseo keeps only its last observation, in places that already exist: the open `waits` row (`kind=vcs`) while the task waits, or the open `asks` row (`fromWait`) while it asks. I3 already allows at most one of the two, so one copy is stored at a time. The run result and the transition evidence keep the history.
2. **The plugin reports facts; the core attributes the holder.** A plugin sees change numbers, users, clients and lock owners, but not the ledger. The core maps a holder unit to a task (through `change` artifacts) or a run (through `sessions` run rows and their `workspace.json` refs) and derives `holderKind`. The disposition is one pure function in `contracts`, testable without a VCS.
3. **A conflict question is an escalation question with one more option.** V13e's question already stores `fromWait = {kind, on, span}` and answers `keep-waiting | hold | close | proceed` through V14. A conflict question reuses that record and those answers (`hold` is shown as "hand over to a person", `proceed` as "re-plan"), and adds only `adopt`.
4. **A new wait kind `vcs`, not `external`.** `external` is released by a signal someone must send, and nothing sends "the file left change 72471". `vcs` is re-decided at each `until` by calling the plugin's `recheck`, through the existing `recheck_extend` policy. This extends the values of `waits.kind` instead of adding a poller with its own state.
5. **The run claims, the plugin confirms.** A run that hits a refusal ends with `outcome=conflict` and names the paths or units. Only the plugin's `inspect` turns the claim into typed conflicts. An unconfirmed claim is a retryable failure, so a model cannot use `conflict` to skip work, and a race that cleared by itself costs one backoff.
6. **Violations beat conflicts.** If `inspect` finds a violation (a file moved or reverted out of a change the run does not own, a submit, a rewritten branch), the run ends `policy` as today, whatever it claimed. Moving files between changes is never a resolution KimBiseo performs; it adopts a whole change or waits.
7. **Ownership reuses the p4 change state machine.** The ledger already keeps append-only `change` registrations per `ref` (`opened`, `shelved`, `submit_ready`, `submitted`, `withdrawn`; `P4_STATES` in `packages/core/ledger/src/index.ts`). "Task T owns change C" is "the latest registration of C belongs to T and its state is `opened`, `shelved` or `submit_ready`". This design adds one terminal state (`released`) and one meta key (`unitKey`), not a second state vocabulary.
8. **Prepare-time conflicts are settled at the start site.** At `prepare` the task is still `ready` and `applyRunEnd` ignores tasks that are not `running`. The dispatcher therefore applies V29 where it handles `sessions.start` today, from `ready`, before the start-failure counter. Otherwise a missing owned change would be counted as a start failure and end as a hold with no reason a person can act on.
9. **Concurrent non-exclusive opens are not conflicts.** In p4 two clients can open the same non-exclusive file; the collision appears at submit or resolve, which is a person's step. `inspect` reports it as a note, not a conflict.
10. **A busy lock file is retried, not waited on.** `index.lock`, an SVN working-copy lock and an Hg `wlock` are usually held for seconds or are stale. The first one is a retryable failure; the same lock seen again on the next attempt is a stale lock, and a person decides (removing it is not KimBiseo's call).
11. **A unit records its task, never a worker** (core NOD 28, dual-execution.md 13.6). The ownership record says "task 1966 owns CL 73620" and nothing else about who. Who is acting in that unit right now is derived when it is read: the worker (`workerOf`) of the task's live run, from `sessions.byTask`; with no live run the unit has no acting worker. No conflict, wait, question or `change` meta stores a worker name, a person's label or a principal as the holder. The holder of a conflict is either a task id, a run id, or a VCS fact (unit, identity), and the screens join the worker in. Authorship of a change (for the self-review rule of `submit_ready`) is likewise derived from the runs that registered it (section 5), not from a stored principal.

## 1. Where conflicts appear today (trigger case)

- `workspace-p4` (`packages/plugins/workspace/p4/src/index.ts`) creates a new pending change per run. With `allowOpenedInOwnChange`, `verify` accepts a newly opened file only in that change. Task 1966's work is in CL 73620 (made by an earlier session), and some target files are open in CL 72471 (CL 73137 was merged into it). A run that works in 73620 gets `a file was opened outside the run's own change list`; `sessions` makes that `outcome=policy` (`packages/core/sessions/src/index.ts:647`), and V11 makes it a `judgment` wait. The decision made by hand for 1966 ("wait until 72471 is submitted, then apply in 73620") cannot be expressed.
- `verify` checks only files added to `p4 opened` (`index.ts:122-128`). A file reverted out of 72471, or moved from 72471 into the run's own change, is not seen as a violation today.
- A `prepare` exception becomes `lost` (`workspace-prepare-failed`). The task is still `ready`, so the dispatcher counts a start failure (`packages/core/dispatcher/src/index.ts:655-669`) and holds the task (V15) at `maxStartFailures`.
- The git plugins start detached at a base commit and do not collide at `prepare` today. They will once a task owns a branch or worktree (section 5). Git LFS file locks are the Git form of an exclusive lock.
- `workspace-p4` declares no `remote` capability, so it runs only on the server's machine today.

## 2. Conflict taxonomy

### 2.1 Schema (`packages/contracts/src/workspace.ts`)

```ts
export const ConflictKind = z.enum([
  'opened-in-other-unit', // the resource is in another unit of the same working area, and it can be in only one
  'exclusive-lock',       // the resource is locked for exclusive use by another holder
  'unit-owned-by-other',  // the unit the task wants to work in belongs to another identity or another task
  'unit-busy',            // the unit is in use: checked out elsewhere, or a lock file exists
  'dirty-path',           // the unit has uncommitted changes the task does not own
  'content-diverged',     // the task's work cannot be applied because the base changed the same paths
  'unit-gone',            // an owned unit no longer exists or is no longer pending
]);

export const UnitType = z.enum(['change', 'branch', 'worktree', 'working-copy', 'changelist', 'lock-file']);

export const VcsConflictSchema = z.object({
  /** sha256 of `vcs|kind|resource.type|resource.id|holder.unitKey ?? holder.unit?.ref`, first 16 hex. */
  key: z.string().regex(/^[0-9a-f]{16}$/),
  vcs: z.enum(['p4', 'git', 'svn', 'hg']),
  kind: ConflictKind,
  /** What is held. `path`: a depot path or a repository-relative path, never a local absolute path. `unit`: a change, branch, worktree or working copy. */
  resource: z.object({ type: z.enum(['path', 'unit']), id: z.string().min(1).max(1000) }),
  holder: z.object({
    unit: z.object({ type: UnitType, ref: z.string().min(1) }).optional(),
    /** The holder unit's stable key (3.1), when the plugin can compute it. Holder attribution reads this, never `ref`. */
    unitKey: z.string().regex(/^[0-9a-f]{16}$/).optional(),
    /** The holder is the same VCS identity as this workspace. p4: same user and client. git, svn, hg: same repository on the same machine. Git LFS and svn locks: same user. */
    sameIdentity: z.boolean(),
  }),
  phase: z.enum(['prepare', 'run', 'verify', 'recheck']),
  at: z.string(), // ISO
  /** The plugin's raw facts for people: the VCS message tail (redacted, at most 500 characters), the other user's name. Kept only in `runs.result` on the run's side; stripped before the conflict is stored in the ledger. */
  detail: z.record(z.string(), z.string()).optional(),
}).strict();
export type VcsConflict = z.infer<typeof VcsConflictSchema>;

/** Derived by the core (3.4). Never written by a plugin, never stored as its own fact. */
export type HolderKind = 'task' | 'run' | 'unclaimed' | 'other-identity' | 'lock' | 'unknown';
```

- `resource.id` for p4 is the depot path; for Git, SVN and Hg a repository-relative path. A local absolute path differs per machine and leaks folder names.
- What the ledger stores (`waits.on`, `asks.fromWait`, transition evidence) is the conflict without `detail`. The question text is built from typed fields only (4.3), so another person's name never reaches a channel or a tracker.

### 2.2 Kinds per VCS

| Kind | p4 | Git | SVN | Mercurial |
|---|---|---|---|---|
| `opened-in-other-unit` | A file is open in another pending change of the same client (a client file is in one change). Read from `p4 -ztag opened` (`change` field) | — (no file-to-unit binding) | A path is in another changelist of the same working copy (`svn changelist` moves it with only a warning) | — |
| `exclusive-lock` | A `+l` file opened elsewhere, or a file `p4 lock`ed elsewhere. Read from the default `p4 -ztag fstat` fields `otherLock`, `otherOpen` and `ourLock`; with edge servers, global exclusive opens from `p4 opened -x` | Git LFS lock by another user (`git lfs locks --json --path`) | `svn lock` by another user (the lock fields of `svn info`) | Only with a lock extension; none in core Hg |
| `unit-owned-by-other` | The change to adopt has another `User` or `Client`, or another task owns it (I13) | The branch to adopt is owned by another task | The working copy to adopt is owned by another task | The working copy or bookmark to adopt is owned by another task |
| `unit-busy` | — (a change is not checked out) | The branch is checked out in another worktree (classified from `git worktree list --porcelain`, not from the message, which differs between git versions), or `index.lock` exists | Working copy locked (`E155004`) | `wlock` or `lock` held |
| `dirty-path` | — | The adopted worktree has uncommitted changes at `prepare` (`git status --porcelain`) | Local modifications in the adopted working copy at `prepare` | Uncommitted changes in the adopted working copy at `prepare` |
| `content-diverged` | — (resolve at submit is a person's step) | The run's commit does not merge cleanly onto the moved base (`git merge-tree --write-tree` names the paths) | Out of date (`E155011`, `E160028`) | Merge conflicts on update or merge (a new head alone is not one) |
| `unit-gone` | The owned change is submitted (possibly renumbered), deleted or missing | The owned branch or worktree is gone | The owned working copy is gone | The owned working copy or bookmark is gone |

### 2.3 Where the conflict lives (single source of truth)

| Moment | Stored where | Notes |
|---|---|---|
| A run reports it | `runs.result.conflicts` (from `inspect`, or from the typed prepare error) | Run evidence, owned by `sessions`; the only place with `detail` |
| The task waits for the holder | the open `waits` row: `kind=vcs`, `on = {machine, project, plugin, conflicts}` | The only live copy while waiting |
| The task asks the owner | the open `asks` row: `subject = vcs-conflict:<setKey>:<n>`, `fromWait = {kind: vcs, on, span}` | The only live copy while asking (I3 excludes an open wait) |
| History | `transitions.evidence` of V29, V30, V31 and V12 | Append-only |

`setKey` is the first 16 hex of sha256 of the sorted conflict keys. `<n>` is 1 plus the number of earlier `vcs-conflict:<setKey>:*` questions of the task, so a set that comes back after its wait cap (4.2, V29w) gets a fresh question instead of reusing an old answer.

## 3. Workspace contract changes

### 3.1 Typed error and new methods

```ts
/** Thrown by `prepare`, and rebuilt by `callRemoteWorkspace` from `{ ok: false, error, conflicts }`. Every other error stays a plain failure. */
export class WorkspaceConflictError extends Error {
  readonly name = 'WorkspaceConflict';
  constructor(readonly conflicts: VcsConflict[]) { super(`workspace conflict: ${conflicts.map((c) => `${c.kind} ${c.resource.id}`).join('; ')}`); }
}

/** A unit the task owns (section 5), passed to `prepare` by the dispatcher. */
export interface OwnedUnit { unitKey: string; vcs: VcsConflict['vcs']; type: z.infer<typeof UnitType>; ref: string }

export interface TaskRef { id: string | null; project: string | null; units?: OwnedUnit[] }

export interface InspectResult {
  /** What the run did that it must not have. Non-empty: the run ends `policy`, as `verify` today. Fail-closed. */
  violations: string[];
  /** Conflicts confirmed for the run's claim. Empty when there was no claim. */
  conflicts: VcsConflict[];
  /** Facts that block nothing (NOD 9), for one thread entry. */
  notes: string[];
}

export interface WorkspaceInstance {
  prepare(task: TaskRef, run: RunRef): Promise<{ cwd: string; ref: unknown; env?: Record<string, string>; unsetEnv?: string[] }>; // may throw WorkspaceConflictError
  finalize(ref: unknown, outcome: WorkspaceOutcome): Promise<{ kept: boolean; detail?: unknown }>;
  /** Kept for plugins that do not declare `conflicts`. */
  verify?(ref: unknown): Promise<string[]>;
  /** After a run. `claim` is the run's `conflict` object, or null. Includes every check `verify` makes. */
  inspect?(ref: unknown, claim: { paths: string[]; units: string[] } | null): Promise<InspectResult>;
  /** Outside any run: is each conflict still held? Reads only; never opens, locks, reverts or deletes. */
  recheck?(conflicts: VcsConflict[]): Promise<Array<{ key: string; state: 'held' | 'cleared' | 'unknown' }>>;
  /** Outside any run: the facts of a unit, to validate a claim or an adoption. `state=submitted` also covers a change renumbered on submit. */
  describeUnit?(unit: { type: OwnedUnit['type']; ref: string }): Promise<{ unitKey: string; exists: boolean; state: 'pending' | 'submitted' | 'gone'; sameIdentity: boolean; files: number }>;
  /** Outside any run, on the dispatcher's request only: make a new empty pending unit for a task (p4: a new change with the neutral description). Used by `kim task own <id> --new`. */
  createUnit?(task: TaskRef): Promise<{ type: OwnedUnit['type']; ref: string; unitKey: string }>;
  classify(): Promise<Array<{ ref: unknown; state: 'active' | 'idle' | 'orphan' }>>;
}
```

- `WorkspaceOutcome` gains `conflict`. `finalize(ref, 'conflict')` keeps the unit (like `wait`).
- Manifest: `capabilities.conflicts?: { kinds: ConflictKind[]; adopt: boolean }`. A plugin that declares it must implement `inspect`, `recheck`, `describeUnit` and `createUnit`; with `adopt: true` it must honour `TaskRef.units`. The registry conformance (`packages/core/registry/src/conformance/workspace.ts`) checks this. A plugin without `conflicts` keeps today's behaviour, and a run under it that claims a conflict ends as an unconfirmed claim (V29u).
- **`unitKey`.** The first 16 hex of sha256 of a value the server reports and every machine sees the same way: p4 `p4|<serverID from p4 -ztag info>|<change>`; Git `git|<root commit of the repository>|<ref>`. A p4 server without a `serverID` cannot give owned units: `describeUnit` fails with `unit-key-unavailable`, and V31 refuses. A server address is never used, because aliases, proxies and brokers make it differ per machine. A p4 edge server or replica reports its own `serverID`, so machines behind different edges would compute different keys for one change; the key is exact only for machines that reach the same commit server, and a deployment with edges must name that server as the unit's host (P2 follow-up, not solved here). The p4 plugin also reads only: `change -o`, `describe -s -O`, `opened -a <file>`, `fstat <file>`, never a revert, reopen or lock.
- **Renumbered changes.** p4 may renumber a pending change on submit. `describeUnit` treats "no such pending change" as `submitted` when `p4 -ztag describe -s <ref>` resolves it to a submitted change, and as `gone` otherwise. To be confirmed against the real server in P2.
- **Remote machines.** The remote script protocol gains two cases. (1) An answer `{ ok: false, error, conflicts }` with a schema-valid, non-empty `conflicts` array is rethrown as `WorkspaceConflictError`; anything else stays the plain error it is today. (2) A new op `capabilities` answers the script's supported ops. The core creates a `vcs` wait only when `recheck` is supported on that machine; otherwise the disposition is `ask` (so an old script never leaves a wait that can only answer `unknown`).

### 3.2 Detection points

| Point | Who calls | What the plugin does | Result |
|---|---|---|---|
| `prepare` | `sessions.start` | Validates each `TaskRef.units` entry with `describeUnit`: exists, `pending`, `sameIdentity`. p4: works in the first owned change instead of creating one and records all owned changes in its meta. Git: checks out the owned branch (`unit-busy` if checked out elsewhere) or reuses the owned worktree (`dirty-path`, `unit-busy` for `index.lock`) | `WorkspaceConflictError` for `unit-gone`, `unit-owned-by-other`, `unit-busy`, `dirty-path`; other errors stay plain |
| during the run | the run | Nothing. The VCS refuses (an edit of a `+l` file, an edit of a file open in another change of the client, a checkout of a busy branch). The run must end with `outcome=conflict` and name what it needed (3.3). Stage P3 adds `kim ws probe <paths>` so a run can ask before it edits | the run's claim |
| run end | `sessions`, where `workspaceViolation` is called today | Violations as `verify` today, plus the snapshot diffed both ways: every `depotFile#change` of a change the run or task does not own that disappeared (reverted or moved) is a violation. Files opened in owned changes are allowed. Then each claimed path or unit is confirmed (2.2 sources) | `InspectResult` |
| `recheck` | the dispatcher, at each `until` of an open `vcs` wait and each round for an open `vcs-conflict:` question (V29c) | Re-reads each conflict's holder | `held`, `cleared` or `unknown` per key |

### 3.3 Run result (core 4.3)

```json
{ "outcome": "conflict",
  "conflict": { "paths": ["//depot/Game/Source/LoadingController.cpp"], "units": [], "note": "p4 said the file is open in change 72471" } }
```

- `paths` at most 200, `units` at most 20, `note` at most 500 characters, at least one path or unit. The claim is the whole final answer (or one fenced JSON block that is the whole answer); an answer that only quotes it is a result. An object with `outcome: "conflict"` that does not fit ends `invalid` (retryable), never as a result. A task schema with its own top-level `outcome: "conflict"` field cannot be used.
- The workspace's context lines tell the run: when the VCS refuses a file or a unit, do not work around it (no `reopen` out of another change, no lock break, no forced checkout, no lock-file removal); end with `outcome=conflict`.
- Dependency: core 4.3 lists `next`, `wait` and `ask`, but `sessions` parses only a result or a failure today (`RunResultSchema`, `RunFailSchema` in `packages/contracts/src/provider.ts`; the dispatcher maps `result`, `fail`, `policy`, `invalid`, `lost`). P1 adds the `conflict` outcome to what the provider parses. It does not depend on the other missing outcomes.

### 3.4 Holder attribution and disposition (pure, `contracts`)

`attributeHolder(conflict, ctx)`. `ctx` holds: this task's owned unit keys; the owned units of other tasks (`unitKey -> taskId`, from the latest `change` registrations); the units of live runs (the live runs from `sessions.active`, with the `ref` of their `workspace.json`; an `external` run has no workspace record and adds no unit here).

- The holder kinds name the relation of the holder unit to the ledger, not a worker. `task` means another task owns the unit, whoever (if anyone) works that task now. `other-identity` means another VCS user or client, which may be a person or another machine; it is not the worker kind `person` of dual-execution.md 13.1. `unclaimed` means no task owns the unit; it is not the "unowned" display of a task with no live run.
- The acting worker of a `task` holder is shown, never stored: the stored question text and thread entry say only `task <id>`; views (CLI, web, report) join `by <workerOf(live run)>` or `no live run` when they render.
- A holder task whose live run is `external` (a session, a person or the owner works it) is still `task`: the file is held by work in progress, and waiting is right. A holder task with no live run is also `task`: its unit is pending (for example waiting for a person's submit), and the `vcs` wait's escalation clock reaches the owner if that never happens.

| Condition (first match) | `holderKind` |
|---|---|
| `holder.unit.type = lock-file` | `lock` |
| `holder.unitKey` is owned by another task | `task` |
| `holder.unit` is the unit of a live run of another task | `run` |
| `holder.sameIdentity` and no task owns the unit | `unclaimed` |
| `holder.sameIdentity = false` | `other-identity` |
| otherwise (no unit and no key, a unit with no key, or a key only this task owns) | `unknown` |

A unit the task itself owns is never a holder: `inspect` accepts files in owned units, so no conflict names one.

`disposeConflicts(conflicts with holderKind, history)` returns `retry`, `wait`, `ask` or `replan`. `history` is the task's transition log, read in the same transaction.

| Rule (first match) | Disposition |
|---|---|
| any kind `unit-gone`, `unit-owned-by-other` or `dirty-path` | `ask` |
| any `holderKind` in `unclaimed`, `other-identity`, `unknown` | `ask` |
| any `holderKind = lock`, and the previous run of the task did not end with a conflict of the same `key` | `retry` |
| any `holderKind = lock` (the same lock again: suspected stale) | `ask` |
| every kind is `content-diverged`, and fewer than 2 earlier V29r rows have the same `setKey` | `replan` |
| every `holderKind` in `task`, `run`, the plugin on that machine supports `recheck`, and fewer than 3 earlier V29w rows have the same `setKey` | `wait` |
| otherwise | `ask` |

A `content-diverged` conflict has no holder, so its `holderKind` (always `unknown`) is ignored by rows 2 to 4, row 6 applies only to a set with no divergence (a wait cannot clear a divergence), and its kind is read by rows 1, 5 and 7. A divergence-only question after the re-plan cap recommends `hold`. A unit with no `unitKey` is `unknown`, never `unclaimed`: ownership is read by key. Implemented in `packages/contracts/src/vcs-conflicts.ts`.

The function is total and has no I/O, so each row is one unit test.

## 4. Transitions

### 4.1 New wait kind (5.2)

| kind | `on` | Release condition | Decision trigger |
|---|---|---|---|
| `vcs` | `{machine, project, plugin, conflicts}` (conflicts without `detail`) | `recheck` answers `cleared` for every key | at `until`, through `recheck_extend` (no separate clock) |

- `span = spanMin` (15 minutes by default), so the VCS is asked about every 15 minutes. `onExpire = recheck_extend`: a holder that never releases reaches V13e at `escalateAfter`, with the standard escalation options.
- `unknown` from `recheck` (machine unreachable, plugin error) is "not met". Nothing is released on a guess, and the escalation clock still runs.

### 4.2 Task transitions (5.3)

All V29 rows require `task.rev == run.taskRev` and a confirmed conflict set. "From" is `running` (0 questions) for a run that ended, or `ready` when `evidence.phase = prepare` (applied by the dispatcher at the start site, NOD 8).

| # | From | Event | Condition (decided by code) | To | Actor | Recorded |
|---|---|---|---|---|---|---|
| V29t | `running`, `ready` (prepare) | `run-end:conflict` | disposition `retry` | as V10 (`ready`, `nextRunAt` backoff; V11 at the attempt cap) | dispatcher | evidence `{runId, phase, conflicts, holderKinds, disposition}` |
| V29w | `running`, `ready` (prepare) | `run-end:conflict` | disposition `wait` | `waiting` + 1 `vcs` wait | dispatcher | as V29t, plus one `system` thread entry naming resources and holder kinds |
| V29a | `running`, `ready` (prepare) | `run-end:conflict` | disposition `ask` | `running` + 1 `asks` row: `kind=decision`, `subject=vcs-conflict:<setKey>:<n>`, `fromWait={kind: vcs, on, span}`, `options` and `recommend` from 4.3, `reversible=true` | dispatcher | as V29w; the run's own summary as a `note` |
| V29r | `running`, `ready` (prepare) | `run-end:conflict` | disposition `replan` | `ready`, `nextStep = {kind: work, text: "re-plan: the base changed the same paths: <paths>", by: dispatcher, at}` | dispatcher | as V29w |
| V29u | `running` | `run-end:conflict` | the run claimed a conflict and `inspect` confirmed none, or the plugin does not declare `conflicts` | as `run-end:fail` with `reason=other`, `retryable=true`, detail `conflict-unconfirmed` (V10, then V11 at the cap) | dispatcher | as V10 |
| V29c | `running` (1 open `vcs-conflict:` question) | `conflict-cleared` | `recheck` answers `cleared` for every key of `fromWait.on.conflicts` before an answer | `ready`; the question becomes `cancelled` with `answer={cleared: true}` | dispatcher | one `system` thread entry `conflict cleared before an answer` |
| V14 (extended) | `running` (1 open question) | `answer` | the subject starts with `vcs-conflict:`. `keep-waiting`, `hold`, `close` and `proceed` behave as for an escalation question (5.2): a new wait from `fromWait`, `held`, `done`, `ready`. `hold` is labelled "hand over to a person", with reason `vcs-handover:<setKey>`; the person resumes it with V16 | as 5.2 | user, judgment run relaying a user entry | as V14 |
| V30 | `running` (1 open `vcs-conflict:` question) | `answer` (`adopt`) | `adopt` was offered (4.3). Before the transaction, the dispatcher calls `describeUnit` for each holder unit; each is `exists`, `state=pending`, `sameIdentity`. I13 holds after the claim | `ready`; one `change` registration per adopted unit (section 5) in the same transaction; `nextStep.text = "adopted <units>"` | user, judgment run relaying a user entry | evidence `{askId, units, describe results}`. A failed `describeUnit` refuses the answer; the question stays open with one `system` thread entry saying why |
| V31 | any state but `done` for a claim (a task has no `cancelled` state; `done` is the only end); any state for a release | `claim-unit`, `release-unit` | `dispatcher.claimUnit` and `dispatcher.releaseUnit` (CLI `kim task own <id> --unit <ref> [--machine <m>]`, `kim task own <id> --new [--machine <m>]`, `kim task disown <id> --unit <ref>`). The dispatcher checks the caller, calls `describeUnit` (or `createUnit` for `--new`) itself on the machine, and then calls `ledger.claimUnit` / `ledger.releaseUnit` with `actor=dispatcher` and the caller in `evidence.requestedBy` (as V29 records the run). `ledger.claimUnit` and `ledger.releaseUnit` accept the actor `dispatcher` only and are not on the handler surface a session can call; a direct call is refused `actor-not-allowed`. Callers the dispatcher accepts: `user` or `coordinator:<guid>` for any existing unit and for `--new`; the principal `claimedBy` of the task's live `external` run **only** for `--new` (a session gets a change KimBiseo made for it and never claims an existing one, so no change a person made can be taken by a session; a change the session already made by hand is claimed by the owner or a coordinator). The live-run check is ledger-local and in the same transaction: the task is `running`, the last V4 evidence names that run and its `claimedBy` equals `requestedBy`, and no run-end transition came after (the I6 evidence; requires X2 and X2d to put `claimedBy` in the V4 evidence). A `kimbiseo` run (work or judgment) never calls V31; its change gets in only by the run-end registration. Refusals: `not-owner`, `already-owned`, `unit-exists` (a `--new` unit already registered), `not-live-claimer`, `unit-owned` (I13), `unit-in-run` (the unit is the workspace unit of another task's live run, from `sessions.active`), `task-done`. Conditions: `exists`, `state=pending`, `sameIdentity` | state unchanged; `rev` neither raised nor compared (as V24) | dispatcher, on behalf of user, coordinator, or the claimer of a live `external` run (`--new` only) | one `note` entry `unit <ref> claimed` or `released`, a `task.unit.changed` event; a claim of an existing unit has `runId` null and `meta.via=claim`; a `--new` unit made for an `external` run is registered `opened` with that run's `runId` and `meta.via=new` |

- V29a never reuses an earlier answer. A set that recurs after `keep-waiting` waits again (V29w) until 3 waits for the same `setKey`, then gets a new question (`<n>` + 1). An answered `hold` or `close` is never replayed, because each question has its own subject.
- V29 is applied only by the dispatcher from a run result or a typed prepare error, like V5 to V11. A judgment run cannot request V29, V30 or V31; it relays a user's answer through V14, which can become V30.
- 5.3a rows: V29t is V10's row; V29w is V8's (W=1, Q=0); V29a is V9's (W=0, Q=1, `running`); V29r is V7's; V29c and V30 are "V14 answer → ready"; V31 is V24's (unchanged). From `ready` (prepare): V29w gives `waiting` with W=1 (I4 holds); V29a gives `running` with Q=1 (I5 holds; I6 constrains only `running` with 0 questions, as for V13e). No invariant decision changes.

### 4.3 Question options (V29a)

| Option | Offered when | Recommended when |
|---|---|---|
| `keep-waiting` (wait for the holder) | the plugin on that machine supports `recheck` | every `holderKind` is `other-identity` and every kind is `exclusive-lock` or `opened-in-other-unit` |
| `adopt` (take the holder's whole unit into this task) | the plugin declares `adopt`, and every holder is `unclaimed` (same identity, no owner task) | never (Open question 2) |
| `hold` (hand over to a person) | always | `unit-owned-by-other`, `dirty-path`, `holderKind` `lock` or `unknown` |
| `proceed` (re-plan without these resources) | always | `unit-gone`, or any `unclaimed` holder |
| `close` | always | never |

The question text is built by code from typed fields: resource, kind, holder unit type and ref, holder kind. It contains no `detail` and no worker name or principal. No model writes it.

### 4.4 Run transitions (5.4)

| From | Event | Condition | To |
|---|---|---|---|
| `reserved` | prepare conflict | `prepare` threw `WorkspaceConflictError` | `ended`, `outcome=conflict`, `result = {phase: prepare, conflicts}`. No process was started; `finalize(ref, 'conflict')` is not called because nothing was prepared. A plain `prepare` error stays `lost` (`workspace-prepare-failed`) |
| `running` | end | `exit.json` exists and the parsed outcome is `conflict` | per 4.5 |

`runs.outcome` gains `conflict` (the enum at `packages/core/sessions/src/index.ts:79`).

### 4.5 Decision order at run end (code, `sessions`)

1. `inspect` (or `verify` for plugins without it). An unreachable machine holds the run, as today.
2. Violations not empty: `policy` (unchanged, V11).
3. Timeout, tool error, invalid output: unchanged.
4. Parsed `outcome=conflict`: confirmed conflicts give `conflict`; none gives `fail` (V29u).
5. Any other outcome: unchanged. `inspect.notes` become one `system` thread entry.

## 5. Ownership of an existing unit

- **Record.** A `change` registration (4.15.11) whose meta carries `unitKey`, `machine` and `project` besides `vcs`, `ref` and `state`. The latest registration per `ref` is the state, as today. Owned states: `opened`, `shelved`, `submit_ready`. The new terminal state `released` means "no task owns it any more; the change itself is untouched". Reopening a `released` change follows the existing rule for `submitted` and `withdrawn` (only the user or a coordinator).
- **I13.** Among the latest registrations per `unitKey`, at most one task holds an owned state. Checked at the end of the write transaction, like I1 to I12. A claim of a unit another task owns is refused `unit-owned`.
- **What is recorded about who.** Only the task (`artifacts.taskId`) and, for a registration a run made, its `runId`. The acting worker of the unit is derived: `workerOf` of the task's live run from `sessions.byTask`, or none when the task has no live run (core NOD 28). A handover or reassign (dual-execution.md X11, X12) moves the acting worker of all its units without a write. **Authorship** for the self-review rule of `submit_ready` (today `p4ChangeRules` builds `authors` from the `by` of `opened` and `shelved` registrations) becomes derived the same way: the authors are `workerOf(run)` for each `opened` or `shelved` registration with a `runId`. A V30 or V31 registration (`runId` null, `meta.via=claim`) is a claim, not authorship, so an owner or coordinator who claims a change can still review it, and every run-registered change names its real worker instead of the shared actor `dispatcher`. To keep the author set from being empty: an `opened` or `shelved` registration that is not `via=claim` must carry a `runId` of its task that belongs to the caller, else it is refused `change-run-missing` (no `runId`) or `change-run-not-caller` (someone else's run). Belongs to the caller: for an `external` run, `claimedBy` equals `by`, or `by` is `user` and the run's worker is a `person` or the owner (as X4 to X6); for a `kimbiseo` run, `by` is `dispatcher` (code only: the one code principal `actorClass` in `packages/core/ledger/src/model.ts` knows; the run-end registration of the sessions module is written with that same actor). For the V31 `--new` registration (marked `meta.via=new`, a value only `ledger.claimUnit` writes), which the dispatcher writes with `by=dispatcher` and the session in `evidence.requestedBy`, the rule above is applied to `requestedBy` instead of `by`, in the same transaction: the `external` run must be live and its `claimedBy` must equal `requestedBy`, and the author is `workerOf` of that run (`session:<principal>`). Any other `by=dispatcher` registration naming an `external` run is refused `change-run-not-caller`. The run must be live, or ending in the same transaction: the run-end registration of `sessions` is written in the same transaction as the run's end and is checked against the run as it was before that end; and `submit_ready` with an empty author set is refused `change-self-review` (today the `'unknown'` author has that effect). `checks.reviewedBy` must be a worker id in the `workerOf` format (`kimbiseo:<runId>`, `session:<principal>`, `person:<name>`, `owner`) so it can be compared with the authors; free text is refused `change-reviewer-invalid`. Registrations from before this rule with `runId` null and no `via` keep the old `by` reading (legacy, until they end). The `by` meta stays as an audit record that no rule reads. Until that derivation exists, an `opened` or `shelved` registration may carry `meta.author` (`kim change register --author`): the owner or a coordinator who registers a change list for a worker names the worker, and the self-review rule compares `reviewedBy` and the registrant of `submit_ready` with that author instead of with the coordinator. Any other caller can only name itself (`change-author-invalid`). A later `opened` or `shelved` registration that names an author and was made by the owner or a coordinator supersedes every earlier author: it becomes the only author source, and the replaced authors are kept in its `replacedAuthors` and in one `system` thread line (`{"event":"change.author",...}`). Without a named author the registrant counts as before. This changes `p4ChangeRules` and is part of P1, with tests for both directions (a claimer may review; the run's worker may not).
- **Who registers.** V31 (owner or coordinator, or the principal `claimedBy` of the task's live `external` run, only through `--new`; see the V31 row), V30 (the owner's `adopt` answer), and `sessions` for a run's own new change: on **every** outcome, a run change with at least one opened file is registered `opened` for the run's task (an empty one is not). If that registration is refused (I13: someone claimed the unit for another task during the run, which V31 refuses with `unit-in-run`, so only through a race), one `system` thread entry says so and the run outcome is unchanged. So the next run of the same task works in it instead of colliding with its own leftover as `unclaimed`.
- **Leaving ownership.** An `external` signal or a `describeUnit` that says `submitted` registers `submitted`; `gone` registers `withdrawn`; V31 release registers `released`. A claim on a `done` task is refused (`task-done`), so a finished task never starts holding a unit others must wait for; a done task that already owns a pending unit keeps it until submit, and others wait on it with the normal escalation. A done task keeps an `opened` or `shelved` change until it is submitted: the person submits, KimBiseo does not. Empty leftover changes are reported by `classify` and removed only by a person (4.15.1, unchanged).
- **External runs.** An `external` run (dual-execution.md 13.1) has no process and no `prepare`, so nothing inspects it: a session, person or owner working an owned unit is trusted as today, and the ledger only knows that the task owns the unit. When such a task is handed back to KimBiseo (X11 `--to kim`), the next dispatcher run gets the unit in `TaskRef.units` and works in it.
- **Use.** At S1 the dispatcher reads the task's `change` artifacts, keeps the latest registration per `ref` in an owned state whose `machine` and `project` match the placement, and passes them as `TaskRef.units`. Placement prefers the machine that holds an owned unit (a p4 client is one machine's folder).
- **Task 1966.** `kim task own 1966 --unit 73620 --machine <the machine of that client>`. `dispatcher.claimUnit` calls `describeUnit({type: change, ref: 73620})` through the project's workspace entry on that machine (the chair or a coordinator runs it: 73620 was made before any current run), gets `pending` and `sameIdentity=true`, and V31 registers it. The next run's `prepare` works in 73620 and `inspect` accepts files opened there. If task 1851 owns 72471, a run that needs `LoadingController.cpp` ends `conflict` with holder kind `task`, and 1966 waits (`vcs`) until the file leaves 72471, then resumes: the decision made by hand on 2026-12-12, now decided by code. If no task owns 72471, the owner gets the question.

## 6. Test plan

### 6.1 Pure functions (`contracts`)

- `VcsConflictSchema`: valid and invalid samples; `key` and `setKey` are stable under reordering; `detail` is stripped by the ledger-storage projection.
- `attributeHolder`: one test per row of 3.4, and first-match precedence.
- `disposeConflicts`: one test per row; mixed sets (`task` + `other-identity` gives `ask`); the `replan` cap at 2; the `wait` cap at 3; `lock` first time `retry`, same key again `ask`; no `recheck` support gives `ask`.
- Question builder: options and recommendation per 4.3 row; the text contains no `detail` value.

### 6.2 `workspace-p4` with the fake (`packages/plugins/workspace/p4/test/fake-p4.mjs`)

Extend the fake state with `changes[n] = {status, user, client}`, `opened[] = {depotFile, change, client, user}`, per-path `fstat` lock fields (`otherLock`, `otherOpen`, `ourLock`), `info.serverID`, and a renumber map for submitted changes.

- `prepare` with `units=[73620]` works in 73620 and creates no change; a submitted unit throws `unit-gone`; another user's change throws `unit-owned-by-other`; no `serverID` fails `describeUnit` with `unit-key-unavailable`.
- `inspect` with a claim on a path open in 72471 of the same client: `opened-in-other-unit`, `holder.unit.ref=72471`, `sameIdentity=true`.
- A claim on a `+l` path opened by another user: `exclusive-lock`, `sameIdentity=false`.
- A claim on a non-exclusive path opened by another client: no conflict, one note.
- A file moved from 72471 into the run's change during the run, and a file reverted out of 72471: both are violations, and the claim is not looked at.
- A file opened in the owned change: no violation.
- `recheck`: `held` while the file stays in 72471; `cleared` after it moves or 72471 is submitted (also renumbered); `unknown` when the fake exits non-zero.
- `unitKey` is equal for the same `serverID` and change on two instances with different server addresses.

### 6.3 Git plugins (real `git` in a temporary repository, as the current tests do)

- `git-worktree` `prepare` with an owned branch checked out in another worktree: `unit-busy` (from `worktree list --porcelain`).
- `index.lock` present: `unit-busy`, holder `lock-file`; first time `retry`, the same lock on the next attempt `ask`.
- An adopted worktree with an untracked file: `dirty-path`.
- `git-clone` `content-diverged`: the base moved with a conflicting edit; `git merge-tree --write-tree` names the path.
- Git LFS locks: a fake `git-lfs` on `PATH` answering `locks --json`.

### 6.4 Core (`sessions`, `dispatcher`, `ledger`) with a fake workspace plugin

- Prepare-time conflict: run `reserved -> ended(conflict)`, task `ready -> waiting` (V29w) or `running` + question (V29a), settled at the start site; the start-failure counter does not move.
- Each V29 row, V29c, V30 (and its refusal when `describeUnit` fails), V31 (`not-owner`, `unit-owned` from I13, `unit-in-run`, `task-done`, a session asking for an existing unit, a direct `ledger.claimUnit` call refused `actor-not-allowed`, a lapsed or reassigned session refused in the same transaction). Authorship: a coordinator who claimed a change may register `submit_ready` as reviewer; the worker of the run that registered `opened` may not; a legacy registration keeps the `by` rule. An `opened` or `shelved` registration without a `runId` is refused `change-run-missing`; one naming another caller's run (a session naming a `kimbiseo` run of the same task) is refused `change-run-not-caller`; the run-end registration of `sessions` in the run's end transaction is accepted; a session's `--new` gives an `opened` registration with `by=dispatcher`, `requestedBy` the session, and authors {`session:<principal>`}, and a later `submit_ready` naming that session as `reviewedBy` is refused `change-self-review`; a `by=dispatcher` registration naming an `external` run outside `--new` is refused; `submit_ready` with no authors is refused; a free-text `reviewedBy` is refused.
- Every new row runs the I1 to I13 checks after the transition (5.3a).
- The `vcs` wait: released at `until` by `recheck`; `unknown` keeps it; expiry escalates through V13e.
- A recurring set after `keep-waiting`: waits up to 3 times, then a new question `<n>=2`; an answered `hold` is not replayed.
- A run's own non-empty change is registered on `fail`, `policy` and `conflict` outcomes, and the next run gets it in `units`.
- Remote: a fake link answering `{ok: false, conflicts}` gives `WorkspaceConflictError`; malformed `conflicts` stays a plain error; a script without `recheck` in `capabilities` turns `wait` into `ask`.
- Conformance: a plugin that declares `conflicts` without `recheck` fails registration.

## 7. Rollout

| Stage | Content | Done when |
|---|---|---|
| P1 contracts, ledger, sessions, dispatcher | Schemas, `attributeHolder`, `disposeConflicts`, parsing of the `conflict` run outcome, `runs.outcome=conflict`, `waits.kind=vcs`, V29 to V31, I13, the `released` change state, the run-end decision order (4.5), V29 at the start site, the remote protocol cases, conformance | 6.1 and 6.4 pass with a fake plugin; no real plugin changed |
| P2 `workspace-p4` | `units` in `prepare`, `inspect` (two-way snapshot diff), `recheck`, `describeUnit`, `createUnit`, `unitKey` from `serverID`, registration of a run's non-empty change, `remote: true` with a bundled script (as `workspace-git-worktree`), `kim task own`/`disown` | 6.2 passes; task 1966 claims 73620 and one run works in it; independent review |
| P3 run-time probe | `kim ws probe <paths>`: a read-only `inspect` with a claim, callable inside a run | a run that probes a held path ends `conflict` without trying the edit |
| P4 Git | `git-worktree` and `git-clone`: owned branches, `unit-busy`, `dirty-path`, LFS locks, `content-diverged` | 6.3 passes |
| Later (not task #1972) | SVN and Mercurial plugins against the same conformance | conformance passes |

P1 to P4 are in one Git repository and run in order. P2 changes nothing for a task that owns no unit, except that `inspect` now also catches files reverted or moved out of foreign changes.

## 8. Open questions for the chair

1. **When the holder is another identity (another VCS user or client, usually a person), ask at once or wait first?** Recommendation: ask once (V29a) with `keep-waiting` recommended. A silent wait could last up to `escalateAfter` (24 hours) while the person may not know someone needs their file. After `keep-waiting`, the same set waits without asking again, up to 3 times.
2. **Should `adopt` be offered in the conflict question, or only through an explicit `kim task own`?** Recommendation: offer it in the question but never recommend it and never apply it automatically. In p4, "same identity" also covers changes a person made by hand in that client, so the owner must look at the change before taking it.
3. **May KimBiseo ever move files out of an unclaimed change of the same identity into the task's change (`p4 reopen`), or only adopt whole changes and wait?** Recommendation: never move; moving files between changes is always a violation (NOD 6), and a person splits changes. For 1966 this means: adopt 73620, wait for the files in 72471 (or for its submit), as decided by hand on 2026-12-12.

## 9. As built: P1d-1 (run-end conflict)

- A run that ends with a `conflict` result in phase `run` is applied as `run-end:conflict` with attributed holders. A `conflict` in phase `prepare` still ends the run as `run-end:invalid` until the start-site V29 lands (P1d-4).
- Unit ownership is read through the ledger query `unitOwners` (all `change` artifacts, newest registration per unit wins), not from a page of artifact rows.
- Departure from 3.4: the `run` holder kind does not fire yet, because the dispatcher does not fill `RunWorkspace.units`. Until P1d-4 fills it, a unit held by another run of the same installation is attributed through its owning task (`task`) or reads `unknown`.
- A result without `supportsRecheck` or `adopt` reads as no capability.

## 10. As built: P1d-2 (`kim task own` and `disown`, V31 entry)

- `dispatcher.claimUnit` and `dispatcher.releaseUnit` (dispatcher contract 1.18.0) are the only way to V31. The dispatcher resolves the workspace entry of the task's project on this machine, opens the plugin, calls `describeUnit` (an existing unit: it must exist, be pending and be of the same identity: `unit-gone`, `unit-not-pending`, `unit-other-identity`) or `createUnit` (`--new`), refuses a unit that is the workspace unit of another task's live run (`unit-in-run`), and then writes the ledger step as the actor `dispatcher` with the caller in `requestedBy`. The ledger keeps the ownership rules (`unit-owned`, `already-owned`, `unit-exists`, `not-owner`, `not-live-claimer`, `task-done`).
- A session may ask for `--new` only while it holds the task's live external run. The dispatcher checks this before the plugin makes a unit, so a refused caller costs no change in the VCS; the ledger checks it again in its transaction.
- The plugin names its VCS in its manifest (`capabilities.conflicts.vcs`); a plugin without it is `no-conflicts-capability`. A task with no mapped workspace on this machine is `no-workspace`.
- Local machine only: `--machine` other than this machine is `machine-unsupported` until the remote protocol carries `describeUnit` and `createUnit`.
- `kim task disown <id> --unit <ref>` finds the unit key in the task's `change` registrations; the unit in the VCS is not touched.
- Not built yet after P1d-2: the run-end registration and the authorship refusals (P1d-3 and later), the run-time probe (P3) and the Git plugins (P4).

## 11. As built: P1d-2b (units with the run, V29 at the start site)

- At the reservation of a run the dispatcher gives the run the units its task owns on this machine and project (`RunWorkspace.units`), for a plugin whose manifest says `conflicts.adopt`. The units come from the task's own `change` registrations: the newest registration of each unit holds its facts, and only units that `ledger.unitOwners` still names for this task count (a released unit does not). A ledger that cannot answer gives no units and the run starts as before (fail open). The `run` holder kind of 3.4 now fires, because live runs of other tasks carry their units.
- A `conflict` at `prepare` is decided where `sessions.start` is called: the run ended without a process, the task is still `ready`, and the dispatcher applies `run-end:conflict` from `ready` (V29t, V29w, V29a, V29r) with the same evidence as a run-phase conflict. No `run-start` is written and the start-failure counter is not touched. The workspace lease is given back. If the ledger refuses the step, the run goes on the old path (the task is retried as before), so a refusal never blocks the start.
- A prepare-conflict run that is found ended after a crash, before the dispatcher applied it, is not applied by the settle pass (it never started the task); the next round starts a new run, meets the same conflict and applies V29 then.

## 12. As built: P1d-3a (the run-end registration)

- `inspect` may return `units`: the units the run worked in and how many files are opened in each. `workspace-p4` reports the change of the run (the one it made, or the adopted one it prepared in) when the server has a `serverID`; a read that fails leaves the unit out. A run that ended with a violation reports none.
- The end of a run writes them on the run record (`RunView.workspace.made`, sessions contract 1.8.0, inside the stored spec, so no schema change), for every outcome.
- Before the dispatcher applies the end of the run it registers every unit with at least one file for the run's task: the ledger step `claim-unit` with `via=run` and the run id, accepted only for the run that holds the task (`not-live-run` otherwise), with the actor `dispatcher`. The command id is `unit:<runId>:<unitKey>`, so the retry of an interrupted apply repeats it. A unit another task owns meanwhile is refused `unit-owned`: one system thread entry and the run outcome is unchanged; any other failure is only logged (fail open). An empty unit is not registered. A unit the task already owns is a no-op.
- Departure from the text in section 5: the registration is written by the dispatcher and not by `sessions` in the end transaction, because `sessions` cannot call the ledger (module boundary). It is written before the apply, while the task still holds the run, so the ledger can check the run without a second source; the cost is that a crash between the two steps leaves a registered unit and a not yet applied end, which the retry completes.
- Not built yet: the authorship derivation and the refusals `change-run-missing`, `change-run-not-caller`, `change-reviewer-invalid` with the CLI run id (P1d-3b), P3 and P4.


## 13. Design draft: P1d-3b (derived authorship of a change)

Status: design with the decisions of 13.8, no code yet. It builds on section 5 (what is recorded about who) and on 12 (the run-end registration). Code waits until the stack under review is landed.

### 13.1 Purpose and the problem

- Purpose: the rule "the reviewer of `submit_ready` is not the author" must hold for the real worker, not for a name the caller writes.
- Today (`p4ChangeRules`, `packages/core/ledger/src/index.ts`) the authors are the `by` of the `opened` and `shelved` registrations, or a free-text `author` an owner or coordinator writes, and `checks.reviewedBy` is free text. Two gaps follow, both verified in the code:
  - Every registration a run makes through the dispatcher (P1d-3a, V31 `--new`) has `by=dispatcher`, so the author set is `{dispatcher}` for all of them. A reviewer who is the real worker passes `change-self-review`.
  - `reviewedBy` is a string nobody checks, so the reviewer named may be nobody.

### 13.2 Schema (single source of truth)

- No new table and no new stored author. The author of a registration is derived from the run it names; a worker name is never stored as ownership (decision 11).
- `change` meta gains two optional fields: `runId` (the run that did the work, a run of the registering task) and `via` (`run` | `claim` | `new`, written only by `ledger.claimUnit` and the run-end step; a caller cannot set `via=claim`, `via=new` or `via=run`, the handler strips them from `kim change register`).
- `actorOfRun` (the one derivation of 1964) gives the author for a run: for a `kimbiseo` run the worker actor of the run; for an `external` run `claimedBy` of the run-start evidence (`start.evidence.claimedBy`, the same source `decide.ts` reads for `not-live-claimer`).
- The reviewer is an actor reference (1964), checked by the same parser as `assignees`: `reviewedBy` that does not parse is refused `change-reviewer-invalid`.

### 13.3 Transition table (who changes what, when, on which condition)

| Registration | Who writes | Condition | Author of the registration | Refusal |
|---|---|---|---|---|
| `opened`, `shelved`, not `via=claim` | run-end step (`dispatcher`, `via=run`) | `runId` is the run that holds the task | `actorOfRun(runId)` | `change-run-missing` (no runId), `change-run-not-live` (not the task's run) |
| `opened`, `shelved` | session or person through `kim change register` | `runId` is a run of this task that belongs to the caller: `claimedBy` equals `by`, or `by` is `user` and the worker of the run is a person | the caller | `change-run-missing`, `change-run-not-caller` |
| `opened` with `via=new` | `dispatcher` for a session | the rule above applied to `requestedBy` | `requestedBy` | same |
| `opened` with `via=claim` (V30, V31 claim) | owner, coordinator, dispatcher | none | none: a claim is not authorship | none |
| `submit_ready` | reviewer | `reviewedBy` parses, is not in the author set, and `by` is not in it; the author set is not empty | n/a | `change-reviewer-invalid`, `change-self-review`, `change-no-author` |

- The author set is computed at the end of the same ledger transaction from the stored registrations (the `runId` of each non-claim `opened` or `shelved` registration gives its author through `actorOfRun`). A `kim change register --author` stays as a way for the owner or a coordinator to replace the set, as today, and is still recorded in `replacedAuthors`.

### 13.4 Fail-open and fail-closed

- `submit_ready` is the guarded action (a request to a person), so it fails closed: an author that cannot be derived (run record gone, `external` run without `claimedBy`) counts as `unknown` and refuses `change-self-review`, as today.
- Every other registration fails open: a run the ledger cannot read refuses nothing new for `claim`, and the run-end registration of P1d-3a stays best effort.

### 13.5 Legacy rows

- A registration without `runId` and without `via` (all rows before this change) keeps the `by` rule. Nothing is migrated. A new `opened` or `shelved` registration without `runId` is refused, so legacy rows stop growing.

### 13.6 CLI

- `kim change register` gains `--run <id>` (default: the live run of the task that belongs to the caller, found with `sessions.byTask`; none found gives the `change-run-missing` refusal text with the hint to pass `--run`).
- `--reviewed-by` takes an actor reference (`user`, `llm:<name>`, `session:<principal>`).

### 13.7 Verification

- Pure test of the author derivation (all rows of 13.3, a `via=claim` registration is no author).
- Ledger tests with the real rules, one test per refusal code, and the old-row case.
- A scenario: a session `--new`, then `submit_ready` naming that session as reviewer is refused `change-self-review`; naming another actor passes.
- CLI test of the `--run` default.

### 13.8 Decisions (taken by the coordinator, 2026-12-20)

1. No new refusal code. An empty author set keeps `change-self-review` (as `unknown`): one meaning, one code.
2. The user and a coordinator may register without `runId` only as `via=claim`; the author set does not change. A manual fix by the chair does not need `--run`.
3. An `external` run always has `claimedBy`. This is already true; a test pins it (an `external` run-start without `claimedBy` is refused, and the author derivation of 13.2 relies on it).

## 14. As built: P1d-3b step 1 (derived authors)

- The author set of `p4ChangeRules` now reads `via` of the stored registrations (written only by the unit steps of the ledger): a `claim` registration is no author; a `new` registration is by its `requestedBy` (the session), not by the shared actor `dispatcher`; a `run` registration is by the `claimedBy` of the task's `run-start` for that run (an `external` run), else by its registrant. `runId` is read from the artifact row.
- `registerArtifact` drops `via`, `requestedBy` and `runId` from a caller's p4 change meta, so a caller cannot write a claim or name another requester.
- An empty author set refuses `submit_ready` as `change-self-review` (decision 1 of 13.8; no new code).
- Step 2, the rollout of the three refusals (decision of the coordinator, 2026-12-20): `change-run-missing`, `change-run-not-caller` (an `opened` or `shelved` registration by a caller who is not the owner, a coordinator or the dispatcher: it names no run, or a run whose run-start names another claimer) and `change-reviewer-invalid` (`submit_ready` whose `reviewedBy` is not an actor reference of a known kind).
- Mode: `change-authorship.json` of the config folder, `{"mode": "warn" | "on" | "off"}`; missing or unreadable means `warn` (fail open). Ledger contract 2.26.0 (an added read `changeAuthorship`, no schema change).
- `warn` accepts the registration and appends one row to the events log, `change.would-refuse`, with the reason; `on` refuses it with the reason; `off` checks nothing.
- The switch condition is data, not a period: `kim change authorship` (and the ledger read it uses) counts, over the last 7 days, the caller registrations and the would-refuse rows. `readyToSwitch` is true when the mode is `warn`, at least one registration was seen and none would have been refused. The health signal `ledger.change_would_refuse` (yellow, never red) shows the same count. The change of the file to `on` is made after that output is read and recorded in the task thread.
- The CLI makes the warnings reach zero: `kim change register` sends `--run`, default the live run of the task (the task row names it), for an `opened` or `shelved` registration, and `--reviewed-by` must be an actor reference (a plain name exits 2 before anything is sent).
- Deviation to confirm: decision 2 of 13.8 ("the author set does not change for a registration of the owner or a coordinator without a run") is not applied to authorship yet: such a registration still makes its registrant an author, as before, and `--author` replaces the set. Changing it would alter the existing ledger tests of the author rule.
- Order of the rules (decision of the coordinator after review): the older rules run first, so a self-review stays `change-self-review` in every mode (13.8 decision 1). In `warn` the authorship flaws of a request that the older rules refused are still recorded as `change.would-refuse` (the payload names `refusedFor`), so the count the switch waits on does not miss it.
- One session has two spellings, the principal `declared:<id>` and the actor reference `session:<id>`: the self-review check treats them as the same author, so requiring an actor reference for `--reviewed-by` does not open a way around it.

## 15. As built: a shared client (run-end integrity)

Other sessions work in the same p4 client while a run runs, so the client's state alone does not say what the run did. The check attributes each difference:

- A change list that carries the run's own session mark (`Identity: session-<provider>-<first 8 of the session id>-<n>`) is the run's: files opened in it pass, and it is reported with the run's units.
- A difference in a change list that carries another mark, or belongs to another run, is a note, unless the run's record names that change list or file in a command or an editing tool call.
- The default change list and unmarked change lists are still the run's to answer for when something new is opened there.
- Another session's submission, revert or move is a note. A run whose own commands submit, revert, reopen or move that work still ends `policy`.
- Without a record of the run (no `activity`), every difference is counted against the run, as before.

Limit: a script that calls p4 on its own leaves no command to read, so work it does in another session's marked change list is not attributed to the run.
