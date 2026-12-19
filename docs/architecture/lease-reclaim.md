# A grant that nobody uses is taken back by the server (#2089)

Status: built (this document is the design and the record). Code: `packages/core/resources` (`decisions.ts`: `DEFAULT_START_WITHIN_MIN`, `reclaimableOf`, `machineIdle`; `index.ts`: `cancelQueueOfDeadHolder`, `releaseAsOwner`, the `machineIdle` query), tests `packages/core/resources/test/lease-reclaim.test.ts` and `apps/cli/test/grant.test.ts`.

## Executive Summary

- Problem: a session was granted the whole-machine resource `pc` on 12-17, never started it (no heartbeat), and queued three more requests. Nothing ended any of the four, so the owner's PC stayed locked and unused for about two days. The owner released all four by hand, using the holder's session id.
- Scope: the server reclaims a grant that is not used (never started, or silent past its estimate), cancels the queue entries of a holder that the server itself found dead, gives the owner and coordinators a release command for someone else's lease, and shows an idle machine early (health signal).
- Impact: two defaults change (R8 start limit on, R11 reclaim on), one new command (`releaseAsOwner`), two new lease end reasons (`holder-gone`, `owner-released`), one new query (`machineIdle`) and one health signal (`resources.machine_idle`, thresholds in health only), one CLI option (`kim grant release --as-owner`). No stored field is added.
- Risk: a holder that is slow but alive loses a grant. The answer is visibility, not silence: a warning notice before the start limit (already built, R8), an end reason the holder can read in `kim grant status`, and a request that can be made again at once.

## Non-Obvious Decisions

