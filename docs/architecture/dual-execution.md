# Dual execution: a task is worked by KimBiseo or by a local session

Status: design proposal for task #1964 (unit 1, the executor field, is built and live; the rest is not). Section 13 (2026-12-12, workers) extends the design to persons and the owner and wins where it differs. The owner asked for it on 2026-12-12 (thread entry 14531 of #1964): "put work in the ledger, and either KimBiseo does it, or only the ledger is used and a local session does it; KimBiseo's own fixes are done in the session, everything else by KimBiseo".

## Executive Summary

- Goal: one ledger, two ways to execute a task. Mode A (exists): the dispatcher starts a worker run. Mode B (new): a local interactive session (Claude Code or Codex in a terminal) claims the task, works it by itself, and submits the result. Both modes end in the same ledger transitions (V5, V6, V7r, V7c, V7, V10, V11), so review, acknowledgement, thread, token record and priority rules are written once.
- Change: (1) a task has an `executor` (`kim` or `session`), inheriting from its project, and the dispatcher skips tasks whose effective executor is `session`; (2) a local session's work is a **run of a new kind `session`** (no process), created by `kim claim` and ended by `kim submit` or `kim unclaim`, so the existing "one live run per task" rule keeps the dispatcher off the task; (3) liveness is a heartbeat on that run with a time-to-live, renewed by any call the session makes to the server; when it lapses the run is `lost` and the task goes back to `ready`, still marked for sessions.
- Scope: `ledger` (one new field, one new event), `contracts` (run kind, project setting), `sessions` (run kind, touch, end, lapse), `dispatcher` (two sagas, skip rule, apply branch), `cli` (`kim claim|ping|submit|unclaim|claims`, `kim task executor`), a usage reader for session transcripts.
- Verdict on the proposed direction: **confirmed with three changes** (section 2): the session never writes `run-start` or `run-end` itself (the dispatcher stays their only actor, as a saga step); renewal is done by the server on any call of the principal, with a hook as an option; and the "who executes" default is a task and project field, not a run property.
- Cost: about 6 working days in five review units (section 11). Unit 1 alone already lets the owner park KimBiseo's own tasks for sessions.
- Risks: a session that dies in the middle of a half-made edit leaves files, not just ledger state (the ledger cannot undo it; section 9); every agent runs as the same operating system user, so identity stays "declared" until per-session credentials are issued (section 6).

## Non-Obvious Decisions

1. **A session's work is a run row, not a new task state or a task field.** The ledger has one place that says "somebody works this task": `tasks.runId` plus a live row in `runs`. `sessions.reserveRun` already refuses a second live run of a task (`packages/core/sessions/src/index.ts:1533-1536`), `runGate` already binds every `run-end:*` to `task.runId` (`decide.ts:401-405`), and `reconcile` already repairs a task whose run vanished. A `claimedBy` field on the task would be a second source of truth for the same fact and would need its own lapse logic.
2. **The dispatcher stays the only writer of `run-start` and `run-end:*`.** `EVENT_ACTORS` allows only `dispatcher` for those events (`model.ts:334-342`), and every connection principal (`session`, `declared`, `coordinator`) acts in the `user` class (caller-identity.md, ID1b). Giving the session class those events would let any caller end any run. Instead `kim claim` and `kim submit` call new `dispatcher` commands; the dispatcher checks the principal against the run's `claimedBy`, then performs the same saga steps it performs for a worker. The actor of every existing event is unchanged; the only new event is X1, for the owner.
3. **A lapsed claim returns the task to `ready` with the executor still `session`.** It never falls back to KimBiseo on its own. A dead session may have left half-made edits in a worktree; letting a worker start over in the same place is the collision this feature exists to avoid. The owner (or a later session) decides; the owner can flip the executor to `kim`.
4. **"Alive" means "called the server lately", not "heartbeats".** An interactive session cannot run a timer. The server renews the lease whenever the session's principal makes any call (any `kim` command, a chat comment, a grant call). A hook that runs `kim ping` after each tool use is optional and makes the lease exact. Default time-to-live is 60 minutes, long enough for a session that waits for the owner's answer.
5. **The executor is a preference, the claim is a fact of a run.** Changing the executor of a *task* that has a live run is refused (section 4, X1). A change of the *project* value does not touch a live claim: the claim goes on, and the task follows the new value after the claim ends.
6. **Session usage is recorded by the session, because only the session can see it.** The server never reads the owner's transcript folders. The CLI reads the transcript and sends the numbers; the existing `tokens.record` stores them once per run id.

## 1. Evidence from the code (commit 8fcc231)

