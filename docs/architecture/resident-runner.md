# Resident runner: running work on another machine with a small program that pulls

Status: design proposal (nothing here is built). It replaces [machine-transport.md](machine-transport.md) (`link-ssh`) as the way to run sessions on other machines, and replaces the first form of `apps/runner` (core section 9). The owner chose this direction on 2026-12-12.

## Executive Summary

- Goal: each machine that runs work for the server has one small resident program, the runner. The runner connects out to the server, pulls commands, runs them with the code `link-local` already has (run folder, wrapper, launch marker, status, stop), and pushes status, output and results back. The server never opens a connection to a machine.
- Scope: a `runner` module on the server (command queue, claim registry, report intake, blob store, bundle store); `link-runner`, a server-side `machine-link` plugin that turns every `MachineLink` call into a queued command; the runner program (`apps/runner`, rewritten); a credential kind `runner`; install and auto start for Windows and macOS; a start-time bundle update; removal of `link-ssh` once the first machine has run work.
- Impact: sessions keeps its states and its table (machine-transport.md, section 5) unchanged. What changes is who moves the files and who reports the status. `machines.json` gets a `runner` entry in place of `link`. Nothing else in dispatcher, ledger or workspace plugins changes.
- Risk: this installs a program, an auto start entry and a credential on every target. A bug in the update path can reach every machine at once, so the bundle is signed and a bad bundle falls back to the last good one (section 8). The runner must not die with a run: that is measured on each OS before the design is called done (section 12, step 4).

## Non-Obvious Decisions

1. **The runner executes `MachineLink` operations; it does not embed the sessions module.** The first `apps/runner` ran the sessions module on every machine, which needs a database there. The server already builds `spec.json`, applies outcomes and runs workspace finalize through the `MachineLink` seam. The runner is only the far side of that seam: `put`, `get`, `exec`, `spawnDetached`, `status`, `stop`, `removeRun`. The far side already exists as `link-local` in layout `runs`, bundled today as `target-ops.cjs`. One code path serves the local machine, the old ssh target and the runner.
2. **Pull, one kept connection, batched.** The runner calls `sync` as an HTTP long poll (up to 25 s) over one kept-alive connection. The call carries every report and returns every command. Evidence from the first real ssh test (section 2): one ssh call to the Mac took 13 s, and staging plus launch of one run took 115 s, because every call is a new connection with more than ten round trips (the exact count was not measured) and the Tailscale path to the Mac is a DERP relay (75 to 130 ms, up to 418 ms in ping). A kept HTTP connection costs one round trip per exchange.
3. **A command is claimed before it runs, and the claim is stored before the runner is told.** The server writes `claimed(epoch)` in the same transaction that hands the command out. The runner runs only commands it holds a claim for. A `spawn` command is never handed out twice (it goes to `unknown` instead of back to `queued`). A second layer is on the target: `launch.json` and its lock, which the runner also refuses to overwrite. Double execution needs both layers to fail.
4. **Epoch fencing.** Each `hello` gives the runner a new `epoch`. A call with an older epoch is answered 409 `stale-epoch` and that runner exits with code 3. Two runners on one machine (a second install, a copy of the state folder) cannot both act.
5. **The runner never owns a run's life.** The wrapper is a detached process with its own timer, as today. The runner can exit, update or crash and the run goes on. Time-out, cancel marker and orphan-child kill are decided on the machine from files, so a cut connection changes nothing about them.
6. **Results stay on the machine until the server confirms them.** A run folder is removed only by a `removeRun` command, which the server sends after it has stored and applied the result. No timer removes an unconfirmed result.
7. **The server signs the runner bundle; the machine pins the public key at enrollment.** A changed network path cannot make a machine run other code. A compromised server still can; that is inherent in "the server updates the runner" and is stated as an open question for the owner (section 13).
8. **The server stays on the Tailscale address.** Runners reach `http://<tailscale address>:8794`. A machine that is not on the tailnet is not supported. Traffic between two tailnet nodes is end-to-end encrypted by WireGuard and the server is identified by its tailnet address, so the plain HTTP of the server's transport is not readable by other nodes. Still, the enrollment code is never sent: the runner proves it knows the code with a keyed hash of a server nonce, and the token comes back encrypted with a key derived from the code (section 9). A later TLS layer is an open question, not a precondition.
9. **`MachineLink` stays the seam.** `link-runner` blocks a call until the command is answered or its wait (60 s first implementation) ends. A wait that ends is `unreachable`, so the existing `unknown` rows apply without a change. A non-blocking spawn is a later improvement, not a prerequisite.

