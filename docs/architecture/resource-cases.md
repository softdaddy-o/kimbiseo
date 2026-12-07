# Resource manager: field cases and requirements

Input for the design of a general-purpose resource manager that hands out machines and long-lived editor sessions to coding agents. The cases come from one working day of a real, busy setup: one build machine, one render machine, one workstation, and a few dozen queued tasks. Each case lists what happened, the cost, the cause (verified or inferred), and the requirement it implies. A consolidated list is at the end.

Terms: a **lease** is exclusive or shared use of a resource for a stretch of time. The **orchestrator** is the component that grants leases. An **editor session** is a long-lived interactive application that only one task can safely use at a time.

## Summary

- Seventeen cases. Sixteen were verified from the orchestrator ledger, task threads and machine logs (part of case 6 excepted). One (case 7) could not be traced to a source and is marked unverified.
- Three roots recur: (1) decisions depend on free text with no structured input path; (2) leases, requests and machine state live on different life cycles; (3) the scheduler itself (its load, its judgment latency, its token rate) is a resource that nobody counts.

## Case 1. A human approval was not read as an approval

- What happened: a person said the shared render machine may be used during the day. The message arrived on a status channel. The orchestrator kept holding every request as "shared window" until someone hand-added a time-boxed override entry to its config file.
- Cost: the machine sat idle for roughly two hours (reported); three tasks waited.
- Cause (verified): the config file holds nine such hand-added overrides over four weeks. Each has only a time range and a free-text reason. There is no structured approval record linked to the person's message. The same day, a request to close an editor was refused because the only evidence was a task comment, not an approval.
- Cause (inferred): approvals can arrive by two paths, and only one is read by the decision code.
- Requirement: take human permissions and prohibitions through one structured input (who, scope, target resource, validity window, link to the original words). The decision code reads only that record. Expiry is automatic and no config edit is needed.

## Case 2. A stale precondition at the head of the queue blocked the rest

- What happened: a high-priority request was held because the workspace revision it carried was behind the latest. Two requests behind it were held as "higher priority request pending" for the same cycles. The request was eventually cancelled and resent with a newer revision.
- Cost: two unrelated requests stalled for at least ten minutes. One task needed three request ids in a day.
- Cause (verified): the revision is a fixed value in the request, so it goes stale. Earlier in the day a person unblocked the same situation by hand with an exception that let the task sync inside the lease.
- Cause (inferred): syncing is preparation work that can run inside the lease, yet it is checked before the lease.
- Requirement: an unrunnable request must not block runnable ones behind it. Move fixable preconditions (sync, build) into a prepare step inside the lease. Let requests carry a moving reference such as "head" instead of a pinned revision.

## Case 3. An automatic grant with no consumer

- What happened: an editor lease was granted automatically with a 60-minute estimate. The first sign of use was 45 minutes after the grant. The task ended 64 minutes after the grant with zero output. A retrospective review marked the grant "agree" without checking use.
- Cost: ten requests for the same editor were held for overlapping assets while the lease sat idle.
- Cause (verified): nothing checks that a consumer exists when a lease is granted or while it is held. On release, the editor process stayed alive ("decide separately").
- Requirement: every grant carries a consumer-evidence deadline (first use within N minutes). Without evidence the lease is reclaimed and passed on. Post-grant review includes whether the lease was used.

## Case 4. Holder identity mismatch made a guard refuse a legitimate sub-worker

- What happened: a sub-worker tried to close an editor it had started under its parent's lease. A guard refused: "this session holds no editor lock". The same command from the parent's terminal passed.
- Cost: about twelve minutes, a human escalation, and a rebuild that could not start. During the wait a person began using the machine, so the lease was yielded.
- Cause (verified): the ledger records the holder as the parent's terminal id and the requester as the sub-worker's own session id. The two never match.
- Same family (verified): closing an editor over a remote shell fails for interactive-session editors because the window handle is zero, so a polite close returns false. The guard also fires on command text that merely contains editor-closing words.
- Requirement: a lease separates the owning task from the list of actors. A sub-worker acting for the owner is registered as an actor. Destructive-action guards decide on process-ownership evidence (who started it), not on command strings. Report at lease time which session kinds cannot be closed remotely.

## Case 5. A shared machine fell asleep

