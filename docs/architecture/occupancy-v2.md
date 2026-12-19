# Occupancy operations design v2

Status: a design that reflects N1 to N4, C3, M5, M6 and L1 to L4 of the third independent review (independent review v3), and decision D1 (keep the WL3 fail-open). The implementation lands together with this document, in the stage order of 7.2.
Scope: it connects the current ledger/run/lease/wait contracts, based on `docs/architecture/occupancy.md`. This commit does not implement, merge to main, or push.

## Conclusion

The source of truth for occupancy is the existing ledger (ledger task and wait), the sessions run, and the resources lease. v2 does not create a new state machine, stored enum or event. It connects the three ledgers, the external session claim, the person/service lease and the wait through one derived query, `occupancyOf`, and explicit sagas. Stored states use only the values of the current contract. Automatic start applies only to a ready task whose `effectiveExecutor(task, project)` is `kim`. `external` stays the responsibility of the claim and delegation paths.

- A task is `backlog|ready|running|waiting|held|done`.
- A run uses only the `RunStatus` values of the contract. A run made by the dispatcher uses `reserved|launching|running|unknown|ended|lost|cancelled`. An external run uses `running|unknown|ended|lost|cancelled`. (`unknown` is a run whose link could not be read. It is not dead.)
- A lease is `requested|granted|revoked|expired|released`. `revoked` is the result of the `not-started` transition. It does not mean a separate revoke event.
- A wait is the ledger `open|resolved` and the existing `resolution` values.
- `ending|queued|assigned|failed|available` are not made new stored states. The existing task state `held` is used as it is. The screen values `orphaned`, `overdue`, `liveness` and `phase` are computed from ledger rows.

When a guard has no evidence to decide, it lets work continue (fail-open). The start path is the same. If resources cannot answer, the run starts without a lease and leaves a trace and an owner notice (D1; the rationale is in one place, `workspace-lease.md` WL3). Only irreversible actions are not run automatically. These are revoking a permission already granted and stopping a process. They go to the existing owner decision or to a safe compensation path.

## 0. Relation between v1 and v2

| Item | v1 `occupancy.md` | Relation in v2 | Source of truth |
|---|---|---|---|
| State and liveness | Existing task/run/lease/wait and derived liveness | **Kept**. Stored enums follow the current contracts and model | contracts, ledger model, resources tables |
| Claim, delegation, external session | CL/DG description | **Kept**. Mapped to `runs.kind=external` and `claimedBy/workerKind/due` | sessions contract |
| Lease numbers LG1 to LG10 | Historical document labels of v1 | **Replaced**. The v2 operation table uses the event names of `LEASE_TRANSITIONS` as canonical ids. The v1 LG numbers are interpreted only in the legacy table below | `packages/core/resources/src/tables.ts` |
| Workspace WL | WL order and no-preemption | **Kept, with WL1 extended**. The actual S1 order and the WL2 compensation of the dispatcher stay. In v2 stage 3, `resource` and `busyOn` are requested as one atomic `needs` bundle. The WL3 fail-open (no answer means start without a lease, plus a trace and an owner notice) is **kept** (D1). WL4/WL6 widen to the whole `ws:*` request, including `busyOn` (N1) | `workspace-lease.md`, dispatcher |
| v1 file | Basis of existing decisions and cases | It is not deleted or overwritten. v2 is the source of truth for connection, sagas and tests. On a conflict, the current code contract and this relation table win | both documents |

v2 is not a state model that replaces the whole v1 file. The kept v1 items stay as the basis. Only the conflicting lease numbers, the virtual revoke path and the virtual fields are replaced by the v2 mapping. The v1 WL3 fail-open is kept on the start path too (D1). The earlier draft rule "if the permission is unknown, do not call `sessions.start`" is withdrawn.

### v1 LG legacy mapping

The v1 labels `LG3=rebind`, `LG4=adopt`, `LG5=revoke`, `LG6=reclaim-dead-holder`, `LG8=release-bound`, `LG9=withdraw-dead-holder` and `LG10=transfer` remain only as historical description. v2 does not reuse these numbers. The actual lease transitions are `request`, `grant`, `withdraw`, `not-started`, `heartbeat`, `expire`, `return`, `amend`, `requeue`, `supersede`, `extend`, `reclaim` and `deny`. The table in 3.5 below is the only execution mapping.

## 1. Source of truth, identifiers and roles

### 1.1 Stored state and writers

| Source of truth | Actual fields | Allowed writer |
|---|---|---|
| ledger task | `state`, `rev`, `runId`, transition rows | ledger transition API |
| sessions run | `id`, `taskId`, `taskRev`, `kind`, `status`, `claimedBy`, `workerKind`, `workerId`, `leaseTtlSec`, `due`, `heartbeatAt`, `linkState`, `lastSeenAt`, `pendingCancel` | the sessions API, and the dispatcher through contracted commands |
| resources lease | `requestKey`, `state`, `holder`, `holderKind`, `runId`, `taskId`, `requestedAt`, `grantedAt`, `startBy`, `expiresAt`, `heartbeatAt`, `endReason`, `reclaim`, `actors`, `leaseKind`, `etaMin` | resources transition API |
| ledger wait | `open`, `resolved`, `until`, `escalateAfter`, `onExpire`, `resolution` | ledger wait API |
| resource observation | `present`, optional `available`, `busyReason`, optional `pids/free/workspace/prepare/windowOpen/activity` | resource plugin |

`occupancyOf` joins the rows above and computes `phase`, `liveness`, `orphaned` and `overdue`. These computed values are not written to a second state store.

`startResourceSet(workspace)` is a decision function, not a stored field. If `options.resource` exists, it goes in as the first element. Then each non-empty value of the string array `options.busyOn` goes in as an exact resource id, and duplicates are removed. If `options.resource` is absent, `busyOn` is not put in the occupancy set either. This set means all the resources that one automatic start must secure at the same time. A workspace without `busyOn` requests one resource only. If the set is empty, no lease request is made. The currently deployed `busyOn` is a compatibility stage that WL0 only reads. In the v2 start stage, the same set is requested atomically as the `needs` of one `resources.request`. Every need of the bundle has `mode: exclusive` (the same as the current code). No separate `resources` field or stored state is created.

Each id of `startResourceSet` must be a **defined active resource**. An id that is in no resource file causes a permanent rejection. So the config validation (N2, stage 3b) filters it out before the run is created. One pure function makes this decision: `validateStartResourceSet(ids, definedActiveIds) -> {ok} | {ok:false, bad:[id]}`.