## 1. Where this sits

```
server (this PC)                                         target machine
  dispatcher -> sessions -> MachineLink (link-runner)      runner  <-- long poll over one kept connection --+
                                  |                           |                                            |
                         runner module: runners,              +-- ops (link-local, layout runs) --> run folder, wrapper, claude
                         commands, reports, blobs, bundle     +-- state.json, blob cache, last-good bundle
```

- Sessions, dispatcher, tokens, workspace plugins and providers are unchanged. They see a machine with `machine` set on the run, exactly as with `link-ssh`.
- The runner module is the only new server code of weight. It owns the five tables of section 4 and the HTTP endpoints of section 5.

## 2. Evidence from the real ssh test (2026-12-12, Mac)

| Fact | How it was measured | What it means here |
|---|---|---|
| `link-ssh` gave `ssh.exe` an environment without `ProgramData`; Windows OpenSSH then exits 255 at once with no text. Every probe said `unreachable` and the task was skipped as `workspace-unmapped`. Fixed in 61237e9. | Variables added one by one to a clean environment; only `ProgramData` worked | The ssh path depends on a client's hidden needs and on an environment allowlist. The runner uses no ssh client on the server. |
| A linked run started the wrapper without `--run-dir`; the wrapper ends at once (`missing --run-dir`) and the run is lost as `start-failed`. Not fixed. | Run folder copied from the Mac and the wrapper started by hand | The `MachineLink` seam passes arguments through a link that must add the folder. The runner calls the ops code with the folder it computed itself (section 6). |
| One `ssh mac echo hi` took 13 s. The key exchange took about 4.5 s, authentication 1.5 s, the session 2 s, the command 3.8 s. DNS was 0.1 to 0.4 s and no GSSAPI step ran. | `ssh -vvv` with timestamps | Time is spread over round trips, not one slow step. |
| `tailscale ping` goes through DERP relay "tok" (75 to 130 ms), no direct path; ping varies from 71 to 418 ms. | `tailscale ping`, `ping` | A design with many round trips per action is slow on this path whatever the ssh settings. |
| Run `01M9M1CWJTH88AT0YHB0NVYPGS`: workspace prepared 02:31:26, spawn answered 02:33:21 (115 s), lost 02:34:19, workspace finalize 02:34:48. | `kim trace --run` | Staging plus launch of one tiny run cost about two minutes. |
| `kim service upgrade` reported "version (none)" and a failure while the server was healthy, because the first boot took about 4 minutes (first round 228 s). | the upgrade output and `kim status` | Open problem (section 13), not caused by the runner. |

Comparison, per action. The left column is measured (rows above) or read from the code; the right column is the expected behaviour of this design and is not measured until step 6 of section 12.

| | `link-ssh` (server connects out) | resident runner (machine connects in) |
|---|---|---|
| Round trips for one call | more than ten (new TCP, key exchange, auth, session, command), each 0.1 to 0.4 s on the relay; not counted exactly | 1 on a kept connection |
| Calls for stage, launch, first status | 5 to 10 separate ssh and scp calls | 1 `sync` answer plus 1 `sync` that reports the result |
| Machine unreachable | found by a failed call | found by a missing `sync` (the machine proves it is alive every 25 s) |
| What the server must know about the target | ssh client path, host keys, key, shell, detach method | a machine id and a token |
| Hidden client needs (ProgramData class of defects) | yes, on the server | none on the server; the runner is our code |
| Cost | nothing installed | a program, an auto start entry and a credential per machine |

## 3. The runner program

- One single-file bundle, `runner.cjs`, run by the machine's own `node` (22 or newer, as the probe required before). It has no dependency and opens no window.
- Home folder (the one place it writes besides run folders): Windows `%LOCALAPPDATA%\KimBiseoRunner`, macOS `~/Library/Application Support/KimBiseoRunner`. Contents: `config.json` (server URL, machine id, pinned public key, no secret), `state.json`, `runs/<runId>/` (run folders, section 6), `blobs/<sha256>` (content cache), `bundle/<version>/runner.cjs`, `bundle/current` (the version in use), `lock` (pid file with an exclusive lock), `runner.log` (names and times only, no values; 5 MB, 3 files).
- Main loop: `sync` -> run each command -> `sync`. Between calls a local tick (every 10 s) computes `status` for every live run from files and process identity (the code of `link-local` `status`), runs the local rules of section 6, and queues reports. A `sync` is also sent at once when a command finishes or a run exits.
- It runs as the interactive user, not as a service, so the provider's login (a file in the user profile, or the keychain on macOS) is available to the runs. This avoids the session 0 limit seen with ssh (machine-transport.md, 4.4).

