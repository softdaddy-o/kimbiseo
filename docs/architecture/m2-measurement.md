# M2 measurements

Measured on the development machine (Windows 11) with the real command line tools, driven through `kim run` on seeded tasks. Counts are single runs unless noted; treat them as indications, not statistics.

## Provider runs

| Provider | Result | Notes |
|---|---|---|
| Claude (default `worker-small` profile) | done, answer "pong", 21976 input tokens (one run) | Stream carried `hook_started` events, the init event listed tools and MCP servers, so the `loaded` field is filled from real output. |
| Codex | unmeasured | The service answered 429 on every reconnect until the 150 s run timeout. Only `thread.started`, `turn.started` and an `error` event were seen. The dialect parser is covered by fixtures built from those events plus the documented `turn.completed` shape. |
| Gemini | unmeasured | The account is not eligible for this client (`IneligibleTierError`). The command that was built (`-o stream-json --skip-trust --approval-mode plan -m flash -e none --allowed-mcp-server-names none`) was accepted up to that point, so the profile reached the real command line. Stderr is now classified as `auth`. |

## Start context (Claude)

Start context is shaped from the profile only (no name branching). A lean start (no settings, no tools, no MCP, no skills) lowers input tokens compared with the full default start; the exact numbers depend on the account's installed hooks and tools and are not published here. Safety checks that held in the real runs:

- Hooks ran in the default start (four hook-start events); with `--bare` none ran, and `--bare` together with a hook guard is refused before the process starts (unit test).
- The model allow list is checked before the run (command assembly) and after it (`modelsUsed`); a violation ends the run with outcome `policy`.

## Hidden window on Windows

Method: take a snapshot of all visible top-level windows (`tools/win-windows.ps1 -Snapshot`), start a run through the detached wrapper with a hidden window, list the visible windows owned by the run's process tree and its console hosts (`-RootPid`) while it runs, and compare with the snapshot.

Result: no new visible window or console host appeared during a run, so the wrapper start path needed no change.

## Hook survey (input to M5)

What the three CLIs offer for guards today, as seen in M2:

| Provider | Hooks | Tool allow/deny | Model allow list | Start context control |
|---|---|---|---|---|
| Claude | yes, from settings; skipped by `--bare` | flags for allowed and disallowed tools | checked by us before and after the run | tools, MCP, skills, system append, settings sources, bare |
| Codex | no per-run hook flag found | sandbox mode only (read-only or workspace write) | not enforced: the plugin refuses an allow list and reports no models | home folder and sandbox mode; the lean home is an option, off by default |
| Gemini | command hooks exist in the CLI, not controlled per run by this plugin | approval mode only (`plan`, `auto_edit`) | checked before the run and after it | extensions, MCP server names, skills |

Consequence for M5: only a provider whose manifest declares an `enforces` flag may be chosen for a profile that needs that guard; the registry contract tests check that a guard a plugin does not declare is refused. They do not yet check that a declared guard reaches the command.

Limits: the "unmapped workspace reported once" record is kept in memory, so it is recorded again after a restart. Resume arguments for Codex and Gemini re-requests are checked only against fixtures, not the real CLIs.
