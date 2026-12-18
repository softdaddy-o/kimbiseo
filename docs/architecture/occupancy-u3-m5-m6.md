# U3: M5 (end of a right and its block are one step) and M6 (unobservable is not absent) (#2089)

## Cause
- M5: sweep step 1 ended an expired external lease in one transaction and step 2 opened the release directive later, from an in-memory list. A crash between them left an ended lease with no directive, and the grant pass could give the resource to the next holder while the old holder may still use it.
- M6: the machine plugin answers `present:false, busyReason:'unreachable'` when it cannot reach the machine. Sweep read `!obs.present` as "gone": it skipped the directive and closed open directives as done (`observed-gone`).

## Schema (no new field, state or event)
- `confirmedAbsent(obs)` (resources/decisions.ts), pure: true only for `present === false` and `busyReason !== 'unreachable'`. A failed read (null) is false.
- Directive states and events are unchanged (`DIRECTIVE_TRANSITIONS` already has requested -> done on `observed-gone`).

## Transitions
| When | Who | Condition | Result |
|---|---|---|---|
| sweep 1: external lease granted -> expired | resources (one transaction) | holderKind external | the same transaction opens directive `lease-expired` (requested, blocks the resource) |
| sweep 2: after the observe | resources | confirmedAbsent | directive of that lease requested -> done (`observed-gone`) |
| sweep 2 | resources | observe failed, unreachable, or present | directive stays requested (ack timeout -> escalate as before) |
| sweep 3: open directives | resources | confirmedAbsent | observed-gone as before; otherwise unchanged |
| not-started revoke (never started) | resources | any | no directive: the holder never started, so no old worker uses the resource (reason for leaving M5 out here) |
Behaviour change: an expiry of an external lease whose resource is gone now leaves a `done` directive row (before: none). Unreachable machine: the directive is kept (before: skipped).