| Fact | Where | Consequence |
|---|---|---|
| No field or state means "a local session works this task". A `ready` task is taken by the dispatcher: `ledger.find({states:['ready'], dueBy})`, then profile, workspace and budget checks, then `sessions.reserveRun`. | `dispatcher/src/index.ts:451`, `:560-600` | The only skip points are in candidate selection; a new skip reason needs no change to the start path. |
| One live run per task, checked inside the reserve transaction. | `sessions/src/index.ts:1533-1536` | Two claimers, or a claimer and the dispatcher, are arbitrated by one transaction. The loser gets `task-has-live-run`, which the dispatcher already handles (`:595-600`). |
| `run-start` (V4) needs `task.state === 'ready'` and an exact `rev` (`rev-mismatch`, `decide.ts:200`); `run-end:*` need `task.runId === ev.runId`. | `decide.ts:200`, `:233-236`, `:401-405` | A claim is a V4 with `rev` as a compare-and-set; a stale claim is rejected by the ledger. |
| Only `dispatcher` may send `run-start` and `run-end:*`. | `model.ts:334-342` | Decision 2. |
| `runs.kind` is `work` or `judgment`; `RunView.kind` repeats it. The dispatcher skips `judgment` runs in `settle` (`:362`) and in three counts (`:423`, `:889`, `:958`). | `sessions/src/index.ts:65`, `contracts/src/modules/sessions.ts:40`, `dispatcher/src/index.ts` | A third kind needs the same filters. Reconcile (`:658`) must include session runs (rows S1, normal, S3 and vanished apply to them; section 4, X10). The status count (`:989`) counts them as running work. `judgment-batch.ts:652` cancels only `judgment` runs and needs no change. |
| `refreshRow` judges every live run by its wrapper: exit file, receipt, pid, child. A run with none of these is marked `lost` (`no-receipt`, `wrapper-gone`). | `sessions/src/index.ts:866-956` | A `session` run must branch at the top of `refreshRow`; otherwise the first refresh kills it. |
| `runs` already has `heartbeatAt`, `startedAt`, `endedAt`, `usage`, `result`, `sessionId`, nullable `account` and `reservationId`; `provider`, `model`, `profile`, `runDir`, `spec` are required. | `sessions/src/index.ts:60-94` | Only one column is new (`claimedBy`). Required strings get fixed values for a session run. |
| `attempt = runs.length + 1` and `neverStarted` counts runs with `pid === null` that are lost or cancelled, at the same `taskRev`. | `dispatcher/src/index.ts:521-526` | Session runs must not count, or three lapsed claims would make the first worker failure of that task count as the third attempt and send it to the judgment wait. |
| `applyRun` turns an ended run into a ledger event by outcome: `result`, `fail`, `policy`, else `invalid`; `next` is not handled, so an `ended` run with outcome `next` would be sent as `run-end:invalid`. | `dispatcher/src/index.ts:280-300` | A `next` branch is new (X5). |
| `applyRun` starts with `recordUsage(run)`, which calls `tokens.record` with the run's provider, model and account. `tokens.record` accepts any strings and stores one row per run id. | `dispatcher/src/index.ts:240-251`, `tokens/src/index.ts:381-385` | Session usage needs no new storage, only a source. Today nothing records a session's tokens. |
| CLI callers are `declared:<guid>` when `KIM_SESSION_ID` is set (the thread of #1964 shows it), `unknown` when not. `kim auth issue --kind session` exists (ID1a). | `caller-identity.md`, `apps/cli/src/ext.ts:434-470` | Identity needs no new mechanism, only a rule for what a claim accepts (section 6). |
| `kim grant request|heartbeat|release` already gives a session an `external` holder with its own heartbeat. | `contracts/src/modules/resources.ts:269-326`, `main.ts:1280` | Resource leases for session work need no new code (section 8). |

## 2. Review of the proposed direction

| Proposal | Verdict | Reason |
|---|---|---|
| A session's work is a run of a new kind with no process, created by `kim claim`, ended by `kim submit` / `kim unclaim` | Confirmed | Decision 1. The run row carries the heartbeat, the usage and the owner; `task.runId` carries the link. |
| Then the one-live-run rule keeps the dispatcher off, and the V-rules for run-end, result and acknowledgement apply unchanged | Confirmed for the rule; changed for the actor | The one-live-run rule only helps *after* a claim. Before it, the dispatcher would start the task itself, so a skip rule is also needed (the `executor` field). The session must not be the actor of the V-rules (decision 2). |
| Liveness by ttl renewed by any `kim` command or a hook | Confirmed, made server side | Renewal on any call of the principal needs no cooperation of the client; the hook only sharpens it. |
| On lapse: run `lost`, task back to `ready` or `held` | `ready`, executor unchanged | Decision 3. `held` is for a task that needs a human decision; a lapse is expected and cheap. |
| A default "who executes" per task or project | Confirmed, required | Without it every task of KimBiseo's own project races the dispatcher at creation. |

## 3. Schema

One source of truth per fact. Everything else is derived at read time.

### 3.1 `tasks.executor` (ledger)

| Field | Type | Range | Canonical place |
|---|---|---|---|
| `executor` | text, nullable | `kim`, `session`, null | `tasks` row, written only by X1 |

`TaskView.executor` is the **raw** value (null when inherited), so a screen can show "inherited". The **effective** value is derived by the contracts helper `effectiveExecutor(task, project)` (the task's value, else `project.settings.executor`, else `kim`) and never stored. The ledger view has no project at hand, so the dispatcher and the screens call the helper with the project they already read. In code the ledger rule is **V25** (the X1 of section 4); unit 1 is built. The new column is nullable, so rows written before it read as null (the same rule as `kind`, `milestone` and `spec`).

### 3.2 `ProjectSettings.executor` (contracts)

`executor: z.enum(['kim', 'session'])`, optional, written by `putProject`. Absent means `kim`. The owner sets `session` on the project that holds KimBiseo's own fixes.

### 3.3 `runs` rows of kind `session` (sessions)

| Field | Value for kind `session` |
|---|---|
| `kind` | `session` (enum gains it in `sessions/src/index.ts:65` and `RunView`) |
| `status` | `running` from the first write (there is no `reserved`, `launching` or `unknown`), then `ended`, `lost` or `cancelled` |
| `claimedBy` (**new column**, text, nullable; null for kind `work` and `judgment`) | the stored principal string of the claimer: `session:<guid>` or `declared:<guid>` (caller-identity.md). The single source of "who holds it" |
| `sessionId` | the provider's own session id when `--transcript` gives one, else null (not a copy of `claimedBy`; the claimer's GUID is read from `claimedBy`) |
| `provider`, `model`, `account` | as declared by `kim claim --provider claude|codex|other --model <name> --account <name>`; defaults `other`, `unknown`, `default`. Used only for the usage row |
| `profile` | `session` |
| `reservationId`, `pid`, `childPid`, `bornAt`, `childBornAt`, `machine`, `step` | null |
| `runDir` | `join(runRoot, id)` as for any run, and **never created**. `RunView.runDir` stays a string, and code that joins or reads under it (`migrate-task-ids.ts:507`, `readJson`, `existsSync`) finds nothing, safely. Paths that would write or call out still branch on kind (section 10) |
| `spec` | `{ leaseTtlSec, host, cwd }`: the time-to-live asked for (default 3600, range 300 to 86400), the machine name and the working folder the session says it uses (shown on the board; not trusted) |
| `heartbeatAt` | the last renewal; set at claim |
| `attempt` | always 1 |
| `runKey` | `<taskId>:<taskRev>:session:<n>`, `n` = the number of `session` runs of that task at that revision (a new claim after a lapse gets a new key; a repeat of the same `kim claim` finds its row by command id `claim:<taskId>:<rev>:<claimedBy>`) |
| `outcome`, `result`, `usage`, `modelsUsed` | set by `kim submit` (section 4, X4 to X6) |

`openSession` is a handler of `sessions`. In **one transaction** it (a) refuses when the task has a live run of any kind (the same query as `reserveRun`, `sessions/src/index.ts:1533`), (b) returns the caller's own live `session` run when there is one (a repeat claim), (c) inserts the row as `running`. A terminal row is never reused.

The expiry time is **derived**: `heartbeatAt + spec.leaseTtlSec`. It is never stored.

## 4. Transitions

"Who" is the class of actor in the sense of the data-driven rule: `code` (a module acting on its own rule), `session` (a local session, as a bound principal), `owner` (the user or a coordinator), `judgment`. Every row is decidable from stored data. Existing rows are listed only where they take a new input.

| Row | Task state | Run | When | Who | Conditions (all in code) | Result |
|---|---|---|---|---|---|---|
| X1 `set-executor` (new ledger event, absolute set like V24, `rev` not raised, event `task.executor.changed`) | any but `running` | none | `kim task executor <id> kim|session|inherit` | owner (`isOwnerActor`) | task is not `running` (else `running-task`; a `done` task may be set, a reopened task keeps the value); **no live run of any kind** (else `task-has-live-run`; a claim is between `openSession` and V4 while the task is still `ready`). The check needs `sessions`, so the CLI calls `dispatcher.setExecutor`, which reads `sessions.active` and then sends the ledger event; a claim that slips in between the two calls is caught by a recheck after the event (if a live run appeared, the event is undone by setting the previous value back and the command answers `task-has-live-run`) | `tasks.executor` set |
| X2 `claim` (dispatcher saga `dispatcher.claim`; the ledger step is the existing V4) | `ready` -> `running` | new `session` run, `running` | `kim claim <id>` | session, declared (not `user`, not `coordinator`: section 6) | **order of the saga**: (0) the caller's own live `session` run on this task is renewed (X3) and returned (a repeat claim; nothing below runs, except that V4 is sent again with `v4:<runKey>` when the task is `ready` and `rev` equals `run.taskRev`); (1) read the task; if its run is terminal and not yet applied, apply it first and **read the task again** (V10 raised `rev`; step (2) and V4 use the new value) (as `startOne` does, `dispatcher/src/index.ts:460-465`); (2) check the conditions; (3) `openSession`; (4) V4; if V4 refuses, `sessions.cancel` the new run (reason `v4-rejected:<reason>`, as `startOne` does at `:610-611`) and return the refusal. Conditions: task `ready` (else `not-ready`); effective executor is `session` (else `not-session-task`); `rev` matches the one read at the start (else `rev-mismatch` from V4); no live run (else `task-has-live-run`); `nextRunAt` is ignored (it is a worker retry delay); if `nextStep.kind` is `review`, the claimer's principal differs from the principal of the author run (`claimedBy` of `authorRunId`; else `self-review`) | run created; V4 with evidence `{runId, session: true, claimedBy}`; `task.runId` set |
| X3 `renew` (`sessions.touch`) | none | `running` | any call by the principal `claimedBy` (throttled to one write per 30 s per principal), `kim ping`, `kim claim` again | code | run is live and `claimedBy` equals the caller | `heartbeatAt` = now |
| X4 `submit-result` (`dispatcher.submit`) | `running` -> V5, V6, V7r or V7c, unchanged | `ended`, outcome `result` | `kim submit <id> --result <file> [--verdict approve\|changes]` | session (the claimer) | caller equals `claimedBy`, else `not-claimer`; run is live, else `claim-lapsed` (`claim-cancelled` when the run is `cancelled`); the artifact is registered by the same call with kind `result`, or kind `review` with `meta.verdict`, `meta.of` = `nextStep.resultArtifact` (taken from the task, never from the caller) and `meta.notes` when `nextStep.kind` is `review`. Refused before anything is written: a review step without `--verdict` (`verdict-required`), and `--verdict` on a work step (`verdict-not-expected`); without these the apply fails for ever (`decide.ts:424, 432, 443-447`) and reconcile S2 retries it each round | `applyRun` runs at once (`apply:<runId>`) and the command returns the new task state |
| X4r `retake` (inside `dispatcher.submit`, any outcome) | `ready` -> `running` (V4), then X4, X5 or X6 as asked | the caller's `lost` run stays `lost`; a new `external` run of the same worker, lease time as the lost run had | `kim submit` finds `claim-lapsed` | code, for the session that held the claim | (1) the caller equals `claimedBy` of the last `external` run of the task; (2) that run is `lost`; (3) the lapse (the `run-end` transition that names the lost run) is the latest transition of the task, so no other run, hold, resume or owner step came after it (the work in the session's hands is still the work the task waits for); (4) the task is `ready` and not self-review (all of X2's checks, because the retake **is** X2 with the same worker and the same lease time). Any other case keeps today's refusal; when the claim cannot be taken again the answer is `claim-lapsed:<reason of the claim>`. A `--verdict` mistake is refused before the claim is taken, so no run is made for a request that would be refused. Why a live session lapses: the lease is renewed only by a call of the session to the server (X3), so a session that makes no call for the whole lease time (a long local run, a wait for its turn, a night) lapses although it is alive; X4r lets it carry on without a hand-made claim | the answer carries `retaken: true`; trace `dispatcher.claim.retaken` names the lost run and the new run |
| X5 `submit-next` / `unclaim` | `running` -> `ready` (V7) | `ended`, outcome `next`, `result` = `{summary: <text>, text: <text>}` (`RunView.result` has no `next` shape today; `applyRun` reads `text`) | `kim unclaim <id> [--note <text>]` or `kim submit --next <text>` | session (the claimer) | as X4 | `nextStep` = the note (default: `released by <principal>`) |
| X6 `submit-fail` | `running` -> `waiting` (V11, judgment wait; the host runs with `exhaustion: 'judgment'`, `host/src/index.ts:197`) | `ended`, outcome `fail`, `result` = `{reason: 'other', retryable: false, detail: <text>}` (`RunFailSchema.reason` is an enum, `provider.ts:243`) | `kim submit <id> --fail <reason>` | session (the claimer) | as X4 | `run-end:fail` with `retryable: false`, as for a worker; the judgment run or the owner decides next |
| X7 `lapse` (`sessions.refresh`) | `running` -> `ready` (V10) | `running` -> `lost`, reason `lease-expired` | a refresh finds `now > heartbeatAt + spec.leaseTtlSec` | code | run kind `session`, status `running` | `applyRun` sends `run-end:lost` with `attempt` 1; V10 puts the task in `ready` (with the worker retry delay in `nextRunAt`, which X2 ignores) |
| X8 `force-release` | `running` -> `ready` | `cancelled` | `kim unclaim <id> --force` | owner | caller is the owner | `sessions.cancel`; `applyRun` sends `run-end:lost` (detail `cancelled`) |
| X9 `server-start` | none | `running` | the host starts, **before** `sessions` serves any call and before the first `settle` | code | every live `session` run | `heartbeatAt` = now (downtime of the server is not the session's fault) |
| X10 `repair` (reconcile rows S1, normal, S3, vanished, extended) | `ready` -> `running` | `running` (session) | a task is `ready`, `rev` equals `run.taskRev`, the run is live and older than the grace time | code | for kind `session` the S1 test `run.pid !== null` (also in `applyRun`, `index.ts:262`, and in `repairV4`, `index.ts:345`, which `settle` calls every round with no grace; saga and repair use the same command id `v4:<runKey>`) is replaced by `kind === 'session'`; row `normal` holds as is (status `running`, last V4 is this run); S3 and `vanished` apply unchanged | V4 is sent again with the same command id `v4:<runKey>`; the client retry of `kim claim` then gets the same run |

Dispatcher candidate rule (new skip, no state change): a `ready` task whose effective executor is `session` is skipped with reason `executor-session` (counted in the round window like the other skips).

Existing rows that take a new input only:
- V7r and V7c (review): the review of a session's result is itself a claim (X2 with `nextStep.kind` `review`) by a different principal, and the review artifact is registered by that claim's submit.
- V15, V10, V9, V8 are untouched. A session asks the owner with a thread comment and `kim submit --next`; `ask` and `wait` outcomes of a session are not in the first version.

## 5. CLI surface

| Command | Does | Notes |
|---|---|---|
| `kim claim <id> [--ttl <dur>] [--provider <p>] [--model <m>] [--account <a>]` | X2; prints the task, its `needs`, the next step and the same history block a worker gets (`buildTaskContext`) | idempotent: a repeat by the claimer returns the same run and renews it (X3) |
| `kim ping [<id>]` | X3 for one task or for all claims of the caller | silent on success; used by a hook |
| `kim submit <id> (--result <file> [--verdict approve\|changes] \| --next <text> \| --fail <reason>) [--summary <text>] [--usage <in,cached,out[,usd]> \| --transcript <kind>:<path>]` | X4 to X6; registers the result file as an artifact, ends the run, applies it, prints the new state | `--result -` reads standard input |
| `kim unclaim <id> [--note <text>] [--force]` | X5, or X8 with `--force` (owner) | |
| `kim claims [--mine] [--stale]` | live and lapsed session runs: task, claimer, host, age of `heartbeatAt`, time left | read-only; also shown by `kim show` and the web board as a run of kind `session` |
| `kim task executor <id> <kim\|session\|inherit>` | X1 | the project value is set with the existing project command (`settings.executor`) |

Contract additions: `dispatcher.claim`, `dispatcher.submit`, `dispatcher.setExecutor` (sends the ledger event with the caller's principal string as `actor`, because `dispatcher` itself is refused by `EVENT_ACTORS['set-executor']` and `isOwnerActor`; the ledger binder keeps a name given by a system caller, `ledger/src/index.ts:1404`; the CLI never calls `ledger.setExecutor` directly, or the live-run check is skipped); `sessions.openSession`, `sessions.touch`, `sessions.endSession` (internal, called by the dispatcher); `ledger.setExecutor`. Versions: ledger, sessions, dispatcher and contracts minor bumps; two data migrations (nullable column `tasks.executor`, nullable column `runs.claimedBy`); the `runs.kind` enum gains a value in the schema and in `RunView`.

## 6. Identity

- What a local session shows today: `declared:<guid>` when `KIM_SESSION_ID` is set (as the owner's current sessions do), `unknown` when it is not. No credential is issued to local sessions; `kim auth issue --kind session --session <guid>` exists but nobody runs it for them.
- Rule for claims: **fail open for recording, fail closed for ownership.** A claim accepts `session` and `declared`. It refuses `unknown` (`identity-required`: set `KIM_SESSION_ID` or a credential), because a submit could never be matched to a claim. It refuses `user` and `coordinator`, because every call of the owner or of a long-lived coordinator (web board, chat, other tasks) would renew the claim for ever (`claimer-must-be-a-session`). A coordinator that must do a task uses a `declared` session id of its own. The stored `claimedBy` carries the kind, so the board shows which claims are proven (`session:`) and which are declared (`declared:`).
- Submit, unclaim and renew require the same principal string as `claimedBy`. A `declared` claim can be taken over by any process that knows the GUID; the same is true of every `declared` act today (caller-identity.md, "Remaining risk"). It is not made worse.
- What is needed to make it proven: the launcher of a session (Orca, or the owner by hand) runs `kim auth issue --kind session --session <guid>` and puts the token in the session's environment as `KIM_TOKEN`. It is not a precondition of this design.
- Not changed: only `owner` may set the executor (X1) and force-release (X8).

## 7. Token accounting for session work

- Today a session's tokens are recorded nowhere: `tokens.record` is fed only from `run.usage`, which the wrapper writes from a worker's output (`sessions/src/index.ts:691-725`, `dispatcher/src/index.ts:240-251`).
- New: `kim submit --usage` or `--transcript` fills `run.usage` (`{input, cachedInput, output, costUsd?}`). `applyRun` then records it with `recordUsage`, unchanged, under the run's provider, model and account. Dedupe by run id is already in `tokens.record`.
- `--transcript claude:<path>` and `--transcript codex:<path>` are read by the **CLI**, not the server, by a small reader in each provider package (`readSessionUsage(file, sinceIso)`): sum the usage of the entries from the claim time to now. The reader reports `null` for an unreadable or unknown format; the submit goes on with `usage: null` and a warning. A missing usage is "unmeasured", never zero.
- `--usage` with the claim time window left out is trusted as given (it is the session's own report).
- Budget: no reservation exists for a session run (`reservationId` null), so `tokens.reserve` is not involved and the owner's account windows are not reduced by KimBiseo's own accounting. The windows are measured from the real account by `tokens.refresh`/`observe`, so the budget decision of the dispatcher sees the session's consumption anyway. This is stated so nobody adds a reservation for a session.

## 8. Resource leases (editor GRANT)

- A claim takes **no** resource lease and a lease never extends a claim. The two have separate holders, heartbeats and expiries: the claim lease is a run row; a grant is a `leases` row with an `external` holder (`kim grant`, ID1c: the holder is the principal's id).
- `kim claim` prints the task's `needs` as advice. The session requests the grants it needs with `kim grant request`, as it does today.
- `kim submit` and `kim unclaim` print the grants the same principal still holds and say so (a reminder, not an action). `--release-grants` releases them through the grant API with the caller's own principal.
- Lapse (X7) and force release (X8) do not release grants: the grant module's own heartbeat expiry and the owner's `kim release` apply. Reason: the session may only have lost its link to the server while it still uses the editor.
- Worker tasks with `needs` keep waiting on leases in the dispatcher (V8 `lease` wait); a session task skips that path because no worker starts.

## 9. Failure cases

| Case | What happens | Stored evidence |
|---|---|---|
| The session dies or stops calling the server | X7 after the time-to-live: run `lost`, task `ready`, executor still `session`. The owner sees it in `kim claims --stale` and in the next report; files the session left are the owner's to review | `runs` row (`lost`, `lease-expired`), V10 transition, trace `sessions.run.lost` with reason `lease-expired` |
| The session returns after a lapse and runs `kim submit` | X4r: when no one else has held the task since, the submit takes the claim again (new run, same lease time) and goes through, with `retaken: true`; otherwise it is refused with `claim-lapsed`, and the session runs `kim claim` itself (if the task is `ready`) | the refusal is in the command result |
| Two sessions claim at once | `openSession` is one transaction with the same live-run check as `reserveRun`: one creates the run, the other gets `task-has-live-run`. The ledger step (V4 with `rev`) would also refuse a stale one | one live run |
| A claim and the dispatcher at once | the dispatcher skips `session` tasks (`executor-session`); if the owner flipped the executor to `kim` in the same instant, the one-live-run rule decides and the loser is skipped | as above |
| The server stops between creating the run and V4 | on restart X9 renews the run; reconcile S1 (X10) sends V4 again with the same command id; if the session already retried `kim claim`, the retry got the same run | `v4:<runKey>` receipt |
| The server restarts while a claim is live | X9: no lapse caused by downtime | `heartbeatAt` |
| The server is down while the session calls | `kim claim|submit` fail with the usual "no server" error; nothing is half done. A session keeps working and submits later (within the time-to-live counted from the restart) | none |
| Two submits of the same result | the command id is `submit:<runId>`, not time-based, so a repeat returns the first answer; a submit by the claimer to an `ended` run with a new id returns the task's current state | `commands` |
| A session claims a task of executor `kim` | refused `not-session-task`; the owner uses `kim task executor <id> session` first (a convenience flag `kim claim --take-over` for the owner may be added later) | none |
| Executor flipped to `kim` while a session holds the task | refused `running-task` (X1); `kim unclaim --force` first | none |
| Review of a session's result is claimed by the same session | refused `self-review` | none |
| The owner holds, closes or demotes a claimed task | reconcile S3 cancels the session run at once (no grace); a later submit gets `claim-cancelled`, the session reads the thread comment the ledger wrote and stops | `runs` (`cancelled`) |
| A submit and a lapse at the same moment | `endSession` and the lapse both advance the row only from `running` (the `advance` rule of `sessions`); the first wins, the second is refused with the state it found | `runs` |
| A re-claim after the run is `lost` but before V10 is applied | saga step (1) of X2 applies the unapplied terminal run first (V10), then the task is `ready` and the claim goes on; no waiting, no retry loop | `apply:<runId>` |
| V4 refuses after `openSession` (the task changed in between) | the saga cancels the new run (`v4-rejected:<reason>`) before it returns the refusal, so no live run is left that would block the task until S3 | `runs` (`cancelled`) |
| A review step is submitted without a verdict | refused `verdict-required` before the run ends; without this the apply fails for ever and reconcile S2 retries it each round | none |
| The same task keeps lapsing | each lapse is one run; no hold is reached because `attempt` is fixed to 1 and session runs do not count in the worker attempt count. `kim claims --stale` and the report show the repeat count (runs of the task of kind `session` with `lost`) | runs |

## 10. Reused and new

| Reused as is | Changed | New |
|---|---|---|
| ledger transitions V4, V5, V6, V7, V7r, V7c, V10, V11, V15; `runGate`; `EVENT_ACTORS` | `sessions.refreshRow` (branch for kind `session`), `RunView.kind`, run schema (`claimedBy`), `dispatcher` skip rule, `settle`/counts/attempt filters by kind, `applyRun` (`next` branch; uses the artifact the session registered), reconcile S1 (X10), `ProjectSettings`, `TaskView` | `tasks.executor`, `ledger.setExecutor` (the command of X1; a new `EVENT_ACTORS` entry for `set-executor` with class `user`, owner check as V24),  `sessions.openSession|touch|endSession`, `dispatcher.claim|submit|setExecutor`, throttled renew on principal calls, `kim claim|ping|submit|unclaim|claims`, `kim task executor`, `readSessionUsage` in the claude and codex provider packages |
| `one live run per task` rule, `tokens.record`, `kim grant`, `buildTaskContext`, principal binding (ID1), `heartbeatAt`, trace events, `commands` idempotency | | |

Code paths that read `runDir` or the wrapper and branch on kind in unit 2: `sessions.cancel` (no marker file, no `link.stop`; it only advances the row), `runEnded` and `closeWorkspace` (no workspace), the settle re-attach trace (`dispatcher/src/index.ts:381-385`), and `drain` (`:955-968`), which leaves `session` runs and tasks whose effective executor is `session` out of `pending` and `active`, or it would report a stall.

The renewal on principal calls is one wrapper in the server's served transport (`apps/server/src/server.ts:435-437`, `call(module, op, req, ctx)`), where every module's call carries the principal (not in the ledger: `bindCaller` runs inside the ledger module and must not call `sessions`): after the call, `sessions.touch({principal})` is sent without waiting, at most once per 30 seconds per principal. A failure of the touch never fails the call (fail open).

## 11. Order of work

Each unit is one review unit and leaves main working. Estimates are working days including tests.

1. **Executor field** (1 day): `tasks.executor`, `ProjectSettings.executor`, `TaskView.executor`, X1, `kim task executor`, the dispatcher skip rule and its round counter. Alone it lets the owner stop the dispatcher from touching chosen tasks.
2. **Session run kind** (1.5 days): enum and `claimedBy` column with migration, `openSession`, `touch`, `endSession`, `refreshRow` branch (X7), start-time renewal (X9), filters by kind in the dispatcher, attempt and `neverStarted` counts by kind, tests for every row of section 4 that touches `sessions`.
3. **Sagas** (1.5 days): `dispatcher.claim`, `dispatcher.submit`, `applyRun` `next` branch and artifact reuse, reconcile X10, X8, review rule (`self-review`), tests against the fakes for each failure case of section 9.
4. **CLI and renewal** (1 day): the six commands, the throttled renew wrapper, `kim show` and board rows for session runs.
5. **Usage and hook** (1 day): `readSessionUsage` for Claude and Codex transcripts, `--usage`, the optional hook snippet for `kim ping`, docs of the owner's working flow.

Not in scope: per-session credentials (section 6), `ask` and `wait` outcomes for a session, a fallback to KimBiseo after a lapse, a project-wide limit on claims per session.

## 12. Questions for the owner

1. **Time-to-live and the fallback.** Is 60 minutes the right default before an unseen session loses its claim, and may a lapsed task ever be started by KimBiseo itself? Recommended: 60 minutes, never automatic (decision 3).
2. **Which projects start as `session`?** Recommended: only the project of KimBiseo's own fixes; everything else keeps `kim`. The default for a new project stays `kim`.
3. **Proven identity now or later?** Recommended: accept `declared` for claims now (nothing gets worse than today) and issue session credentials when the launcher can do it. If the owner wants proof first, add a step before unit 4 for the launcher.

## 13. Workers: who works a task, wherever it is worked (extension of 2026-12-12, thread entry of #1964)

The owner asked (quote on #1964): any task that is worked shows as `running`, with **who** works it; the who may be a session KimBiseo started, a local session, an outside person, or the owner. Listings, reports and the web show all of them, filterable; work done outside goes through the same states and can be handed back to KimBiseo. This section generalises sections 3 to 11. Where it differs from them, **this section wins**; sections 3 to 11 stay as the base.

### 13.1 Decision (core.md NOD 28)

- `item.state` stays the one source of truth. A task is `running` exactly when a live run holds it (V4, as today). Who works it is **a property of that run**, never of the task and never a second state.
- A **worker** is a pair `(kind, id)`: kinds `kimbiseo` (a run the dispatcher started; the id is the run id; derived, not stored), `session` (a local interactive session; the id is its principal string), `person` (a named outside person), `owner` (the chair). One word for all four; the screens print `kind:id`.
- The run kind `session` of section 3.3 becomes **`external`** (a run with no process, kept alive by a lease or by nobody). Run kinds: `work`, `judgment`, `external`.

### 13.2 Schema diff (against section 3)

| Place | Before (section 3) | Now |
|---|---|---|
| `runs.kind` | adds `session` | adds `external` (nothing is built, so no migration) |
| `runs.claimedBy` | the claimer and the holder | **kept** as the principal string that opened the run and may submit, renew and hand back (the *actor* of the run) |
| `runs.workerKind` (new, text, nullable) | none | `session`, `person` or `owner` for kind `external`; null for `work` and `judgment` (worker kind `kimbiseo` is derived from the run kind, never stored) |
| `runs.workerId` (new, text, nullable) | none | stored **only** for `person` (`person:<name>`, 1 to 64 characters, no spaces) and `owner` (`owner`); null for `session` (derived: the worker id of a session run is `claimedBy`, so a value is never written twice) and for `work` and `judgment`. `workerOf(run)` returns the id for every kind. There is no registry of person names: a typo makes a new worker (accepted; `kim sessions` shows it and the owner can reassign) |
| `runs.spec` | `{ leaseTtlSec, host, cwd }` | `{ leaseTtlSec \| null, due \| null, host, cwd }`: `leaseTtlSec` null means "no lease" (a person or the owner); `due` is a time shown in reports, never acted on; for a person or the owner it defaults to 7 days after the claim (`--due` overrides), so a silent delegation always becomes visible as `overdue` |
| `tasks.executor` | `kim` or `session` | `kim` or **`external`** (any worker that is not the dispatcher). Migration: ledger schema 9 rewrites `session` to `external` in `tasks.executor` and in `projects.settings.executor` (one row of settings exists today: `P-kimbiseo-core`). See question 1 |
| `ProjectSettings.executor` | `kim`, `session` | `kim`, `external` |
| `effectiveExecutor` | unchanged | unchanged (the helper, not the value, is the contract) |

The task has no `worker` field. "Who works task T" is `sessions.byTask(T)` filtered to live runs, read at display time (derived, as the expiry time is).

### 13.3 Transition diff (against section 4)

"Owner" below means the class `user` only unless written "owner or coordinator" (`isOwnerActor` is true for both; where the meaning is "the chair", a coordinator is not enough). The rows not listed are unchanged. X3 and X7 get the condition "run has a lease"; X9 (server start) renews only runs that have a lease; X10 (repair) tests `kind === 'external'` where section 4 says `kind === 'session'`.

| Row | Task state | Run | When | Who | Conditions (in code) | Result |
|---|---|---|---|---|---|---|
| X1 `set-executor` | as before | none | `kim task executor <id> kim\|external\|inherit` | owner or coordinator | as before | value set |
| X2 `claim` | `ready` -> `running` (V4) | new `external` run, workerKind `session` | `kim claim <id>` | session, declared | as before; lease from `--ttl` (default 3600); **the V4 evidence is `{ runId, claimedBy }`** | as before |
| X2d `delegate` (new) | `ready` -> `running` (V4) | new `external` run, workerKind `person` or `owner` | `kim claim <id> --for person:<name>` or `--for owner` | for `person`: owner or coordinator; for `owner`: `user` only | task is `ready`; effective executor is `external` (else `not-external-task`); no live run; `leaseTtlSec` null (no renewal and no lapse, which is why a `user` or coordinator caller is safe: section 6 refused them only because their calls would renew a lease); `--due` optional, default 7 days; **the V4 evidence is `{ runId, claimedBy }`** with `claimedBy` = the caller's principal (not the person's label) | `workerId` = the `--for` value. Same saga as X2 |
| X3 `renew` | none | `running` | as before | code | run has a lease and `claimedBy` equals the caller | `heartbeatAt` |
| X7 `lapse` | `running` -> `ready` (V10) | `lost` | as before | code | run has a lease | as before. A person or owner run never lapses |
| X7d `overdue` (read only) | none | `running` | a listing or report is read after `spec.due` | none | derived: `now > due` | no write; the screens print `overdue` next to the worker |
| X4 to X6 `submit-*` | as before (a result moves the task through V5, V6, V7r or V7c) | `ended` | `kim submit <id> ...` | the principal `claimedBy`; or `user` for a `person` or `owner` run | caller equals `claimedBy`, or caller is `user` and `workerKind` is `person` or `owner` (a coordinator cannot submit a run another coordinator opened). `self-review`: a review claim is refused when its `claimedBy` **or** its `workerId` (as `workerOf`) equals that of the run that wrote the reviewed result | as before |
| X11 `handback` (new) | `running` -> `ready` (V7) | `ended`, outcome `next` | `kim handback <id> [--to kim] [--note <text>]` | the principal `claimedBy`, or `user` for a `person` or `owner` run (as X4); a run held by someone else is first ended through X8 (cancel) by owner or coordinator, as X12 does; **`--to kim` only for owner or coordinator**, refused before V7 as `not-owner` otherwise | as X5. Two steps with their own command ids: `handback:<runId>:end` (V7) then, with `--to kim`, `handback:<runId>:exec` (X1 sets `kim`). A crash between them leaves the task `ready` and `external`; the retry of the same command resumes at the second step because the first answers from its receipt. The note records the intent: `handed back to kim` is written as a thread entry in the first step | `nextStep` = the note. Without `--to kim` this is X5, kept as the alias `kim unclaim` |
| X12 `reassign` (new) | `running` -> `ready` -> `running` | old run ended (`next`), new `external` run | `kim handover <id> --to person:<name>\|owner` (the principal `claimedBy`, or the owner or a coordinator for any run; `kim claim --reassign` is not built, handover covers it) | owner or coordinator (works for any kind and any claimer); the principal `claimedBy`; both end the old run in the X5 form | the new worker is a `person` or `owner` (a session cannot be assigned by someone else: it claims for itself, so `handover` to a session is `handback`, then the session runs `kim claim`); steps keyed by the command: the old run is ended as a `next` (X5 form, also for the owner, who takes the run from anyone) with receipt `handover:<actor>:<commandId>:end`, then the new run opens with receipt `claim:<actor>:handover:<commandId>`; both are checked before the first step (executor `external`, no self-review), a receipt answers a repeat and never touches a newer run, and a session that hands over keeps `claimedBy` of the new run (it may still submit for it); the dispatcher skips the task between the steps (executor `external`); if the second step fails the task stays `ready` and `external` | `nextStep` text `handed over to <new>[: note]` with the first line of the earlier next step |
| X8 `force-release` | as before | `cancelled` | `kim unclaim <id> --force` | owner or coordinator | now also for `person` and `owner` runs | as before |

Idempotency: command ids are `claim:<taskId>:<rev>:<workerId>` and the step ids above; a repeat answers from its receipt.

### 13.4 Expiry rules by worker kind

| Worker kind | Lease | When it ends without a submit | Why |
|---|---|---|---|
| `session` | yes (default 3600 s, renewed by any call of the principal) | lapses to `ready` (X7), executor stays `external` | a silent session is probably dead |
| `person` | none | never; `kim sessions` and reports show the age and `overdue` (the default due is 7 days after the claim); the owner may `kim unclaim --force` or reassign | a person is slow, not dead; silence is normal and a lapse would hide the delegation |
| `owner` | none | same as `person` | the owner is the owner |
| `kimbiseo` | the existing run supervision | the existing rules | unchanged |

Renewal and lapse are two writes of one row and the first writer wins: a renewal that is written before the lapse keeps the run alive even when the lease had already run out; the lapse is decided inside its own transaction from the row as it is then. `sessions.openExternal` answers a repeated run key only for the same task, claimer and worker while the run is live (`run-key-used` otherwise), and `endExternal` keeps a receipt per command id, so a retried submit is told "ended" and not "a lapse won".

A reminder for a silent person is a **wake** (V26): `kim wake <id> --in 3d` puts the task into the owner's attention. The wake does not touch a running task (V27 refuses `running-task` and tries again), so for a delegated task it only becomes visible once the run ends; the report line (`overdue`) is the reminder while it runs. This is stated so nobody builds a second reminder.

### 13.5 Listing, filters, reports, web (all read-only, derived)

- `kim ls --state running` (and any listing) prints the worker next to a running task: `by kimbiseo` / `by session:<id8>` / `by person:<name>` / `by owner`. Without a `--by` filter the CLI reads the tasks, then `sessions.active` once for the live runs, and joins by task id (a derived display; nothing is stored on the task). **With `--by`, the run query comes first**: the CLI asks `sessions.active({ workerKind, workerId })` and fetches those task ids, so the 200-row limit of `ledger.find` cannot drop a match. The `workerId` filter of `sessions.active` matches `claimedBy` when `workerKind` is `session` (as `workerOf` does), and the stored `workerId` column for `person` and `owner`.
- Filters: `--by kim` (the dispatcher's runs), `--by elsewhere` (every `external` run), `--by <workerId>` (a person or a session). They apply to `kim ls --state running`, `kim sessions` and `kim claims`. `kim claims` is kept as the shorthand for `kim sessions --by elsewhere`.
- `kim sessions` lists **every** live run, with a worker column (today it already lists the dispatcher's runs; `external` runs have no provider process, so the machine column says `external` and the heartbeat column says `no lease` for a person).
- `kim report away` and `kim report progress` (reports.md) list running work with the worker, split into KimBiseo and elsewhere; `overdue` is marked. The web board card shows the same text next to the state. These screens call the same two reads; no screen has its own logic (NOD 25).
- New contract field: `sessions.active({ kinds?, workerKind?, workerId? })` filters in the module; `RunView` gains `workerKind` and `workerId` (null for `work` and `judgment`). The helper `workerOf(run)` in contracts returns `{kind, id}` for every run, giving `kimbiseo` for the two process kinds, so no screen special-cases a kind.

### 13.6 Consistency with other designs

- **Resource grants (later, stage 5).** The holder of a grant is a principal id (`kim grant`, ID1c). A worker asks the resource manager with its own principal; for a `person` or `owner` run the owner records the grant request with `--for <workerId>` and the holder is `workerId`. The claim and the grant stay separate rows with separate expiries (section 8). Not built in this stage; the `workerId` format is chosen so it can be a holder id.
- **VCS conflicts (#1972, kim-vcs).** Same rule as vcs-conflicts.md decision 11. The ownership record of a change unit says only which **task** owns the unit. The acting worker of the unit is derived when it is read: `workerOf` of that task's live run, from `sessions.byTask`; a task with no live run gives no acting worker (the screens show "no worker"). No worker name, person label or principal is stored on a unit, a wait, a question or a thread text; what is stored is a task id, a run id or a VCS fact. Two consequences for this design: (1) the V4 evidence written by X2 and X2d carries `claimedBy` (the principal string that opened the run), because the VCS rule `unit-in-run` (V31) checks that the last V4 evidence names the live run and that its `claimedBy` equals the caller; the run-start evidence for a `kimbiseo` run keeps its present shape; (2) a handover or reassign (X12) changes the worker of the unit by ending one run and starting another, and does not touch the ownership record.
- **Wake (V26/V27).** See 13.4.
- **Caller identity (caller-identity.md).** A person does not get a credential in this stage. Their work is recorded by the owner or a coordinator (`--for person:<name>`) and submitted by them. See question 2.

### 13.7 Order of work (replaces section 11 for units 2 to 5)

2. **Worker on the run** (2 days): run kind `external`, `workerKind`/`workerId`/`spec` columns, `openSession` with workers, `touch`/lapse only with a lease, `sessions.active` filters, `workerOf`, executor rename migration (ledger schema 9).
3. **Sagas** (2 days; they must also guard the process-only paths that read a task's run: the apply pass over `running` tasks (`settle`, second loop), reconcile's second loop and S1's `unapplied` check on `byTask`, and they call `sessions.refresh` for external runs so a lease can lapse): `dispatcher.claim` (X2, X2d), `submit`, `handback` (X11), `handover` (X12), reconcile X10, `applyRun` `next` branch, tests for each failure case of section 9 and 13.3.
4. **CLI and screens** (1.5 days): `kim claim [--for]`, `submit`, `unclaim`, `handback`, `handover`, `ping`, `kim ls --by`, `kim sessions --by`, `kim claims`, worker text in `kim show`, reports and the web board.
5. **Usage and hook** (1 day, unchanged), then grants for workers (stage 5, separate task).
Also in stage 2: the open items of the unit 1 review (`ledger.find` stops at 200 so kim tasks can hide behind many `external` tasks; `status().ready` counts tasks the dispatcher will not start; the export file does not carry `executor`) and three wake test gaps (ISO normalisation of `at`, the `task.woken` event on a refused backlog wake, a due wake on a running task skipped by `fireWakes`).

### 13.9 Stage 5: usage and grants for workers (design note, 2026-12-12)

No hook of any kind (chair, 2026-12-12: hooks make sessions slow). Everything below runs inside a command the worker already calls, so it costs one call at claim, submit or handback and nothing per tool use. The lease is renewed by any call (13.4); `kim ping` and the hook snippet of section 7 are dropped from this stage.

**Usage (5a).** `kim submit`, `kim handback`, `kim unclaim` and `kim handover` take `--usage <in,cached,out[,usd]>` (the worker's own report, trusted as given) or `--transcript claude:<file>|codex:<file>` (read by the CLI, once, at that call: the usage of the entries from `run.startedAt` to now). A transcript that cannot be read gives `usage: null` and a warning: unmeasured, never zero. The numbers go in `endExternal.usage`; `applyRun` already records them through `recordUsage` once per run id, under the provider, model and account given at `kim claim`. A person or owner run has no transcript and no usage. The reader lives in the CLI (`apps/cli/src/session-usage.ts`; the server never reads a transcript) and reads the file in 8 MB chunks, line by line. Measured: a 555 MB Claude transcript, parsed whole, takes 1.3 s once per submit; a normal 8 MB one takes under 0.1 s. Nothing runs between calls.

**Grants (5b).** The grant module needs no change: the holder of a lease already has `taskId` and `kind: external`. The holder carries no `runId`; a reader derives the worker from the task's live run with `workerOf(run)`.
- `kim grant request` takes the caller's single live claimed task as default `--task`, so the machines section can show "who works the task that holds this editor" from the task's live run, without a stored name.
- `kim grant request --for person:<name>|owner` is for the owner or a coordinator (as X2d): the holder key is the worker id, the run is the person's live run.
- `kim claim --grant` asks for the task's `needs` in the same call (all or none) and prints the grant or the queue place; without the flag a claim prints the `needs` as advice (section 8).
- `kim submit`, `kim handback` and `kim handover` print the grants the caller still holds for the task; `--release-grants` releases them with the caller's own principal (section 8). Lapse and force release still release nothing. Known limits of this stage: the note and release look only at leases held under the caller's own session id (grants made for a person or the owner are given back with `kim grant release`); a session that submits two overlapping claims with `--transcript` counts the overlap in both, so such a session should give `--usage`.

### 13.8 Questions for the owner (at most two; recommendations given)

1. **Rename the executor value `session` to `external` now?** The value now covers persons and the owner, so `session` would mislead. Cost now: one migration over one project setting and the few tasks that have a value (about half a day with tests); later the same change would also touch every board, report and habit. Recommended: **rename now**. Safety rule for the change: the enums, every comparison and the migration ship in **one** commit, the dispatcher compares `effectiveExecutor !== 'kim'` (so an unknown value means skip, never start), and for one release the ledger accepts `session` as an alias of `external` on input (old CLIs, old event payloads). Places that say `session` today: `ledger/src/model.ts` (the evidence schema), `decide.ts` (V25), `contracts/src/modules/ledger.ts`, `dispatcher/src/index.ts` (two comparisons), `apps/cli/src/main.ts` (three).
2. **Do outside persons get their own credentials?** Recommended: **no, not in this stage.** The owner or a coordinator records the person's claim and submit (`--for person:<name>`); the person is a label, not a login. If persons must act in the ledger themselves later, `kim auth issue --kind session` per person is the existing way and needs no change to the schema above (`workerId` stays the label, `claimedBy` becomes their principal).
