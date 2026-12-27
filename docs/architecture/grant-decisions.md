# Grant design (unit RG1a)

The design that machine and editor grants follow, written before any code (roadmap unit RG1a). It is a new design, not a port: its inputs are the resource specification (core 4.6, core-schema 5.5, [resource-cases.md](resource-cases.md)) and the types of problems that were reported against the grant system that exists today (section 7). The existing system is read only in section 8, for the import of its data (unit RG1e). No rule here is justified by "the old system did it".

It is the input of RG1b (resources module), RG1c (plugins), RG1d (session entrance) and RG1e (import).

Contents: 1 method, 2 invariants, 3 properties, 4 rules with case tables, 5 decisions that need the owner's knowledge of the field, 6 table changes, 7 problem map, 8 import notes, 9 machine and editor-application observation (unit RG1c).

## 1. Method

- Every rule names the problem types it prevents (section 7) and has a case table: each row is an input and the result a test must show. A row that RG1b cannot test is a defect of this document.
- A decision is a pure function of a snapshot of typed properties (invariant G7). The module around it reads, writes and notifies; the function decides.
- Terms: a **session** is a coding agent session that asks for a grant. A **work item** is the unit of work it serves. A **request** is a wish for a lease; a **lease** is a grant in force. A **resource** is a registered thing that can be leased (a machine, an application on a machine, a service). A **path** is the dotted address of a resource (`machine.project.part`).

## 2. Invariants

| Id | Invariant | Why |
|---|---|---|
| G1 | One owner of request and lease state: the resource manager. Every other view (a work-item mirror, a board, a message) is derived and is never read by a decision | one fact, one authoritative record |
| G2 | Capacity is a property that every resource declares when it is registered: `capacity` (concurrent write leases) and `readCapacity` (concurrent read leases), both integers of at least 1, and `startWithinMin` (minutes a grant may stay unused; `null` means no limit, written out). A resource file without them is refused by the loader. There are no defaults | the number of instances is a fact about the resource, set when the resource is added |
| G3 | Access is typed in three modes: `read`, `write`, `exclusive`. Reads and writes are limited and judged separately (R3). Meaning for an application resource such as an editor: a `read` lease allows looking at what is already open (inspect, query, screenshot); a `write` lease allows changing it (level change, save, PIE, asset edit); `exclusive` means "no other holder at all, readers included". The default mode of `kim grant request` is `write`, so a holder blocks readers only when it asked for `exclusive`, and that request must carry a reason (`--note`, shown only, G4; a request without one is refused by the command). A session that waits for a resource because of another's lease asks `--mode read` for inspection work | readers must not be stopped by writers' limits and the other way round; a mode that blocks readers is a decision of the holder, never a default |
| G4 | No decision reads plain text. Every input of every decision is an enumerated code, a number, a boolean, an id, a timestamp or a typed record. Free text (`note`) is stored and shown, nothing else. A hold reason is a code with a typed detail record; a code never carries numbers inside a string | decisions that read prose are the largest source of wrong grants (section 7) |
| G5 | One rule for an input that cannot be read (R5) | the same unknown must not mean different things in different places |
| G6 | A lease or request changes only by an event of the transition table (section 6). Nothing is edited by hand. A temporary exception is a typed record with an end time | state edited by hand drifts from its record |
| G7 | A decision is pure. Reads of the outside world happen before it, each with a time limit; a read that fails is `unknown` (R5). A decision never waits for a model, a person or another process | a slow or silent reader must not stop the queue |
| G8 | Identity is complete: request id, work item, owner session id (never shortened), and registered actors. A request id is never reused | shortened or copied identities collide |
| G9 | Progress is guaranteed: at every evaluation, a waiting request whose resources are free is granted, and a request that is not granted has exactly one hold reason of the closed set, chosen by the fixed priority list of R2 (`evaluateRequest`). A request ends only through a row of the transition table (G6), so a request that is gone from the queue and the leases is gone everywhere and cannot block a new request of the same work item | a resource that is free while a request waits, and a request that disappeared from one store but stayed active in another, both stop work with nothing to see |

G4 is checked in three ways: the decision functions take no free string (their types), a source scan of the decision files finds no pattern matching on text (`decisions.test.ts`), and the module tests of RG1b-2 send the same request with different `note` values and require identical results.

## 3. Properties

