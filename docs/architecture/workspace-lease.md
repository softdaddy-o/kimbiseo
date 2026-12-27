# Workspace lease: one authority for who uses a workspace (#1968), and the machine in "Running now" (#1969)

## Executive Summary

- Goal: a KimBiseo run and an external worker can see each other on one workspace, and the report names the machine of every running row.
- Scope: one new option on a workspace entry of `machines.json`; one resource file per physical workspace; a dispatcher check and lease at run start, a lease release at every end of a run; a claim hint; the machine on every running row (CLI text and JSON, so the web). `kim placement` and the web Dispatcher page show the resource and its holder. No new store, no new command for the worker.
- Impact: an entry without the option behaves as today.
- Risk: a lease that is never released holds a workspace shut. The ends are defined in section 3.

## Non-Obvious Decisions

- **The authority is the resources ledger, as for the editor.** `kim grant list` already shows who holds what. The option only names which resource guards an entry.
- **The resource is a physical workspace, not a project.** `P-a` and `P-b` map to the same P4 client on one PC. Both entries name the same resource id, so a run of either project and an external worker contend for one lease.
- **Look first, then ask.** The dispatcher reads the leases of the resource (no write) and passes the task over when any lease is granted or waiting. Only a free workspace is asked for. A waiting external request is therefore never jumped (a request that waits on another resource can be overtaken by a later request; reading the queue first avoids that).
- **One request id per run.** The lease request is keyed by the run id (`ws:<runId>`), so a retry in a later round, which has a new run, is a new request, never the closed id of an earlier one (resources R9).
- **No preemption.** A held lease is never taken from a run or from a worker. The resources module's own rules apply.
- **Fail open.** When the resources module cannot answer, the run starts without a lease, the trace says `workspace-lease-unknown` and the report names it. A rejected request (`unknown-resource`, `inactive`, `no-authority`) counts as "cannot answer" and says which reason in the trace. Decided (D1, #2000, 2026-12-14, coordinator session): this stays fail-open also for the occupancy v2 bundle start (`occupancy-v2.md`). A resources outage must not stop every automatic start; the cost is a possible double use while it lasts, so every such start leaves the trace and one owner notice. This is the one place that records the decision.
- **What this does not do.** It cannot stop a person or tool from touching the workspace without asking: it gives one place to ask and see who holds it. The existing workspace guard ends a run that sees foreign opened files, so a bypass is caught there (section 5).

## 1. Data

| Field | Where | Type | Meaning |
|---|---|---|---|
| `resource` | `machines.<m>.workspaces.<key>.options.resource` | string, optional | The resource id that guards this workspace. Absent: no lease. The entry schema keeps `options` open and the plugins ignore unknown keys, so the key needs no schema change. |
| `busyOn` | `machines.<m>.workspaces.<key>.options.busyOn` | string array, optional | More resource ids whose lease (`granted` or `requested`) makes WL0 pass the workspace over. WL0 reads them; since occupancy v2 (stage 3c, option `atomicWorkspaceBundle`, on by default) the run also requests them together with the workspace resource in one `resources.request` (all `exclusive`, all granted or none), and WL4/WL6 keep them alive and release them with the run. An id that no resource file names is found before a run is made (`startResourceCheck`, default `block`: the task is passed over as `workspace-config` and one trace `dispatcher.workspace.config_invalid` is written). Without `atomicWorkspaceBundle` a run never requests them. Use it for the resources that people use together with the workspace (for example the build tool and the editor of that PC), so a worker that holds those but did not ask for the workspace is still seen (the #1966 incident, 2026-12-14). Absent: only `resource` counts. Read only with `options.resource` set; ids are matched exactly (a lease on a parent such as the machine resource is not seen). |
| the resource | `resources.d/<id>.json` | `ResourceDef` | id `<machine>.workspace.<name>` (for example `pc.workspace.acme`, `pc` being the machine prefix the live files use). `plugin: machine`, `match.reach: {kind: local}`, `capacity: 1`, `readCapacity: 1`, `startWithinMin: null`, `userProtected: false`, `reclaimMode: on` (the default). No `machine` field: a resource with one needs an authority row for that machine, which no production code writes (`no-authority`); the live files group by id prefix and so does this one. `kind` stays the plugin default. The id rule keeps it clear of `pc.acme.*` (overlap is by dot prefix: a lease on `pc` blocks every `pc.*`, which is the intended machine-wide lock). |
| the lease of a run | `leases` row | `LeaseView` | holder `{key: <runKey>, taskId, kind: 'run', runId}`, `mode: exclusive`, `requestKey: ws:<runId>`, `ttlSec` = the run's time limit + 600 s, priority 0. |
| the lease of a worker | `leases` row | `LeaseView` | `kim grant request --resource <id>`: holder `external`, session grant (no time limit of its own). Ended by `kim grant release`, by the owner, or by reclaim (R11: `reclaimMode` not `off`, so a grant whose `etaMin` has passed and whose holder sent no heartbeat for the inactive time is reclaimed and the workspace frees). |

Only a `work` run whose workspace entry names a resource takes a lease. A judgment run has no workspace.

## 2. Transitions

| # | Event | Who | Condition | Effect |
|---|---|---|---|---|
| WL0 | candidate check | dispatcher, before the token reservation | the entry has `options.resource` | read `leases({resourceId})` for the resource and for each id in `options.busyOn` (no write). Any lease `granted` or `requested`: pass the task over (`workspace-busy`, detail = the holder key, shown as the holder id), nothing reserved. The read failing counts as WL3. |
| WL0b | candidate check, after WL0 | dispatcher, before the token reservation | `resources.uncheckedFor` names a resource of the start set whose last check is too old (grant-decisions.md 9.4) | the check runs beside the rounds; the task is passed over (`resource-check`): no run, no reservation, no busy pause. The end of the check starts the next round. A call that fails: go on to WL1 |
| WL1 | run reserved | dispatcher | WL0 found none, the token reservation and `sessions.reserveRun` succeeded | `resources.request` with `ws:<runId>`, the run's holder and `ttlSec`; the needs are the workspace resource and every `options.busyOn` id (occupancy v2, all `exclusive`). Granted: go on to `sessions.start`. |
| WL2 | request not granted | dispatcher | the request came back with a lease still `requested` (another holder won between WL0 and WL1) | `resources.release` of the request; token reservation released; the run cancelled with reason `workspace-busy`; the cancel stores `endCause: workspace-busy` on the run (sessions `cancel` `cause`), so the count of failed starts (`neverStarted`) skips it and the task is not sent to a judgment wait; the task stays `ready`. S2: the task keeps its place in the order (lane, priority, creation time) for the minute of its cooldown, and a task behind it in that order does not take the same workspace meanwhile (queue reason `workspace-queued`); tasks for other workspaces are not held back. The place is memory only: a restart forgets it, which costs one round of fairness and never a start. |
| WL3 | no answer | dispatcher | the read or the request fails, or is rejected (`unknown-resource`, `inactive`, `no-authority`) | go on without a lease; trace `workspace-lease-unknown` with the reason; the report shows a warning. |
| WL4 | run alive | dispatcher | each round, for every live `work` run that holds a lease | `resources.heartbeat` without caller (allowed for a run holder). |
| WL5 | start failed | dispatcher | `sessions.start` fails, or the run start is rejected by the ledger (V4) | `resources.release` of the lease of the run at once. Every other end of a run (ended, lost, cancelled) is released by WL6 within one round, because a lost or cancelled run has no code path of its own that the dispatcher sees at that moment. |
| WL6 | each round | dispatcher reconcile | a lease with `holderKind: run`, state `granted` or `requested`, on a `workspace` resource or on a resource named in `options.busyOn` (occupancy-v2.md N1: the whole `ws:<runId>` request key is followed, WL4 heartbeats it the same way; option `occupancyBundleLeases: false` restores the workspace resources only), whose `runId` is not a live run (or is null and older than one round) | `resources.release`. Covers a crash between the request and the release; a queued request of a dead run is withdrawn before it is granted. The resources query filters by state and resource only, so the dispatcher filters `holderKind` and `runId` itself. |
| WL7 | expiry | resources module | `expiresAt` passed with no heartbeat | the module's own rule (expired). Bounds a lease whose release was lost. |
| WL8 | worker asks | external worker | `kim grant request --resource <id>` | granted when free; otherwise it waits (hold reason `resource-lock`). While it waits or holds, WL0 passes the dispatcher over. |
| WL9 | claim | `kim claim` | not in this unit (built later if the owner wants the hint). The worker asks with `kim grant request --resource <id>`; `kim grant list` and the report show the holder. |
| WL10 | resume | dispatcher settle | a `reserved` run found after a crash: the task must still be for `kim` (else the run is cancelled); then `requestStatus` of `ws:<runId>`: `held` starts it, `open` withdraws the request and cancels the run (as WL2), `ended` cancels it, no request asks now with the same key (the crash came before WL1), after WL0b: while a machine of the start set has no recent check the run stays `reserved`. A run undone because a check was missing gets no cooldown; a status that cannot be read starts it without a lease (WL3). Option `atomicWorkspaceBundle: false` keeps the old resume (start with no check, except the executor). |

The start crosses tokens, resources and sessions with no single transaction. The order is: WL0, tokens reserve, `sessions.reserveRun`, WL1, `sessions.start`; each later failure releases the earlier steps in reverse. The token release of a failed try is the existing one (`release:<runId>`); the leak of a repeated run key that the review found in the token release is not changed here.

PASS_OVER gets the text for `workspace-busy`: "The workspace is in use by another holder." (report and web labels follow the CLI).

## 3. Why this cannot repeat, and what can

- Runs 1966 and 1851 died because the run held nothing and the worker could not see the run. With WL1 and WL8 both hold one lease, so the worker sees the run and the dispatcher sees the worker.
- A worker that opens files without asking is not stopped. The claim text (WL9) and the report make it hard to miss; the existing workspace guard catches the bypass.
- A lease that outlives its run: WL5 (normal), WL6 (dead run, each round), WL7 (bounded by `ttlSec`).
- A run that outlives its lease: WL4 extends it every round while the run is live.
- A dead worker's grant: reclaim (R11) after its estimate and its silence; until then runs wait on `workspace-busy`, and the owner can `kim release` it.
- Cost: a request runs the grant pass that observes the resources that have waiting leases. WL0 keeps most rounds free of any write; only a free workspace asks.

## 4. #1969: the machine in "Running now"

| Worker of the row | `machine` | Source |
|---|---|---|
| KimBiseo run | the placement machine id; on the local machine the local machine id (`placement.machineId`), which the run row leaves empty today | filled by the report input, not left null |
| judgment run | the same as a KimBiseo run | as above |
| external claim (`session`, `person`, `owner`) | the machine ids (as `kim grant list` names them) of the granted leases of the claimed task, sorted, joined with a comma; `no machine` when none | `resources.machines` (already read by the report): leases whose `taskId` equals the run's task. The bare principal id of a grant holder does not equal `claimedBy`, so the join is by task; `kim grant request` defaults the grant's task to the caller's claimed task. |

The JSON `machine` of a running row is always a string; the CLI prints `on <machine>` for every row. The two naming schemes stay as the files give them (`pc` for a resource machine, `home-pc` in `machines.json`); the report does not translate them.

## 5. Decided by the owner (2026-12-13)

1. No check in the P4 workspace plugin: the existing workspace guard already ends a run that sees foreign opened files, and the owner does not want prevention checks that slow work down.
2. The owner's own interactive work does not request the lease. Known gap: a lease held by nobody does not show that the owner is working there.

## 6. Not in this unit

- Read leases on the workspace (a reader does not need one).
- Preempting a holder.
- A lease for the run folder of a task with no mapped workspace.
- A workspace on a linked machine (its `reach` is not local; one resource per workspace there needs its own probe).
