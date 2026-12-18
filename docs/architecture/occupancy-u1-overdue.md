# U1: why an external grant without a deadline was never shown (#2089, 2026-12-18)

## Conclusion
- Cause (verified): the grant in question (01MA0X9SBN01B5KGSEV1SH4PBY) is a session grant (ttlSec 0, expiresAt null, etaMin 60, grantedAt 12-17T05:25Z, no heartbeat, no run).
- The resource `pc` has no `reclaimable` flag (`config/resources.d/pc.json`). `reclaimDecision` ends at its first condition (`!reclaimable`) with `exempt`, so a grant 22 hours past its estimate is never reclaimed automatically. This is designed behaviour: unknown and exempt are never reclaimed.
- Structural defect: nothing showed it. The `overdue` of `kim machines` looked only at `expiresAt` (reports/src/index.ts:541), and a session grant has expiresAt null, so overdue stayed false for ever. `occupancyOf` already knew an etaMin-based overdue (occupancy.ts:116) but no caller used it. The same fact (past its time) was computed in two places in two ways.

## Schema (no new field or state)
| Name | Kind | Source of truth | Value |
|---|---|---|---|
| lease.expiresAt, grantedAt, etaMin, heartbeatAt | stored (existing) | resources leases | unchanged |
| `leaseDueAt(lease)` | derived (pure function) | contracts `lease-due.ts` | expiresAt when set; else grantedAt + etaMin when both exist; else null |
| overdue | derived | `leaseDueAt < at` | boolean, computed by this one function only |
| held row `dueAt` | derived (display) | the function above | ISO or null |

## Transition table
No stored state changes; only reads change.
| When | Who | Condition | Result |
|---|---|---|---|
| `kim machines`, the report and the web page build a held row | read path (code) | granted and leaseDueAt < now | overdue=true; the line shows `OVERDUE since <dueAt>` and that there is no heartbeat |
| sweep 1b R11 | manager | not reclaimable, evidence unknown, or protected | no reclaim, as before (unknown never releases automatically) |
| owner reclaim | owner request | M8 (U5) | out of scope for this unit |

## Tests
- leaseDueAt: expiresAt first, etaMin as the fallback, null when neither exists.
- machines row: a session grant is overdue=true once etaMin has passed, false before; an expiresAt grant is as before.
- The occupancy view's overdue uses the same function (existing tests kept).
