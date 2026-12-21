# A grant that nobody uses is taken back by the server (#2089)

Status: built (this document is the design and the record). Code: `packages/core/resources` (`decisions.ts`: `DEFAULT_START_WITHIN_MIN`, `reclaimableOf`, `machineIdle`; `index.ts`: the queue-silence and inactive-warning sweep steps (section 6), `releaseAsOwner`, the `machineIdle` query), tests `packages/core/resources/test/lease-reclaim.test.ts` and `apps/cli/test/grant.test.ts`.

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
- **Superseded 12-19 (section 6): a queued request is judged by its own liveness.** The first version cancelled the queued requests of a holder string whose grant the server ended for silence. A holder string is not an identity (in-process subagents share one session id), and it cancelled a live request. Each request is now judged by its own waiter (a heartbeat on the queued lease, else its age).
- **One enum addition, two values, no new state.** The lease states stay `requested | granted | revoked | expired | released`. The end reasons gain `holder-gone` and `owner-released` so a person reading `kim grant status` sees why. An end reason is a label on an existing end, not a state; no transition guard reads it.

## 1. Schema

| Name | Kind | Source of truth | Value |
|---|---|---|---|
| `lease.startBy`, `lease.heartbeatAt`, `lease.startedAt`, `lease.etaMin`, `lease.grantedAt` | stored (existing) | resources leases | unchanged |
| `lease.endReason` | stored (existing enum) | resources leases | adds `holder-gone`, `owner-released` (contract `LeaseView.endReason`, storage enum, `LEASE_TRANSITIONS`) |
| start limit of a lease | derived (stored as `startBy` at grant time when it exists) | `startByOfLease`: the stored `startBy`, else `grantedAt` + `startWithinOf(resource, lease)`, so a grant made before the default existed is judged by the same rule | resource `startWithinMin` if set; else the module default `startWithinDefaultMin` (30; the host environment `KIM_GRANT_START_WITHIN_MIN` overrides it) for a run holder or a normal session lease, whatever the resource id; none for a person, the owner, user, fast-track and service leases |
| reclaim mode | derived | resource definition `reclaimMode` | `off`, `warn` or `on`; absent is `on` (section 7; the earlier boolean `reclaimable` is removed, `reclaimable !== false` is `on`) |
| machine of a resource | derived | resource id up to the first dot | `pc` for `pc`, `pc.editor` |
| machine last-use time | derived | leases | the newest of `startedAt`, `heartbeatAt`, and, for a run holder, `endedAt`, over the leases of the machine's resources |
| idle hours | derived | leases | now minus the machine last-use time; 0 while a run holds the machine; unknown when nothing was ever seen |
| idle thresholds | config | `health.json` rule for `resources.machine_idle` | yellow 6 h, red 72 h (single source; the resources module holds none) |

## 2. Transition table: lease events added or changed