The check covers the ids of options.busyOn only; an unregistered options.resource keeps the WL3 fail-open (the request is rejected and the run starts without a lease).

### 1.1a Schema inventory and forbidden new fields

| Term in the document | How to read it in the current source of truth | Writer and default | Migration/rollback |
|---|---|---|---|
| `boundTo` | Not a stored field. It is shown as a lookup alias of the existing lease `runId` (or `taskId` and `requestKey` if there is none) | no writer | Turning the view alias off reads the original `runId` row again |
| `sighting` | The latest evidence of sessions `heartbeatAt`, `linkState`, `lastSeenAt` and lease `heartbeatAt` | existing sessions/resources writers | No new row is written. Turn off the view computation |
| `touchSeq` | There is no separate sequence. The task `rev` and the transition `at/commandId` are the freshness evidence | existing ledger rev | Re-read the original rev and transitions only |
| `resumedFrom` | Sessions has no parent field. The previous runId is linked only in trace `correlationId/causedBy` | existing trace writer | Turn off the derived trace link. The new runId row is still read as it is |
| `holderEpoch` | There is no separate epoch. It is the combination of `(claimedBy, workerKind, workerId, runId, taskRev)` and lastSeenAt | existing sessions identity | Recompute the identity. No epoch row is created |
| `assignmentId` | A correlation key for dispatcher intent resume. It is not a source of truth for task/run/lease state | intent writer | The ledger join stays even if the intent is ignored |

So v2 adds no v2-specific schema version, migration table, stateVersion, stored sighting/touchSeq/resumedFrom/holderEpoch/boundTo field, or new enum. If implementation finds real evidence that storage is needed, a separate direction review and the existing row version gate come first. The default path of this design is to finish without new fields.

### 1.2 Links and identifiers

`runId` exists only after `sessions.reserveRun` succeeds. The task link uses `tasks.runId`. The lease link uses the existing `LeaseView.runId`, `taskId` and `requestKey`. `boundTo` is only a read alias in the document and is not written to `LeaseView`. The `assignmentId` of the dispatcher intent is kept only as a correlation key.

### 1.3 External session, person, service and permission

| actor | Allowed existing path |
|---|---|
| external session/person/owner | sessions `claim/renew/submit/handback` and resources holder `heartbeat/return` |
| owner/coordinator | ledger answers and lease adjustment that the existing `isOwnerActor` allows |
| dispatcher | candidate selection, S1/S2 compensation, reconcile. It does not edit ledger rows directly |
| resources/system | `LEASE_TRANSITIONS`, sweep, reclaimDecision judgment |
| plugin | observation and the existing directive `stop` only |

The `resources.revoke` command and the `revoke` event do not exist in the current contract. The normal end of a person/service lease is the `return/release` of **the holder itself**. There is no command by which the owner ends it on the holder's behalf (`decideRelease` allows only the owner session of the lease or a registered actor, and `reclaimDecision` blocks user leases and kind other than normal). A person or service grant whose holder is dead is out of scope for this design. It is handled with an owner stuck notice, a manual DB action and a K record. No new command is made. `reclaimDecision` does `reclaim` only when all of these hold: `kind=normal`, `reclaimable`, no user lease protection, and dead evidence. If the state is `unknown`, it does not end the lease automatically and leaves an owner decision. Even when a workspace must be stopped, it does not fake a revoke on the resources lease. It uses the existing `DIRECTIVE_TRANSITIONS` path `request/ack/observed-gone/report-*`.

`effectiveExecutor` is computed in this order: the executor of the task, the executor of the project, and the default `kim`. The dispatcher runs the automatic start saga below only when the result is `kim`. If it is `external`, the dispatcher reserves no token, run or workspace lease and passes over with `executor-external`. The external session/person/owner creates the existing run and lease through CL1 and DG1. This design adds no command to change the project executor. It stays parked. The repair migration uses the same computation when it turns a task back to `ready`. If `effectiveExecutor=kim` and the repair item has no explicit `autoRun: true`, the task goes to V15 `hold` with `repair-held-for-owner` evidence, and the owner resumes it. Only an existing repair with `autoRun: true` may keep ready. This guard is the existing ledger path that stops the race where the dispatcher starts a task after reading it as ready.

## 2. Messages and sagas

### 2.1 Existing envelope

No new message version or envelope is made. The design uses these as they are: the `commandId` of the command, the `rev` of the ledger, `runId/taskId/taskRev`, `requestKey/runId/taskId/holder` of the lease, `correlationId/causedBy` of the trace, and `rule/event/actor/evidence/at` of the transition row. The same commandId returns the existing result and creates no duplicate row. A stale rev is a rejection result of the current contract.

### 2.2 S1 start order and compensation

The actual order of the dispatcher is fixed as follows.

0. Read the candidate and compute `effectiveExecutor`. If it is `external`, do not start this saga and hand over with `executor-external`. Only a `kim` candidate goes to the next step.
1. In WL0, read all the resource ids of `startResourceSet(workspace)`. This is a read-only pass-over optimization. It grants no occupancy or start permission.
2. `tokens.reserve` the token. The actual commandId is `reserve:${runKey}:${provider}`.
3. Call `sessions.reserveRun` with `commandId=run:${runKey}`. The `runId` is created here and the run becomes `reserved`.
4. If `startResourceSet(workspace)` is not empty, only then call `resources.request` in WL1 with `commandId=ws:${run.id}` and `requestKey=ws:${run.id}`. Put all elements in the `needs` array (`mode: exclusive`). By R2 of the `resources` contract, the leases of one request are either all `granted` or all `requested`. A partial grant is not allowed. Put the `runId` and the taskId in the holder.
5. If the resource is `requested` (busy), follow WL2. `withdraw` the **whole requestKey** (use the `release` command on a requested lease, once per lease). Release the token with `release:${run.id}`. Then call `sessions.cancel(commandId=cancel:${run.id})`. Do not change the task to `waiting`. Keep the existing `ready`. The resource queue `RequestStatus.state=open`, `nextEvaluationAt`, `waitReason` and `rank` express the bundle wait.
6. If another session takes `pc.ubt` or the editor resource right after WL0, the single atomic request of WL1 rejects the whole request or makes all of it wait. So there is no partial grant or duplicate start. If a crash happens while the bundle is released one by one, the remaining requested leases alone could grant a smaller bundle. So the cleanup after restart (WL6) must always look at the whole `ws:*` requestKey at once (2.3).
7. **If resources cannot answer (exception or no response), or the request is rejected, continue without a lease by D1.** Leave the trace `dispatcher.workspace.lease_unknown` (outcome `started-without-lease`) and one owner notice. An owner notice is the trace event plus a log line, and for the pass-over cases the reason shown in the queue report. The rationale for this decision is written only in `workspace-lease.md` WL3 (one source of truth). Even with no response, the request may have been stored. So, as in the existing behavior, release the whole `ws:${run.id}` and then start (so that no run without a lease stays in the queue).
8. If all the needed leases are `granted`, or step 7 (fail-open) applies, make `launching|running` with `sessions.start(commandId=start:${runKey}, runId)`.
9. Check the receipt and apply V4 with `ledger.transition(event=run-start, commandId=v4:${runKey})`. **The V4 decision re-reads the task and the project inside the transaction and computes `effectiveExecutor`** (N4, 3.0). On the dispatcher path, if it is not `kim`, reject V4 and compensate step 8.
10. If start/V4 fails, return/withdraw the whole requestKey of the same runId, then compensate the token release and the cancel in reverse order. If any of token/resource/run is already settled, retry with the same commandId.

