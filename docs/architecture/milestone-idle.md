# milestone-idle health signal

## Schema

`HealthInputs.milestoneIdle` is the derived measurement input. Each row has `milestoneId`, `projectId`, `status` (`active` or `next`), and `taskCount` (non-negative integer). The ledger is the source of truth for milestones and tasks. `health.evaluate` derives the signal and never writes ledger state. The signal `ledger.milestone_idle` reports the count of rows.

## Transition table

| When | Who | Condition | Transition |
|---|---|---|---|
| Each health evaluation | server code | ledger read succeeds | derive active/next rows and evaluate `ledger.milestone_idle` |
| Each health evaluation | server code | active milestone has zero non-done tasks | include an `active` row |
| Each health evaluation | server code | first pending milestone after the active milestone has zero tasks and all dependencies are done | include a `next` row |
| Ledger read failure | server code | milestones or tasks cannot be read | leave input null, signal remains unknown (fail-open) |
| Coordinator/chair response | ledger command | finding is acknowledged or resolved | existing ledger workflow owns the task state; health signal is recomputed next evaluation |

The signal is informational/warning only. It does not mutate tasks or create findings by itself.
