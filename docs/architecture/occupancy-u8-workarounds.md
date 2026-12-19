# U8: the six workarounds of the occupancy design

Status: proposal (design only; no code in this commit). Part of #2089. Each row says what the workaround does, the cause that made it necessary, the structure that replaces it, and the order of work. A workaround that stays gets a reason and a removal condition.

## Executive Summary

- Goal: the occupancy facts (who holds what, whether a claim is alive, why a run ended) are read from one stored source. The six places below each re-derive or patch one of them; the replacement removes the cause, so the patch is deleted.
- Scope: `kim grant release` and the claim commands of the CLI, the dispatcher's start path and claim lookup, the server's claim renewal. No new lease state and no new resource field.
- Impact: three items change stored data (one new run field, one release default, one server-side release at the end of a claim); the others change where a fact is read.
- Risk: item 2 changes who must say "this session no longer needs the grant", and item 5 moves a release from a CLI flag to the server. Both need a direction decision before code (marked below).

## Non-Obvious Decisions

- An in-memory set is never a source of truth. `busyCancelled` is lost at a restart, so the start counter of a task changes with a restart. The cancel cause must be stored on the run.
- `kim grant release` is the holder's own statement. The `--contract-protection free` flag exists because the module refuses a release without the statement; typing the release is that statement, so the CLI default can say it. `needed` stays as the opt-out.
- A worker must not have to remember to give back its grants after a claim ends (`--release-grants`). The end of the claim is the moment the server knows the task is over.

## Schema and transition table (data first)

| # | Workaround (file) | What it does | Cause | Replacement | Source of truth after |
|---|---|---|---|---|---|
| 1 | `releaseHint` (`apps/cli/src/main.ts`) | CLI text that tells the refused caller what to pass | the refusal code does not say what to do | the refusal carries a typed `next` action (`pass-contract-protection free`, `ask-holder <holder>`, `run-owns-lease <run>`); every client renders it, the CLI keeps no switch | the module's refusal |
| 2 | `--contract-protection` (`main.ts`) | the caller must pass `free` to release | the module refuses a release without the "no longer needed" statement; a plain `kim grant release` always hit it | `kim grant release` by the holder sends `free` (the release is the statement); `--contract-protection needed` records that the work still needs it and the module keeps the lease | the release call |
| 3 | `busyCancelled` (dispatcher) | remembers runs cancelled because the workspace was busy or the ledger refused the start, so they do not count as failed starts | the cancel cause is only traced, not stored, so the start counter reads memory | `sessions.cancel` stores `endCause` (a closed set: `workspace-busy`, `workspace-lease-ended`, `v4-rejected`, `user`, `other`) on the run; `neverStarted` filters by it | the run row |
| 4 | `heldRun` (dispatcher) | finds the live external run of a task and says why there is none (`claim-lapsed`, `claim-cancelled`, `no-claim`) | read as a second derivation of the claim state beside `occupancyOf` | kept (see the order of work): the two answer different questions and neither re-derives the other's output | the run rows |
| 5 | `--release-grants`, `grantsAfterEnd`, `heldGrants` (`main.ts`) | after a claim ends the CLI lists the caller's open leases for the task and gives them back when asked | a grant is not tied to the claim that needed it, so a worker has to remember | the end of the claim (submit, handback) releases the open session leases of the same session and task, in the same transaction chain as the claim end; lapse and force release never do (the session is not the caller); `--release-grants` is removed, the CLI only prints what was released | the claim end |
| 6 | `renewClaims` X9 (`apps/server/src/server.ts`) | any call of a session or declared principal renews its claim, at most every 30 s | a local session has no heartbeat of its own for its claim | stays, labelled: the server transport is the only place that sees every call of a principal, and the claim is alive exactly when the principal calls. Removal condition: the claim reads the holder's `grant keepalive` or session liveness (resource-liveness.md) instead of call traffic | the call itself |

## Transitions added or changed

| Item | From | Event | To | Who | Condition |
|---|---|---|---|---|---|
| 3 | run `reserved` or `starting` | `cancel` with `endCause` | `cancelled`, `endCause` set | dispatcher | cause is one of the closed set; any other string is `other` |
| 3 | run `cancelled` | counted by `neverStarted` | | dispatcher | `endCause` not in `workspace-busy`, `workspace-lease-ended`, `v4-rejected` |
| 5 | granted lease of session `S` and task `T` | `release` (reason `returned`, outcome from the claim end) | `released` | the claim end of `S` for `T` (submit, handback) | not for lapse or force release; the lease must belong to `S` and `T` |
| 2 | granted lease | `release` by the holder with no statement | `released` | holder | CLI sends `contractProtection: free`; `needed` refuses |

## Order of work

1. Item 3 (stored `endCause`): built. The run stores the cause with the cancel (`cancel` takes an optional `cause`; sessions schema 5, contract 1.7.0); the dispatcher reads it from the stored run, so the start counter no longer depends on memory. The closed set is `workspace-busy`, `workspace-lease-ended`, `start-refused`.
2. Items 1 and 2: built (owner decision 12-20: a plain release counts as the statement). The module's `release` answer carries `next` (`ReleaseNext`, contract 2.11.0); the CLI renders it and keeps no table of refusal codes; `kim grant release` sends `free` unless `--contract-protection needed`.
3. Item 5: built (owner decision 12-20, with one guard: `--keep-grants` on submit, handback, unclaim and handover, because a grant is kept when the next step uses the same machine). The dispatcher gives back the claimer's open session leases for the task when the holder ends the claim and the answer lists `grants.released` and `grants.held`; a lapse or a forced release by someone else releases nothing and lists what is held. Release failures are fail-open (the lease stays held, the end of the claim stands). Contract dispatcher 1.17.0 (1.15.0 at the first deploy; the A5 hand-back field raised it).
4. Item 4: kept, after reading both (12-20). `heldRun` answers a different question from `occupancyOf`: whether this actor may act on the live external claim of one task (it needs the actor and returns the run), and its refusal reasons (`claim-lapsed`, `claim-cancelled`, `no-claim`) are the only code that names them. `occupancyOf` is a read-model join of ledger, sessions and resources in the reports module, which the dispatcher must not import (module boundary), and its `lostClaim` is a task-level fact (the newest run of the task is the lost one). Neither re-derives the other's output, so there is no second source for one fact. Removal condition: if a third reader needs the same lapsed/cancelled reading, move it to one pure function in contracts and have both call it.
5. Item 6: stays with the label above; no code.

## Decisions asked of the owner side

- Item 2: may a plain `kim grant release` by the holder count as the statement that the session no longer needs the grant? If not, the flag stays and item 1 is the only change.
- Item 5: may the end of a claim release the same session's open leases of the same task by itself? If not, the CLI keeps listing them and only the flag text changes.

## Tests (per item)

Item 3: a run cancelled for a busy workspace is not counted after a restart. Item 1: each refusal code returns its `next`, the CLI prints it. Item 2: a holder's plain release succeeds, `needed` is refused, another session is still refused `not-holder`. Item 4: the four claim states, and `heldRun` agrees with `occupancyOf` on every one. Item 5: submit and handback release the session's leases of the task and no others; lapse and force release release nothing.