**Reserved resume of settle (N3).** After a crash, if `settle()` finds a `reserved` run, it does not start right away without a lease. The order is as follows. (a) Re-read whether the `effectiveExecutor` of the task and project of the run is `kim`. If not, cancel the run. (b) If the `ws:${run.id}` request does not exist: when the workspace of the run names a resource, the crash came between `reserveRun` and the request (WL0 will not run again), so ask now with the same request key and handle the answer as in steps 5 and 7 (busy: undo the run; no answer: start without a lease by D1). A run with no workspace resource starts as before. (c) If the request exists, read `requestStatus`. Start only when it is `held`. If it is `open`, do the step 5 compensation of 2.2. If it is `ended`, compensate and then cancel. If the lookup fails (unknown), start by D1 (with a trace).

Settle resume of a reserved run, one table by state of the `ws:${run.id}` request (after the executor re-check of (a); the code is `mayResumeReserved`):

| Request state | Action | Run | Trace |
|---|---|---|---|
| executor of the task is not `kim` (checked first) | cancel with cause `executor-external` | cancelled | none |
| none, workspace names a resource | ask now with the same request key (steps 5 and 7); granted: start; busy: handled as `open`; no answer: start by D1 | by the answer | none |
| none, no workspace resource | start as before | continues | none |
| `held` | start | continues | none |
| `open` | step 5 compensation (withdraw the request), cancel with cause `workspace-busy` | cancelled | busy |
| `ended` | compensate, cancel with cause `workspace-lease-ended` | cancelled | ended |
| lookup fails (unknown) | start by D1 | continues | D1 fail-open |


In this order, the resource request is never ahead of reserveRun, and no `ws` request without a runId is made. The fact that `busyOn` was read in WL0 alone is not recorded as occupying the resource. The lease queue wait is not recorded again as a ledger wait. The current read-only behavior of `options.busyOn` is the compatibility path of stages 0 to 3b. It switches to the atomic bundle request in stage 3c. When a guard cannot decide, it continues by D1 and leaves a trace and an owner notice.

### 2.3 End and return reconcile

When a run becomes `ended|lost|cancelled`, **`workspaceLeases()` of the dispatcher (WL4/WL6, code `dispatcher/src/index.ts`) is the only retry orchestrator**. `reconcile()` is for task/run mismatch and does not return leases. Resources owns the source of truth and the guards of lease transitions. The dispatcher resends the `return`/`release` command to all leases of the same `requestKey` every round.

- **Scope (N1)**: Before v2, `workspaceLeases()` walked only the `options.resource` ids. From v2, it walks **all** granted and requested leases with `holderKind=run` and a `requestKey` that starts with `ws:` (including `busyOn` resources). It heartbeats all granted leases of a live run (keeping `startBy` and `expiresAt`). It releases all leases of a run that is not alive. It handles them by requestKey, not by resource id. So even if a crash happens during release, the next round closes the rest of the bundle.
- **Report and return are separate (M6)**: A missing return confirmation does not block task progress. The run-end transitions (V5 to V11) are applied first, regardless of the lease state. A lease whose return is not confirmed stays `granted`, and a separate owner stuck item is made (after 10 tries at 30-second intervals). The lease is not ended by force because the guard is uncertain.

## 3. Transition tables of the existing numbering

Every table is `(from,event,to,actor,guard)`. The ids below are the existing ids of the actual ledger and contracts.

### 3.0 ledger V1 to V18

| ID | from | event | to | actor | guard |
|---|---|---|---|---|---|
| V1 | none | `create` | backlog\|ready | user/tracker/session | Check origin, lane and executor. A repair/import that creates `ready` decides the effective executor and the autoRun guard in the same writer |
| V2 | backlog | `promote` | ready | owner or coordinator, judgment | Gate passed |
| V3 | ready | `demote` | backlog | owner or coordinator, judgment | No live run |
| V4 | ready | `run-start` | running | dispatcher/external claim | Run receipt, task rev and taskRev match. **New guard (N4)**: on the dispatcher path, inside the same decision transaction, re-read the task and project and confirm `effectiveExecutor=kim`. If the run kind is `external` (claim), skip this check and use the external guard of CL1. The ledger tells a claim by `claimedBy` in the V4 evidence (it cannot read sessions) |
| V5 | running | `run-end:result` | running | dispatcher | `ack=user`, create a result question |
| V6 | running | `run-end:result` | done | dispatcher | `ack=auto` or review approved |
| V7/V7r/V7c | running | `run-end:next|result` | ready | dispatcher | next/review artifact valid |
| V8 | running | `run-end:wait` | waiting | dispatcher | One open wait and a finite bound |
| V9 | running | `run-end:ask` | running\|ready | dispatcher | Running if there is a question, ready with a stored answer |
| V9n | running | `run-end:next` | running\|ready | dispatcher | Running if there is a policy question, ready if there is an answer |
| V9w | running | `run-end:wait` | running\|ready | dispatcher | Running if a policy question is attached to the wait, ready if there is an answer |
| V9f/V9i/V9l | running | `run-end:fail|invalid|lost` | running\|ready | dispatcher | Running if there is a policy question, ready if there is an answer |
| V10/V10i/V10l | running | `run-end:fail|invalid|lost` | ready | dispatcher | Retryable and attempt cap not reached |
| V11 | running | `run-end:policy` | waiting | dispatcher | Finite bound of the judgment wait |
| V11f | running | `run-end:fail` | waiting | dispatcher | Not retryable or attempt cap reached, finite bound |
| V11i | running | `run-end:invalid` | waiting | dispatcher | No usable result, finite bound |
| V11l | running | `run-end:lost` | waiting | dispatcher | Lost run, finite bound |
| V11s | ready | `start-failed` | waiting | dispatcher | Consecutive start failure limit, finite bound |
| V12/V12j | waiting | `wait-met`/`resolve-judgment` | ready\|waiting | dispatcher/judgment | Branch by the blockedBy of rule X |
| V13r | waiting | `wait-expired` | waiting | system/dispatcher | Recheck, the until move is within escalateAfter |
| V13e | waiting | `wait-expired` | running | system/dispatcher | Escalate, create a question |
| V13f | waiting | `wait-expired` | ready | system/dispatcher | Fail, allow the next run |
| V14 | running | `answer` | ready\|waiting\|held\|done | user/judgment | Question id and answer action match |
| V15 | backlog\|ready\|running\|waiting | `hold` | held | user/judgment/tracker/ledger-repair | Reason and resume decider. Existing open wait/question are kept. When a repair makes a task with effective executor=kim ready and autoRun is not true, the evidence is `repair-held-for-owner` |
| V16 | held | `resume` | ready\|waiting\|running | owner/coordinator/decider | Remaining open wait/question or rule X. There is no `hold-expired` event |
| V17 | backlog\|ready\|running\|waiting\|held | `close` | done | user/judgment/tracker | Evidence, cancel open wait/question |
| V18 | done | `reopen` | ready | user/tracker | Evidence |

