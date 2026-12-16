# Machine link: running work on another machine with nothing installed there

> Status 2026-12-12: superseded as the way to reach other machines by [resident-runner.md](resident-runner.md) (proposal). Section 5 (states of a remote run) stays in force. The first real ssh test found two defects: 61237e9 (ProgramData) is fixed; `--run-dir` is not and will not be fixed.

## Executive Summary

- Goal: the server on the owner's machine runs sessions on other machines by reaching them over a connection (ssh first). Nothing is installed on a target: no resident runner, no scheduled task, no package, no service.
- Scope: a `machine-link` slot (contract and conformance suite); two plugins, `link-local` and `link-ssh`; a `link` entry per machine in `machines.json` (format bump); workspace and provider plugins that declare they can work on a remote machine (`remote` capability); the sessions module working through the link instead of the local file system and process table.
- Impact: `apps/runner` (the resident remote runner of core section 9) stops being the model for other machines. It is kept and marked superseded in this unit.
- Risk: a detached process started over ssh on Windows must outlive the connection and open no window (4.4). Only a real run proves it; the smoke run on one machine is the gate.

## Non-Obvious Decisions

1. Decided (direction A): results come back through the run folder only. A remote run gets no run credential and never calls the server; the server reads the run's files after it ends and applies the outcome itself (outcome kinds unchanged). Runs already work without a credential, so this changes nothing for the run except that `kim` calls from inside it are unavailable. A profile chooses where its runs may go (`placement`, 5); the default keeps runs local. A channel from a remote run back to the server is a separate decision.
2. The run folder protocol of the wrapper (`spec.json`, `receipt.json`, `heartbeat`, `cancel`, `exit.json`, `stdout.jsonl`, `stderr.log`) is kept. The server and the supervised process already meet only through files, so a link needs to move files and start one process; it never streams.
3. The wrapper and the files a run needs are copied into the run folder with every run, as single-file bundles, and run with the target's own `node`. A file copied for one run and removed with the run folder is not an installation. A target without `node` cannot run sessions; the probe says so.
4. Detached start on Windows uses WMI (`Win32_Process.Create`) called by a short PowerShell script. The process is a child of the WMI host, not of the ssh session, so it survives the disconnect and has no desktop window. Scheduled tasks are not used: they leave an entry on the target and can show a window.
5. Every remote action is a script copied first and then run with a fixed command line per shell; values travel in a JSON file next to it. No value is quoted into a command line. Scripts are cached on the target by content hash.
6. A target that cannot be reached is `unknown`, never `dead`: the run is kept live and its task stays `running`, nothing is asserted, and no retry starts a second copy. Only the owner can release such a run. A run-bound resource lease, when the run has one, caps the run's time on the target (5).
7. A launch leaves a marker on the target before it creates the process, so a launch whose answer was lost is never repeated blindly (4.3).
8. The executable is resolved by the wrapper on the target, in the environment the run will actually have, not by the server or the ssh session.

## 1. The `machine-link` slot

A link reaches one machine. The core calls it only through this interface (contracts `machine-link.ts`), loaded by the registry like any slot, so another kind (WinRM, a managed ssh service) is a plugin and touches no core code.

