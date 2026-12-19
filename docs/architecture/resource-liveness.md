# Resource liveness: one protocol to decide whether a holder still uses a resource

Status: design for review, no code yet. Task #2089 (chair direction, thread entry 17443). Related: [occupancy-v2.md](occupancy-v2.md), [grant-idle-evidence.md](grant-idle-evidence.md) (IE1, never implemented; this design absorbs it), [grant-decisions.md](grant-decisions.md) R5, R8, R11.

## Executive Summary

- Goal: the resource manager decides "is this lease still in use" from one interface that every resource plugin implements, instead of scattered rules (`present`, `activity`, `heartbeatAt`, `busyReason: unreachable`).
- Scope: one optional plugin method `liveness`, one pure derivation of four states (`alive`, `idle`, `gone`, `unknown`), and the consumers that already exist (R11 reclaim, directive close, `occupancyOf`). A plugin that does not implement it is read through its existing `observe`, so nothing breaks.
- Impact: contracts (`ResourcePlugin`, new types), resources module (reclaim and directive code read the derived state), editor plugin (new signals). No new stored field, state or enum.
- Risk: a long job whose use is invisible to the plugin would read `idle` and be reclaimed. Mitigation: use that cannot be read is `unknown`, never `idle`; `unknown` never ends anything (fail-open, R5); the first rollout is `warn` (IE1 switch `KIM_ACTIVITY_EVIDENCE`).

## Non-Obvious Decisions

1. The plugin reports facts, the module derives the state. A plugin never says "idle" itself; it says whether the process exists and when use last happened. One table (section 3) turns facts into a state, so two plugins cannot disagree on what "idle" means.
2. "Alive but use unreadable" is `unknown`, not `alive` and not `idle`. A reader that cannot tell busy from idle must not reclaim (R5) and must not claim use either.
3. The holder's keepalive is not a plugin signal. The module combines it: `lastUse = max(plugin.lastUseAt, lease.heartbeatAt, lease.grantedAt)`. Plugins stay independent of the lease.
4. `gone` is only a confirmed absence: the process check ran and found no matching process of this lease. An unreachable machine is `unknown`. This is M6 (`confirmedAbsent`) restated as one row of the table.
5. A relaunched editor is a different process. A lease records the processes it works with as (pid, bornAt); a new editor with another pid or birth time does not make the old holder `alive`. An editor the chair closed reads `gone`.

## 1. Interface

```
ResourcePlugin.liveness?(def: ResourceDef, subject: LivenessSubject): Promise<LivenessReading>

LivenessSubject {
  processes: Array<{ pid: number; bornAt: string }>   // the lease's own process record (D6); empty: the default adapter counts no activity (D6); a plugin's own liveness may match at def level
  since: string                                         // lease grantedAt: evidence older than this is not the holder's
}

LivenessReading {                      // facts only
  process: 'present' | 'absent' | 'unreadable'        // is a matching process there. 'absent' only when the check ran
  useReadable: boolean                                  // at least one use signal could be read
  lastUseAt: string | null                              // newest use evidence (ISO UTC) among readable signals, null: none seen since `since`
  signals: Array<{ name: string; readable: boolean; at: string | null; kind: 'direct' | 'proxy' }>   // for trace and for the owner to read
}

livenessState(reading, now, quietMin, heartbeatAt): 'alive' | 'idle' | 'gone' | 'unknown'     // pure, in resources/decisions.ts
```

Default for a plugin without `liveness` (`livenessFromObservation`, pure): `process = obs.present ? present : (obs.busyReason === 'unreachable' ? unreadable : absent)`; `lastUseAt` from `obs.activity` entries of the lease's own pids (same-birth check as R11 uses now; no process record: no activity counts; activity older than the grant time `since` is read but adds no use); `useReadable` = at least one such entry with `lastAt` not null. A plugin with a failed or timed-out read gives `unreadable` (the existing observe-failure path).

## 2. Schema

No stored field. `quietMin` is an optional number in the resource file. Absent: the manager's `inactiveMin` (30), so a resource that sets nothing behaves as R11 did before this design; the chair's 5 minutes is the value the editor resource file sets in L5 next to the existing `reclaimable`, `startWithinMin`. IE1's `activityEvidence` is dropped as a separate config: its `processes` and `files` become the signals of the generic `process` plugin's `liveness`, and `quietAfterMin` is `quietMin`.

## 3. State derivation (the one table)

| process | useReadable | newest use vs now | state | who may act on it |
|---|---|---|---|---|
| absent | any | any | `gone` | directive may close as done (observed-gone); lease of a dead holder may end by owner/M8 request |
| unreadable | any | any | `unknown` | nobody ends anything; trace `liveness.unknown` |
| present | false and no heartbeat in window | n/a | `unknown`, or `idle` when the holder is expected to keep the grant alive (R11: heartbeat is the keepalive channel, silence past the window is evidence) | nobody ends anything on `unknown` |
| absent | any | fresh keepalive (inside the window) | `unknown` | the process check and the holder disagree (for example a wrong match in a resource file): nothing ends |
| present | a signal listed unreadable | no fresh use | `unknown` | a signal that could not be read might have shown use |
| present | true or heartbeat | within `quietMin` | `alive` | nothing |
| present | true or heartbeat | older than `quietMin` | `idle` | R11 reclaim may proceed (still needs overdue, not critical, no job open, not user lease) |

