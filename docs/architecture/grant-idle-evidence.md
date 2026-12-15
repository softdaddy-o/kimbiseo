# Grants that are held but not used: observed activity and request-level release

Status: design, units IE1 (observed activity as evidence) and IE2 (atomic release of a multi-resource request). Offered/claim (IE3) and per-actor holder ids (IE4) are later units and are only named here. Related: [grant-decisions.md](grant-decisions.md) R8 and R11, [occupancy-v2.md](occupancy-v2.md).

## Executive Summary

- Goal: a granted lease on a machine resource (a build tool, an editor) ends soon after the work on it ends, without depending on the holder to release or to send a heartbeat.
- Scope: IE1 adds machine-observed activity as use evidence for resources that ask for it. IE2 makes releasing or withdrawing a request one transaction. No change to queue order, to modes, or to run-bound leases.
- Impact: resources contract 2.6.0 (additive), machine and editor resource plugins, `resources.sweep`, `kim grant release`. Resource files opt in; nothing changes for a resource that does not.
- Risk: a long job whose activity is invisible to the observer would be reclaimed. Mitigation: an observer that cannot read means no reclaim (R5), `phase=critical` and `jobOpen` still protect, and the first rollout is warn-only.

## Non-Obvious Decisions

1. Resource-level activity becomes evidence only where the lease has the resource alone (capacity 1, mode `exclusive` or `write` with capacity 1). R11/D6 says the activity of a resource as a whole is no evidence because other leases make it. With one holder that reason does not apply: any activity on the resource is the holder's, or the user's, and the user is already protected by the user-lease rule.
2. Activity is observed by the plugin from named programs and log files, never from machine-wide load (D6 stays for load).
3. "Started" gets a second source. R8 says started = first heartbeat. For an opted-in resource it is also the first observed activity at or after `grantedAt`. A holder that never heartbeats but does the work is therefore started, and a holder that never does anything is `not-started`.
4. The release of a request is one decision over all its leases. A per-lease release grants a sibling to the next request between two calls (a 0.004 s lone grant seen in the ledger).

## Evidence from the ledger (12-14 to 12-15 UTC, 65 tasks)

| Resource | grants | held minutes | queued minutes | reclaimed | idle held (one day, measured or estimated) |
|---|---|---|---|---|---|
| build-tool resource | 15 | 2060 | 1701 | 0 | about 158 min |
| editor resource | 17 | 2053 | 1956 | 0 | not measured |
| workspace resource (reclaimable) | 11 | 418 | 452 | 3 | reclaimed after 150, 150 and 45 min |

Three grants lasted 0.004 s: the lone survivor of a cancelled multi-resource request. No holder sent a heartbeat (`startedAt` and `heartbeatAt` are null on the closed leases checked).

## IE1 schema

### ResourceDef (resource file, `resources.d/<id>.json`), new optional field

```
activityEvidence: {
  processes: [ { name: string, commandLine?: string } ],   // program file name; commandLine is a substring of the arguments
  files:     [ { path: string } ],                          // a log file or a folder; the newest mtime counts
  quietAfterMin: integer >= 1                               // default 5: activity older than this is "quiet"
  overdueRequired: boolean                                  // default true: reclaim only after etaMin, as R11 says
}
```

Rules: at least one of `processes` and `files`; `reclaimable` must be true for the reclaim use (the start use needs only `startWithinMin`); a resource with `capacity > 1` is refused at load (decision 1). Stored in `resource_defs` as a JSON column (storage version 3 to 4, adds a nullable column, fills nothing).

### ResourceObservation, new optional field

```
resourceActivity: { lastAt: string | null }   // ISO UTC; null = could not be read (R5)
```

Absent means the plugin reports none. `lastAt` is the newest of: the time a matching process last used CPU (the plugin keeps a CPU series per process as the editor plugin does; the first sight of a process counts as activity at that time), and the newest mtime under `files`.

### Lease row, new optional field

`startedBy: 'heartbeat' | 'observed' | null` (nullable column, null for rows written before). Source of truth for the start time stays `startedAt`.

## IE1 transitions (lease table, additions to grant-decisions.md section 6)

