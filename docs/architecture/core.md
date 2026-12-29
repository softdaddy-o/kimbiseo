# KimBiseo Core Design

This document is the canonical design of the KimBiseo core: modules, interfaces, schemas, transition tables and invariants. The pack format is in [packs.md](packs.md). Milestones are in [roadmap.md](roadmap.md). The design is split in three files: this file covers the conclusion, decisions, repository layout, module boundaries and interfaces (sections 1 to 4.14). [core-extensions.md](core-extensions.md) covers the extension points, packs, the built-in persona and data versions (4.15 to 4.18). [core-schema.md](core-schema.md) covers the data model, transition tables, invariants, dependencies and risks (section 5 and later). Section numbers are continuous across the three files.

## Conclusion

- KimBiseo is a small, modular task ledger and dispatcher for supervised agent CLI runs. The previous system stays in maintenance only. KimBiseo is built next to it.
- The public name is **KimBiseo** (repository `kimbiseo`, npm scope `@kimbiseo`, CLI `kim`).
- KimBiseo is **one public GitHub monorepo** (npm workspaces). The repository holds no personal or company information, no hard-coded paths or hosts, no ticket numbers and no persona names. Values that depend on an environment live in configuration and in **private adapters outside the repository**.
- **The ledger is separate.** The KimBiseo ledger and any other task ledger run apart for good. KimBiseo issues its own task ids; it does not synchronize with, or map back to, another ledger. Work enters through an external tracker link, or, for a legacy ledger that is being retired, through a one-way import (roadmap, MG) that keeps the history. Tracker integration is a system feature (`tracker`) and the tracker kind is a plugin: Jira ships as a default plugin (public). A local ledger of another system is a plugin in a private adapter. For each field, exactly one side is the source of truth (4.10, NOD 10 and 21).
- **CLI first.** `kim` does everything. The web UI is an optional front end over the same contracts. The resident server is a module host, and HTTP is an optional transport (NOD 25).
- **The user's turn is not a state.** A task that waits for an answer is `running`, and the open questions (`asks`) are the source of truth. The "who owns it now" label is a derived value (NOD 6).
- **Modules meet only behind JSON contracts.** Every module publishes versioned zod contracts (requests, responses, events). Other modules call it only through a contract client that does not know the transport. The transport (same process, shared socket, separate process) and the placement of each module are set in a placement file. Each module has a standalone CLI (`kim-<module>`, JSON lines) and golden contract tests. Operations that cross modules use idempotent `commandId` values and a coordinator (saga) instead of shared transactions. The dispatcher is a thin policy that composes other modules through contracts, and settings can replace it (4.13 and 4.14, NOD 23 and 24).
- Every external dependency (LLM provider, storage, tracker, resource, notification channel) has the same shape: "system feature + plugin" (4.11, NOD 20). Core schemas and code contain no closed enumeration of kinds. Plugins are declared in a settings file, and a registry loads and validates them at start. Default plugins use the same path (4.12, NOD 22).
- Packages are split so that each can be used alone: `contracts` (interfaces and shared utilities), `ledger` (a mini bug-tracking system), `dispatcher`, `sessions`, `resources` (resource kinds are plugins), `tokens`, `notify` (events to notification channels), `trace` (observation events), `health` (health score, a derived value), `tracker` (external tracker integration, tracker kinds are plugins), `hookd` (hook daemon) and `hook-client` (a small connection shim), storage implementations `storage-pglite`, `storage-memory` and `storage-remote` (read only), and provider adapters `provider-claude`, `provider-codex` and `provider-gemini`. Apps are `apps/server`, `apps/cli` and `apps/web`.
- **Storage is one asynchronous Storage interface.** The default implementation is PGlite (embedded Postgres). PGlite is one process and one connection, so exactly one Storage-owning process (`apps/server`) opens PGlite. **Every write is made by a package inside that process.** Other processes (CLI, web, sessions, remote runners) send only module contracts (`socket`, optional `http` transport, idempotent `commandId`). `storage-remote` is read only. A package never touches the database directly. SQLite and server PostgreSQL are replaceable implementations behind the same interface.
- **LLM execution is one Provider interface.** The default plugins (Claude Code headless, Codex `codex exec`, Gemini CLI) run one step through the same interface. Per-provider flags, output formats and error strings live only in the plugin package. The core does not know provider names and selects a provider by declared capabilities (4.12).
- Every session is short lived. One step is one run, and a run result is a structured value validated against a schema. Code performs state transitions. An LLM is called, in batches, only for work that code cannot decide (`judgment`).
- External workflow engines (five were reviewed, such as Temporal) are not used. Only their ideas are used. Shared functions come from installed npm packages (Kysely, zod, execa, pino and so on). Copying code is the last resort (section 6).
- Code from the previous system is reused only where it fits the boundaries (section 7). The boundary: **pure utility code is reused. Decision policy (wait extension, fail-open rules, exception branches) is derived anew from the failure scenarios.**
- The health score (`health`) is a derived value computed from observation events and metrics. Code formulas and configured thresholds produce a green, yellow or red result per module and overall, and the reasons link down to the problem event. It is read through a screen and a read-only API for a supervisor role (4.9).
- Observation, the hook daemon, resource plugins, settings files, backups and the health score follow the principle "at first only enough to avoid stopping work, then harden later". Each milestone includes only a minimal piece. The rest sits in the hardening milestone M10 (4.4 to 4.9, [roadmap.md](roadmap.md)).
- The roadmap has ten milestones plus a hardening milestone M10. The roadmap file is the source for the number of sessions, the calendar and estimates. M1 (ledger), M2 (sessions and providers) and M3 (tokens) run in parallel. The first slice, built right after the repository exists (input, task, one short run through one provider plugin, result recording, completion and tracing), does real work. The first operational flow is the M5 fast track.

## Executive Summary

| Item | Content |
|---|---|
| Goal | Build a public core made of packages that do not know one another (ledger, dispatcher, sessions, resources, tokens). A user environment attaches through private adapters and tracker links. An existing ledger is not synchronized or reverse-mapped; a retiring legacy ledger enters through a one-way import (roadmap, MG). |
| Scope | Public repository layout, monorepo comparison, module boundaries, Storage and Provider interfaces, schemas and transition tables, dependency packages, reuse candidates, fast track, coexistence, token goals, roadmap and risks. |
| Impact | KimBiseo executes only the work sent to it. An older system, if present, keeps running and is linked through a tracker plugin. Each system keeps its own screen. |
| Risk | PGlite is Alpha (0.6.1) and has no data-directory lock. Running two systems in parallel costs effort. Public-repository information leaks are possible. Some providers (Gemini among the defaults) do not guarantee structured output. Subscription authentication limits how far the starting context can shrink. Mitigations are in section 13. |

## Non-Obvious Decisions