`newest use` = `max(lastUseAt, heartbeatAt, grantedAt)`. A holder heartbeat inside the window makes the state `alive` even when the plugin reads nothing.

## 4. How it plugs into what exists (one model)

| Existing logic | Change |
|---|---|
| `confirmedAbsent(obs)` (U3, M6) | becomes `livenessState(...) === 'gone'`; the unreachable rule is the `unreadable` row. Same behaviour, one definition |
| `reclaimDecision` input `lastEvidenceMs`, `readable` | `lastEvidenceMs` = newest use; `readable` = state not `unknown`; `active` = state `alive`; reclaim only for `idle` |
| sweep step 2/3 (directive done on `present=false`) | close on `gone` only |
| `occupancyOf` `Liveness` (`live/unknown/dead/none`) of a run | unchanged vocabulary; a lease row gains `resourceLiveness` = the state above. Mapping for display: alive, idle to live; gone to dead; unknown to unknown |
| `lostClaim` (U4) | unchanged: it is about a session claim's own lease (the session heartbeat), not a resource process. It reads the same four words if a session ever gets a plugin |
| IE1 `activityEvidence`, `startedBy: observed` | replaced by `liveness`; "started" = first `alive` reading at or after `grantedAt` (rollout under the same switch) |

## 5. Transitions (read side, no stored state)

| When | Who | Condition | Result |
|---|---|---|---|
| sweep, per granted lease of a resource | resources | plugin has `liveness` or default adapter | reading, derived state, trace on change only |
| derived state `gone` | resources | directive requested exists | directive requested to done (observed-gone) |
| derived state `idle` | resources | R11 conditions all hold | reclaim as today (warn mode first: trace `would-end`) |
| derived state `unknown` | resources | any | nothing; counts in health signal `resources.liveness_unknown` |
| derived state `gone` | read model | lease granted, holder kind external | `occupancyOf` row `orphaned`; owner sees it (U2); ending it is an owner request (M8, U5) |

## 6. Unreal Editor plugin (`app-editor`): signals, from evidence on this machine

Checked 2026-12-18 on the chair's PC (the game client's `Saved/Logs`).