| id | from | event | to | actor | guard |
|---|---|---|---|---|---|
| IE1-a | granted, `startedAt` null | `start` | granted, `startedAt` = observed time, `startedBy` = observed | system (sweep) | the resource has `activityEvidence`; observation readable; `resourceActivity.lastAt >= grantedAt`; the lease is the only granted lease of the resource |
| IE1-b | granted, `startedAt` null | `revoke-not-started` | released (`not-started`) | system (sweep) | R8: `now >= startBy`, the resource has `startWithinMin` (own or default), no heartbeat, no observed activity (IE1-a did not fire); observation readable |
| IE1-c | granted | `reclaim` | released (`inactive`) | system (sweep) | R11 as written, with `lastEvidence = max(grantedAt, heartbeatAt, own process activity, resourceActivity.lastAt)`; `overdueRequired = false` drops the `now > grantedAt + etaMin` condition and uses `quietAfterMin`-based `inactiveMin` of the resource when given; `kind` normal, `reclaimable`, `phase` not `critical`, `jobOpen` false, no `user` lease on the machine |
| IE1-d | granted | none | granted | system (sweep) | observation unreadable, `lastAt` null, or any protection holds: the lease stays (R5). A stuck item names the owner when a protection holds longer than `inactiveMin` |

New trace names: `resources.lease.started_observed`, `resources.lease.reclaim_observed` (the reclaim row carries `evidence: observed|heartbeat|process`). New health signal `resources.activity_unreadable` (a resource with `activityEvidence` whose observation failed in this sweep).

Rollout switch: host env `KIM_ACTIVITY_EVIDENCE=off|warn|on` (default `warn`): `warn` computes IE1-a/b/c and records the trace with `outcome: would-end` but changes no lease. Switching to `on` is the owner's step after a day of `warn` traces shows no wrong `would-end`.

## IE1 configuration to give once IE1 is live (not before)

| Resource | activityEvidence | startWithinMin | reclaimable | Reason |
|---|---|---|---|---|
| a build-tool resource | the build programs and the build log | 10 | true | measured idle 158 min in a day |
| an editor resource | the editor program and the editor log | 10 | true | same; stays `userProtected` |

Order: ship IE1 in `warn`, read the traces, then `on`, then these values. Setting them earlier revokes every grant of a holder that does not heartbeat (the holder has no way to say it started until its wording is updated), which is why the config alone is refused.

## IE2 schema and transitions

New operation `resources.releaseRequest { commandId, requestKey, caller, reason?, contractProtection?, outcome? }` (contract 2.6.0). It replaces the per-lease loop of `kim grant release <key>` and of the withdraw path.

| id | from | event | to | actor | guard |
|---|---|---|---|---|---|
| IE2-a | every lease of `requestKey` in `granted` or `requested` | `release` (granted) / `withdraw` (requested) | released | the holder, an actor, or the owner session | `decideRelease` holds for every lease (all or none); one transaction; `grantPass` runs once after the commit |
| IE2-b | a lease already ended | none | unchanged | none | counted as `already` |
| IE2-c | any lease refused by `decideRelease` | none | all leases unchanged | none | the answer names the first refusal; nothing is released (no partial end) |

Invariant: between the first and the last lease of one request ending, no other request is granted a resource that the request held. Test: a request on two resources with a second request queued for one of them; after `releaseRequest` the second request is granted once, never before both leases are released, and the ledger has no grant shorter than the sweep interval for the survivor.

The CLI calls `releaseRequest` when the server's resources contract is 2.6.0 or newer, and the old per-lease path otherwise.

## Tests (data driven: the tables above are the cases)

- decisions: pure functions `startedByObservation`, `reclaimDecision` with the new evidence input, one case per row IE1-a to IE1-d and per guard.
- machine and editor plugins: injectable process list and file stat; first sight counts as activity; a recycled pid is a new series; an unreadable file gives `lastAt` null.
- resources module: sweep over a fake plugin, with `warn` and `on`; capacity greater than 1 is refused at load; a resource without `activityEvidence` behaves exactly as before.
- IE2: the invariant above, plus all-or-none on a refusal, plus `already`.

## Later units (not specified here)

IE3 offered/claim with a registered waiter (`waiter.lastSeenAt`, `claimWithinMin`), IE4 an actor id separate from the holder id. They are specified after IE1 and IE2 have run for a week, because the measured idle after IE1 decides whether they are still needed.