## 4. State schema (server side, storage namespace `runner`)

All times are ISO UTC written by the server. Ids are ULIDs. A row is changed only by the transitions named below.

`runners` (one row per machine)

| Field | Type | Range or rule |
|---|---|---|
| `machineId` | text, key | `[a-z0-9-]{1,40}`, equals the key in `machines.json` |
| `credentialId` | text | the live `runner` credential (section 9); null while enrolling |
| `pendingCredentialId`, `rotationId`, `rotationKr2`, `rotationAnswer`, `rotationAt` | text, text, bytes, bytes, time | set only between `POST /token/rotate` and its confirm or expiry; `rotationId` is a ULID the confirm must quote; `rotationKr2` and `rotationAnswer` (the encrypted answer, never the plain token) let a repeat with the same `Kr2` get the same bytes after a lost response or a server restart; null otherwise |
| `confirmedRotationId` | text | the `rotationId` of the last confirmed rotation; kept until the next rotate |
| `state` | text | `enrolling`, `online`, `silent`, `offline`, `revoked` |
| `drain` | boolean | owner flag; a draining machine gets no new `spawnDetached` command whatever its `state` |
| `epoch` | integer | starts 0, +1 on each accepted `hello` |
| `bundleVersion`, `bundleSha256` | text | what the runner reported at `hello` |
| `os`, `node`, `executables`, `maxRuns` | text, text, json, integer | from `hello`; `maxRuns` default 1 and capped by the `machines.json` entry |
| `lastSyncAt`, `lastHelloAt` | time | `lastSyncAt` set on every authenticated `sync` |

`commands` (the queue; the unit of "claim"). In prose below, "spawn" means the `spawnDetached` command.

| Field | Type | Range or rule |
|---|---|---|
| `id` | text, key | ULID |
| `machineId`, `runId` | text | `runId` null for commands that belong to no run (`exec` of a probe) |
| `op` | text | `put`, `get`, `exec`, `spawnDetached`, `status`, `stop`, `removeRun` (the `MachineLink` methods) |
| `payload` | json | every payload carries `idempotent` (boolean; `put`, `get`, `status`, `stop`, `removeRun` are always true; `exec` is true only when the caller declares it, default false; `spawnDetached` is always false); `put`: list of `{path, sha256, size}`; `spawn`: `{file, args, unsetEnv, remainingSec}`; `exec`: `{script sha256, values}`; others as in `MachineLink` |
| `state` | text | `queued`, `claimed`, `succeeded`, `failed`, `expired`, `cancelled` |
| `claimEpoch`, `claimedAt` | integer, time | set in the same transaction that hands the command out |
| `result` | json | at most 64 KB; larger results are blobs |
| `attempt` | integer | 1 for `spawn` always; for idempotent ops up to 5 |
| `queuedAt`, `expiresAt`, `doneAt` | time | `expiresAt` = `queuedAt` + the caller's wait (60 s first implementation) |
| unique key | | (`machineId`, `runId`, `op`, `payloadHash`) so a repeated caller gets the same row |

`reports` (what the machine says about a run; input to sessions, never a second truth of the run)

| Field | Type | Range or rule |
|---|---|---|
| `runId`, `seq` | text, integer | `seq` grows by 1 per run; the server stores the highest contiguous `seq` it has |
| `epoch`, `at` | integer, time | from the runner; `at` is the machine's clock and is compared on the machine only |
| `kind` | text | `status`, `exit`, `output` |
| `body` | json | `status`: the `LinkRunStatus` of the contracts (receipt, launch, process state, exit file present); `exit`: `exit.json` content hash; `output`: `{name, offset, length}` |

`blobs` (content addressed, `sha256` key, size, `storedAt`, `lastUsedAt`; files under the server data folder; a blob unused for 14 days is removed)

`bundles` (`version`, `sha256`, `signature`, `minBootstrap`, `publishedAt`, `state` = `current`, `previous`, `retired`)

The truth of a run stays the sessions row (`status`, `step`, `machine`). `reports` and `commands` explain it and are read by sessions through `link-runner`; they are deleted 30 days after the run ends.

## 5. Protocol (HTTP, bearer token, JSON; all under `/runner/v1`)