Reference row (N4): V25 `set-executor` and V28 `set-project` change the executor without raising the task `rev` (`bump:false`). So a rev match alone cannot stop an executor change race. The recomputation in V4 above is the only defense. `repairV4` of `settle()` uses the same V4 path, so it gets the same check.

The multiple `to` values of V9 and V12 are not new states. They are the actual conditional results in `ledger/src/model.ts`. In V15, held and an open wait can coexist. The invariant "exactly one open wait" applies only when `task=waiting`.

### 3.1 to 3.4 sighting, claim, delegation, work run

| ID | from | event | to | actor | guard |
|---|---|---|---|---|---|
| SG1 | none | `seen` | live(derived) | system | Authenticated call |
| SG2 | live | `seen` | live | system | Throttle 30 seconds |
| SG3 | live | `declare-away` | away(derived) | occupant | awayUntil bound |
| SG4 | live/away | `bye` | ended(derived) | occupant | Own principal |
| SG5 | live/away | `end-session` | ended | owner/coordinator | Reason |
| SG6 | live/away | `revoke-credential` | ended | system | The credential is actually revoked |
| SG7 | live/away | `gone` | ended | system | sightingGone bound |
| SG8 | ended | `seen` | live | system | A new external run of the same principal |
| SG9 | live/away | `server-start` | live/away | system | Re-evaluate the stored lastSeenAt |
| CL1 | none | `claim` | external run running; task ready→running | occupant | Check claimedBy, task rev and live run |
| CL2 | running | `renew` | running | occupant | Own principal, within TTL |
| CL3/CL4 | running | `submit|handback` | ended | occupant | Own claim and result contract |
| CL5 | running | `lapse` | lost | system/dispatcher | Dead evidence only, unknown excluded |
| CL6 | lost | `resume` | new external run running | occupant | Same principal, resume window, ready |
| CL7/CL8 | running | `force-release|cancel-by-task` | cancelled | owner/system | Existing cancel permission and evidence |
| DG1 | none | `delegate` | external run running | owner/coordinator | Worker identity and due |
| DG2 | running | `due-reached` | running | system | Derived overdue flag and owner notice |
| DG3 | running | `extend` | running | owner/coordinator | Delegation max bound |
| DG4 | running | `finish|release` | ended | owner/coordinator | Existing handback/result |
| WR-1 | reserved | `start` | launching/running | sessions | reservationId and runId |
| WR-2 | launching/running | `cancel` | cancelled/ended | sessions/owner | pendingCancel contract |
| WR-3 | ended/lost/cancelled | `reconcile` | same run | dispatcher | Confirm result and lease return |
| WR-4/WR-5 | running | `heartbeat|refresh` | running/unknown | sessions | linkState and lastSeenAt |

The SG values `live/away/ended` and `liveness` are computed from the actual heartbeat/link fields of sessions. No separate sighting row is made. A person/owner run has no TTL, and `due` is only a deadline for reporting. The default `leaseTtlSec` of a session run is 3600 seconds.

### 3.5 resources `LEASE_TRANSITIONS` canonical table

LG numbers are not reused. The event names of `tables.ts` are the canonical ids. `to` is only an existing value of `LeaseState`.

| canonical id | from | event | to | actor | guard |
|---|---|---|---|---|---|
| LT-request | none | `request` | requested | occupant/owner/dispatcher | Typed need, holder, requestKey. All `needs` of one automatic start are a bundle with the same requestKey |
| LT-grant | requested | `grant` | granted | resources/system | Capacity for every need of the bundle, no incompatible lease, observation available, queue order, no directive. If even one need is rejected, no lease becomes granted |
| LT-withdraw | requested | `withdraw` | released | requester/dispatcher | Compensation before grant, or the requester gives up. The actual command is `resources.release` (on a requested lease it means withdraw) and it is sent for one `leaseId` at a time |
| LT-not-started | granted | `not-started` | revoked | resources/system | `now >= startBy`, no first heartbeat |
| LT-heartbeat | granted | `heartbeat` | granted | holder/dispatcher | Holder evidence valid |
| LT-expire | granted | `expire` | expired | resources/system | `now > expiresAt` |
| LT-return | granted | `return` | released | holder/dispatcher | Holding run ended, or an authorized return |
| LT-amend | requested | `amend` | requested | holder/owner | Allowed fields only, same request id/queue |
| LT-requeue | granted | `requeue` | requested | holder/owner | Not yet started, queue kept |
| LT-supersede | requested | `supersede` | released | same work/session | A new requestFamily is accepted |
| LT-extend | granted | `extend` | granted | holder/owner | Within the policy limit |
| LT-reclaim | granted | `reclaim` | released | resources/system | Normal and reclaimable, overdue, inactive evidence, no protection |
| LT-deny | requested | `deny` | released | resources/system | invalid-request, unknown-resource, or `approval-expired` (`approvalWaitMin`) of a `needs-approval` hold. A normal queue wait is not denied |

