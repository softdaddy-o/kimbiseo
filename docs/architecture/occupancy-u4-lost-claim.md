# U4: a lost external claim is derived and shown, not left as a silent ready task (#2089)

## Cause
An external run (a session claim) that misses its lease ends `lost` (CL5 `lapse`). The dispatcher applies `run-end:lost`, so the task returns to `ready`. Its executor is external, so the dispatcher never starts it, and no owner is told. The task sits `ready` with nobody (#1977 sat for two days). The fact "the claim was lost and nobody took the task since" exists in the run and task rows but no reader derived it.

## Schema (no stored field)
`OccupancyRow.lostClaim` (derived by `occupancyOf`): the row's run is `kind external`, `status lost`, its task is `ready`, and that run is the newest run of the task (by `reservedAt`, then id). A later run of any kind means somebody took the task, so the flag is false. It clears by itself when the task is claimed, delegated, held or done.

## Transitions
| When | Who | Condition | Result |
|---|---|---|---|
| any read of occupancyOf | read code | the four conditions above | `lostClaim=true` |
| task leaves `ready` or a newer run exists | ledger / sessions (existing paths) | n/a | the flag is false on the next read; nothing to clear |
No state is written. Automatic restart stays off (an unknown owner's work is never restarted on a guess).

## M4 rows (design only, not coded in this unit)
| Run state | Event | To | Evidence | Restart behaviour |
|---|---|---|---|---|
| reserved | cancel before launch | cancelled | cancel receipt | token and workspace lease returned (exists: S1 step 5) |
| launching | spawn result unknown | unknown | link/receipt unreadable | nothing is started again |
| unknown | status answered, process alive | previous status | reachable status | none (exists) |
| unknown | status answered, process confirmed gone | lost | a reachable status that names this run's pid and birth time as gone | task per `run-end:lost` |
| unknown | no answer | unknown | none | never lost on silence |
The last `unknown -> lost` row on confirmed-dead evidence is the open M4 piece; it needs the machine-link status contract to carry "this pid is gone", so it is a separate unit.