| Endpoint | Caller | Meaning |
|---|---|---|
| `POST /hello` | runner at start | Body: `machineId`, bundle version and hash, `os`, `node`, resolved executables, `maxRuns`, and the list of runs in `state.json` with their local state. Answer: `epoch`, server time, the bundle manifest, `rotate` flag (a flag only; the token travels by `POST /token/rotate`, section 9). Marks the runner `online`. |
| `POST /sync` | runner, repeatedly | Body: `epoch`, `ackedCommands` (ids finished with results inline when small), `reports[]`, `capacity` (free run slots). The server holds the call up to 25 s until a command or cancel exists. Answer: `commands[]` (each already `claimed`), `ackReports` (highest contiguous `seq` per run), `drain` flag. |
| `PUT /blobs/<sha256>` and `GET /blobs/<sha256>` | runner and server | File transfer, content addressed, resumable by `Range`. The server checks the hash. |
| `PUT /runs/<runId>/out/<name>?offset=n` | runner | Output chunks of `stdout.jsonl` and `stderr.log` (at most 64 KB per call, in a `sync` round). Idempotent by offset. |
| `POST /token/rotate` | runner, after `hello` said `rotate` | Body: `epoch`, `Kr2` (32 bytes). Answer: `rotationId` and the encrypted new token (section 9). Allowed only when the owner flag is set and `pendingCredentialId` is null; a repeat with the same `Kr2` inside 10 minutes returns the same answer, any other repeat is 409 `rotation-in-progress`. |
| `POST /token/confirm` | runner, with the NEW token | Body: `epoch`, `rotationId`. Server makes the pending credential the live one and revokes the old, in one transaction; a repeat with the `rotationId` equal to `confirmedRotationId`, called with the live token, is answered 200 and changes nothing; any other `rotationId` is 404. |
| `GET /bundle/manifest`, `GET /bundle/runner.cjs` | runner at start | Section 8. |

- Every endpoint but `hello` carries the `epoch`; a lower epoch is 409 `stale-epoch`. A bad or revoked token is 401. The runner treats 409 as "exit 3" and 401 as "stop claiming, keep supervising local runs, retry `hello` every 5 minutes".
- The server never calls the runner. A cancel is a `stop` or marker command in the next `sync` answer.
- Runner calls use a command id of their own (`ackedCommands`) so a repeated `sync` after a cut connection changes nothing (idempotent by command id and report `seq`).

## 6. State on the machine (runner side)

Run folder layout is the one of machine-transport.md 4.3 (`spec.json`, `launch.json`, `receipt.json`, `heartbeat`, `cancel`, `exit.json`, `stdout.jsonl`, `stderr.log`, `bundle/`). The runner passes `--run-id` and `--run-dir` (an absolute path it computed itself) to the wrapper; there is no server-supplied path.

`state.json` keeps, per run: `runId`, `local` state, `claimId` of the spawn command, `deadlineAt` (machine clock), `reportedSeq`, `serverAckedSeq`, `resultConfirmed`. It is written atomically (temp file and rename) and read at start.

Local run states: `staged`, `launching`, `running`, `exited`, `uploading`, `reported`, `removed`, `orphaned`.

| From | Event | To | Who and condition |
|---|---|---|---|
| (none) | `put` command done for a new run | `staged` | runner; all blobs present and hashes match |
| `staged` | `spawnDetached` command with a claim | `launching` | runner; `cancel` absent; `launch.json` absent; lock taken; `remainingSec` above 0, else the command fails `expired` and nothing starts |
| `launching` | process created | `running` | runner; `launch.json` = `created` with pid and start time; at once, before the answer is sent |
| `launching` | create failed | `exited` (no process) | runner; `launch.json` removed, command result `failed`; the server decides about a retry |
| `running` | `exit.json` appears | `exited` | runner |
| `running` | `deadlineAt` passed (spec timeout plus grace) and wrapper alive | `running`, wrapper stopped by identity | runner; local, with no server |
| `running` | wrapper dead and child alive past `deadlineAt` | `running`, child stopped by identity | runner; the orphan kill of machine-transport.md 5 |
| `running` | wrapper dead, no `exit.json` | `exited` with `exit` report `no-exit-file` | runner; the server then recovers from output as today |
| `running` | `stop` command or `cancel` marker | `running`, then `exited` | runner writes the marker; after the grace time it stops by identity |
| `exited` | all result files uploaded and hashes acknowledged | `reported` | runner; a `sync` answer acknowledges the `exit` report |
| `reported` | `removeRun` command (sent by the server after it applied the result) | `removed` | runner removes the folder; the state row is deleted 7 days later |
| any | runner restarts | same state | runner re-reads files and process identity; it never infers "dead" from "cannot read" |
| `launching` | restart found `launch.json` `creating` and no process | `exited` (never started) | runner; reported as `neverLaunched`; a new `spawn` claim is needed to try again |