`resources.revoke`, `owner revoke`, `DenyReason`, `holderTTL` and `holderEpoch` are not made new commands, enums or fields. Only the existing `revoked` state and endReason of LT-not-started are used. For a user/service lease, `return/release` comes first, and the user lease protection applies in `reclaimDecision`. An unknown guard keeps requested/granted and goes to owner stuck. For a bundle request too, an unknown result is compensated only after the state of the whole request is read again. The design never cancels only one resource and so never makes a partial occupancy.

### 3.6 Waits and lease queue

| ID | from | event | to | actor | guard |
|---|---|---|---|---|---|
| W1 | none | `open` | wait open, task waiting | ledger/dispatcher/occupant | Exactly one wait, `until`, finite `escalateAfter`, `onExpire` |
| W2 | open | `extend` | open | owner/judgment | The requested until is within escalateAfter |
| W3 | open | `expire` | resolved(expired) | system | now >= until, existing onExpire value |
| W4 | open | `resolve` | resolved(met/cancelled) | owner/condition owner | Condition met or an explicit cancel |

`held` can hold an open wait/question after V15, and V16 `resume` picks ready/waiting/running by the remaining wait/question. When a `running` task waits for a lease bundle that is `requested`, no ledger W1 is created. Only resources `RequestStatus.state=open`, `nextEvaluationAt`, `rank` and `waitReason` are used. The lease queue wait and the ledger wait are not duplicated.

## 4. Deadlines, deciding party and default numbers

| Wait/no response | Default deadline | Deciding party | Existing result |
|---|---:|---|---|
| external session claim | TTL 3600 seconds + grace 1800 seconds | sessions/dispatcher | CL5 `lapse→lost`; kept if unknown |
| person/owner delegation | due default 7 days, overdue grace 1 day, max extension 30 days | owner/coordinator | DG2 notice, no automatic end |
| lease requested queue | `nextEvaluationAt`; if the wait exceeds 24 hours | resources, owner | **Owner notice only. No automatic deny** (`approval-expired` is only for a `needs-approval` hold, so it is not used for a normal wait) |
| task wait | `until` of W1, escalation minimum 900 seconds | ledger/system | W3 or the existing V13 |
| held task | hold watch 30 days | owner | Notice only, V16/V17 are owner decisions |
| granted overrun | etaMin + 30 minutes notice, 2 hours owner ask | holder, then owner | LT-extend, or LT-reclaim/return with evidence |
| holder silence | heartbeat + 2 hours inactive criterion | resources sweep | LT-reclaim for a normal lease only, user/service protected |
| release retry | 10 tries at 30-second intervals, 5 minutes | dispatcher reconcile | Stays granted until confirmed, owner stuck |
| stop/cancel acknowledgement | 300 seconds | sessions owner/coordinator | `pendingCancel` kept, not written as ended before confirmation |
| resource probe | 30 seconds × 3, owner notice at 15 minutes | plugin/resources | New grants held, existing unknown kept |
| grant never started (machine resource) | `startWithinMin` of the resource, else `startWithinDefaultMin` (30, every resource id; lease-reclaim.md); warning 5 minutes before (at most half the window) | resources sweep, then holder | One notice on the lease, one trace event and a health signal, then LT-not-started at `startBy` |
| automatic-start executor check | at every candidate lookup, immediately at a repair ready transition | dispatcher/ledger repair, owner for held | Only `kim` goes to S1, `external` goes to CL1/DG1, an unclear repair goes to V15 held |

The 24-hour wait is only a notice and does not change the lease. The owner runs an irreversible stop/reclaim/release with an existing command after checking the evidence.

### 4.1 Observation classification

The resource plugin returns `present`, optional `available` and `busyReason`. `present=false` or a missing observation is shown as unreachable-derived/unknown. `available=false` is shown as unavailable-derived, with the busyReason. `asleep`, `busy` and `unreachable` are not made stored enums. Sleep is only an operation class while the probe does not answer. If `available=true`, or the field is absent (absent is usable by the contract), the grant guard is evaluated.

## 5. Normal flow and invariants

1. An external session claim makes the external run and the task V4 through CL1, and renews only the session with the 3600-second TTL. The dispatcher does not automatically start a task whose effective executor is external.
2. A person/service lease is `resources.request→grant→heartbeat→return`. There is no path where the owner ends it on the holder's behalf (1.3). A lease whose holder is dead is closed by the reclaim of the sweep only when it is normal and reclaimable.
3. The KimBiseo automatic start goes in the order token→reserveRun→bundle request→start→V4 when `effectiveExecutor=kim`. If all the needed resources of the bundle are not granted together, it goes back through the WL2 compensation.
4. A task condition wait creates one W1, and the lease queue wait is expressed only by RequestStatus.
5. After a run ends, `workspaceLeases()` of the dispatcher retries the same release command per `ws:*` bundle. The lease state and the task/run state are not copied to each other.
6. If `task=waiting`, there is exactly one open ledger wait. In `task=held`, an open wait/question may remain by the V15 contract.
7. `unknown` is not dead, so it is not a target of automatic end by CL5/LT-reclaim.

## 6. Crash recovery and offline/sleep

### 6.1 Restart baseline

On restart, the design re-reads these: the ledger task/transition/wait; the sessions run `id/status/taskId/taskRev/reservationId/startedAt/heartbeatAt/outcome/machine/linkState/lastSeenAt/pendingCancel`; the resources lease `requestKey/state/holder/runId/taskId/requestedAt/grantedAt/expiresAt/heartbeatAt/reclaim/actors`; the trace/outbox command/correlation; the token reservation/release; and the plugin observation.

### 6.2 Recovery table

| Actual point | Check after restart | Existing path |
|---|---|---|
| After token reserve, before reserveRun | token reservation, no run | Retry the same S1, or release the token |
| After reserveRun reserved, before workspace request | runId and run status | Do not create a new `ws:${run.id}` request. Look up the existing requestKey |
| Workspace bundle requested/busy | every lease for requestKey, token, runId | withdraw/release the whole bundle → token release → `sessions.cancel(cancel:${run.id})`, task ready |
| Before start (settle resume, N3) | run reserved, whether a `ws:${run.id}` request exists, and `requestStatus` | The settle resume table of 2.2 (one row per request state: none, `held`, `open`, `ended`, lookup failed) |
| After start, before V4 | run receipt/status and task rev | Retry V4, or cancel |
| After V4, run ended, lease granted | run terminal + lease row | The same return/release command of `workspaceLeases()` (the whole `ws:*`) |
| Restart after wait open | wait id/until/escalateAfter | W3/W4, no wait duplication |
| Release ack lost | lease state and commandId | `workspaceLeases()` resends |
| Machine probe no response | linkState/lastSeenAt/observation | unknown class, owner notice, no automatic dead/revoke |
| Crash during bundle release | the remaining leases of the `ws:*` requestKey | The next round of `workspaceLeases()` closes the whole requestKey (preventing a smaller bundle grant is handled by the walk scope of 3c) |

