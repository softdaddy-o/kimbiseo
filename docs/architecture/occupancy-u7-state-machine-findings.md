# U7: the state-machine findings M1 to M3 and S1 to S3

Status: findings checked against the code (12-20); fixes proposed per item. Part of #2089. The findings come from `occupancy-v2.md` section 8b. This note says, for each, what the code does today, whether the gap is real, and the smallest change that closes it.

## Executive Summary

- Goal: close or retire the six open findings of the independent state-machine review, each by a table row and a test, not by another guard.
- Scope: the dispatcher start path (S1 saga of `occupancy-v2.md` 2.2), the resources release path, the ledger wait transitions. No new lease state, no new resource field.
- Result of the check: S1 (review) and S3 are already true in code and need a table and a test only; M3 and M2 are real and small; M1 is real and large; S2 needs a fairness decision.
- Risk: M1 changes the start protocol of the worker wrapper; it should be its own unit with its own review.

## Non-Obvious Decisions

- A finding that the code already satisfies is closed by a transition row and a test that would fail if the code regressed, not by prose.
- M2 and M3 change the order or the atomicity of existing calls; they add no state. M1 adds a handshake (`prepared`, then `released`) and is the only one that does.

## Findings checked

| # | What the code does today | Real gap? | Smallest change | Test |
|---|---|---|---|---|
| S1 (review) wait end and task leaving `waiting` | the ledger applies a transition plan as one transaction: `waitUpdates` and the task patch are written together (`ledger/src/index.ts` plan apply). Invariants (`invariants.ts` `checkTask`) compare the task state with its open waits | no | add the rule to the transition table of `occupancy-v2.md` 3.6 as "one transaction by construction" and a test that every wait-ending event leaves no `waiting` task without an open wait and no open wait on a task that left `waiting` (V15 excluded) | ledger test over the events W3, V13r, V12, V12j, V16 |
| S3 N3 and 6.2 read differently | the code is already one table: `mayResumeReserved` handles none (ask now, as WL1), open (withdraw, cancel), held (start), ended (cancel), lookup failed (start by D1, with a trace). The 6.2 row says "look up only", which is the stale text | no (text only) | one table by request state in `occupancy-v2.md` 2.2, and the 6.2 row points to it | the existing N3 tests, plus a row per state if one is missing |
| M3 bundle withdrawn one lease at a time | `releaseWorkspaceLease` releases each lease of `ws:<run>` in its own call; a crash in between leaves the remaining requested leases to grant a smaller bundle until `workspaceLeases()` repairs it after the fact | yes | a resources command `releaseBundle {commandId, requestKey, reason}` that ends every open lease of a run-held key in one transaction (granted: `return`, requested: `withdraw`), with the leftover reading of `release`; the dispatcher uses it at the three places that withdraw or return a bundle | resources test: a crash between two releases cannot be built; every open lease of the key ends together; a key of another holder kind is refused |
| M2 lease returned before the cancel is confirmed | `undoRefusedStart` and the start-failed path call `sessions.cancel`, then return the lease at once. For a local run `cancel` ends the process by its recorded identity before it answers; for a linked machine it sets `pendingCancel` and the run stays live until a status call shows it gone, while the lease is already returned | yes, for a linked machine only | return the lease only when the answer of `cancel` shows the run in a final state; while `pendingCancel` the lease stays held and `workspaceLeases()` returns it once the run is gone (it already releases the lease of a run that is not live) | dispatcher test with a fake `cancel` that answers a live run with `pendingCancel` |
| M1 `sessions.start` before V4 | the process is started, then V4 is applied; a V4 refusal cancels a run that may already have begun work | yes | a handshake: `sessions.start` launches the wrapper in `prepared` (it waits for a go marker in its run folder), V4 is applied, then `sessions.release` writes the marker; a V4 refusal cancels a run that did nothing | sessions tests with a fake launcher; a crash between V4 and the marker (restart finds `prepared` and a recorded V4: release) |
| S2 WL2 loses the queue position | a busy answer withdraws the request and the next round asks again as a new request (the task waits a minute, `workspaceBusyAt`), so the original wait time is lost | yes, as a fairness question | state the rule first (see the decision) | a test for the chosen rule |

## Decisions asked of the owner side

- S2: which rule? (a) no priority is carried over: the task asks again after its cooldown, as today, and the doc says so; (b) the retry keeps the original ready time as its request time, so a long-waiting task is not passed by a newer one. (b) needs the request to carry a `since` time and the queue to order by it.
- M1: its own unit (its own design, its own review), because it changes the start protocol of the wrapper. May it come after M2 and M3?

## Order of work

1. S3 (text) and S1 (table row and test): no behaviour change.
2. M3 (`releaseBundle`).
3. M2 (return the lease only after a confirmed cancel).
4. S2 after the decision.
5. M1 as its own unit.
