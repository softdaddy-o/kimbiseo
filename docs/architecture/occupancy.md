# Occupancy: one state model for sessions, resources and what they hold (#2000)

Status: design proposal for the owner (task #2000, thread entry 15420, 2026-12-13). Nothing here is built. It uses the method of `workflow-config.md` (README principle P1): every situation is a property with a normalized value, and every change is an explicit transition that code can decide. Revised after an independent review against the code and the related designs. Input: the case inventory of kim-web, 40 cases (`reports/2000-occupancy/cases.md`, as of origin/main 1429b08). Case ids (A1 to D12) are used below.

## Executive Summary

- Goal: replace today's five occupancy mechanisms, each with its own clock and its own idea of "alive", by **one occupancy model** with the same phases, the same liveness rule, the same end classes and one table of what ends with what. A person must be able to read "who holds what, since when, alive or not, who can end it" from one place.
- Cause found by the inventory: every incident of 2026-12-12 and 2026-12-13 sits at a **seam** between two mechanisms (the claim ends while the grant lives, the dispatcher and a coordinator both act on a new task, a judgment extends without end, a release by a non-holder cannot be said). No incident was a bug inside one machine.
- Change, in the order the owner gets value:
  1. **Observe first.** A derived read model `occupancyOf` (no new store) and one trace record for every refused or no-op transition (`Attempt`, in the existing trace store). A stuck case shows in a report before a person finds it (section 10).
  2. **One identity form and one "alive" clock.** A `sighting` fact per principal (new table in `sessions`); liveness of a claim, of a grant held by a session and of a wait is a pure function of stored facts and `now` (section 3).
  3. **Seams closed by data.** `boundTo` on a grant (which claim or run it was taken for), an end-propagation table, a named authority table, and a `touchSeq` fact on the task that replaces the retake checks (sections 4, 5, 8, 9).
  4. **The default is data** (`OccupancyDefinition`), changeable and extensible like the task workflow (section 11).
- Scope: `contracts` (view, pure functions, definition schema), `sessions` (sighting, claim liveness), `resources` (grant binding, orphan rules), `ledger` (`touchSeq`, executor at import, wait bounds), `dispatcher` (propagation, import race), `reports`/CLI/web (read model, stuck list, notices). Nothing is built in this unit.
- Honest limit: the definition **narrows, routes and sets numbers**. Who may fire a transition, what a decider computes and the invariants stay code (as in `workflow-config.md` section 7). A new kind of liveness evidence is a code change.
- Risk: more states to learn. Mitigation: one table per machine, one vocabulary for all of them (sections 2 and 7), and a coverage table that maps all 40 cases (section 13).

## Non-Obvious Decisions

1. **Liveness is derived, not stored.** There is no stored `suspect` or `silent` state. A pure function `livenessOf(occupancy, sighting, now, policy)` answers `alive`, `suspect`, `dead`, `unknown` or `exempt` from facts that are already stored. A decision made at time `t` therefore does not depend on which writer ran first (case A4: a submit on an expired but not yet marked claim used to succeed). Any writer that finds `dead` writes the lapse in its own transaction, so the stored state converges.
2. **The clock of a session is one fact, `sighting`.** The claim of a session and the grant of a session no longer have two clocks. A call by the principal renews the one fact (the existing 30 s throttle); the occupancies that name the principal read it. The claim row's own heartbeat is read once, by the migration that seeds the sighting row of every live claim (section 3.1, SG0), and is not read by any rule afterwards.
3. **Identity is one canonical string everywhere.** `user`, `session:<guid>`, `declared:<guid>`, `coordinator:<guid>`, `worker:<runId>`, lower case. (`owner` and `person:<name>` are worker ids of a delegation, not principals; a lease held for the owner keeps its holder key `owner`.) A grant stores the holder in this form. The bare guid is derived. String surgery between `declared:<guid>` and `<guid>` ends (D10). `session:<guid>` and `declared:<guid>` of one guid are **one occupant at two proof levels** (an upgrade by a credential keeps its leases and claims; the proof decides only authority acts, section 9). This amends `caller-identity.md`, which treats them as different principals.
4. **Nothing is impersonated.** The way to release a grant of another session is a named transition with an actor class and a recorded reason. The `--session` argument stays only as the declaration of the caller's own id and is refused as `session-mismatch` when it names anyone else (D3, D4).
5. **A grant and a claim are different occupancies but they are joined by a stored `boundTo` reference** on the grant (the claim run or worker run it was taken for), and an end-propagation table says what happens to a bound grant when the parent ends. Today's rule "lapse and force release release nothing" becomes one row of that table, no longer the absence of a rule.
6. **"Nothing changed since the lapse" is a stored fact.** `tasks.touchSeq` is raised by every write to a task row or to what the task depends on (spec, milestone, executor, transitions); the ledger transition that ends a lapsed claim records the value after it (`touchSeqAfter`). The recovery transition `resume` has the guard `task-untouched`. This replaces the retake of X4r, which had to prove the same thing with a scatter of checks and still had four holes (A3).
7. **Every wait and every lease has a finite hard bound, and a bound ends in a stuck item with a named owner of the act, not in silence.** An expiry that could destroy work (an editor lease used by a live session) becomes an act item for the owner; an expiry that destroys nothing (a task claim of a silent session) is automatic (C1, D2, A15).
8. **Refusals are events.** Every refused or no-op transition writes an `Attempt` (a typed record of the existing trace store) with reason, actor and object. The refusal reason is a code and carries its remedy as data (command and actor class), so a surface never builds the hint from text (D3, seam 6).
9. **The default is generated, the definition is data.** As for tasks, the built-in occupancy definition is generated from the transition tables in code and an equality test keeps them equal. An installation changes numbers, propagation rows, watch rows and manual routes by a definition file; it does not change the deciders.
10. **Fail open on unreadable evidence.** `unknown` liveness never ends an occupancy. It raises a stuck item. Only `dead` ends one (resources R5, extended to all occupancies).

## 0. What the inventory shows

| Finding | Cases | What the design does about it |
|---|---|---|
| Five mechanisms (claim, worker run, wait, grant, workspace lease), five clocks, no join | all | one occupancy model and one view (section 2); one liveness function (section 3.3); one `boundTo` join (sections 5 and 8) |
| "Alive" means a different thing per kind: a call, a heartbeat, a process, never | A2, A5, A15, D2 | liveness evidence is a closed set with one policy row per occupancy kind (section 3.3) |
| A lapse is decided by the next refresh, not by the clock | A4 | liveness is derived from time; the writer order does not decide (non-obvious decision 1) |
| The end of one occupancy leaves another alive with nobody noticing | D5, B5, A13, A14 | end-propagation table (section 8) |
| A dispatcher and a coordinator act on the same new task | A8, A9 | executor is part of the import event (section 4.5) |
| A wait with no end | C1 | wait bounds (section 6) |
| A release by a non-holder cannot be expressed | D3, D4, A6 | authority table (section 9) |
| A recovery rule is a scatter of checks | A3, A17 | `touchSeq`, `task-untouched`, refused claims leave no occupancy (section 4) |
| Refusals are not recorded; no list of claims by state | seam 8 | `Attempt` and `stuckOf` (section 10) |

## 1. Method, vocabulary and the owner of every fact

Same method as `workflow-config.md`:

- A **state** is a stored property with a normalized value from a closed set.
- A **transition** is `(id, event, from, to, actor classes, guards, effects)`. Guards and effects are a closed vocabulary with typed arguments. The class table of `workflow-config.md` 1.1 is reused (owner, which accepts a coordinator as `isOwnerActor` does today; coordinator; dispatcher; judgment; any-session; tracker; assignee; reviewer). **Three classes are added to that table:** `occupant` (the principal stored as the holder of this occupancy), `owner-strict` (a `user` principal only; used where a coordinator must not act) and `system` (a module's own rule, including every time-driven row). A row that says "owner" below means the existing class; a row that says "owner-strict" excludes the coordinator.
- A **decider** stays code. The definition says where an event may start, where it lands and who may fire it; it does not compute.
- A **timer** is not an actor. A time-driven change is a transition whose trigger is `clock`; its actor is `system`. It is decided by the pure function at the next write or refresh and written once by the module that owns the row.

### 1.1 Facts and their owners (one source of truth)

| Fact | Owner (the only place that stores it) | Derived (never stored apart) |
|---|---|---|
| Who the caller is, how strongly proven | `host` principal (`caller-identity.md`): kind, id, credential | `proof` = `proven` (credential), `declared`, `system` |
| Sighting of a principal: `lastSeenAt`, `awayUntil`, `endedAt` | `sessions`, table `sighting` (new) | liveness of every occupancy that names the principal |
| Task status, executor, `rev`, `touchSeq` (new), and `touchSeqAfter` on each transition row (new) | `ledger`, `tasks`, `transitions` | task category, "ready for a claim" |
| A claim (run of kind `external`): holder, lease time, start, end, end reason, `holderEpoch` (new), `resumedFrom` (new) | `sessions`, `runs`; the task side is the V-table in `ledger` | claim phase and liveness |
| A worker run (kind `work`, `judgment`): process identity, status | `sessions`, `runs` | run phase and liveness |
| A grant (lease): holder, state, `expiresAt`, `etaMin`, `boundTo` (new; replaces `runId` and `taskId`), end reason | `resources`, `leases` | grant phase and liveness |
| Resource definition and observation (`present`, `available`) | `resources`, `resource_defs` | resource acceptance (section 7) |
| A wait and a hold | `ledger`, `waits`, `tasks.heldAt` | task attention |
| `ackedAt` of an ended run or lease row (10.3), and the `due` of a delegation (moved by DG3; the dispatcher still never acts on it, so `dual-execution.md` 13.2 "never acted on" holds) | `sessions` run row, `resources` lease row | notices |
| An attempt (refused or no-op) | the `trace` store: a typed event of the module that decided it (no new table) | the list `kim attempts` (a trace query) |
| The occupancy view and the stuck list | nobody | computed by `occupancyOf`, `stuckOf` (contracts, pure) |

Rule: a module that needs a fact it does not own reads it through the owner's query inside its decision input (as the dispatcher does today). Copying a fact into a second row is refused in review.

## 2. The model: what an occupancy is, in properties

An **occupancy** is the right of an **occupant** over an **object** for a time. The stores stay where they are (claim and run rows in `sessions`, leases in `resources`, waits in `ledger`). `occupancyOf` reads them into one view of normalized properties:

```ts
OccupancyView = {
  id: string,                  // '<kind>:<store id>'
  kind: 'claim' | 'delegation' | 'run' | 'grant' | 'wait',
  object: { kind: 'task' | 'resource', id: string, mode?: 'read' | 'write' | 'exclusive' },
  occupant: { principal: string | null, proof: 'proven' | 'declared' | 'system' | 'none', epoch: number | null },
  phase: 'requested' | 'held' | 'ended',
  since: string,               // ISO UTC
  liveness: { value: 'alive' | 'suspect' | 'dead' | 'unknown' | 'exempt',
              evidence: 'sighting' | 'heartbeat' | 'process' | 'link' | 'due' | 'none',
              lastEvidenceAt: string | null, suspectAt: string | null, deadAt: string | null },
  boundTo: string | null,      // the occupancy this one was taken for (sections 5 and 8)
  end: null | { class: EndClass, reason: string, at: string, by: string },
  flags: Array<'overdue' | 'overrun' | 'orphaned' | 'resumable' | 'unclaimed'>,
}
EndClass = 'done' | 'given-up' | 'refused' | 'timed-out' | 'taken' | 'lost'
```

- `phase` has three values. `requested` is "not yet effective" (a queued grant, a run being reserved or launched). `held` is effective. `ended` is terminal for that row. A row never leaves `ended`; recovery is a new row that names the old one (`resumedFrom`, section 4.2 CL6).
- `EndClass` says how the occupancy ended, in six words that every surface can render and every rule can read. The detailed reason stays as a code next to it. The outcome of the work (`result`, `fail`, `invalid`, `policy`, `conflict`) is not an end class: it is what the occupant produced, and it is stored where it is today.
  - `done`: finished as designed (result submitted, lease returned, wait met).
  - `given-up`: the occupant let go (unclaim, handback, withdraw, supersede).
  - `refused`: never became held (denied, a refused claim). **A `refused` row is not an occupancy.** No rule that asks "who held it last" counts it (A17).
  - `timed-out`: a clock ended it (lapse, expiry, not started by `startBy`).
  - `taken`: an authority ended it (force release, revoke, reclaim, cancel by a hold).
  - `lost`: evidence says the occupant is gone (process vanished, holder ended).
- `flags` are derived, never stored: `overdue` (a delegation past its due), `overrun` (a grant past its `etaMin`), `orphaned` (a bound grant whose parent has ended), `resumable` (a lapsed claim that still passes `task-untouched` and the window), `unclaimed` (a lease labelled with a task for which its holder has no claim).

### 2.1 How today's store values map

| Store | Value | Phase, end class |
|---|---|---|
| `runs` kind `external` (claim) | `running` | held |
| | `ended`, outcome `result`, `fail`, `invalid`, `policy` or `conflict` | ended, `done` |
| | `ended`, outcome `next`, `wait` or `ask` (handback, `--wait-for`) | ended, `given-up` |
| | `lost` (lease lapse) | ended, `timed-out` |
| | `cancelled` by owner or hold | ended, `taken` |
| | `cancelled` with reason `v4-rejected:*` or `not-ready:*` | ended, `refused` (changed: today it stays the caller's last run) |
| `runs` kind `work`, `judgment` | `reserved`, `launching` | requested |
| | `running`, `unknown` | held (`unknown` has liveness `unknown`) |
| | `ended`, outcome as for a claim (`next`, `wait`, `ask`: `given-up`; the others: `done`) | ended |
| | `lost` | ended, `lost` |
| | `cancelled` with reason `workspace-busy` or `v4-rejected:*` | ended, `refused` |
| | `cancelled` otherwise | ended, `taken` |
| `leases` | `requested` | requested |
| | `granted` | held |
| | `released` with `endReason` `returned` | ended, `done` |
| | `released` with `withdrawn`, `superseded` | ended, `given-up` |
| | `released` with `denied` | ended, `refused` |
| | `released` with `inactive` (R11 reclaim) | ended, `taken` |
| | `released` with `holder-gone` (LG6, new) | ended, `lost` |
| | `released` with `bound-ended` (LG8, new) | ended, `done` |
| | `expired` | ended, `timed-out` |
| | `revoked` with `not-started` | ended, `timed-out` |
| | `revoked` with `authority` (LG5, new) | ended, `taken` |
| `waits` | open | held (`kind` `wait`, occupant none, liveness `exempt`; the bound is `until` and `escalateAfter`) |
| | resolved (`met`, `cancelled`, `expired`) | ended (`done`, `given-up`, `timed-out`) |

## 3. Sighting: who the occupant is, and whether it is there

### 3.1 Data

A new `sessions` table `sighting`. One row per principal and epoch. (The word `presence` is not used: `resources` already uses it for the user at a machine.)

| Field | Type | Range |
|---|---|---|
| `principal` | text | the family key: `session:<guid>` (a `session:` and a `declared:` principal of one guid share this row), `coordinator:<guid>`; lower case. A `worker:<runId>` principal has no row (a worker run is supervised by its process). `user` and `owner` have no row |
| `epoch` | integer | 1 and up; raised when an ended principal appears again |
| `proof` | text | the strongest proof of any call in the epoch: `proven` (credential) or `declared` |
| `firstSeenAt`, `lastSeenAt` | ISO UTC | `lastSeenAt` is written at most once per 30 s per principal (the existing throttle) |
| `awayUntil`, `awayReason` | ISO UTC, text | null unless the principal declared an absence; `awayUntil` at most `now + awayMaxSec` at declaration |
| `endedAt`, `endReason` | ISO UTC, text | `bye`, `revoked`, `ended-by-authority`, `gone`; null while live |

**SG0, the seed (once, at the landing that adds the table).** For every live claim run, a row is written for its `claimedBy` guid with `epoch` 1 and `lastSeenAt` = the newest `heartbeatAt` of that principal's live claims. The seed also writes a row for every external holder of a live lease (`lastSeenAt` = the lease `heartbeatAt`, else `grantedAt`), and sets `holderEpoch` 1 on every existing run and on every lease whose holder has a sighting row (null for the owner, worker and run holders), so no holder reads `unknown` after the deploy. After the seed no rule reads `runs.heartbeatAt` for a claim. A claim whose principal has no row (a row lost) reads liveness `unknown`, never `dead` (section 3.3), and is a stuck item.

### 3.2 States and transitions

Stored states: `live`, `away`, `ended`. Silence is not a state: it is `liveness` computed for each occupancy against its own time limit (3.3).

```mermaid
stateDiagram-v2
    [*] --> live: SG1 first call
    live --> live: SG2 call (throttled)
    live --> away: SG3 declare-away
    away --> live: SG2a any call
    live --> ended: SG4 bye / SG5 authority / SG6 revoked / SG7 gone
    away --> ended: SG4 / SG5 / SG6 / SG7
    ended --> live: SG8 reappear (epoch + 1)
    live --> live: SG9 server start
```

| # | Event | From | To | Actor | Guards | Effects |
|---|---|---|---|---|---|---|
| SG1 | `seen` | none | `live`, epoch 1 | system (server, on an authenticated call) | principal kind is `session`, `declared` or `coordinator` | row written |
| SG2 | `seen` | `live` | `live` | system | `now - lastSeenAt` at least 30 s | `lastSeenAt = now`. Below 30 s: no write, no attempt |
| SG2a | `seen` | `away` | `live` | system | any call by the principal | `awayUntil = null` |
| SG3 | `declare-away` | `live` (a declaration is itself a call, so SG2a runs first when the row was `away`) | `away` | occupant | `awayUntil` at most `now + awayMaxSec` (else refused `away-too-long`, remedy: a shorter time) | `awayUntil`, `awayReason` stored |
| SG4 | `bye` | `live`, `away` | `ended` (`bye`) | occupant | none | propagation `holder-ended` (section 8) |
| SG5 | `end-session` | `live`, `away` | `ended` (`ended-by-authority`) | owner, coordinator | reason given | propagation `holder-ended`; the occupant is told at its next call |
| SG6 | `revoke-credential` | `live`, `away` | `ended` (`revoked`) | system (host, when a credential is revoked) | credential of this principal | propagation `holder-ended` |
| SG7 | `gone` | `live`, `away` | `ended` (`gone`) | clock | `now` greater than `max(lastSeenAt, awayUntil) + sightingGoneSec` | written once by the `sessions` refresh |
| SG8 | `seen` | `ended` | `live`, epoch + 1 | system | the same principal calls again (for a credential principal: with a live credential) | new epoch. Occupancies of the old epoch stay ended; they are never revived by the new epoch |
| SG9 | `server-start` | `live` | `live` | system | the host starts, before `sessions` serves any call | `lastSeenAt = max(lastSeenAt, startedAt)` (downtime is not silence). `away` and `ended` are unchanged. **This is the one stored event that moves a deadline later without a call.** Between two restarts liveness is monotone in `now`. A claim already `dead` by time but not yet written is credited too: a session is not punished for the server's downtime |

SG9 replaces X9 of `dual-execution.md` and gives the same protection to every occupancy that reads sighting, not only to claims.

### 3.3 Liveness: one function, one policy table

```text
livenessOf(facts, sighting, supervision, now, policy) -> { value, suspectAt, deadAt }

facts = { kind, holderKind, holder: { principal, epoch }, since, ttlSec | null,
          boundTtlSec | null,        // the lease time of the bound claim, for a grant
          lastHeartbeatAt | null }   // read only for evidence `heartbeat`
evidence = policy.evidence[facts.kind, facts.holderKind]
ttl      = facts.ttlSec ?? policy.ttlSec[facts.kind]
           (a grant bound to a claim: max(holderTtlSec, boundTtlSec), so the grant of a long claim does not die first)
grace    = policy.graceSec[facts.kind]
sighting evidence (sighting = the row of (principal family, holder.epoch)):
    row missing:                          unknown            (fail open; a stuck item)
    row ended:                            dead at row.endedAt
    otherwise holdUntil = max(row.lastSeenAt + ttl, row.awayUntil)
heartbeat evidence:   holdUntil = facts.lastHeartbeatAt + ttl
process evidence:     the run's supervision result (sessions); unreadable -> unknown
link evidence:        last reachable status + ttl; unreachable -> unknown, never dead by the clock
due, none:            exempt (a `due` is a deadline of the occupancy, not liveness)
suspectAt = holdUntil;  deadAt = holdUntil + grace
value = alive if now <= suspectAt; suspect if now <= deadAt; dead otherwise; unknown if the evidence cannot be read
```

The function is pure and lives in `contracts`. `sessions`, `resources`, `reports` and the CLI call the same code. **A decision uses the value at its own time `t`**; the stored state follows when a writer finds `dead` (section 4.2 CL5, section 5 LG6). Only a **writer** (a claim, a submit, a resume, a round) completes a lapse; a read (report, CLI listing) computes the value and writes nothing.

Default policy (every number is a policy key; the definition may change it within its range. The dedup windows of 10.1 and 10.4 and the notice window of 10.3 are fixed constants of the code, 1 hour, 6 hours and 24 hours):

| Occupancy | Evidence | `ttlSec` | `graceSec` | `dead` leads to |
|---|---|---|---|---|
| claim, worker `session` | sighting of `claimedBy` | the claim's own lease (default 3600, 300 to 86400) | `claimGraceSec` 1800 (0 to 86400) | CL5 `lapse` |
| delegation (`person`, `owner`) | due | none | none | liveness `exempt`; no death; flag `overdue`, then a stuck item for the owner (4.3) |
| run, local | process | the run's supervision (unchanged) | 0 | the existing rows (S-rows, `lost`) |
| run, linked machine | link | unchanged | unchanged | never by the clock (`unknown`); the owner releases (`machine-transport.md` 5.2) |
| grant, holder external | the sighting of the holder (`session:`, `declared:`, `coordinator:`); for `worker:` the run; `owner` is `exempt` (5.1) | `holderTtlSec` 7200 (600 to 86400); for a grant bound to a claim, not less than that claim's lease | `holderGraceSec` 3600 (0 to 86400) | LG6 `reclaim-dead-holder` |
| grant, holder run | the run | the run | 0 | the existing WL6 |
| wait | due | none (liveness `exempt`) | none | the existing V12 and V13 rows, on `until` and `escalateAfter` |

Evidence `heartbeat` has no row above: a lease heartbeat is a call and renews the sighting; it also feeds the R11 "evidence of use" and the `jobOpen` and `phase` fields, which are unchanged.

**Change from today.** X7 lapses a claim at the end of its lease; here it lapses at the end of the lease plus `claimGraceSec`, so another session waits up to 30 minutes longer to take over a silent claim. In exchange a call in that window revives the claim. `claimGraceSec` 0 keeps today's timing.

`away`: a session that knows it will be silent (a night render, a user's meeting) says so with `kim away --for 8h --reason ...`. It is a statement with a hard limit (`awayMaxSec` 43200); it moves `holdUntil` and nothing else. Nothing else may extend a deadline except a call by the occupant.

### 3.4 Failure and recovery

| Situation | What happens | Who recovers, with what |
|---|---|---|
| The session dies (no more calls) | Its occupancies read `suspect` after their ttl and `dead` after the grace; CL5 and LG6 end them. Sighting reaches SG7 after `sightingGoneSec` (172800) | nothing needed; the owner sees the stuck list (section 10) while a protected grant stays |
| The session is silent but alive (night, long local run) | Same clock. At `suspect` the next call by the principal revives it (liveness is derived; no write needed). After `dead` the claim is `ended` `timed-out`; the session is told at its next call (notice) and may `resume` (CL6) | the session: `kim claim <id> --resume` |
| The caller's principal differs from the holder (shell without `KIM_SESSION_ID`) | The call does not renew. An `Attempt` `noop` `principal-mismatch` is recorded once per hour per pair; the CLI prints "this call runs as user; the claim belongs to declared:..." | the session sets its id |
| The server restarts | SG9 for every live row; claims and grants that read sighting keep their time; waits are unaffected; the first round re-observes resources | none |
| The credential is revoked | SG6; propagation `holder-ended` | the owner issues a new credential; the new principal does not inherit |
| The same guid appears again after `bye` | SG8 new epoch; old rows stay ended | the new epoch claims again |

## 4. Executions: the task claim, the delegation, the worker run

### 4.1 Claim: states

A claim is the `external` run of a task. Stored states are the existing run states (`running`, `ended`, `lost`, `cancelled`). New stored facts on the run row: `resumedFrom` (the lapsed run id) and `holderEpoch`. The task's `touchSeq` after a lapse is **not** copied onto the run: it is read from the ledger transition that applied the lapse (`touchSeqAfter`). A claim has phase `held` or `ended`; liveness is derived (3.3).

```mermaid
stateDiagram-v2
    [*] --> held: CL1 claim, V4 task running
    held --> ended_done: CL3 submit result or fail
    held --> ended_given_up: CL4 unclaim, handback, submit next
    held --> ended_timed_out: CL5 lapse (liveness dead)
    held --> ended_taken: CL7 force-release / CL8 task hold or close
    [*] --> held: CL6 resume, a new row that names the lapsed one
    [*] --> ended_refused: CL1 refused after the row was opened
    state "ended: done" as ended_done
    state "ended: given-up" as ended_given_up
    state "ended: timed-out (resumable while the task is untouched)" as ended_timed_out
    state "ended: taken" as ended_taken
    state "ended: refused (not an occupancy)" as ended_refused
```

Task side: a task in category `running` has exactly one claim or run in phase `held` (invariant O-I1, section 8.1). V4, V5, V6, V7, V8, V10 are the existing task transitions each row below sends.

### 4.2 Claim: transitions

| # | Event | From | To | Actor | Guards | Effects |
|---|---|---|---|---|---|---|
| CL1 | `claim` | none | `held` | occupant, class session (`session:` or `declared:`; not `user`, `coordinator`, `unknown`) | principal has a worker id; the task is in status `ready`; effective executor is `external`; no live occupancy of the task (`task-has-live-run`); not self-review (A16); `rev` matches | run opened with `leaseTtlSec` (default 3600), V4 sends the task to `running`, the evidence names the run and the holder, sighting seen, and, when the project entry names a workspace resource, a workspace grant bound to the claim is requested (section 5, LG1) |
| CL1x | `claim` refused | none | `ended` (`refused`) | system | a check failed after the run row was opened (a race with V4) | the row is `ended`/`refused`; it is no occupancy; the answer carries the reason and remedy (section 10.2) |
| CL2 | `renew` | `held` | `held` | occupant | derived from sighting (3.2 SG2) | no claim write. A call under another principal records a `noop` attempt |
| CL3 | `submit` (result, fail) | `held` | `ended` (`done`) | occupant | caller is `claimedBy` (`not-claimer`); liveness is not `dead` (else `claim-lapsed`, remedy: `resume` if `resumable`); a review step has `--verdict`, a work step has none | artifact registered; V5, V6 or V7r/V7c (result), or V11 (fail); propagation `claim-done` |
| CL4 | `unclaim`, `handback`, `submit --next` | `held` | `ended` (`given-up`) | occupant | as CL3 | V7 (ready, `nextStep` = note) or V8 (wait); propagation `claim-given-up` |
| CL5 | `lapse` | `held` | `ended` (`timed-out`) | system (clock), written by a writer that finds liveness `dead` | liveness `dead` (3.3) | two steps, as today: `sessions` marks the run `lost`, then the dispatcher applies `run-end:lost` (V10: task `ready`; the transition records `touchSeqAfter`); flag `resumable`; the holder is told at its next call (notice); propagation `claim-lapsed`. **Every decider that finds `dead` (CL1, CL3, CL6, LG4) first completes both steps and reads the task again**, as X2 step (1) does, so the window of a `lost` run whose apply has not run (A4) never shows a stale `running` task. The reconcile row `vanished` stays as the repair |
| CL6 | `resume` | `ended` (`timed-out`) | `held` (new row, `resumedFrom`) | occupant (the same principal; proof not weaker than at the claim) | the task's `touchSeq` equals the `touchSeqAfter` of the transition that applied the lapse (`task-untouched`); the task is `ready`; `now` within `resumeWindowSec` of the lapse (default 86400); not self-review; the same worker and lease time as the lapsed claim | as CL1 (V4); grants bound to the lapsed row are re-bound to the new row (LG3, section 5.2); the refusal when a guard fails names the failed guard and its remedy |
| CL7 | `force-release` | `held` | `ended` (`taken`) | owner, coordinator | reason given (code and note) | V10 or V7; the holder is told at its next call; propagation `claim-taken` |
| CL8 | `cancel-by-task` | `held` | `ended` (`taken`) | system (reconcile S3 after its grace) | the task is `held`, closed or moved by an authority | as the existing S3; the holder is told at its next call; propagation `claim-taken` |

`touchSeq`: one integer on the task row. It is raised by **every ledger write function that changes a column of the task row or inserts or removes a transition, a dependency (`blockedBy`), a milestone link, a spec or a next step**. Comments, notes and usage rows do not raise it. A test enumerates the ledger's task writers: each one raises `touchSeq` or is on a short exempt list in the test. It is separate from `rev` (which raises on transitions and is the dispatcher's optimistic lock), so raising it for a spec change does not disturb `V4` `rev-mismatch`. The guard `task-untouched` is the whole of what X4r had to prove with four checks (A3).

### 4.3 Delegation

A delegation is a claim with worker kind `person` or `owner`. It has no liveness (a person is slow, not dead) but it is bounded.

| # | Event | From | To | Actor | Guards | Effects |
|---|---|---|---|---|---|---|
| DG1 | `delegate` | none | `held` | as X2d of `dual-execution.md` 13.3: owner or coordinator for `person:`, `owner-strict` for `owner` (`claim --for`, `handover`) | as CL1 except the claimer rule | `due` = `now + delegationDueSec` (default 7 days) |
| DG2 | `overdue` | `held` | `held` | system (clock) | `now` greater than `due`; flag `overdue` | the report line; at `due + delegationOverdueGraceSec` (default 86400) a stuck item of severity `act` for the owner (10.4). There is **no task question**: a delegation run is live, and a task with a live run has no open question (`core-schema.md` I6). The answers are the transitions DG3, DG4 and `handover` |
| DG3 | `extend` | `held` | `held` | owner, coordinator | new `due` at most `now + delegationMaxSec` (default 30 days) | `due` moved |
| DG4 | `finish`, `release` | `held` | `ended` (`done` or `given-up`) | as X4 to X6 and X11 of `dual-execution.md`: an `owner-strict` caller submits and hands back a `person` or `owner` run; the owner or a coordinator may end any run through the force path (CL7) | none | as CL3 or CL4 |

Today's "running for ever with nobody working it" (A15) becomes a bounded state with a stuck item and three exits.

### 4.4 Worker run (KimBiseo-started)

The run machine is `machine-transport.md` section 5 for the remote steps and `sessions` for the local ones; this unit does not change its states. It adds only what the seams need.

| Row | Where | What |
|---|---|---|
| WR-1 | phase mapping (2.1) | `reserved`, `launching` are `requested`; `running` is `held`; `unknown` is `held` with liveness `unknown` |
| WR-2 | start race | removed by 4.5: a task whose executor is not `kim` is never offered. A run `cancelled` with reason `v4-rejected:*` is `refused` (2.1) |
| WR-3 | run end | every end releases the run-bound grants (WL6, kept) and then sends the propagation `run-ended` (section 8) |
| WR-4 | `unknown` | liveness `unknown` never ends the run by the clock. It is a stuck item at `timeoutSec + 1800 s` (the existing `link.unreachable` signal) and the owner releases it |
| WR-5 | policy end, workspace integrity (B5) | stays `fail` with a judgment wait; the cause "another holder in the workspace" becomes visible because a session claim requests the workspace grant (LG1) |

### 4.5 Task preparation: the executor is part of creation

The race of A8 and A9 exists because a task becomes `ready` with executor `inherit` (so `kim`) and only later gets `external`. Rule: **the events that create a task in a ready or backlog status (`create`, `import`) carry `executor`** (`kim`, `external`, `inherit`; `dual-execution.md` 13 renamed `session` to `external`) and the decider stores it in the same transaction. The dispatcher's executor skip (today's reason `executor-session`) then holds from the first moment. `kim task executor` (X1) stays for a later change and keeps its refusals (`running-task`, `task-has-live-run`). A coordinator that imports a task for a session says `--executor external`; the task is `ready`, no worker starts, a session claims it.

### 4.6 Failure and recovery

| Situation | What happens | Who recovers |
|---|---|---|
| The claimer is silent past ttl + grace | CL5; task `ready`; the holder is told; a re-claim or `resume` is possible | the holder (`resume`), or anyone (`claim`) when the task was touched |
| The claimer calls just after the deadline, before any writer wrote the lapse | liveness is computed at the call's time: `suspect` means accepted and revived; `dead` means refused `claim-lapsed` and the writer writes CL5 | as above |
| Two sessions claim at once | `openExternal` and V4 with `rev`: one wins, the other refused `task-has-live-run`; the loser's row is `ended` `refused` | the loser tries another task |
| The server restarts during a claim saga | the existing S1 `repair-v4` completes a claim that stopped between the run row and V4 | none |
| An owner holds or closes a task under a claim | CL8 after the grace; the holder is told | the owner resumes the task; the holder may claim again |
| The task is touched after a lapse (spec, milestone, hold, another run) | `touchSeq` differs: `resume` is refused `task-changed`; the claim path (CL1) still works for anyone | the holder claims anew and reads the task again |
| A delegation is overdue | DG2 raises a stuck item for the owner | the owner: `extend`, `release`, `reassign` |
| The task is `running` with no `held` occupancy and no open question (a row lost, a crash) | the invariant O-I1 fails; the reconcile `vanished` row sends V10; the stuck list names the task until then | system; the owner if it repeats |

## 5. Grants: the resource lease, with its binding and its holder's life

### 5.1 What stays and what is added

The lease machine of `resources` (`LEASE_TRANSITIONS`, `grant-decisions.md` R1 to R15) stays as it is: queue order, capacity, admission, hold reasons, notices, directives. This unit adds five things to a lease and a few rows. It changes no rule about who is first in the queue or how much capacity a resource has.

| New or changed property | Meaning |
|---|---|
| `holder` | the canonical principal string (non-obvious decision 3). The bare guid is derived. A migration rewrites the stored value; the prefix is chosen by the rule below. `declared:` and `session:` of one guid are one occupant (non-obvious decision 3) |
| `holderEpoch` | the sighting epoch at the request (3.2 SG8) |
| `boundTo` | `{kind: 'claim' \| 'run' \| 'task', id, taskId}` or null. **It replaces the lease columns `runId` and `taskId`** (a migration derives it: `runId` set gives kind `run`; else `taskId` set gives kind `task`; the old columns are dropped, and `taskId` and `runId` become derived views). It is not the plugin `binding` column. Kinds `claim` and `run` come from the saga; kind `task` is a label (a session without a claim on that task, a coordinator, the owner) |
| `liveness` | derived (3.3): the holder's sighting for an external holder, the run for a run holder, `exempt` for an owner holder |
| `flags` | derived: `overrun` (past `etaMin`), `orphaned` (the bound parent has ended), `unclaimed` (kind `task` with a session holder who holds no claim on it) |

**Holder migration (decidable).** Only a stored value that is a **bare guid** on a lease with `holderKind: external` is rewritten, and the same rule applies to each id in `actors` and to the approver. A stored bare value is classified **in this order**: (1) the value `owner` (the user) stays `owner`; (2) a credential of kind `session` for it in the `host` credential table (revoked ones count) gives `session:<guid>`; (3) a coordinator credential gives `coordinator:<guid>`; (4) a worker credential for that subject (revoked ones count, because worker credentials are revoked when the run ends) or a `runs` row with that id gives `worker:<runId>`; (5) anything else gives `declared:<guid>`. Leases with `holderKind: run` keep their run key (the derived principal is `worker:<runId>`). **`requestKey`, request ids and `requestFamily` are never rewritten**: they keep the bare session id, so keys that sessions already hold for release (R12) and the `request-closed` check keep working. The SG0 seed writes no sighting row for `owner` or `worker:` holders.

**Names and comparison sites change in the same landing (O5).** Today `bindResourceCaller` stores the bare `p.id` for session, declared and worker callers and lets a user or coordinator caller's names stand, and every holder check compares by exact string (`isHolderOrActor`, `decideRelease`, `registerActor`, extend, transfer, the request-conflict check, the supersede lookup). In O5: (a) **every principal-name input** (`caller.sessionId`, `holder.key`, `approver`, the `actor` of `registerActor`, the `target` of `transferOwner`) is resolved to the canonical string for every caller kind, or refused `not-canonical`; for a user or coordinator caller `caller.sessionId` is replaced by the caller's own principal, so "names stand" ends and the `--session` rule of LG7 holds for them too (an authority act is a named transition, section 9); (b) every holder and actor comparison uses one function `sameOccupant(a, b)` over the family key (`session:x` and `declared:x` are equal); (c) the two storage queries (the supersede lookup and the request-conflict check, which filter on `holder` inside `find`) use a derived, regenerable, indexed column `holderFamily`, because `sameOccupant` cannot run inside a `where`. Without this the first holder check after the migration would answer `not-holder`, and a declared session that later gets a credential would lose its leases and leave its queued requests un-superseded.

**`holderEpoch`** is null for the owner and for `worker:` and run holders (they have no sighting row); the SG0 seed leaves it null for them and sets 1 for the others.

**Evidence by holder kind (one place).** `session:`, `declared:`, `coordinator:`: the sighting. `worker:` and run holders: the run. `owner`: `exempt`.

### 5.2 Transitions that are new or changed

```mermaid
stateDiagram-v2
    [*] --> requested: request
    requested --> granted: grant
    requested --> released: withdraw, supersede, deny, LG9 dead holder
    granted --> granted: heartbeat, extend, adopt LG4, rebind LG3
    granted --> requested: requeue
    granted --> granted: transfer LG10
    granted --> released: return, release by propagation LG8
    granted --> released: reclaim (R11), reclaim-dead-holder LG6
    granted --> revoked: not-started, revoke LG5
    granted --> expired: expire
    released --> [*]
    revoked --> [*]
    expired --> [*]
```

| # | Event | From | To | Actor | Guards | Effects |
|---|---|---|---|---|---|---|
| LG1 | `request` (changed) | none | `requested` | occupant, owner, coordinator | `holder` is canonical. With a task: a session holder that holds the live claim of that task is bound with kind `claim`; any other holder is bound with kind `task` (a label; flag `unclaimed` for a session; case D6). A claim on a project whose entry names a workspace resource requests the workspace lease itself (WL9, built here), bound to the claim. A request with `holderKind: external` whose holder has no sighting row is refused `holder-not-seen` (no liveness source), except the owner and a `worker:` principal; a run holder and a worker principal take their liveness from their run, not from a sighting | as today, plus `boundTo`, `holderEpoch`. A claim does not wait for the grant: CL1 succeeds, the lease may wait (`resource-lock`), the claim answer names the holder and the CLI prints it |
| LG2 | `overrun` | `granted` | `granted` | system (clock) | `now` greater than `grantedAt + etaMin + overrunGraceSec` (default 1800) | flag `overrun`; the holder is told at its next call. At `grantedAt + etaMin + overrunAskSec` (default 7200) a stuck item of severity `act` for the owner (10.4). The answers are the holder's `extend` (today only the holder may raise `etaMin`; `not-holder` otherwise) or `release` (LG7), or the owner's LG5 `revoke` or a **new right** of the owner to `extend`. An overrun never ends the lease by itself |
| LG3 | `rebind` | `granted` | `granted` | system (as part of CL6) | the lease is bound to the lapsed claim row that the new row resumes | `boundTo` = the new row |
| LG4 | `adopt` | `granted` | `granted` | occupant (another session; a coordinator cannot, because it cannot claim), as a dispatcher command | `holderKind` external; the caller holds the live claim of `boundTo.taskId`; the holder's liveness is `suspect` or `dead` or its sighting has ended; `protections-clear` (phase not `critical`, `jobOpen` false) | `holder` = the caller, `holderEpoch`, `boundTo` = the caller's claim, `actors` reset to the caller (so the old holder's actors lose R10 rights); the old holder is told. This is the answer to "re-claiming the task does not make me the holder" (case D4) |
| LG5 | `revoke` | `granted` | `revoked` (`authority`) | `owner-strict` always; coordinator when the holder's liveness is not `alive` and the lease is not run-bound (a run-bound lease ends with its run, WL6) | a reason code and note. The contract-protection check is **read and recorded** with the event (`contractProtection`), not a refusal, because an authority may stop a lease (see open question 2) | leftover observation (R12-c); notice to the holder; end class `taken` |
| LG6 | `reclaim-dead-holder` | `granted` | `released` (`holder-gone`) | system (clock), written by a dispatcher reconcile row | the single timing guard is holder liveness `dead` (3.3: sighting ended, or `holderTtlSec` and `holderGraceSec` passed); no other clock; the existing R11 protections: kind `normal`, resource `reclaimable`, phase not `critical`, `jobOpen` false, no `user` lease on the machine; evidence readable (R5) | end class `lost`; leftover observation. When a protection fails the lease stays and a stuck item of severity `act` names the owner (answers: LG5 `revoke`, or wait for the job) |
| LG7 | `release` (the `return` event; changed) | `granted` | `released` (`returned`) | occupant (the holder or an actor, R10) | as R12; **the `--session` argument must equal the caller's own id** (it declares the caller; any other value is refused `session-mismatch`, so no one releases as another holder). A refusal `contract-needs-lease` carries its remedy as data (command and class), not as text | as today |
| LG8 | `release-bound` | `granted` | `released` (`bound-ended`) | system (propagation, section 8) | the bound parent ended and the propagation row says `release`. Applied by the writer of the parent's end **and re-applied every round** by a dispatcher reconcile row (like WL6) to every lease whose parent has ended, so a crash between the two steps strands nothing | end class `done` |
| LG9 | `withdraw-dead-holder` | `requested` | `released` (`holder-gone` for a dead holder, `bound-ended` for an ended bound parent) | system (clock) | holder liveness `dead`, or the bound parent ended with a propagation row that releases or withdraws | end class `lost` (`holder-gone`) or `done` (`bound-ended`). A queued request of a dead holder cannot sit at the head of the queue (R2 atomic acquisition) |
| LG10 | `transfer` (R10 `owner-transfer`, existing) | `granted` | `granted` | occupant (the holder) | the target is registered (R10); the caller is the holder | `holder` = the target, `holderEpoch` = the target's epoch; `actors` keep today's rule of R10 (the old holder stays an actor); `boundTo` is kept (a transferred lease of an ended parent stays flagged `orphaned`). LG4 is the same move without the holder's consent, and needs a live claim |

**Where the rows run.** `resources` depends only on `contracts` and `sdk`; it cannot read a claim or a sighting. LG1 (the live claim for kind `claim`, the sighting row for `holder-not-seen`), LG4, LG5 (the holder's liveness for the coordinator branch), LG6, LG8, LG9 and LG10 (the target's canonical name and epoch) therefore run in the dispatcher (a command, or a reconcile row like WL6), or take those facts from it; the dispatcher reads liveness, claims, sightings and the parent's end from `sessions` and passes them to the `resources` command as decision input (the pattern of `setExecutor` and WL1). The `resources` decision stays pure over its input.

The existing rows `reclaim` (R11, past `etaMin` and no evidence of use for `inactiveMin`) and `expire` stay. LG6 is the missing case: the **holder is gone** and nothing else waits for `etaMin` to pass. LG2 is the missing case: the **holder is present and overruns**, which must never be silent and must never be destructive.

### 5.3 Failure and recovery

| Situation | What happens | Who recovers |
|---|---|---|
| The holder session dies | liveness `dead` after `holderTtlSec` and `holderGraceSec`; LG6 releases when the protections allow; its queued requests are withdrawn (LG9) | automatic; the owner when a protection holds (`jobOpen`, `critical`, not `reclaimable`) |
| The holder is silent but its job runs (render) | the last stored `jobOpen: true` keeps LG6 away even when liveness reads `dead` (a heartbeat is a call, so while heartbeats arrive the holder reads `alive`); the stuck list says "held by a silent session with an open job" | the holder; the owner may `revoke` |
| The claim ends, the session lives | propagation (section 8): release, or `--keep-grants` | the holder |
| The claim lapsed, the session returns | CL6 rebinds the lease | the holder |
| Another session takes the task | LG4 adopts the lease | the new claimer |
| The grant overruns its estimate | LG2 flag, notice, stuck item | the holder (`extend`, `release`) or the owner (`extend`, `revoke`) |
| The server restarts | sighting SG9; leases keep their rows; the first round observes resources again | none |
| The resource is unreachable | section 7: acceptance `unknown`; existing leases stay; run-bound leases of linked machines follow `machine-transport.md` | none |

## 6. Waits and holds: bounded

A wait is the task's right to be left alone until a condition holds. The machine is `held-and-waiting.md` for the kinds and `core-schema.md` 5.2 for `until`, `span` and `escalateAfter` (rows V8, V11, V12, V13, V13r, V13e, V34, V35). This unit **adds no new wait rule**; it enforces the existing ones where an incident showed they were not.

| # | Rule (existing, now enforced and tested) | Case |
|---|---|---|
| W1 | Every open wait has `until` and a finite `escalateAfter` (`core-schema.md` 5.2: `escalateAfter = createdAt + max(3 * span, escalateMin)`, immutable except the V16 correction `escalateAfter += now - heldAt`). A check proves that no stored wait has either null, and a decider that would store null is refused `escalate-required` | C1 |
| W2 | A judgment answer `extend` sets `until = min(requested or now + span, escalateAfter)`. In the incident of #1966 the verdict wrote `until: null` and the wait stayed open without an end; that was the verdict handler deviating from the rule. The handler is fixed to clamp, and a test covers a verdict without a time and a verdict past `escalateAfter` | C1 |
| W3 | At `escalateAfter` the wait is never extended by code or by a judgment: V13e raises the owner's question (decision `escalation`), as the table says today | C1 |
| W4 | A hold (`held`) has no bound, because the owner stopped the task on purpose. It is listed in the stuck list at `holdWatchSec` (default 2592000, 30 days), severity `info` | C1 |

There is no `waitMaxSec`: long `time` waits (a wake 60 days ahead, V34) and the V16 correction are legitimate. The wait is the only occupancy with `occupant none`; its liveness is `exempt`.

## 7. Resources: availability and acceptance

A resource (a machine, an editor application, a workspace, a build folder) is the object of grants. Its facts are owned by `resources`; its **acceptance** is derived.

| Fact | Values | Set by |
|---|---|---|
| `active` | `true`, `false` | the resource file; the owner changes it by reloading |
| observation | `{present, available, busyReason, at}` | the plugin's `observe` at each round (`grant-decisions.md` 9; a plugin stores nothing) |
| directive | none, or an open directive (`DIRECTIVE_OPEN`) | the directive machine of `resources` |
| load | granted count per mode against `capacity` and `readCapacity` | derived from leases |

Derived `acceptance`: `inactive` if not `active`; `blocked-directive` if a directive is open; `blocked-unavailable` if the observation says `available: false` (`busyReason`: `unreachable`, `user-active`); `unknown` if no observation exists or it is older than `observeStaleSec` (default 300); `full` if the mode's capacity is reached; else `open`.

The diagram shows the usual moves; the stored facts and the derivation order above decide, and any state may meet any blocker.

```mermaid
stateDiagram-v2
    [*] --> unknown
    unknown --> open: Q1 observe ok
    unknown --> blocked_unavailable: Q2 observe says unavailable
    open --> blocked_unavailable: Q2
    blocked_unavailable --> open: Q1
    open --> full: Q3 capacity reached by a grant
    full --> open: Q3 a lease ends
    open --> blocked_directive: Q4 directive opened
    full --> blocked_directive: Q4
    blocked_directive --> open: Q4 directive closed
    open --> unknown: Q5 observation stale
    open --> inactive: Q6 owner deactivates
    inactive --> unknown: Q6 owner activates
    state "blocked: unavailable" as blocked_unavailable
    state "blocked: directive" as blocked_directive
```

| # | Event | From | To | Actor | Guards | Effects |
|---|---|---|---|---|---|---|
| Q1 | `observe` ok | `unknown`, `blocked-unavailable` | `open` (or `full`) | system | `available: true` | queued grants are evaluated again |
| Q2 | `observe` unavailable | any but `inactive` | `blocked-unavailable` | system | `available: false` or unreachable | new grants hold; existing leases stay (no preemption, R13). A lease whose holder liveness is `dead` follows LG6 |
| Q3 | capacity | `open`, `full` | `full`, `open` | system | count of granted leases of the mode against capacity | none (a derived change) |
| Q4 | directive | any but `inactive` | `blocked-directive`, back | system | an open directive (`DIRECTIVE_OPEN`) | the single open slot rule of `resources` |
| Q5 | `stale` | `open`, `full` | `unknown` | clock | no observation for `observeStaleSec` | new grants hold with the R5 reason; nothing existing ends. A stale observation is a stuck item after `3 * observeStaleSec` |
| Q6 | `set-active` | any | `inactive`, `unknown` | owner | the resource file is reloaded | leases stay; no new grant |

Failure and recovery: a machine that sleeps (resource case 5) is `blocked-unavailable`, no grant is given, existing leases of dead holders follow LG6; a machine that is unreachable for a long time shows in the stuck list; the owner deactivates it (Q6) or brings it back. Server restart: observations are in memory of the plugin; the first round re-reads them; until then acceptance is `unknown` and new grants hold (fail open for existing work, closed for new grants).

## 8. How the machines compose

### 8.1 Task category and occupancy

| Task category | Held execution (claim or run) | Open wait | Bound grants |
|---|---|---|---|
| `backlog` | none | none | none |
| `ready` | none | none | none held (requested ones may exist) |
| `running` | exactly one, or none while exactly one question is open (`core-schema.md` I5, I6: V5, V9 and V13e land there) | none | those bound to it |
| `waiting` | none | exactly one | none held, or flagged `orphaned` until LG6 or LG8 |
| `held` | none after the CL8 grace | the open wait, if any | none held, or flagged `orphaned` |
| `done` | none | none | none held |

Invariants, each checked by `stuckOf` and by tests:

| Id | Invariant |
|---|---|
| O-I1 | A task in category `running` has exactly one occupancy of kind `claim`, `delegation` or `run` in phase `held`, **or** no such occupancy and exactly one open question. A task in any other category has none, except for the grace time of CL8 and the reconcile `vanished` row. |
| O-I2 | Every occupancy in phase `held` has liveness evidence or a `due`. `exempt` is allowed only for a delegation, an owner-held lease and a wait. |
| O-I3 | The leases granted on a resource never exceed its capacity by mode (the capacity invariant of `grant-decisions.md`, section 2). |
| O-I4 | A lease whose bound parent has ended is released by propagation or carries the flag `orphaned` and appears in the stuck list. |
| O-I5 | Every `ended` row has an end class and a reason code. A `refused` row is not counted as an occupancy by any reader. |
| O-I6 | Every wait has a finite `escalateAfter` (W1). |

### 8.2 What ends with what (the propagation table)

One table, closed actions. `release` is LG8, `withdraw` is LG9 (the rows `release` and `yield` also withdraw the leases still `requested` and bound to the same parent; `orphan` and `keep` do not, so a request queued before a lapse survives a `resume`; a dead holder's requests are withdrawn by LG9 whatever the row), `orphan` sets the flag `orphaned` (the clock `orphanGraceSec` only delays the stuck warning; it does not end anything), `yield` sends the existing R13 yield notice, `keep` does nothing. The table is applied by the writer of the parent's end and **re-applied every round** by a dispatcher reconcile row (LG8), so it is idempotent and a crash between the two steps leaves nothing stranded.

| Parent ends with | Child: lease bound to it, holder is the parent's occupant | Child: lease bound to it, holder differs |
|---|---|---|
| claim `done` (CL3) | `release`, unless the submit said `--keep-grants` (then the lease is unbound: `boundTo` = null, liveness by sighting, `etaMin` stays the limit) | `keep` |
| claim `given-up` (CL4) | as `done` | `keep` |
| claim `timed-out` (CL5) | `orphan`; rebind by CL6 or adopt by LG4; LG6 when the holder is dead (the single timing guard of LG6) | `orphan` |
| claim `taken` (CL7, CL8) | `yield` when the holder is alive, `orphan` otherwise | `orphan` |
| run ended, lost or cancelled | `release` (WL6, unchanged; for a linked machine only on positive evidence) | n/a |
| holder sighting ended (SG4 to SG7) | LG6 at once when the protections hold, else a stuck item `act` for the owner | n/a |
| task `done` | claim and run are ended already; a `task`-kind binding gets `yield` | `yield` |

A bound lease of a **vcs unit** is not in this table: units are owned by the task (`vcs-conflicts.md` I13) and have their own claim and release rows.

### 8.3 A session that dies holding everything (timeline)

| Time | What happens | Rule |
|---|---|---|
| t0 | session `declared:a1` claims task 7 with a lease of 1 hour; the workspace lease (bound to the claim) and an editor lease (`jobOpen` true) are granted | CL1, LG1 |
| t0 + 60 min | last call of the session | SG2 |
| t0 + 120 min | the claim is `suspect` (`holdUntil` = last call + 1 h); a call now would revive it | 3.3 |
| t0 + 150 min | the claim is `dead` (grace 30 min); the next writer writes CL5: task 7 `ready`, `touchSeqAfter` stored, flag `resumable`; both leases flagged `orphaned` | CL5, 8.2 |
| t0 + 180 min | the holder's liveness for the leases is `suspect` (`holderTtlSec` 2 h from the last call) | 3.3 |
| t0 + 240 min | the holder's liveness is `dead` (2 h + `holderGraceSec` 1 h): LG6 releases the workspace lease; the editor lease has `jobOpen`, so it stays and a stuck item `act` names the owner | LG6, 5.2, 10.4 |
| t0 + 24 h | `resumeWindowSec` ends: `resume` is refused `resume-window-over` | CL6 |
| any time | another session claims task 7 and adopts the editor lease (LG4) when no job is open, or the owner revokes it (LG5) | CL1, LG4, LG5 |

## 9. Who may take an occupancy from whom

Proof of identity: an act of class **owner**, **owner-strict** or **coordinator** needs `proof = proven` (a credential, `caller-identity.md`). A `declared` principal acts only on rows whose `holder` is its own occupant (a `session:` and a `declared:` of one guid are one occupant), except CL1 (the claim itself) and LG4 (which needs a live claim of the same task). No argument names another holder (`--session` must equal the caller, LG7); the transitions below are the only ways, and each records actor, class and reason. In the table, "owner" is the existing class (it accepts a coordinator, as `isOwnerActor` does), and a column marked strict is the class `owner-strict`; where the coordinator column says "no", the row's class is `owner-strict`.

| Act | Occupant | Another session | Coordinator | Owner | System |
|---|---|---|---|---|---|
| Claim a ready task (CL1) | yes | yes (that is the claim) | no (`claimer-must-be-a-session`); it delegates (DG1) | no; it delegates (`--for owner` is `owner-strict` only) | no |
| End its own claim (CL3, CL4) | yes | no | no | no | no |
| Resume a lapsed claim (CL6) | yes, same principal only | no | no | no | no |
| Force-release a claim (CL7) | no | no | yes, with a reason | yes, with a reason | CL8 (task hold or close) |
| Release or heartbeat its lease (LG7) | yes (holder and actors, R10) | no | no | no | LG8 (propagation) |
| Revoke a lease (LG5) | no | no | when the holder's liveness is not `alive`, and not a run-bound lease | yes (`owner-strict`) | no |
| Adopt a lease (LG4) | n/a | yes, when it holds the live claim of the bound task, the lease is external-held and the holder is not `alive` | no (it cannot claim) | no | no |
| Reclaim (R11, LG6) | no | no | no | no | yes, by the round |
| End a session (SG5) | no (it says `bye`) | no | yes, with a reason | yes, with a reason | SG6, SG7 |
| Extend `etaMin` (R11) | yes (the holder, as today) | no | no | yes, a new right (`owner-strict`) | no |
| Extend or end a delegation (DG3, DG4) | n/a | no | yes | yes (`owner-strict` submits and hands back person and owner runs, X4 to X6, X11) | no |
| Answer a question of the task workflow (`workflow-config.md`) | no | no | no | yes (`owner-strict`, unchanged) | no |

Refusal for a missing right is `not-allowed:<act>` with the classes that may; for a liveness guard it is `holder-alive` with the remedy "ask the holder to release, or have the owner revoke".

## 10. Seeing it: attempts, notices and the stuck list

### 10.1 The `Attempt` record

The trace store (`trace`, outbox of each module) records `decision`, `action` and `failure` events (`TraceInputSchema`: `component`, `kind`, `name`, `actor`, `taskId`, `runId`, `leaseId`, `reason`, `inputs`, `outcome`). Some refusals already have an event: `ledger.transition.rejected`, `resources.lease.refused`, `resources.authority.refused`, `dispatcher.wait.refused`, `dispatcher.wake.refused`, `tracker.write.denied`. An `Attempt` is **not a new event family**: it is the rule that **every** refused or no-op transition of a table in this document emits one trace event, using the existing name where there is one and one new name per component where there is none (`sessions.claim.refused`, `dispatcher.claim.refused`, `dispatcher.claim.noop`, `resources.lease.noop`; the names follow the pattern `<component>.<noun>.<verb>` and are added to `TRACE_NAMES`). Every such event carries:

- top level: `kind: 'decision'`, `actor` (the canonical principal string), `taskId`, `runId`, `leaseId` (the object), `reason` (a closed code: `claim-lapsed`, `task-changed`, `holder-alive`), `outcome` (`refused` or `noop`);
- `inputs`: `{ event, from, to, actorClass, proof, facts, remedy }`, where `event` is the transition id (`CL3`, `LG7`, `V4`), `facts` is a typed record of numbers, booleans and codes (no prose) and `remedy` is `{ command, by }` or null.

- **Applied** transitions are already recorded by the module's own history (ledger transitions, run rows, lease events). The trace holds **refused** and **no-op** only, so no fact has two stores. `kim attempts --task|--run|--lease <id>` is a trace query; the outbox gains an index on `leaseId` for it (it has one on `taskId` only). `--all` joins the module histories for the same object.
- A refusal is emitted in the module's outbox write after the decision. A failure to emit never changes the answer (fail open).
- No-op events are written only when the caller could expect an effect: a renew under another principal (3.4), a second release (`already-released`), a request that changed nothing, a re-run of `submit` after success (`no-claim`, A11). A throttled renew (SG2) is expected and writes nothing. Identical no-ops of one pair are written once per hour.
- Retention is the existing trace `prune`; this unit adds no second job.

### 10.2 Refusal codes carry their remedy

A refusal code is one closed code per cause. Its remedy is data (`command` is a template over typed fields), so the CLI, the web and a session read the same thing.

| Code | Cause | Remedy |
|---|---|---|
| `claim-lapsed` | liveness `dead` at the call | `kim claim <id> --resume` by the occupant when `resumable`, else `kim claim <id>` |
| `task-changed` | the task was written after the lapse (`touchSeq` differs) | `kim claim <id>`, then read the task again |
| `resume-window-over` | `resumeWindowSec` passed | `kim claim <id>` |
| `not-ready:<status>` | the task is not `ready` | by status: `waiting`, owner or coordinator `clear-wait` (V35); `held`, `resume` (V16); `backlog`, promote (V2) |
| `autonomous-task` (was `not-external-task`) | the effective assignee set is one autonomous actor | owner or coordinator `kim task executor <id> external` |
| `claimer-must-be-a-session` | the caller is `user` or `coordinator` | `kim claim <id> --for person:<name>` or set `KIM_SESSION_ID` |
| `not-holder` | the caller is neither holder nor actor | owner or coordinator `kim grant revoke <key> --reason ...` (LG5), or the holder `kim grant release <key>` |
| `contract-needs-lease` | the holder's contract check says the lease is still needed | holder `kim grant release <key> --contract-protection free` after checking |
| `holder-alive` | a revoke or adopt while the holder is `alive` | the holder `kim grant release <key>`, or the owner `kim grant revoke` |
| `session-mismatch` | `--session` names another principal | omit it, or use the caller's own id |
| `holder-not-seen` | an external-holder lease request by a principal that has no sighting row | make one call as that principal, or ask as the owner |
| `away-too-long` | `kim away` beyond `awayMaxSec` | a shorter time |
| `escalate-required` | a wait with no `escalateAfter` | none; a defect of the writer |

### 10.3 Notices to the occupant

A session is told what happened to its occupancies without polling. Every response to a call by a session principal carries `notices`, computed (not stored) from `occupancyOf(principal)`: the occupancies of that principal that are `suspect`, or that ended with class `timed-out`, `taken` or `lost` in the last 24 hours and are not acknowledged. The acknowledgement is one stored field on the ended row (`ackedAt`), set by `kim ack` or by any act that names the row (`resume`, `claim`). A session that wakes after a night sees "claim of #1994 lapsed at 02:21; resume with `kim claim 1994 --resume`" in its first answer (A2, A3).

### 10.4 The stuck list

`stuckOf(views, now)` is a pure function over the views and the policy. A watch row is data: `{when, after, severity, owner, remedy}`. Severity `info` is shown, `warn` is in the report, `act` is in the report **and** sent as the signal `occupancy.stuck` (deduplicated per item every 6 hours).

| Watch | Condition | After | Severity | Owner of the act | Remedy |
|---|---|---|---|---|---|
| claim suspect | liveness `suspect` | `suspectAt` | info | the holder (it sees a notice) | any call |
| claim dead, not written | liveness `dead` and phase `held` | one round | warn | system (a defect if it lasts) | the round writes CL5 |
| delegation overdue | `now > due` | `due` | warn; act after the grace | owner | DG3, DG4 |
| grant overrun | flag `overrun` | LG2 times | warn; act at `overrunAskSec` | holder, then owner | LG2 decision |
| grant held by a dead holder, protected | liveness `dead`, LG6 guard fails | at once | act | owner | LG5, or wait for the job |
| grant orphaned | flag `orphaned` | `orphanGraceSec` | warn | holder, coordinator | LG3, LG4, LG7 |
| run `unknown` | liveness `unknown` | `timeoutSec + 1800` | act | owner | release the run |
| wait escalated, unanswered | `escalated` with no answer | 24 h | warn | owner | the escalation decision |
| wait with no bound | W1 violated | at once | act | system (a defect) | fix the writer |
| task `running` with no held occupancy and no open question | O-I1 | one round | warn | system | reconcile `vanished` |
| resource stale | Q5 | `3 * observeStaleSec` | warn | owner | check the plugin or machine |
| hold with no end | W4 | `holdWatchSec` | info | owner | resume or close |

Surfaces: `kim stuck` (CLI, JSON), the report section "Stuck" (grouped by owner of the act), the web Attention list. `attentionOf` gains one source, `stuckOf`: each `act` item becomes an ask with `need: 'act'` (a contract change: the closed `need` set of `workflow-config.md` 5.1 gains `act`), the named class and the remedy list; because `attentionOf(def, task)` works per task and a lease or resource item has no task, the contract gains `attentionOfOccupancy(items)` for items without one; it has no decision spec and **no stored answer**: the answer is one of the remedy transitions, and the item disappears when the state changes. So there is one source for each signal (the stuck list) and no occupancy question is stored in the ledger. A stuck item states what holds what since when, who can end it and with which command; it is the answer to "what does the owner have to do" for occupancy, in the same model as #1998.

## 11. The default is data: `OccupancyDefinition`

The occupancy model is a second document kind of the workflow family (`workflow-config.md`). It shares its building blocks (`Route`, actor classes, the closed guard and effect vocabularies, `extends` and `remove`, load-time validation, the revision store and activation). It has no status column of its own to migrate: the stored states are the states of `runs`, `leases`, `waits` and `sighting`.

```ts
OccupancyDefinition = {
  formatVersion: 1,
  id: string,
  extends?: string,
  policies: Record<PolicyKey, number>,          // typed and ranged (11.1)
  machines: { sighting: Route[], claim: Route[], delegation: Route[], grant: Route[] },   // the run, wait and resource machines are referenced, not redefined (4.4, 6, 7)
  propagation: PropagationRow[],                // { parent, child, holder: 'same' | 'different', action: 'release' | 'withdraw' | 'orphan' | 'yield' | 'keep' | 'n/a' }
  watch: WatchRow[],                            // { id, when, after: PolicyKey | number, severity, owner: ActorClass, remedy }
  remove?: { routes?: string[]; propagation?: string[]; watch?: string[] },
}
```

### 11.1 Policies (every number in this document)

| Key | Default | Range | Used by |
|---|---|---|---|
| `claimTtlDefaultSec` | 3600 | 300 to 86400 | CL1 (`--ttl` default) |
| `claimGraceSec` | 1800 | 0 to 86400 | 3.3, CL5 |
| `resumeWindowSec` | 86400 | 0 to 604800 | CL6 |
| `awayMaxSec` | 43200 | 0 to 86400 | SG3 |
| `sightingGoneSec` | 172800 | 3600 to 2592000 | SG7 |
| `sightingThrottleSec` | 30 | 5 to 300 | SG2 (exists today) |
| `holderTtlSec` | 7200 | 600 to 86400 | 3.3, LG6 |
| `holderGraceSec` | 3600 | 0 to 86400 | 3.3, LG6 |
| `orphanGraceSec` | 3600 | 0 to 86400 | 8.2, 10.4 (delay of the stuck warning only) |
| `overrunGraceSec` | 1800 | 0 to 86400 | LG2 |
| `overrunAskSec` | 7200 | 0 to 172800 | LG2 |
| `delegationDueSec` | 604800 | 3600 to 2592000 | DG1 |
| `delegationOverdueGraceSec` | 86400 | 0 to 604800 | DG2 |
| `delegationMaxSec` | 2592000 | 86400 to 7776000 | DG3 |
| `holdWatchSec` | 2592000 | 86400 to 15552000 | W4 |
| `observeStaleSec` | 300 | 30 to 3600 | Q5 |

### 11.2 What an installation may change

- Numbers, inside the range above.
- The actor classes of a route: only to **fewer** classes (never an act the class table of `workflow-config.md` 1.1 does not allow). A route that lets a `declared` principal do an owner or coordinator act is refused at load.
- Extra **manual routes** between existing states (for example an owner `abandon-delegation`). The states, the end classes and the liveness evidence kinds are closed; a new kind of evidence is a code change.
- The `action` of a propagation row among the allowed ones of its cell. Cells whose safety comes from code are fixed: `run ended` is always `release` (and for a linked machine only on evidence, `machine-transport.md` 5), and `holder sighting ended` is never `keep`.
- Watch rows: thresholds, severity, the class that owns the act, an added watch over a property.

### 11.3 Validation at load and at `kim workflow check`

| Check | Refused when |
|---|---|
| `no-dead-end` | a non-terminal state of a machine has no route out and no clock that ends it, or a stored state is unreachable from `none` |
| `end-class-total` | an end reason or run outcome maps to no class or to two (the maps are the tables of 2.1) |
| `propagation-total` | a cell of (parent event, child kind, holder relation) has no row (a cell that cannot occur is written `n/a`) |
| `remedy-known` | a watch or refusal remedy names a command outside the CLI vocabulary |
| `policy-range` | a number is outside its range or not an integer |
| `guard-effect-known` | a route uses a guard or effect outside the closed vocabulary |
| `actor-narrowing` | a route has a class the class table does not allow, or lets a `declared` principal do an authority act (section 9) |
| `bound-total` | a route that ends a claim or run has no propagation row for its end (CL1x ends no occupancy and is `n/a`) |

New guards: `occupant-is-caller`, `liveness-is(value)`, `holder-liveness-not-alive`, `task-untouched`, `within-window(policyKey)`, `protections-clear`, `bound-parent-ended`, `proof-proven`, `reason-given`, `not-self-review`. New effects: `apply-task-transition(event)`, `bind-grant`, `rebind-grants`, `release-bound`, `withdraw-bound`, `flag-orphaned`, `send-notice`, `record-attempt`.

### 11.4 Default and activation

The built-in definition is **generated** from the transition tables in code (`LEASE_TRANSITIONS` of `resources`, `TRANSITION_TABLE` of `ledger`, `RECONCILE_TABLE` of the dispatcher, and the new tables of this document; the claim rows of `sessions` are today code, not a table, so O7 first extracts them into a table), and an equality test proves it equals the tables, as for the task workflow. One definition is active per installation. The revision store of the workflow gains a `kind` value (`task`, `occupancy`); the file is input only, the active revision is rebuilt from the store. Per-project occupancy definitions are not in this unit. Load, `diff` and `activate` share the commands and the rules of the workflow landing 6.

## 12. Patches this design absorbs or removes

| Patch today | Where | What replaces it |
|---|---|---|
| X4r retake of a lapsed claim inside `submit` (b379ff7; being reverted) | `dispatcher.submit` | CL6 `resume`: an explicit transition with the stored guard `task-untouched`; `submit` only refuses `claim-lapsed` and names `resume` |
| Grant release hint text (`releaseHint`) | CLI | the refusal `remedy` as data (10.2); the CLI renders it |
| `--contract-protection free` as a required flag, and `--session <holder>` impersonation | `kim grant release` | LG7 (`--session` must equal the caller; the protection value stays the holder's own statement) and LG5 `revoke` for an authority |
| Judgment `extend` with `until: null` (V13r) | `core-schema.md` 5.2 | W1, W2: the existing rule is enforced by a clamp and a test |
| X9 renew of claims at server start | `sessions` | SG9 for every occupancy that reads sighting |
| `--keep-grants` | `kim submit`, `kim handback`, `kim unclaim`, `kim handover` | keeps the session grants that the end of the claim would give back (replaces `--release-grants`) |
| "Lapse and force release release nothing" (dual-execution 8) | doc rule | one row of 8.2 per end |
| `busyCancelled` kept in memory after `workspace-busy` | dispatcher | the run row is `ended`/`refused`; the count of failed starts skips refused rows from the store, so a restart no longer counts it |
| Silent S3 cancel of a claim | reconcile | CL8 with a notice |
| "Last run of the caller" read as the claim state (`heldRun`) | dispatcher | the occupancy view; refused rows are not occupancies |
| String surgery between `declared:<guid>`, `<guid>` and `session:<id>` | `grantsAfterEnd`, `heldGrants` | one canonical principal string |
| Claim heartbeat column as the claim's clock | `runs.heartbeatAt` | the sighting; the column is read once by the seed SG0 and then no rule reads it |

## 13. Coverage: every case of the inventory

| Case | Mapped to |
|---|---|
| A1 normal claim, work, submit | CL1, CL3 |
| A2 claim lapses though the session is alive | CL5 (with the new grace), notice (10.3), CL6 `resume`, `away` (SG3) |
| A3 late submit after the lapse | CL3 refusal `claim-lapsed` with remedy; CL6 with `task-untouched` |
| A4 lapse written late | 3.3 (decision by time), CL3 guard `liveness is not dead`, CL5 completed by any deciding writer first (4.2) |
| A5 renewal does not happen | SG2, `noop` attempt `principal-mismatch` (3.4). A credential for a guid that had been `declared` keeps its claims (decision 3) |
| A6 claimer must be a session | CL1 guards, refusal codes with remedy (10.2), section 9 |
| A7 claim refused: not `ready` | CL1 guard, `not-ready:<status>` with the remedy by status |
| A8 executor is `kim` | CL1 guard, 4.5 (executor set at creation) |
| A9 dispatcher grabs a task between import and flip | 4.5 (executor in the creating event) |
| A10 two sessions claim at once | CL1, CL1x (the loser's row is `refused`) |
| A11 idempotent retry, restart mid-saga | CL1 and the existing S1 `repair-v4`; command ids unchanged. A human re-run of `submit` after success is `no-claim`: a `noop` attempt with its remedy (10.1) |
| A12 server restart | SG9 |
| A13 cancel or hold under a live claim | CL8 with notice; propagation 8.2 |
| A14 unclaim, force-release, handback | CL4, CL7; propagation default `release` (replaces `--release-grants`) |
| A15 delegation to a person or the owner | DG1 to DG4 |
| A16 review step and self-review | CL1 guard `not-self-review`; verdict guards on CL3 |
| A17 run row left behind by a refused claim | CL1x, `refused` is not an occupancy, O-I5 |
| B1 start path | 4.4 WR-1, WR-3 (unchanged start sequence) |
| B2 start race with the owner | WR-2, 4.5 |
| B3 vanished run | the existing `vanished` row; invariant O-I1; stuck row "running with no held occupancy" |
| B4 hold during a run | existing S3 for runs; CL8 for claims |
| B5 policy end: workspace integrity | WR-5, LG1 (a session claim requests the workspace lease) |
| B6 timeout | unchanged run end (`fail`, V11) |
| B7 linked machine unreachable | WR-4, liveness `unknown`, stuck row `run unknown` |
| C1 judgment wait extends without end | W1, W2 (the existing rule, enforced) |
| C2 hold then resume lands in `waiting` | unchanged (V16); the claim refusal `not-ready:waiting` carries its remedy (`clear-wait`) |
| C3 executor changed on a waiting task | unchanged (X1 refuses only a task with a held occupancy; `waiting` has none, O-I1) |
| C4 a session that must wait | CL4 (`handback --wait-for`), made reachable after a lapse by CL6 |
| D1 grant lifecycle | 5.1, 5.2 (existing rows kept) |
| D2 a session grant that never ends | LG1 (a liveness source is required), LG2 (overrun), LG6 (dead holder) |
| D3 release refused `contract-needs-lease` | LG7 remedy as data; LG5 for an authority |
| D4 release by a non-holder | LG4 `adopt`, LG5 `revoke`, section 9; `--session` must equal the caller |
| D5 claim ends, grant stays | 8.2 propagation, flag `orphaned`, LG6, LG8, O-I4 |
| D6 grant before the claim or without one | LG1 (kind `task` label, flag `unclaimed`); `boundTo` is the only place that names the task |
| D7 hold and yield notices | unchanged (R13); `yield` is a propagation action |
| D8 leftover on release | unchanged (R12-c); recorded also by LG5, LG6 |
| D9 request identity | unchanged (R9, R13) |
| D10 holder identity forms differ | decision 3, 5.1 `holder` canonical and the migration rule |
| D11 workspace lease gaps | LG1 (WL9 built), WR-5. WL10 (a `reserved` run found after a crash starts without a lease) is **not** addressed here (section 16). The owner's interactive work is out of scope |
| D12 server restart and grants | SG9, 5.3 |

The eight seams of the inventory:

| Seam | Where |
|---|---|
| 1 one definition of "alive" | 3.3 |
| 2 what ends with what | 8.2 |
| 3 who may take from whom, with proof | 9 |
| 4 task preparation before a worker can see it | 4.5 |
| 5 bounded waits | 6 |
| 6 refusal vocabulary | 10.2 |
| 7 stored "nothing changed since" | `touchSeq`, CL6 |
| 8 observability | 10 |

## 14. Order of work (about 31 working days in seven landings; each landing has an independent Opus or Codex review and `npm run land`)

Each landing carries its own migration and keeps the earlier landings' readers working: O1 and O2 read the **views and the trace**, not the columns that O4 and O5 change.

| Landing | Content | Days |
|---|---|---|
| O1 | `contracts`: `OccupancyView`, `phaseOf`, `livenessOf`, `stuckOf`, `Attempt`, `Remedy` types and pure functions with tests; `occupancyOf` read model in `reports`; `kim occupancy`, `kim stuck`. No stored data, no behaviour change. Rows that need later facts (`orphaned`, sighting liveness, `holder-alive`) are written but inert until O4 and O5 | 3 |
| O2 | refusals emitted as trace events (the existing refusal names, and one new name per component where none exists, 10.1) by the four modules, with codes and remedies; `kim attempts`; the refusal vocabulary of 10.2 | 3 |
| O3 | executor in `create` and `import` (4.5); the enforcement of W1 and W2 (a check that no stored wait has a null bound, and the fix of the verdict handler first). Small, and each removes a real incident | 2.5 |
| O4 | `sighting` table, the seed SG0, SG1 to SG9; claim liveness from the sighting; `touchSeq`, `touchSeqAfter` and the writer-audit test; CL5 as a completed saga in every deciding writer; CL6, CL8 notices; `refused` rows; `kim away`, `kim claim --resume`, `kim ack`; the retake of X4r is not built | 7 |
| O5 | grants: the holder migration (5.1), `boundTo` replacing `runId` and `taskId`, `holderEpoch`; LG1 to LG10 and the propagation table with its reconcile row; `kim grant revoke`; `--session` must equal the caller; `--keep-grants` | 8 |
| O6 | delegation bounds and stuck items; the resource acceptance read model; the stuck list wired into reports, the web Attention list and the notifier | 3.5 |
| O7 | `OccupancyDefinition`: schema, extraction of the claim rows into a table, generation, equality test, validation, loader, activation. **Depends on the workflow landing 6** (loader and activation are shared); if that is not built, O7 stops at schema, generation and validation and the definition stays a built-in | 4 |

Test plan. Every row of every table above is one scenario test with a fake clock (the 40 cases are scenario names). Property tests: `livenessOf` is pure and, between server restarts, monotone in `now`; a decision at time `t` gives the same answer whichever writer runs first; in each machine every non-terminal state has an exit; the propagation table is total and idempotent; `occupancyOf` never counts a `refused` row. The equality test of 11.4. A restart test per module (SG9, the saga repair, the observation re-read). The writer-audit test of `touchSeq` (4.2).

## 15. Open questions for the owner (decided by default as recommended unless the owner says otherwise)

1. **Does a submit or unclaim release the grants taken for that claim?** Recommendation: yes. A lease bound to a claim ends with it, unless the session says `--keep-grants`. Before 12-20 the session had to remember `--release-grants` (removed in #2089 U8 item 5), and a forgotten one blocked a machine for hours (D2, D5).
2. **May a coordinator revoke a lease whose holder is not alive without asking the owner, and does a revoke by an authority only record the contract-protection check instead of being refused by it?** Recommendation: yes to both, with a recorded reason. The refusal exists to protect a session that still needs the lease; a holder that is not alive does not, and the owner may always stop a lease. A holder that is alive is never revoked by a coordinator (`holder-alive`).
3. **When a session claims a task whose workspace is in use, does the claim go on?** Recommendation: yes. The claim succeeds, the workspace lease waits (`resource-lock`), and the claim answer and the report name the holder. A refusal would stop work the owner may be supervising; the visible wait and the existing workspace guard (B5) cover the risk.

4. **Are `session:` and `declared:` of one guid one occupant?** Recommendation: yes (decision 3). A session that later gets a credential keeps its claims and leases; the proof level only gates authority acts. This amends `caller-identity.md`, which treats them as different principals, and is the reason a credential can no longer orphan a claim.

## 16. Not in this unit

- Per-project occupancy definitions (as for the workflow, deferred).
- A credential for a `person` (dual-execution 13.8 question 2): the owner or a coordinator records the person's acts (case D4).
- A lease for the owner's interactive work in a workspace. The owner may `kim grant request`; the stuck list shows the holder. A mechanism that detects it is a machine plugin matter.
- WL10 of `workspace-lease.md`: a `reserved` run found after a crash starts without a lease. It stays as it is.
- Changes to the states of the remote run (`machine-transport.md` 5), to the queue rules of the grant manager (R1 to R9) and to VCS unit claims (`vcs-conflicts.md`).
- The assignee model of #1964: it is the "who may be offered a task" side and composes through the actor classes; its units follow this design.