Virtual event/actor names such as `Bundle granted`, `AssignmentStarted` and `StopUnknown` are not stored or put in the transition tables. Recovery uses `reserveRun`, `resources.request/grant`, `sessions.start`, ledger V4, `pendingCancel` and the actual lease rows. An unconfirmed `Stop` is decided only by the existing `pendingCancel` of sessions and the owner/coordinator cancel permission.

## 7. Test plan, switch criteria and rollback

### 7.1 Tests

- Against `ResourceObservation` in `packages/plugins/resource/fake`, test `present`, `available` omitted/false/true, `busyReason`, probe recovery, heartbeat delay and release ack loss with a deterministic clock.
- Verify the 13 actual `LEASE_TRANSITIONS` rows and the allow/reject guards of ledger V1 to V18 exhaustively with the tables and equality tests. Fix only these: `running|ready` of V9, `ready|waiting` of V12, V15 held + open wait, and V16 `resume`.
- Replay the commandId and runId order of C1 S1 and the WL2 busy compensation at each crash point. Measure 0 duplicate runs/leases and 0 token/resource leaks.
- Request `resource` with two or more `busyOn`, and with three or more resources, in one request. Confirm that 0 leases are granted when one is busy/requested. In the race where a competitor takes `pc.ubt` or the editor resource after WL0, measure 0 partial grants, 0 duplicate starts and 0 duplicate leases on a retry with the same `requestKey`.
- When resources never answers (exception or no response), confirm that the run starts without a lease and that the trace `started-without-lease` and one owner notice remain, by D1. Do not call stop/revoke automatically because of unknown.
- (N1) Confirm that revoked and expired `busyOn` leases are 0 while the run is alive (heartbeat scope), that the whole bundle is released after a dispatcher crash, and that even if a crash happens while the bundle is released one by one, the next round closes all the remaining leases.
- (N2) Confirm that a workspace with an unregistered id in `busyOn` gives 0 runs and 1 owner notice (not repeated every round).
- (N3) At the crash point with a reserved run, confirm this: if `requestStatus` is `open`, 0 starts and compensation; if `held`, start; if the lookup fails, start with a trace by D1.
- (N4) In the race where the executor of the task or project changes to `external` after candidate selection, confirm that V4 is rejected, the run/token/lease are compensated, and there are 0 automatic starts of the external work. Confirm that the external claim V4 passes with no regression.
- Confirm that a ready task whose effective executor is `external` makes 0 token/run/lease requests and that CL1/DG1 is the only start path. Regression-test that when a repair makes a kim task ready, a missing `autoRun` gives V15 held and only an explicit `autoRun: true` gives ready.
- Test the external session TTL, the person/service due, the 24-hour lease queue, the release retry, and unknown versus dead separately. The criterion is 0 automatic reclaims of unknown.
- Repeat stale rev, the same commandId, a late outcome and restart. Confirm 0 duplicate rows and final convergence. Record 0 queue starvation over 24 hours, bound lease p95 of 60 seconds, and an owner notice after 5 minutes.

### 7.2 Stages, switching and rollback

