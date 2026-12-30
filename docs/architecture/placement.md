# Placement: which machine, how many sessions per provider, which workspace (#1968)

## Executive Summary

- Goal: the owner can see and set, in one place, (a) how many sessions may run at once per provider (Claude, Codex), (b) how many per machine, (c) which project runs in which workspace on which machine, including company projects (`P-acme-*`) on the local PC.
- Scope: one new optional key and one new key syntax in `machines.json`, one dispatcher rule, one read query (`dispatcher.placement`), one CLI group (`kim placement`), one web block. No new file, no new store.
- Impact: a file without the new key behaves exactly as before. The server reads `machines.json` at start, so a change applies at the next server start.
- Risk: a wrong provider cap stalls the queue. The dispatcher says so in its `stalled` text and `kim placement` shows live/cap per provider.

## Non-Obvious Decisions

- **One source.** `machines.json` already holds machine caps and workspace maps; the provider cap goes there as a top-level key, not in a second file. `kim placement` writes it; nobody edits two places.
- **No format number change.** The new key is optional and additive; a file without it reads as before. An older program refuses the key (the schema is strict), so it never misreads it. Format 4 stays reserved for dropping `link` (resident-runner.md).
- **Provider cap is global.** It counts live runs of a provider on all machines, because the limit it protects (an account's usage) is not per machine. A per-machine cap stays the machine's `maxRuns`. Both must hold for a start.
- **A pattern key, not 24 entries.** A workspace key may end in `*` (`P-acme-*`): every project with that prefix. Exact key beats pattern; the longest prefix beats a shorter one. The bare `*` keeps its old meaning (tasks without a project) and is not a pattern for projects.
- **Company workspace is read-only by the plugin, not by the mapping.** The P4 workspace plugin (`workspace-p4`) with `allowOpenedInOwnChange: false` opens no file and submits nothing. With `true` a run may open files only in its own pending change list, and never submits. The mapping only names the plugin and its options.

## 1. Data

`machines.json` (format 3, unchanged number):

| Field | Type | Meaning |
|---|---|---|
| `providerLimits` (new, optional) | object: provider id -> `{ maxRuns: integer >= 1 }` | The most live runs (judgment runs excluded) of that provider, on all machines together. Absent provider: no cap, except that while no machine has a cap or a link, a provider without a cap keeps the old limit of one live run. Runs of a local session or a person (`external`) are not counted: they are not the dispatcher's own. |
| `machines.<id>.maxRuns` | integer >= 1, optional | As before: live runs placed on that machine. |
| `machines.<id>.quietHours` | `{ from, to, until }`, `HH:MM`, `HH:MM`, `YYYY-MM-DD`, optional | The time of day in which no run is alive on that machine (section 2b). Local time of the server; `to` earlier than `from` ends the next day. `until`, required, is the date on which the quiet hours begin for the last time. A value that cannot be read counts as none. |
| `machines.<id>.workspaces` | key -> `{ plugin, options, profile? }` | Key is a project id, a prefix pattern `<prefix>*`, or `*` (no project). |

Key rules (checked by the schema): a key has at most one `*`, and only as its last character; `*` alone means "no project"; an empty prefix pattern is not allowed.

Resolution of a project `p` on machine `m` (code, never a model): exact `workspaces[p]`; else the pattern with the longest prefix of `p`; else unmapped. A task without a project uses `workspaces['*']`, else the run folder. A workspace entry may name a `profile`: the run uses `<tier>@<profile>` when that profile exists and no `<tier>@<project>` does (a file name cannot hold a `*`, so a group of projects names its profile here); otherwise the tier profile, as before. The profile is chosen before the machine, so it comes from the entry of the local machine; the `profile` of an entry on a linked machine is not read.

A repository is chosen by name. An entry whose options name a `repo` does not serve through a catch-all key (`*` or `P-*`): it would put the code work of every new project into a repository nobody chose for it, and the run would find out only when it cannot commit. Such a project is unmapped, so its tasks stay `ready` and the task thread says which project has no workspace. Name the project, or a family of projects (`P-acme-*`), in `machines.json`.

## 2. Dispatcher rule

For one candidate task, before a reservation is tried for provider `P`:

| Condition | Result |
|---|---|
| `providerLimits[P]` absent | go on |
| live runs of `P` < cap | go on |
| live runs of `P` >= cap | `P` is skipped this round (`provider-full`, a skip counter and a trace decision); the next fitting provider is tried |
| every fitting provider skipped or denied | the task stays `ready`; `stalled` says `every fitting provider is at its limit` |

`providerLimits` also lets several runs be live (a start is tried while others live), as `maxRuns` already does. The local machine's default of one live run applies only when some machine sets `link` or `maxRuns`; a file with only provider limits holds back nothing by machine.

## 2b. Quiet hours

Purpose: a machine is free for a measurement at a fixed time each day without anybody pausing KimBiseo, and without a run being killed.

They end by themselves: `until` is required, and after that night they hold back nothing. A value that cannot be read holds back nothing either; the host then warns when it starts, and does not refuse to start. `kim placement machine-quiet` refuses to write such a value.

A start is allowed only when the run, using its whole time limit (`timeoutSec` of its profile) and two minutes for start and end, is over before the quiet hours begin. One function decides (`reachesQuietHours` in the contracts); nothing is stored. The sessions module, the only one that launches a run, asks it right before the launch, so it holds for every caller and however long the workspace took to prepare. The dispatcher asks it earlier as well, only to choose another machine and to spare the preparation.

| Start | Time limit used | When the quiet hours would be reached |
|---|---|---|
| a work run | the profile's | the task stays `ready`, reason `machine-quiet`; a profile with `placement: any` may go to a linked machine that is not quiet |
| any run at its launch (also a reserved run found after a restart) | the run's | the run is cancelled with the cause `start-refused` (it has no process yet and is no failed start), its workspace, lease and token reservation go back, the task stays `ready` |
| the second pass after an answer that misses its schema | the run's | no second pass; the first answer is judged as it is |
| a judgment run (always on the server's machine) | the profile's | the entry stays as it is and uses no attempt; `dispatcher.judgment.deferred` with reason `machine-quiet`. When only the launch is refused, what was counted before it is taken back in the judgment log (`unlaunched`, and `untried` when no run of the try was launched) |

- An external run (a session or a person claimed the task) starts no process here and is not touched.
- What the owner writes in the quiet hours is stored at once and judged after them.
- A program older than this key refuses a file that has it (strict schema). To go back to such a version, clear it first: `kim placement machine-quiet <machine> none`.

## 3. Read and write, one concept in the CLI and the web

| Surface | What | Source |
|---|---|---|
| `kim placement [--json]` | providers (limit, live), machines (link, `maxRuns`, effective cap, live), workspace keys per machine | query `dispatcher.placement` (dispatcher contract 1.8.0) |
| `kim status` | one summary line per provider and per machine from the same query | `dispatcher.placement` |
| web, Dispatcher page | the same two tables, "Same in the CLI: kim status, kim placement" | `dispatcher.placement` |
| `kim placement provider-max <provider> <n\|none>` | set or clear a provider cap | writes `machines.json` |
| `kim placement machine-max <machine> <n\|none>` | set or clear a machine cap | writes `machines.json` |
| `kim placement machine-quiet <machine> <from-to\|none> [until]` | set (with the last date) or clear the quiet hours | writes `machines.json` |
| `kim placement map <machine> <project-or-pattern> --plugin <id> [--profile <name>] [--option k=v ...]` | add or replace a workspace mapping | writes `machines.json` |
| `kim placement unmap <machine> <project-or-pattern>` | remove a mapping | writes `machines.json` |

The query answers what the running server loaded. A write changes the file only: it is checked against the schema first, a copy of the old file is kept as `machines.json.bak-<time>`, the new file replaces it in one step, and the command says "takes effect at the next server start". The web does not write.

## 4. Transitions of the setting

| Event | Who | Condition | Effect |
|---|---|---|---|
| `kim placement ...` write | the owner (CLI on the server's PC) | the new file passes `MachinesFileSchema` (the plugin id is checked when the server starts, not by the command) | file replaced, old copy kept; refused with the field name otherwise (nothing written) |
| server start | host | file valid | dispatcher gets the setting; invalid file: refused at start with file and field (as today) |
| each dispatcher round | dispatcher | cap set | section 2 |

## 5. Not in this unit

- A change that applies without a restart.
- A per-machine, per-provider cap.
- Writes from the web.