- **Why it happened (verified from the code and the owner's config, not guessed).** Three independent rules were each off for this lease. (1) R8, the start limit of a grant, has no default: `startWithinDefaultMin` is null unless the host environment sets it, and even then it applied only to a dotted resource id, never to a machine-level id like `pc`. (2) R11, reclaim of a silent grant past its estimate, stops at its first condition for a resource that does not set `reclaimable: true`, and `pc` does not. (3) A queued request has no rule at all: it waits for ever. A rule that exists but is off by default, and applies to some resource ids and not others, is a missing rule.
- **The fix is the default, not a config edit.** Editing `pc.json` would fix one machine on one host and leave the next machine and the next host open. The two defaults move into the module: R8 is on (30 minutes) for every resource, and R11 is on for every resource unless the resource says `reclaimable: false` (an explicit opt-out, for a resource where an abrupt end loses work).
- **Which holders.** Only a holder that can show a sign of life: a run (the dispatcher beats for it) and a normal session grant. A person, the owner, and a user, fast-track or service lease have no heartbeat and are never ended by these rules (unchanged, `startWithinOf`, `reclaimDecision`).
- **Fail open.** The server ends a lease only on a reading it could make. Unreadable liveness is `unknown` and ends nothing (the existing table); the new health signal is what makes an unknown visible. No new rule reads a guess.
- **Dead holder = proved by the server's own act, not by a new probe.** A queued request is cancelled only when the same holder has a grant that the server just ended for silence (`not-started` or `inactive`). A holder is never declared dead from a missing answer on a queued request, because a queued request has no keepalive and may wait for hours legitimately.
- **One enum addition, two values, no new state.** The lease states stay `requested | granted | revoked | expired | released`. The end reasons gain `holder-gone` and `owner-released` so a person reading `kim grant status` sees why. An end reason is a label on an existing end, not a state; no transition guard reads it.

## 1. Schema

| Name | Kind | Source of truth | Value |
|---|---|---|---|
| `lease.startBy`, `lease.heartbeatAt`, `lease.startedAt`, `lease.etaMin`, `lease.grantedAt` | stored (existing) | resources leases | unchanged |
| `lease.endReason` | stored (existing enum) | resources leases | adds `holder-gone`, `owner-released` (contract `LeaseView.endReason`, storage enum, `LEASE_TRANSITIONS`) |
| start limit of a lease | derived (stored as `startBy` at grant time when it exists) | `startByOfLease`: the stored `startBy`, else `grantedAt` + `startWithinOf(resource, lease)`, so a grant made before the default existed is judged by the same rule | resource `startWithinMin` if set; else the module default `startWithinDefaultMin` (30; the host environment `KIM_GRANT_START_WITHIN_MIN` overrides it) for a run holder or a normal session lease, whatever the resource id; none for a person, the owner, user, fast-track and service leases |
| reclaimable | derived | resource definition | `reclaimable !== false` (before: `=== true`) |
| machine of a resource | derived | resource id up to the first dot | `pc` for `pc`, `pc.editor` |
| machine last-use time | derived | leases | the newest of `startedAt`, `heartbeatAt`, and, for a run holder, `endedAt`, over the leases of the machine's resources |
| idle hours | derived | leases | now minus the machine last-use time; 0 while a run holds the machine; unknown when nothing was ever seen |
| idle thresholds | config | `health.json` rule for `resources.machine_idle` | yellow 6 h, red 72 h (single source; the resources module holds none) |

## 2. Transition table: lease events added or changed

| From | Event | To | Who | Condition | End reason | Notes |
|---|---|---|---|---|---|---|
| granted | `not-started` (existing) | revoked | sweep (server) | `now >= startBy`, no `startedAt` and no `heartbeatAt` | `not-started` | now fires for every resource (limit 30 min), after the existing warning notice 5 min before; one event `resources.lease.revoked` with reason `not-started` |
| granted | `reclaim` (existing) | released | sweep (server) | past `grantedAt + etaMin`, liveness `idle` or `gone`, resource not `reclaimable: false`, no user lease on the machine, phase not critical, no open job | `inactive` | now reachable for every normal session lease; `unknown` and `alive` never reclaim |
| requested | `holder-gone` (new) | released | sweep (server) | in the same transaction in which the same `holder` (external, not a person or the owner) had a granted lease ended by `not-started` or `reclaim` | `holder-gone` | one event `resources.lease.holder_gone` per cancelled lease, reason `<rule>` (`not-started` or `inactive`) and `inputs: {endedLeaseId, holder}`; the status of the request shows `released (holder-gone)` |
| granted | `owner-release` (new) | released | owner or coordinator (`releaseAsOwner`) | any granted lease | `owner-released` | event `resources.lease.owner_released` with `reason` (required, 1 to 500 characters) and the acting principal; a leftover process is recorded as in `release`; the contract-protection check of `release` is not applied (the owner overrides it) |
| requested | `owner-release` (new) | released | owner or coordinator | any requested lease | `owner-released` | same event |
| any other pair | | | | | | refused, as before |

`releaseAsOwner { commandId, requestKey, reason }` ends every open lease (`requested` or `granted`) of that request key in one transaction and answers `{ ok: true, released: [{leaseId, from}] }`; `{ ok: false, reason: 'not-owner' }` for any other caller. The caller is the connection's principal whenever there is one (a session that sends `actor: user` stays a session); only a call made inside the host's own process, the owner's CLI without a server, keeps the name it gives (`actor`), and that must be `user` or `coordinator:<id>`. Nothing of the host itself sends this command; the `system` principal that names anything else is refused. `{ ok: false, reason: 'unknown-request' }` when no lease of the key is open. The same `commandId` again answers the same result and writes nothing. After it, a grant pass runs so the next request is granted at once.

## 3. Query `machineIdle` and health signal `resources.machine_idle`

The resources module answers `machineIdle {now?}` (only resources that are enabled count: a machine whose resource files all say `enabled: false` is retired, not idle): one row per machine with `idleHours` (null when nothing was ever seen, 0 while a run holds it), `heldBy` (the granted session lease, if any) and `lastUseAt`. Nothing is stored. The module holds no threshold and publishes no signal of its own for this (the `kim health` registry is the single place that turns a value into a level).

| Input | Level | Reason text |
|---|---|---|
| `machineIdle` not read | unknown | fail open |
| every row has `idleHours` null, or the list is empty | green | |
| the largest `idleHours` is above the yellow / red threshold | yellow / red | `<machine> has had no running work for <h> hours; it is free` or `...; it is held by <holder> (<resource>) with no sign of use since <time>` |

The signal does not know whether work is waiting for the machine (the ledger does), so it names the machine and the holder and leaves the decision to the reader. It cannot make a lease end; it only says early that a machine is idle.

## 4. Order of work and tests

1. Tables first: `LEASE_TRANSITIONS`/`LEASE_EVENTS` rows for `holder-gone` and `owner-release`; the table test walks every row and every pair that is not a row.
2. Decisions: `startWithinOf` default and scope; `reclaimable` default; pure helper `machineIdle(leases, now)`; tests for each row of the tables above, including the negative rows (person holder, `reclaimable: false`, unknown liveness, alive).
3. Module: the sweep cancels the queue of a holder it just ended; `releaseAsOwner`; `healthSignals`.
4. Contract and CLI: `releaseAsOwner`, enum values, version bump; `kim grant release <key> --as-owner --reason <text>`; `kim grant status` already prints the end reason.
5. Integration: a session that is granted and never starts is revoked, its queue is cancelled, the next request is granted; the owner releases another holder's lease.

## 5. What stays open

- A holder that is alive but slow to start gets the warning five minutes before the limit and a readable end reason after it. If 30 minutes is wrong for a kind of work, a resource sets its own `startWithinMin`.
- Whether to add a keepalive to a queued request (so a dead queued-only holder is found without a granted lease): not proposed. A queued request becomes a grant, the grant is revoked as `not-started`, and the rule above cancels the rest, so the queue empties by itself within the start limit.
