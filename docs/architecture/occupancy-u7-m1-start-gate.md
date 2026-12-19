# U7 M1: the start gate, no work before V4

Status: design for review (12-20), before any code. Part of #2089; finding M1 of `occupancy-v2.md` 8b. Scope of the first build: runs on the local machine. Runs on linked machines keep the old protocol until a second step.

## Executive Summary

- Problem: `sessions.start` launches the worker, and only then the dispatcher applies V4 (`run-start`) in the ledger. If V4 is refused (the executor changed, another claim won, the revision moved), the run is cancelled, but the worker may already have done real work: edits, tool calls, token spend.
- Change: the wrapper can be started with a gate. It prepares everything but does not start the provider process until a `go` marker exists in the run folder. The dispatcher applies V4 between the launch and the marker. A V4 refusal cancels a run whose provider never started.
- Scope: wrapper (one new input file and one exit reason), sessions (`start` option `gate`, new command `open`), dispatcher start path and settle resume, docs. No new lease state, no new task state.
- Risk: the start protocol of the wrapper changes. The gate is off by default in the first deploy (`startGate: off`), then `on` after a measured week; a gated run that is never opened ends by itself.

## Non-Obvious Decisions

- The gate is closed by a file in the run folder, not by a call to the server: a wrapper must not depend on the server being alive after it was launched (the existing wrapper rule), and a marker survives a server restart.
- No `go` within `gateSec` (default 120) ends the run with exit reason `gate-timeout`; the provider process was never started, so nothing happened. This is fail-closed on purpose (the opposite of the usual fail-open rule): a run that nobody opened must not start by itself later, when its V4 may have been refused. The task is not stuck, because the dispatcher's reconcile already finds a run that ended without V4 (rule S1-in-progress, then the run end) and puts the task back.
- The receipt file keeps its meaning (the provider process exists). A gated run has no receipt until `go`; the wrapper writes `gate.json` (`{ wrapperPid, wrapperBornAt, openedAt: null }`) so that the identity check of a live wrapper (pid and birth time) works while the gate is closed.
- A cancel before `go` stops the wrapper only; the cancel path of sessions already writes the `cancel` marker, and the wrapper checks it in the gate loop.

## Schema

| Item | Where | Values | Canonical owner |
|---|---|---|---|
| `spec.gate` | `spec.json` input of the wrapper | `true` or absent; absent means today's behaviour | sessions `start` writes it |
| `spec.gateSec` | `spec.json` | integer 10 to 600, default 120 | sessions option `startGateSec` |
| `go` | marker file in the run folder | exists or not; content is the time it was written | sessions `open` writes it |
| `gate.json` | run folder, written by the wrapper at launch | `{ runId, wrapperPid, wrapperBornAt, openedAt }`; `openedAt` is set when `go` is seen | the wrapper |
| exit reason `gate-timeout` | `exit.json` | the provider process was never started | the wrapper |
| run column | none | the gate state is derived from the files, no stored copy | files (principle: one source) |
| option `startGate` | dispatcher | `off` (default), `on` | host config |

Contract changes: sessions `start` request gets `gate?: boolean`; new command `open {commandId, runId}` answering `{ ok, run, reason }`; sessions contract minor version; the run file format version of the wrapper stays 1 (the new fields are optional and an old wrapper ignores `gate`, so a new server must not gate a run whose wrapper is old: the bundle on a linked machine is checked by version before the gate is used, and the local wrapper is always the server's own).

## Transition table (local run, gate on)

| Step | Who | Condition | Result |
|---|---|---|---|
| G1 start | dispatcher calls `sessions.start {gate: true}` | run `reserved` | run `launching`, wrapper launched with `spec.gate`, `gate.json` written; `start` answers when `gate.json` shows the wrapper alive, not when a receipt exists; status stays `launching` |
| G2 V4 | dispatcher | G1 answered ok | `transition run-start` in the ledger (as today) |
| G3a open | dispatcher calls `sessions.open` | V4 accepted | `go` written; `open` waits for the receipt (as `start` does today), then the run is `running` |
| G3b refuse | dispatcher | V4 refused | `sessions.cancel` with cause `start-refused`; the wrapper sees `cancel` in the gate loop and exits with `cancelled`; no provider process ever existed; the token and lease return as today (M2 order) |
| G4 timeout | wrapper | no `go` and no `cancel` for `gateSec` | exit `gate-timeout`; the run ends `lost` with reason `gate-timeout`; the task is put back by reconcile |
| G5 crash after V4, before `go` | server restart | run `launching`, `gate.json` present, no receipt, V4 applied | settle opens the run (`open` is idempotent: it writes `go` if absent and waits for the receipt) |
| G6 crash before V4 | server restart | run `launching`, gate closed, V4 not applied | the existing S1-in-progress repair applies V4 first (`repairV4`); on acceptance it opens the run, on refusal it cancels (G3b) |
| G7 repeated `open` | any | `go` exists | answers ok with the current run; writes nothing |

`open` on a run that is not gated, or not `launching`, answers `ok: false, reason: status-<s>` and changes nothing.

## Order of work

1. Wrapper: gate loop (checks `go`, `cancel`, `gateSec`), `gate.json`, exit reason; unit tests with the real wrapper file and fake provider.
2. Sessions: `start` with `gate`, `open`, derived gate state, contract and version; tests for G1, G3a, G3b, G4, G7.
3. Dispatcher: use the gate when `startGate: on` at the three start sites (normal start, settle resume, claim of a worker run if any); V4 between start and open; repairV4 opens the run (G5, G6). Tests for the V4 refusal row: the fake provider must show it was never spawned.
4. Docs: `occupancy-v2.md` 2.2 steps 8 to 10, the M1 row, `core-schema.md` for the run folder files.
5. Linked machines (`startLinked`): the same marker put through the link; a separate step after the local one is measured.

## Tests that must fail if the gate is broken

- V4 refused: the provider command was never spawned (a marker file the fake provider would write does not exist).
- `gate-timeout`: no provider process, run ends `lost`, the task returns to `ready` through reconcile and is not counted as a failed start of the provider.
- Restart between V4 and `go`: the run opens once; the provider is spawned once.
- `go` written twice: one provider process.
- `startGate: off`: byte-identical behaviour to today (the existing start tests unchanged).
