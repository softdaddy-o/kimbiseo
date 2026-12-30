# KimBiseo Architecture

This folder is the canonical design of KimBiseo. The design documents are the single source of truth for module boundaries, interfaces, schemas, transition tables, invariants and milestones. Code and tests follow them.

| File | What it is |
|---|---|
| [core.md](core.md) | The core design: conclusion, non-obvious decisions, repository and package layout, module boundaries, interfaces (Storage, Provider, observation, hooks, resources, settings, backup, health, tracker, plugin registry, module contracts, sagas) |
| [core-extensions.md](core-extensions.md) | Core extension points (workspace, policy, review, channel, secrets and more), packs, the built-in persona and judgment slot, and data versions |
| [core-schema.md](core-schema.md) | The data model, release decisions for waits, the task transition table (V1 to V22) and invariants (I1 to I9), run and lease transitions, the dispatcher round, dependencies, reuse policy, fast track, coexistence with another ledger, risks |
| [packs.md](packs.md) | The pack format: manifest, installation overlay, lifecycle commands, distribution, bundle packs, personas, and the list of public packs |
| [roadmap.md](roadmap.md) | Milestones M0 to M10 with status, deliverables and success criteria, and the token goals and measurement plan |
| [grant-decisions.md](grant-decisions.md) | The grant design (unit RG1a): invariants, typed properties, rules with case tables, lease-table changes, a map from reported problem types to rules, and import notes |
| [resource-cases.md](resource-cases.md) | Field cases, requirements and a gap table for the resource manager design (input to the RS milestone) |
| [portable-task.md](portable-task.md) | The versioned task file that the one-way import reads, and what an adapter maps before writing it |
| [resident-runner.md](resident-runner.md) | Design proposal: a resident runner on each target machine that pulls commands from the server (replaces machine-transport.md) |
| [held-and-waiting.md](held-and-waiting.md) | Design proposal (#1977): `held` means a person stopped a task (reason and resume decider); every condition is a `waiting` wait; wakes become `time` waits; `kim task after`; board wording; migration (V34, V35; V11 replaces the start-failure hold) |
| [vcs-conflicts.md](vcs-conflicts.md) | Design proposal (#1972): typed conflicts of workspace units (p4 changes, Git worktrees and branches, SVN, Mercurial), holder attribution, the `vcs` wait, the conflict question, unit ownership (V29 to V31, I13) and a p4-first rollout |
| [dual-execution.md](dual-execution.md) | Design proposal (#1964): a task is worked by KimBiseo (dispatcher) or by a local session, a person or the owner (workers, section 13), with the ledger rules unchanged |
| [workflow-config.md](workflow-config.md) | Design proposal (owner decision P1): the task workflow as a configurable state diagram over status and assignee, with what each status asks of whom derived from properties (absorbs #1998) |
| [action-items.md](action-items.md) | Design proposal (#2131): who must do what as one derived read model (`ActionItem`, `todoOf(actor)`): kinds, actors, targets, due and completion rules, `kim todo`, the web `#/todo` page, and how the existing owner buckets, `attention`, submit requests and asks map onto it |
| [question-brief.md](question-brief.md) | A question reaches the owner only with its sentence, after the threads that may hold the answer were read (#2198): `asks.brief`, `briefGaps`, transitions B1 to B6 |
| [overview-page.md](overview-page.md) | The overview (#2301): what the owner decides, the active roadmaps and the machines in one document (`kim overview`, `server.overview`), and the view with company work only |
| [action-items-web.md](action-items-web.md) | Design draft (#2131 AI-5): the web `#/todo` page (state table first), and moving the report collection and the board grouping onto `ledger.todo` |
| [action-items-ai6.md](action-items-ai6.md) | Design draft (#2131 AI-6): the `notice` kind (ledger schema 16), the `work` source, `settings.actors`; escalation stays a no-op |
| [placement.md](placement.md) | Placement (#1968): session limits per provider and per machine, workspace keys with prefix patterns for groups of projects (company projects on the local PC), `kim placement`, the query `dispatcher.placement` |

Product direction: [../direction.md](../direction.md). Part A: the operating model (KimBiseo runs the work of a company for its owner: plans, reports, progress reports, approvals, a schedule dashboard). Part B: KimBiseo is the harness; a session is a replaceable executor.

Section numbers (for example 4.13 or 5.3) are continuous across the three core files.

## Principles (owner decisions)

Decisions of the owner that bind every design and every change. A design that departs from one says so and gets the owner's decision first. Newest last.

### P1. Situations are properties, the workflow is a configurable diagram (2026-12-13)

The owner's words (translated; the original is in the thread of the task that recorded it): "What matters is not how to write the text for each situation. Every situation must be represented by properties and normalized values. And the default workflow is built into KimBiseo, but it must be possible to change and extend it when needed. I mean a workflow state diagram over the state of the task and over the assignee, like Jira. Write this rule down somewhere good."

1. **Every situation is represented by properties with normalized values.** A situation is an enum, an id, a timestamp, a number or a list of these, stored once in its owning record (core NOD on one source of truth). It is never represented only by text. Text (a board label, a thread entry, a question, a report line) is **rendered from the properties** by one function per kind of text; the stored properties are what code, filters and other modules read. A new wording is a change to a renderer or a translation, never a change to what is stored. A design that needs a person to read a sentence to learn a fact has missed a property.
2. **The task workflow is a state diagram over the task state and the assignee.** It names the states, the transitions between them, the guard of each transition (a condition over stored properties, decidable by code), who may fire each transition (an actor class, not a person), and what each state asks of whom. Both "what the owner must do" and "who may do what next" are read off this diagram and the task's properties; neither is a fixed message in code. KimBiseo ships a built-in default diagram.
3. **An installation can change and extend the workflow without a code change,** the way Jira projects customise a workflow: a workflow definition is data, loaded and validated like packs and settings values, with the built-in default as the base. What stays code is only what must be decidable and safe for every definition (the fixed vocabulary of guards and effects, the invariants, the saga steps), listed in `workflow-config.md`.

Related: assignees (dual-execution.md section 13, assignee-model.md), conflicts as typed properties (vcs-conflicts.md), the one wording of a task's state (`stateLabel`).
