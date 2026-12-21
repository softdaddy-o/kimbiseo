# M8 occupancy, wait, and result contracts

## Purpose

Keep occupancy, waiting, and result arrival states in one ledger so screens and LLMs do not create parallel state.

## Schema

| record | fields | allowed values | source of truth |
|---|---|---|---|
| `Occupancy` | `id`, `taskId`, `resource`, `holder`, `state`, `evidenceRef`, `leaseUntil`, `releasedAt` | `state`: `requested`, `granted`, `active`, `idle`, `released`, `expired` | ledger occupancy row |
| `Wait` | `id`, `taskId`, `kind`, `condition`, `resolver`, `deadline`, `onExpire`, `state` | `state`: `open`, `resolved`, `expired`, `cancelled`; `onExpire`: `expire`, `cancel`, `hold` | ledger wait row |
| `ResultArrival` | `taskId`, `artifactId`, `arrivedAt`, `reportedAt`, `state` | `state`: `arrived`, `reported` | ledger artifact/result transition |

`occupancyOf` and screens are derived from these ledger rows. Derived values are not stored or used as state predicates.

## Transition table

| when | who | condition | transition |
|---|---|---|---|
| resource admission | ledger code | resource is free and request is valid | `Occupancy requested -> granted` |
| first evidence or heartbeat | holder session through ledger | grant is current | `granted -> active` |
| evidence becomes stale | ledger code | staleness threshold reached | `active -> idle` |
| lease deadline | ledger code | `leaseUntil <= now` | any live state -> `expired` |
| reclaim policy | owner or coordinator through ledger | idle occupancy is reclaimable | `idle -> released` |
| wait condition observed | ledger code | condition evaluates true | `Wait open -> resolved` |
| wait deadline | ledger code | deadline reached | `Wait open -> expired` |
| explicit cancellation | owner or coordinator through ledger | cancellation is authorized | `Wait open -> cancelled` |
| artifact accepted | ledger code | result artifact is present and valid | `ResultArrival arrived -> reported` |

All other transitions are rejected. Each transition is atomic, emits the existing trace event, and is idempotent for the same row version.

## Implementation slice

`packages/core/ledger/src/m8-occupancy.ts` contains typed records, closed value sets, and pure transition predicates. `m8-occupancy.test.ts` covers terminal boundaries and the valid path for each state machine. Persistence, migration, and result submission wiring remain subsequent slices after the owner promotes #2089 and creates child tasks.
