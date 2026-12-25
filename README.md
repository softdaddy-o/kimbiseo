# KimBiseo

**Welcome to Singletasking.**

The more AI agents you run, the more your attention splinters. Now there is one to talk to.
Tell KimBiseo. You can forget the rest.

*This is the goal. Today the core through the resident server and packs (M0 to M4) and the tracker building blocks (M5 part A) are done; see [What exists today](#what-exists-today).*

## Today: AI multitasking

<p align="center"><img src="docs/images/multitasking.svg" alt="One person juggling six agent windows: waiting on me, stalled, out of quota, where was I, question buried, forgotten" width="400"></p>

You hop between windows, check in, re-instruct, and remember what you handed off. All of it is on you.

## With KimBiseo: singletasking

<p align="center"><img src="docs/images/singletasking.svg" alt="You talk to KimBiseo alone, and KimBiseo hands the work to workers for research, code, writing and review" width="400"></p>

You stay on the one thing you are doing. When something needs delegating, tell KimBiseo and go back to your work.

## Why you can hand it off and walk away

Singletasking starts with trust. You should never have to remember what you delegated.

1. **Nothing gets dropped.** Every task you hand off lives in a ledger. If the chat drops or the computer shuts down, the work is still there. You are asked only what you must decide, and finished work comes back with evidence.
2. **It sees things through.** If it gets stuck, it retries. If it has to wait, it waits and picks up again. When one model runs out of quota, another takes the baton.
3. **Split up for peak efficiency.** Work is broken apart and spread across workers and machines, each task with the model that fits it. A different set of eyes does the review.

## Behind the scenes

You see one conversation. Behind it, a core remembers and routes the work, and packs add the capabilities you need.

<p align="center"><img src="docs/images/behind-the-scenes.svg" alt="You connect to KimBiseo with one line; the system holds eight core modules, three built-in plugins, and as many packs as you add" width="860"></p>

This is the planned structure: one conversation between you and KimBiseo, and behind it eight core modules, built-in plugins, and as many packs as you add.

## No gaps, even overnight

When quota runs dry, when a computer restarts, when a reply is needed, the work does not vanish.

<p align="center"><img src="docs/images/no-gaps.svg" alt="Timeline: one model runs out of quota and another takes over, work resumes after a restart, and decisions are asked in one batch in the morning" width="860"></p>

State lives in KimBiseo's ledger, not in a chat window. So whatever shuts off, the work picks back up.

## Share machines and apps without collisions

Things only one session can use at a time, like an Unreal Editor, a build machine, or a design tool, are managed by ownership. Sessions never overwrite each other's work or shut each other down.

<p align="center"><img src="docs/images/shared-resources.svg" alt="Four sessions ask the resource manager, which assigns machines and apps through ownership and a waiting line" width="860"></p>

When Session A finishes with the editor, Session B takes it over automatically. If the session using it vanishes, the lock is reclaimed and passes to the next in line.

## More trustworthy and more efficient with use

KimBiseo does not just deliver results. It measures how it worked and fixes its own way of working for next time.

- **More trustworthy.** Stalls, misses, and your corrections are recorded with their causes. Instead of a promise to be careful next time, you get a rule or check that actually changed, so the same mistake does not pull you back in. As your decisions accumulate, it asks less.
- **More efficient.** Every run measures tokens and context size. It trims the bloat from the instructions read every time, saves expensive models for work that needs them, and adjusts order and model to your budget and limits. The more it does the same job, the less it costs.

## Everything you need to use AI properly

Using one agent well and getting real work done with many agents are different problems. KimBiseo fills the gap between them.

- **Ledger.** The state of all work in one ledger. The ledger is the source of truth, not a chat window or a session's memory.
- **Multi-agent.** Split work across several sessions at once, with different workers writing and reviewing.
- **Multi-model.** Pick the right model for each job, and carry on with another model when one hits its limit.
- **Multi-machine.** Run workers on your work PC, a build machine, and a laptop. Wherever they run, they report to the same ledger.
- **Resource and app ownership.** Anything only one session can use at a time, like an editor or a build machine, is ordered by locks. No overwriting, no shutting each other down.
- **Waits and retries.** Wait for a time, a human answer, or a resource, then continue. Failures are retried; if they keep failing, the task is parked and you are told.
- **Decisions and reports.** Only what needs deciding is asked, with options. Finished work is reported with evidence in the channel you already use.
- **Token management.** Budgets, startup-context budgets, per-run usage. Waste surfaces as a health signal.
- **Instruction management.** The instructions your AI reads are checked and tidied on a schedule. Duplicates, conflicts, and broken references are found, and size stays in check.
- **Continuous improvement.** Every failure leaves a cause and a prevention, hardened into a check so it does not happen again.
- **Tracing.** Why it decided, what it ran: all recorded. You can retrace any step.
- **Extend with packs.** Git, P4, Jira, Unreal, reports, oversight. Install from one git URL and fill in the values.

<p align="center"><b>Remembering what you handed off is KimBiseo's job.<br>Yours is the one thing in front of you.</b></p>

## What exists today

This page describes the goal. What is built is the core described below.

KimBiseo is a small task ledger plus dispatcher that runs supervised, short-lived
agent CLI sessions and records what happened. It is a monorepo of small modules that
only talk through validated JSON contracts, with plugins for providers and storage.

Status: M0 to M4 and M5 part A are done (see the status table in [the roadmap](docs/architecture/roadmap.md)); every stored format carries a version.
The ledger enforces a data-defined transition table and invariants. A task is created, run through a provider
plugin, records the result and token usage, and `kim trace --task <id>` shows the
chain of decisions and actions. Token budgets are decided per account window, a resident server runs the rounds and
scheduled jobs, packs add settings from a git address, and a tracker module with a fake and a Jira plugin
links outside issues to tasks. Storage, transports, providers, trackers and policy are plugins behind a registry.
On the roadmap, first: a one-way import of a retiring task ledger with its history, then waits, chat and notification, resource ownership, dashboards and a web front end.
The design is in [docs/architecture](docs/architecture/README.md).

## Commands

One entry for the user, a few commands around it. There is no shortcut that creates a task without judgment: a task needs a purpose, a success definition and a project, which the judgment run fills in. Rows marked *planned* are on the roadmap; the others exist today.

| Command | What it does |
|---|---|
| `kim chat` | an interactive console loop in the same terminal (no window or browser; it needs the resident server and says so when there is none): replies, open questions and their answers are shown in place, and every line you type is one entry |
| `kim chat "<text>" [--task <id>]`, or the shorthand `kim "<text>" [--task <id>]` (a sentence: one word that is no command is refused) | one-shot, then exits: sends one entry: the text becomes an inbox or thread entry, a judgment run interprets it, and code applies the result (with no judgment plugin installed the entry stays `new` and the command says so); `--json` prints the result |
| `kim import task\|dir\|issue` (`issue` replaces `kim take`, which stays as a hidden alias) | imports a task file or a folder of them with their history, or hands over an outside tracker issue |
| `kim grant heartbeat <key> --session <id> [--phase idle\|working\|critical] [--job-open]`, `kim grant extend <key> --session <id> --eta <minutes>` | the holder says it is alive (keeps a grant past its estimate from being reclaimed) and raises its own estimate |
| `kim grant keepalive <key> --pid <job pid> --session <id> [--detach] [--interval <sec>] [--max-minutes <min>]` | for a long job that no call of the holder beats for: beats the granted leases of the request while the job process exists, stops when it ends or the lease ends; one per request; `--detach` runs it hidden in the background, with no agent turn |
| `kim grant run <key> --session <id> [--timeout <sec>] [--keep] [--interval <sec>] -- <executable> [args...]` | waits for the grant, starts the command and keeps the grant alive while it runs, in one process (so nothing sits between the grant and the start), then gives the grant back (`--keep` keeps it); needs a running server; the exit code is the command's, 2, 4 and 5 mean it was not started; 6 means the grant ended (released, revoked, reclaimed) while the command ran, so the command and its children were stopped; everything from the executable on is passed to it untouched (a `-` argument too) |
| `kim import projects <file> [--tasks <folder>] [--dry-run]` | creates the projects that the task files name and the ledger lacks, from the adapter's projects file (`kimbiseo.import-projects` v1); a project that exists is never changed, a difference is a warning; `--tasks` refuses the run when a task file names a project that is neither in the file nor here; run it before `kim import dir` |
| `kim import grants <file> [--dry-run]` | writes the grants and the queue of an earlier system (a file the private adapter wrote) as leases and waiting requests; running it twice changes nothing |
| `kim grant request <resource...> --session <id> [--mode read\|write\|exclusive]`, `status`, `wait`, `list`, `release <key> --session <id> --contract-protection free\|needed` | a session asks for, waits for, lists and gives back a grant of a machine or editor; request ids are idempotent, and a keyless repeat of a waiting request reuses it; the default mode is `write` (readers still allowed), `exclusive` blocks readers too and needs `--note` with the reason; a `read` grant is what allows looking at an open editor; a queued request prints what to do meanwhile; only the caller's own lease can be released |
| `kim show`, `kim trace`, `kim status`, `kim events`, `kim run`, `kim release` | read state, follow events, finish ready tasks, give an issue back |

## Quick start

```sh
npm ci
npm run build
# a task enters the ledger through the contract (`kim import task`, `kim import dir`, or the SDK), then:
node apps/cli/dist/bin.js run
node apps/cli/dist/bin.js show <id>
node apps/cli/dist/bin.js trace --task <id>
```

State lives under `~/.kimbiseo` (override with `KIMBISEO_HOME`).

## Layout

- `packages/contracts`: interfaces, per-module contracts, plugin manifest schemas, trace event schema
- `packages/core/<module>`: ledger, trace, sessions, tokens, dispatcher, tracker, policy, health, resources, packs; registry (plugin sources, manifest checks, per-slot contract tests); host (configuration, module layout, backup, plugin commands, and the in-process composition of the built-in modules)
- `packages/plugins/<slot>/<name>`: built-in plugins: `provider/{claude,codex,gemini}`, `storage/{pglite,memory,remote}`, `transport/{inproc,stdio,socket}`, `tracker/{fake,jira}`, `policy/content`, `usage/claude`, `resource/process`, `workspace/{none,git-worktree,git-clone}`
- `packages/sdk`: testing kit (scripted stand-in CLI and fake provider, fake modules, golden replay, `createTestRegistry`); `@kimbiseo/sdk/testing` also re-exports the shared contract test suites
- `apps/cli`: the `kim` command; `apps/server`: the resident server; `apps/runner`: the remote runner; `apps/kim-tools`: stand-alone tools that serve a module layout or one module over stdin and stdout
- `tools/`: folder-based import-boundary check and the public gate
- `docs/`: notes that are not code (name collision record)

Import rules, enforced by `npm run check:boundaries` for sources, package manifests and tests:

- `contract-only`: core modules and plugins import only `contracts`; `core/host` is the composition root and may also import core
- `no-core-to-plugin`: nothing but a package manifest of an app names a plugin; plugins are reached at run time through the registry
- `sdk` imports `contracts` and `core/registry` only, so tests reach plugins through `createTestRegistry` (by package name or folder)
- nothing imports an app
- tests import only `contracts`, their own package and `@kimbiseo/sdk/testing` (app tests may also import core);
  golden fixtures live in each module's `test/fixtures`
- no provider or storage id literal in core or app sources

npm package names are flat (`@kimbiseo/ledger`, `@kimbiseo/provider-claude`, ...).

### The one exception: runtime helpers in contracts

`contracts` holds types and schemas, plus a few small runtime helpers that every module needs and that
cannot live in a module without breaking the import rules. This list is complete; anything else
that runs belongs in a core module:

- `defineContract`, `client`, `ContractError` and the storage error classes
- the shared storage field rule (`checkField`), the configuration error type and its helpers
- clock, id, logger, `redact`, `deepFreeze` and `sleep` helpers
- process helpers (liveness by pid and start time, tree kill)
- trace outbox helpers

## Configuration, backup and plugins

The state folder is `~/.kimbiseo` (`KIMBISEO_HOME`); settings are files under its `config` folder:

| File | Holds |
|---|---|
| `kimbiseo.json` | folders, retry and polling settings, backup target |
| `profiles/<name>.json` | one run profile per file |
| `resources.d/*.json` | resource definitions |
| `plugins.json` | declared plugins (`id`, `package` or `path`, `options`, `enabled`) and extra `pluginDirs` |
| `kimbiseo.topology.json` | which host runs which module, storage per module, transports |

Every file is validated at start. A bad file refuses the start and each problem is reported with its file, field and
reason (`kim config check` does only that). Secrets are never written in a file: a string under a key such as
`token` or `password` is refused; write `{"env": "NAME"}` and keep the value in the environment.

`kim backup [--to <dir>]` writes the database dump and the whole configuration folder, with checksums, into a
new folder; `kim restore --from <backup folder>` puts both back into an empty state folder and refuses anything else.
Both need the database to be free (no other `kim` process using it).

Plugins come from three sources, in this priority: `plugins.json` (explicit), the drop-in folder
`<home>/plugins/<id>/` and `pluginDirs`, and the built-in list. Each plugin folder has a `package.json` with a
`kimbiseo` field (`slot`, `apiVersion`, `entry`, optional `id`). A higher source hides a lower one of the same id and
a warning says so. If the highest-priority plugin of an id fails to load, it stays failed: the registry never falls back to a lower source (intended, so a broken override is seen, not silently replaced). `enabled: false` switches any plugin off; a plugin built for another major API version is refused.
`kim plugin list|add|remove|test` shows, registers (after contract tests), removes and tests plugins; changes apply at the
next start.

## Module layouts

Modules talk through contracts over a transport. `kimbiseo.topology.json` says which host runs which module, so the same
modules run in one process (`inproc`) or in several (`stdio`, or `socket` on 127.0.0.1 only) by changing that file only.
`kim-tools serve --topology <file> --host <name>`, `kim-tools module <path|package>` and `kim-tools check <file>`
serve, run alone and validate them. The built-in modules run in one process by default.

## Development

`npm run ci` runs the boundary check, the public gate and the tests (Windows and Linux in CI). Tests never call a
real model; they use a fake provider CLI. Install the commit hook once with
`git config core.hooksPath .githooks`.

Workflow: the gate for a change is local: build, tests and the public gate must pass on the developer's machine. After a push, development goes on without waiting for the hosted CI; failures of the hosted CI are collected and fixed in batches. Work is cut into units that one review can judge, and each unit is merged on its own.

## License

Apache-2.0
