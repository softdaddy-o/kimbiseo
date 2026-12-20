# Direction: KimBiseo runs the work of a company for its owner

Status: top-level product direction from the owner (2026-12-20, task #2163). The execution-layer direction of 2026-12-18 is kept below as Part B.

## Part A. Operating model

The owner's words (task #2163; translated from the Korean, the original is in the description of that task and in its thread):

> The KimBiseo system works like this by default: when the user (the chief decision maker) gives KimBiseo a job, it proceeds without stopping at the best efficiency, asks for only the user involvement that is truly necessary, and, as far as possible, produces on its own the result the user wants. This is exactly like this system replacing everyone in a company except its chief executive. So the user sets the direction; when the system brings a concrete plan, the user gives feedback and confirms. Then, using the cost the user wants, it executes automatically without being cut off; for a truly necessary decision it submits a report that explains the context in an easy-to-understand way and the pros and cons of the decision, and the user decides. Otherwise, as far as possible it makes results in the direction the user wants, and the user gives feedback on those results and confirms them. Basically it is similar to how a company's projects run. So there must be systems for plans, reports, progress reports, approvals and so on. In addition there must be a dashboard where, before being told to report, one can see the whole schedule (Gantt chart), the completion and report dates of the main tasks, and so on. This is the very first step. There is much more to be equipped beyond this, but this is really the most basic of the basics, and the reality is that even this does not exist yet. Set this direction in the KimBiseo project, and fix the parts of what has been implemented so far that do not fit.

### Executive Summary

- Direction: KimBiseo takes the place of every role of a company except the chief executive. The owner is the chief executive: sets the direction, gives feedback and confirms.
- KimBiseo brings a concrete plan; after the owner's feedback and confirmation it executes without stopping, at the cost the owner chose, asking the owner only for necessary involvement, and turns out results in the owner's direction for the owner's feedback and confirmation.
- A necessary decision goes to the owner as a report that explains the context in an easy-to-follow way and the pros and cons of each option; the owner decides.
- The owner named the basic systems this needs: plans, reports, progress reports, approvals, and a dashboard that shows, without anyone asking for a report first, the whole schedule (Gantt chart) and the completion and report dates of the main tasks. The owner called this the first step.

### Non-Obvious Decisions

1. **Decisions are not asked in conversation.** The owner's separate instruction (#2063 thread entry 18769, 2026-12-20; translated, the original is in that thread): "Don't say 'please pick in the session conversation'; give me the link to it, from now on that is the main way." A session that needs the owner to choose files a decision request and gives the owner its link.

### Principles of Part A

1. The system replaces every role except the owner; the owner gives direction, feedback and confirmation.
2. The system keeps executing without stopping, at the cost the owner chose, and asks the owner only the necessary decisions.
3. The owner is asked only for what is necessary, with a report: context, options, pros and cons.
4. The owner can see the schedule and the main tasks' completion and report dates without asking for a report.

---

# Part B. Execution layer

(Direction of 2026-12-18, unchanged below. It is the execution layer of Part A. Title then: "KimBiseo is the harness, a session is a replaceable executor".)


Status: product direction from the owner (2026-12-18), with a survey of the code as of commit `92245c7` and a proposed order of work. Nothing here changes behaviour. Items marked **inferred** were not run or measured.

## Executive Summary

- Direction: KimBiseo is a work-based harness that **replaces** the agent CLI as the thing that organizes work. It hands out tasks, judges the situation and controls every session. The Claude Code and Codex CLIs are executors that KimBiseo launches, reads and discards.
- Contrast: wrapper tools make an agent CLI easier to use: they parse its hook events, push notifications, tidy its decisions and run an orchestrator conversation on top of it. The state of the work then lives in conversation context, subagents and session memory of the CLI. KimBiseo keeps that state in the ledger and uses the CLI as a one-shot process.
- Principle: the less KimBiseo depends on features of one CLI (conversation context, built-in subagents, hooks, session memory, the CLI's own settings), the more its value grows, because every executor, including a plain HTTP model call, becomes replaceable.
- Where we are (verified, section 2): the core already treats a run as short lived (`--no-session-persistence`, one resume only inside a schema re-request, task history put into the prompt by the dispatcher). Six places still lean on the CLI: the shell guard hook, injected CLI settings, session resume, the identity of interactive sessions, usage read from the CLI's login, and instruction files the CLI loads.
- Order (section 3): make the stateless run the only run, then move policy enforcement out of the CLI, then replace CLI settings with one neutral run contract, then identity and usage, and last let KimBiseo own the tool loop for API providers. Each step keeps the old path until the next one is proven.
- Roadmap: no new milestone is needed; the steps fit existing milestones (the step to milestone table in section 4). Only S5 needs an owner decision; S1 to S4 do not depend on it.

## Non-Obvious Decisions

1. **The ledger is the only memory.** A run starts from the task, its thread and its artifacts; it ends with a validated result. Nothing that the next run needs may live only in a CLI session. This is the existing rule "every session is short lived" (core.md Conclusion) made binding for resume as well.
2. **Enforcement belongs to KimBiseo, not to the CLI.** A guard that works only through one CLI's hook is a guard for one executor. The boundary has to be the workspace and a command gate that KimBiseo owns, so that a Codex run, a Gemini run and an API run are held to the same rule.
3. **Provider plugins shrink to three jobs: launch, stream, parse.** Per-provider flags and output formats stay inside the plugin (core.md NOD 20). Policy, context and identity move out of the plugins into the core.
4. **Interactive sessions are claimants, not the system.** A person's or an agent's terminal session may claim a task (assignee-model.md) and answer questions, but no ledger state depends on that session being alive or remembering anything.
5. **No big-bang.** Every step adds the neutral path next to the CLI-specific one, runs both until a measurement says they agree, then removes the old one. An executor that cannot meet the neutral contract stays usable through its old path until retired (fail open for work, fail closed for policy).

## 1. Principles

1. A session is a replaceable, one-shot executor. Killing it at any time loses nothing the ledger needs.
2. State, judgment, turn and result have one authority each: the ledger (core.md NOD 6 for the turn, NOD 28 for who works a task, and the invariants of core-schema.md). Surfaces, reports and prompts are derived.
3. Work moves as tasks. A task carries its purpose, its definition of success, its history and its assignee; an executor receives these, not a conversation.
4. KimBiseo judges and controls: when to start, what to run on which executor, when a run is stuck, what is a result. An agent never judges these for itself.
5. No feature of one CLI is required. A feature may be used when present, never assumed.

## 2. Where the code still leans on the CLI (verified by reading, line numbers at `92245c7`)

| # | Dependence | Where | What it does today |
|---|---|---|---|
| D1 | **Hook as the shell guard** | `packages/plugins/provider/claude/src/index.ts:15-22` (capabilities `hooks: 'command'`, `enforces`), `:37-49` (`SHELL_TOOLS`, `guardSettings`), `:91-98` (reads `hook_started` events to prove the guard loaded), `:136-141`, `:171` (`--settings`), `packages/plugins/provider/claude/src/guard-main.ts` | A Claude `PreToolUse` hook calls the command gate of `contracts` for every shell tool call. Codex and Gemini declare `hooks: 'none'` (`codex/src/index.ts:15-17`, `gemini/src/index.ts:14-17`), so for them the boundary is the workspace (`workspace-git-clone`) and, for Codex, the CLI's own `--sandbox` (`codex/src/index.ts:103`). |
| D2 | **CLI configuration injected per run** | Claude `index.ts:150-168` (`--setting-sources`, `--strict-mcp-config --mcp-config`, `--append-system-prompt-file`, `--permission-mode acceptEdits --allowedTools`, `--disallowedTools`); Codex `index.ts:29` (a dedicated `CODEX_HOME`) and `:103` (`--sandbox`); Gemini `index.ts:108-118` (`--approval-mode`, `--allowed-mcp-server-names`) | The same policy is expressed three ways in three CLIs' own flag languages. |
| D3 | **Session resume** | `packages/core/sessions/src/index.ts:802-803` (`rerequest`), Claude `index.ts:170`, Codex `index.ts:102`; capability `resume` in each manifest | One schema re-request resumes the session when the provider can; otherwise it resends the prompt with the correction. The fallback already exists, so resume is an optimization, not a need. The Claude run uses `--no-session-persistence` (`index.ts:150`). |
| D4 | **Identity of interactive sessions from the environment** | `packages/core/host/src/client.ts:59-62` (`KIM_SESSION_ID`, `KIM_TOKEN`), `apps/cli/src/main.ts:1001`, `:2614`, `:2769` (`kim grant` heartbeats and releases with `caller.sessionId`), `packages/core/sessions/src/index.ts:139`, `:263-271` (worker credential given to a run and removed from the server's environment) | A run now gets a worker credential (proven). A terminal session that only *declares* its id (`declared:` principal, caller-identity.md) is trusted for grants and claims as far as the design says, and is not proven. |
| D5 | **Usage read from the CLI's login** | `packages/plugins/usage/claude/src/index.ts:6`, `:17`, `:55-59` (reads the CLI's credentials file under the CLI's config folder and calls its usage endpoint) | Subscription windows are known only through a file another program owns. |
| D6 | **Instruction and skill loading by the CLI** | Claude `index.ts:21` (`context: settings, tools, mcp, skills, systemAppend, instructions, bare`), `:163-165`; `packages/contracts/src/provider.ts:70-93` (`RunSpec.instructions`, `context`) | A run's behaviour partly comes from instruction files and skills that the CLI finds by itself. The dispatcher builds the task prompt (`packages/core/dispatcher/src/index.ts:814-817`), but the CLI adds its own layer. |
| D7 | **Output formats parsed per CLI** | Claude `index.ts:57-98` (`stream-json`), Codex (`--json`, `index.ts:103`), Gemini (`stream-json`, `index.ts:115`) | Correct place for it (inside the plugin). Listed because every new executor costs one parser; the result still must pass the schema check in `sessions`. |

Already independent of a CLI (verified): the judgment prompt is built by KimBiseo (`packages/plugins/judgment/llm/src/*.ts`), the API provider has no session, hook or tool (`provider/anthropic-api/src/index.ts:10-24`), task history reaches the run through the prompt (`dispatcher/src/index.ts:814-817`), and results are validated against a schema in `sessions`.

Outside this repository (not listed by line, **inferred** from how the owner works today): the interactive orchestrator and wrapper-style sessions, their hooks and built-in subagents, and instruction files of the owner's own environment. The direction is to need them less, not to edit them here.

## 3. Order of removal

Each step: add the neutral path, run it beside the old one, compare, then remove the old one. Estimates are unmeasured. An executor that cannot meet the neutral contract yet stays on its old path: for example the Gemini plugin refuses any `instructions` other than `inherit` (`gemini/src/index.ts:110`), so it stays on the CLI's own loading until it can meet S3.

| Step | Removes | Neutral replacement | Done when |
|---|---|---|---|
| S1 | D3 | Treat every run as stateless: a schema re-request resends prompt and correction, the manifest `resume` becomes `false` for the default profiles | no caller sets `RunSpec.resumeSessionId` (today only `rerequest` in `sessions`), and the conformance case at `registry/src/conformance/provider.ts:112` is dropped or optional. (The ledger already never reads `sessionId`, so that is not the test.) About 1 day. |
| S2 | D1 | One command gate that KimBiseo owns: shell access of a CLI run goes through a KimBiseo-provided entry (the same `contracts` gate behind a launcher). The workspace boundary stays the hard limit. The API case is part of S5 | the same policy test passes for a Claude run and a Codex run, and no CLI provider needs `hooks: 'command'`. About 3 days; does not depend on S5. |
| S3 | D2, D6 | One neutral run contract: prompt, allowed tools, folders, model, effort, and **only** that. The plugin maps it to its CLI's flags. Instruction files are no longer discovered by the CLI (`instructions: none` by default); the dispatcher puts everything a run needs into the prompt | the same task gives an equivalent result with and without the CLI's own instruction files present (**to be measured**). About 4 days. |
| S4 | D4, D5 | Identity: **first** give interactive sessions a credential (`kim auth issue --kind session`, caller-identity.md), because they take grants today through a declared id; **then** only credentialed principals may hold a grant or claim a task, and `declared:` stays for reading. Usage: taken from the run's own reported usage and from the provider or proxy that serves it, not from the CLI's login file | no interactive session still depends on a declared id; no write op accepts a `declared:` principal for a grant; the usage windows come from a source that KimBiseo configures. About 3 days. |
| S5 | the last reason to use a CLI | An API provider whose tool loop KimBiseo owns: tools are KimBiseo functions (read, edit, shell through the gate of S2, `kim` ledger calls), each call is traced, the loop stops by budget and timeout. This is the harness itself | one real task type (a small code change in a worktree) completes on this provider and on a CLI provider with the same result checks. Needs the owner's decision first (section 6). About 10 days. |

S1 and S3 can start now; S2 and S4 follow; S5 is separate because it makes KimBiseo the agent runtime and is the largest cost.

## 4. Correspondence with the roadmap (project P-song-architecture)

Milestone names here are `P-song-architecture/M<n>` of the owner's roadmap in the ledger. They are not the milestones M0 to M10 of `docs/architecture/roadmap.md`, and an invariant such as "I10" quoted from a milestone is that milestone's own item, not the core-schema invariant of the same number.

| Step | Carried by |
|---|---|
| S1 stateless runs | `P-song-architecture/M1` (resume identity in one place), M2 (delivery by a new run) and M21 (the checkpoint starts a fresh run) |
| S2 command gate owned by KimBiseo | M4 (contracts) and M15 (work environment) |
| S3 neutral run contract | M4 (related: M12, whose A3 is a smaller default context, not this contract) |
| S4 credentialed identity, usage from runs | M1 (grants) and M18 (quota alerts and usage) |
| S5 KimBiseo-owned tool loop | M13 (API provider) and M15; needs the owner's decision |


| Milestone | How it relates to this direction (the step table above is the only mapping to steps) |
|---|---|
| M8 stall-free structure (waits and occupancy as ledger primitives) | supports principle 2: occupancy and waiting are ledger facts, not what a session remembers |
| M1 one authority for session liveness, task-session link, resume identity, GRANT | supports 1 and 2 |
| M2 dispatcher cycle and delivery queue | **conflict to settle**: the milestone's own item "no receiving session means resume the same GUID (I10)" depends on session memory. Under this direction the delivery is a new run from the ledger, with the same task context. Revise before it is built |
| M3 web speed, M7 tests and the landing gate, M9 report visibility, M10 operating signals | neutral |
| M4 role and channel interfaces (a role is `code`, `llm` or `human`) | supports 3 and 4: a role is a contract, not a chat |
| M5 persona roles and responsibilities | supports 4 if personas are roles in a table, not long conversations |
| M6 LLM to code, M11 code-first operation | supports 4: code judges, an LLM reviews |
| M12 token reduction (A1-A5 now, B1-B4 later) | A3 (smaller default context) is related to, not the same as, the run contract of the step table (A3 is about what an interactive session reads at start); B2 (a stronger model writes the plan to the ledger, a smaller one executes step by step) is the task-based way of working this direction asks for |
| M13 HTTP API provider | an executor with no CLI at all |
| M14 source-control units tied to tasks | the ledger owns the link between work and its workspace unit |
| M15 work environment (git worktree, version control, editors, machine rights) | the tool side of the harness |
| M16 ledger semantics (assignee, result gate, question queue, wait kinds) and M25 action items | the turn and the result are ledger data (principle 2) |
| M17 roadmap link, M18 alerts and channels, M19 web, M20 company work, M24 personal pipelines | use the ledger and channels; no CLI feature assumed |
| M21 recurring work, idle-session cleanup, reboot checkpoint and resume | the checkpoint must be a ledger record that starts a fresh run, not a CLI resume |
| M22 supervision, M23 knowledge and evaluation cycle | supervision reads the ledger and traces, not conversations |

No new milestone is proposed. The steps are carried as the table above says and need their success definitions extended by one line each when the owner accepts this document. The decision about the M2 conflict belongs to the M2 milestone, not to this document. **Status: M2 update pending.** The milestone write was refused for a session principal (`origin-not-allowed`) and waits for the coordinator; until it lands, the interim statement is the M2 row above and open point 2. After it lands this document points to the milestone and drops its own copy.

## 5. Documents that change if this is accepted

- `docs/architecture/core.md` Conclusion: "supervised agent CLI runs" becomes a description of runs by any executor; the "every session is short lived" line gains "and resume is never required".
- `docs/architecture/core-extensions.md` (provider capabilities): `hooks` and `resume` become optional conveniences.
- `docs/architecture/caller-identity.md`: S4 changes what a declared principal may do.
- `docs/architecture/roadmap.md`: the success lines named in section 4.

## 6. Open points

1. **S5 decision (owner).** Should KimBiseo own the agent loop (tools, budget, tracing) for API providers? Reason to say yes: it is the only way a task no longer needs any CLI. Reason to wait: it is about ten days and duplicates what the CLIs do well today. Default taken: S1 to S4 proceed; S5 waits for the owner.
2. **M2's "resume the same GUID" item (interim; see the M2 row in section 4)** conflicts with principle 1 (section 4). Default taken: it is not built until revised.
3. Whether a plain CLI run still needs the shell guard hook after S2 is **inferred**: the workspace boundary may be enough for the CLIs that have no hook. Measure what the hook has refused in real runs before removing it.