**Request** (all required unless marked): `requestId`, `workItem`, `sessionId` (owner), `kind` (a registered code; the kind selects the resources and modes from the machine file), `resources` (list of `{path, mode}`; optional, to override the kind's list), `etaMin` (integer, at least 1), `priority` (integer, 0 when not given), `reference` (`{type: head}` or `{type: revision, revision}`; optional), `need` (`{memGiB, diskGiB}`, numbers of 0 or more; 0 when not given), `irreversible` (boolean, false when not given), `touchesOrphan` (boolean, false when not given), `approvalRef` (id of an approval record; optional), `note` (free text; display only).

**Lease** (in addition): `state`, `owner`, `actors`, `kind` (`normal`, `user`, `fasttrack`, `service`), `grantedAt`, `startBy`, `startedAt`, `phase` (`idle`, `working`, `critical`; set by heartbeat), `jobOpen` (boolean; the holder says an external job it started is still running), `lastHeartbeatAt`, `etaMin`, `holdReason`, `holdDetail`, `outcome` (`ok`, `fail`, `invalid`, `aborted`, `partial`), `endReason`.

**Hold reasons** (a closed set; detail is a typed record such as `{unknown: true}` or `{freeGiB, minimumGiB}`):

| Reason | Meaning | Class |
|---|---|---|
| `resource-lock` | an exclusive lease is in the way, or the request is exclusive and another lease overlaps | reserving |
| `capacity` | the count limit of the mode is reached (R3) | reserving |
| `window-closed` | the resource's registered time window is closed | reserving |
| `capacity-memory`, `capacity-disk` | free memory or disk minus the declared need is below the registered minimum (R4) | reserving |
| `workspace-behind` | the machine's workspace is behind the wanted reference (R6) | reserving |
| `prepare-pending` | the prepare step of the machine has not finished (R6) | reserving |
| `presence-unknown` | the presence of the user on a gated machine cannot be read (R5) | reserving |
| `needs-approval` | `irreversible` or `touchesOrphan` is true and no approval record is attached (R7) | non-reserving |
| `queue` | held only because a reserving request ahead wants the same resources | behind |

**Classes.** A `reserving` hold blocks followers that want the same resources, for at most `reserveCapMin` minutes of consecutive holds (a manager setting, written in its configuration). A `non-reserving` hold never blocks. A `behind` hold is a consequence, not a cause.

## 4. Rules

### R1. Entry validation

- Decision: a request is checked against its schema at entry. A request that fails is refused at once with a typed list of `{field, code}` errors (`deny`, reason `invalid-request`); it never waits and never reserves. There is no reservation for a request that cannot be read. Request ids are checked for reuse (R9). The only place that turns text into fields is the legacy-tag adapter of RG1d, and its output goes through the same check.
- Prevents: request facts parsed from a message body by several parsers; invalid requests that block the queue.

| Case | Input | Expected |
|---|---|---|
| R1-a | A request with `etaMin` 0 and a path with an unknown mode | Refused at once; errors name both fields |
| R1-b | A valid request that has a long `note` containing words such as "delete" | Same decision as without the note |
| R1-c | A request with an empty `resources` list and no `kind` | Refused, error on `kind` |

### R2. Queue order and head-of-line policy

- Decision: order is `priority` (higher first), then first request time, then request id. The priority is a field of the request, so there is no lookup that can fail and no unknown priority. There is no waiting-time correction. A request that cannot run reserves only the resources it wants, and only while its hold is `reserving` and has lasted less than `reserveCapMin`. A `non-reserving` hold never reserves. A follower is blocked only on resources the head wants.
- Order of hold reasons: when several hold at once, one reason is reported, the first of this list. It is a fixed list, so no handler chooses.

| Priority | Reason | Why it comes here |
|---|---|---|
| 1 | `needs-approval` | the request itself may not proceed yet; the other reasons mean nothing before it is decided |
| 2 | `window-closed` | the resource is not usable now, whatever else is true |
| 3 | `presence-unknown` | the user may be on the machine; nothing else is worth checking before this is known |
| 4 | `workspace-behind` | the machine's state is wrong for this request |
| 5 | `prepare-pending` | the machine is not ready yet |
| 6 | `resource-lock` | an exclusive lease is in the way |
| 7 | `capacity` | a count limit is reached |
| 8 | `capacity-disk` | the declared disk need does not fit |
| 9 | `capacity-memory` | the declared memory need does not fit |
| 10 | `queue` | held only because a reserving request ahead wants the same resources; reported only when nothing else holds |

- Paths and modes: "the resources the head wants" are its paths and every path that overlaps them (R3 dot ancestry), so a request for an ancestor path is not held back for ever by a stream of requests for its descendants (G9). A read and a write do not contend (G3, R3-b: readers must not be stopped by writers' limits): a head wanting `write` does not hold back a `read` follower, and a head wanting `read` does not hold back a `write` follower; an `exclusive` head, and an `exclusive` follower, contend with every mode. A requester that needs a consistent snapshot asks for `exclusive`.
- Atomic acquisition (decided by the coordination session, review of RG1b-2): a request with several resources is granted as a unit: every lease of it in one transaction, or none. While one of them cannot be granted, none is; every lease of the request shows the hold reason of the one that stops it (the first of the priority list), and each of its paths is reserved as a head (above), so a free resource of the request is not taken by a follower and two requests that want the same resources in opposite order cannot each take one and wait for the other. A request with one need that cannot be leased at entry (unknown resource, inactive, no authority) is refused as a whole; a waiting request whose resource is removed is denied as a whole.
- Prevents: a request that cannot run blocking runnable ones without a time limit; a priority that cannot be read becoming the highest; a partial grant that deadlocks.

| Case | Input | Expected |
|---|---|---|
| R2-a | Head held for `workspace-behind` on resource A; a request for resource B is runnable | B is granted; the head still holds A |
| R2-b | Head held for `needs-approval` on A; a runnable request for A behind it | The follower is granted |
| R2-c | Head held for `resource-lock` on A for 31 minutes (cap 30); a follower wants A | The head stops reserving; the follower is granted if runnable |
| R2-d | Two requests of equal priority | The earlier request first; equal times order by request id |
| R2-e | A request of priority 5 that arrived later and one of priority 0 | Priority 5 first |
| R2-f | A resource is free, one request waits | Granted at the next evaluation |
| R2-g | Each hold reason alone | Exactly that reason; every reason of the closed set can be returned |
| R2-i | All reasons hold at once | The first of the priority list; once it is removed, the next |
| R2-j | Presence unreadable and capacity reached; capacity reached and a reserving head ahead; disk and memory short | `presence-unknown`; `capacity`; `capacity-disk` |
| R2-h | A request that was ended by a table row, then a new request of the same work item for the same resource | The new request is evaluated on its own merits; the ended one blocks nothing |

### R3. Access: modes and capacity

- Decision: path overlap is dot ancestry (equal, ancestor or descendant; `m.p` and `m.pp` do not overlap). `exclusive` conflicts with every overlapping lease and with nothing else; `read` and `write` never conflict with each other. Among overlapping leases of the same mode the count limit applies: at most `capacity` write leases, at most `readCapacity` read leases. The reason of a stop is one value: `resource-lock` when an exclusive lease is involved, `capacity` when a count limit is reached. An `exclusive` lease ignores both limits and waits for every other overlapping lease.
- Prevents: writers and readers sharing one limit; an unlimited instance count that was only written in a document.

| Case | Input | Expected |
|---|---|---|
| R3-a | `read` while another holds `read` on the same path, `readCapacity` 4 | Both granted |
| R3-b | `read` and `write` on the same path | Both granted |
| R3-c | `write` on a path where one `write` is held, `capacity` 1 | Waits `capacity` |
| R3-d | `write` with `capacity` 2: first, second, third request | First and second granted, third waits `capacity` |
| R3-e | `exclusive` on `m` while a `write` is held on `m.p.binaries` | Waits `resource-lock` (ancestor overlap) |
| R3-f | `read` on `m.p.binaries` while `exclusive` is held on `m` | Waits `resource-lock` |
| R3-g | `read` with `readCapacity` 2: three requests | Two granted, third waits `capacity` |
| R3-h | A lease on another branch (`n.p.content`) | No conflict |

### R4. Admission against the declared need

- Decision: a request declares `need.memGiB` and `need.diskGiB`. Admission is a function of the machine's free memory and free disk, those values and the registered minimums: `free - need >= minimum`. A `read`-only request uses neither and passes. The machine file carries the minimums; cleanup candidates come from an allow list in it and nothing is deleted by the manager.
- Prevents: a disk guard that holds read-only requests; a guard threshold that differs from what a job needs; the number of editors a machine can hold being unknown to admission.

| Case | Input | Expected |
|---|---|---|
| R4-a | Free disk 16, minimum 25, a `write` request with need 0 | Hold `capacity-disk` |
| R4-b | The same machine, a `read` request | Granted |
| R4-c | Free disk 40, minimum 25: need 20 / need 10 | Hold / granted |
| R4-d | Free memory unreadable, request declares `memGiB` 8 | Hold `capacity-memory`, detail `{unknown: true}` |
| R4-e | Free memory unreadable, request declares no memory need | Granted |

### R5. Inputs that cannot be read

- Decision: one rule. Every read has a role. A read that **decides a grant** and cannot be read holds the request with the reason of that read and detail `{unknown: true}`, when the request depends on it; it never grants and never counts as `busy` or `available`. A read that **decides an act** (reclaim, close) and cannot be read causes no act and the round is marked `unknown`. A read that is only **advisory** (the resource's own observation) is traced and the grant goes on. An unknown hold is a signal after `unknownHoldMin` minutes (a manager setting).

| Read | Role | If unknown |
|---|---|---|
| Workspace revision (only when the request has a `reference`) | grant | hold `workspace-behind` |
| Prepare state (process list, background job state) | grant | hold `prepare-pending` |
| User presence of a gated machine | grant | hold `presence-unknown` |
| Free memory (only when `need.memGiB` is above 0) | grant | hold `capacity-memory` |
| Free disk (only for a request that is not `read`-only) | grant | hold `capacity-disk` |
| Session liveness, activity, ownership, occupancy | act | no reclaim, round `unknown` |
| The resource's own `observe` | advisory | grant with a trace (core-schema 5.5) |

| Case | Input | Expected |
|---|---|---|
| R5-a | Presence unreadable for a gated machine | Hold `presence-unknown` |
| R5-b | Memory unreadable, no memory need | Granted |
| R5-c | Activity unreadable for an overdue lease | No reclaim; round `unknown` |
| R5-d | Disk unreadable, request `read`-only | Granted |
| R5-e | Disk unreadable, request `write` | Hold `capacity-disk`, detail `{unknown: true}` |
| R5-f | The resource's own observation fails | Granted, trace written |

### R6. Preconditions and the prepare step

- Decision: `reference` is `head` or a revision number. The check compares the machine's workspace revision with it; behind is a hold `workspace-behind` and `head` is resolved at each probe. With no `reference` the lag is noted, not refused. Nothing syncs inside the check. The prepare step of a machine runs before the grant and is a plugin step of RG1c with a typed result; it is released when the lease ends. The reply of a `workspace-behind` hold offers `amend` to `head` or to the current revision.

| Case | Input | Expected |
|---|---|---|
| R6-a | `reference` head, machine behind | Hold `workspace-behind`; granted at the next probe after the machine syncs, without a new request |
| R6-b | Revision 100, machine at 90 | Hold; `amend` to the current revision keeps id and position |
| R6-c | No `reference`, machine behind | Granted; a note records the lag |
| R6-d | Prepare cannot read its process list | Hold `prepare-pending`, detail `{unknown: true}` |

### R7. Approvals, presence and windows

- Decision: a human decision is a typed record, never a sentence read from a chat. Kinds: `approval` (for one request: scope, approver, time), `user-lease` (a lease of kind `user` on a machine: who, machine, end time) and `window` (allowed time ranges of a resource, a registered property). `irreversible` and `touchesOrphan` are attributes the requester sets; when one is true and no `approvalRef` of the right scope is attached, the request holds `needs-approval` (non-reserving), a typed question goes to the user through the ledger, and the hold ends when the record exists or after `approvalWaitMin` minutes (a manager setting) with `deny`. A `user-lease` on a machine holds every automatic request for it (`resource-lock`). Overrides are records with an end time that end by themselves.
- Prevents: a conditional sentence becoming a lock on a user's machine; a permission refused because the whole message did not match; a hold that waits for a model.

| Case | Input | Expected |
|---|---|---|
| R7-a | `irreversible` true, no approval | Hold `needs-approval`; followers pass |
| R7-b | The same request with an approval of its scope | Granted when otherwise runnable |
| R7-c | `needs-approval` held longer than `approvalWaitMin` | `deny` with reason `approval-expired` |
| R7-d | A `user-lease` on the machine and an automatic request | Hold `resource-lock`; granted after the user lease ends |
| R7-e | A request whose `note` says "the user allowed this" | Ignored; hold `needs-approval` if the attributes ask for it |

### R8. From grant to first use

- Decision: a grant sets `startBy = grantedAt + startWithinMin` of the resource (no deadline when it is `null`). The first heartbeat of the holder sets `startedAt`. A granted lease with no `startedAt` at `startBy` is revoked with `endReason=not-started` and the next candidate is evaluated; the holder is notified. The holder can `requeue` before start, which returns the lease to `requested` at its original position.
- Started means the holder's first sign of life: a heartbeat, or the return of `kim grant wait --session <id>` with the request granted (that wait beats once per granted lease). `kim grant wait` is the way a worker learns of its grant.
- A resource with no `startWithinMin` of its own gets the manager default `startWithinDefaultMin` (30 minutes unless the host sets `KIM_GRANT_START_WITHIN_MIN`) for every resource id, dotted or plain, when the holder can show a sign of life (a run or a normal session lease). Before lease-reclaim.md the default was off and applied to dotted ids only, which let a grant on the machine resource stay unstarted for two days.
- Before the revoke the grant is warned once, `notStartedWarnMin` (default 5, at most half the window) before `startBy`: a notice of kind `unstarted` on the lease, the trace `resources.lease.not_started_warning` and the health signal `resources.lease_unstarted`.
- Prevents: a machine reserved and idle for hours while others wait.

| Case | Input | Expected |
|---|---|---|
| R8-e | Machine resource with no limit, default 20, no sign of life | Warned at minute 15, revoked `not-started` at minute 20 |
| R8-f | The same, `kim grant wait --session` returned at minute 3 | Not warned, not revoked |
| R8-a | Granted, `startWithinMin` 5, no heartbeat by 5 minutes | Revoked `not-started` |
| R8-b | The same with a heartbeat at minute 3 | Not revoked |
| R8-c | `startWithinMin` is `null` | Never revoked for not starting |
| R8-d | Holder asks `requeue` before start | `requested`, original position |

### R9. Request changes and replies

- Decision: `amend` changes `reference`, `resources`, `etaMin`, `need`, `priority`, `note` of a `requested` lease in place, keeping id and position. `supersede`: a new request id of the same family from the same work item and session closes the older `requested` one with `endReason=superseded`. The family is the id without its last segment of digits only (`requestFamily`: `k7-stone-1-bin` and `k7-stone-2-bin` are one family, `k7-pp-2-bin` another); an id with no such segment, and a JSON-list id of an imported request, is its own family. The default key of `kim grant request` (no `--key`) is `<session>:<resources>:<mode>-<digits>` (the time in ms and random digits), so keyless requests of one session, resource set and mode are one family and the newer closes the older. Requests of other families wait side by side, because subagents of one session share its id and must not close each other's requests. A request id that is open, or closed, cannot be reused for different content: a repeat with the same `kind` and `resources` is a no-op, a repeat with a different `kind` or `resources` is refused `request-conflict`, and a closed id is refused `request-closed`. Every `request` and `amend` reply carries `waitReason` (the hold reason or `none`), `rank` (1 is next) and `nextEvaluationAt`, plus the expanded `resources` and the `conflicts` it waits for.
- Prevents: a change that needs cancel and resend; a repeated request that is answered "already held" for a different mode; a cancelled id being reused.

| Case | Input | Expected |
|---|---|---|
| R9-a | A `requested` lease at rank 3; `amend` with a larger `etaMin` | Same id, rank 3, one `amend` event |
| R9-b | `amend` on a `granted` lease | Refused `not-requested` |
| R9-c | Same work item and session send a new id of the same family while the old one is `requested` | Old one released `superseded` |
| R9-g | Same work item and session send a new id of another family (another subagent) | Both stay `requested` |
| R9-d | Repeat of an open id with another mode | Refused `request-conflict` |
| R9-e | Repeat of a closed id | Refused `request-closed` |
| R9-f | `request` while the head is held | Reply has `waitReason`, `rank`, `nextEvaluationAt` |

### R10. Holder and actors

- Decision: a lease has `owner` (full session id) and `actors` (session ids that the owner or the entrance registered). A caller that is neither is refused `not-holder`. Guards decide on the process record (who started which process: pid and start time), never on command text. `owner-transfer` needs the caller to be the owner and the target to be registered. The reply lists `closable` per session kind (`local`, `remote`).

| Case | Input | Expected |
|---|---|---|
| R10-a | An actor asks to release | Allowed |
| R10-b | A session that is neither owner nor actor asks | Refused `not-holder` |
| R10-c | `owner-transfer` by a non-owner | Refused, nothing changes |

### R11. Heartbeat, activity and reclaim

- Decision: the evidence of use is the holder's heartbeat and the activity of processes that the lease's process record names (pid and start time). Machine-wide load and shared log folders are not evidence. A heartbeat carries `phase` and `jobOpen`. `extend` (the owner raises `etaMin` on a granted lease) is always allowed; `etaMin` is information for the queue. A lease is a reclaim candidate only when all hold: `now > grantedAt + etaMin`, the newest evidence is older than `inactiveMin` (a manager setting), the lease `kind` is `normal`, the resource is `reclaimable`, `phase` is not `critical`, `jobOpen` is false, and the machine has no `user` lease. Evidence that cannot be read means no reclaim (R5). The evidence is read inside the same transaction as the reclaim event (on a server: the result of a check beside the rounds, with the age limits of 9.4), so nothing changes between the decision and the event. The event records the cause as a code (`endReason=inactive`, `outcome=aborted`).
- Prevents: reclaim of work in progress; leases kept alive by someone else's load; leases held by sessions that ended; a reclaim that depends on a comment.

| Case | Input | Expected |
|---|---|---|
| R11-a | Past eta, no evidence for 40 minutes (limit 30), phase `idle` | Reclaimed, `aborted`, `inactive` |
| R11-b | Past eta, heartbeat 10 minutes ago | Not reclaimed |
| R11-c | Before eta, silent for an hour | Not reclaimed |
| R11-d | Past eta, silent, phase `critical` | Not reclaimed |
| R11-e | Past eta, silent, `jobOpen` true | Not reclaimed |
| R11-f | Past eta, evidence unreadable | Not reclaimed, round `unknown` |
| R11-g | Lease kind `fasttrack`, `user` or `service`, or a resource that is not `reclaimable` | Never reclaimed |
| R11-h | A `user` lease on the machine | No reclaim on that machine |

### R12. Release

- Decision: `release` needs the request id and a caller that is owner or actor, and gives an `outcome`. It is refused while the contract protection check says the session still needs the lease, and an unreadable check counts as needed. A second release of an already released lease is a no-op that answers `already-released`. Release records a `leftover` observation (a process still running, workspace changes) as an event and the signal `lease.leftover` that names who cleans up; a leftover never blocks the next grant. A process-bound resource keeps counting an instance until its process ends.
- Prevents: a lease forgotten after the work; an editor left running without a lease; a release forced by "the session ended".

| Case | Input | Expected |
|---|---|---|
| R12-a | Release by the owner with a free contract | One `release` with the given outcome |
| R12-b | Release by a session that is neither owner nor actor | Refused `not-holder`, nothing changes |
| R12-c | Release while the editor process runs on | `release` written, event `leftover` with the pid, signal `lease.leftover`; the instance still counts; the next grant is not blocked beyond that count |
| R12-d | Contract protection unreadable | Refused `contract-needs-lease` |
| R12-e | A second release of a released lease | `already-released`, no second event |

### R13. Notices and no preemption

- Decision: a higher priority never displaces a lease. `hold` (pause) and `yield` (stop and release) are notices recorded on the lease; they do not revoke it. A `yield` with no release for `yieldIgnoredMin` minutes (a manager setting) raises `lease.yield_ignored` and an escalation to the user. `user` and `fasttrack` leases take the machine and are exempt from reclaim and queue order.

| Case | Input | Expected |
|---|---|---|
| R13-a | A higher-priority request for a resource that a lease holds | Waits `resource-lock` or `capacity`; the lease is untouched |
| R13-b | `yield` sent, no release for 30 minutes (setting 30) | `lease.yield_ignored`; the lease stays |

### R14. Waiters, notifications and records

- Decision: a waiter subscribes to its request and is notified at `granted`, `revoked`, `denied`, `withdrawn`, `expired` and `released`; a request id that is not open in the manager cannot be waited on (`unknown-request`), and a wait cannot be created without one. A hold event is written only when the hold reason code changes; numbers in the detail are updated in place and cause no event and no notice. The queue and the lease table are the only state; events are history, and a decision reads the table, not the events.
- Prevents: waits that no event can end; the same hold repeated every round; one malformed history line stopping all grants.

| Case | Input | Expected |
|---|---|---|
| R14-a | A waiter on a request that was denied | Notified at once with the reason |
| R14-b | Wait on an unknown request id | Refused `unknown-request` |
| R14-c | Hold reason `capacity-disk` stays, free disk changes from 16 to 15 | No new event |
| R14-d | Hold reason changes from `capacity-disk` to `resource-lock` | One event |
| R14-e | The work-item mirror is unreachable; a request for a free resource | Granted; no read of the mirror |

### R15. Review values

- Decision: a grant review note keeps the grant kind, `state` (`pre-review` or `retrospective`), `decision` (`agree`, `disagree`, `replaced`) and the identity. Source values `delayMs` (request to grant), `usedMs` (first to last evidence, null when unknown) and `used` (boolean from `usedMs`) are stored with it. A missing decision is null with data quality `unknown`. The values are computed by the pure function `grantReviewNote` (`packages/contracts/src/grant-review.ts`): `usedMs` is `heartbeatAt` minus `startedAt` (the first and the newest heartbeat), one of them alone is 0 ms, and a value that cannot be read, or that came from times code substituted at the grant import, is null with quality `unknown`. The reader `writeGrantReviewNote` (`packages/core/resources/src/review-note.ts`) reads only the lease and always passes the source, which the lease row stores (`evidenceSource`): `substituted` for an imported held lease whose old record had no start or no heartbeat, `recorded` for a lease the resource manager granted; an unknown source (a lease from before data version 3) is read as `substituted`.

| Case | Input | Expected |
|---|---|---|
| R15-a | A review without a decision | Value null, data quality `unknown` |
| R15-b | A lease with no evidence | `used` false, `usedMs` null |

## 5. Decisions that need the owner's knowledge of the field

All are decided; the basis is recorded so that one can be reversed by name.

| Id | Decision | Basis | Reversible by |
|---|---|---|---|
| D1 | The resource manager owns request state (G1) | one fact, one record; a second store caused disagreement | structural |
| D2 | Capacity is a required property of a resource (G2) | the number of instances is a fact set when the resource is added; a default hides it | the resource file |
| D3 | Admission compares the declared need and read-only requests pass (R4) | blocking a request that uses nothing has no benefit | admission function and machine file |
| D4 | No decision reads text; attributes replace phrase rules (G4, R7) | a decision must be checkable by code | request schema |
| D5 | Invalid requests are refused at entry, not held (R1) | a held invalid request blocks others and cannot become valid | entry check |
| D6 | Evidence of use is the holder's heartbeat and the lease's own processes (R11) | other loads cannot say that this lease is used | evidence list |

## 6. Table changes (lease transitions, core-schema 5.5)

Rows of core-schema 5.5 that this design changes (core-schema 5.5 carries the same text):

| Existing row | Change |
|---|---|
| `requested` / grant, "first in order (priority + waiting-time correction)" | First in order among the requests that are not `non-reserving` on the resource (R2); no waiting-time correction; the checks of R3 to R7 apply |
| `granted` / not started, `startBy = now + 2 minutes` | `startBy = grantedAt + startWithinMin` of the resource; no deadline when `null` (R8) |
| `granted` / expiry, `now > expiresAt`, to `expired` and pid kill | Only for a lease that has an `expiresAt` (the time limit of a run-bound lease). A lease with an `eta` has no `expiresAt`: past its `eta` it can only be reclaimed (R11). `resources` kills no process; the kill of a process that a run started stays in `sessions`; a user-protected resource is not terminated |
| `granted` / return | Kept for run-bound leases (the run's outcome is the release outcome). A session grant ends with `release` (R12) |
| `requested` / withdraw | Kept |

Rows added:

| From | Event | Condition | To |
|---|---|---|---|
| `requested` | `amend` | R9 fields only; same id and position | `requested` |
| `granted` (not started) | `requeue` | the holder asks | `requested` (original position) |
| `requested` | `supersede` | same work item and session, new request id | `released` (`endReason=superseded`) |
| `granted` | `extend` | the owner raises `etaMin` | `granted` |
| `granted` | `hold` / `yield` notice | sent by a watcher or by hand | `granted` (notice recorded) |
| `granted` | `reclaim` | all conditions of R11 | `released` (`aborted`, `inactive`) |
| `granted` | `release` | R12 | `released` (outcome; `leftover` event) |
| `requested` | `deny` | invalid request (R1), unknown resource, approval wait over (R7) | `released` (`endReason=denied`) |

## 7. Problem map

Problem types reported against the grant system that exists today, generalized, and the rule that prevents each.

| Problem type | Rule |
|---|---|
| Request facts exist as `key=value` text in a message body and several parsers read it differently | G4, R1 |
| The same request lives in several stores and readers disagree whether it is open | G1, R14 |
| A request cannot be changed; a change means cancel and resend; a cancelled id is reused | R9 |
| A grant names another session, task or machine, or lacks identity; shortened identities collide | G8, R10 |
| A grant is given and nothing starts; the machine sits reserved and idle | R8 |
| A lease is held by a session that ended, or renewed on the holder's own claim | R11 |
| Reclaim hits a working holder: probe returned empty, headless session with a remote job, change application in progress | R5, R11 |
| Activity evidence is machine-wide load or a shared folder, not tied to the lease | R11, D6 |
| "Is the session alive" is answered by tab name, window or environment, in several ways | R11, R10 |
| A request that cannot run blocks runnable ones; an unreadable priority sorts highest; no reservation limit | R2 |
| The request state is split over two stores: the request is gone from the queue and the locks but stays active in a wait record, so a new request of the same work item is refused as conflicting while the resource is free | G1, G6, G9, R2-h |
| A resource is free and a request waits, but nothing is granted and no reason is given | G9, R2-f, R2-g |
| A disk guard blocks read-only requests and ignores the request's own need | R4 |
| The guard threshold and the real need disagree | R4, G2 |
| Nobody owns the decision to free disk; the alert starves | R4 (allow list, no deletion), R5 (signal after `unknownHoldMin`) |
| Machine capacity (memory, instance count) is unknown to admission | G2, R3, R4 |
| The state of a machine has no sleeping or unreachable value; a watch reads output that is frozen | R5, R11 |
| Monitors raise false alarms because they ignore meaning | R14 (events from transitions only) |
| A human permission or presence is read from free chat text | G4, R7 |
| A rule for one shared machine spreads to another; a grant is returned at any input | R7 (`user-lease` and `window` are properties of a resource) |
| "Session ended" read as "resource returned"; notices that nothing checks | R12, R13 |
| A close guard decides by command text or by a shortened identity | R10, G4 |
| An editor stays alive after release; the leftover owner notice is skipped | R12 |
| A read error becomes an empty answer; one bad line stops all grants | G7, R5, R14 |
| "Unknown" is handled differently in different modules | G5, R5 |
| One extra line cancels a whole round; two rounds at once; the guard never waits; a poison entry blocks everything | G7, R14 |
| Unbounded growth of history; every decision parses it in full | R14 (the table is the state) |
| The scheduler stalls on synchronous outside calls | G7 |
| Messages are sent with no acknowledgment | R14 (subscription) |
| A waiter waits on a closed request, or a resume fires before its condition | R14 |
| A wait is created with no request behind it | R14 |
| A ready mark stays after the grant was returned | R12, R14 |
| Hold reasons mix a code with changing numbers; duplicates are compared as strings | G4, R14 |
| "Cannot decide" holds go to a slow path with no deadline | R7 (bounded, no model) |
| Two roles take the same decision, or none | R7 (the approval record has one author) |
| A second request with the same name but another mode is answered "already held" | R9 |
| A free-text precondition becomes a whole-machine hold | G4, R3 (resource granularity) |
| Time-boxed overrides are hand-edited into a config file | G6, R7 |
| A merged fix is not what runs; runtime data inside the source tree | outside RG1; recorded for RG1c and the deployment units |

## 8. Import notes (unit RG1e)

This section is for the import of the existing system's data and sessions only. Nothing in sections 2 to 6 depends on it.

**Message mapping.** Existing sessions talk with tagged text lines; the entrance of RG1d accepts them during the migration and an adapter turns each into a typed call. The adapter is the only reader of that text; its output is validated as in R1 and anything it cannot convert is refused with a typed error.

| Existing tag | New call |
|---|---|
| `REQ` | `request` (the text fields become typed fields; `additional=1` is a second request of the same work item) |
| `GRANT` | a notice derived from the `grant` transition; the manager never grants by message |
| `DONE` | `release` (a following separate release with the same ids is `already-released`) |
| `HOLD`, `YIELD`, `NOTICE` | `hold` and `yield` notices, `notice` (R13) |
| `STATUS` | `heartbeat` with `phase`; an extension is `extend` |
| `REPLY`, `QUEUE` | the reply of R9 |
| `ACK`, `REGISTER` | event `ack`; registration of an actor (R10) |
| `POLICY` | not mapped (one `notice` at import) |
| ledger `deny`, `cancel` | `deny`, `withdraw` |

**What the public side takes (RG1e).** The adapter reads the old text and the old state; the repository never sees the old format. It hands over (1) the held grants and the queue as a `PortableGrantsV1` file for `kim import grants <file> [--dry-run]` (contract call `importGrants`): one entry per lease, entries of one request id are held or waiting together, the file order is the old queue order, a held grant counts as already started and as alive at the time of the import, a request id that exists here is left as it is, so a second run changes nothing; a waiting request keeps its place among requests of the same priority, and, when the rules (priority first, then request time) would order the waiting requests of a resource differently, every waiting id of that resource is listed as `orderDiffers`; (2) each later `REQ` as the typed call `kim grant request` (RG1d). The old `GRANT` line is the adapter's answer, written from `requestStatus` (event `granted`); the manager never answers by message. The eight-digit holder alias is resolved by the adapter to the full session id before the call, because the manager knows no session list.

**Key mapping.** The existing lease key is `[work item, request id, lock name]` for tuple leases and `name@holder` otherwise, and its holder is the last eight hex digits of the session id. The new lease keeps the full session id as owner; the eight-digit form is accepted as an alias on input only, and only when it identifies one session.

**Code mapping.** Existing hold codes map to the closed set of section 3: lock and job codes to `resource-lock`, blackout and shared-window codes to `window-closed`, memory and disk codes to `capacity-memory` and `capacity-disk`, revision codes to `workspace-behind`, prepare codes to `prepare-pending`, candidate-class (judgment) codes to `needs-approval`, unreadable-identity codes to a refusal at import; any code not listed is imported as `resource-lock` with the original code kept in the event text.

**Where the existing code and its instructions disagree** (for the import to avoid stale behavior): ended-owner reclaim is off in code but described as active; the resume inquiry is disabled in code; a reserving head blocks followers for at most 30 minutes in code; no code forbids a second editor on a workstation; the memory abort value does not gate grants; the "recent command input" close guard has no code; a `user` lease is not restricted to some machines in code; the request kinds in code are more than documented and `rev` is optional; the precheck header says unknown passes while the allocator holds; the automatic grant notice is plain text; some switches have no consumer.

## 9. Machine and editor-application observation (unit RG1c)

What the two resource plugins report. The grant module decides (R3 to R7, R11); a plugin only reads. A plugin stores no state that a decision reads (G1); the observation is a derived value that the module copies to `resource_defs` (`present`, `available`, `busyReason`).

### 9.1 What "available" means for a machine

- Decision: a machine is **available** when it is reachable and the user is not working on it. Nothing else.
  - Reachable: the plugin's reach check succeeds now. An unreachable machine is `present: false`, `available: false`, `busyReason: unreachable`.
  - Not worked on: only when the resource file asks for it with `presence.idleMin`. The user is working when the time since the last keyboard or mouse input is below `idleMin` minutes: `available: false`, `busyReason: user-active`. Without `presence` the plugin makes no claim about the user.
  - Free memory and free disk are reported as `free` and are **not** part of availability. Their thresholds are the registered `minimum` of the resource and decide admission (R4, D3); a threshold in the plugin would be a second owner (G1).
  - A user-held window, a `user-lease`, an `approval` and the allowed `window` ranges are typed records that the module reads (R7). The plugin does not read them.
- Unknown input (R5): the idle time of a machine whose `presence` is set cannot be read: the plugin throws, so the module holds the gated requests with `presence-unknown`; it never answers `available: true` for a read that failed. A free-memory or free-disk read that fails is reported as `null`; admission treats `null` as unknown only where R5 says the request depends on it.
- Prevents: a machine that sleeps or is off being granted; a grant on a PC the user is typing on; a threshold that differs between the plugin and the admission check; an unreadable presence read as "free".

Schema of `match` for plugin `machine` (strict; an unknown field is refused):

| Field | Type and range | Default | Source of truth |
|---|---|---|---|
| `reach` | `{kind: "local"}` or `{kind: "tcp", host: non-empty string, port: integer 1 to 65535, timeoutMs: integer 100 to 10000}` | `{kind: "local"}`; `timeoutMs` 2000 | the resource file |
| `disk` | path of a folder on the volume to measure | absent: `free.diskGiB` is `null` | the resource file |
| `presence` | `{idleMin: number, 0 or more}` | absent: no claim | the resource file |

The idle time is read by a small assembly. It is compiled once into the folder `%LOCALAPPDATA%/kimbiseo/cache` (a folder of the user, not the shared temp folder), named by the hash of its source (`idle-<hash>.dll`), and loaded only when its own hash equals the hash in the file next to it; a missing or different file is rebuilt and moved over the old one. Each first call compiles to its own `idle-<hash>.<pid>.dll` and moves it into place; a call that loses the race uses the winner's file. The query costs the start of PowerShell, not a compile. The hash detects damage and accidental replacement; a process of the same user that can write both files can run code anyway.

Rules: `presence` and `disk` need `reach: local` (the plugin reads the host it runs on; a remote machine reports `free` as `null` and no presence). A file that breaks a rule or the schema makes `observe` throw with the reason.

Observation (a pure function of the readings):

| Reach | Idle time | `present` | `available` | `busyReason` | `free` |
|---|---|---|---|---|---|
| up | no `presence` | true | true | none | memory and disk of the host (`null` if unread) |
| up | at least `idleMin` | true | true | none | as above |
| up | below `idleMin` | true | false | `user-active` | as above |
| up | unreadable, `presence` set | `observe` throws | | | |
| unreachable | not read | false | false | `unreachable` | `{null, null}` |

Transition table (the state is derived at every observation; the plugin stores none):

| From | To | When | By |
|---|---|---|---|
| any | up | the reach check succeeds | the observation |
| any | unreachable | the reach check fails or times out | the observation |
| available | not available (`user-active`) | idle time falls below `idleMin` | the user's input, seen at the next observation |
| not available (`user-active`) | available | idle time reaches `idleMin` | time, seen at the next observation |

Case rows (tests of the plugin; the grant rows stay the module's, R4 to R7):

| Case | Input | Expected |
|---|---|---|
| MA-a | local, no `presence` | present, available, `free` read |
| MA-b | tcp reach fails | `present: false`, `available: false`, `unreachable`, `free` null |
| MA-c | `presence.idleMin` 5, idle 2 min | not available, `user-active` |
| MA-d | `presence.idleMin` 5, idle 5 min | available |
| MA-e | `presence` set, idle unreadable | `observe` throws |
| MA-f | disk read fails | `free.diskGiB` null, the rest answered |
| MA-g | `presence` with a tcp reach, or an unknown field | `observe` throws |
| MA-h | the plugin has `bind` or `stop` | never: it starts and stops nothing |

### 9.2 Editor application

- Decision: plugin `app-editor` says whether an application is running and how recently each of its processes was busy. It starts, stops and signals nothing (no `bind`, no `stop`), also for a resource that is not `userProtected`. Its `match` is the process match of plugin `process` (`name`, `commandLine`; at least one). It sets no `available`: an application has no "in use" state of its own; a machine gate (`gatedBy`) carries that (R5, R7), and instance counting is capacity (R3).
- Reported: `present` and `pids` as the process plugin does, and `activity` for every matching process: `{pid, bornAt, lastAt}`.
  - `bornAt`: the process start time (ISO, UTC) from the operating system.
  - `lastAt`: the last time the plugin saw the CPU time of that process rise. The first time a process is seen, `lastAt` is the time of that observation (the safe side: it delays a reclaim and never causes one). A process whose CPU time cannot be read reports `lastAt: null` (R5: no reclaim). The plugin keeps the last CPU reading per `pid@bornAt` in memory only; a restart of the server starts the series again.
- Program name: on macOS and Linux the name is the program path (argv[0]): on macOS the `comm` column when the command line starts with it (the full path, spaces allowed), else the first word of the command line (Linux cuts `comm` at 15 characters; a Linux program path with spaces is not supported). Only the file name of that path is compared with the wanted name, so `vim .../UnrealEditor` and `gdb .../UnrealEditor` do not match.
- Process identity (review finding M-3 of RG1b-2): a lease's process record is `{pid, bornAt}`. An observed entry is the lease's process only when its pid **and** its `bornAt` equal the record's (within `START_TOLERANCE_MS` of contracts `proc.ts`). A recycled pid has a later `bornAt` and is not the lease's process. The plugin supplies `bornAt`; the comparison is a module step (9.3).
- Prevents: a lease kept alive by a new process that reuses a pid; a reclaim that kills an editor; a first observation after a restart that looks like silence.

| Case | Input | Expected |
|---|---|---|
| ME-a | one matching process | `present`, `pids`, one `activity` entry with `bornAt` and `lastAt` |
| ME-b | none matching | `present: false`, no activity |
| ME-c | CPU time rises between two observations | `lastAt` moves to the second observation time |
| ME-d | CPU time unchanged | `lastAt` stays |
| ME-e | CPU time unreadable | `lastAt` null |
| ME-f | same pid, later `bornAt` (recycled) | a new series: `lastAt` is the new observation time, not the old process's |
| ME-g | the plugin has `bind` or `stop` | never |

### 9.3 The module step (M-3)

`tryReclaim` counts an `activity` entry as evidence of a lease only when its pid is in the lease's process record and its `bornAt` is within `START_TOLERANCE_MS` of the recorded `bornAt`. An entry with no `bornAt` (a plugin that cannot say) is taken as the same process: that only delays a reclaim and never causes one. The contract field `bornAt` on an activity entry is optional.

### 9.4 Checks beside the rounds

- Decision: a dispatcher round never waits for a check of a resource. (Not covered here, and still made inside a round: the start check of a new run and the status of runs on a linked machine.) A server checks its resources beside the rounds (`packages/core/resources/src/probe.ts`): a round starts the checks that are due and decides from the last results. A result carries the time its check **started**, because what happened after that moment is not in it. What a result that is too old means is said by the rule that reads it, in the table below.
- One command without a server makes each check where it needs it and waits for it. Its results have the age 0, and the same table applies.
- When a check ends that a decision was waiting for, the server starts a round, so a quiet server does not wait for its next idle round. A resource that answered "not available" is asked again by the idle rounds of a quiet server (every 30 s), as before.

| Rule | Result it may use | Too old | Failed |
|---|---|---|---|
| Grant, the last answer holds a fact that a grant rests on (`available`, `windowOpen`, `prepare`, `workspace`, `free`: a machine) | an answer of at most 30 s; a failure until a later check ends | an old "not available" goes on holding (`busy`); an old "available" holds with `resource-lock`, cause `not-checked`, until the next result. No other fact of an old answer counts (a closed window, a pending prepare step, a revision, free memory) | granted (R5, advisory) |
| Grant, the last answer holds none (an application: only its presence) | any age | does not age; before the first answer it waits with `not-checked` | granted |
| Gate (`gatedBy`, user presence) | as for the resource itself | as for the resource itself | `presence-unknown` |
| Reclaim of an overdue lease (R11) | at most 60 s, started after the grant and after the lease's processes; the lease is judged at the start of the check. The warning before it uses the same result and is judged at the time of the coming reclaim | `unknown`: nothing ends | `unknown` |
| Reclaim by command | started after the command; the command waits for it outside the serial slot, at most 15 s | `unknown` | `unknown` |
| Release (R12) | at most 60 s, started after the grant and after the lease's processes; the release never waits | every recorded process counts as left over | the same, also for a machine that cannot be reached |
| Close of a leftover | at most 60 s, started after the end of the lease | stays open | stays open, also for a machine that cannot be reached |
| Close of a directive | at most 60 s, started after the directive | stays open; an overdue one is escalated 60 s later than its `ackBy` | stays open; an overdue one is escalated |
| Display (`observedAt`, `present`) | any age, with its time | shown with its time | the last answer stays |

- A session or a person that asks for a machine whose last check is too old waits for a new one, at most 5 s and outside the serial slot. A round never waits: before it makes a run it asks `uncheckedFor`, and while a machine of the start set has no recent result it passes the task over with the reason `resource-check` (no run, no reservation, no busy pause). The end of the check starts the next round. A check that takes longer than 30 s can grant nothing. A check that needs nothing from outside the process (a local machine without `presence` and `disk`) has its result in the same pass; with `disk` that is likely and not promised.
- Pauses: 10 s from the start of one check to the next. What fails or does not answer is asked again 10, 20, 40 and then 60 s after the end of the check. A command of a session or a person does not wait for the pause, except while an earlier call of the same question still hangs. A resource that nobody holds, wants or watches for 2 minutes is no longer checked.
- A server never asks the same question twice at a time while its check runs. (Commands without a server each make their own check.) A check has a limit of 60 s; after it the check has failed, and the question is asked again after the pause, also when the plugin's call has still not returned. A call cannot be stopped from outside, and waiting for one that never returns would leave the resource unread until the next start of the server. So a plugin ends its own readings: the shipped ones do. When a definition changes, the check of the new one does not wait for that of the old one. The resources of one application plugin (`editor`, `process`) share one process list. A caller that comes while a reading is on its way shares the next one, never the one that began before its question; so a result can be two lists old (at most 40 s), which every rule for processes allows. The readings of a machine (connection, idle time) are not shared: they rest on the 30 s limit, and are made at once, each with its own limit (connection at most 10 s, free disk 5 s, idle time 12 s). An answer that ages must come within half of its 30 s: then the next one is there before the last one is too old, and a request for several machines finds all their answers usable at the same time, whatever the order of the checks. A disk that does not answer in time counts as not read, and an editor log (at most 5 s) as unreadable; each file has one call at a time.
- A result answers only the question it was made for: the resource definition, and for a lease also its grant and its process record. The check is asked for before the transaction, and its result is read inside the transaction that acts on it, for the rows as they are there. When one of them changed meanwhile, there is no result. The question is told by its content: a definition that is changed and changed back asks the same question again, so a result of it that is young enough still answers it. A missing check is given as the reason of a hold only when nothing that is known stops any resource of the request. The age is judged once, when the transaction reads the result: the limits are a judgement of how fast the outside world changes, not deadlines, and a transaction waits for nothing outside the database.
- The check of a resource lists every process that matches its definition, whoever registered it. So for a release the record may change after the check: a registered process that started before the check and is not in its list was gone. One that started after the check, or whose start cannot be read, counts as still there. A plugin that never lists processes (`machine`) says nothing about them: after a check that reached it, no leftover is recorded or kept, because nothing could ever clear it.
- A leftover is judged by the definition that its lease was released under, also when the definition is edited later (its `match` or its plugin): the first edit stores the old definition with the leftover. When the plugin of that definition is no longer loaded, nothing can show that the process is gone, and the leftover stays open. The health signal `resources.lease_leftover` then names the resource, the missing plugin and the time since when; loading that plugin again is the way out.
- "Started after" is strict: in the millisecond of the event itself the order is not known, and the check does not count. A check that is made and awaited where it is needed (one command without a server) began after the question, so there the same millisecond counts, as before. A directive for an expired lease carries the start of the sweep that ended it. The right to the resource had ended before that, so a check that began after it shows the resource without its holder.
- Prevents: a silent machine or a slow process list that holds up every task start; a lease ended, or a leftover cleared, from a reading that is older than the fact it is used for.
