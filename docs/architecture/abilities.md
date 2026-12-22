# Abilities: the profile follows what the task needs

Status: implemented with this document. Contracts: `packages/contracts/src/abilities.ts`. Ledger: V37 (`core-schema.md`). Dispatcher: `packages/core/dispatcher/src/index.ts`.

## 1. The defect this closes

The dispatcher chose the profile of a run by the tier of the task alone (`small` gives `worker-small`). The tier is a cost class (model, timeout), but the profile also fixes the tools, and `worker-small` has `Read,Grep,Glob`, no shell. Three tasks that had to run `kim` and `jk` started on it. The runs said, in plain text, that they had no shell. The text became a result, the task went to the owner for review, and no one was told that the run could not have worked. The coverage gap is structural: nothing in the data said what a task needs, nothing said what a profile gives, and a run had no way to say that it lacked a tool.

## 2. Schema

| Name | Where | Values | Written by |
| --- | --- | --- | --- |
| `abilities` (task need) | `tasks.body.abilities`, a list | a subset of `read`, `edit`, `shell`, `kim`, `jk`, `p4`, in this order, no duplicate; missing key means "nothing special" | the owner or a coordinator only, through V37 (`ledger.setBody`, `kim task abilities`) |
| profile abilities | derived, never stored | `profileAbilities(profile)` from `context.tools` and `guards` | nobody (a read model of the profile file) |
| capability claim | the final answer of a run | `{"outcome":"capability","capability":{"missing":[...],"note":"..."}}` | the worker |
| `result.abilities` | `RunResultSchema.abilities` | the claimed list, only on a run that ended `result` | the sessions module, from a claim |

The vocabulary is closed. `kim`, `jk` and `p4` are programs that run through the shell: asking for one asks for `shell` too, and a profile loses the program when `guards.denyCommands` has a `Bash(<program>:...)` entry, or when `guards.allowTools` lists the shell only through patterns that do not name it. A profile without a `tools` list gets every tool of the provider.

The tier is unchanged. It stays the cost class. The profile of a task is now `f(tier, need, project)`.

## 3. Transition table

| When | Who | Condition | Result |
| --- | --- | --- | --- |
| need set | owner or coordinator (V37) | task not held by a run | `body.abilities` set or cleared; one thread note; one `task.abilities.changed` event; any origin (the need is our data; the description of a tracker task stays refused) |
| start, need empty | dispatcher | none | an unknown need is not "nothing": a work run (not judgment, not pinned) goes to the narrowest profile of the tier with `read`, `edit`, `shell`; without one it keeps the tier profile |
| start, need covered by the profile of the tier | dispatcher | `abilitiesMissing(profile, need)` is empty | run starts on it |
| start, tier profile lacks the need | dispatcher | task not pinned | the narrowest profile of the same tier that covers the need (a `<tier profile>@<project>` file first, then `<tier profile>` and `<tier profile>-<variant>`); trace `dispatcher.profile.chosen_by_need` |
| start, no profile covers | dispatcher | any | the task is not started; queue row `skipped` with reason `no-capable-profile`; one system note on the thread; health `dispatcher.unplaced` names the task in the same round |
| start, pinned profile lacks the need | dispatcher | assignee `kimbiseo:<profile>` | never swapped (the pin is the owner's choice); skipped with `profile-lacks-abilities`, same alert |
| run ends with a claim, the run profile lacked it | dispatcher | `claimed - profile abilities` not empty | a covering profile of the tier exists: `run-end:next` with the assignee pin `kimbiseo:<profile>` in the same step (V7, A5), and a note; none exists: `run-end:fail`, reason `tool`, not retried, so the task goes to a judgment wait |
| run ends with a claim, the run profile had it | dispatcher | `claimed - profile abilities` is empty | an ordinary result (a claim the profile cannot explain is the model's mistake; it is shown, not looped on) |
| claim does not fit the schema | sessions | outcome `capability` with an empty or unknown list | the run is `invalid` and retried, never a result |
| the answer only quotes the example | sessions | claim is not the whole answer | an ordinary result |

A hand-back never loops: the claimed set is checked against the abilities of the profile the run really had, so the next run on the covering profile cannot claim the same gap and be handed back again.

## 4. Non-obvious decisions

- **The need is the owner's data, the claim only moves the pin.** A run is untrusted text. It cannot write `body.abilities` (V37 is owner only); it can only make the dispatcher use the assignee pin that the hand-back already allows (A5), and only to a profile that exists in `config/profiles`. The owner decides what profiles exist, so an injected request cannot grant a tool the owner did not configure.
- **Same tier only.** Capability does not buy a bigger model. If no profile of the tier has the tools, the alert says so, and the owner adds a profile (a file) or sets the pin by hand. A profile file such as `worker-small-shell` is the whole configuration.
- **A silent failure is replaced by an alert, not by a guess.** `dispatcher.unplaced` is the alert that already exists for an unmapped project; it now has two more reasons.
- **Every worker prompt ends with the protocol line** (`CAPABILITY_PROTOCOL`), the same shape as the version-control conflict claim, so that no task needs to be declared to be protected. Judgment runs do not get the line.
- **Not done here (open):** a project-level default need (`settings.abilities`), and the same check for the tools of `kim run` sessions. The intake could set a need from the task text; it does not.

## 5. Tests

`packages/contracts/test/abilities.test.ts` (profile abilities from real profile shapes, the claim reader), `packages/core/ledger/test/body.test.ts` (V37 abilities), `packages/core/dispatcher/test/dispatcher.test.ts` ("abilities: the start gate and the capability claim"), `packages/core/sessions/test/conflicts.test.ts` (a claim ends as a result with `abilities`).

## The work instruction of a run

A run is told one thing: the request the task was filed with (`body.prompt`), or, once the owner or a coordinator sets the description, the title and that description. Setting it moves the filed request to `body.replacedPrompt`, so a correction reaches the next run.
