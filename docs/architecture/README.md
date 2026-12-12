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
| [placement.md](placement.md) | Placement (#1968): session limits per provider and per machine, workspace keys with prefix patterns for groups of projects (company projects on the local PC), `kim placement`, the query `dispatcher.placement` |

Section numbers (for example 4.13 or 5.3) are continuous across the three core files.
