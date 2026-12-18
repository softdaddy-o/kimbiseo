# U6: a grant wait that ends without a grant says so; a grant that arrived unstarted is visible (#2089)

## Cause
- `kim grant wait` ended on a timeout or a failed status read in a way a worker could read as "done" (validation-settings idled 26 minutes). A failed read was an exception, not a wait state.
- A queued request that gets granted while the holder is not watching shows `granted` with no sign that R8 will revoke it if it does not start.

## Schema (nothing stored; output only)
- Wait result JSON gains `waitOutcome: 'still-waiting'` (with `timedOut: true`) when the deadline passes without a grant or an end. The request's own `state` is untouched.
- Exit codes of `kim grant wait`: 0 granted, 1 ended without a grant, 2 refused, 4 still waiting (deadline, or the status could not be read until the deadline).

## Transitions (client wait loop)
| Read | Result |
|---|---|
| status with `event` | print and exit 0 (granted) or 1 (ended) as before |
| status read throws | keep waiting; at the deadline exit 4 `NOT GRANTED: the status could not be read` |
| deadline, no event | exit 4 `NOT GRANTED YET ... run kim grant wait <key> again` |
| `showGrant` of a granted lease with no startedAt and no heartbeat | line `GRANTED BUT NOT STARTED; start by <startBy>` plus the heartbeat command (and a note when the R8 warning was sent) |
