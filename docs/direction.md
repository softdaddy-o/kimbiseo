# Direction: KimBiseo is the harness, a session is a replaceable executor

Status: product direction from the owner (2026-12-18), with a survey of the code as of commit `92245c7` and a proposed order of work. Nothing here changes behaviour. Items marked **inferred** were not run or measured.

## Executive Summary

- Direction: KimBiseo is a work-based harness that **replaces** the agent CLI as the thing that organizes work. It hands out tasks, judges the situation and controls every session. The Claude Code and Codex CLIs are executors that KimBiseo launches, reads and discards.
- Contrast: wrapper tools make an agent CLI easier to use: they parse its hook events, push notifications, tidy its decisions and run an orchestrator conversation on top of it. The state of the work then lives in conversation context, subagents and session memory of the CLI. KimBiseo keeps that state in the ledger and uses the CLI as a one-shot process.
- Principle: the less KimBiseo depends on features of one CLI (conversation context, built-in subagents, hooks, session memory, the CLI's own settings), the more its value grows, because every executor, including a plain HTTP model call, becomes replaceable.
- Where we are (verified, section 2): the core already treats a run as short lived (`--no-session-persistence`, one resume only inside a schema re-request, task history put into the prompt by the dispatcher). Six places still lean on the CLI: the shell guard hook, injected CLI settings, session resume, the identity of interactive sessions, usage read from the CLI's login, and instruction files the CLI loads.
- Order (section 3): make the stateless run the only run, then move policy enforcement out of the CLI, then replace CLI settings with one neutral run contract, then identity and usage, and last let KimBiseo own the tool loop for API providers. Each step keeps the old path until the next one is proven.
- Roadmap: no new milestone is needed for the first four steps; they fit M2, M4, M12, M13 and M15 (section 4). The last step needs an owner decision.

## Non-Obvious Decisions

1. **The ledger is the only memory.** A run starts from the task, its thread and its artifacts; it ends with a validated result. Nothing that the next run needs may live only in a CLI session. This is the existing rule "every session is short lived" (core.md Conclusion) made binding for resume as well.
2. **Enforcement belongs to KimBiseo, not to the CLI.** A guard that works only through one CLI's hook is a guard for one executor. The boundary has to be the workspace and a command gate that KimBiseo owns, so that a Codex run, a Gemini run and an API run are held to the same rule.
3. **Provider plugins shrink to three jobs: launch, stream, parse.** Per-provider flags and output formats stay inside the plugin (core.md NOD 20). Policy, context and identity move out of the plugins into the core.
4. **Interactive sessions are claimants, not the system.** A person's or an agent's terminal session may claim a task (assignee-model.md) and answer questions, but no ledger state depends on that session being alive or remembering anything.
5. **No big-bang.** Every step adds the neutral path next to the CLI-specific one, runs both until a measurement says they agree, then removes the old one. An executor that cannot meet the neutral contract stays usable through its old path until retired (fail open for work, fail closed for policy).

## 1. Principles

1. A session is a replaceable, one-shot executor. Killing it at any time loses nothing the ledger needs.
2. State, judgment, turn and result have one authority each: the ledger (core.md NOD 28, P-77 of the owner's principles). Surfaces, reports and prompts are derived.
3. Work moves as tasks. A task carries its purpose, its definition of success, its history and its assignee; an executor receives these, not a conversation.
4. KimBiseo judges and controls: when to start, what to run on which executor, when a run is stuck, what is a result. An agent never judges these for itself.
5. No feature of one CLI is required. A feature may be used when present, never assumed.

## 2. Where the code still leans on the CLI (verified by reading, line numbers at `92245c7`)

| # | Dependence | Where | What it does today |
|---|---|---|---|
| D1 | **Hook as the shell guard** | `packages/plugins/provider/claude/src/index.ts:15-22` (capabilities `hooks: 'command'`, `enforces`), `:37-49` (`SHELL_TOOLS`, `guardSettings`), `:91-98` (reads `hook_started` events to prove the guard loaded), `:136-141`, `:171` (`--settings`), `packages/plugins/provider/claude/src/guard-main.ts` | A Claude `PreToolUse` hook calls the command gate of `contracts` for every shell tool call. Codex and Gemini declare `hooks: 'none'` (`codex/src/index.ts:15-17`, `gemini/src/index.ts:14-17`), so for them the only boundary is the workspace (`workspace-git-clone`). |
| D2 | **CLI configuration injected per run** | Claude `index.ts:150-168` (`--setting-sources`, `--strict-mcp-config --mcp-config`, `--append-system-prompt-file`, `--permission-mode acceptEdits --allowedTools`, `--disallowedTools`); Codex `index.ts:29` (a dedicated `CODEX_HOME`) and `:103` (`--sandbox`); Gemini `index.ts:108-118` (`--approval-mode`, `--allowed-mcp-server-names`) | The same policy is expressed three ways in three CLIs' own flag languages. |
| D3 | **Session resume** | `packages/core/sessions/src/index.ts:802-803` (`rerequest`), Claude `index.ts:170`, Codex `index.ts:102`; capability `resume` in each manifest | One schema re-request resumes the session when the provider can; otherwise it resends the prompt with the correction. The fallback already exists, so resume is an optimization, not a need. The Claude run uses `--no-session-persistence` (`index.ts:150`). |
| D4 | **Identity of interactive sessions from the environment** | `packages/core/host/src/client.ts:59-62` (`KIM_SESSION_ID`, `KIM_TOKEN`), `apps/cli/src/main.ts:1001`, `:2614`, `:2769` (`kim grant` heartbeats and releases with `caller.sessionId`), `packages/core/sessions/src/index.ts:139`, `:263-271` (worker credential given to a run and removed from the server's environment) | A run now gets a worker credential (proven). A terminal session that only *declares* its id (`declared:` principal, caller-identity.md) is trusted for grants and claims as far as the design says, and is not proven. |
| D5 | **Usage read from the CLI's login** | `packages/plugins/usage/claude/src/index.ts:6`, `:17`, `:55-59` (reads the CLI's credentials file under the CLI's config folder and calls its usage endpoint) | Subscription windows are known only through a file another program owns. |
| D6 | **Instruction and skill loading by the CLI** | Claude `index.ts:21` (`context: settings, tools, mcp, skills, systemAppend, instructions, bare`), `:163-165`; `packages/contracts/src/provider.ts:70-93` (`RunSpec.instructions`, `context`) | A run's behaviour partly comes from instruction files and skills that the CLI finds by itself. The dispatcher builds the task prompt (`packages/core/dispatcher/src/index.ts:814-817`), but the CLI adds its own layer. |
| D7 | **Output formats parsed per CLI** | Claude `index.ts:57-98` (`stream-json`), Codex (`--json`, `index.ts:103`), Gemini (`stream-json`, `index.ts:115`) | Correct place for it (inside the plugin). Listed because every new executor costs one parser; the result still must pass the schema check in `sessions`. |

Already independent of a CLI (verified): the judgment prompt is built by KimBiseo (`packages/plugins/judgment/llm/src/*.ts`), the API provider has no session, hook or tool (`provider/anthropic-api/src/index.ts:10-24`), task history reaches the run through the prompt (`dispatcher/src/index.ts:814-817`), and results are validated against a schema in `sessions`.

Outside this repository (not listed by line, **inferred** from how the owner works today): the interactive orchestrator and wrapper-style sessions, their hooks and built-in subagents, and instruction files of the owner's own environment. The direction is to need them less, not to edit them here.

## 3. Order of removal

Each step: add the neutral path, run it beside the old one, compare, then remove the old one. Estimates are unmeasured.

| Step | Removes | Neutral replacement | Done when |
|---|---|---|---|
| S1 | D3 | Treat every run as stateless: a schema re-request resends prompt and correction, the manifest `resume` becomes `false` for the default profiles | a conformance test (`registry/src/conformance/provider.ts:112` today asks for resume) passes with resume off; no ledger path reads `sessionId`. About 1 day. |
| S2 | D1 | One command gate that KimBiseo owns: shell access of a run goes through a KimBiseo-provided entry (for a CLI, the same `contracts` gate behind a launcher; for an API run, the tool executor of S5). The workspace boundary stays the hard limit | the same policy test passes for a Claude run, a Codex run and an API run; no provider needs `hooks: 'command'`. About 3 days, depends on S5 for the API case. |
| S3 | D2, D6 | One neutral run contract: prompt, allowed tools, folders, model, effort, and **only** that. The plugin maps it to its CLI's flags. Instruction files are no longer discovered by the CLI (`instructions: none` by default); the dispatcher puts everything a run needs into the prompt | the same task gives an equivalent result with and without the CLI's own instruction files present (**to be measured**). About 4 days. |
| S4 | D4, D5 | Identity: only credentialed principals may hold a grant or claim a task; `declared:` stays for reading. Usage: taken from the run's own reported usage and from the provider or proxy that serves it, not from the CLI's login file | no write op accepts a `declared:` principal for a grant; the usage windows come from a source that KimBiseo configures. About 3 days. |
| S5 | the last reason to use a CLI | An API provider whose tool loop KimBiseo owns: tools are KimBiseo functions (read, edit, shell through the gate of S2, `kim` ledger calls), each call is traced, the loop stops by budget and timeout. This is the harness itself | one real task type (a small code change in a worktree) completes on this provider and on a CLI provider with the same result checks. Needs the owner's decision first (section 6). About 10 days. |

S1 and S3 can start now; S2 and S4 follow; S5 is separate because it makes KimBiseo the agent runtime and is the largest cost.

## 4. Correspondence with the roadmap (project P-song-architecture)

| Milestone | How it relates to this direction |
|---|---|
| M8 stall-free structure (waits and occupancy as ledger primitives) | supports principle 2: occupancy and waiting are ledger facts, not what a session remembers |
| M1 one authority for session liveness, task-session link, resume identity, GRANT | supports 1 and 2; its "resume identity" item should follow S1 (one place, not a feature of the CLI) |
| M2 dispatcher cycle and delivery queue | **conflict to settle**: "no receiving session means resume the same GUID (I10)" depends on session memory. Under this direction the delivery is a new run from the ledger, with the same task context. Revise before it is built |
| M3 web speed, M7 tests and the landing gate, M9 report visibility, M10 operating signals | neutral |
| M4 role and channel interfaces (a role is `code`, `llm` or `human`) | supports 3 and 4: a role is a contract, not a chat |
| M5 persona roles and responsibilities | supports 4 if personas are roles in a table, not long conversations |
| M6 LLM to code, M11 code-first operation | supports 4: code judges, an LLM reviews |
| M12 token reduction (A1-A5 now, B1-B4 later) | A3 (smaller default context) is S3; B2 (a stronger model writes the plan to the ledger, a smaller one executes step by step) is the task-based way of working this direction asks for |
| M13 HTTP API provider | first piece of S5: an executor with no CLI at all |
| M14 source-control units tied to tasks | the ledger owns the link between work and its workspace unit |
| M15 work environment (git worktree, version control, editors, machine rights) | the tool side of the harness; S2 and S5 build on it |
| M16 ledger semantics (assignee, result gate, question queue, wait kinds) and M25 action items | the turn and the result are ledger data (principle 2) |
| M17 roadmap link, M18 alerts and channels, M19 web, M20 company work, M24 personal pipelines | use the ledger and channels; no CLI feature assumed |
| M21 recurring work, idle-session cleanup, reboot checkpoint and resume | the checkpoint must be a ledger record that starts a fresh run, not a CLI resume (S1) |
| M22 supervision, M23 knowledge and evaluation cycle | supervision reads the ledger and traces, not conversations |

No new milestone is proposed. The five steps are carried by M2, M4, M12, M13 and M15 and need their success definitions extended by one line each when the owner accepts this document.

## 5. Documents that change if this is accepted

- `docs/architecture/core.md` Conclusion: "supervised agent CLI runs" becomes a description of runs by any executor; the "every session is short lived" line gains "and resume is never required".
- `docs/architecture/core-extensions.md` (provider capabilities): `hooks` and `resume` become optional conveniences.
- `docs/architecture/caller-identity.md`: S4 changes what a declared principal may do.
- `docs/architecture/roadmap.md`: the success lines named in section 4.

## 6. Open points

1. **S5 decision (owner).** Should KimBiseo own the agent loop (tools, budget, tracing) for API providers? Reason to say yes: it is the only way a task no longer needs any CLI. Reason to wait: it is about ten days and duplicates what the CLIs do well today. Default taken: S1 to S4 proceed; S5 waits for the owner.
2. **M2's "resume the same GUID" rule** conflicts with principle 1 (section 4). Default taken: it is not built until revised.
3. Whether a plain CLI run still needs the shell guard hook after S2 is **inferred**: the workspace boundary may be enough for the CLIs that have no hook. Measure what the hook has refused in real runs before removing it.