- What happened: the render machine was repeatedly unreachable.
- Cause (verified from the machine's own logs): over seven days it spent 85% of its time in modern standby, about 2,300 sleep and wake pairs in two weeks, longest continuous stretch 43 hours. Sleep and hibernate timers were already off, but screen-off after 25 minutes triggered standby. Wake on network pattern was off, so ping and remote shell did not wake it. The orchestrator state only knows "idle" and "outside window", never "asleep".
- Cause (inferred): unreachable periods overlap standby periods; the cross-check was not done.
- Requirement: model machine state as available, busy, asleep, or unreachable. Wake on demand is a prepare step before a lease; check reachability after waking; route to another machine if waking fails.

## Case 6. The scheduler's own load and token rate are resources

- What happened: the core process and its maintenance worker were killed as hung (no heartbeat for 465 seconds) and did not come back for about twenty minutes. Queued commands were not applied and the web front end did not answer.
- Cause (verified): machine CPU at 93%, disk queue depth 17, three editors using most of the CPU, plus overlapping search and version-control commands. The watchdog's own calls timed out, so it hit its restart cap and stayed silent. One chat request took 509 seconds.
- Observed (verified): dispatcher cycle interval p50 3.2 min, p95 5.1 min, max 52.6 min against a target of p95 2 min and max 5 min. Time from grant to resume p95 50.7 min on the previous weekday against a target of 10. Five undelivered messages, oldest 51 minutes.
- Observed (verified): a start was deferred by a token-rate limit ("3.96% in the last 10 minutes against 3.00% allowed, debt 217%, no new model sessions until the evening"). The token rate acted as a resource just like a machine.
- Unverified (reported): the dispatcher cycle grew from 142 s to 383 s, no cycle completed for 47 minutes, and the auto-start step skipped dozens of tasks with "no headroom".
- Inferred, not measured: a 27 MB mail state file rewritten every cycle and a ledger that repeats the same 28 hold rows every cycle add to cycle cost.
- Requirement: count the scheduler's cycle time, CPU, headless session count and token rate as resources with a budget; at the cap, accept no new work. A watchdog that reaches its restart cap must alert a human, not go silent. Record a repeated identical hold only when something changes.

## Case 7. One work unit given to two workers (unverified)

- What happened (reported): the same unit of work was finished by two workers. No source record was found in the material read for this study.
- Cause (inferred): units were assigned through free-form instructions, so there is no authoritative assignment record.
- Requirement: a work unit has one record with exactly one owner (an atomic assignment key). A second attempt to take the same unit is refused.

## Case 8. A disk-space check blocked a whole machine's queue

- What happened: free space on one volume was 16 GiB against a 25 GiB threshold. All 28 queued requests for that machine, including read-only ones, were held for "disk" for about 2 hours 50 minutes. One task switched machines by itself.
- Cause (verified): the precheck is a machine-wide block and does not compare against what the request needs. The clearing path does not appear in the ledger.
- Requirement: compare free space with the amount the request will use, by kind; let read-only requests pass. When blocked, propose cleanup candidates from an allow list or route to another machine automatically.

## Case 9. Holds that need an LLM wait for the LLM

- What happened: a deploy request was held with "side effects of restarting a service are decided by the LLM" and granted after 44 minutes. The same kind of request was granted in 46 seconds later in the day. Ten editor requests were held at once for "decide whether assets overlap".
- Cause (verified): the decision code hands three hold reasons (service side effect, asset overlap, build bundling) to a language-model path. The scheduler gives that path no latency guarantee.
- Requirement: every "cannot decide" hold carries a deadline and a post-deadline action (run the recommended option, or ask a human). Let requests supply the facts the code needs (asset set, service side effect) as structured attributes so code can decide.

## Case 10. Immutable requests: scope change means cancel and resend

- What happened: a request for a power-settings change waited about 33 minutes with no answer, then was cancelled because the scope grew to include a reboot, and a new request was filed. An empty-body request earlier in the day was rejected. Counting case 2, four cancel-and-resend pairs happened in one day.
- Cause (verified): a request is one fixed message (id, scope, revision). The only way to change it is cancel then resend. The acknowledgment is one line, "received, not yet processed".
- Requirement: make requests updatable records (changing scope or revision keeps the id and the queue position). Reply at once with the expected wait reason, rank and next re-evaluation time.

## Case 11. Leftovers after release

- What happened: after one release an editor process stayed alive. Another finished task left uncompiled changes in the shared workspace, which had to be cleaned before the next build grant, and a build later failed because of another session's open-file error.
- Cause (verified): a lease is a lock record; process and workspace state are separate observations. Release is not a transition that settles both.
- Requirement: the release transition includes a leftover check (processes, workspace changes). If something remains, decide the owner and the cleanup method before the next grant.

## Case 12. A guard applied another process's state, a released lease left an editor open, and machine capacity was unknown

- What happened: a guard refused to close an editor that the worker had started itself, even though a launch record said so. The lease was then returned while the editor stayed open, so the lock was free but the machine's memory was still taken. A third editor on the same machine died with "paging file too small". The editor also opened five temporary files as pending adds under version control, which the worker cleaned up by hand.
- Cause (verified): the guard reads one shared log file. That file is written by a different editor whose last "play session started" line has no matching end line, so another process's state was applied to this one.
- Cause (verified): the machine fits only two editors, and the scheduler has no notion of that limit.
- Requirement: judge liveness and usage per process from that process's own signal (its own log, its remote endpoint, its input). If no per-process signal exists, the answer is "unknown", never "busy". Couple lease release to process exit. Put per-machine capacity (memory, editor count) into admission. Clean up side effects (temporary files, open changes) on release.

## Case 13. Request identity lived in the task ledger, so a resend reused a cancelled id

- What happened: a request held for a stale revision was cancelled and resent. The request id is stored in the task ledger, which was unreachable at that moment, so the resend reused the cancelled id and the orchestrator may ignore it.
- Cause (verified): the source of truth for request identity and life cycle is on the requester's side, not in the resource manager. This is the same structure as cases 2 and 10.
- Requirement: the resource manager alone owns request identity and life cycle. Re-queue and amend are first-class operations, so a request is never cancelled and resent. When a precheck fails, offer "pin to the machine's current revision". A hold on one request must not block unrelated requests behind it.

## Case 14. A relayed human order was not accepted as an approval

- What happened: a person told one agent session "close all but one editor". The guard accepts only a marker tied to the person's message in the main chat channel, so the person had to repeat the order there.
- Cause (verified): the approval input is bound to a single channel. Same lesson as case 1.
- Requirement: one structured approval input that every channel the person talks to can produce, carrying source provenance.

## Case 15. The request gate depended on a second store, so requests were refused on a free machine

- What happened: the request tool checks the task ledger for an existing active request before it sends a request to the orchestrator. The ledger core was down, so the sync that would close a cancelled request stayed queued. Three requests for a free machine were refused with "conflicting active resource request".
- Cause (verified): the admission gate depends on a second store being reachable. Same root as case 13: request state has two sources of truth.
- Requirement: the resource manager is the single owner of request state. Its admission must not depend on another store being reachable. A mirror, if needed, is rebuilt from the resource manager and never consulted as a gate.

## Case 16. A worker waited 18 minutes on a request that was already closed

- What happened: a worker waited about 18 minutes on a request id that the orchestrator had already closed (aborted). The worker's local resource-wait still showed "ready", and nothing told the worker that its request was dead.
- Cause (verified): the waiter looks at local state instead of subscribing to its request state, so the truth is split between the waiter and the manager. Same structure as cases 13 and 15.
- Requirement: a waiter subscribes to its own request state. A close, abort or expiry notifies the waiter immediately. Waiting on an id the manager does not hold as open is impossible by construction.

## Case 17. A config-only service patch was blocked by an unrelated build job because of a requester precondition

- What happened: a configuration-only patch to a service on the build machine (the usage proxy) was held, in effect as a whole-machine grant, and was blocked by an unrelated running build job. The person's view: editor and build rights, and service-patch rights, should be held independently.
- Cause (verified, corrected): the resource manager was right. The service already had its own lock, separate from the editor lock and from the build job. The over-scoping came from the requester: the worker's request text added a "build job must be idle" precondition, and the orchestrator honored it as a requester precaution.
- Requirement: a request declares only resource needs from a typed vocabulary (resource, mode), not free-text preconditions. The resource manager shows the requester which resources and conflicts actually apply. Resources stay declared at the granularity of what conflicts, with explicit `exclusiveWith`; a whole-machine lock is the exception.

## Open design questions (items the current design does not specify)

1. Concurrent access count: how many shared leases may a resource have at once? `capacity` only counts leases. Should concurrent readers and writers be limited separately? (cases 3, 12)
2. Multiple instances of an application: may the same application be started several times on one machine? If so, is the limit an instance count or memory? Is each instance a resource, or does one application hold several leases? (case 12)
3. Machine capacity model: how are memory, editor count, CPU and disk expressed as admission conditions, and who declares what a request will use? (cases 8, 12)
4. Structure of human permissions and time windows: which record carries who, scope, validity and provenance, and how does every channel produce it? (cases 1, 14)
5. Preconditions and the prepare step: the contract for moving fixable conditions (stale revision) into a prepare step inside the lease, moving references, and "pin to the current revision". (case 2)
6. Queue order and blocking rules: an ordering policy so an unrunnable head request does not block others; whether preemption exists. (case 2)
7. Consumer evidence and reclaim: the first-use deadline, the signal that means "in use", and the safety conditions for automatic reclaim. (case 3)
8. Holder and actor model: owning task, list of actors, registration of sub-workers, and the process-ownership evidence that guards use. (cases 4, 12)
9. Machine state and wake-up: available, busy, asleep, unreachable; wake-up and reachability check; a machine registration command. (case 5)
10. Scheduler self-load budget: limits for cycle time, CPU, headless session count and token rate, and the watchdog alert. (case 6)
11. Request life cycle and ownership: amend, re-queue, acknowledgment, and a single source of truth for request state with no dependence on another store. (cases 10, 13, 15)
12. Release transition: coupling to process exit, cleanup of leftovers and side effects, and the values a post-grant review records. (cases 3, 11, 12)
13. "Cannot decide" holds: a deadline and a post-deadline action, and how a request supplies the facts needed to decide. (case 9)

## Consolidated requirements

| ID | Requirement | Cases |
|---|---|---|
| R1 | One structured input for human permissions and prohibitions (who, scope, target, validity, link to original words); decision code reads only it; expiry is automatic | 1 |
| R2 | An unrunnable request never blocks runnable ones; fixable preconditions move into a prepare step inside the lease | 2 |
| R3 | Requests may carry a moving reference (head) rather than a pinned revision | 2, 10 |
| R4 | Every grant has a consumer-evidence deadline; no evidence means automatic reclaim and hand-off | 3 |
| R5 | A lease separates the owning task from a list of actors; sub-workers register as actors | 4 |
| R6 | Destructive-action guards decide on process-ownership evidence, not command strings | 4 |
| R7 | Check at lease time how each session kind can be closed | 4 |
| R8 | Machine states: available, busy, asleep, unreachable; wake on demand as a prepare step; reroute on failure | 5, 8 |
| R9 | The scheduler's cycle time, CPU, headless session count and token rate are budgeted resources | 6 |
| R10 | A watchdog at its restart cap alerts a human; repeated identical holds are recorded only on change | 6 |
| R11 | One record and one owner per work unit (atomic assignment key); double assignment is refused | 7 |
| R12 | Resource prechecks compare with what the request uses; read-only requests pass; blocked requests get cleanup candidates or reroute | 8 |
| R13 | Every "cannot decide" hold has a deadline and a post-deadline action; requests supply decision facts as attributes | 9 |
| R14 | Updatable requests with an immediate reply (wait reason, rank, re-evaluation time) | 10 |
| R15 | The release transition checks leftovers (processes, workspace changes) | 11 |
| R16 | Post-grant review records use, delay and disagreement from source values, not just "agree" | 3, 6 |
| R17 | Judge liveness and usage per process from its own signal; no signal means unknown, never busy | 12 |
| R18 | Couple lease release to process exit; a surviving process keeps the lock | 12 |
| R19 | Per-machine capacity (memory, editor count) is an admission condition | 12 |
| R20 | The release transition cleans up side effects (temporary files, open changes) | 11, 12 |
| R21 | The resource manager alone owns request identity and life cycle; re-queue and amend are first-class; offer "pin to current revision" when a precheck fails | 2, 10, 13 |
| R22 | Request state has a single owner (the resource manager); admission never depends on another store; any mirror is rebuilt from the manager and never used as a gate | 13, 15 |
| R23 | A waiter subscribes to its own request state; close, abort and expiry notify it at once; waiting on an id the manager does not hold as open is impossible | 13, 16 |
| R24 | A request declares only resource needs from a typed vocabulary (resource, mode); no free-text preconditions. Resources are declared at the granularity of what conflicts, with explicit `exclusiveWith`; a whole-machine lock is the exception | 17 |
| R25 | The resource manager shows the requester which resources and conflicts actually apply; ship a default service-resource template | 17 |
| R1 (extended) | The approval input can be produced by every channel the person uses and carries provenance | 14 |

## Gap table against the current resource design

Spec files cited (in the public repository): `docs/architecture/core.md` (4.6 resource plugins and the release-directive protocol, lines 453-515), `docs/architecture/core-schema.md` (5.5 lease transition table, lines 186-201; the concurrency step, line 215), `packages/contracts/src/resource.ts`, `packages/core/resources/src/grant.ts`. "Missing" means the design has no structure that prevents the case.

| Case | Verdict | Evidence |
|---|---|---|
| 1 Daytime-use approval, time windows | Missing | No time-window or approval concept. User-idle detection belongs to a private plugin (`core-extensions.md:37`); `gatedBy` only checks availability (`resource.ts`) |
| 14 Relayed approval | Missing | No approval input structure. The only user question is the release escalation (`core.md:482`) |
| 2 Stale precondition, head-of-line blocking | Missing | No revision precheck. `waitingAhead` refuses with `queue` unless the request is first in order on that resource (`grant.ts`, `core-schema.md:191`), so an unrunnable head still blocks. Only a failed priority lookup is exempt (`core-schema.md:198`) |
| 3 Grant without a consumer | Partly | No first heartbeat by `startBy` (2 min) revokes the grant (`core-schema.md:192`). A run that is alive but never uses the resource is not caught, and heartbeats extend expiry (`core-schema.md:193`) |
| 4 Holder identity | Partly | A holding process is recorded with pid and bornAt and ownership is a record lookup (`core-schema.md:201`). A list of actors per lease and registration of sub-workers are missing; `LeaseRef.holder` is one value (`resource.ts`) |
| 5 Machine asleep | Missing | Observation has only present, available and busyReason (`resource.ts`). No asleep state, wake-up or reachability |
| 6 Scheduler's own load | Partly | Global cap 16, per-resource-key cap, machine load cap (`core-schema.md:215`) and token reservations. An alert when a watchdog reaches its restart cap is not specified |
| 7 Double assignment | Covered | Unique run key (task, revision, step) (`core-schema.md:22`) and deterministic command ids |
| 8 Disk shortage blocks a machine | Missing | Disk and memory are health-signal inputs, not admission conditions (`core-extensions.md:133`); `capacity` counts leases only |
| 9 Holds that wait for an LLM | Covered by design | Grant is a pure function with fixed-order reasons and no language-model path (`grant.ts`); judgment runs are batched with a minimum gap and a daily cap (`core.md:44`) |
| 10 Immutable requests | Missing | Only `withdraw` exists for a request that was never granted; no amend or re-queue (`core-schema.md:196`) |
| 11 Leftovers after release | Missing | The `return` transition has no leftover check (`core-schema.md:195`); workspaces are a separate plugin |
| 12 Per-process liveness, release coupled to exit, capacity | Partly | On the expiry path a lease is cleaned up only after observation confirms the process is gone (`core.md:479`); a voluntary return has no such check. A failed observation counts as available (`grant.ts:37`), the opposite of "unknown is not busy". Editor count can be expressed with `capacity` or `exclusiveWith`; memory cannot |
| 17 Resource granularity, request vocabulary | Partly | The granularity mechanism exists: `resources.d/*.json` supports per-resource definitions and `exclusiveWith` (`resource.ts`), and a request's `tasks.needs` is a typed list `[{resource or kind, mode}]` (`core-extensions.md:30`). Missing: guidance on granularity, a default service-resource template, and a reply that shows the requester the applicable resources and conflicts. Free-text preconditions are blocked by the typed vocabulary, so the defect was in the request tool |
| 16 Waiting on a closed request | Missing | A wait of kind `lease` exists (`core-schema.md:12`), but no transition is specified that notifies the waiter when the lease or request is closed |
| 15 Admission gate depends on a second store | Partly | Lease requests are received in one module, so the design has no second-store dependency, but it never states that request state has a single source of truth or defines an admission-gate contract (`core-schema.md:191`). The case was a defect in the request tool, which the design neither prevents nor allows |
| 13 Request identity | Partly | The lease id is created by the resource module and commands use deterministic ids (`core-schema.md:191`, `core.md` 4.14); re-queue and amend are missing |

Totals: eight missing (1, 2, 5, 8, 10, 11, 14, 16), seven partly (3, 4, 6, 12, 13, 15, 17), two covered (7, 9). The largest gaps are request amend and re-queue, structured approvals with time windows, a machine state for sleep with wake-up, and capacity-aware admission.

## Where this fits in the roadmap

The resources milestone (move lease authority for machines and editors, release directives, the lease-overrun health signal, machine health metrics) already covers R4 in part, R8 in part, R15 in part and the machine-health signals for R9. The cases add the following as new design input: R1 (structured approvals), R2 and R3 (non-blocking queue and moving references), R5 and R6 (actor separation and ownership-evidence guards), R10, R11, R13 and R14. Treat R1, R4, R5 and R9 as the first four to design, because they removed the largest idle time and the longest stalls in the day studied.
