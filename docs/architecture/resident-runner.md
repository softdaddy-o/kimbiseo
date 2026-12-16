# Resident runner: running work on another machine with a small program that pulls

Status: design (simplified on 2026-12-12 by the owner, task #1960). It replaces [machine-transport.md](machine-transport.md) (`link-ssh`) as the way to run sessions on other machines; section 5 of that file (states of a remote run) stays in force. Nothing here is built yet.

## Executive Summary

- Goal: each machine that runs work for the server has one small resident program, the runner. It connects out to the server, pulls commands, runs them with the code `link-local` already has (run folder, wrapper, launch marker, status, stop) and pushes status, output and results back. The server never opens a connection to a machine.
- Scope: a `runner` module on the server (command queue, claims, reports, blobs, bundle); `link-runner`, a server-side `machine-link` plugin that turns each `MachineLink` call into a queued command; the runner program (`apps/runner`, rewritten); credential kind `runner`; install and auto start for Windows and macOS; a start-time bundle update; removal of `link-ssh` after the first machine has run work.
- Disk signals (#2003): the runner measures the fixed drives of its machine and sends them as `health.signal` values (`machine.disk_free_gib:<machine>:<drive>`, core-extensions 4.15.15). That replaces the stopgap op `disk-free` of `link-ssh` and the server's collector, which are deleted then (machine-transport.md 1).
- Impact: sessions, dispatcher, ledger and workspace plugins keep their states and tables. `machines.json` gets a `runner` entry in place of `link`.
- Risk: a program, an auto start entry and a token on each machine. A bad bundle can reach every machine, so the runner keeps the last good bundle and falls back to it.

## Non-Obvious Decisions

1. **The runner is the far side of `MachineLink`, not a second sessions module.** The server already builds `spec.json`, applies outcomes and runs workspace finalize through `put`, `get`, `exec`, `spawnDetached`, `status`, `stop`, `removeRun`. The runner executes those with `link-local` in layout `runs` (bundled today as `target-ops.cjs`). No database on the machine.
2. **Pull over one kept connection.** `sync` is an HTTP long poll (25 s) that carries all reports and returns all commands. Measured on 2026-12-12 against the Mac: one ssh call took 13 s, and staging plus launch of one run took 115 s, because each call is a new connection with many round trips over a DERP relay (75 to 130 ms). A kept connection costs one round trip per exchange (expected; measured in step 6).
3. **Claim before run.** The server stores `claimed(epoch)` in the same transaction that hands a command out. `spawnDetached` is never handed out twice: an unanswered one makes the run `unknown`. On the machine `launch.json` and its lock are a second layer. Each `hello` raises `epoch`; an older runner gets 409 and exits.
4. **The runner does not own a run's life.** The wrapper is a detached process with its own timer. Time-out, cancel marker and orphan-child kill are decided on the machine from files, so a cut connection, a crash or an update of the runner changes nothing for a run.
5. **A result stays on the machine until the server confirms it** (`removeRun` after the server applied it). No timer removes it.
6. **Security is the network's job.** The runner talks plain HTTP to the server's existing http entrance inside the tailnet (WireGuard). No TLS and no custom key exchange. The machine token comes from `kim auth issue` and is pasted once at install.
7. **Bundle update is a hash check.** The runner downloads the bundle named by the server and checks its sha256 against the manifest. No signature. A bundle that does not say `hello` in time is replaced by the previous one.

## 1. Measured facts behind the change (2026-12-12, Mac)

| Fact | Source | Meaning |
|---|---|---|
| `link-ssh` gave `ssh.exe` an environment without `ProgramData`; Windows OpenSSH then exits 255 with no text, every probe said `unreachable`. Fixed in 61237e9. | variables added one by one | the ssh path depends on hidden needs of a client on the server |
| A linked run started the wrapper without `--run-dir`; it ends at once and the run is lost as `start-failed`. Not fixed. | wrapper started by hand in a copied run folder | the server composed a command line for another machine; the runner composes it on the machine |
| `ssh mac echo hi` took 13 s: key exchange about 4.5 s, auth 1.5 s, session 2 s, command 3.8 s; DNS 0.1 to 0.4 s; no GSSAPI step. | `ssh -vvv` | time is spread over round trips |
| Relay ping over the private network: relay "tok", 75 to 130 ms, no direct path; ping 71 to 418 ms. | relay ping | many round trips per action are slow on this path |
| Run `01M9M1CWJTH88AT0YHB0NVYPGS`: workspace prepared 02:31:26, spawn answered 02:33:21 (115 s). | `kim trace --run` | staging and launch of a tiny run took about two minutes |
| `kim service upgrade` failed with "version (none)" while the server was healthy; the first boot took about 4 minutes (cause found and fixed in 0bee7ac: the server's first round, before its socket opened, started a Mac link-ssh run; the pre-socket round now starts no new runs). | upgrade output | fixed in 0bee7ac |

## 2. The runner program

- One single-file bundle, `runner.cjs`, run by the machine's own `node` (22 or newer). No dependency, no window.
- Home folder: Windows `%LOCALAPPDATA%\KimBiseoRunner`, macOS `~/Library/Application Support/KimBiseoRunner`. It holds `config.json` (server URL, machine id; no secret), `state.json`, `runs/<runId>/`, `blobs/<sha256>`, `bundle/<version>/runner.cjs`, `bundle/current`, a lock file and `runner.log` (names and times only).
- Loop: `sync`, run each command, `sync`. A local tick every 10 s computes `status` of each live run from files and process identity and applies the local rules of section 4.
- It runs as the logged-on user (all machines log on automatically), so provider logins in the user profile or keychain work.

## 3. Server state (storage namespace `runner`)

`runners`: one row per machine id of `machines.json`.

| Field | Rule |
|---|---|
| `machineId` | key, `[a-z0-9-]{1,40}` |
| `state` | `online` (a `sync` in the last 60 s), `silent` (60 s to 10 min), `offline` (more), `revoked`; derived from `lastSyncAt` except `revoked` |
| `drain` | owner flag; no new `spawnDetached` claim while true |
| `epoch` | integer, +1 per accepted `hello` |
| `bundleVersion`, `os`, `node`, `executables`, `maxRuns` | from `hello`; `maxRuns` capped by `machines.json` |
| `lastSyncAt` | time of the last authenticated call |

`commands`: the queue.

| Field | Rule |
|---|---|
| `id`, `machineId`, `runId` | ULID, text, text (`runId` null for a probe) |
| `op` | `put`, `get`, `exec`, `spawnDetached`, `status`, `stop`, `removeRun` |
| `idempotent` | `spawnDetached` false; `exec` false unless the caller declares it; all others true |
| `payload`, `result` | json; `result` up to 64 KB, larger results are blobs |
| `state` | `queued`, `claimed`, `succeeded`, `failed`, `expired`, `cancelled` |
| `claimEpoch`, `attempt`, `expiresAt` | set when claimed; `attempt` up to 5 and 1 for non-idempotent; `expiresAt` = queue time + caller wait (60 s) |
| unique key | (`machineId`, `runId`, `op`, hash of `payload`) so a repeated caller gets the same row |

Run output and files arrive as blobs (`sha256`, size) and as output chunks by byte offset; the server writes them into the run's local mirror, so the existing outcome code (`recoverFromOutput`, `classify`) is unchanged. A run's truth stays its sessions row; command rows are deleted 30 days after the run ends.

Credentials: the existing `credentials` table gets kind `runner`, `subject` = machine id. Principal `runner:<machineId>`; it may call only the `runner` module and only for its own machine id. The in-process transport, which every entrance (socket, http, stdio) ends in, refuses a `runner` principal for any other module (built in step 1); the per-machine check is in the runner module (step 2). `credentials.json` is written as version 2 while a `runner` credential exists, so the version tells an older program (which fails to read the unknown kind) why.

## 4. Protocol and states

Endpoints (`/runner/v1`, bearer token; every call except `hello` carries `epoch`; a lower epoch is 409, a bad token 401):

| Endpoint | Meaning |
|---|---|
| `POST /hello` | start: machine id, bundle version, os, node, executables, `maxRuns`, and the runs held in `state.json` with their local state. Answer: `epoch`, server time, bundle manifest (`version`, `sha256`). |
| `POST /sync` | body: finished command results, reports (status, exit, output chunks with offsets), free slots. The server holds the call up to 25 s. Answer: commands (already `claimed`), acknowledged report offsets, `drain` flag. |
| `PUT /blobs/<sha256>`, `GET /blobs/<sha256>` | file transfer, content addressed, `Range` for resume |
| `GET /bundle/runner.cjs` | the bundle of the manifest |

The runner on 409 exits with code 3; on 401 it stops claiming, keeps supervising local runs and retries `hello` every 5 minutes. A repeated `sync` after a cut connection is harmless: results are by command id, reports by offset.

**Command transitions (server):**

| From | Event | To | Condition |
|---|---|---|---|
| (none) | `link-runner` call | `queued` | machine not `revoked`; unique key not present (else the existing row is returned) |
| `queued` | taken by `sync` | `claimed` | machine `online`; claim epoch stored in the same transaction; `spawnDetached` only when not `drain` and a slot is free |
| `queued` | `expiresAt` passed | `expired` | the caller gets `unreachable` (`expired` for `spawnDetached`: nothing started) |
| `queued` | run cancelled before the claim | `cancelled` | |
| `claimed` | result arrives with the claim epoch | `succeeded` or `failed` | |
| `claimed` | new epoch `hello` lists the run | `succeeded` or `failed` | from the machine's local truth (`launch.json` `created` means started) |
| `claimed`, idempotent | no answer in 120 s or new epoch | `queued` | attempt + 1, up to 5 |
| `claimed`, not idempotent | no answer in 120 s or new epoch without information | stays `claimed` | the caller gets `unreachable`; the run goes `unknown`; the next report decides; an owner release closes it `failed` |

**Run mapping (server), replacing the link rows of machine-transport.md section 5; other rows are unchanged:**

| From | Event | To | Condition |
|---|---|---|---|
| (new) | dispatcher places the run on machine m | `launching`, step `staging` | m `online`, not `drain`, fewer live runs than `maxRuns`, provider and workspace `remote`, profile `placement` any |
| `staging` | `put` commands succeeded | `spawning` | not when `pendingCancel` |
| `staging` | `put` expired | `lost`, `start-failed` | nothing started |
| `spawning` | `spawnDetached` succeeded | `awaiting-receipt` | identity from the result |
| `spawning` | `spawnDetached` expired or failed (not started) | `lost`, `start-failed` | never claimed or no process created |
| any live state | machine `silent` or `offline` | `unknown` | nothing asserted, no restart |
| `unknown` | machine syncs and reports the run | the reported state | |
| `running` | exit report | step `collecting`, then `finalizing`, `ended` | hashes checked; then a `removeRun` command |

**Local run states (runner):** `staged`, `launching`, `running`, `exited`, `reported`, `removed`.

| From | Event | To | Who and condition |
|---|---|---|---|
| (none) | `put` done | `staged` | blobs present, hashes equal |
| `staged` | `spawnDetached` with a claim | `launching` | `cancel` absent; `launch.json` absent; lock taken; `remainingSec` above 0 (else the command fails `expired`); `launch.json` is written as `creating` (no pid) before the process is created |
| `launching` | process created | `running` | `launch.json` rewritten as `created` with pid and start time before the answer |
| `launching` | create failed | `exited`, never started | `launch.json` removed, command `failed` |
| `launching` | restart found `creating` | `running` if a process whose command line holds this run folder exists (the runner completes `launch.json` from it, as `link-local` status does); otherwise `exited`, `neverLaunched` | a process is created synchronously before the runner can die, so "none found" proves none exists; the claimed `spawnDetached` command is answered `failed` (not started), so the run becomes `lost`, `start-failed` and the dispatcher starts a new attempt as a new run with a new command |
| `running` | `exit.json` appears | `exited` | |
| `running` | deadline passed (timeout plus grace) | stopped by identity | local, no server |
| `running` | wrapper dead and child alive past the deadline | child stopped by identity | the orphan rule of machine-transport.md section 5 |
| `running` | wrapper dead, no `exit.json` | `exited`, `no-exit-file` | the server recovers from output as today |
| `running` | `stop` command or `cancel` marker | stopped after the grace time | marker first, then stop by identity |
| `exited` | files uploaded and offsets acknowledged | `reported` | |
| `reported` | `removeRun` command | `removed` | the state row goes after 7 days |

After a restart the runner re-reads files and process identity and sends them in `hello`; it never concludes "dead" from "cannot read". With less than 1 GB free it claims nothing and says so, and deletes nothing.

**Machine liveness:** the runner proves it is alive by `sync`. The server marks live runs `unknown` when the machine goes `silent`, and applies the existing `unknown` rules (no restart; owner release).

## 5. Install, auto start, update

**Install, once per machine:**

1. `kim auth issue --kind runner --machine <id>` prints a token once. The owner (or a session on request) pastes it into `node boot.cjs install --server <url> --token-stdin`.
2. `boot.cjs` (small, fetched from the server's `GET /bundle/boot.cjs` with the token, not changed by updates; it is also the launcher of section 5) creates the home folder, stores the token (Windows: DPAPI file for the current user; macOS: login keychain item `kimbiseo-runner`; the value is read from standard input, never from a command line), registers the auto start entry and starts the runner. It prints names and paths, never the token. `uninstall` reverses each step and is safe to repeat.
3. Rotation is "issue a new token, paste it with `boot.cjs set-token`, `kim auth revoke` the old". Removing the machine from `machines.json` or `kim auth revoke` makes it `revoked`.

**Auto start, no window, no admin rights:**

- Windows: a per-user scheduled task "at log on" runs `wscript.exe //B //Nologo "<home>\runner.vbs"`. The `.vbs` loops `Run(command, 0, True)` and restarts after a crash after 5 s; exit codes 0, 2 and 3 end the loop.
- macOS: LaunchAgent `com.kimbiseo.runner` with `RunAtLoad` and `KeepAlive {SuccessfulExit: false}`, loaded with `launchctl bootstrap gui/<uid>`.
- Exit codes of the runner child, handled by `boot.cjs run` (section 5) so both entries behave the same: 0 stop on purpose, 2 bad config, 3 stale epoch or second instance: `boot.cjs` itself exits 0, which ends the Windows loop and, with `SuccessfulExit` false, is not restarted by launchd; 10 means "restart into the new bundle": `boot.cjs` starts the new current bundle inside the same process; any other code: `boot.cjs` exits 1, and the loop (after 5 s) or launchd (`ThrottleInterval` 5) restarts it.

**Update:** at start the `hello` answer names the current bundle. If its version is higher, the runner downloads it, checks the sha256 of the manifest, writes `bundle/current` and exits 10 so the loop starts the new one. The auto start entry runs `boot.cjs run`, which never changes by update. It keeps `bundle/state.json` `{ current, lastGood, rejected, trial: { version, starts } | null }` and starts `bundle/<current>/runner.cjs` as a child, returning the child's exit code to the loop. Invariants: `install` writes `current` = `lastGood` = the installed version, `rejected` = 0, `trial` = null, so `lastGood` always names a bundle on disk; a bundle folder is deleted only when it is neither `current` nor `lastGood`. After an update the runner sets `current` = the new version and `trial` = `{ version, starts: 0 }`; each start of a bundle equal to `trial.version` adds 1 to `starts`. After its first successful `hello` the runner sets `lastGood` = its own version and `trial` = null (one atomic write), so the next update starts with a clean trial. If `trial` is set and `starts` is 2 at a start, `boot.cjs` sets `rejected` = `trial.version`, `current` = `lastGood`, `trial` = null and starts that one. The runner updates only to a manifest version greater than both `current` and `rejected`, so a rejected bundle is not downloaded again until the owner publishes a higher version. Only `boot.cjs` and the one runner child write this file, never at the same time. The wrapper and provider bundles arrive as blobs with each run. `kim runner bundle publish` sets the current bundle; `kim runner bundle rollback` sets the previous one.

## 6. Which network the machines use

The harness rule binds the server only to the private-network (VPN) address or 127.0.0.1. Some target machines are in the office network without the VPN (example: the build machine, 192.168.1.254).

| Option | What it takes | For | Against |
|---|---|---|---|
| (a) Join that machine to the private network (VPN client) | one install and login per machine | no rule exception; all traffic encrypted by WireGuard, which decision 6 relies on; one network to reason about | needs the right to install it on a company machine |
| (b) Add a second bind of the runner endpoints (`/runner/v1`, bundle) on the server's office-network address | a setting and a firewall rule on the server PC | no software on the machine | exception to the bind rule; plain HTTP and the token cross the office network, which breaks the assumption of decision 6; the whole http entrance would be reachable from that network unless the second bind serves only `/runner/v1` |
| (c) A gateway on the office network: a private-network node with IP forwarding and masquerade, and a static route for the tailnet address range on the office router or on the machine | one more machine and a router change | no software on the target | the office router or the target needs a route and the gateway needs forwarding rules (a site-to-site setup); one more machine to keep up; traffic is plain HTTP on the office network up to the gateway, as in (b) |

Recommendation: (a). It needs no exception, keeps decision 6 true, and a machine on the private network is the same as every other machine in this design. If (a) is not allowed on a machine, (b) with only `/runner/v1` on the second address is the fallback and needs the owner's decision. This is asked as one question (section 9).

## 7. What changes in the code

| Part | Change |
|---|---|
| `packages/contracts` | `machines.json` format 3 (built in step 1): a machine entry may have `runner: {}` next to `maxRuns`, `providers` and `workspaces`; `link` and `runner` exclude each other, and `link` is accepted until `link-ssh` is removed (step 7), when format 4 drops it. A version 2 file gets the new number by `kim config migrate`; module contract `runner@2` (section 4) replaces `runnerContract` 1.0; credential kind `runner`. |
| `packages/core/runner` (new) | the two tables of section 3 and the HTTP routes. |
| `packages/plugins/machine-link/runner` (new) | `link-runner`: `MachineLink` over the queue; `status` reads the last report; `get` reads blobs and output. |
| `packages/core/sessions`, `host` | the status poll of linked runs reads reports; the probe timer is replaced by runner state; `requireValidMachines` checks the `runner` entry. |
| `apps/runner` | rewritten as the runner of sections 2 and 4, using `link-local` as a library; the first form is deleted. |
| `packages/plugins/machine-link/ssh` | deleted after the first real machine has run work (step 7). |
| `packages/plugins/machine-link/local` | kept. On Windows the runner is in the user's session, so `detach: node` with `windowsHide` is the default (measured in step 4); the WMI launch stays only as an option. |
| `docs/architecture/machine-transport.md` | superseded except section 5. |

## 8. Order of work

Each step ends with the receipt gate and an independent review.

1. Contracts: `runner@2`, credential kind `runner` with `kim auth issue --kind runner --machine`, `machines.json` format 3 and its migration.
2. Server `runner` module and `link-runner`, tested with an in-process fake runner: command transitions, claim before hand-out, epoch fencing, replay of a lost `sync`.
3. Runner program on top of `link-local`, tested on a local folder with a real wrapper and a killed-runner case.
4. Measurements on a real machine of each OS: the runner killed with a run live (the run goes on, the runner re-adopts it); no console window on Windows; the update swap; auto start after logon and after a crash.
5. `boot.cjs` and the `kim runner` commands (`drain`, `resume`, `bundle publish|rollback`).
6. Smoke run on the Mac (project `mac-smoke` and profile `worker-small@mac-smoke` exist): a tiny read-only run, then a run with the connection cut for 2 minutes, a runner kill and a server restart.
7. Remove `link-ssh`, its tests and docs.
8. A Windows machine: install and one smoke run.

## 9. Open problems and the one question

- `kim service upgrade` reports "version (none)" as a failure when the first boot of the server takes minutes (228 s on 2026-12-12). Cause (found by the server-boot work): before the socket opened, the first round started a Mac `link-ssh` run (228 s); fixed in 0bee7ac, the pre-socket round starts no new runs.
- Unmeasured: a detached process started from a Windows logon task surviving the end of that task (step 4); the 25 s long poll surviving a DERP relay (step 6).
- Question for the owner: may the private-network client be installed on the office-network machines that have none (for example the build machine 192.168.1.254)? If not, may the server serve `/runner/v1` only on a second bind in the office network (option b)?