| Operation | Input | Output | Notes |
|---|---|---|---|
| `probe()` | | `{ reachable, os, shell, home, tmp, workRoot (absolute path of the work folder), node: {path, version} or null, workRoot writable, canSpawnDetached, spawnEnvNames, executables: {name: path or reason}, limits: [...] , latencyMs }` | never throws; 4.4 |
| `exec(op, values, {timeoutSec})` | an op name from the plugin's script set and a JSON value object | `{ exitCode, result, timedOut }` | `result` is the JSON the script printed between two sentinel lines; stdin is closed |
| `put(localFiles, remoteRel)` / `get(remoteRel, localDir, names)` | `remoteRel` is a folder relative to `workRoot` | `{ bytes }` | named files into one folder per call, never a recursive folder copy (`scp -r` nests into an existing folder); 1.1 |
| `spawnDetached({runId, file, args})` | | `{ pid, bornAt }` or the earlier answer | 4.3 |
| `status(runs)` | `[{ runId }]` | per run, 4.5 | one call per machine per poll |
| `stop(runId, hint?)` | optional identity hint of the caller | `{ stopped }` | with a hint (the sessions row's wrapper and child pids and start times) the hint replaces the folder record, and a wrapper pid without a start time ends nothing; without one, identities from `launch.json` (wrapper) and `receipt.json` (child) on the target; tree kill of the wrapper, and of the child when the wrapper is gone, each by pid only after its identity matched; never by name |
| `removeRun(runId)` | | | 1.1 |

Every operation has a timeout. A failure to connect is the error kind `unreachable`; a failure of the remote command is `failed` with a bounded excerpt of its output. The core reads only structured results.

`link-local` implements the slot with `fs` and `child_process` (what the sessions module does today); `workRoot` is the server's runs folder. The sessions module starts and stops a run through the slot for every machine, local or linked. The local refresh reads the run folder and the process table directly; a linked run is judged only from the status poll of its machine (4.5).

Details the first implementation fixed (contracts `machine-link.ts`):

- `runRel(runId)` (pure, no connection) gives the run folder relative to `workRoot`: `<runId>` for `link-local` (the layout of the runs folder before links), `runs/<runId>` for a remote link. The sessions module takes every `remoteRel` from it. `put` and `get` use the base name of each file and a name that is one safe path segment.
- Every link has the op `echo`, which returns its values: the connectivity check and the subject of the conformance suite for `exec`. Other ops belong to the plugin's script set.
- `disk-free` (`link-local`, `link-ssh` and the fake; read-only, one short query): `{ drives: [{ drive, freeBytes, totalBytes }] }` for each fixed drive (Windows: CIM `Win32_LogicalDisk` with `DriveType=3`, the drive is the letter; mac and linux: `df -kP`, the drive is `root` for `/`, else `<last part of the mount point>_<4 hex digits of a hash of the full mount point>`, always tagged so a name never changes when another mount appears). The server asks it every 15 minutes for each machine that has an ssh link and a disk threshold in `health.json`, and puts the free GiB into `health.external` with the source `link-ssh-stopgap` (core-extensions 4.15.15). **STOPGAP — cause: the resident runner (resident-runner.md) is not built, so the server has no sanctioned way to measure another machine's disk. Why the root fix is late: the runner is a large unit sequenced in the KimBiseo roadmap behind the current assignees units. Removal condition: delete this op and collector when the runner sends disk signals for the machine. Owning task: #2003.**
- `probe({ executables })` resolves the given names (a provider's command) in the environment a run will have and reports each as a path or a reason.
- `spawnDetached` takes `{ runId, file, args, env?, unsetEnv?, expired?, remainingSec? }` and answers `created` (pid, bornAt, `existing` when it is the earlier launch), `creating` (an earlier launch left no pid), `cancelled` or `expired`. `env` and `unsetEnv` are for a local link only (the server's own environment minus the secrets of a run, plus the run credential); a remote link refuses a non-empty `env`. A launch that finds `wrapper.lock` held fails with the error code `lock-held`. `link-local` records the start time it read from its own clock at creation (within the identity tolerance), not an OS reading.
- `status` answers per run: `folder`, `lockHeld`, the `launch.json` record, the process state of the wrapper and of the child, the run's process state, `receipt` and `exit` (present, and content when small), the heartbeat age and a `verdict` (`notStarted`, `neverLaunched`, `cancelledBeforeLaunch`). `link-local` writes `launch.json` for local runs too, completes a `creating` one from the receipt or the command line, and ends an overdue orphan child, as 4.5 describes for the remote script.
- `removeRun` returns nothing and can be repeated; a run folder or `workRoot` that is a link is refused.

### 1.1 Paths on the target

- `workRoot` is configured relative to the remote user's home, matching `^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$` (no `..`, no drive, no leading slash). The plugin refuses any other value at load.
- `remoteRel` is checked lexically on the server before any connection: the same pattern, and no segment `.` or `..`.
- `removeRun(runId)` takes a run id (ULID pattern), not a path. The script first checks that `workRoot`, `runs` and `runs/<runId>` are real folders, not reparse points or links, and refuses otherwise. It then walks the folder itself, deleting a reparse point or link as an entry without descending into it, and deleting files and empty folders bottom-up. It never uses a recursive remove that can follow a junction (PowerShell 5.1 `Remove-Item -Recurse`).
- On `sh` targets the script creates `workRoot` with mode 0700. On Windows `workRoot` is under the user's profile, which only that user can read.

## 2. Workspaces on a linked machine

A run's folder on the target is prepared there, not on the server.

- A workspace plugin declares `capabilities.remote: true` in its manifest when it can work through a link. `WorkspaceLookup.open(id, options, machine)` gains the machine; for a linked machine it gives the plugin `ctx.link`. `prepare`, `finalize`, `verify` and `classify` then work through `ctx.link.exec` with the plugin's own scripts (shipped in the plugin package, cached by hash like any op script).
- `machines.json` may map a workspace on a linked machine only to a plugin with `remote: true`; the config check refuses any other entry, and the dispatcher skips the machine for that project (`dispatcher.candidate.skipped`, `reason=workspace-not-remote`). The `default` resolution on a linked machine uses `workspace-none` with a folder under `workRoot`, never a server path.
- `prepare` returns `cwd` as a path on the target. `env` and `unsetEnv` go into `spec.json` and are applied by the wrapper on the target.
- Workspace scripts are node scripts, a third script kind next to `sh` and PowerShell: `exec` takes `script: { name, node }`, and the link runs `node <ops path> <values path>` with the target's own `node` (every target that runs sessions has one) and the work folder as the working directory. The script prints its JSON result between the sentinel lines `@@KB-RESULT-BEGIN@@` and `@@KB-RESULT-END@@` (the contracts export both; a test keeps the plugin bundles equal to them). The scripts are built as single-file `.cjs` bundles into each plugin's `dist/bundle/`. `link-local` runs scripts too and stands in for a remote machine in tests.
- For a machine, `open(id, options, machine)` uses only the options of the `machines.json` entry, so a server default (a server folder) never reaches a target. A plugin that is not `remote` is not opened for a machine. A run on a linked machine with no mapping uses `workspace-none` (default folder `workspace` under `workRoot`). The sessions module works out `target` before it prepares the workspace, so a refusal leaves nothing on the machine.
- The first remote workspace plugins are `workspace-none` (a fixed folder under `workRoot`) and `workspace-git-worktree` (a worktree of a repository that already exists on the target; its scripts run `git` there). `workspace-git-clone` and `workspace-p4` stay local-only in this unit.
- `verify` stays fail-closed for what the check finds: a script that runs and cannot complete counts as a violation. A machine that cannot be reached during `verify` or `finalize` is not a violation: the run stays held (step `finalizing`) and the call is retried at each poll (decision 6).

## 3. Providers on a target

- A provider declares `capabilities.remote: true` when its command needs no server path or server secret. In this unit only the claude provider does; the dispatcher does not place a run of another provider on a linked machine (`reason=provider-not-remote`).
- `RunSpec` gains `target: { os, home, tmp, nodePath, runDir }`. `home`, `tmp` and `nodePath` come from the detached probe (4.4), that is, from a process started the way the run will be, not from the ssh session; `runDir` from the staging step. The claude provider builds its hook command as `<nodePath> <runDir>/bundle/guard-main.cjs` and its guard roots from `spec.cwd` and `target.tmp`, not from the server's `process.execPath` and `tmpdir()`.
- Every file path the provider puts on the command line (the guard hook, a profile's `mcp` file and `systemAppend` file) is listed as a run file. The empty MCP configuration is inline JSON, not a file, and needs nothing. Staging copies each into `<runDir>/bundle/` and the command uses the bundle path. The guard hook and the wrapper are built as single-file bundles at package build time, so no `node_modules` is needed on the target.
- `CommandSpec.file` stays a name or a path. The wrapper resolves it on the target with the `exe.ts` logic (bundled with it), in its own environment. A name that does not resolve, or resolves to a batch file, ends the run with `exit.json` reason `executable-not-found`. The detached probe (4.4) reports what each remote provider's executable resolves to in the run's environment, and a machine where it does not resolve to a real executable is not a candidate for that provider. An npm shim `claude.cmd` does not qualify; a native install does, or a per-machine override in `machines.json` (`providers: { <plugin id>: { executable } }`, 4.1).
- The local path leaves `target` unset: a local run's provider uses this process's own `node`, temp folder and hook script, so a local command is the same as before links. Only a run on a linked machine gets a `target`, and only a provider with `remote: true` is asked for one (`provider-not-remote` otherwise).
- `sessions.start` builds `target` from `probe()` of the run's link: `nodePath` is `node.path`, `home` and `tmp` as reported, and `runDir` is `<workRoot>/<runRel>` with forward slashes. A machine that does not answer, has no `node`, reports a `workRoot` that is not an absolute path (POSIX, or a Windows drive path), cannot write `workRoot` or cannot start a detached process makes the run `lost` before anything is staged (`machine-unreachable`, `no-node-on-target`, `machine-unfit`). A missing wrapper bundle on the server is `lost` with reason `bundle-missing`.
- Staging puts `bundle/wrapper.cjs` and every run file of the command into `<runDir>/bundle/`, and `spec.json` carries `resolveFile: true`. `CommandSpec.runFiles` is a list of `{ source, name }`; `name` is one safe file name. The claude provider lists the guard hook (`guard-main.cjs`, only when the run loads it), a profile's MCP file (`mcp.json`) and its system-append file (`system-append.txt`).
- The bundles are built by `tools/build-bundles.mjs` (part of `npm run build`, after `tsc -b`) into `dist/bundle/` of the sessions package (`wrapper.cjs`) and of the claude provider (`guard-main.cjs`). Each is one CommonJS file with no import of the repository, so it runs from a folder that has no `node_modules`. The `.cjs` extension is deliberate: a `.js` file would be read as an ES module under any parent folder whose `package.json` says `"type": "module"`. The bundler is `rolldown`, a direct dev dependency.
- `spec.json` `resolveFile: true` makes the wrapper resolve `file` itself (the `exe.ts` lookup, same logic as the server's) before it starts anything; a name that does not resolve ends the run with `exit.json` `{ code: -1, reason: "executable-not-found" }` and no receipt. A cancel marker wins over the lookup. A local run does not set the flag: the server resolved `file` already.

## 4. `link-ssh`

### 4.1 Configuration (`machines.json`, own format version)

```
"build-2": {
  "link": { "plugin": "link-ssh",
            "options": { "host": "build-2", "shell": "cmd", "workRoot": ".kimbiseo-runs",
                         "sshPath": "<ssh executable>", "scpPath": "<scp executable>",
                         "connectTimeoutSec": 10, "pollSec": 30 } },
  "maxRuns": 1,
  "workspaces": { "<project>": { "plugin": "workspace-git-worktree", "options": { } } },
  "providers": { "claude": { "executable": "<path on the target>" } }
}
```

- `machines.json` moves off the shared `FORMAT_VERSIONS.config` to its own constant `FORMAT_VERSIONS.machines = 2`. The machine entry becomes `{ link?, workspaces }`. Version 1 (project ids directly under the machine) is migrated in memory on read and written to disk only by `kim config migrate` (after a backup copy).
- `host` is an ssh host alias or `user@address`. Authentication is the ssh key of the account the server runs as (its `~/.ssh`); host keys come from that account's `known_hosts`, which the owner prepares once (`StrictHostKeyChecking=yes`). No secret is in this file and none is ever logged.
- `sshPath` and `scpPath` are full paths (on Windows the OpenSSH client in the system folder; a bare `ssh` may resolve to another program).
- `shell` is `cmd` or `powershell` (both mean Windows PowerShell 5.1, `powershell.exe`) or `sh`.
- `maxRuns` (optional, any machine entry including the local machine's) caps the live runs placed there; absent means no cap on the local machine and 1 on a linked machine.
- `providers` (optional) overrides provider options per machine; only `executable` is accepted in this unit.
- Session limits per provider (`providerLimits`) and prefix patterns in `workspaces` keys (`P-acme-*`) are in [placement.md](placement.md).
- A machine without `link` is the local machine (`link-local`).
- The host refuses to start when a machine names a `link` plugin that is not a loaded `machine-link` plugin with `remote: true`, or maps a workspace on a linked machine to a plugin that is not `remote`. A config with no `link` entry is unaffected: `link-ssh` is loaded by default but reaches nothing until a machine names it, so a linked run is impossible without a `link` entry. Before a placement the probe result is used for 10 minutes, and a failed one is tried again after 60 seconds.
- `link-ssh` options: `host`, `shell`, `workRoot`, `sshPath`, `scpPath`, `connectTimeoutSec` (default 10), `nodePath` (how `node` is named on the target's command line, default `node`; plain characters only), `detach` (`node` or `wmi`; default `node` for `shell: sh`, else `wmi`), and for tests and wrappers `sshPrefixArgs`, `scpPrefixArgs` (arguments placed before the program's own options) and `opsBundle`. A `host` that starts with a dash or holds a space, and a `workRoot` that is not a plain relative folder, are refused when the link is created.
- The dispatcher still starts one run at a time on a machine with no entry that sets a `link` or `maxRuns`. When the file sets either, a start is tried while other runs live, each machine is held to its own `maxRuns`, and a local machine without `maxRuns` keeps its old limit of one live run.

- The server probes each linked machine every 5 minutes (an unreferenced timer of the host) and before a placement when the last probe is older than 10 minutes. The result is kept in memory and written as the trace event `link.probe` of the `server` component, with the allowlisted fields `machine`, `reachable`, `latencyMs`, `errorKind` (`unreachable` when ssh could not connect or timed out, `failed` when the target answered with an error) and `excerpt` (at most 500 characters of the limits the probe reported). The 5-minute timer also asks again for any workspace `finalize` that is still pending (4.5).

### 4.2 Running a script

0. One script for every shell (as built). The operations of the link on the target are one node script, `target-ops.cjs`, which is `link-local`'s own code bundled and run in the layout of a remote machine (`runs/<runId>` under `workRoot`, absolute paths worked out on the target). It is run as `node <ops path> <values path>` by the target's own `node`, which a target must have anyway (decision 3), so there is no per-shell script set: `shell` only decides the one fixed `mkdir` command of the bootstrap and the default of `detach`. The operations are `probe`, `status`, `spawn`, `stop`, `remove`, `mkdir`, `echo` and `script` (a plugin script of `exec`, whose text travels in the values file, so it needs no cache). The script answers `{ ok: true, value }` or `{ ok: false, error: { kind, message, code?, excerpt? } }`, and the link raises the same `LinkError`, so `lock-held` and the other codes cross the connection unchanged.
1. The script has a content hash and is at `<workRoot>/ops/<hash>.cjs`. The link keeps whether it put it there. The first call makes the folder with one fixed command (`mkdir -p <path>` for `sh`, `mkdir <path with backslashes>` for `cmd`, `mkdir -Force <path>` for `powershell`; its own failure is judged by the copy that follows) and copies the script with `scp`. A call that returns no sentinel output and a failing exit code is treated as a cache miss: the script is copied again and the call repeated once (every op is idempotent). An exit code 255 (ssh could not connect) is `unreachable`.
2. Values are written to a local temp folder as `v-<uuid>.json` and copied to `<workRoot>/ops/` (one folder per `scp`).
3. `ssh -n -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=<n> -o ClearAllForwardings=yes -o ForwardAgent=no -o ServerAliveInterval=15 -o ServerAliveCountMax=2 -- <host> <fixed line>`, and `scp -q -B` with the same options except `ServerAlive*`, `--`, then the file names and `<host>:<folder>/`. `BatchMode=yes` means no prompt of any kind, so a missing key or an unknown host key fails at once; `StrictHostKeyChecking=yes` means a host key that is not in the account's `known_hosts` is refused, never added. The fixed line is `<nodePath> <ops path> <values path>`, made only of generated relative paths of plain characters (the work folder, `ops`, a hash or a UUID). No value is ever part of a command line. `scp` is run with the working folder of the staged names, so a drive letter in a local path is never read as a host.
4. (Applies to the WMI launch script of 4.4; the node script has no encoding issue.) Every PowerShell script starts with `$ProgressPreference='SilentlyContinue'` and `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)`. It reads its values file with `[IO.File]::ReadAllText(path, [Text.UTF8Encoding]::new($false))`, writes every file the server reads (`launch.json`) with `[IO.File]::WriteAllText` in UTF-8 without BOM (never `Set-Content` or `Out-File`), and writes times as strings (`ToString('o')`). It builds its JSON with `ConvertTo-Json -Depth 10 -Compress` and then escapes every non-ASCII character as `\uXXXX`, so profile paths in any language survive any console code page. The result is printed between two sentinel lines; anything outside them (a login banner) is ignored. The script deletes its values file before it exits.
5. Every operation has its own time limit inside, carried in its values file as `limitSec` (the call's ssh timeout minus 10 seconds, at least 5; 60 when absent). When it passes, the script answers a failure and exits, so a stuck remote command ends on the target too. Each call also removes `v-*.json` files older than 5 minutes from `ops/` (left by a call whose connection was cut).
6. `scp` gets relative remote paths (the remote home is its base). The pinned options of item 3 always come first; extra ssh arguments and a replacement ops bundle exist only as test hooks and are refused unless `KIMBISEO_LINK_SSH_TEST_HOOKS=1` is set. On `sh` targets the work folder is made with `umask 077`, so it is mode 0700 from the start.
7. The server starts `ssh.exe` and `scp.exe` with `windowsHide: true` and `shell: false`, as `spawnWrapper` does (no console window on the server either), and with an allowlisted environment only (`SystemRoot`, `USERPROFILE`, `HOME`, `PATH`, `TEMP`, `TMP`, and `ProgramData`, without which Windows OpenSSH ends at once with 255), so an ssh `SendEnv` setting cannot forward any server secret. A timed-out call ends the whole process tree by pid. Nothing is logged but the allowlisted fields of section 6; an error excerpt is the first 500 characters of what the program wrote.
8. The result is read by one parser (`parseLinkResult` of the contracts, also used by `link-local`): a sentinel counts only as a whole line, so marker text in a payload or in a login banner is never taken for one.

One ssh connection per `exec`, and at most one `scp` before it when a script or a values file is new.

### 4.3 A run on the target

| Step | What the server does | Files on the target |
|---|---|---|
| stage | `put` the bundle (wrapper, provider run files) and `spec.json` into `runs/<runId>/` | run folder |
| launch | `spawnDetached` | `launch.json`, then `receipt.json` and `heartbeat` from the wrapper |
| watch | `status` per machine every `pollSec` (4.5) | |
| cancel | `put` the `cancel` marker; after the grace time `stop(runId)` | |
| collect | `get` `receipt.json`, `exit.json`, `stdout.jsonl`, `stderr.log` into the local mirror | |
| finalize | parse and apply the outcome from the mirror (local code), then workspace `finalize` | |
| clean | `removeRun(runId)` | gone |

The launch script, in order:
1. Returns `{ cancelled: true }` without spawning if `cancel` exists in the run folder.
2. Takes `wrapper.lock` in the run folder by exclusive create. The lock is free when it is absent or older than the launch script's time limit (one definition, used by 4.5 too); a stale lock is taken over.
3. If `launch.json` exists, returns it and stops. A returned `launch.json` still in state `creating` has no pid; the server treats that answer as `unknown`, step `spawning`, not as "spawn answers".
4. Refuses with `{ expired: true }` when the values say `expired`, or when their `remainingSec` (5, lease cap) is 0 or less. Otherwise, when `remainingSec` is given, it writes `min(timeoutSec, remainingSec)` as the timeout into `spec.json` and the resulting deadline (target clock) into `launch.json`. Then it writes `launch.json { state: "creating", attemptAt }`.
5. Calls `Win32_Process.Create` (4.4).
6. Rewrites `launch.json { state: "created", pid, bornAt, attemptAt }` and releases the lock.

If the ssh session dies between 5 and 6 (Windows OpenSSH ends the session's processes on disconnect), the wrapper keeps running and `launch.json` stays `creating`. The status script (4.5) then finds the process by command line and completes `launch.json`. It never starts anything.

The wrapper is invoked as `<nodePath> <runDir>/bundle/wrapper.cjs --run-id <id> --run-dir <runDir>` with absolute paths the script computed on the target, each quoted by CreateProcess rules (install and profile paths may contain spaces). The run folder is written with backslashes on Windows, and the status search (4.5) uses exactly that form, so the boundary check of `proc.ts` matches. The wrapper checks `cancel` before it starts the child (as it does today).

The sessions module keeps a local mirror of each remote run folder under the server's runs folder: `spec.json`, `launch.json` as last seen, the last status, and the collected files. Run views read the mirror; the run view gains `machine`, `linkState` (`reachable`, `unreachable`) and `lastSeenAt`.

A local run goes through the same steps with `link-local`: its `launch.json` is written by the link, and the schema re-request pass (local only) moves the first pass's `launch.json` aside as `launch.1.json`, like `exit.json` and `receipt.json`, so the second launch is a new one.

A remote run does not get the schema re-request pass: a result that fails the schema check ends as `invalid`, as when the re-request also fails today. The second pass reuses the run folder and the launch marker, so it is local-only in this unit.

### 4.4 Detached start without a window (Windows)

The launch script calls `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` with `CommandLine`, `CurrentDirectory` and a `Win32_ProcessStartup` instance whose `ShowWindow` is 0. It passes no `EnvironmentVariables`: the wrapper builds the child's environment from its own plus `spec.env` and `unsetEnv` (`childEnv`). The script returns `ProcessId` and the creation time.

The probe checks the conditions the run will actually have:
- It starts a short `node` process the same way (a probe script from the ops cache). That process writes to a file: the names of its environment variables; the values of the non-secret path variables `USERPROFILE`, `HOME`, `TEMP`, `TMP`, `APPDATA`, `LOCALAPPDATA`, `PATH`; its `process.execPath`; and what each remote provider's executable resolves to with the `exe.ts` logic. Then it exits. The probe reports `canSpawnDetached`, `spawnEnvNames`, `home`, `tmp`, `nodePath` and `executables` from that file. A machine where the start fails (an attack surface reduction rule or an endpoint product blocking WMI process creation), where `SystemRoot`, `PATH` or `USERPROFILE` is missing, or where `USERPROFILE` differs from the ssh session's home, is not a candidate.
- It reports `limits`, for example an execution policy set by Group Policy, or Constrained Language Mode (`$ExecutionContext.SessionState.LanguageMode`). Either makes the machine not a candidate.

Known limits of the process:
- It runs in session 0 with the user's ssh logon token. With key authentication the token has no network credentials and no DPAPI master key, so a share does not work, and neither does a provider that keeps its login in the Windows credential store. A provider that reads its login from a file in the profile is unaffected. The smoke run confirms the claude provider logs in.
- Agents that need a desktop cannot run on a machine reached this way.

On `sh` targets the launch is a detached child of the ops script (`detach: node`: node starts it in a new session with its input and output closed), and the start time recorded is the target's clock at creation. On Windows (`detach: wmi`) `link-local`'s launch calls a short PowerShell script from the ops folder (`launch-wmi-<hash>.ps1`) through `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File`, which reads its values file (UTF-8, no BOM), calls `Win32_Process.Create` with `ShowWindow` 0, and prints the process id between the sentinels. The command line is made by the CreateProcess quoting rules, from `process.execPath` of the target and absolute paths. This path is not exercised on a Windows target before the smoke run (step 6): the tests start the same code with `detach: node`.

### 4.5 Status

Per poll, per machine, one `status` call covers: the live runs on it; runs with `stopPending` or `removePending` set (stored fields of the run row, set by an owner release, a second `neverLaunched` or a failed `removeRun`); and runs whose run-bound leases have reclaim `pending`. It returns per run:
- `launch.json` (state, pid, bornAt).
- `procState` of the wrapper (identity in `launch.json`) and of the provider child (identity `childPid`/`childBornAt` in `receipt.json`, as the local `refreshRow` uses): each `alive`, `dead` or `unknown`. The run's process state is `dead` only when both are dead, or the wrapper is dead and no receipt exists; a dead wrapper with a live child is live (an orphan child keeps working). It is read before `exit.json`, so a wrapper that writes `exit.json` and exits between the reads is seen as ended, not lost.
- `receipt.json` and `exit.json`: present or not, with content when small.
- The heartbeat age, computed on the target.
- Whether the run folder and `wrapper.lock` exist.

When `launch.json` is `creating` and the lock is free (4.3), the script first looks at `receipt.json`: when it exists, the script completes `launch.json` from the receipt's wrapper identity and reports the run's process state from the receipt's wrapper and child identities (the rule above); it never reports `notStarted` for a run with a receipt. Without a receipt, it searches for a `node` process whose command line contains the run folder in the exact form the launch used (the wrapper only; this is the check of `findNodeProcessesByCommandLine`). This is read-only, the same check as `findNodeProcessesByCommandLine`. If it finds one, it completes `launch.json` with its identity. If neither finds a live process, it reports `notStarted` when the receipt timeout has passed since `attemptAt` and there is no `exit.json` (a heartbeat left by a wrapper that died does not keep the run alive).

When `launch.json` is absent and the lock is free, it reports `cancelledBeforeLaunch` if `cancel` exists, otherwise `neverLaunched`.

A failed status call marks that machine's runs `unknown` for the poll.

`sessions.refresh(runId)` for a remote run reads the latest result of its machine's poll (kept in memory per machine), never its own ssh call, so callers that refresh run by run (`settle`, `reconcile`) keep the cost at one status call per machine per poll. As built, the poll is lazy: a refresh that finds the last answer older than `linkPollMs` (default 30 s; the `pollSec` of a link option is not read by the sessions module) makes the one status call for all live runs of that machine, and concurrent refreshes share it. A run started after the poll was taken is skipped until the next one. One answer is applied to a run once: the poll has a sequence number, each run remembers the last one it applied, and a run on which the dispatcher round has since acted (a launch, a restage, a cancel marker, a `stop`) waits for a newer answer, so a cached answer never repeats a launch or cancels the run just launched. No more than one ssh call per machine is made per poll by the dispatcher round, `stop` included. A workspace `finalize` that failed when a run ended is kept as a marker file under `<runs folder>/.finalize-pending/`, so it survives a server restart; it is asked again at each poll and by the 5-minute timer of the host, once the machine answers, and the marker goes when the finalize succeeds. A run whose output is on the machine but whose receipt never came (wrapper dead before the receipt) ends from that output, and a run at `finalizing` whose remote folder is gone finishes from its local copy. The view of a run carries `linkState` (`reachable` or `unreachable`, from the last poll of this server process, null before the first one and for local runs) and `lastSeenAt` (the server's clock at the last answer).

## 5. States of a remote run

- `RunStatus` gains `unknown`, and `ACTIVE_RUN_STATUSES` includes it, so the run blocks a second start for the task. The sessions schema version is bumped, so an older reader refuses the database instead of misreading the row. Every other status list follows: the dispatcher's `LIVE_RUN` (`reconcile.ts`) is derived from `ACTIVE_RUN_STATUSES`; its `normal` row matches every value of `ACTIVE_RUN_STATUSES` except `reserved`, so it includes `unknown` (otherwise a run of a started task falls to `S3-cancel` after the grace time and a disconnect kills a healthy run); the hard-coded lists in the sessions module are replaced by it, and `cancel-run` on an `unknown` run sets `pendingCancel`.
- Lease cap. No code requests a run-bound lease today; these rules apply when one exists, and a run without one has no cap.
  - The run's leases are its leases with `holderKind: 'run'` and its `runId`.
  - Before each `spawnDetached` the sessions module sends each lease's start heartbeat (the launch can only happen inside that call, and a lease whose run turns out `lost` is released anyway). If any lease is not `granted` or its heartbeat answers `ok: false`, the call carries `expired` and the launch answers `expired`.
  - Otherwise it carries `remainingSec = min(expiresAt) - now - killGrace - execTimeoutSec`, where `execTimeoutSec` is the launch call's own timeout and `pollSec` is subtracted as well, so an orphan kill at the next poll still falls before the lease end. This covers the time between the server's computation and the wrapper's timer start, which lies inside that call.
  - Run-bound leases of a run on a linked machine are not heartbeated after that, because a heartbeat extends `expiresAt` but the wrapper's timer is fixed at spawn. Their `ttlSec` must cover the whole run.
  - Exception to the rule that a run-bound lease is released when its run ends: for a run on a linked machine, the leases are released only on positive evidence from a reachable status call or launch answer (`exit.json` collected, run process state `dead` (4.5), `notStarted`, `neverLaunched` after the `cancel` marker was put, `expired`, `cancelled` as confirmed by the cancel rows). A run that ends `lost` without such evidence (`owner-released`, `run-folder-missing`) keeps its leases `granted` until `expiresAt`.
  - A run-bound lease with no end (`ttlSec` 0, `expiresAt` null) cannot be capped: the dispatcher does not place such a run on a linked machine (`reason=lease-no-ttl`), and a launch that finds one answers `expired`.
  - Orphan child. When the wrapper is dead and the child alive (the wrapper's timer can no longer end it), the status script itself kills the identity-matched child once the deadline in `launch.json` (or, without a cap, `timeoutSec` plus the kill grace) has passed. This is the remote copy of the local `refreshRow` orphan kill.
  - Residual case: when the target is unreachable at lease expiry, an orphan child may still run. Therefore, for a run on a linked machine, a lease in `reclaim: pending` keeps its resource unavailable to new grants until the reclaim is confirmed by a reachable status (run process state `dead`) or by the owner (5.2). This is the second exception to the existing resources rules. How the resources module knows: whenever a run-bound lease is bound to a run on a linked machine (at reserve, or at a later request with `holder.runId`), sessions calls `resources.attribute({ leaseId, runId, host: <machine> })`, so `host` is not null only for those. The grant pass, and the held set of the cutover import, add to its held set every lease with `state: 'expired'`, `reclaim: 'pending'` and a non-null `host`, until `confirmReclaim`.
  - The lease then expires on the clock with `reclaim: pending` whatever the run status; the wrapper's timer has ended the child by then. For a run on a linked machine the sessions module confirms the reclaim from a reachable status call (run process state `dead`, or run folder gone). While the machine is unreachable, the reclaim stays `pending` and `resources.lease_overrun` warns.
- Start on a linked machine (first implementation). `sessions.start` writes `spec.json` into the local mirror, `put`s it, and calls `spawnDetached({ runId, file: 'node', args: ['bundle/wrapper.cjs', '--run-id', <id>] })`: the program and the folder are placed by the link on the target (4.3), and `bundle/wrapper.cjs` is a name inside the run folder. The command line of the provider is written to `spec.json` as the provider built it (`file` unresolved: the wrapper resolves it on the target, with the bundle of the next step of the order of work). A run that names a workspace plugin that cannot work through the link is `lost` (`workspace-not-remote`) before anything is staged. No lease cap is sent, because no code requests a run-bound lease yet. After `start`, the status poll (4.5) moves the run on: the table below is implemented in `sessions` (`refreshLinked` and `applyStatus`), with these points of the first implementation: a run found at step `staging` by a server that restarted is staged again once from the local mirror, then `lost`; a held step (`collecting`, `finalizing`) is repeated at each poll; `link.collect-failed` is written to the log after 10 failed collects (it is not a health signal with a view yet); a workspace check that cannot reach the machine (`verify`) holds the run at `finalizing` and is not a violation, and the same holds for `finalize` of an ended run, which is asked again by a later poll.
- A run that resumes a provider session (`spec.resumeSessionId`) is placed on the machine of the run it resumes, or stays local when that was local.
- A run record gains `step` (`staging`, `spawning`, `awaiting-receipt`, `collecting`, `finalizing`, or empty) and `pendingCancel`. `unknown` keeps the `step` it came from, and the run returns to it when it is reachable again.
- A profile gains `placement: "local" | "any"`, default `"local"`. Only `"any"` lets the dispatcher place the run on a linked machine.

| From | Event | To | Condition |
|---|---|---|---|
| (new) | the dispatcher places the run on machine m | `launching`, step `staging` | m has a link; its last probe (within 10 minutes) was reachable with `canSpawnDetached`; profile `placement` is `any`; provider and workspace are `remote` |
| `launching`/`staging` | `put` fails (`failed` or `unreachable`) | `lost`, reason `start-failed` | staging starts no process; a leftover folder is removed at the next reachable call |
| `launching`/`staging` | found by `refresh` with no staging in progress in this server process (the server restarted mid-staging) | `launching`, step `staging` again | `put` is idempotent; staging repeats once, then `lost`, reason `start-failed` |
| `launching`/`staging` | all files put | step `spawning` | not when `pendingCancel` is set: then `cancelled` and the folder is removed |
| `launching`/`spawning` | spawn answers | step `awaiting-receipt` | the identity is stored |
| `launching`/`spawning` | spawn answers `cancelled`, or status reports `cancelledBeforeLaunch` | `cancelled` | checked before the `neverLaunched` row |
| `launching`/`spawning` | spawn answers `expired` | `lost`, reason `start-failed` | nothing was started |
| `launching`/`spawning` | spawn `failed` with the lock held by another launch script | `unknown`, step `spawning` | that script may still create the process; only `neverLaunched` or `notStarted` evidence may assert `lost` |
| `launching`/`spawning` | spawn `failed` with a script error before `launch.json` was written | `unknown`, step `spawning` | the next status call answers `neverLaunched` and the row below applies |
| `launching`/`spawning` | spawn `unreachable`, or `failed` after `launch.json` | `unknown` | a process may exist; the next status call decides from `launch.json` |
| `launching`/`spawning`, or `unknown` from it | status reports `neverLaunched` | `spawning` again: one `spawnDetached` retry, safe because the script returns an existing `launch.json`; a second `neverLaunched` after the retry: `put` the `cancel` marker (a delayed launch script then refuses at step 1); one more status call that still shows no `launch.json` and a free lock, then `lost`, reason `start-failed`, with `removePending` set; if the `put` fails or that call shows otherwise, `unknown` | |
| `launching`/`spawning`, or `unknown` from it | status shows `launch.json` `created` (directly, or completed by 4.5) | `launching`, step `awaiting-receipt` | pid and bornAt stored from `launch.json`; the rows below then apply |
| `launching`/`awaiting-receipt` | `receipt.json` seen | `running` | |
| `launching`/`awaiting-receipt` | receipt timeout (120 s) passed and the process is alive | `running` | adopted with the identity in `launch.json`, as local code adopts by command line |
| `launching`/`awaiting-receipt` | receipt timeout passed and the process is `dead`, no `exit.json` | `lost`, reason `start-failed` | |
| `launching` or `unknown` | status reports `notStarted` | `cancel` marker put, then `lost`, reason `start-failed` (if the `put` fails, `unknown`) | 4.5: no matching process and no exit file after the receipt timeout |
| `launching` (any step after staging) or `unknown` | `exit.json` seen | `running`, step `collecting` | the wrapper ended before or without a receipt (executable not found, spec version, cancel before start), as the local path handles it |
| `running` | `exit.json` seen | step `collecting` | status stays `running`; grant held |
| `running`/`collecting` | `get` succeeds | step `finalizing` | |
| `running`/`collecting` | `get` fails | stays | retried each poll; after 10 failures a `link.collect-failed` signal (5.2), still held |
| `running`/`collecting` or `finalizing` | the owner releases the run (5.2) | `ended`, outcome `fail`, reason `collect-failed`; the task is free again | the folder stays for `classify` |
| `running`/`collecting` or `finalizing` | the owner cancels | no effect on the process (it has ended); the run finishes collecting, or the owner releases it as above | |
| `running`/`finalizing` | outcome applied and workspace `finalize` done | `ended` | then `removeRun` (failures only logged; `classify` reports leftovers) |
| `running` (no step) or `launching`/`awaiting-receipt` | run process state `dead` (4.5: wrapper and child) and no `exit.json` | step `collecting` of `stdout.jsonl` and `stderr.log`, then as locally: a finished result found in the output is applied (`recoverFromOutput`), otherwise `lost` (reason `start-failed` when no receipt was ever seen) | positive evidence on the target; rows are checked in table order, `exit.json` before `dead` |
| any live state | status call `unreachable` | `unknown` | nothing asserted; no restart |
| `unknown` | a status call succeeds | the state and step it shows | |
| `unknown` | the run folder is missing on a reachable target | `lost`, reason `run-folder-missing` | |
| `running` (no step) | the owner or the reconcile cancels | `pendingCancel` set; `cancel` marker put; `stop(runId)` after the grace time; `cancelled` only once a reachable status shows `exit.json` or run process state `dead` | a failed `put` or `stop` keeps the run `running` with `pendingCancel`; this is the `cancelled` that counts as lease evidence |
| `launching` (any step) or `unknown` | the owner cancels | `pendingCancel` set; `cancel` marker written when reachable; `stop(runId)` after the grace time | `cancelled` once a reachable status shows the process gone, or it never started |
| `unknown` | unreachable longer than the run's `timeoutSec` plus 30 minutes | stays `unknown`; a `link.unreachable` signal (5.2) | the server never kills or restarts a run it cannot see |
| `unknown` | the owner releases the run (5.2) | `lost`, reason `owner-released`; the task is free again | the owner accepts that a second copy is possible; at the next reachable call `stop(runId)` with the `launch.json` identity, then the folder is removed |

### 5.1 Start contract with the dispatcher

- Machine choice. For a run whose profile `placement` is `any`, the dispatcher tries the local machine first, then the linked machines in `machines.json` order, taking the first that is eligible (5, first row) and has fewer live runs than its `maxRuns` (4.1). The local machine is full only when its own `maxRuns` is set and reached, so a run goes to a linked machine only when the owner has capped the local machine or the local machine is not eligible. The choice is passed as `machine` in the `reserveRun` input, stored on the run row once at reserve time, and never changed.

- For a run on a linked machine, `sessions.start` finishes staging and the spawn call, then returns `ok: true` with the run in any status of `ACTIVE_RUN_STATUSES` (a failed staging returns `ok: false` with the run `lost`). It does not wait for the receipt (the receipt arrives through the status poll). The dispatcher records the start (V4) for it as for a local run with a receipt.
- The dispatcher's clean-up after a failed start (`dispatcher/src/index.ts`, the two places that cancel a `launching` or `running` run after `ok: false`) never cancels an `unknown` run and never runs for a linked machine's `ok: true` start.
- `reserveRun` returns the existing row when the `runKey` matches (as today). Otherwise, for a run with a `taskId` (judgment runs have none and are not checked), it refuses when the task already has a run in `ACTIVE_RUN_STATUSES` (any machine). The contract response (`contracts/src/modules/sessions.ts`, `{ run, created }`) gains `refused?: 'task-has-live-run'`, returned with that run and `created: false`. `startOne` releases its token reservation and skips the task. This enforces one run per task, also against a re-request while a run is `unknown`.

### 5.2 Owner signals and release

- `link.unreachable`, `link.collect-failed`, `link.finalize-failed` (workspace `finalize` failing 10 times on a reachable machine) and `link.identity-unknown` (a live run whose `procState` stays `unknown` past `timeoutSec` plus 30 minutes) are health signals of the sessions module (red, with the run id and machine), shown where health is shown. They are not task asks: a task ask would set `openAsks` and move the run off the reconcile `normal` row, and `S3-cancel` would then cancel a healthy run.
- The owner releases a run with a new sessions operation `release(runId)` (CLI `kim run release <runId>`), accepted only from the owner principal and only for a live run on a linked machine that has one of these signals raised. It also accepts a run with a run-bound lease in `reclaim: pending` on an unreachable machine, and then only calls `confirmReclaim` (the owner takes the risk of an orphan child); the run's status is not changed. It is refused for any other run. It ends the run `lost`, reason `owner-released`, and sets `stopPending` and `removePending`; or, when the run had already exited, `ended`, outcome `fail`, reason `collect-failed`, with the folder kept for `classify`. Either way it keeps the leases under the lease-cap rules.

## 6. Failure behaviour

- A broken or missing link plugin: that machine is not a candidate (`dispatcher.candidate.skipped`, `reason=link-unavailable`); the server and the other machines go on.
- A machine whose `link` entry is removed from `machines.json`, or whose link plugin fails to load, has its existing runs treated as `unreachable` (so `unknown`, the `link.unreachable` signal and owner release apply).
- `probe` failing: the machine stays registered and is not a candidate until a probe succeeds.
- A script result that is not valid JSON between the sentinels: `failed`, with at most 500 characters of output in the trace event. Link trace events use an allowlist of fields (`machine`, `op`, `exitCode`, `latencyMs`, `errorKind`, `excerpt`). No values file and no environment value is ever traced.
- Clock difference: times written on the target are compared on the target only.

## 7. Not in this unit

- A channel from a remote run back to the server (decision 1).
- The schema re-request pass for remote runs.
- Providers other than claude on linked machines; `workspace-git-clone` and `workspace-p4` on linked machines.
- Deleting `apps/runner` (kept, marked superseded; removal after the smoke run).
- Editors and other desktop applications on a target (4.4).
- The owner signals and release of 5.2 (`kim run release`, the health signals `link.unreachable`, `link.finalize-failed` and `link.identity-unknown`, the stored `stopPending` and `removePending` fields), and the run-bound lease handling of 5 (`resources.attribute`, reclaim after an unreachable machine): no code requests a run-bound lease yet, and an `unknown` run stays `unknown` until its machine answers.

## 8. Order of work

1. This document, reviewed.
2. The slot contract, conformance suite, `link-local`; `RunStatus.unknown`, `step`, `pendingCancel`, sessions schema bump; `LIVE_RUN` in `dispatcher/src/reconcile.ts` and the status lists in the sessions module derived from `ACTIVE_RUN_STATUSES`; the `normal` reconcile row including `unknown`, with a test (task started, run `unknown` past the grace time: no action); the start contract of 5.1 (`sessions.start` for linked machines, the dispatcher's failed-start clean-up, `reserveRun` and `startOne` one-run-per-task check); the sessions module moved onto the slot (behaviour unchanged; existing session tests pass).
3. Wrapper-side executable lookup; provider `remote`, `target` and run files; the bundle build.
4. Workspace `remote` capability and `open(..., machine)`; `workspace-none` and `workspace-git-worktree` remote scripts; `machines.json` version 2 and migration; profile `placement`.
5. `link-ssh` against a fake `ssh`/`scp` pair (scripts that act on a local folder), conformance suite run against it, including a launch whose answer is dropped after the process was created. The status poll for linked runs (4.5 and the refresh rows of 5) ships in this step, with `link-ssh` and before any linked run can exist: `refresh` of a linked run, the receipt and heartbeat consumption, `unknown` to `running` or `lost`, and `pendingCancel` completion.
6. One smoke run on one real machine with the owner's go: probe (detached start, environment, executable), a short read-only run kept alive past the WMI provider host's idle recycle (over 5 minutes), disconnect during the run, reconnect, collect, clean.