1. **The Storage interface is a record API, not SQL.** Packages never receive a Kysely object or SQL. A package declares collections, indexes and unique constraints, and calls only `get`, `find`, `insert`, `update` (conditional), `append` and `transaction`. This lets the memory, PGlite, SQLite and Postgres implementations pass the same tests, and an import check enforces "a package never touches the database directly". SQL exists only inside `storage-*` implementations (Kysely internally).
2. **With PGlite, one process owns the database and there is one write path.** PGlite is one process and one connection, and in Node it has no data-directory lock (issue #1106 is open). The design solves this without giving up PGlite. The host process that opens Storage holds an exclusive lock (in the default placement this is `apps/server`). Modules that use the same PGlite file must live inside that host, and placement validation rejects any other placement (4.13). Each module namespace has exactly one writer: that module. Inside the host there is one connection, so transactions are serial and write skew cannot occur. Other processes call only module contracts (`socket`, `stdio`, optional `http` transport). `storage-remote` is read only (query tools, backup checks). There is no remote optimistic batched write. Reasons: `expect` cannot prevent write skew when a write reads other records (for example, a capacity check followed by a lease insert), an `append` seq cannot be returned from the middle of a transaction, and a second write path would appear. The design does not allow several CLIs that each open the database.
3. **A session does not write state.** For every run, a watcher wrapper writes the provider CLI output straight to files in the run folder and records the exit code. After a server restart the result is rebuilt from those files (5.4). The dispatcher validates and makes the transition. The only thing a session can write while running is a thread entry (`note`). Idle-report protocols, missing `nextStep` and self-reverted entries cannot occur by construction.
4. **All three default provider plugins run as CLI child processes.** The SDKs (`@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`) start the process inside the SDK, so we could not hold the pid and start-time receipt or kill by pid. Process lifetime judgment is a core requirement, so `sessions` starts the process itself. An SDK adapter may be added later as an option. Another reason: the Claude SDK license is not an SPDX license.
5. **Structured output is handled as a capability.** The Provider capability value `structuredOutput: 'native' | 'validated' | 'none'` distinguishes three cases. For `validated`, `sessions` validates the response with zod and requests once more on failure. The design never branches on the provider name. Among the default plugins, `provider-gemini` is `validated` (the Gemini CLI documentation has no flag that enforces a JSON schema).
6. **`queueIntent` merges into the state, and the user's turn is not a state.** A run candidate is the single condition `state='ready'`. Whether it is the user's turn to answer is computed from open questions (`asks`) and is not stored as a state. A task waiting for a question is `running`, and the owner label (`user`, `coordinator`, `worker`) is a derived value (5.1).
7. **A `waits` record is the source of truth for a wait condition.** A `kind` outside the enumeration, and a free-text owner, are rejected by Storage schema validation. The human-readable sentence is `label`, and it is never used for decisions.
8. **A new session is the default. Resume happens only within the same step.** The next step gives a new session a context bundle built from the ledger. This removes the repeated re-reading of context that long conversation sessions accumulate.
9. **Judgment runs are batched.** `judgment` waits and user text that needs interpretation are merged by a wake key, and code enforces a minimum interval and a daily cap.
10. **The KimBiseo ledger and any other ledger stay separate for good.** KimBiseo issues its own task id (`ulid`) and never moves tasks from another ledger. Work enters through a tracker link, and an external number is only the `externalId` in the link table. There is no move, freeze, tombstone, number-issuing delegation or merged screen. Reason: a move between two databases has no two-phase commit, so it needed freezing, tombstones, reverse mapping and an audit of every write path of the old system. Those devices were themselves a source of new defects. The link model is the same way existing systems use Jira, so it applies to any other tracker. The only change to an existing system is one filter: "do not assign work that was sent to KimBiseo" (see the roadmap).
11. **Boundary between code reuse and not adopting old solutions.** Pure utilities (parsers, process liveness, redaction, buckets, graph cycle detection) can be cleaned up and reused. State and decision policy (wait-extension rules, fail-open scope, exception branches) are derived anew from failure scenarios, not taken from the previous system. Reason: most old countermeasures were "add an exception branch on top of an existing structure", and that branch became the next defect. If a newly derived policy gives the same result as the old one, record the reason.
12. **Publishing follows this order: create private, pass the gate, switch to public.** Going public is hard to undo, so it happens only after the personal-information and secrets gate passes.
13. **`blockedBy` is the only source of truth for precedence.** A `task` wait has only `{mode}` and takes no separate predecessor list. Keeping the same fact in two fields would bring back a known failure.
14. **Safety devices do not drop silently when context shrinks.** Each run profile declares the list of safety devices that must remain. The content of the devices comes from a policy file in the private adapter, and public code only provides the place that receives a policy. Runs that need hooks do not use `--bare` (4.2). Whether a rule belongs in a hook or in the policy layer is an open question (Q2).
15. **KimBiseo carries only the instructions the system needs.** Only the result-schema description, judgment-run prompts and the context-bundle template are system instructions. User and project instructions (CLAUDE.md and the like) are outside the system, and whether to attach them to a run is a profile value in user settings. Checking whether a particular desktop application is in use is also outside the system (a resource plugin or an adapter does it, 4.6).
16. **Every judgment, action and failure is recorded as a structured event.** The goal is speed of cause analysis and improvement. The event format is a `contracts` contract, and one package, `trace`, owns the storage. The source of truth for state stays in `transitions`. `trace` refers to its seq and never restates state (4.4).
17. **A hook does not start a heavy process per call.** The resident server (`hookd`) decides, and the provider CLI calls only a small connection shim. When the server is down, observation and notification hooks pass through, and guard hooks that must block decide with locally cached rules (4.5).
18. **Settings files are the source of truth.** For easy backup, review and relocation, settings are files in the settings folder, and the database holds only runtime state (4.7).
19. **The health score is not stored.** The score is a derived value computed every time from events and metrics, so no second source of truth appears. The formula is fixed by code and tests, and only thresholds change by settings. A supervisor role only reads the score, and improvements become ordinary tasks (4.9).
20. **Every external dependency has the shape "system feature + plugin".** The targets are LLM providers, storage, external trackers, resources and notification channels. The feature package owns the contract, state and failure rules, and the plugin owns knowledge specific to the kind. Default plugins live in the public repository, and plugins for a personal environment live in an adapter (4.11).
21. **Tracker synchronization uses a per-field source of truth.** The external tracker owns the request content and closure. KimBiseo owns execution state, questions and deliverables. The opposite side's value is a projection, not a second source of truth. A change on the non-authoritative side is overwritten and an event is recorded. If it repeats, overwriting stops and an alert is raised. Work keeps running when the tracker is down, and only synchronization lags (4.10).
22. **The core has no closed enumeration of kinds and no name-based branching.** Provider, storage, tracker, resource and channel kinds are opaque plugin ids. Plugins are declared in a settings file. The server loads them at start through the registry and validates capabilities against a per-slot zod schema. Default plugins (`provider-claude`, `provider-codex`, `provider-gemini`, `storage-pglite`, `tracker-jira`, `resource-process` and so on) take the same path through a default list. The dispatcher, tokens and sessions select by capability. CI blocks core-to-plugin imports (4.12).
23. **Modules meet only behind versioned JSON contracts, and placement is a setting.** The Unix style is not a process per call. It is a thorough split along agreed inputs and outputs. Calls between modules go only through a contract client that does not know the transport. Same process (`inproc`), local socket (`socket`), separate process (`stdio`) and optional HTTP (`http`) are chosen by a placement file, and the core never assumes modules sit together. The dispatcher is also a thin policy that composes other modules only through contracts, so the placement file can replace it (4.13).
24. **Atomicity across modules is a saga, not a shared transaction.** One transaction writes only inside one module namespace. A step that spans modules (run start, result application, cancel, reclaim, import) is sent idempotently with a deterministic `commandId`, and a coordinator advances or rolls back interrupted steps. The age of an unresolved inconsistency is a health signal (4.14).
25. **CLI first.** The `kim` command does everything. The web UI is an optional front end (syntactic sugar) over the same contracts. The resident server is a module host and need not be a web server. `kim` calls contracts over the host's local socket (`socket` transport), and HTTP is one optional transport (only when a web front end or a runner on another machine needs it). No function exists only on a screen. The rule for every web page: it matches exactly one CLI command, or the internal state of exactly one module (resources, sessions, dispatcher, tokens, health), 1:1; no feature is built for the web alone; every value a page shows is also visible through `kim`, and a page says which command shows the same ("Same in the CLI: ..."). A view the CLI lacks is added to the CLI first (over a contract the CLI uses too), and the page follows it.
26. **Every stored data format carries a format version.** This is the precondition for migrating after going live. The rules are in 4.18. A data format without a version is rejected in review.
27. **The weight of a task specification follows the weight of the work, and completeness is decided by code.** The full specification (goal, checkable success criteria, exception table, scope, defaults, budget) belongs to the milestone and is filled in by a guided elicitation; a task inherits it by reference and carries only its own goal and one completion check; a request that only needs an answer gets a template and is never asked a question. The tier is derived from one stored attribute (milestone membership: `light`, else `micro`; there is no heavier task tier), the gate is a pure function, and success is judged from recorded check results, not from the worker's report. Imports and tracker tasks are never blocked: they enter in their mapped state, an open one with a draft specification written from its old fields (`basis.source='import'`); nothing is asked at import or at run start, because only a milestone is asked. Tables and transitions: core-schema 5.3b. Evidence: [docs/research/one-shot-task-specs.md](../research/one-shot-task-specs.md).

28. **Who works a task is a property of the run, not of the task.** `item.state` is the one source of truth (`running` means a live run holds the task). The worker is a pair (kind, id) recorded on that run: `kimbiseo` (derived from the process run kinds), `session`, `person`, `owner`. Work done outside KimBiseo is a run of kind `external` that goes through the same transitions (V4, V5 to V7, V10) and ends by submit, handback, handover or release. A session has a lease and lapses; a person or the owner has none and is only shown as `overdue` after an optional due time. Listings, reports and the web read the live runs and print the worker; the filters are by dispatcher, by elsewhere, and by worker id. Who is asked to perform a task is its set of assignees (actor references; assignee-model.md); the old values `kim` and `external` read as `[kimbiseo:auto]` and the class set `[session:*, llm:*, person:*]`. A task, a CL or a grant never keeps its own copy of a worker name. Details and transition table: dual-execution.md section 13.

29. **Situations are properties, and the workflow is a configurable diagram.** An owner decision of 2026-12-13 (README, Principles P1): every situation is stored as properties with normalized values and text is rendered from them; the task workflow is a state diagram over task state and assignee (states, transitions, guards, who may fire each, what each state asks of whom) with a built-in default that an installation can change and extend without code. The design is `workflow-config.md`. Until that is built, the V table in core-schema.md is the built-in default and no new fixed message may be added where a property would do.

## 1. Repository and package layout

### 1.1 Repository

| Item | Proposal |
|---|---|
| Name | **KimBiseo** |
| Location | GitHub repository `kimbiseo`, private at first |
| npm scope | `@kimbiseo/ledger` and so on |
| CLI | `kim` (the bin name of `apps/cli`) |
| Name collisions | Conflicts for the npm scope `@kimbiseo`, the GitHub repository and the `kim` bin name have not been checked (first task of M0) |
| Runtime | Node 22 LTS or newer (most dependency packages require Node 22 or newer), TypeScript, ESM |
| Supported OS | Windows first. macOS and Linux are also tested in CI |
| Going public | After M5 is complete and the public gate (below) is green, ask the owner to switch |

### 1.2 License options

| License | Features | Judgment |
|---|---|---|
| MIT | Shortest and most common. Only the copyright notice must stay. No patent clause | Default for personal public OSS |
| Apache-2.0 | Similar to MIT, plus a patent grant from contributors and termination on patent suit. A NOTICE file is needed | Preferred by companies. PGlite, Codex CLI and Gemini CLI use this license |
| MPL-2.0 | Weak file-level copyleft. Modified files must be published | Does not fit the goal of wide reuse |

- Chosen: **Apache-2.0**. Reason: the barrier to reuse is the same as MIT, and the main dependencies (PGlite, Codex, Gemini) use the same license, so notice management is simple.
- The license summary is general knowledge and the original texts were not opened.

### 1.3 Repository layout

Layers are separated by folder: contracts (`contracts`), core modules (`core/<module>`), default plugins (`plugins/<slot>/<name>`), development tools (`sdk`) and apps (`apps`). This replaces a flat list that mixed interfaces and default plugins.

```
kimbiseo/
  packages/
    contracts/              interfaces (Storage, Provider, Clock, Logger, EventBus, TrackerPlugin, ResourcePlugin, Channel), per-module zod contracts (4.13),
                            per-slot plugin manifest schemas (4.12), TraceEvent (4.4), small dependency-free utilities (id, time, retry, secret redaction)
    core/
      ledger/               mini bug-tracking system: tasks, state transitions, waits, questions, threads, transition log
      dispatcher/           rounds and event loop, wait release, candidate selection, result application, built-in persona data (`persona/kimbiseo/`, 4.17)
      sessions/             short-lived run lifetime (hidden spawn, receipt, heartbeat, timeout, pid kill), context bundle, result validation
      resources/            resource definitions, leases, heartbeat, expiry, reclaim, release-directive protocol
      tokens/               account availability, per-window budgets, usage records, run permits
      tracker/              external tracker integration: link table, synchronization, feedback-loop prevention, conflict rules (4.10)
      notify/               events to user channels (web, webhook), batching, deduplication
      trace/                observation event recording, query, retention (4.4)
      health/               health score computation (derived, nothing stored, 4.9)
      hookd/                hook daemon (hook decision engine inside the resident server, 4.5)
      registry/             plugin registry, manifest validation, default-list data file, per-slot conformance test bundles (`conformance/<slot>`) (4.12)
      host/                 module host library: loads the placement file, dynamically loads, assembles and starts module packages, connects transports and plugins through the registry (4.13). The only core module that imports `core/registry`
    plugins/
      provider/{claude,codex,gemini}/        Claude Code headless, codex exec and Gemini CLI command assembly, output parsers, error classification
      storage/{pglite,memory,remote}/        Storage implementations (pglite is the default: PGlite + Kysely with an exclusive data-directory lock; memory is for tests; remote is read only for other processes and rejects writes)
      transport/{inproc,socket,stdio,http}/  transports (http is optional, 4.13)
      tracker/jira/                          default tracker plugin (Jira)
      resource/{process,app-editor}/      default resource plugins (process: register one process name; app-editor: example connection point for an external actor that receives release directives)
      channel/{webhook,web,telegram}/        default channel plugins (webhook: `send-only` notifications; web: `apps/web` chat; telegram: a Telegram bot. web and telegram are `conversation` channels, 4.15.7)
      workspace/{none,git-worktree,git-clone}/  default workspaces (4.15.1)
      secrets/env/                           default secret resolution (environment variables, 4.15.14)
      judgment/llm/                          default judgment engine (builds a judgment-run specification from the built-in persona plus a per-point prompt, 4.17)
    sdk/
      testing/              test kit for plugin and module authors (reuses the conformance bundles of `core/registry`, golden-test frame, fake clock, fake provider CLI), the test registry `createTestRegistry`, fake plugin folders (`plugins/<slot>/<name>/`, import only `contracts`)
      hook-client/          small connection shim called by provider CLIs (no dependencies)
  apps/
    cli/                    command line `kim` for people and sessions. The default entrance to everything (a module contract client, NOD 25)
    server/                 the Storage-owning process. A module host started through `core/host`. It starts the modules placed on its host from the placement file, loads plugins through the plugin registry (4.12) and opens the local listening socket (4.13). It is not a web server (HTTP is an optional transport)
    kim-tools/              bundle of standalone per-module CLI executables `kim-<module>` (for example `kim-ledger`) (4.13). It starts one module and a storage plugin through `core/host` and `core/registry`
    web/                    optional front end: a screen over the same contracts (syntactic sugar). Everything still works with `kim` alone
    runner/                 remote runner (M7). A small resident process per machine. It runs locally through sessions and reports receipts, heartbeats and results through module contracts (`http` transport)
  examples/                 minimal settings without personal information
  packs/<id>/               public packs (4.16, packs.md): settings fragments, recurring task templates, instructions, included plugins. No pack is enabled by default
  docs/                     design and acceptance scenarios
```

- npm names stay flat: `@kimbiseo/<name>` (for example `@kimbiseo/contracts`, `@kimbiseo/ledger`, `@kimbiseo/registry`, `@kimbiseo/provider-claude`, `@kimbiseo/storage-pglite`, `@kimbiseo/transport-socket`, `@kimbiseo/testing`, `@kimbiseo/hook-client`). The folder hierarchy is for organizing the repository and does not show in install names.
- Import rules (by folder; dependency-cruiser in CI enforces them; every import outside this list is rejected):
  - `contracts` imports no other package. It uses only the external libraries `zod`, `ulid` and `luxon` (dependency table, section 6).
  - `core/*` imports only `contracts`. Core modules do not import one another and call each other through contract clients (4.13).
  - One exception: `core/host` imports `contracts` and `core/registry`. It does not statically import modules (`ledger` and so on) and loads them with dynamic `import()` using the package name in `modules.<name>.package` of the placement file (default modules are the same: the package names are in the default placement data file). Because of this, replacing a module (4.13) needs no special path. No other core module imports `core/host`.
  - `plugins/*` import only `contracts`. A plugin only implements interfaces from the contracts (4.11). The fake plugins in `sdk/testing/plugins/` follow the same rule.
  - Plugin code inside `packs/*` imports only `contracts` (same as `plugins/*`). The rest of a pack is data files and is not an import target.
  - `apps/*` import `contracts` and `core/*`. They never import plugins and connect to them only through dynamic loading by the registry (4.12). The standalone CLI (`apps/kim-tools`) and `kim plugin test` and `kim plugin add` (`apps/cli`) use `core/host` and `core/registry` under this rule.
  - `sdk/testing` imports `contracts` and `core/registry` (conformance bundles, `createTestRegistry`). `sdk/hook-client` has no dependencies.
  - Test code follows the same rules. No test imports `plugins/*`. Tests of `core/*` import only `contracts` and `sdk/testing`, and the registry loads the in-memory storage, transports and fake plugins from test plugin folders or a test `plugins.json` (4.12). The only route to a plugin, tests included, is the registry.
- After installation, user and external plugins go in `<KIMBISEO_HOME>/plugins/<id>/` outside the repository (default `~/.kimbiseo/plugins`), or `plugins.json` points at any path or package (4.12).
- Each core module's contracts live in `contracts` (the `<module>` entry point of `@kimbiseo/contracts`), and the module package holds only the implementation. The standalone CLI `kim-<module>` lives in `apps/kim-tools` (4.13).
- Each package has its own `README.md`, a public API (only the exports of `src/index.ts`) and its own `package.json` version. Versioning and publishing are per package with changesets.
- The import rule above (by folder) is the single rule. `trace` records write to the module's own `trace_outbox` in its own namespace, and `trace` pulls from it (4.4). Everything under `plugins/*` is a plugin, and the default ones are registered only through the registry.
- The event format (the record shape of the `events` log) is a public contract in `contracts`. `notify`, `dispatcher` and `tracker` read events through the ledger contract's event subscription (`afterSeq`). They never read another module's collections through Storage. The storage handle is bound to the module namespace, so it cannot reach another module's collections (4.13).
- Using `ledger` alone: install only `@kimbiseo/contracts`, `@kimbiseo/ledger` and `@kimbiseo/storage-pglite` (or `@kimbiseo/storage-memory`). `hookd` and `hook-client` can also be used alone as a hook decision server, without the rest of KimBiseo. They work without knowing sessions, providers or the dispatcher.

### 1.4 What stays outside the repository

| Item | Place |
|---|---|
| Persona names and localized wording | display settings of an adapter |
| Machine names, network addresses, paths, version-control connections | resource and external-integration settings of an adapter |
| Plugins for a private ledger as a tracker, tracker connection settings and credentials | adapter (the Jira plugin code is public; the address, account and import conditions are adapter settings) |
| Account lists and credentials | each CLI's own authentication and a secret file of the adapter (never in the repository or logs) |
| Model usage policy (for example a banned model) | adapter policy file. Public code reads only an "allowed models" setting |
| Concrete values of failure scenarios (ticket ids, people, figures) | private. The public `docs/` carries only generalized "problem" and "acceptance scenario" statements |

### 1.5 Adapters and the public gate

- An adapter is a private package outside the repository. It installs the public packages as npm dependencies (a local link during development).
- What an adapter does:
  - Tracker link: a private tracker plugin (4.10). It connects work that the user hands over in a KimBiseo chat to a KimBiseo task on the spot (chat assignment, no condition-tag rules), sends the execution state projection, summary, deliverable links and questions to the tracker thread, and pulls comments and reply commands from the tracker into KimBiseo. KimBiseo issues the task id and the external number is `externalId`.
  - Jira link: the address and account reference given to the public `tracker-jira` (M9).
  - Tracker write policy: which environment writes status and comments to which tracker is an adapter or user setting. The core has no write-ban rule.
  - Display names and wording: replace the role ids in public code (`user`, `coordinator`, `resource-manager`, `supervisor`) with persona names and localized wording.
  - Resources and external signals: machine resource definitions and plugin registration (desktop editors included), the external actor that actually performs release directives, and version-control state sent as `external` signals.
- Public gate (CI plus a commit-message hook):
  - Tools: secrets use `gitleaks` (existing tools first). Personal information uses custom `gitleaks` rules plus a private deny-list of strings (names, company, addresses, path prefixes, ticket-number patterns). The deny-list file is not in the public repository and is injected as a CI secret.
  - Scan targets: the working tree, the entire git history, **commit messages**, changeset records, pull-request titles and bodies, and package READMEs. A `commit-msg` hook and CI reject by the same list, so ticket numbers do not leak through commit messages.
  - The commit author email is fixed to a GitHub noreply address (local git settings in the repository, plus a CI check of author emails).
  - History baseline: the CI history scan starts after the commit named in `tools/public-gate-baseline.txt`. The history before the baseline has known deny-list hits; it must be cleaned up separately before the repository is made public. This is a recorded debt, not a loosening of the rules.

## 2. Monorepo versus one repository per package

| Criterion | Monorepo (npm workspaces) | One repository per package |
|---|---|---|
| Using a package alone | Publish each package to npm. Users need not know the repository | Same |
| Cross changes (interface change plus implementation fix) | One commit and one PR | Ordered PRs and releases across several repositories |
| Versioning | changesets create per-package versions and change logs | Manual per repository |
| CI | One place. Only changed packages can be tested | Duplicated settings per repository |
| Boundary enforcement | Must be enforced by import checks (not automatic) | The repository boundary enforces it |
| Burden for one maintainer | Low | High |
| Splitting later | `git subtree split` can split with history | Merging is hard |

- Recommended: **monorepo**. Reason: for one maintainer the cost of cross changes is the largest. The monorepo weakness, boundary leakage, is blocked by a CI dependency-graph check.
- "Several projects inside one project" is what the monorepo (workspaces) is. A GitHub Organization is a bundle of repositories and is not an answer to this question.

## 3. Module boundaries

| Package | Responsibility | Owned data (source of truth) | Public API (summary) | Does not depend on |
|---|---|---|---|---|
| `contracts` | Interface definitions, pure utilities | none | types `Storage`, `Provider`, `Clock`, `Logger`, `EventBus`; `ulid`, time-zone formatting, `nextAttemptAt`, `redact` | every other package |
| `ledger` | Task state transitions, waits, questions, threads, transition log, event publishing | `tasks`, `waits`, `asks`, `thread`, `transitions`, `events` | `create`, `transition(id, event, {rev, actor, evidence, commandId})`, `addWait`, `resolveWait`, `ask`, `answer`, `note`, `find`, `subscribe(afterSeq)` | sessions, providers, machines, tokens, trackers. `holder` and `runId` are opaque strings. The list of externally owned fields is injected at assembly (I8) |
| `dispatcher` | Thin policy: request wait-release decisions, select, sort and limit candidates, compose saga steps (4.14), coordinator, judgment batches, periodic jobs | `cursors`, `schedules` (execution state only), `dispatcher.commands` | Contract: `tick`, `status`, events `dispatch.*`. Other modules are called only through contract clients. Replaceable through `modules.dispatcher.package` in the placement file | the internals of other modules, provider flags (that is `provider-*`), budget formulas (that is `tokens`), lease arithmetic (that is `resources`) |
| `sessions` | Short-lived run lifetime: hidden and detached spawn, pid and start-time receipt, heartbeat, timeout, pid-tree kill, context-bundle assembly, result schema validation | Run-folder files (`receipt.json`, `heartbeat`, `stdout.jsonl`, `stderr.log` and `exit.json` in `<runDir>/<runId>/` are written by the watcher wrapper started for each run, and the derived `result.json` is written by the server); run records `runs` (owned by sessions because sessions is the source of truth for run lifetime) | Contract: `reserveRun`, `start({runId, provider, spec, runDir}) → RunHandle`, `cancel`, `handle.wait() → RunOutcome`, `handle.kill()`, `alive({pid, bornAt})`, `adopt({runId, runDir}) → RunHandle, RunOutcome or null` (reattach after a server restart) | task state, waits, budgets |
| `provider-*` | One provider's command assembly, output parsing, error classification, capability declaration | none | `Provider` interface implementation (4.2) and `manifest` (capabilities, 4.12) | every other package except `contracts` |
| `resources` | Resource definitions; lease request, grant, heartbeat, return, expiry, reclaim; observing resource state through plugins; issuing and tracking release directives | `resources` (definitions are loaded from settings files, 4.7), `leases`, `directives`, `resources.commands` | `request(resource, holder, {ttl, priority})`, `heartbeat(id)`, `release(id)`, `sweep(now)`, `owners(resource)`, `registerPlugin(plugin)`, `directRelease(resource, {reason})`, `ackDirective(id, by)`, `reportDirective(id, result)` | tasks, sessions, knowledge specific to a resource kind (plugin work). `holder` is an opaque string |
| `resource-*` plugin | Check that one kind of resource exists; optionally perform a release | none | `ResourcePlugin` (4.6) | every other package except `contracts` |
| `trace` | Record, query, retain and export the judgments, actions and failures of every component | `trace` (append-only log), `trace.cursors` | pull from each module's outbox, `query({taskId, runId, component, kind, from, to})`, `explain(taskId)` (later), `export(before)` | state decisions (records only) |
| `health` | Compute per-module and overall health scores, link reasons | `health.trace_outbox`, `health.external` (latest external metric values, 4.15.15). Scores are derived values. Thresholds live in settings files | `evaluate({inputs, rules, now}) → HealthReport`, signal definition table | the internals of every domain module (calls read contracts only), state changes |
| `hookd` | Decide provider hook calls (observation, notification, context, guard) and record results in `trace` | `hookd.trace_outbox` only (guard rules are settings files, cache files are derived) | `createHookd({rules, onEvent})`, connection point `/hook` (local socket, named pipe or HTTP) | task state (it only emits events) |
| `hook-client` | Connection shim called by provider CLIs. It passes stdin to `hookd` and returns the answer. Handles "no server" | none | executable `kim-hook <hookName>` | every package (no dependencies) |
| `tokens` | Provider account availability, per-window budgets, reservations, usage records, run permits | `accounts`, `windows`, `reservations`, `usage`, `tokens.commands` | `reserve({runId, provider, tier, estimate, excludeAccounts?}) → {allow, account, reservationId, reasonCode, retryAt}`, `record(runId, usage)` (confirms or releases a reservation), `release(reservationId)`, `observe({account, kind, usedPct, resetAt, source})` (4.15.15), `refresh({account})` (reads the account windows through a `usage` slot plugin, 4.15.16), and the query `checkModels` (4.15.6). Window readings from plugins and from `observe` go through one merge rule (4.15.16) | tasks, resources |
| `notify` | Deliver ledger events to user channels, batching and deduplication, and per-task channel choices (`--notify` on the entrance that creates the task) | `deliveries`, `notify.taskChannels` | `createNotifier({subscribe, storage, channels, rules})`. Events are read through the ledger contract's event subscription (`afterSeq`, own cursor `notify.cursors`). It receives implementations of the `Channel` interface (`contracts`) | the ledger package (no import), task state decisions |
| `tracker` | External tracker links; import, push and pull; feedback-loop prevention; conflict and disconnect handling | `links`, `tracker.assignments`, `tracker.commands` | `registerPlugin(plugin)`, `assign({trackerId, externalId, via})` (chat assignment), `release(taskId)`, `pull(trackerId, ids?)`, `relink(taskId)`, `status()`. Events are read through the ledger contract's event subscription, and writes go through ledger contract commands | knowledge specific to a tracker kind (plugin work), ledger internal collections |
| `tracker-*` plugin | One tracker's lookup, state mapping, status and comment writes | none | `TrackerPlugin` (4.10) | every other package except `contracts` |
| `storage-*` | Storage interface implementations | physical storage | `createStorage(options) → Storage` | domain packages |

- Every write API takes a `commandId` (a ulid made by the caller). A second call with the same `commandId` returns the first result and writes nothing. If the connection drops, the caller sends again with the same id. Idempotency records live in the per-module namespace collection `<module>.commands`. The commandIds of cross-module steps are made deterministically (4.14).
- Every module records its judgments (candidate exclusion, permit, refusal, extension and so on), actions (transition requests, run starts, directive issuing and so on) and failures in its own namespace `trace_outbox`, and `trace` pulls them (4.4). No package co-owns one shared collection.

## 4. Interfaces

### 4.1 Storage (asynchronous)

```ts
interface Storage {
  define(schema: CollectionSchema[]): Promise<void>;      // collections, fields, indexes, unique constraints, version (migration)
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>; // all or nothing. No nesting
  close(): Promise<void>;
}
interface Tx {
  get(c: string, id: string): Promise<Rec | null>;
  find(c: string, q: Query): Promise<Rec[]>;               // q: where(eq, in, lt, lte, gt, gte, isNull) + orderBy + limit
  insert(c: string, rec: Rec): Promise<void>;              // a unique-constraint violation is a ConflictError
  update(c: string, id: string, patch: Partial<Rec>, expect?: Partial<Rec>): Promise<boolean>; // returns false when expect does not match (conditional write)
  append(log: string, entry: Rec): Promise<number>;        // append-only log, returns a monotonically increasing seq
  read(log: string, afterSeq: number, limit: number): Promise<Rec[]>;
}
```

- Field types are `string`, `int`, `bool`, `timestamp` and `json` (validated by a zod schema). For an enumerated field the value list is written in the schema and the implementation rejects other values.
- A `find` without an index is an error in development mode. This blocks, at the schema stage, rounds that slow down through full scans.
- When one transaction exceeds its time limit (default 200 ms), a warning metric is emitted. No external call, LLM call or file I/O happens inside a transaction (a code review rule, plus a test check using a fake clock).
- `storage-pglite`: persists in the PGlite `dataDir`. At start it takes an exclusive lock with `open(wx)` on `dataDir/.lock` plus pid and start time. This is the only lock method. If a live owner (same pid and bornAt) exists, start is refused. The lock is taken over only when there is positive evidence that the owner died. There is no time-based forced release. Reason: in reproductions of PGlite issue #1106, a second process opening the directory corrupted the checkpoint (6 of 6). A lock based on modification time (`proper-lockfile`) is not used. Backup is a periodic `dumpDataDir` run with a configurable retention count.
- `storage-memory`: an in-memory implementation that passes the same contract test bundle. All package tests run on it.
- `storage-remote`: a **read-only** HTTP implementation for other processes. Only `get`, `find` and `read` ask the server. `insert`, `update` and `append` inside a `transaction` are rejected with `ReadOnlyError`. Use: query tools outside the server (report generation, backup verification, diagnostics). Every caller that needs to write uses module contracts (`socket`, optional `http`). Write skew, the `append` seq problem and a second write path (NOD 2) cannot occur by construction.
- Inter-process communication (CLI first, NOD 25): `apps/server` (the module host) opens one local socket by default (`socket` transport: a Windows named pipe, otherwise a Unix socket, JSON lines). `kim` and other hosts on the same machine call module contracts through this socket (the only write entrance). HTTP (`transport-http`, `hono`: `/api/<module>/v<major>/<op>` and read-only `/storage/*`) is optional and is turned on only when a web front end or a runner on another machine needs it. When on, it binds to the configured address (default 127.0.0.1) and uses token authentication.
- CLI async contract (M4, with the resident server). The CLI is a thin client of module contracts, and a web front end uses exactly the same contracts (create, query, event stream, answer a question). No function exists only in the web UI (NOD 25).
  - One user entry, the chat path (roadmap CH2a). `kim chat` is pure CLI: it never opens a window, a browser or a web page and never starts a GUI or a server. With no text it is an interactive console loop in the same terminal (stdin and stdout, plain text; it ends on end of input or Ctrl-C): it shows the replies, the open questions and their answers in place, and each line the user types is one entry. `kim chat "<text>" [--task <id>]` is one-shot: it writes the entry, prints what the judgment run did (or the acknowledgement) and exits; the bare `kim "<text>" [--task <id>]` is shorthand for exactly that one-shot form when the text has a space; one word that names no command is refused with a hint, so a mistyped command never becomes a request. Both are documented and appear in help. The web chat page (roadmap CH3) is a separate channel served by the server; the CLI never launches it. Text without a task becomes an `inbox` entry, text with `--task` a `thread` entry; the judgment run interprets it and code applies the result (4.17). There is no user shortcut that creates a task without judgment: a task made from a sentence needs a purpose, a success definition, the user's words and a project that only the judgment run and its code checks provide (the `create` action, 4.3). Scripts, tests and automation create tasks through the SDK or the ledger API (`ledger.create` with the full field set). `kim do` is removed; there is no hidden development command either. Tests create tasks through the ledger JSON input.
  - `kim show <id>` and `kim status` query state.
  - `kim events --follow [--task <id>] [--after <seq>] [--json]` streams ledger events ordered by `seq`, using the ledger event subscription (`afterSeq`). It is resumable with `--after` and runs over the local socket. The `http` transport serves the same stream as SSE.
  - `--notify <channel-id>` on a task-creating entrance selects a notification channel for that task (completion, question, failure). Channels, webhooks (POST callbacks) included, are registered once in `channels/*.json`. The CLI never accepts an arbitrary callback URL (secrets and validation).
  - `kim import issue <tracker>:<id>` is the chat-assignment entrance (4.10, "Entrance"; it sits next to `kim import task|dir`, roadmap MG2b). `kim take <externalId> [--tracker <id>]` (merged in unit B1) becomes a hidden alias of it that prints a hint; `kim release <externalId> [--tracker <id>]` stays. In chat the same thing is the `assign` action of the judgment run (user-facing name: import issue). The entrance works before M6. `--tracker` may be left out when exactly one tracker plugin is loaded. They need a host that answers; they are not put in the outbox, because a hand-over reads the external issue first.
  - Every command has `--json` output.
  - One rule for "no server": if the database lock is free, `kim` starts an in-process host and handles any command itself (`kim run` runs in the foreground; a command with an issued token in a home that a server serves does not, [caller-identity.md](caller-identity.md)). Only when another host holds the lock but cannot be reached, or under the token rule above, does `kim` report "server down" and put commands that change an existing task (hold, resume, close) into the outbox; creating a task is never queued.
- Server supervision and input during downtime:
  - An OS scheduled task (on Windows, a hidden `wscript` wrapper) watches and restarts the server. At start the server waits up to 60 seconds for the database lock when a short-lived `kim` command holds it (then it exits with 1 and the wrapper starts it again); when another server is already running it exits at once with code 3, and the wrapper does not restart after 0 (stopped on request), 2 (bad configuration) or 3. It then prepares in this order: lock, migration, run reattachment (5.4), open the listening socket (and HTTP if on).
  - "Server down" means another host holds the database lock but cannot be reached, or a command with an issued token finds no server in a home that a server serves (the rule above). Then CLI and web writes that change an existing task return "server down" after the short startup wait, and the CLI leaves the command file in a local retry queue (`<stateDir>/outbox/`) so that it can be sent again with the same `commandId`, and sends it when the server returns. The file records the principal that queued the command, and only the next `kim` command of that same principal sends it: the server records a command for the connection it comes from, so another caller would send it under a wrong name. A later command on the same task waits behind it. Creating a task is not queued. The optional web front end shows the button as disabled.
  - Log retention: `events`, `thread` and `transitions` are append-only. After a configured retention period (default 90 days), the logs of completed tasks are exported to compressed files (JSONL.gz) and deleted from Storage. Metrics: row count per collection and PGlite memory usage.

#### Backend selection

```ts
// apps/server. The storage plugin is the one entry in plugins.json with slot='storage' (4.12). The core does not know kind names.
// kimbiseo.json: { storage: { plugin: "<plugin id>" }, backup: { everyMin: number, keep: number } }
const storage = await registry.create('storage', config.storage.plugin); // options (dataDir, url, token) are the options of that plugin entry
const ledger = createLedger({ storage, clock, logger }); // a package receives only the Storage interface
```

| Storage plugin (package) | Position | Use | Notes |
|---|---|---|---|
| `storage-pglite` | default | single-PC centered operation | M0 measurement gate (Windows persistence, lock, restore) |
| `storage-sqlite` (later) | replacement | when PGlite cannot pass the M0 gate, or for a very small install | Not the default because the bundled SQLite 3.49.1 of `node:sqlite` (Node 22.16) is in the range of the WAL-reset bug (3.7.0 to 3.51.2, fixed in 3.51.3). Using it needs `better-sqlite3` bundling 3.51.3 or newer, with a pinned version |
| `storage-postgres` (later) | replacement | many machines writing heavily at the same time | burden of a resident service and backups |
| `storage-memory` | test | all package tests | no persistence |
| `storage-remote` | other processes | query tools outside the server (when the optional `http` transport is on) | read only. Writes go only through module contracts |
- Later implementations: `storage-sqlite` (better-sqlite3), `storage-postgres` (pg). Any implementation that passes the same contract tests can be plugged in.

### 4.2 Provider

```ts
interface Provider {
  id: string;                                   // opaque plugin id (set in plugins.json). The core never branches on its value
  capabilities: { structuredOutput: 'native' | 'validated' | 'none'; sessionId: boolean; resume: boolean; reportsCostUsd: boolean;
                  hooks: 'command' | 'http' | 'none'; enforces: Enforces; windows: string[] };   // same values as the manifest (4.12)
  command(spec: RunSpec): { file: string; args: string[]; env: Record<string,string>; stdin?: string };
  parse(stdout: string, stderr: string, exitCode: number): ParsedRun;     // result, session id, usage
  classifyError(p: ParsedRun): { class: 'quota'|'rate'|'auth'|'api'|'tool'|'confinement'|'crash'|'none'; retryAfterSec?: number; resetAt?: string };
}
interface RunSpec { prompt: string; systemPromptFile?: string; schema?: JsonSchema; cwd: string; model: string; effort?: string;
  tools?: string[]; resumeSessionId?: string; profile: string; guards: Guards; timeoutSec: number; runId: string;
  instructions?: 'inherit' | 'none' | string[];  // 4.15.13
  binding?: { env: Record<string,string>; contextLines: string[] } }  // lease binding, 4.15.2
// Guards: { hooks: string[]; allowTools: string[]; denyCommands: string[]; allowModels: string[] } — the content comes from the adapter policy file
interface ParsedRun { text: string; structured?: unknown; sessionId?: string;
  modelsUsed: string[];                         // model values actually printed in the provider output (automatic fallback included)
  usage?: { input: number; cachedInput: number; output: number; costUsd?: number } }
```

| Default plugin | Run form | Structured output | Resume | Usage |
|---|---|---|---|---|
| `provider-claude` | `claude -p --output-format json --json-schema <f> ...` | native | `--resume <id>` | `usage`, `total_cost_usd` (a client-side estimate) |
| `provider-codex` | `codex exec --json --output-schema <f> ...` | native | `codex exec resume <id>` | `turn.completed.usage` (no USD; computed from a price table) |
| `provider-gemini` | `gemini -p -o stream-json --approval-mode <m> ...` | validated (core validation + one re-request) | `-r <id>` (session id or index) | `stats` |
| `provider-anthropic-api` (available, not on by default) | the bundled one-request runner (`node runner-main.js`) sends the prompt from stdin to `<baseUrl>/v1/messages` with streaming | validated | none (one request is one run) | `message_start` and `message_delta` usage, cached input kept apart; no USD |

- The table above lists implementation facts of each default plugin. The core does not know this table and looks only at the `manifest` capabilities (4.12).
- `provider-gemini` uses `stream-json` from the start. The session id is not in `-o json` output and appears only in the `init` event of `stream-json`.

- The default mode of `provider-claude` is the headless CLI. An Agent SDK (`@anthropic-ai/claude-agent-sdk`) mode may be a second implementation of the same Provider interface. SDK mode can use `outputFormat: json_schema` and `settingSources: []`, but there is no guarantee that the SDK gives a pid receipt. So it is turned on only after M2 confirms that a receipt can be obtained. The SDK is an optional (peer) dependency and its license is not an SPDX license, so it is not bundled.

| Run profile (core name) | Use | Interpretation by `provider-claude` | Interpretation by `provider-codex` | Interpretation by `provider-gemini` |
|---|---|---|---|---|
| `worker-small` | lookups, small edits | lower model, system prompt file, tool limit, empty MCP settings, slash commands off | lower model, dedicated `CODEX_HOME`, `--sandbox workspace-write` | lower model, dedicated context file name, `--approval-mode auto_edit` |
| `worker-large` | implementation, design | above + higher model | above + higher model | above + higher model |
| `judgment` | judgment run | built-in persona `kimbiseo` + per-site prompt (4.17), read-only tools | read-only sandbox: it stops writing, not reading, so the plugin declares `capabilities.judgmentReadsFiles` and `kim plugin list` says so | `--approval-mode plan` |

- Model names of profiles, the allowed-model list and the provider preference list (plugin ids in order) are settings data. The dispatcher chooses the provider by capability: from the plugins that declare the capabilities a profile requires, the first one in preference order that `tokens.reserve` permits (4.12). No code branches on a provider name.
- The context-shrinking items in the table above (empty MCP settings, restricted settings sources, `--bare` and so on) can also delete safety devices. Fact: Claude `--bare` reads no hooks, skills, MCP or CLAUDE.md, does not run hooks given through `--settings`, and does not use a subscription login (Claude Code headless documentation). Therefore:
  - Each profile declares a `guards` list: hooks that must run, an allowed-tool list, forbidden command patterns and an allowed-model list. The content of the list comes from the private adapter policy file. Public code only provides the place that receives `guards` and the place where `provider-*` converts them into provider-specific forms (hook settings files, tool-allow arguments, sandbox values).
  - `provider-*` refuses to assemble a command when a shrinking item of the profile turns off any item of `guards` (for example, `--bare` for a profile that has a hook guard). There is no path where a guard drops silently.
  - The guards that can be enforced differ by provider (for example, the default `provider-codex` declares that it approximates forbidden commands only through sandbox and approval policy). A provider declares `Provider.capabilities.enforces: {hooks, denyCommands, allowTools, allowModels}`. The dispatcher removes from the candidate providers of a task any provider that cannot enforce that task profile's guards. If no provider remains, the task is not run and goes to a `judgment` wait. So "the other provider ran it and had no guard" cannot happen.
  - Automatic check per run: if the provider reports what it actually loaded (for example the `system/init` and hook events of the `stream-json` that `provider-claude` reads), `provider.parse` extracts the loaded hooks and tools, and a difference from the profile guard is recorded as result `policy`. Whether `--json-schema` and `stream-json` can be used together is confirmed in M2 (assumption).
  - The allowed-model check happens twice: the pre-run argument (`model`) and the post-run `ParsedRun.modelsUsed`. If a model outside the allowed list appears afterward, the result is recorded as `policy` and an alert is raised (automatic fallback detection). `policy` is not a retry target (V10). It goes straight to V11 (`judgment` wait) so that the same fallback does not use the forbidden model three times.
  - Whether to keep safety devices in hooks or move them to a policy layer of the core (`sessions` checks before the command runs) is open question Q2. Either way, the M2 measurement table has a "safety device works" column ([roadmap.md](roadmap.md)).

- Price tables, model lists and allowed models are settings data. They are never hard-coded.
- Starting-context shrink profiles (system prompt file, tool list, MCP settings, settings sources, Codex dedicated home, Gemini context file name) are interpreted by `provider-*` from the `profile` name.
- Context composition (basis: measurements show the first call at about 59K tokens for Claude and about 32K for Codex, about 90K after mandatory start reads, and 2 to 11 compactions per run): a profile has `context` and `startBudget`. Values are `profiles/*.json` settings.
  - `context`: `settings` (list of settings sources), `tools` (allowed tools), `mcp` (MCP settings file, empty by default), `skills` (`none` or a list), `systemAppend` (a file to append), `mandatoryReads` (files that must be read at start). The provider plugin converts them to its own arguments. Items it cannot convert are not declared in `capabilities.context`, and the dispatcher removes that provider from the candidates of any profile that requires the item (the same rule as `guards`).
  - `startBudget`: a start-context budget (tokens) per role (profile). The default is half of that provider's compaction limit (exception: the `judgment` profile is 16K, 4.17.3). Exceeding it does not block the run (fail-open) and is surfaced by `context.*` signals (4.9).
  - The start-context size is a derived value computed from the first-turn input usage (`usage`) and the instruction-source record (4.4 `sessions.run.context`). It is not stored separately.
  - Stages: M2 = fields, interpretation and events. M4 = signals. Not in the first slice.

### 4.3 Context bundle and result schema

- Context bundle (built by the dispatcher from the ledger): task description, `nextStep`, the last N thread entries (default 10), unresolved questions and answers, summary of the previous run, and the result schema description.
- Result schema (the only state input that a session produces):

```json
{
  "outcome": "result | next | wait | ask | fail",
  "summary": "one-line conclusion",
  "result": { "artifact": "result file path", "ack": "user | auto" },
  "next":   { "text": "one-line next step", "tier": "small | large" },
  "wait":   { "kind": "task|time|file|external|lease", "on": {}, "until": "ISO", "label": "one line" },
  "ask":    { "kind": "direction|decision|user_action", "subject": "question key", "question": "", "options": [], "recommend": "", "reversible": true },
  "fail":   { "reason": "api|tool|blocked|other", "retryable": true, "detail": "" }
}
```

- Only the one sub-object that matches `outcome` is required. If there is no result, or the schema is violated, the run is recorded as `invalid` and follows the retry rule (5.3 V10).
- `ask.subject` is the question key (for example `resource-owner:editor:<resource id>`). If an answer to the same key already exists, `ledger` does not create the question and returns that answer as the result.
- The `on` of `wait.kind=task` accepts only `{mode: all|any}`. Predecessor tasks are the task's `blockedBy` (NOD 13).

#### Judgment run result schema

A judgment run (`runs.kind='judgment'`) looks at several tasks and inbox entries tied by a `wakeKey` in one pass. Its result uses the schema below, not the work-run schema, and the only actions it can request are those in the table.

```json
{
  "summary": "one line",
  "actions": [
    { "op": "create",  "via": "<inbox id>", "title": "", "project": "<project id>", "kind": "work", "milestone": "<milestone id or null>", "spec": { "goal": "", "check": {}, "output": {} }, "lane": "normal", "tier": "small|large", "blockedBy": [] },
    { "op": "promote|demote", "taskId": "", "reason": "" },
    { "op": "answer",  "taskId": "", "askId": "", "answer": {}, "via": "<source entry id>" },
    { "op": "hold",    "taskId": "", "reason": "", "until": "ISO|null" },
    { "op": "close",   "taskId": "", "evidence": "" },
    { "op": "resolve-judgment", "waitId": "", "verdict": "met|extend|escalate", "until": "ISO|null" },
    { "op": "note",    "taskId": "", "text": "" },
    { "op": "route",   "inboxId": "", "taskId": "" },
    { "op": "drop",    "inboxId": "", "reason": "" },
    { "op": "assign",  "via": "<user entry id>", "tracker": "", "externalId": "" }
  ]
}
```

| op | Corresponding transition | Condition (decided by code) |
|---|---|---|
| `create` | V1 (`lane=normal` only) | The inbox entry in `via` is in `new` state. Only the user creates a fast-track task. The task must be complete for its tier (core-schema 5.3b: a `micro` task is completed by code from the template of its `kind`, and a `light` task needs a goal and one check), and code checks it before anything is written: `title`, `project` (an id that exists in `projects`; a project is never guessed), the fields of its specification tier (core-schema 5.3b, in place of the former `body.purpose`, `body.successDefinition` and `body.detail`): a `micro` task needs only the request text, and a `light` task a `goal` and a check (there is no heavier task tier: the result specification lives on the milestone); `body.userWords` is filled by code with the text of the `via` entry, verbatim (a different value is overwritten); when the create pairs a `clarifying` entry with its follow-up (see `clarify`), it is the texts of both entries in time order, each verbatim, joined by one newline. A missing field is refused with `create-incomplete` and the field names, an unknown project with `create-project-unknown`, and an open task of the same project with the same title (case and spacing ignored) with `create-duplicate:<taskId>`. When J1 cannot find a matching project it uses `clarify` instead of creating a task; when an open task already has the same goal it routes the entry to that task (`route`) instead of creating a second one |
| `promote`, `demote` | V2, V3 | a reason |
| `answer` | V14 | `via` is a user entry that was written after the target question was created. Recorded with `actor=user` |
| `hold` | V15 | A reason is required |
| `close` | V17 | Only when there is no unanswered question (if there is one, only the user closes) |
| `resolve-judgment` | V12, V13 | The target wait has `kind=judgment` and is unresolved |
| `note` | none (state unchanged) | — |
| `route`, `drop` | none (inbox state only) | The inbox entry is `new` |
| `clarify` | none (inbox state only) | The inbox entry is `new`; it becomes `clarifying` and stores a one-line `reply` for the user (site J1 only). Pairing rule: the next entry of the same author on the same channel is read by J1 together with the `clarifying` entry; when that creates a task, both entries become `created` with the same `taskId`. An author has at most one `clarifying` entry per channel (a second `clarify` is refused). Close: J1 may `drop` the paired entries, and code sets a `clarifying` entry with no follow-up within `clarifyExpireHours` (default 72, at least 1, a setting; counted from the question, the ledger event `inbox.clarifying`, not from the time the entry was written) to `dropped` with reason `clarify-expired` (no LLM call; the age appears in `ledger.inbox_age`) |
| `assign` (user-facing name: import issue) | V1 (tracker chat assignment, 4.10, saga S5) | `via` is a user entry and that entry hands over the external issue. A judgment run never assigns by itself without a user entry. V1 is recorded with `actor=tracker:<id>` and `evidence.via=<user entry id>` (the same rule as 5.3 V1 and I8) |

- The end of a judgment run is one write of the ledger: see "Settling a judgment run" below. A `rev` in the reply decides nothing.
- Allowed op set (decided by code, 4.17.3 `JUDGMENT_SITE_OPS` of `contracts`): a judgment run records its site (`inbox`, `thread`, `wait`) or `role:<id>` (4.17.4) in `runs.step`. The ledger does not know this policy: the dispatcher checks it (`validateSiteActions`) and hands the set to the ledger with the reply (`settleSite`), which refuses an op outside it as `op-not-allowed`. Else the ledger checks the data of each action (fields, ids, the state transition, repeats) and refuses an op it has no schema for (`op-not-requestable`).

#### Settling a judgment run

What became of a judgment entry has one home, the collection `judgments` of the ledger (core-schema 5.1): the attempt counts and whether it is handled. The dispatcher keeps when it started runs (interval, cap, backoff) and how far it has read in two logs (`judgment_cursor`: the thread log, the queue events of a wait). Such a position moves only over an entry that cannot wake a run or that the ledger says is settled; it decides nothing.

"State read" below = task exists; with a wait: the task is `waiting` and that judgment wait is open. "Same revision" = state read, and both `rev` and `read.text` equal what the claim returned. `read.text` is a digest of the title and the body: an edit of them (V22, V36, V37) does not raise the revision, because a running run would lose its result, but a reply about the old text must not close or hold the task.

| Event | Who | Condition (in the same ledger transaction) | What changes |
|---|---|---|---|
| claim (`claimJudgment`), before a run is counted or started | dispatcher | mark `open`, state read | nothing; returns task, wait, open questions and last thread as one snapshot, from which the prompt is built |
| claim | dispatcher | mark not `open`, or state not read | nothing; no run is started |
| reply (`settleJudgment`) | dispatcher | same revision (J1 and J4 read no task: always) | all actions and notes of the reply; then the mark: J2 `done` (also for an empty reply), J3 `done` when an action was applied; every action refused, or an empty reply at J1, J3, J4: `attempts` + 1; trace `applied`, `partial` or `refused` |
| reply | dispatcher | not the same revision | nothing but the trace `task-changed`; the mark stays `open`, so the entry is read again |
| failed run (`settleJudgment`) | dispatcher | same revision | `attempts` + 1 (unusable reply) or `runFailures` + 1 (run failed while the provider works), or neither (outage); trace `failed` |
| failed run | dispatcher | not the same revision | nothing but the trace `task-changed` |
| a count reaches its limit | ledger, in the settle that raised it | limits given by the dispatcher settings | mark `given-up`, trace `attempts-used` |
| the author of a given-up inbox entry writes again (`reopenJudgment`) | dispatcher | mark `given-up` | mark `open`, counts 0 |
| the same command again | dispatcher | command id known | nothing; the first result is returned |

An error inside the settle rolls all of it back. A broken invariant is a refusal of the whole reply: nothing of it is applied, `attempts` + 1.

**Going back** to a version without `judgments` (before #2287). The ledger schema is the same, so that version opens the file. It does not know the marks or an answer in own words on an ordinary question, so a person checks the list below, lands the revert and then runs `node tools/rollback-check.mjs --upgrade` in the deploy checkout. It waits for the scans, lists used-up inbox entries, typed answers nobody has read (`ledger.typedAnswers`) and answers that were read but lie after the read position of their thread (`dispatcher.judgmentPositions`), and stops with nothing changed if there are any (unless `--allow-unread`). Otherwise it hands the traces on and runs `kim service upgrade`. What can still go wrong:

- Between the check and the stop (seconds) a judgment can still end or an answer can be typed. The earlier version may then judge that one entry again (a second note, or a wait extended twice), or not read that answer.
- The earlier versions read the comments of every caller, on the 200 oldest open tasks. They begin at the time in the row `*since`, which moves with the read position, so what was written before the rollback is not read again.
- An extended wait whose queue event the dispatcher has not passed yet is not listed: with an inbox entry always first in line, J3 does not get to note it, and the earlier version can judge that event once more.
- The check fails with `unindexed find` when the storage runs with `strictIndexes` (a test setting; the service does not use it).
- The rounds it waits for hand traces on as every round does, so "nothing was changed" is about the server and the tasks.
- With `--allow-unread`: a used-up inbox entry is asked again up to its limit; a typed answer on a wait is judged with its text, but if that ends in a question it is a general one, without the first options; a typed answer on a specification stays in the record and is not read, and a split can be proposed; an answer that was read already but lies after the read position is judged once more as a comment.
- Attempts of entries that are still open start from the older counts, so such an entry can be asked a few times more.
- If the server runs with `KIM_VALIDATE_RESPONSES=1`, a judgment trace written after the check stops the trace collection of the earlier version. The service does not set it.

- The results of a judgment run are applied in the one transaction of the settle. An action whose condition fails is left in `transitions` with a rejection reason, and the rest are applied. A judgment run cannot request V4 to V11 (run results), V18 or V22.
- The sentence the assistant says back is kept on the entry itself. `create`, `route` and `drop` may carry one optional `reply` (one line, at most 300 characters; code refuses a longer or multi-line one with `reply-invalid` and writes nothing), `clarify` always carries one, and a `drop` also stores its `reason`. The ledger query `recentExchanges` (`by`, `channel`, `limit`) returns the answered entries (`created`, `routed`, `dropped`) of one author on one channel, oldest first, each with its text, outcome, task id, drop reason and the assistant's sentence. It reads the entries and stores nothing, so the recent conversation window of J1 (`context.recent`: the newest `recentCount` exchanges, default 12, set in `persona.json`, passed on as they are; the one size rule: when the prompt is over the profile's start budget, the oldest exchanges are dropped first until it fits) has the entries as its only source of truth. When the query fails the window is empty and the judgment goes on.
- A user chat message that has no task (a new work request, small talk) becomes an entry in the `inbox` collection (owned by the ledger). Structured commands (buttons, `/commands`) are handled directly by code. The other `new` entries call a judgment run with `wakeKey='inbox'`. The judgment run closes the entry with one of `create`, `route` or `drop`, or marks it `clarifying` with `clarify` until the user's next entry. The age of unprocessed `new` entries is a metric.

### 4.4 Observation events (`trace`)

Goal: for every judgment, action and failure, record "what was seen and why it was done" in a structure, so that cause analysis is accurate and improvement is fast.

- Source of truth and ownership:
  - The event format is the public contract `TraceEvent` in `contracts`. Storage is one append-only log `trace` owned by the `trace` package.
  - A module does not call `trace`. It writes to the `trace_outbox` of its own namespace. When a module is used alone there is nothing to pull from it, so beyond a retention cap (default 10,000 rows) the oldest are deleted or sent to the `pino` log.
  - The sources of truth for state are `transitions` (tasks), `runs`, `leases` and `directives`. `trace` does not restate state and refers to it by `transitionSeq` or id. This prevents a second storage place for the same fact.
  - The ledger `events` log holds domain events for subscription (state changed). `trace` holds diagnostic events (why it changed, or why it did not). `events` is for cursor consumption, so its retention is short. `trace` is for analysis, so its retention is long.
- Event schema (`TraceEvent`):

| Field | Value | Description |
|---|---|---|
| `seq`, `at` | int, UTC | monotonic sequence number, time |
| `component` | a 4.13 module id (`ledger`, `dispatcher`, `sessions`, `resources`, `tokens`, `tracker`, `notify`, `trace`, `health`, `hookd`, and `auditor`, reserved for the analysis module that reads these events), the module host `server`, or `plugin:<id>` for plugins and adapters. Anything else is rejected | the component that recorded it. The module that applied an action requested by a judgment run records it with `actor=judgment` |
| `kind` | `decision`, `action`, `failure` | judgment (candidate exclusion, permit, refusal, extension), action (transition request, run start, directive issue, notification sent), failure (exception, timeout, validation failure) |
| `name` | an enumeration `<component>.<operation>` (for example `dispatcher.candidate.skipped`, `tokens.reserve.denied`, `ledger.transition.rejected`, `ledger.judgment_action.rejected`, `resources.directive.expired`) | each package declares its enumeration in `contracts`. A name outside it is rejected |
| `actor` | role id or component | who did it (`user`, `judgment`, `dispatcher` and so on) |
| `taskId`, `runId`, `leaseId`, `directiveId`, `commandId` | string or null | correlation ids. null when not applicable |
| `correlationId` | string | an id that groups one round (`tick:<ulid>`), one judgment batch (`wake:<key>`) or one command's processing |
| `transitionSeq` | int or null | the `transitions.seq` of the state transition this event produced |
| `reason` | code enumeration | basis code of the judgment (for example `blocked-by-open`, `budget-exceeded`, `unmeasured`, `guard-not-enforceable`) |
| `inputs` | json | values the judgment read (for example remaining budget and estimate, slot count, wait `until`). Size cap 4 KB; above it, a summary and a hash |
| `outcome` | string | result (permitted, refused, applied, skipped and so on) |
| `durationMs` | int or null | time the action took |
| `error` | json or null | `{class, message, stackHash}`. Stored after secrets are masked with `contracts` `redact` |

- Measurement events (M5, units D0a and U1a to U1c: the contract names, schemas and query filters are U1a; the dispatcher events and the health signal are U1b; the session and server events are U1c). They are additive: no transition, no decision and no stored state change. The shape of `inputs` of each name is fixed by a zod schema in `contracts` (`TRACE_INPUT_SCHEMAS`), so a reader can rely on it. The query `trace.query` can filter by `name` and `since`. The schemas are checked by the producers' tests (`parseTraceInputs` on the `inputs` of every event a producer writes), and (arriving in U1c) by the intake of the supervisor file at run time; the record path itself does not validate, because a recording failure must never stop work (fail-open, below). A non-blocking check on the record path that counts failures as a health signal is a later unit.

| Event | Component, kind | `inputs` |
|---|---|---|
| `dispatcher.rounds.window` | `dispatcher`, action | one per window (`roundWindowMs`, default 5 minutes), written by the round that ends the window, and when the server stops cleanly: `windowStart`, `windowMs` (the measured length of the window), `n`, `p50Ms`, `p95Ms`, `maxMs`, `maxGapMs` (largest gap between two round starts), `stages` (p95 and max of each timed step: `settle`, `tracker`, `reconcile`, `schedules`, `start`, `afterTick`), `skipped` (candidate skips by reason, every skip counted, also the ones whose event is written once per key), `started`, `discarded`. It is the primary record of round time; the in-memory list of the server is a cache that is read back from these windows at start |
| `dispatcher.round.slow` | `dispatcher`, decision | one per round longer than `slowRoundMs` (default 5 s): `durationMs`, `slowRoundMs`, `stages` (ms of each step of that round), `started`, `candidates`. `scheduleParts` splits the `schedules` step into `cron`, `batch` (the judgment batch) and `specGaps` (stale specification questions); rows written before it have none. |
| `dispatcher.round.discarded` | `dispatcher`, failure | a round that threw: `stage` (the step it stopped in), `limitMs` (null: no time limit exists yet), `elapsedMs`. The round still throws to its caller |
| `dispatcher.candidate.skipped` | existing, adds | `waitedMs` (time since the last change of the task, which is `ready`), `limit: 'budget'` for a refused token reservation |
| `dispatcher.candidate.selected` | existing, adds | `readyMs` |
| `sessions.run.started` | existing, adds | `reservedToStartMs`, `profile` |
| `sessions.run.idle` | `sessions`, decision | once per stretch with no new output for `idleAfterMs` (default 10 minutes): `sinceOutputMs`, `lastEvent`, `idleAfterMs`. The watch is in memory, so a restart may report the same stretch once more |
| `sessions.run.ended` | existing, adds | `wallMs`, `idleMs`, `exit` (`result`, `error`, `timeout`, `policy`), `tokens` |
| `sessions.run.lost` | existing, adds | `error.class` (`vanished`: the wrapper or its process was gone; `start-failed`: the start never got going), `lastHeartbeatMs` |
| `server.load.window` | `server`, action | one per `loadWindowMs` (default 5 minutes): `samples`, `cpuPct` (machine), `procCpuPct`, `rssMb`, `loopLagMs` (p95, max of event loop delay), `diskQueue` (null: not read yet), `headlessRuns`, `tokenRatePct` (null: not read yet) |
| `server.loop.blocked` | `server`, failure | one per load sample that came at least `loopBlockedMs` (default 2 s) late, written at once: `lagMs`, `blockedLoopMs`, `inRound`, `roundMs` (how long the round that was running had run, or null; both read at that late sample, not at the block). A stall is named while it is fresh instead of only in the next window |
| `server.started` | `server`, action | `previousExit` (`killed-hung`, `clean`, `crash`, `unknown`; decided by code, first match wins, from the supervisor's events, the clean-stop marker `server.exit` and a `server.json` of a process that is gone), `downMs`, `pid` |
| `server.watchdog.killed`, `server.watchdog.cap_reached` | `server`, failure | events of the service supervisor. It runs outside the server, so it appends them as JSON lines to `server.events.jsonl` in the state folder; the next server moves them into `trace` (with `observedAt`) and removes the file |

- Where this differs from the observation design that proposed these events (the design is a proposal; this section is the contract):
  1. The timed steps are the ones this dispatcher has: `settle`, `tracker`, `reconcile`, `schedules`, `start`, `afterTick`. The design's list (`events`, `time`, `sweep`, `monitor`, `judgment`, `select`, `concurrency`) names steps that do not exist yet; a step added later is added to the list and to the schema.
  2. `dispatcher.round.discarded` means that the round threw. No time limit on a round exists in the code, so `limitMs` is null and the event has no limit semantics yet. A limit, when one is added, fills `limitMs`.
  3. `sessions.run.started` has no `machine`: the session manager does not know the machine of a run. `server.load.window` carries `diskQueue` and `tokenRatePct` as null until a source for them exists.
  4. The service supervisor that kills a hung server is not built. Only its intake is: the file `server.events.jsonl` and the schemas of `server.watchdog.killed` and `server.watchdog.cap_reached`. Until a supervisor writes that file, these two events never appear.
  5. core-schema.md 5.6 (the step list 1 to 8 of the round and the 60 second limit after which a round is discarded) is the designed round. The code has not implemented that limit or that whole list yet: the timed steps of item 1 are what exists. These events describe the round as it is; when 5.6 is implemented, its steps are added to `ROUND_STAGES` and the limit fills `limitMs`.
  Also: the `auditor` component id is reserved here and no event of it exists yet; the finding, proposal and detector parts of the design are not part of this contract.
- The server is not a contract module, so its events go through a `server` outbox that the host reads like the others. The server writes its own events through the host (`recordServerEvent`).
- Volume on a quiet day: one `dispatcher.rounds.window` and one `server.load.window` per 5 minutes, 576 rows a day, and nothing else unless a round is slow or discarded.

- Write rules:
  - Each module writes events to its own namespace `<module>.trace_outbox` (one transaction = one namespace, 4.14). A judgment that changes state writes to the outbox in the same transaction as that state change. If the state rolls back, that event is not left either. The rejection itself is written as a `failure` event in a separate transaction.
  - The `trace` module pulls each module's outbox with a cursor (`<module>` in `trace.cursors`), moves rows to the `trace` log, and tells the module to delete the moved rows (the same shape as S7). A module contract provides the query `traceOutbox({afterSeq, limit})` and the command `traceAck({uptoSeq})`. In the default placement (`inproc`) the pull happens right after the commit notification, otherwise periodically (default 5 seconds). Module work does not stop when `trace` is down, and only the outbox accumulates (the age of the oldest row is the `trace.write_failures` signal, 4.9).
  - Judgments that do not change state (candidate exclusion and so on) are written to the outbox once at the end of a round. A recording failure does not block work (fail-open). The number of recording failures is emitted as a metric.
  - If the same judgment repeats every round (for example the same task is excluded for the same reason), only the first one and changes of reason are recorded, and the repeat count is kept in an aggregate field. This prevents an event flood.
  - A judgment run records the list of input task ids, the prompt hash, the requested actions, and the applied and rejected actions with rejection reasons.
  - At run start, `sessions` records, in the `inputs` of the `sessions.run.context` event (`action`), the name, byte size and hash of each instruction source (system prompt file, the profile `instructions` files, `mandatoryReads`, pack instruction fragments). The body is not recorded. When the dispatcher added the history of the task to the prompt (MG3), the same event carries `taskContext` `{entries, artifacts, bytes, cap, truncated}`: sizes only, never the text. The block holds the last N thread entries of the task (default 20, newest last, with time, role and kind), then the files of the task with their paths; it follows the task's own prompt and is capped at the profile `startBudget` bytes (at least 256, at most 16 KiB), dropping the oldest entries first, then files, then cutting the newest entry; the block is left out when nothing fits; a task with no thread entry and no file gets the prompt as before. It is the input of the `context.*` signals (4.9) and of the instruction-review pack (packs.md).
- Retention:
  - Retention inside storage: `decision` and `action` 30 days, `failure` 90 days (settings).
  - After that they are exported as daily JSONL.gz files (`trace.export`) and deleted from Storage. Exported files are kept 180 days (settings). The export folder is a backup target (4.8).
  - Metrics: `trace` row count, events per day (per component), recording failure count.
- Stages (principle: "minimal at first, then harden"):
  - Minimal (M0 to M4): schema, `record` and storage (`contracts` in M0, `trace` in M1), each package records its key events in its own milestone (ledger M1, sessions M2, tokens M3, dispatcher M4), and querying is one chronological output `kim trace --task <id> | --run <id>` (M4). Sorting is `at`, then module, then `outboxSeq`. `trace.seq` is the pull order and not a time order across modules.
  - Hardening (M10): an "why did this task not start" explainer (`explain`), screen filters and dashboards (on top of the M8 screen), event-based alert rules, external export (OpenTelemetry format conversion).

### 4.5 Hook daemon (`hookd`, `hook-client`)

Goal: attach to a resident server instead of starting a heavy process (a chain of Node or shell scripts) for every hook call, which reduces process and kernel cost. Both are built as packages that can be used alone.

- Structure:
  - `hookd`: the hook decision engine. It runs inside `apps/server` (it can also run as its own resident process). The connection point is a local socket (a Windows named pipe, otherwise a Unix socket), and 127.0.0.1 HTTP when needed.
  - `hook-client` (`kim-hook`): a small executable registered in the provider CLI's hook settings. It sends stdin (the hook input JSON) to `hookd` and returns the answer (allow, block, extra context) in the format the provider expects. It has no decision logic.
  - If a provider supports processless hooks (HTTP and so on), it connects to `hookd` directly without `hook-client`. Support is confirmed per provider in M2 (assumption, unconfirmed).
  - The way to reduce the start cost of `hook-client` (a single dependency-free file, a single Node executable if possible, or a small native binary) is decided by measurement in M5.
- Hook kinds and behavior when there is no server:

| Hook kind | Example | No server or timeout (default 2 seconds) |
|---|---|---|
| `observe` | tool-call records, usage samples | pass (fail-open). The input is left in a local pending file and moved to `trace` when the server returns |
| `notify` | user notification, status display | pass (fail-open) |
| `context` | appending context | pass (fail-open), nothing appended |
| `guard` | forbidden commands of profile `guards` (for example out-of-scope submission, force push, irreversible delete), allowed tools, allowed models | **only built-in irreversible patterns block**. `hook-client` decides with a local cached rule file (`guards.cache.json`, written atomically by the server each time the rules change). If the cache is missing or unreadable, only the conservative irreversible patterns built into `hook-client` (force push, irreversible delete, out-of-scope submission, forbidden model) are blocked, with the reason printed. The rest (allowed-tool list and so on) pass and are marked `unchecked`. When the server returns, `unchecked` decisions are re-evaluated with the current rules, and for a violation the dispatcher ends that run as `policy` and sends it to V11. A run is never left stopped |

  - Why only built-in irreversible patterns block: those patterns concern irreversible actions, so letting them pass when the decision is impossible would silently drop a safety device (NOD 14). Blocking the other guards as well, such as allowed tools, would block every tool call when there is no cache (first install, damaged cache) and stop the run. So the rest pass and are ended as `policy` afterward.
- Records: `hookd` records every decision in `trace` (`component=hookd`). Local decisions of `hook-client` (no server) are uploaded together at the next connection.
- Stages: minimal (M5) = two kinds, `observe` and `guard`, local cache decisions, and one provider plugin that declares the `hooks` capability (the default is `provider-claude`). Hardening (M10) = `context` and `notify`, connecting other provider plugins that declare `hooks`, processless hook connection, hot reload of rules.

### 4.6 Resource plugins and the release-directive protocol

- The resource manager (`resources`) is part of the system. Knowledge **per resource kind** is a plugin. A desktop editor application is not part of the system. It is a default plugin or a one-line registration.
- Plugin interface (`contracts`):

```ts
interface ResourcePlugin {
  kind: string;                                        // 'process', 'app-editor' and so on
  observe(def: ResourceDef): Promise<{ present: boolean; available?: boolean; busyReason?: string; pids?: number[]; detail?: unknown }>; // required: is it up, can it be used now (4.15.3)
  bind?(def: ResourceDef, lease: LeaseRef): Promise<{ env: Record<string,string>; contextLines: string[] }>; // optional: lease binding (4.15.2)
  stop?(def: ResourceDef, d: Directive): Promise<{ done: boolean; detail?: unknown }>;        // optional: when the plugin brings it down itself
}
```

- Minimal plugin (`resource-process`): registered with one line in a settings file. It only checks that the process is up (`ps-list` name and command-line match).

```json
{ "id": "editor-main", "plugin": "process", "match": { "name": "Editor.exe" }, "capacity": 1, "readCapacity": 4, "startWithinMin": 10, "userProtected": true }
```

- Release-directive protocol (the system only instructs "please bring it down". What actually brings it down is an external actor or a plugin that has `stop`):

| State | Entry condition | Who | Next |
|---|---|---|---|
| `requested` | `directRelease(resource)` (lease expiry, reclaim, user request) | `resources` | When an actor acknowledges, `acked`. If before that `observe` sees `present=false`, straight to `done`. With no acknowledgment by `ackBy` (default 2 minutes), `expired` |
| `acked` | an external actor (adapter, remote runner, person) or the plugin `stop` takes it | actor | `reportDirective(done)`, or `done` when the plugin `observe` sees `present=false` by `doneBy` (default 10 minutes). If the actor reports failure, `failed` |
| `done` | the resource went down (confirmed by `observe`) | `resources` | clean up the lease |
| `failed` | the actor reported failure, or the resource is still `present` at `doneBy` | `resources` | `escalated` |
| `expired` | nobody acknowledged | `resources` | `escalated` |
| `escalated` | the two cases above | `resources` | one question to the user (`subject='release:<resource>'`, options: I bring it down, keep it as is, the plugin forces it down (only when the plugin has `stop` and `userProtected=false`)). Until an answer arrives, no new lease is granted on that resource |
| `cancelled` | the reason for the directive disappeared (the holder returned it itself and so on) | `resources` | end |

  - Default when nobody acts: the system does not kill the process. The resource stays "in use" and the user is asked once. There is only one open directive per resource (the question key is unique).
  - A `userProtected=true` resource is never terminated by the system by any path (the same as 5.5).
  - Every state change is recorded in `trace` (`component=resources`, `directiveId`).
- Stages: minimal (M7) = one-line `resource-process` registration, directive states `requested → done` (confirmed by `observe`) or `requested → expired → escalated`, and the human confirmation path (a user question). Hardening (M10) = an external actor API (`ack` and `report` from adapters and remote runners), plugin `stop`, and polishing the default `resource-app-editor` plugin.

### 4.7 Settings files

- Settings files are the source of truth. This makes backup, review and relocation easy. The database holds only runtime state.
- The settings folder (`<configDir>`, default `<KIMBISEO_HOME>/config`, with `KIMBISEO_HOME` defaulting to `~/.kimbiseo`; both can be changed by environment variables) contains:

| File | Content | Database side |
|---|---|---|
| `kimbiseo.json` | server address and bind, data folder, run folder, backup target, retention periods, this machine's `machineId` (default host name) | none |
| `machines.json` | machine list (`machineId`, display name) and per-machine project workspaces: key (`machineId`, project id) → value `{plugin, options}` (the default workspace of that project on that machine, for example `{plugin: "workspace-git-worktree", options: {root, base}}`). One key `*` may exist for tasks without a project (4.15.1) | none |
| `profiles/*.json` | run profiles (model, tools, shrink items) | none |
| `guards.json` | safety-device rules (filled in by the private adapter) | none (`guards.cache.json` is derived) |
| `resources.d/*.json` | resource definitions and plugin registration (one-line registration included) | `resources.observed` (observed values only) |
| `schedules/*.json` | periodic job definitions | `schedules.lastOccurrence` (execution state only) |
| `accounts/*.json` | provider account list and price tables (without secrets) | `accounts.status`, `windows` (observed values) |
| `channels/*.json` | notification channel settings (secrets are only references to environment variables or the OS secret store) | none |
| `health.json` | thresholds and window lengths per health signal (formulas are code, 4.9) | none (scores are derived) |
| `persona.json` | customization values of the built-in persona: display name, tone, instruction files to append (4.17.3 layer 1) | none |
| `kimbiseo.topology.json` | module placement per host, module implementation packages, storage instance per module, transport choice (4.13) | none |
| `media.json` | the media store plugin and its options, the total cap, the per-file maximum, the eviction rule (`media.md`; secrets by name only) | none (objects are artifacts of kind `media`) |
| `plugins.json` | explicit plugin declarations (id, npm package or path, options, `enabled`) and the search folders `pluginDirs`. It overlays the built-in and drop-in folders (4.12) | none |
| `packs.json`, `packs.lock.json`, `packs.values/*.json` | installed pack declarations (id, source, `enabled`, value files), resolved versions and integrity hashes (written by `kim pack`), values filled in by the installer (4.16) | none |
| `trackers/*.json` | tracker settings: reference to the tracker plugin id to use, polling interval, state mapping table, whether to write (secrets by reference only). This is not a plugin source (the sources are only the three in 4.12) | `links` (link records) |

- At server start everything is validated with zod. If validation fails, the server does not start and prints the file, field and reason. Changes while running are re-read by a file watcher (`plugins.json`, `packs.json` and the drop-in folders are excluded and apply at the next start, 4.12 and 4.16). If validation fails, the previous settings are kept and a `failure` event and an alert are raised. An applied change is recorded as a `server.config.applied` event (changed files and hashes).
- Secrets are not placed in settings files. Settings reference only the names of secrets.
- Application order (later wins): core defaults → pack layer (order of `packs.json`, dependency packs first) → the user files in this folder. Overlapping keys are recorded as `server.config.shadowed` events. A pack does not write the user files in this folder (4.16).
- Stages: minimal (M0) = loading `kimbiseo.json`, `profiles` and `resources.d`, and start-time validation. Hardening (M10) = re-reading while running, and a settings change history screen.

### 4.8 Backup policy

| Target | Method | Frequency and retention (default, configurable) |
|---|---|---|
| Database (PGlite) | full `dumpDataDir` dump | once per hour (24 kept), once per day (14 kept) |
| Settings folder | a `config.json` bundle (sha256 and base64 per file; damage and path-escape checks on restore). The database dump is `db.tar.gz`. If it must be opened with external tools, switch to tar.gz in the M4 periodic backup. Keeping it in a git repository is recommended (not a public repository). The server also writes a settings-only bundle `<target>/config/config-<time>.json` (`formatVersion`, `contentHash`, `files`) | on every change (checked once a minute), plus once per day (30 kept). The database dump: every `backup.everyMinutes` (default 60), with 24 hourly and 14 daily kept |
| `trace` export | copy of the daily JSONL.gz files | 180 days |
| Run folders | not backed up. The deliverable paths are in `artifacts`, and the file bodies are the user's own backup target | — |

- The backup target folder is placed on a different disk or a synchronized folder from the data folder (setting `backup.target`). If it is on the same disk, a warning is shown at start.
- While the server runs it holds the only handle on the database, so `kim backup` cannot open it; the server writes its backups through its own handle, and `kim backup` is for a stopped server. The server logs `server.backup.written`, `server.backup.config_written`, `server.backup.pruned` and `server.backup.failed`. The last restore test is recorded in `<target>/restore-test.json` (`formatVersion`, `at`, `ok`, `backup`, `reason`), which is the input of the `server.backup_freshness` signal.
- Restore test: once a week (`backup.restoreTestEveryDays`) the latest database dump is restored into a temporary folder, and the row count per collection, the invariant checks (I1 to I9) and the latest event seq are checked. The result is a `server.backup.restore_test` event, and a failure raises an alert. The restore procedure is the single command `kim restore --from <file>`.
- Stages: minimal (M0) = manual commands `kim backup` and `kim restore` and a daily database dump. M4 = all periodic backups and the weekly restore test. Hardening (M10) = a remote copy and a retention policy screen.

### 4.9 Health score (`health`)

- Purpose: show at a glance whether the system runs well and which part does not, and let a supervisor role create improvement tasks based on those values.
- Not a source of truth: the score is a **derived value computed** from `trace` events (4.4), metrics and the read APIs of each package. There is no `health` collection. The same inputs and the same time give the same score (a pure function). Screens, APIs and the CLI all call the same computation.
- Package: `health` has the pure function `evaluate({inputs, rules, now}) → HealthReport` and the signal definition table. Its inputs are only the read contracts of each module (`trace.query`, `ledger.find`, `dispatcher.status`, lookups of `sessions`, `tokens` and `resources`, backup state), and it does not call the internals of other modules.
- Formulas are code, thresholds are settings. The formulas (what is counted and how) are the signal definitions in the `health` code and are fixed by tests. The yellow and red thresholds and the window lengths have code defaults and are changed only through the settings file `health.json` (4.7).

```ts
type Level = 'green' | 'yellow' | 'red' | 'unknown';
interface Signal {
  id: string; module: string; value: number | null; unit: string; level: Level;
  thresholds: { yellow: number; red: number; direction: 'above' | 'below' }; window: string;
  reasons: Array<{ traceSeq?: number; taskId?: string; runId?: string; leaseId?: string; directiveId?: string }>; // up to 20 problem events
  computedAt: string;
}
interface HealthReport { overall: { level: Level; score: number }; modules: Record<string, { level: Level; score: number; signals: Signal[] }> }
```

- Aggregation: a signal score is 100 for green, 50 for yellow and 0 for red. A module score is the average of its signal scores, and the module level is the worst signal level. The overall result combines modules by the same rule. `unknown` (no input, too few samples) is left out of the average and shown separately on screen. Being unable to measure never produces red (fail-open). Two kinds of `unknown` differ: a read that failed counts as yellow once it lasts more than one hour, while a signal that cannot be measured here (no data source in this build, a provider that emits nothing, a feature switched off, too few samples) is flagged `unavailable`, stays `unknown` for good and is never counted as yellow.
- Reason links: a yellow or red signal carries, in `reasons`, the ids of the events, tasks and runs that crossed the threshold. The screen and `kim health --why <signalId>` connect them straight to a `trace` query (`kim trace --task|--run`).

| Signal id | Module | Formula (default window) | Yellow | Red | Reason | Stage |
|---|---|---|---|---|---|---|
| `dispatcher.cycle_p95` | dispatcher | p95 of round `durationMs` (1 hour) | > 2 s (target) | > 5 s | slow round events | M4 |
| `dispatcher.queue_age` | dispatcher | age of the oldest `ready` task the dispatcher serves (every effective assignee autonomous, `ledger.readyQueue`), counted from the time it became ready | > 30 min | > 2 h | task ids | M4 |
| `dispatcher.judgment_refused` | dispatcher | whether the newest judgment run was refused because the program cannot keep it inside its limits (0 = no, 1 = yes; back to 0 when a judgment ends with an answer) | none | ≥ 1 | the reason and since when | M4 |
| `resources.lease_overrun` | resources | number of leases past their end (granted and not swept, or expired with the reclaim not confirmed), as `resources.healthSignals` counts them | ≥ 1 | the module's `critical` (oldest past ten graces) | lease ids | M7 |
| `resources.lease_unstarted` | resources | number of grants about to be revoked as `not-started` (past the warning, before the start limit) | ≥ 1 | — | resource ids | M7 |
| `resources.lease_leftover` | resources | number of released leases that left a process running | ≥ 1 | — | resource ids | M7 |
| `resources.check_unread` | resources | number of resources in use or waited for that had no good check for 10 minutes (grant-decisions.md 9.4); an unreachable machine is a good check, its answer is known | ≥ 1 | — | resource ids | M7 |
| `resources.enum_check_pending` | resources | number of rows holding a value outside the list of an enum check that is not validated yet | ≥ 1 | — | collection and field | M7 |
| `resources.yield_ignored` | resources | number of granted leases that did not release after a `yield` notice | ≥ 1 | — | lease ids | M7 |
| `resources.would_end` | resources | number of granted leases of `reclaimMode: warn` resources that R11 would have ended (informational: no reachable threshold) | none | none | lease ids | M7 |
| `ledger.change_would_refuse` | ledger | number of p4 change registrations of the last 7 days that the authorship rules would have refused (mode `warn` only; informational: yellow, never red; vcs-conflicts.md 14) | ≥ 1 | none | none | M7 |
| `ledger.stalled_waits` | ledger | number of unresolved waits past `escalateAfter` | ≥ 1 | ≥ 5 | wait and task ids | M4 |
| `sessions.failure_rate` | sessions | (failures + timeouts) ÷ finished runs (24 hours, samples ≥ 5) | > 10% | > 25% | run ids | M4 |
| `tokens.budget_blocked` | tokens | number of tasks that could not start for more than 30 min because of a budget refusal | ≥ 1 | oldest > 2 h | refusal events | M4 |
| `server.backup_freshness` | server | age of the last successful database backup, age of the last restore test | > 2 h or > 8 days | > 26 h or restore test failed | backup events | M4 |
| `server.endpoint_protection` | server | whether `server.json` could be restricted to the current user (0 = yes, 1 = no) | ≥ 1 | — | the reason from the OS | M4 |
| `server.web_strings_missing` | server | page texts the dictionary (`web-strings.json`) has no entry for; unavailable when no dictionary is set | ≥ 1 | — | the missing texts (up to 20) | M4 |
| `trace.write_failures` | trace | recording failures (1 hour), age of the oldest `trace_outbox` row | failures ≥ 1 or > 5 min | failures ≥ 10 or > 1 h | failure metrics, module | M4 |
| `hookd.fallback` | hookd | number of hooks decided by the local cache because the server connection failed (1 hour) | ≥ 1 | blocked without a cache ≥ 1 | hook events | M5 |
| `saga.inconsistency_age` | dispatcher | age of the oldest unresolved cross-module inconsistency (4.14) | > 2 min | > 15 min | task, run, reservation and lease ids | M4 |
| `tracker.sync_lag` | tracker | synchronization lag of the most delayed link of an unfinished task (how long its plugin has been failing, from `tracker.status`; a missing plugin is not lag, see `tracker.plugin_missing`), number of `conflict` links of unfinished tasks (`tracker.status` `openLinks`: the lagging and conflict links of unfinished tasks, the one list for the count and the reasons) | > 15 min | > 2 h or an open `conflict` ≥ 1 | link and task ids | M5 |
| `tracker.plugin_missing` | tracker | number of trackers that have a link of an unfinished task but no configured plugin (`tracker.status` `missingPlugins`) | ≥ 1 | — (capped at yellow by `maxLevel`, a rule cannot make it red) | the tracker names | M5 |
| `ledger.inbox_age` | ledger | age of the oldest unprocessed `inbox` entry | > 15 min | > 1 h | entry ids | M6 |
| `resources.lease_overrun` | resources | number of leases past expiry, age of `escalated` release directives | leases ≥ 1 | directive > 1 h | lease and directive ids | M7 |
| `resources.lease_leftover` | resources | released leases whose process still runs (grant-decisions.md R12) | leases ≥ 1 | none | lease ids and pids | M7 |
| `resources.enum_check_pending` | resources | a storage enum check still NOT VALID because a row holds a value outside the list; such a row cannot be updated until it is rewritten | rows ≥ 1 | none | collection, field, row count | M7 |
| `resources.yield_ignored` | resources | granted leases that did not release after a `yield` notice (R13) | leases ≥ 1 | none | lease ids | M7 |
| `resources.would_end` | resources | granted leases of `reclaimMode: warn` resources that R11 would have ended (lease-reclaim.md 7); informational | none | none | lease ids | M7 |
| `context.base_tokens` | sessions | per-profile p50 of first-turn input (24 hours) ÷ that profile's `startBudget` (4.2) | > 80% | > 100% | run ids | M4 |
| `context.after_mandatory_reads` | sessions | (first-turn input + estimated size of `mandatoryReads`) ÷ provider compaction limit | > 50% | > 75% | run ids, files | M4 |
| `context.compactions_per_run` | sessions | p50 of context compactions per run (24 hours). `unknown` for providers that emit no compaction event | ≥ 1 | ≥ 3 | run ids | M4 |
| `context.reread_ratio` | sessions | share of files re-read within one run. `unknown` for providers that emit no tool events | > 20% | > 40% | run ids, files | M4 |
| `context.calls_after_blocked` | sessions | p95 of tool calls a run made after being blocked (policy or guard refusal) | > 5 | > 20 | run ids | M4 |

- External disk signals (#2003, core-extensions 4.15.15): the signals of the module `machines`, one per measured drive, with the id `machine.disk_free_gib:<machine>:<drive>` (GiB, below is worse, thresholds in `health.json` under the same id, no default). The value is read from `health.external` through the `health` contract (`observe`, `external`); a sample older than 30 minutes is `unknown` and unavailable. They are not in the table above because their number is the number of drives measured.
- Read contract: the `health` contract's queries `report` (full report) and `signal` (a signal and its reason list). They are read only and change no state. The default entrances are `kim health` and `kim health --why`. When the `http` transport is on, the same queries are also open at `/api/health/v1/*`, and the optional web front end shows them as tiles at the top of the first screen (M8).
- Supervisor role (a pack role, 4.17.4. The core provides only the `health` contract and the `health.level_changed` subscription): the supervisor judgment run reads `report` from the `health` contract and, when improvement is needed, acts only through the general actions of a judgment run result (`create` a task and so on, 4.3). There is no path to fix or hide a score.
- Level changes: the server computes at each evaluation interval (default 1 minute), and when a signal level changes it records a `health.level_changed` event (`trace`, previous and new level, reason ids). The previous level is a derived cache in server memory and is reset on restart. After a restart, the first evaluation emits events only for yellow and red. This event is only a log and is not an input to score computation. `notify` and the supervisor judgment run wake on this event (`wakeKey='health'`).
- Inputs and unmeasured signals: the server fills a plain `HealthInputs` record from the read contracts, and `evaluate` reads only that record. A read that fails, or data that does not exist yet, leaves that input empty and the signal `unknown` (never red). In the first build `sessions.failure_rate`, `tokens.budget_blocked` and the five `context.*` signals are `unknown` until the M2 and M3 read models exist. `trace.write_failures` measures the age of the oldest row still in a module trace outbox (failure counts need a metric no module writes yet). Until the `health` module has its own `trace_outbox`, a level change is written as a log line with `event: health.level_changed` (signal, previous and new level, reasons), not as a `trace` event. `health.json` holds `{ "schemaVersion": 1, "signals": { "<signalId>": { "yellow": n, "red": n } } }`; a name that is not a signal is reported and ignored, and a broken file leaves the default thresholds.
- Flap suppression: a level going down (green to yellow or red) is applied immediately, and a level going up is applied only when two consecutive evaluations agree.
- Memory state: the flap-suppression state (previous level, consecutive count) and the start time of `unknown` are derived caches and are reset on restart. Because downward moves apply immediately, a restart does not hide red. Signals that measure age (`saga.inconsistency_age`, queue age, `tracker.sync_lag` and so on) are computed from the timestamps of module facts (run `reservedAt` and `endedAt`, transition `at`, reservation `at`, link `lastPullAt`) and not from memory.
- Stages: minimal (M4) = the 14 signals in the table above (the M4 signals and five context signals (`context.*`, whose inputs are the M2 `usage` and `sessions.run.context`)), the `health` contract and `kim health`. M5, M6 and M7 = add signals when the corresponding package arrives (M5 adds `hookd.fallback` and `tracker.sync_lag`). M6 = the supervisor judgment run wakes on `health.level_changed`. M8 = screen tiles and reason links. Hardening (M10) = trends (recomputation per period, and if needed a daily summary cache that can be rebuilt from `trace`), burn-rate alerts against each signal's target, per-project scores, and threshold calibration reports.

### 4.10 External tracker integration (`tracker`, `tracker-*`)

- Purpose: **connect without migrating** the KimBiseo ledger and another bug-tracking system (Jira, another task ledger and so on). KimBiseo maps external issues in the same way that an existing system maps Jira issues.
- The system feature is `tracker` (link table, synchronization engine, feedback-loop prevention, conflict rules). Knowledge per tracker kind is a plugin: `tracker-jira` (public, default), and private plugins for local ledgers (in a private adapter).
- The link table `links` (owned by `tracker`, 5.1): one KimBiseo task ↔ {tracker, external id}. It is a synchronization record and not a source of truth for any task fact.

```ts
interface TrackerPlugin {
  id: string;
  fetch(ids: string[]): Promise<RemoteIssue[]>;                                // read linked (or to-be-assigned) issues
  mapRemote(r: RemoteIssue): RemoteView;   // {title, body, priority, closed: null|'done'|'cancelled', reopened, comments[], version, linkMark: string | null, state: string | null, assignBlock: string | null}
  mapState(s: TaskState, ctx: { waitLabel?: string; askId?: string }): string | null; // local state → external state value (null means leave the state and write only a comment)
  pushStatus(ref: Ref, v: { mapped: string | null; summary: string; expectVersion?: string }): Promise<{ version: string }>;
  pushComment(ref: Ref, c: { localRef: string; text: string }): Promise<{ externalCommentId: string }>;
  mark?(externalId: string, value: string | null): Promise<void | { refused: string }>; // optional: link mark of a chat assignment (so the external side does not pick up the same work). A conditional mark answers `{ refused }` instead of writing
  priorityLevels?: readonly number[];   // optional: the priority values a tracker with named levels can represent (the contract tests expect the nearest level)
}
```

- One external issue is worked through one tracker only: a chat assignment (and a relink) is refused when an active (not `unlinked`) link of another tracker plugin already holds the same external id on the same site (`RemoteView.site`; a plugin that names no site counts as the same site).
- `RemoteView.state` is the external state value as it is now (compared with what `mapState` produced; this is how a change by someone else is seen). `RemoteView.assignBlock` is a reason the issue cannot be handed over now (a live session in another system, not `ready` or `backlog`), or null.
- One standard interface: the interface above is fixed first, and each plugin implements it. When building a plugin shows that something is missing, add an optional method then and raise the minor contract version (the tracker additions `priorityLevels` and `RemoteView.site` are minor 1; a plugin that uses them declares `apiVersion` 1.1.0, and the host constant `HOST_API_MINOR` is 1). `RemoteView.version` must differ after every change, also when the content returns to an earlier value, because a pull builds its command ids from it. Differences between trackers (webhooks, conditional import, external precedence relations and so on) are not designed in advance.
- Writes: the core can write status and comments automatically and has no write-ban rule. Which environment writes to which tracker is an adapter or user setting (1.5).
- How work comes in: one way, chat assignment (the user hands over work directly while chatting with KimBiseo; there are no attribute-tag rules). Other entry methods are added later by widening the interface when needed.
- Chat assignment (`tracker.assign`, saga S5): when the user hands over an external issue in chat (the structured command `/take <externalId>`, or the `assign` action of a judgment run that moves the user entry, 4.3), the link is made on the spot.
  - ① Read with the plugin's `fetch([externalId])` and check the assignment conditions in advance: that issue has no active session in another system, its state is `ready` or `backlog`, it has no link to another tracker, and it has no `linkMark`. On failure the reason is returned as the chat answer and the flow ends.
  - ①' Write the local assignment intent first: in `tracker.assignments` (5.1) a row `{commandId, tracker, externalId, via, state:'assigning', at}`. Only with this row can the coordinator find an orphaned mark if the process dies after ②.
  - ② Write the link mark on the external side with the plugin's `mark(externalId, <commandId>)`. The check and the mark must be one transaction on the external side.
    - For a tracker whose backend you control, make the write conditional: write the mark only when no live or reserved session exists for that issue, otherwise refuse. The session start paths of that system check the mark in the same transaction, so the two sides serialize in that system's database.
    - General tracker: if `mark` cannot make a conditional write, re-check ① after ②, and if the condition broke, delete the mark and end. A plugin without `mark` skips ②.
    - The mark is not a tag that a person attaches. It is a record the assignment leaves. It is read at pull time as `RemoteView.linkMark`.
  - ③ `ledger.create` (V1, `origin='tracker:<id>'`, `actor=tracker:<id>`, `evidence.via=<user entry id>`, `commandId='assign:<tracker>:<externalId>'`) → ④ `links`, and the intent row becomes `state='done'`. V1 and I8 let only `actor=tracker:<origin>` write externally owned fields, so the user's instruction is kept in `evidence.via`.
  - If the process dies in the middle, the coordinator continues from the intent row (4.14 decision table, row S5). If the assignment conditions broke by then, it deletes the mark, sets the intent row to `cancelled`, and tells the user in chat.
- A task that comes from a tracker has `lane=normal`.
- Entrance (M5 part B, unit B1). The data and the transitions below are the whole contract of the entrance; code decides every row, and no row is left to a model.
  - Commands. `kim import issue <tracker>:<id>` (alias `kim take <externalId> [--tracker <id>]`) calls `tracker.assign({commandId, tracker, externalId, via})` with a new `commandId` (`take:<time>:<random>`) and `via = cli:<commandId>`. Before M6 there is no chat entry, so the CLI command is the user entry and `via` names it. `kim release <externalId> [--tracker <id>]` calls `tracker.release`. The tracker contract has one more query, `plugins`, that lists the loaded tracker plugins (id and declared capabilities); the CLI uses it to choose the default tracker. A refusal is returned as the reason text and the exit code is 1.
  - Data: the intent row of `tracker.assignments` (5.1) is the only state of an assignment: `state ∈ {assigning, done, cancelled}`, `reason` (set with `cancelled`), `taskId` (set with `done`), `at` (time of the intent). The link row and the task are facts of their own modules and are never copied into it.
  - Transitions of the intent row (the actor is the code of the `tracker` module, called by the user's command or by the coordinator):

| # | Before | Event | Condition | After | Writes |
|---|---|---|---|---|---|
| A1 | none | `take` | ① conditions hold | `assigning` | intent row (①'), then continue as A3 to A6 |
| A2 | none | `take` | ① fails (closed, `assignBlock`, mark present, linked, other tracker, not found, plugin silent) | none | nothing; the reason is returned |
| A3 | `assigning` | continue | a task of this source already exists (③ happened before a stop) | `done` | the link (④); never `cancelled` |
| A4 | `assigning` | continue | no task, conditions hold, ② ③ ④ succeed | `done` | mark (②), task (③, `assign:<tracker>:<externalId>`), link and `taskId` (④) |
| A5 | `assigning` | continue | no task, and the conditions broke, the mark is refused, or the ledger refused | `cancelled` with `reason` | our mark is removed first; if the removal fails the row stays `assigning` and the next round retries |
| A6 | `assigning` | continue | the plugin is not loaded or does not answer | `assigning` | nothing; the age of the row grows (S5 row of 4.14) |
| A7 | `done`, `cancelled` | `take` again with the same `commandId` | — | unchanged | nothing; the first result is returned |
| A8 | `assigning` | `take` or the coordinator's resend with the same `commandId` while another call of it is still running | — | unchanged | nothing; the answer is "in progress" |

| # | Link before | Event | Condition | Link after | Task |
|---|---|---|---|---|---|
| R1 | `ok`, `lagging`, `conflict` | `release` | the plugin is loaded, and the mark is removed or the plugin has no mark | `unlinked`, `mark` cleared, retry state (`attempts`, `failingSince`, `nextAttemptAt`) cleared | V15 `held` (reason `unlinked`) unless `done` or `held` |
| R2 | `unlinked` | `release` | — | unchanged | unchanged |
| R3 | none | `release` | — | none | refused: no such link |
| R4 | any active | `release` | removing the mark failed | unchanged | refused with the reason; nothing was changed |
| R5 | `ok`, `lagging`, `conflict` | `release` | the plugin is not loaded | `unlinked`, `mark` kept as the pending removal, retry state cleared | V15 `held` as in R1 |
| R6 | `unlinked` with `mark` set | `tracker.sync` | the plugin is loaded | `unlinked`, `mark` cleared | none; the mark is removed from the external issue only when it is still ours; a failure backs off and is tried again, and it is never lag |

  - A link that is `unlinked` is not synchronized: `tracker.status` counts it under `unlinked` only, and it adds neither lag nor reasons, so `tracker.sync_lag` does not stay red for a link the user let go. An `unlinked` link that still has `mark` is a mark whose removal is pending (R5, R6); a new assignment of the issue is refused while the mark is on it.
  - One commandId has one writer at a time: the tracker module keeps the set of commandIds being worked on in this process (the host that holds the database is one process), and the state writes of the intent row are compare-and-set on `assigning`, so no transition outside this table can happen, even when the `take` call is still inside a slow plugin call when the grace time `G` passes.
  - Continue (A3 to A6) is one idempotent function of the intent row. It is called by the `take` command that wrote the row, and again, with the same `commandId`, by the coordinator when the row is still `assigning` after the grace time `G` (4.14, S5 row). `tracker.sync` does not continue assignments: one path recovers an interrupted assignment, so the age of an unfinished one is always counted (`saga.inconsistency_age`).
  - Zero double execution: for a tracker whose backend you control, the conditional mark makes the check and the mark one transaction on the external side, so a session of the other system and a KimBiseo task for the same issue cannot both exist. For a general tracker, ① is read again after ② and the mark is removed when the condition broke. `release` removes the mark before it holds the task.
- Per-field source of truth (the same fact has one source of truth; the opposite side's value is a projection):

| Fact | Source of truth | Opposite side | Direction |
|---|---|---|---|
| Request content (title, description), priority | external tracker | KimBiseo `tasks.title`, `body` and `priority` are read-only copies. In a linked task only synchronization writes them (I8, V22); the exceptions are `priority` and `title`, which the owner or a coordinator may also set (V24, V36), and a pull then writes each only when its external value changed since the last pull (the link keeps the hash of each value after a pull; a link without one follows the tracker unless the owner already set the field) | pull |
| Request closure or cancellation, reopening | external tracker (a person closes or reopens it) | KimBiseo V17 and V18 (`actor=tracker:<id>`) | pull |
| Execution state (`state`, waits, questions, runs, deliverables) | KimBiseo | the external state value is a `mapState` projection, the summary is a comment | push |
| Answer to a question | KimBiseo `asks` | From outside, only an explicit answer command comment (for example `/answer <option>`) counts as an answer. Other comments are just entries | pull → V14 (`via` = external comment id) |
| Comments | the side that wrote them | copied to the opposite side (paired by `thread.ref` and external comment id) | both ways |
| Deliverables | KimBiseo `artifacts` | link comment | push |

- Synchronization order: push reads the ledger contract's event subscription with the `tracker` namespace cursor (`tracker.cursors`) and sends, for each changed task, one **projection of the current state** (events are not replayed one by one). Even with many delayed events, only the final value goes out once. Pull is a periodic poll (default 2 minutes) of linked issues. Webhooks are added later by widening the interface when a plugin needs them.
- Feedback-loop prevention:
  - Transitions and entries applied by a pull are recorded with `actor='tracker:<id>'`. A push to the same tracker skips those events.
  - After a push, the hash of the sent value is written to `links.fieldHashes`. If the hash of the external value at the next pull is the same, it is treated as the echo of our own write and ignored.
  - Comments are paired as external comment id ↔ `thread.ref`, so the same entry is not copied twice.
- Conflict: a value changed on the non-authoritative side is overwritten by the next synchronization with the authoritative value, and a `tracker.sync.conflict` event (`failure`) is recorded (for example someone changes the external state of a task that KimBiseo is running). If overwriting the same link and field happens more than twice in one hour, that link is set to `conflict`, overwriting stops and an alert is raised (this stops ping-pong with external automation). A person fixes the cause and returns it to `ok` with `kim tracker relink`. External closure or cancellation is a fact of the authoritative side, so it is always applied as V17 (a running run is cancelled).
- Disconnection: when the user sends the work back in chat (`/release <externalId>`, which also removes the mark), or the link mark is removed on the external side (`linkMark` becomes null at a pull), the link becomes `unlinked`, and the KimBiseo task goes to V15 `held` (reason `unlinked`). This is so that two sides do not run the same work at the same time. The user closes it in KimBiseo or links it again.
- Plugin failure (fail-open): even when the tracker does not respond or the plugin fails, tasks keep running in KimBiseo. Only the push cursor and the pull fall behind, and retry uses exponential backoff (cap 15 minutes). If the delay exceeds 10 minutes, `syncState=lagging`, and the health signal `tracker.sync_lag` (4.9) and a notification are raised. On recovery, one current projection and the delayed comments are sent.
- Stages: minimal (M5) = the `tracker` link table, push and pull, feedback-loop prevention, conflict rules, and one private local-ledger tracker plugin (periodic polling). M9 = `tracker-jira` (public, periodic polling). Later extensions widen the interface when a plugin finds a gap. Hardening (M10) = importing external precedence relations (`blockedBy` when both issues are linked, otherwise an `external` wait), exporting a KimBiseo task as a new external issue, a setting to redefine the field source of truth, and a synchronization history screen.

### 4.11 The common shape of external dependencies: feature + plugin

Every external dependency has the same shape (NOD 20). The feature package owns the contract, state and failure rules, and the plugin owns knowledge specific to the kind.

| External dependency | System feature (contract) | Plugin interface (`contracts`) | Default (public) | Private or later |
|---|---|---|---|---|
| LLM provider | `sessions` (run lifetime) + `dispatcher` (choose a provider by capability, 4.12) | `Provider` (4.2) | `provider-claude`, `provider-codex`, `provider-gemini` | Agent SDK mode (optional) |
| Storage (SQL and so on) | Storage contract and contract tests (4.1) | `Storage` | `storage-pglite` (default), `storage-memory`, `storage-remote` (read only) | `storage-sqlite`, `storage-postgres` (later) |
| External tracker | `tracker` (4.10) | `TrackerPlugin` | `tracker-jira` | private tracker plugins (adapter) |
| Resource | `resources` (4.6) | `ResourcePlugin` | `resource-process`, `resource-app-editor` | machine registration in an adapter |
| Channel (notification, chat) | `notify`, the chat entrance (`inbox`, `thread`) | `Channel` (4.15.7) | `channel-webhook` (`send-only`), `channel-web`, `channel-telegram` (`conversation`) | team-chat channels (packs, 4.16). Values such as chat ids are user settings |
| Workspace (VCS) | `sessions` (before and after a run) | `WorkspacePlugin` (4.15.1) | `workspace-none`, `workspace-git-worktree`, `workspace-git-clone` | `workspace-p4` (pack `p4`, 4.16) |
| Machine a run works on | `sessions` (start, stop and watch of a run's process, one code path) | `MachineLink` (machine-transport.md, 1) | `link-local` (the machine the server runs on; on by default); `link-fake` (tests) | `link-ssh` (a machine with nothing installed on it) |
| Policy decision | check just before an action (`hookd`, `sessions`, `tracker`) | `PolicyPlugin` (4.15.4) | none | submission scope and merge gates (a generic pack policy + private values), tracker content rules (public pack `content-policy` + private pattern values) |
| Secrets | settings resolution | `SecretResolver` (4.15.14) | `secrets-env` | OS secret store (adapter) |
| Account usage reading | `tokens` (4.15.16) | `UsageReader` | `usage-claude` (on by default); one for Codex follows `provider-codex` | a reader for an environment that needs its own lookup, for example a team account (adapter) |
| Media store | `media` (the bytes of a clip attached to a task, `media.md`) | `MediaStore` (`media.md` 2.2) | `media-store-local-fs` (a folder under the home; on by default, added to `plugins.default.json` with the first media code) | a bucket or a share (pack plugin; credentials by secret name) |
| Judgment engine | the chat entrance and the sites J1 to J3 (4.17) | `JudgmentEngine` (4.17.3) | `judgment-fake` (a scripted engine for tests; not on by default); `judgment-llm` (on by default) | a rule-based or resident engine (layer 2 plugin) |

- Registration always goes through the plugin registry (4.12).
- Common rules: a plugin imports only `contracts`. A feature package does not import plugins and receives them at assembly (`apps/server` reads the settings file and chooses). Each plugin kind has a conformance test bundle (`conformance/<slot>` in `core/registry`, reused by `sdk/testing`), and both default and private plugins must pass it. A plugin failure follows the fail-open rule of each feature section.

### 4.12 Plugin registry (no closed enumeration of kinds)

- Purpose: the core schemas and code contain no closed enumeration of provider, storage, tracker, resource and notification-channel kinds. Every kind is an opaque plugin id.
- Slots: the places where a core feature receives plugins are twelve (`provider`, `storage`, `tracker`, `resource`, `channel`, `transport`, `workspace`, `policy`, `secrets`, `usage`, `judgment`, and `media-store`, which `media.md` adds with the first media code. `workspace`, `policy`, `secrets` and `usage` are in 4.15, `judgment` is in 4.17). A slot name is the name of a core feature, so the core decides it. The kinds inside a slot are open.
- There are three plugin sources, and all load through the same registry path. There is no special path. A plugin also has two independent properties: its **source** (`builtin` = contained in this repository; or external: a git address, npm or a path) and whether it is **on by default**. The only truth for "on by default" is the default list `plugins.default.json`: an id in it is loaded, and an id not in it is not. A repository plugin that is not in the default list is `available`: it sits in its slot folder (`packages/plugins/<slot>/<name>`, folders are by slot and never split by on or off), it is found by scanning those folders, it is not loaded, and `kim plugin list --all` shows it as `available`. `kim plugin add <id>` turns it on by writing an overlay entry (`{id}` without package or path) in `plugins.json`, and `kim plugin remove <id>` takes it off again. When the repository folders are not present (an installed copy), no plugin is `available`.
  - Built-in: the default-list data file `plugins.default.json` of `core/registry` (`provider-claude`, `provider-codex`, `provider-gemini`, `storage-pglite`, `tracker-jira`, `resource-process`, `channel-webhook`, `channel-web`, `channel-telegram`, `transport-inproc`, `transport-socket`, `transport-stdio`, `transport-http`, `workspace-none`, `workspace-git-worktree`, `secrets-env`, `usage-claude`, `judgment-llm`. `transport-http` is opened only when the placement file turns it on). It is always the bottom layer. The "`workspace-none` when there is none" of 4.15.1 also means choosing a plugin from this list through the registry.
  - Drop-in folder: `<KIMBISEO_HOME>/plugins/<id>/` (`KIMBISEO_HOME` defaults to `~/.kimbiseo` and can be changed by an environment variable). After installation, a user plugin or a downloaded external plugin is put in this folder and found at server start. Folders whose names start with `.` (such as `.trash`) are skipped. This location is a public promise (changing it raises the major version).
  - Explicit declaration: an entry in the settings file `plugins.json` (4.7). An entry points to one of an npm package name (`package`) or an absolute or relative path (`path`; a relative path is relative to the folder that holds `plugins.json`). Folders listed in `pluginDirs[]` are searched one level down, like the drop-in folder.
- Plugin folder manifest: each folder has a `package.json` with a `kimbiseo` field. Built-in packages have the same field.

```json
{ "name": "my-tracker", "version": "0.3.0",
  "kimbiseo": { "slot": "tracker", "apiVersion": "1.2", "entry": "./dist/index.js", "id": "my-tracker" } }
```

  - `slot`, `apiVersion` and `entry` are required, and `id` is optional (the folder name when absent). Before loading, only this field is read to build the list.
  - After loading, the `manifest` (`{slot, apiVersion, capabilities}`) exported by `entry` and the implementation object are validated with the per-slot zod schemas (`contracts`). If they differ from `slot` and `apiVersion` in `package.json`, loading is refused.
- Shape of `plugins.json`:

```json
{ "pluginDirs": ["<my plugin folder>"],
  "plugins": [
    { "id": "main-db", "package": "@kimbiseo/storage-pglite", "options": { "dataDir": "<data folder>" } },
    { "id": "my-tracker", "path": "<adapter folder>/tracker-private" },
    { "id": "gemini",  "enabled": false }
  ] }
```

  - The `slot` of an entry is optional. If given, it must equal the manifest. An entry without `package` or `path` only overlays `options` and `enabled` on the same id from another source.
- Priority and conflicts (decided by code):

| Case | Result |
|---|---|
| The same id exists in several layers | explicit declaration > drop-in and `pluginDirs` > built-in. Only the winner loads, and for each loser a warning log and a `registry.plugin.shadowed` event (id, winning source, losing source) are recorded |
| The same id among folder searches | the first found in the order `<KIMBISEO_HOME>/plugins`, then `pluginDirs` as listed. The rest get a warning and `registry.plugin.shadowed` |
| The same id twice inside `plugins.json` | settings validation fails. Start is refused (4.7) |
| `enabled: false` | that id is not loaded from any source. This is the only way to remove a built-in plugin |
| The target of a source does not exist (no path, package not installed) | treated as a load failure of that plugin (failure rule below) |

- Validation (third-party plugins included):
  - manifest zod: the `kimbiseo` field of `package.json` and the exported `manifest` are validated with the per-slot schema. On failure the plugin is not loaded.
  - `apiVersion`: the major version must equal the host's major API version for that slot. If different, it is refused. If the minor version is higher than the host's, only a warning is raised and unknown optional capabilities are ignored.
  - Contract tests: the per-slot conformance bundle (`conformance/<slot>` in `core/registry`) is run on a plugin with `kim plugin test <id>` of `apps/cli`. Tests that need a real external system are skipped and shown as skipped unless the plugin supplies test options. The load gate is the manifest and `apiVersion`, and the contract tests run before registration in `kim plugin add`.
- Commands (`kim plugin`; changes apply at the next server start; re-reading while running is M10):
  - `list [--all]`: shows id, slot, source (`builtin`, `drop-in`, `explicit`), whether it is on by default, path or package, version, `apiVersion`, `enabled`, load state and shadowed entries. `--all` adds the `available` plugins.
  - `add <id|path|pkg>`: for the id of an `available` plugin, it runs the checks below and writes the overlay entry that turns it on. For a path, adds a `path` entry to `plugins.json`. For a package name, installs it with npm into `<KIMBISEO_HOME>/plugins/<id>/` and makes it a drop-in folder. Before registering, it runs manifest and `apiVersion` validation and the contract tests, and on failure it does not register. It prints the source (path, or package, version and integrity hash) and records a `registry.plugin.added` event.
  - `remove <id>`: for an explicit entry, deletes it from `plugins.json`. A drop-in folder is moved to `<KIMBISEO_HOME>/plugins/.trash/` (so it can be undone). A built-in plugin is not deleted, and `enabled: false` is suggested.
  - `test <id>`: runs the contract tests above and prints pass, fail and skip per slot and per test.
- Security: an external plugin runs in the host process with the same privileges. It is not isolated. Registry validation checks only form and contract and does not guarantee safety. Install only plugins from sources you trust.
- Loading: at `apps/server` start, the registry collects the three sources, picks one plugin per id by the priority above, loads only the chosen ones with dynamic `import()`, and runs the validation above.
- If the winning plugin fails to load or validate, it is not replaced by a losing source (fail-closed). That id remains a load failure and its location is reported (start is refused only for the `storage` slot; other slots follow the fail-open rule below). Reason: if a different version silently runs instead of the one the user chose, behavior changes unnoticed.
  - A `storage` plugin load failure refuses the start (without the source of truth, nothing can run).
  - For every other slot, the server starts without the failed plugin and raises a `failure` event and an alert (fail-open).
- Capability declarations (examples; the per-slot zod schemas are the source of truth):

| Slot | Capabilities |
|---|---|
| `provider` | `structuredOutput` (`native`, `validated`, `none`), `sessionId` (whether the result carries a session id), `resume`, `reportsCostUsd`, `hooks` (`command`, `http`, `none`), `enforces` (`hooks`, `denyCommands`, `allowTools`, `allowModels`), `windows` (names of the budget-window kinds this provider emits) |
| `storage` | `durable`, `exclusiveLock`, `readOnly` |
| `tracker` | none. There is one standard interface (4.10), and optional methods (`mark` and so on) are known by whether they are implemented |
| `resource` | `stop` |
| `channel` | `mode` (`send-only`, `conversation`), `interactive` (answer buttons), `dedupe` |
| `transport` | `crossProcess`, `events` (event stream), `zeroCopy` |
| `workspace` | `vcs` (opaque name), `isolated` (whether it creates a separate one per run) |
| `policy` | `actions` (list of action kinds it decides) |
| `secrets` | none |
| `usage` | `providers` (provider plugin ids whose accounts it can read, opaque names), `windows` (window kinds it reports) |
| `judgment` | `llm` (whether it produces an LLM run specification or produces the result directly) |

- Selection is by capability. The core never branches on a plugin id.
  - `dispatcher`: the candidate providers are the plugins that declare every capability the task profile requires (structured output, guard enforcement, resume). Among them, in the profile's preference list (plugin id order in `profiles/*.json`, settings data), it uses the first plugin that `tokens.reserve` permits.
  - `sessions`: with `structuredOutput='validated'`, the response is validated with zod and requested once more on failure; with `'none'`, the plugin drops out of the candidates of profiles that need a result schema. With `sessionId=false` or `resume=false`, no resume is done.
  - `tokens`: window kinds use the names the provider plugin declared as they are, and the decision formula is the same for all windows.
  - `hookd`: hook settings are generated only for provider plugins with `hooks ≠ 'none'`.
- Import boundary (CI):
  - `contracts`, `core/*` and `apps/*` do not statically import `plugins/*` (test code included). The dependency-cruiser rule `no-core-to-plugin` (path based: imports to `packages/plugins/**` are forbidden) blocks it. The server connects only through dynamic loading by the registry (`core/registry`).
  - Tests also reach plugins only through the registry. A test creates a test plugin folder or a test `plugins.json` and loads it with `createTestRegistry({pluginDirs, plugins})` of `sdk/testing`. Fake plugins (a fake provider CLI and so on) are drop-in folders with a `kimbiseo` field in `packages/sdk/testing/plugins/<slot>/<name>/` and import only `contracts`. In-memory storage and transports are written in the test `plugins.json` by package name (`@kimbiseo/storage-memory` and so on; this is a data file, not a static import).
  - String check: `core/*` and `apps/*` sources (excluding tests and the default-list data file) contain zero literals of default plugin ids (`'claude'`, `'codex'`, `'gemini'`, `'pglite'`, `'jira'` and so on). Static checks block name branching.
- Packs (4.16): a pack is a bundle that holds plugins, settings fragments and instructions, and uses the three sources, priority, `enabled` and `apiVersion` rules above unchanged (`kimbiseo.kind: "pack"`, drop-in folder `<KIMBISEO_HOME>/packs/<id>/`). Plugins inside a pack are found by the registry as if the pack folder were in `pluginDirs`. A pack received from a git address (the default install method) or from npm is also a drop-in folder after it is received. There are still only the three sources.
- Stages: M0 = the registry, the three sources (built-in, drop-in, explicit), priority, `enabled`, manifest and `apiVersion` validation, the `storage` and `transport` slots, `kim plugin list|add|remove|test`, `createTestRegistry`, and the boundary check (done first so that later packages obey it from the start). M2 = the `provider` slot and its contract test bundle (`kim plugin test`), and `workspace`. M3 = `usage` and the `available` state. M5 = `tracker` and `policy`. M6 = `channel`, `secrets` and `judgment` (4.17). M7 = `resource`. Hardening (M10) = re-reading plugins while running.

### 4.13 Module contracts, transports and placement (Unix-style structure)

- Purpose: each module is thoroughly separated behind an agreed JSON input and output contract, so each does only its own job, can be tested alone, and is easy to combine. No process is started per call. Several modules may share one process or one listening socket, and that placement is a setting, not hard-coded.
- Target modules: `ledger`, `dispatcher`, `sessions`, `resources`, `tokens`, `tracker`, `notify`, `trace`, `health`, `hookd`.
- Contracts: module contracts live in `packages/contracts` as a per-module entry point (`<module>` of `@kimbiseo/contracts`). A contract is a bundle of zod schemas with no implementation dependency.

```ts
export const ledgerContract = defineContract({
  module: 'ledger', version: '1.0.0',
  commands: { create: { req: CreateReq, res: CreateRes }, transition: { req: TransitionReq, res: TransitionRes } /* … */ }, // writes, commandId required
  queries:  { get: { req: GetReq, res: TaskView }, find: { req: FindReq, res: TaskView.array() } /* … */ },              // reads
  events:   { 'task.transitioned': TransitionEvent, 'thread.appended': ThreadEvent /* … */ },                             // subscribe with afterSeq
});
```

  - Versions: semver. A minor version only adds optional fields (the receiver ignores unknown fields). When the major version changes, the host opens both versions together (`v1` and `v2`), and the old version is kept until the next minor release.
  - A module does not call another module's internal functions or collections. Every call between modules goes through the contract client `client(contract, transport)`. Event subscription is no exception. A `trace` record is not a call: `trace` pulls each module's `trace_outbox` (4.4).
  - Import rule: `core/*` imports only `contracts` (dependency-cruiser rule `contract-only`, path based, 1.3). The earlier exception "the dispatcher imports the public APIs of other modules" no longer exists.
- Transports: the same contract is carried in several ways. A transport is the plugin slot `transport` (4.12). The default plugins are the four below, and `http` is optional (NOD 25).

| Transport | Method | Use |
|---|---|---|
| `inproc` (default) | a function call in the same process. zod validation at the boundary (input validation in operation, full two-way validation in tests), and a frozen object is passed without copying | modules loaded together on one host |
| `socket` | JSON lines over one local listening socket of the host (a Windows named pipe, otherwise a Unix socket). A Unix socket file is 0600. A Windows named pipe is created with Node's default security descriptor, because Node cannot set a DACL on a pipe without a native helper; the entrance is therefore protected by the token (192 random bits, constant-time compare, closed after 3 seconds without it and after 4 KiB before it), and the token lives in `server.json`, whose ACL is reduced to the current user by SID and read back. If that fails the server logs `server.file_protection_failed` and the `server.endpoint_protection` signal is yellow. A native pipe DACL is hardening (M10). Known risks until then: (1) another local account can open connections to the pipe and hold accept slots for up to 3 seconds each, and remote clients are not refused; (2) the client does not verify the server identity, so after a crash a process that creates the same (predictable) pipe name first receives the old token and can give false answers, while the old token is useless against the next real server; (3) a failed ACL restriction does not stop the server (fail-open, shown by the yellow signal), so on a profile with extra ACEs or a `KIMBISEO_HOME` in a shared folder the token can be readable by others until someone acts on the signal. Events are an `afterSeq`-based stream. Stage: the M0 implementation is a TCP loopback for child hosts only (bind fixed to 127.0.0.1) with a one-time token passed by the parent (start is refused without the token). Named pipes, Unix sockets and the resident-host entrance come in M4 | `kim`, other hosts on the same machine (the default inter-process transport) |
| `http` (optional) | `/api/<module>/v<major>/<op>` (default 127.0.0.1, token). Events are SSE based on `afterSeq` | the optional web front end, a runner on another machine (M7) |
| `stdio` | JSON lines over stdin and stdout of a separate process | standalone module CLI, tests, partial reuse |

  - A client does not know the transport. The core never assumes that modules are in the same process. Every call may fail, be delayed or be duplicated, and is sent again with the same `commandId`.
  - `/api/*` is only a path name of the optional `http` transport. Every function works first through `kim` and the `socket` transport.
  - The `http` entrance can also serve fixed pages (`ListenOptions.pages`, a `GET` of one exact path). A page holds no data and is served without the token, after the same Host and bound-address check; its response carries a per-response nonce policy (`default-src 'none'`, `script-src` and `style-src` by nonce, `connect-src 'self'`), `no-store` and `nosniff`. Every other path and method still needs the token. The server serves one page at `/`, the chat page (CH3): it asks for the token (kept only in that browser) and calls the same ledger operations as `kim chat` (`addInbox` or `addThread` by `user` on the `cli` channel, so the entry is the same and web and terminal are one conversation; the answer of a question by `answerTodo`, as the to-do page and `kim todo answer` give it: what the page does with a press and with typed words is in `web-requests.md`). It loads no external script, font or image, and puts every dynamic text on the page as text, never as HTML.
- The placement file `kimbiseo.topology.json` (4.7):

```json
{ "hosts": {
    "main": { "modules": ["ledger", "dispatcher", "sessions", "resources", "tokens", "tracker", "notify", "trace", "health", "hookd"],
              "listen": { "socket": "<stateDir>/kimbiseo.sock" } } },
  "modules": {
    "dispatcher": { "package": "@kimbiseo/dispatcher" },
    "ledger": { "storage": "main-db" } },
  "transport": { "sameProcess": "inproc", "crossProcess": "socket" } }
```

  - Default placement: one host, every module `inproc`, `kim` over `socket`, and one shared database file for storage (a namespace per module). HTTP is off. When using a web front end or a runner on another machine, add `"listen": {"http": "127.0.0.1:7420"}` to the host.
  - If no host is up, the "no server" rule of 4.1 applies: when the database lock is free, `kim` starts a host in the same process on the spot and handles the command (`kim run` runs in the foreground). If another host holds the lock but cannot be reached, or under the token rule of 4.1, `kim` reports "server down" (commands that change an existing task go to the outbox).
  - `apps/server` is a module host started through `core/host`. It starts only the modules listed under its own host name in the placement file. The one-process run of `kim run` and `apps/kim-tools` use the same `core/host`. Starting several hosts splits the modules.
  - Start validation: each module appears only once in the whole placement (one writer per namespace). If two hosts refer to the same PGlite storage instance, start is refused (PGlite is opened by one process only, NOD 2).
  - Module loading and replacement: `core/host` dynamically loads every module by the name in `modules.<name>.package` (the default package of the default placement data file when the placement file does not list it). Plugging in a different package that implements the same contract is a replacement. It is loaded only if it passes that module's golden contract tests.
- Standalone CLI: for each module a thin executable `kim-<module>` (for example `kim-ledger`) lives in `apps/kim-tools`. Because it must choose a storage plugin through the registry, it is an app and not a core package. stdin JSON lines request → stdout JSON lines response and events. It is the same contract and the same `stdio` transport. It can run alone with `--storage <plugin id | file>`. Uses: tests, debugging, partial reuse (for example attaching only `kim-ledger` to another system). The human-facing `kim` is the default front end that combines these contracts, and the web UI is an optional front end over the same contracts.
- Contract tests: each module keeps golden JSON (request → expected response and events) in `test/fixtures/*.json` in its own folder (`packages/core/<module>/test/fixtures/`). The contract schemas are in `contracts` and the goldens on the module side. Only that module is started, with `storage-memory` loaded by `createTestRegistry` and a fake clock, and the other modules are replaced by contract stubs that return golden responses. The same golden runs over `inproc`, `socket` and `stdio` (and `http` when on) to confirm that the transport does not change the result. A replacement module must pass the same goldens.
- Storage: Storage is a plugin (4.12) and each module has a namespace. The host gives each module a handle bound by `storage.namespace('<module>')`. That handle defines, reads and writes only the collections of its own namespace. The default is one shared database file. A module that runs apart uses its own file-based storage plugin instance.
- Stages: M0 = `defineContract`, the `inproc`, `socket` and `stdio` transports, loading and validating the placement file, the golden test frame, namespaced storage. Each module's milestone = that module's contract, goldens and `kim-<module>`. M4 = a two-host placement test (`socket`), the saga coordinator (4.14), a dispatcher replacement test. M7 and M8 = the optional `http` transport (runner on another machine, web front end). Hardening (M10) = hosts on other machines, and a tool for running contract versions side by side.

### 4.14 Atomicity across modules (saga)

- Principle: one transaction writes only inside one module namespace. Work that spans modules is sent step by step idempotently with a deterministic `commandId`, and a coordinator finds interrupted steps and moves them forward or rolls them back (a saga). Even when every module uses one database file in the default placement, nothing relies on a transaction shared between modules. So the meaning is the same when the placement changes.
- Places that relied on one transaction or one process, and how they are handled:

| # | Flow | Steps (commandId in parentheses) | Reconciliation when interrupted |
|---|---|---|---|
| S1 | Run start (`runs.kind=command` skips ① and has no S2 ③, 4.15.8) | ① `tokens.reserve` (`reserve:<runKey>`, a review run passes `excludeAccounts`) → ② `resources.request` (`lease:<runKey>:<resource>`) → ③ `sessions.reserveRun` (`run:<runKey>`) → ④ `sessions.start` (`start:<runKey>`, starts only when `reserved`) → ⑤ after the receipt, `ledger.transition` V4 (`v4:<runKey>`) | Only ① exists and no ③: released at the reservation `expiresAt`. After ② granted and no start: reclaim as not started (5.5). Between ④ and ⑤: the S1 row of the decision table (advance only, no cancel). ⑤ refused (rev mismatch and so on): cancel the run, kill the pid, release the reservation and lease. ⑤ exists but no run: violation of D1 → V10 (`lost`) |
| S2 | Result application | ① `sessions` run `ended` + `outcome` (source of truth) → ② `ledger.transition` V5 to V11 (`apply:<runId>`) → ③ `tokens.record` (`usage:<runId>`) → ④ `resources.release` (`release:<runId>`) | Run is `ended` but no ②: apply again with the same commandId. A rev mismatch at ② is recorded as a final refusal, and ③ and ④ still proceed. Missing ③ and ④ are sent again |
| S3 | Cancel a run because of hold or close | ① `ledger` V15 or V17 → event → ② `sessions.cancel` (`cancel:<runId>`) → ③ release the reservation and lease | S3 row of the decision table: if the task is `held`, `done` or `backlog`, or `task.rev > run.taskRev`, and the run is still alive, the cancel is sent again after the grace period `G` |
| S4 | Reclaim on lease expiry | ① `resources` expiry → event → ② `sessions.cancel` (the run process) or a release directive (4.6) | If the run of an expired lease is still alive, send again |
| S5 | Tracker chat assignment | ① condition check → ①' intent row `tracker.assignments` (`assigning`) → ② external link mark (conditional, `mark:<commandId>`) → ③ `ledger.create` (`assign:<tracker>:<externalId>`) → ④ `links`, intent row `done` | S5 row of the decision table |
| S6 | Judgment run result | independent application per action (4.3) | re-apply per action with `commandId=<runId>:<index>` |
| S7 | Notification, tracker push, trace recording | each module's event cursor in its own namespace, the delivery key (`deliveries.dedupeKey`), per-module `trace_outbox` and `trace.cursors` (4.4) | read again from after the cursor |
| S8 | Backup | in the default placement there is one shared file, so one dump takes everything. In a split placement the dumps are per module, so the points in time differ | after a restore, at start the coordinator sweeps S1 to S5 inconsistencies once to reconcile them |

- Coordinator: one step of a `dispatcher` round (5.6). Using only the read contracts of each module, it finds inconsistencies and acts according to the decision table below. The age of an inconsistency is not kept in memory and is computed from the timestamps of module facts (the "age basis" column of the decision table). So the age does not return to 0 after a restart. Even if it sends again every round, the commandId is the same and the write happens once.
- D1 (cross-module invariant, ledger and sessions):
  - (a) The task is `running` and has 0 open questions ⇒ the run whose id is the `runId` in the last V4 evidence is `launching` or `running`.
  - (b) If a run is `reserved`, `launching` or `running` and the task is not in the state of (a), it is either in S1 in progress or an S3 cancel target in the decision table below.
- Reconciliation decision table (the coordinator decides by code. `G` = grace time, default 60 seconds = receipt deadline 30 seconds + round interval 30 seconds. Actions are taken only when age ≥ `G`). **Rows are applied from the top, and only the first match applies.** Because V4 raises rev, a task that is running normally has `task.rev = run.taskRev + 1`, so the "normal" row must be above the "S3" row:

| Task | Run | Decision | Age basis | Action |
|---|---|---|---|---|
| `ready`, `task.rev == run.taskRev` | `reserved`, `launching`, `running` | S1 in progress | `run.reservedAt` | If a receipt exists, request V4 again with the same commandId (`v4:<runKey>`). If not, the 5.4 timeout rule. Do not cancel |
| `running` (0 questions), V4 evidence `runId == run.id` | `launching`, `running` | normal | — | none |
| `held`, `done`, `backlog`, or `task.rev > run.taskRev` | `reserved`, `launching`, `running` | S3 cancel target | `at` of the transition that raised rev | `sessions.cancel` (`cancel:<runId>`), release the reservation and lease |
| `running` (0 questions) | none, `lost`, `cancelled` | run vanished after S1 ⑤ | V4 `at` or run `endedAt` | V10 (`lost`) |
| any state | `ended` and no `apply:<runId>` | S2 not applied | run `endedAt` | apply with the same commandId (on a rev mismatch, a final refusal) |
| (no task, no run) a `tracker.assignments` row is `assigning` | — | S5 unfinished (`S5-unfinished`) | intent row `at` | send `tracker.assign` again with the row's own `commandId`, `tracker`, `externalId` and `via`; the tracker continues ② to ④ if the conditions still hold, and otherwise deletes the mark, sets the intent row to `cancelled` and records `tracker.assign.cancelled` (the chat notice comes with M6 `notify`; before that it is the trace event and the `kim take` answer) |

  - Writes that do not raise rev (`note`, V21, V22) do not enter the S3 decision. So even if a precedence relation is fixed in the middle of S1 (V21), a run that was just launched is not cancelled. The new precedence applies from the next candidate selection.
  - Each row of the decision table is a test (M4 fault injection: a round between S1 ④ and ⑤, a round right after S3, a server restart). The row "a normal running task in a round past G → no action" must be included (this checks the first-match rule). The S5 row is tested in M5 by terminating between ①', ② and ③. Review stage (M4): test work run result → V7r → review run S1 (excluding the authoring account) → `approve` → V5 and V6, `changes` → V7c, and inject faults right after V7r, in a round between review run ④ and ⑤, and V15 during a review run (S3 cancel). Policy `ask` (M5): the re-application of an unapplied S2 for a run that has `policyAsk` creates exactly one V9.
- Health signal `saga.inconsistency_age` (4.9): the age of the oldest unresolved cross-module inconsistency. Yellow > 2 minutes, red > 15 minutes. The reasons are the task, run, reservation and lease ids.
- What still holds unchanged: in step 8 of 5.6, "reservation is serial, so two runs do not pass the same remaining budget together" is a transaction inside the `tokens` namespace, so it holds. Invariants I1 to I9 of 5.3a are also all inside the `ledger` namespace, so they hold.


### provider-anthropic-api settings (plugins.json entry)

```json
{ "id": "anthropic-api", "package": "@kimbiseo/provider-anthropic-api", "options": {
  "baseUrl": "https://api.anthropic.com",
  "keyEnv": "ANTHROPIC_API_KEY",
  "defaultModel": "claude-sonnet-5-6",
  "maxTokens": 8192
} }
```

- Through a proxy such as TeamClaude: set `baseUrl` to the proxy address, `keyEnv` to the variable that holds the proxy key, and `authHeader: "bearer"` when the proxy wants `Authorization: Bearer`. Extra headers go in `headers` as header name to environment variable name.
- Only names of environment variables are accepted, never key values. The key is read by the runner from its inherited environment and is not in the run folder command, a trace event or an error line (errors are redacted).
- `http://` is accepted only for this machine, or with `allowInsecureHttp: true` for a trusted network. A base URL with credentials, a missing key variable and unsupported guards or start-context items refuse at command assembly.
- The model the response reports is returned as the model used, so the allowed-model check also catches a proxy that swaps the model.