An unreported result is never removed without a `removeRun` command. If the disk has less than 1 GB free, the runner stops claiming new work and says so in `hello` and `sync`; it still deletes nothing.

## 7. Server side: command and run transitions

Command states (one row of `commands`):

| From | Event | To | Who and condition |
|---|---|---|---|
| (none) | `link-runner` call (`put`, `spawn`, ...) | `queued` | server; machine not `revoked`; unique key not present (else the existing row is returned) |
| `queued` | `sync` takes it | `claimed` | server; machine `online`; same transaction writes `claimEpoch`; capacity left for `spawn` |
| `queued` | `expiresAt` passed | `expired` | server timer; the blocked caller gets `unreachable` for non-spawn ops and `expired` for `spawn` (nothing was started) |
| `queued` | owner or reconcile cancels the run | `cancelled` | server; `spawn` only before the claim |
| `claimed` | runner acks with a result | `succeeded` or `failed` | runner; epoch equals `claimEpoch` |
| `claimed` | runner restarts (new epoch) and its `hello` lists the run | `succeeded` or `failed` from local truth | server; `launch.json` `created` means the `spawn` succeeded, `exited` or never launched means `failed` |
| `claimed`, `idempotent` true | no answer within 120 s, or a new epoch | `queued` (attempt + 1, up to 5) | server; a repeat has the same effect as one run |
| `claimed`, `idempotent` false (`spawnDetached`, or an `exec` not declared idempotent) | no answer within 120 s, or a new epoch with no information about the run | stays `claimed`; the caller gets `unreachable`; for a run, it goes to `unknown`, step `spawning` (or its current step) | server; never requeued. The workspace plugin scripts that machine-transport.md 4.2 calls idempotent declare it. The next `hello` or `sync` report of that run decides. If none arrives and the owner releases the run, the claim is closed `failed` |

Run mapping, replacing the table of machine-transport.md section 5. Rows not named here are unchanged.

| From | Event | To | Condition |
|---|---|---|---|
| (new) | dispatcher places the run on machine m | `launching`, step `staging` | m `online`, capabilities satisfy the profile, fewer live runs than `maxRuns`, provider and workspace `remote` |
| `launching`/`staging` | `put` commands `succeeded` | step `spawning` | not when `pendingCancel` |
| `launching`/`staging` | `put` expired | `lost`, reason `start-failed` | nothing was started |
| `launching`/`spawning` | `spawn` `succeeded` | step `awaiting-receipt` | identity from the result |
| `launching`/`spawning` | `spawn` `expired` | `lost`, reason `start-failed` | never claimed, so never started |
| `launching`/`spawning` | `spawn` `failed` (not started) | `lost`, reason `start-failed` | the result says no process was created |
| `launching`/`spawning` | `spawn` claimed, no answer | `unknown` | as above |
| any live state | machine `silent` or `offline` | `unknown` | nothing asserted; no restart; `link.unreachable` signal as today |
| `unknown` | the machine syncs again and reports the run | the state the report shows | |
| `running` | `exit` report | step `collecting` | files arrive as blobs or output chunks; server checks hashes |
| `running`/`collecting` | all files present | step `finalizing`, then `ended` | as today; then a `removeRun` command |

Runner machine states (`runners.state`):

| From | Event | To | Who and condition |
|---|---|---|---|
| (none) | `kim runner enroll <machine>` | `enrolling` | owner |
| `enrolling` | code redeemed | `online` | server; first `hello` |
| `online` | no `sync` for 60 s | `silent` | server timer; live runs go `unknown` |
| `silent` | no `sync` for 10 min | `offline` | server timer; the dispatcher places nothing there |
| `silent`, `offline` | valid `hello` | `online` | server; epoch + 1 |
| any but `revoked` | owner `kim runner drain` | same `state`, `drain` true | server; no new `spawnDetached` claims; `sync` answers `drain`; liveness timers keep running |
| any but `revoked` | owner `kim runner resume` | same `state`, `drain` false | server |
| `enrolling` | code not redeemed in 15 minutes | `enrolling`, code expired | server timer; `kim runner enroll <machine>` issues a new code; the old code, any open nonce and any token already issued for it are invalidated at that moment (the credential row is revoked and the `enroll` row replaced) |
| `enrolling` | code redeemed but no `hello` in 10 minutes | `enrolling`, token revoked, code expired | server timer; the install did not finish; enroll again. A late `redeem` gets 410, a late `hello` with that token gets 401 |
| `enrolling` | owner `kim runner revoke` | `revoked` | server |
| `online`, `silent`, `offline` | owner `kim runner rotate` | same `state`, rotate flag set | server; refused while `pendingCredentialId` is set |
| same | `POST /token/rotate` accepted | `pendingCredentialId` and `rotationId` set | server; epoch must equal the current epoch; the pending credential is created but cannot call any endpoint but `/token/confirm` |
| same | `POST /token/confirm` with the pending token | `credentialId` = pending, old revoked, flag cleared, pending fields cleared, `confirmedRotationId` = `rotationId` | server; one transaction; `rotationId` must match |
| same | 10 minutes after the rotate call with no confirm | pending credential revoked and cleared; the flag stays set | server timer; the old token stays live; the runner asks again at its next `hello` |
| any | owner `kim runner revoke` | `revoked` | server; credential revoked; live runs go `unknown` and wait for the owner |