| Stage | Change (file) | Pass criterion | Rollback |
|---|---|---|---|
| 0 Observe | A read-only `occupancyOf` pure function and types (`packages/core/reports`, types in the same module) | Fake ledger join, unknown classification, 0 writes | No one calls it, so only the merge is reverted |
| 1 Link | The runId/taskId/requestKey join alias (the input join of `occupancyOf`) | Live lease reproduction rate 100%, 0 new fields | Read the existing report |
| 2 End (N1) | Change `workspaceLeases()` to heartbeat/release per `ws:*` requestKey bundle (`dispatcher/src/index.ts`). The bundle is still one resource | Heartbeat and release of a fake bundle of 2 to 3 resources are fully covered, and the rest is cleaned after a crash during release | With the option `occupancyBundleLeases: false`, it walks resource ids as before |
| 3a executor guard (N4) | Recompute `effectiveExecutor` in the V4 decision (`ledger/src/decide.ts`), applied to `settle()` and `repairV4` | In the V25/V28 race, 0 automatic starts of external; no regression of the external claim V4 | The ledger option `executorGuard: false` (the candidate selection check stays; this also protects the dispatcher settle path) |
| 3b config validation (N2) | `validateStartResourceSet` and a warning at start | an unregistered busyOn id raises one owner notice (a trace event dispatcher.workspace.config_invalid plus a log line; the pass-over reason is workspace-config); in mode warn the run still starts, in mode block (the default once 3c is on) no run is made | Set `startResourceCheck` to `'off'` or `'warn'` (options are `'off'\|'warn'\|'block'`) |
| 3c Atomic bundle (N3, D1) | WL1 `needs` becomes the whole `startResourceSet`, a `requestStatus` check in the `settle()` resume, WL3 fail-open kept; startResourceCheck defaults to block while atomicWorkspaceBundle is on | All the race and crash items of 7.1 | With the option `atomicWorkspaceBundle: false`, `needs=[resource]` and `busyOn` is WL0 read-only |
| 3d Unstarted grant (#2000, R8) | `startWithinDefaultMin` and `notStartedWarnMin` options of resources (host env `KIM_GRANT_START_WITHIN_MIN`), the warning step in the sweep, the health signal `resources.lease_unstarted`, `kim grant wait --session` counts as the start | A grant of a machine resource that nobody starts is warned once, then revoked at `startBy`; a holder that waited with `--session` or heartbeat is never revoked | Unset the env value: no default limit; resources with their own `startWithinMin` are unchanged |
| 4 Wait and liveness | W1 bounds, RequestStatus queue, CL/lease sweep (the 24-hour wait is a notice only) | 0 null bounds, 0 unknown reclaims | Turn off the derived timer/trace writes |
| 5 Default | Make the lookup and the reconcile the default | The 14-day full regression and the numbers pass | Flag down to stage 2 |

Stage 3d (a grant whose holder never starts). Started means the holder's first sign of life: a heartbeat, or the return of `kim grant wait --session <id>` with a granted request (the wait does one heartbeat per granted lease). A holder that does work but never heartbeats is therefore revoked only if it also never waited with `--session` and never heartbeated: `kim grant wait --session` is the documented way for a worker to learn of its grant, and it is the start. The default limit applies to machine resources only (an id with a dot; the part before the first dot is the machine) and only when the resource file has no `startWithinMin` of its own. The warning (a lease notice of kind `unstarted`, the trace `resources.lease.not_started_warning`, the health signal `resources.lease_unstarted`) is what the owner and the coordinator can read before the revoke; resources has no push channel of its own yet (the mail of `grant-notices.md` GN1 is designed, not built). The warning needs a sweep inside the lead window, so it is only as timely as the round interval (the dispatcher round runs well under the 5-minute lead). A grant given at once by `kim grant request` counts as started when the CLI returns it to the holder. A person, owner, user, fasttrack or service lease has no default limit, because its holder cannot beat. A lease granted before the default was set keeps no limit.

Stage 3b first turns on the warning only and does not block. The entry condition of 3c is "the `busyOn` ids of all machine configs match defined active resources". In 3c, when `startResourceCheck` is `warn`, an unregistered id is excluded from `needs` (to prevent a permanent rejection loop) and a warning is left.

The host also reads `KIM_OCCUPANCY_V2=off` and then sets `occupancyBundleLeases: false`, `atomicWorkspaceBundle: false` and `startResourceCheck: 'warn'` in one step (no code change). `executorGuard` (ledger option) stays on, because it only refuses a start the owner has already moved to `external`.

**Re-entrant ask from inside a run (closes the former open risk of 3c).** A worker that a run started carries the run id (`KIM_RUN_ID`, sent by `kim grant request` as `holder.runId`; the caller binder keeps the run id only for a worker credential, whose id is the run id, and clears it for every other caller, so a run id cannot be claimed). When an `external` request names resources that the granted `ws:<runId>` bundle already holds, and the holder's run id is that run, `resources.request` answers with the bundle's own leases at once (trace `resources.lease.reentrant`), makes no second lease and does not queue. The worker is not the holder of those leases, so its release is refused (`not-holder`) and the bundle stays; the CLI turns a release of such a key into a no-op note. All needs must be covered (R2: all or none); a resource outside the bundle follows the normal path (granted or queued). Test: a worker in a run asks for a resource its own bundle holds, gets it at once, releases it, and the bundle is still granted.

Rollback only turns off feature flags and derived traces/views. It uses no deletion, force push or row rewrite. The existing task/run/lease/wait and requestKey/commandId are still read, so there is no migration that cannot be regenerated.

## 8. Review reflection and decision record

| Finding | Reflection |
|---|---|
| C1 | 2.2 and 6.2 fix WL0→tokens→reserveRun→atomic workspace request→start→V4, the actual commandId, WL2 ready kept, and the RequestStatus queue |
| C2 | The legacy mapping of chapter 0 and the canonical `LEASE_TRANSITIONS` of 3.5 remove the conflict in the meaning of LG numbers |
| C3 | 1.3, 3.5, 4 and 5 remove the revoke command/event and state the existing return/release/reclaim/directive paths and the unknown owner decision |
| C4 | The schema inventory of 1.1a, the ban on new fields, and concrete read-only stages and rollback are stated |
| M1 | The held + open wait/question of V15 is separated from the waiting invariant |
| M2 | The lease queue of a running task is expressed only by RequestStatus |
| M3 | V16 is fixed to the single `resume` and hold-expired is removed |
| M4 | Replaced by the actual ResourceObservation fields and derived classes |
| M5 | Only the existing `approval-expired` is used, and an undecidable 24-hour wait keeps requested |
| M6 | The dispatcher reconcile is fixed as the single orchestrator of release retry |
| minor 1 | The crash table is replaced by the actual reserveRun/request/start/V4/lease rows |
| minor 2 | An unconfirmed Stop is mapped to the sessions `pendingCancel` and the existing owner/coordinator actor |
| minor 3 | The conditional `to` of V9/V12 and the actual event of V16 match the model |
| N1 | 2.3 and 7.2 stage 2: `workspaceLeases()` heartbeats and releases the whole `ws:*` requestKey. 7.1 adds 0 revoked/expired for busyOn and full bundle release after a crash |
| N2 | 1.1 `validateStartResourceSet` and 7.2 stage 3b: an unregistered id is filtered out before the run is created, with an owner notice |
| N3 | The settle resume rule of 2.2, the start-before row of 6.2, and stage 3c |
| N4 | The new guard of V4 in 3.0, the V25/V28 reference row, and stage 3a |
| C3 | 1.3: there is no owner end command. A person/service grant whose holder is dead is out of scope (manual action and K record) |
| M5 | Chapter 4: the 24-hour wait is an owner notice only, with no automatic deny |
| M6 | 2.3: the retry actor of the return is `workspaceLeases()`, and the report is separate from the return |
| D1 | The top conclusion and 2.2 step 7: keep the WL3 fail-open. The rationale is in one place, `workspace-lease.md` WL3 |
| L1 to L4 | L1 adds `unknown` to the run states, L2 makes the whole bundle `exclusive`, L3 makes the actual command of LT-withdraw `release`, L4 bases the implementation worktree on origin/main |

The additional incident 1966 reflection is as follows.

- `options.busyOn` stays as the deployed read-only WL0 compatibility path (`eaead6e`) in stages 0 to 2. In stage 3, it forms `startResourceSet` together with `options.resource`. All the ids that one start needs, such as the workspace, build and editor resources, are sent in one `resources.request.needs` array and left to the R2 atomicity. Even if another session takes one of them between WL0 and WL1, the whole request becomes `requested` or is rejected, and there is no partial grant.
- `effectiveExecutor(task, project)` is used as the common guard for candidate selection and the repair ready transition. Only `kim` is started by the dispatcher. `external` is started by the session/person/owner of CL1/DG1. When a repair makes a kim task ready and `autoRun: true` is not set, it goes to the existing V15 `held` with `repair-held-for-owner`. This stops the automatic start, and only an explicit existing autoRun repair stays ready.

The four prior decisions are as follows.

1. **S1 order**. The actual dispatcher reserves the token with a commandId that includes the provider and creates the runId only after reserveRun. So the code order was adopted as the source of truth. Promoting the resource queue to task waiting would conflict with WL2, so it was left as RequestStatus.
2. **Lease numbers**. Reusing the v1 LG numbers would change the meaning of the same number. So the execution id is fixed to the `LEASE_TRANSITIONS` event name, and the v1 numbers remain only as legacy description. There is no new event or enum.
3. **Person/service end**. There is no revoke API/event, and reclaimDecision protects the user lease. So only the return/release of the holder itself and the conditional normal reclaim are used. No command for the owner to end it on the holder's behalf is made. It is left to manual action. Nothing is ended automatically on unknown.
4. **schema/migration**. The join and the trace are possible with the current fields alone, so the four virtual fields are not stored. Stages 0 to 5 are in the order read/trace/feature flag, and the rollback of every stage returns by re-reading the ledger.

5. **Multi-resource acquisition**. If `busyOn` stayed WL0 read-only, the WL0→WL1 race window of incident 1966 could not be closed. The existing `options.resource` and `options.busyOn` are joined by a computed function and requested in one existing `resources.request.needs`. This uses the all-or-nothing contract of R2, so atomicity comes without a new state or event, and the operational purpose of busyOn is made clear as real start occupancy.
6. **Executor decision and repair**. The source of truth for whether to start automatically is unified to `effectiveExecutor`. The already deployed repair guard turns the implicit ready of a `kim` task into held, so it was linked to V1/V15 and the S1 guard of this document. The project executor change command stays parked so that the meaning of the permission is not widened.

Among these decisions, the item that conflicted with the agreed direction (reversing the fail-open of the start path) was settled by the coordination session as D1: keep the WL3 fail-open. No other direction question remains.

## 8b. Design review of the state machines (independent Codex review, 2026-12-15)

The owner asked for an independent check of the per-manager state machines as a design (not against the code). The reviewer read the per-manager diagrams, the transition tables and this document. Eight musts and three shoulds came back. None of them is implemented by this note; each has a proposed design change and a status. M1 to M6 and M8 are planned for the follow-up unit that absorbs the old workarounds into `occupancyOf` (M8 only after the owner reopens decision 3 of chapter 8); M7 is a deliberate policy that stays.

| # | Finding | Proposed design change | Status |
|---|---|---|---|
| M1 | S1 applies `sessions.start` before V4, so a V4 refusal (executor changed, another claim) can leave work already started | The worker process is released to do real work only after V4 confirms the exclusive run (`prepared` then `released`); a refusal cancels a run that did nothing | proposed |
| M2 | Step 10 of 2.2 returns the lease before the cancel is confirmed, so the next worker may get the resource while the old one is alive | Order: cancel request, confirmed end, then lease and token return; the lease stays held while `pendingCancel` | done 12-20 for the lease: the dispatcher cancels first and returns the workspace lease only when the answer shows the run finished or no run (`cancelConfirmed`); on `pendingCancel` it keeps the lease, traces `dispatcher.workspace.lease_kept`, and WL6 returns it when the run is gone. The token reservation is still released at once: it is a budget count, not a resource another worker waits for, and the release is safe to repeat |
| M3 | Step 6 makes the grant atomic, but if a crash happens while the bundle is withdrawn one lease at a time, the remaining requested leases alone could grant a smaller bundle; 6.2 leaves this to the walk of 3c, which repairs it after the fact | Withdraw the whole request key in one transaction, then release the single leases, so the window does not exist | done 12-20: resources `releaseBundle` (contract 2.12.0) ends every open lease of a run-held key in one transaction; the dispatcher uses it for WL2, WL5 and the start failure paths; `workspaceLeases()` stays as the repair for a server that stopped in between |
| M4 | The run table lacks paths used by recovery: `reserved` to `cancelled`, the outcome of `launching`, the exit of `unknown` | Add the rows with event, evidence and restart behaviour; allow `unknown` to `lost` on confirmed dead evidence | proposed |
| M5 | LT-expire and LT-not-started can end a right while the old worker may still use the resource (PC cut off, heartbeat late) | Make the transition and the creation of the blocking release directive one step; reassign only after a confirmed end or a fence that blocks the old worker's access | proposed |
| M6 | `present=false` is classified as unknown in 4.1 but the directive rows of `DIRECTIVE_TRANSITIONS` (resources `tables.ts`, described in core.md) turn the same value into `done` | Separate "could not observe" from "confirmed absent"; `observed-gone` only on the newest absence evidence that names the same target | proposed |
| M7 | D1 (resource service silent: start without a lease) cannot guarantee exclusive use | Kept as decided (work keeps flowing, fail-open, trace written); restrict lease-less starts to resources that are safe for concurrent use only if such a resource class is ever declared | policy kept |
| M8 (from 1.3) | Recovery of a dead person or service holder is outside the state machine (manual database edit) | An explicit owner transition (evidence and reason recorded) that returns the lease or hands the holder over; no automatic return on `unknown` alone. This reopens decision 3 of chapter 8 (no owner command to end a lease on the holder's behalf), so it needs the owner's word | proposed, needs decision |
| S1 | A wait that ends and the task that leaves `waiting` are two steps (W3, V13r, V12, V12j, V16; V15 is excluded because `held` may coexist with an open wait) | Define them as one atomic transition so no `waiting` task without an open wait exists | already true, checked 12-20: the ledger applies `waitUpdates` and the task patch of one plan in one transaction, and `assertTask` (invariant I4: waiting means exactly one open wait; an open wait only on waiting or held) rolls it back otherwise; no change |
| S2 | WL2 withdraws the request, so the queue position is lost on every retry | Keep the original wait time on the retry or state a fairness rule | done 12-20 (owner decision (b)): the retry keeps its original queue key for the cooldown and a younger task for the same workspace waits behind it; others proceed; see `workspace-lease.md` WL2 |
| S3 | N3 (create the missing workspace request) and 6.2 (look up only, or start without) read differently | One table by request state: none, open, held, ended, lookup failed | done 12-20: the table in 2.2, 6.2 points to it |

The same review confirmed that one manager per fact is sound: the task manager owns task state, the run manager owns run state and worker identity, the lease manager owns who holds a resource, and the release directive owns only the ask to give a lease back. The gaps found earlier (a lost external run left unclaimed, `kim grant wait` ending on a server timeout, the idle granted lease, `KIM_GRANT_START_WITHIN_MIN`) belong to the same follow-up unit and are recorded in the task thread.

## Evidence

- `docs/architecture/occupancy.md`
- `packages/core/resources/src/tables.ts`
- `packages/core/resources/src/decisions.ts`
- `packages/contracts/src/modules/resources.ts`
- `packages/contracts/src/modules/sessions.ts`
- `packages/contracts/src/modules/ledger.ts`
- `packages/core/ledger/src/model.ts`
- `packages/contracts/src/resource.ts`
- `packages/core/dispatcher/src/index.ts`
- `docs/architecture/workspace-lease.md`
- `docs/architecture/held-and-waiting.md`
- Independent review v2
- Independent review v3