| Signal | Reads | Kind | Evidence and limit |
|---|---|---|---|
| process | `UnrealEditor.exe` with `-project` / path matching the def, pid + birth time | direct | exists in the editor plugin (`listEditorProcesses`); birth time tells a relaunch from the old process |
| cpu series | CPU time delta per process | proxy | exists (`activity.lastAt`); an idle editor still uses some CPU (render, EOS), so a small delta must not count as use: threshold needed, to be measured |
| editor log mtime | `Saved/Logs/<Project>.log` | proxy, weak | measured: the editor log was touched at 14:02:39 by `LogEOSSDK ... ScheduleNextSDKConfigDataUpdate` (every about 340 s) while nothing else ran. mtime alone is noise; only lines outside noise categories (`LogEOSSDK`, `LogStreamline*`, `LogConfig`) may count, or do not use the log |
| MCP activity | per-call time of the editor MCP server | direct | measured: the log shows `LogModelContextProtocol` lines only at start (port 8000, tool registration), none per call. No readable per-call signal exists today. Needs an editor-side stamp |
| user input | `FSlateApplication::GetLastUserInteractionTime` (editor) or Windows `GetLastInputInfo` (machine-wide) | direct (editor) / proxy (OS) | the OS value says the chair is at the PC, not that the editor is used; the editor value is the real one |
| editor-side stamp | an editor-side agent-tools plugin writes `<project>/Saved/<plugin>/activity.json` (the editor's own activity stamp file) `{ lastMcpCallAt, lastUserInteractionAt, pid, bornAt }` every N seconds when it changes | direct | proposed; needs a change in the game client repository (not in this repo); until then the plugin reads only process + cpu |

Result by availability: with the stamp, `useReadable` is true and `idle` follows the 5-minute rule of the chair's example. Without it, the plugin reports `process` plus the CPU proxy; if no signal passes the quality bar, `useReadable=false`, so the lease reads `unknown` (nothing is reclaimed) but `gone` still works. That already fixes the relaunch case: a closed or relaunched editor reads `gone` at once.

## 7. Units and order

| Unit | Content | Depends |
|---|---|---|
| L1 | Contract types, `livenessState`, `livenessFromObservation`; `confirmedAbsent` re-expressed with it; tests of the table | U3 (done) |
| L2 | R11 reclaim and directive close read the derived state; warn mode trace `would-end` | L1 |
| L3 | `occupancyOf` lease rows carry `resourceLiveness`; machines view shows `idle`/`gone` | L1, U2 |
| L4 | Editor plugin `liveness`: process birth match, cpu threshold (measured first), stamp reader | L1; the stamp needs the change in the game client repository |
| L5 | Config: `quietMin` 5 and `reclaimable` for the editor resource, only after `warn` traces; absorb IE1 | L2, L4 |
U5 (owner reclaim) is section 7b and uses `gone` as evidence, so L1 comes before it. Placement in the roadmap: a new milestone after M8, depending on the U1 to U3 results and before U5.

## 7b. Owner reclaim (M8, former U5) decided by the liveness result

Folded in on the lead's direction. The independent review is `reports/2000/m8-reclaim-review.md` (R1 to R15); its minimal transition spec stands. This section only says where liveness enters.

| Step | Rule | Liveness role |
|---|---|---|
| Ask | the owner (a coordinator only on a quoted owner command id) asks to reclaim a request key; reason and evidence required | the reading is shown to the owner first: `alive` warns "this looks in use" and needs the owner to confirm the request again (a reclaim stays an owner decision, never automatic on `unknown`) |
| Stage 1 | one transaction: directive `request` (reason `owner-reclaim`, all leases of the key) opens; lease stays `granted`; the directive blocks the next grant | none |
| Stage 2 end | directive `done` and lease `owner-reclaim` to released in one transaction | evidence for `done`, in this order: derived state `gone` (observed absence of the lease's own process); the holder's `report-done`; the run's confirmed end; else the owner's `owner-confirm-gone` with evidence. A person or service holder has no plugin, so its state is `unknown` for ever and only the owner's confirmation ends it (R7) |
| Automatic path | unchanged R11 sweep | only state `idle` may reclaim; `unknown` and `alive` never do |
| Fence | the lease id is the generation; commands on an ended lease are refused `reclaimed` (R2) | none |

So the same four words drive both paths: the sweep acts on `idle` only, the owner path shows the reading first and asks for confirmation on `alive`, and `unknown` is never ended by code on its own.

As built (decision of the coordination session, 12-19): no new enum and no new directive flow. The owner ends a grant with the existing `releaseAsOwner` (end reason `owner-released`, lease-reclaim.md 2), and the existing `directRelease` stays the way to ask a holder to give a resource back. The stage 1 / stage 2 split with `owner-reclaim` and `owner-reclaimed` is not built. The one addition is the front door `kim grant reclaim <key> --reason <text> [--confirm-alive]`: it reads the liveness of the request key's granted leases (a lease with no reading counts as `unknown`), refuses while any reads `alive` unless `--confirm-alive` and while any reads `unknown` unless `--confirm-unknown` (`idle` and `gone` go ahead), and then calls `releaseAsOwner` with the reason prefixed `owner-reclaim:`. `kim grant release --as-owner` stays for the emergency path without the reading.

## 7c. L2 as built

`tryReclaim` (R11) takes the reading from the plugin's `liveness`, or from `observe` through `livenessFromObservation` (D6 kept: without a process record no activity counts), and `reclaimDecision` takes the derived `liveness` state instead of `lastEvidenceMs` and `inactiveMin`: `unknown` stops it (`unknown`), a protection stops it (`protected`), `alive` stops it (`active`), `idle` and `gone` reclaim. The module calls `livenessState` with `keepaliveExpected: true`, so a plugin that reads nothing (the machine plugin) behaves as before: the holder's heartbeat and the grant time are the evidence. The directive close already uses `confirmedAbsent` (U3).
Behaviour changes, both toward "do not end on a guess": (1) a resource that answers `present: false, busyReason: unreachable` is `unknown`, so its overdue lease is no longer reclaimed (before: reclaimed as silent); (2) a process check that finds nothing while the holder's keepalive is fresh is `unknown` (before: the keepalive kept the lease, the same result). `plugin.liveness` has the same time limit as `observe` (G7); a timeout or error is `unreadable`. No `warn` switch was needed because a resource with no `quietMin` and no `liveness` method decides as before.

## 8. Open questions for the chair

1. May the editor-side agent-tools plugin write the activity stamp (a change in the game client repository)? Without it the 5-minute "real action" rule cannot be met for the editor; only `gone` is.
2. Is the OS-wide input idle acceptable as a weak signal for the editor resource (the PC's user may use another app)? Proposal: no, use it only to protect (`alive`), never to reclaim.

## 7d. L3 as built: liveness on the lease view

- Schema: none stored. `LeaseView.liveness` (`alive|idle|gone|unknown|null`) is derived when `machines()` builds the view, never stored.
- Source of truth: `livenessState` (the one table). Its reading for a read path is `livenessFromObservation` of the resource's stored observation (`present`, `available`, `busyReason` written by the last sweep). A read never runs a plugin.
- Result of the table for the stored facts: absent (seen by a check that ran) = `gone`; unreachable or never observed = `unknown` (M6); present with no stored evidence of use = `unknown`; present with a fresh heartbeat = `alive`. `idle` needs use evidence, which is not stored, so it is only reached by a plugin reading in `tryReclaim`; the view never claims `idle` it cannot know.
- Transition: the value changes only when a sweep rewrites the observation or a heartbeat arrives; no actor writes it.
- Display: `kim machines` held rows add `PROCESS GONE` (or `IDLE`); the report `held` row carries `liveness`.
- Stopgap: none. Open: storing the last plugin reading per lease (so the view can show `idle`) needs a schema version; deferred to L4 with the editor plugin.