| From | Event | To | Who | Condition | End reason | Notes |
|---|---|---|---|---|---|---|
| granted | `not-started` (existing) | revoked | sweep (server) | `now >= startBy`, no `startedAt` and no `heartbeatAt` | `not-started` | now fires for every resource (limit 30 min), after the existing warning notice 5 min before; one event `resources.lease.revoked` with reason `not-started` |
| granted | `reclaim` (existing) | released | sweep (server) | past `grantedAt + etaMin`, liveness `idle` or `gone`, resource `reclaimMode` not `off` (section 7), no user lease on the machine, phase not critical, no open job | `inactive` | now reachable for every normal session lease; `unknown` and `alive` never reclaim |
| requested | `holder-gone` (new) | released | sweep (server) | (changed 12-19, section 6) the request's own waiter has been silent for `queueMaxSilentMin`; not because of another lease of the same holder string | `holder-gone` | one event `resources.lease.holder_gone` (reason `queue-silent`) |
| granted | `owner-release` (new) | released | owner or coordinator (`releaseAsOwner`) | any granted lease | `owner-released` | event `resources.lease.owner_released` with `reason` (required, 1 to 500 characters) and the acting principal; a leftover process is recorded as in `release`; the contract-protection check of `release` is not applied (the owner overrides it) |
| granted or requested | `return` or `withdraw` of every open lease of one run-held key (`releaseBundle`, added 12-20, #2089 U8/U7 M3) | released | the resources module for the dispatcher, no caller | all open leases of the key, held by a run only; one other holder refuses the call and nothing changes | as `release` | one transaction, event `resources.lease.released` per lease with `bundle` in the inputs; leftover processes recorded as in `release`; a repeat answers ok with an empty list |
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

## 6. Correction (12-19): a queued request is judged by its own liveness; a warning before an inactive reclaim; a long job keeps its lease

What went wrong, from the ledger: one grant of session `S` was reclaimed `inactive`, and in the same transaction a queued request of the same holder string was cancelled `holder-gone`, while `S` was alive and requested and heartbeated another grant 20 minutes later. The holder string is not an identity: in-process subagents share one session id, so one request's silence says nothing about the session or about its other requests.

### 6.1 Schema

| Name | Kind | Source of truth | Value |
|---|---|---|---|
| `lease.heartbeatAt` of a `requested` lease | stored (existing field, new writer) | resources leases | set by `heartbeat` from the holder or an actor, the same caller rule as for a granted lease; `grant wait` sends it on every poll |
| waiter silence | derived | `heartbeatAt`, else `requestedAt` | now minus the newer of the two; an unparseable timestamp makes it unknown (null) and the request is kept (fail-open) |
| `queueMaxSilentMin` | module option | resources options | default 240 |
| `inactiveWarnLeadMin` | module option | resources options | default 5 |
| lease notice `inactive` | stored (existing `notices` list, new kind) | resources leases | `{kind: 'inactive', at, ignoredAt}`, written once per lease |

Removed: the holder-wide cancellation (`cancelQueueOfDeadHolder` by holder string). Nothing infers a request's state from a sibling grant.

### 6.2 Transitions

| From | Event | To | Who, when |
|---|---|---|---|
| `requested` | `heartbeat` | `requested` (only `heartbeatAt` changes) | the holder or an actor; refused for any other caller |
| `requested` | `holder-gone` (end reason `holder-gone`) | `released` | the sweep, when the request's own silence is over `queueMaxSilentMin` and the module could read it (a lease row always can); never by another lease's end |
| `granted` | (notice) | `granted` | the sweep, `inactiveWarnLeadMin` minutes before the moment R11 could reclaim it (the later of `dueAt` and the newest sign of use plus `inactiveMin`), once, and only if the shared R11 predicate (`decideReclaimAt`, the function the sweep reclaims with) answers `reclaim` for that moment, so a lease R11 protects (critical phase, open job, user lease on the machine, `reclaimable: false`, process evidence, unknown liveness) is never warned; same channel as the `unstarted` notice: the notice on the lease (`kim grant status`), a trace event `resources.lease.inactive_warning`, and the health signal |

`holder-gone` now means "the request's own waiter has been silent past the queue limit"; it is not a statement about the session. No enum value is added.

`kim grant wait` beats the requested leases of its snapshot, about once per 60 s. The snapshot is re-read at every poll and all leases of one request are created together, so a lease missing from one snapshot is beaten on the next; this is accepted, no server-side beat by request key is added.

### 6.3 Contract for a long job (the machine resource shows no process): `kim grant keepalive`

A machine resource has no process evidence of its own, so a build that runs for an hour is invisible to the server unless something beats for it. The caller starts the job and then `kim grant keepalive <request> --pid <job pid> --detach`: a small background process beats the granted leases of the request every minute while the job process exists, and stops when it ends. No agent turn is needed and no console window opens (the background process is started detached and hidden, `windowsHide`). A lease whose job has no keepalive and no heartbeat is reclaimed after `inactiveMin` past its estimate, after the warning above; a caller that expects a longer job still says so in `etaMin` at request time.

Schema (nothing is stored on the server; the keepalive is a client that speaks the existing `heartbeat`):

| fact | kind | source | value range |
|---|---|---|---|
| `--pid` | argument | the caller | positive integer; the job process |
| job birth | derived once at start | `processStartTime(pid)` | epoch ms, or unreadable (null) |
| job state | derived each tick | `processState(pid, birth)` | `alive`, `dead`, `unknown` (a pid that exists but whose birth could not be read or compared) |
| `--interval` | argument | the caller | seconds, 10 to 300, default 60 (the quiet window is `inactiveMin`, 30 min by default, so a minute is far inside it) |
| `--max-minutes` | argument | the caller | 1 to 1440, default 720: the longest the keepalive runs on a job it cannot read (unknown) |
| heartbeat | existing command | resources `heartbeat` | the same caller rule as `kim grant heartbeat`: the owner or a registered actor of the lease; `--phase` and `--job-open` are not touched |

Transition table (one tick, in order; the loop starts with a tick at once):

| step | condition | action | next |
|---|---|---|---|
| 1 | the request has no granted lease (ended, released, revoked) | stop, reason `lease-ended` | end, exit 0 |
| 2 | job state `dead` | no beat, stop, reason `job-exited` | end, exit 0 |
| 3 | job state `alive` | beat every granted lease of the request | sleep `interval`, tick |
| 4 | job state `unknown` | beat as in 3 (fail-open: a job that cannot be read is not declared dead, and the lease is not left to be reclaimed because of it) until `max-minutes` since the start, then stop, reason `unreadable-job-limit`; the sleep is clamped to that limit, so the stop is at the limit and not one interval after it | as 3, or end, exit 0 |
| 5 | a beat is refused by the server (`not-owner` and the like, not a missing lease) | stop, reason `refused` | end, exit 1 |
| 6 | the status read or a beat fails by transport (server down, timeout) | ignore, keep the schedule (the server's silence is not the job's) | tick again after `interval` |

Pid reuse: the birth read at start is compared at each tick, so a pid taken by another process after the job ended reads `dead`. When no birth can be read the state is `unknown` and step 4 bounds it. Without `--detach` the same loop runs in the foreground (for a caller that backgrounds it itself). `--detach` checks once, before it detaches, that the request has a granted lease and the pid exists, and beats every granted lease once in the caller's own name, so the caller rule (owner or registered actor) is enforced there and a refusal is an error with nothing started. It then starts the program again (the built program of the same package, not whatever process runs the command), detached and hidden with no stdio, and prints the keepalive's own pid; a failure there is an error, not a detached process that exits at once.

One keepalive per request: the keepalive takes a file `<home>/keepalive/<hash of the request>.json` (`{pid, born, jobPid}`) with an exclusive create, so two starts at once end with one owner. A second `--detach`, or a foreground run, finds the owner and reports it (`existing: true`) instead of starting another; a file whose owner is dead, was replaced by another process (the start time differs) or cannot be read is stale and is replaced; a file with no readable start time (`born` null), or one whose recorded start time cannot be read now (unknown), counts as live only while its pid exists and the file is younger than a day (the largest `--max-minutes`), so an unknown never locks for ever; when `--detach` is not answered by the new process within 20 s, that process is ended and its file removed, so a failed start leaves nothing behind; the process is touched only when its pid and the start time read right after the start both still match (a recycled pid is left alone, and so is a child whose start time could not be read), and a file is removed only when it names that same pid and start time (the owner's own release too); the owner removes its file when it ends. Nothing kills a process. The loop keeps no backend open between beats: each read and each beat opens one and lets go, so a sleeping keepalive holds nothing and a server that is restarted meanwhile is there again at the next beat (row 6).

### 6.4 `kim grant run`: wait, start and keep alive in one process

A hint is a "please remember" fix: a holder whose wait notice arrives late (the grant came while it was not looking) loses the grant before it has started anything. `kim grant run <key> --session <id> [--timeout <sec>] [--keep] [--interval <sec>] -- <executable> [args...]` closes the gap by structure: one process waits for the grant, starts the command and beats for it, so no agent turn sits between the grant and the start. It needs a running server, as `grant wait` does, and keeps no backend open between calls (each read and beat opens one), as the keepalive does.

Schema (nothing is stored on the server; the command speaks `requestStatus`, `heartbeat` and `release`):

| fact | kind | source | value range |
|---|---|---|---|
| `--timeout` | argument | the caller | seconds, default 600: the longest the wait for the grant lasts |
| `--keep` | argument | the caller | flag: do not release when the command ends (default: release) |
| the command | argument | after `--` | an executable and its arguments, run with no shell; a script host is named as the executable |
| job state | derived each tick | the child process handle | `alive` until it exits, then `dead` (the handle is the source, so pid reuse cannot arise) |
| beat | existing `heartbeat` | resources | `phase: working`, `jobOpen: true` while the command runs, so R11 protects the lease even when a beat is lost; a final beat sets `phase: idle`, `jobOpen: false` |
| lock | the keepalive file of 6.3 | `<home>/keepalive/` | owner = this process; a keepalive for the same request already running refuses the run |

Transition table (one run of one command):

| step | condition | action | next / exit code |
|---|---|---|---|
| 1 | the keepalive lock of the request is held by another live process | nothing is started | end, exit 2 |
| 2 | wait: the request is unknown | nothing is started | end, exit 2 |
| 3 | wait: the status cannot be read until the timeout, or the timeout passes with the request still queued | nothing is started | end, exit 4 |
| 4 | wait: the request ends without a grant (withdrawn, superseded, released, revoked) | nothing is started | end, exit 5 |
| 5 | wait: granted (the return counts as the start, as in `grant wait`) | start the command, hidden, stdio inherited | step 6 |
| 6 | the command cannot be started (no such file) | final beat, release unless `--keep` | end, exit 127 |
| 7 | the command runs | beat every interval with `jobOpen: true`; a failed read or beat by transport is ignored (the schedule goes on) | until step 8, 9 or 10 |
| 8 | the command exits | final beat (`jobOpen: false`), then release unless `--keep`, of the lease ids seen when the grant arrived (not of a read at the end, so a server that is down then cannot turn "give back at exit" into "give back nothing"): `contractProtection: free`, outcome `ok` for code 0, else `fail`; a failure by transport is tried again after 1, 2, 4, 8, 15 and 30 s, a refusal by a rule is final; if it still fails the exit says `not released` and the inactive rule (R11) takes the lease back; lock removed | end, exit = the command's code (128 + n for a signal) |
| 9 | the grant ends while the command runs (reclaimed, released by the owner, a rule refusal) | the command and its children are stopped at once (`stop`), so nothing runs under no grant; a grant that has ended has nothing to give back | wait for step 8 (bounded by the end of the stopped command), exit = 6 (`grant-ended`), not the command's code; a stop signal still wins (130/143) |
| 10 | this process gets SIGINT or SIGTERM while the command runs | the signal ends the command and its children (its own child, by pid, while it is alive), then as step 8 with outcome `aborted` | end, exit = 130 / 143 |
| 11 | this process gets SIGINT or SIGTERM while it waits for the grant, or at the moment the grant arrives | the wait is cancelled, the request is withdrawn (its open leases are given back with outcome `aborted`, tried again like step 8), the command is never started | end, exit = 130 / 143 |

If this process is killed hard, the beating stops and R11 reclaims the lease after `inactiveMin`; an orphaned command cannot be prevented from here and is not hidden: the lease event says `inactive`. The existing `kim grant keepalive --pid` stays for a process that already runs; `grant run` is for work that starts under the grant.

## 7. `reclaimMode`: a resource can warn before it reclaims (12-20)

Why: switching R11 on for a resource that has never been reclaimed (the editor, whose log decides `idle`) must first show what it would end, on real leases, without ending any. A boolean cannot say that.

### 7.1 Schema

| Name | Kind | Source of truth | Value |
|---|---|---|---|
| `reclaimMode` | config | resource file (`ResourceDef.reclaimMode`) | `off` (never reclaimed), `warn` (the sweep computes the real R11 decision and only says what it would do), `on` (the sweep reclaims). Absent: `on` |
| `reclaimable` | removed | | A resource file that still has it is a configuration error: `reclaimable was replaced by reclaimMode ("off" for false, "on" for true)`. One fact, one field: no second spelling is read |
| lease notice `would-end` | stored (existing `notices` list, new kind) | resources leases | `{kind: 'would-end', at, ignoredAt: null}`, written once per lease in `warn` mode |
| trace event `resources.lease.would_end` | event | trace | inputs `resourceId`, `holder`, `liveness`, `etaMin`; written with the notice |
| health signal `resources.would_end` | derived | granted leases with a `would-end` notice | the count; informational: always level ok (a warn period is intended), so it cannot turn `kim health` yellow by itself. It could turn yellow only when a would-end lease's holder is later confirmed alive (a wrong idle); that is not computable today, so it stays informational |

The contract `resources` goes to 2.10.0 (notice kind, `ResourceDef.reclaimMode`).

### 7.2 Transitions

| Mode | Who | Condition | Result |
|---|---|---|---|
| `off` | any | | `exempt`: never reclaimed, never warned (as `reclaimable: false` was) |
| `on` | sweep | R11 holds (`reclaimDecision` answers reclaim) | the lease ends `inactive`, as before |
| `warn` | sweep | the same R11 predicate answers reclaim | nothing ends; once per lease the notice `would-end` and the event `resources.lease.would_end` are written; the lease stays granted; the sweep report counts it in `wouldEnd` |
| `warn` | sweep | R11 does not hold | nothing is written |
| `warn` | the inactive warning (section 6) | | not written: the holder is not about to lose the lease; `would-end` is the only notice |
| any but `off` | an explicit `reclaim` command (a coordinator or the owner) | R11 holds | the lease ends: a person asked for it, the mode governs only what the sweep does by itself |

One predicate (`decideReclaimAt`) serves `on` and `warn`, so a `would-end` trace says exactly what `on` would have done.

### 7.3 Migration of the configuration (same unit)

`kim config migrate` (the existing command, with `--dry-run`) rewrites a `reclaimable` in `resources.d/*.json`: `true` becomes `on`, `false` becomes `off`, and a `reclaimMode` already in the file wins. Every changed file is copied to `<home>/config-backups/<time>/` first, then written beside itself and renamed over the original. The loader refuses a leftover `reclaimable` with a message that names the replacement and the command, so no file is silently ignored and no machine (another checkout, a restored backup) is left on a hand edit. A deploy runs the command right after the build, in the same shell command, so the window in which `kim` refuses the old files is the time of that one command. The health signal `resources.would_end` counts only leases whose resource is `warn` now.

### 7.4 Tests

Each row of 7.2 (including `warn` with a holder that is alive: no notice; the notice is written once over two sweeps; the explicit `reclaim` ends a `warn` lease), the loader error for `reclaimable`, and the health signal (count, level ok).