## 8. Install, auto start and update

**Install (once per machine, by the owner or a session on the owner's request):**

1. On the server: `kim runner enroll <machineId>` creates the `runners` row and prints a one-time enrollment code (32 random bytes in base32, valid 15 minutes). The server keeps the code in the `enroll` row, in a file readable only by the server's user, until redeem or expiry, then deletes it. It cannot be stored as a hash only, because the proof of section 9 is a keyed hash of the code and the install line. The code is not the token.
2. On the machine: `node boot.cjs install --server <url> --code <code>`. `boot.cjs` (under 8 KB, fetched once from `GET /bundle/boot.cjs` with the code as bearer, and not changed by updates) creates the home folder, redeems the code, stores the token (section 9), pins the server's bundle public key, registers the auto start entry and starts the runner. It prints names and paths, never the token. `node boot.cjs uninstall` reverses each step and is safe to repeat.
3. The install over ssh from the server's PC is allowed once (it is the last use of ssh). Nothing else keeps ssh.

**Auto start, no window, no admin rights:**

- Windows: a per-user scheduled task with trigger "at log on of this user" whose action is `wscript.exe //B //Nologo "<home>\runner.vbs"`. The `.vbs` runs the loop `Run(command, 0, True)` with window style 0, restarts after a crash after 5 s, and stops on exit codes 0, 2 and 3 (the `kim-server.vbs` pattern). `-WindowStyle Hidden` alone is not used. The task runs only while the user is logged on, so the machine needs an automatic logon (open question, section 13); a task that runs without a logon (S4U) is not used because the provider login and the credential store would not be available.
- macOS: a LaunchAgent `~/Library/LaunchAgents/com.kimbiseo.runner.plist` with `RunAtLoad` true, `KeepAlive` `{SuccessfulExit: false}`, `ProcessType` `Background`, no `StandardOutPath` outside the home folder, loaded with `launchctl bootstrap gui/<uid>`. It runs in the user's login session, so the keychain and the Claude login are reachable.
- Exit codes shared by both: 0 stop on purpose, 2 bad config (stop), 3 stale epoch or second instance (stop), anything else restarts.

**Update at start (the bundle):**

| From | Event | To | Condition |
|---|---|---|---|
| `current` | start; `hello` answer names a newer bundle | `downloading` | server manifest `version` is higher, `minBootstrap` is at most this `boot.cjs` |
| `downloading` | file received | `verified` | sha256 equals the manifest, Ed25519 signature checks with the pinned key |
| `downloading` | any failure | `current` | keep running the old bundle; try again at the next start and every 6 hours |
| `verified` | no live runner work is lost (runs are independent processes) | `swapped` | write `bundle/current`, exit 0 so the loop restarts into the new bundle |
| `swapped` | new bundle fails to say `hello` twice in 2 minutes | `current` = previous | `boot.cjs` writes the previous version back and reports it in the next `hello` |

The wrapper and provider bundles are not part of the runner bundle; they arrive as blobs with each run's `put` and are cached by hash. The server publishes a new runner bundle with `kim runner bundle publish` after the receipt gate; `kim runner bundle rollback` makes the previous one current. A bundle is built with the same tool that builds `wrapper.cjs` today.

## 9. Machine credentials

- New credential kind `runner` in the existing `credentials` table (caller-identity.md). `subject` is the machine id. Principal string: `runner:<machineId>`. The token is 32 random bytes, shown once to `boot.cjs` over the redeem call, stored on the server only as a sha256 hash. It never appears in a command line, a trace event, a log, a `kim` output or this repository.
- Permissions: a `runner` principal may call only the `/runner/v1` endpoints and only for its own `machineId`; the body's `machineId` and the token's subject must match. It has no access to ledger, sessions, resources or `kim` operations. An owner-only operation (`enroll`, `revoke`, `rotate`, `bundle publish`) needs a proven `user` principal.
- Storage on the machine: Windows, a file under the home folder protected with DPAPI (`ProtectedData`, current user scope), ACL for that user only; macOS, the login keychain item `kimbiseo-runner` (via the `security` tool, never on a command line that shows the value: it is passed on standard input); fallback, a file with mode 0600. `config.json` holds no secret.
- Redeem without sending the code. `POST /enroll/begin` returns a random 32-byte `nonce` (valid 2 minutes, one use). The runner makes an X25519 key pair and sends `POST /enroll/redeem` with its public key `Kr` and `proof = HMAC-SHA256(key = code, message = "kimbiseo-runner-enroll-v1" || machineId || nonce || Kr)`. The server recomputes the proof from the stored code (constant-time compare). Because `Kr` is inside the proof, a man in the middle cannot swap the key. On success the server makes an ephemeral X25519 key pair `(Ks, ks)`, computes `shared = X25519(ks, Kr)`, derives `K = HKDF-SHA256(ikm = shared, salt = nonce, info = "kimbiseo-runner-enroll-v1" || machineId, 32 bytes)`, and answers `Ks(32) || iv(12, random) || AES-256-GCM(K, iv, token, aad = machineId || nonce) || tag(16)`. The runner opens it with its private key and discards the key pair. A passive observer sees neither the code nor the token; an active one cannot produce a valid proof without the code. Five wrong proofs lock the code. Node's `crypto` has every primitive used (X25519, HKDF, AES-GCM, HMAC). Encodings: every message part is framed as a 4-byte big-endian length followed by its bytes (so `"a"||"bc"` and `"ab"||"c"` differ); `machineId` is its ASCII bytes (the pattern of section 4 allows nothing else); the HMAC key is the 32 raw bytes of the code (the base32 text, RFC 4648 without padding, is only the display form and is decoded before use); `Kr`, `Ks` and `nonce` are raw 32-byte values. Both sides reject a public key that is not exactly 32 bytes and abort when the X25519 result is all zero (a low-order point); the server answers such a request 400 and counts it as a wrong proof.
- Enrollment states: `code issued` -> `redeemed` (single use, 15 minutes, 5 wrong tries lock the code) -> `token live` -> `rotating` (owner `kim runner rotate` sets the `rotate` flag; the `hello` answer only carries that flag, never a token. The runner then calls `POST /token/rotate` with the old token and a fresh X25519 public key `Kr2`; the answer has the same layout as the redeem answer, with `salt = the epoch as 8 bytes || Kr2`, `info = "kimbiseo-runner-rotate-v1" || machineId` and `aad = machineId || epoch`. The runner stores the new token atomically (new file, then replace), then calls `POST /token/confirm` with the new token; the server revokes the old token at that moment, or 10 minutes after the rotate call if no confirm comes, and a run of the runner on the old token keeps working until then) -> `revoked` (owner, or the machine id removed from `machines.json`).
- Wrong or revoked token: 401, logged by name only. The runner stops claiming and keeps supervising local runs.

## 10. What changes in the code, and what `link-ssh` cleanup removes

| Part | Change |
|---|---|
| `packages/contracts` | `machines.json` format 3: a machine entry has `runner: { maxRuns, providers, workspaces }` and no `link`; `link-local` stays; new module contract `runner@2` (the endpoints of section 5) replaces `runnerContract` 1.0; credential kind `runner`. |
| `packages/core/runner` (new) | the five tables of section 4, the HTTP routes, the timers of section 7. |
| `packages/plugins/machine-link/runner` (new, server) | `link-runner`: implements `MachineLink` over the queue. `status` reads the last report (no network); `get` reads blobs and output the runner uploaded; `put`, `spawnDetached`, `exec`, `stop`, `removeRun` queue commands and wait. |
| `packages/core/sessions` | no change to the table. The poll loop for linked runs reads reports instead of calling `status`; the timer that polls only decides when a missing report makes a run `unknown`. |
| `packages/core/host` | the probe cache and the 5-minute probe timer are replaced by runner state (`online`, `silent`, `offline`); `requireValidMachines` checks the `runner` entry. |
| `apps/runner` | rewritten as the runner of sections 3 and 6; reuses `link-local` as a library. The old session-module runner is deleted. |
| `packages/plugins/machine-link/ssh` | **deleted** after step 6 of the order of work: plugin, `target-ops` ssh bundling, `fake-ssh`/`fake-scp` fixtures, the ssh option checks and environment allowlist, the ssh part of `machine-transport.md` (4.1 to 4.3 as far as they describe ssh). |
| `packages/plugins/machine-link/local` | **kept**. It is the on-target code. `layout: 'runs'` and the `@run-dir` problem go away because the runner computes absolute paths itself. The WMI launch stays only as an option; the runner is already in the user's session, so `detach: node` with `windowsHide` is the default on Windows (to be measured, step 4). |
| `docs/architecture/machine-transport.md` | marked superseded at the top; sections 5 to 5.2 (run states, owner signals, release) stay in force and are referenced from here. |
| `machines.json` of the owner | the `mac` `link` entry of the 2026-12-12 test is replaced by `runner`; the project `mac-smoke` and the profile `worker-small@mac-smoke` are reused for the first smoke run. |

## 11. Failure behaviour

- Connection cut: runs go on. The wrapper timer, the cancel marker and the orphan rule decide on the machine. Reports queue in `state.json` and go out after `hello`. The server shows the runs `unknown` after 60 s of silence and asserts nothing.
- Runner crashes or is updated: the loop restarts it; it re-reads files and process identity and sends `hello` with every run it holds. Server and machine agree again from that list.
- Server restarts: the runner's `sync` fails, it retries with a growing wait (1 s to 30 s). When the server is back, `hello` gives a new epoch and the lists are reconciled. A server that takes 4 minutes to boot (section 13) only delays this.
- Disk full or run folder unreadable: the runner reports `error` in `sync` and claims nothing; it never reports a run dead because a file cannot be read.
- Clock difference: machine times are compared on the machine only (as in machine-transport.md section 6).
- Large output: chunks of 64 KB per `sync` round, oldest first; a run that writes faster than it uploads is still collected whole at the end from the file.

## 12. Order of work

Each step ends with the receipt gate and an independent review; steps 1 to 3 change no running behaviour.

1. Contracts: `runner@2`, credential kind `runner`, `machines.json` format 3 with migration (the old `link` entry is read, refused with a clear message, and `kim config migrate` rewrites it).
2. Server `runner` module and `link-runner`, tested with a fake runner in the same process (the existing fake link world gives the shape): command states of section 7, epoch fencing, claim before hand out, replay of a lost `sync`.
3. Runner program (`apps/runner` rewrite) on top of `link-local`: local states of section 6, tested on a local folder with a real wrapper and a killed-runner case.
4. Survival and window measurements on a real machine of each OS, before any install is promised: kill the runner with a run live (the run must go on and the runner must re-adopt it); no console window appears on Windows; the update swap; the auto start entry after logon and after a crash.
5. Install, auto start and bundle update tools (`boot.cjs`, `kim runner enroll|drain|revoke|rotate|bundle`).
6. Smoke run on the Mac (the task #1959 project and profile are ready): one tiny read-only run; then a run with the connection cut in the middle (stop the Tailscale route for 2 minutes), a runner kill, and a server restart; collect evidence of each.
7. Remove `link-ssh` and its tests and docs; mark `machine-transport.md` superseded in full except section 5.
8. Second machine (a Windows one): install and one smoke run, then the owner decides which machines get a runner.

## 13. Open problems and questions for the owner

Open problems (not decisions):

- The deploy check false negative: `kim service upgrade` fails with "version (none)" when the server's first boot is slow (228 s on 2026-12-12), although the server is healthy. The first-boot time itself (database open and tracker sync) is not understood.
- The `link-ssh` defect "wrapper started without `--run-dir`" is not fixed and will not be; the runner design removes the path. If the owner stops the runner work, the defect remains.
- Whether a detached process on Windows started from a logon scheduled task survives the task being ended is unmeasured. Step 4 measures it; if it does not, the runner starts children through `Win32_Process.Create` as `link-local` already can.
- Long polls through Tailscale relays: a 25 s hold is assumed to survive; to be measured in step 6.

Questions that need the owner's decision:

1. **Trust of server-pushed updates.** Updating the runner from the server means a compromised server can run code on every machine. The signature protects against the network, not against the server. Accept this (recommended: the server already runs the work and holds the provider logins), or require the owner to approve each bundle version with a command on the machine?
2. **Windows machines and logon.** The runner needs a logged-on user session. Does each Windows machine that should run work (render PC, build machine) have an automatic logon, or should it be only the machines that do?
3. **Plain HTTP on the tailnet.** Is encryption by Tailscale (WireGuard) enough, or must the runner endpoints also use TLS with a certificate the machine pins? The design works either way; TLS adds a certificate to keep.
4. **Tailscale only.** Supporting a machine means it is on the tailnet. Is that acceptable for every machine you want to add?
