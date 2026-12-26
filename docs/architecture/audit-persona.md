# Audit persona

The audit looks for work that stands still, gaps in the roadmaps and instructions that were not followed, and names who acts. It never repairs anything.

**What is checked and how it is judged is a text, not code** (#2168). Code keeps the schedule, the collecting of the facts, the check of the answer and the recording.

| Part | Holds | Who changes it |
|---|---|---|
| `<configDir>/audit.md` | the checks, one per `## ` heading, and the words before the first heading that hold for all: what to look for, when it is a problem, how serious it is, who acts | the user, in plain language; the next audit works by it, no build and no restart |
| `packages/core/dispatcher/persona/kimbiseo/audit-checks.md` | the built-in checks, used while the user has no `audit.md` (or one without a heading). The user's file replaces them as a whole | the repository |
| `packages/core/dispatcher/persona/kimbiseo/sites/audit.md` | the role and the form of the answer (site `audit`, op `finding`) | the repository |
| `packages/core/dispatcher/src/audit.ts` | the facts, when a judgment is due, the states of a finding | the repository |
| `packages/core/host/src/audit-adapter.ts` | where the rows are read and the records are written | the repository |

`kim audit checks` prints the text in use, `kim audit checks --write` puts it into the settings folder to edit, `kim audit list` shows the findings, `kim audit run` asks for a judgment now, `kim audit ack <id>` says that a finding is known.

## Facts

`auditFacts` makes them from the stores, without a model: tasks at work (`ready`, `running`, `waiting`, `held`), tasks finished in the last 3 days, projects with their active or next milestone, live runs, grants, open questions with the one who has to answer. The backlog is only counted. The entries and the task of the audit itself are left out. A check can only use what is in the facts; one that needs more needs code once. The built-in text lists the facts for the user.

The facts get a stamp, which leaves the running clock out: an age counts by its step (2 and 6 hours, 1, 3, 7 and 30 days), and a time that passes is a step too. So waiting alone becomes a change, but not in every round.

One judgment reads at most 64,000 bytes of facts with the open findings on them (`auditBrief`). When there are more, whole rows are left out: grants, runs, questions and projects are taken first, then tasks at work, then finished ones. What is left out is never silent: the run is told how many, the round keeps their names (`leftOut`), `kim audit list` says it, no finding on them counts as missed, and the next span of 6 hours judges again, also without a change, and reads them first.

## Schedule

| When | Who | Condition | What |
|---|---|---|---|
| every 30 minutes | dispatcher, no model | the slot of `auditSchedule` | read the instruction, collect the facts, close what is gone |
| the next round of the judgment batch | dispatcher | 6 hours since the last judgment that ended with an answer, and the stamp of the instruction and the facts is not the one of that judgment | one judgment run |
| `kim audit run` | owner or coordinator | none | one judgment run in one of the next rounds; a restart forgets the request; asking again before the run starts changes nothing, asking while it runs makes one more |
| a finding cannot be stored | dispatcher | the ledger refuses or fails | it is said in the log and not told; the next span judges again, also without a change |
| a read fails | dispatcher | the instruction file or a store cannot be read | the round is left out and said in the log; nothing is stored, so nothing looks gone |
| a judgment fails | dispatcher | no answer, or one that is refused twice | nothing is stored; at most two runs in one span of 6 hours (or for one request), each with one more try when its answer is refused, then the next span. `kim audit list` shows the failure and the trace keeps it |
| `audit.md` is gone or has no heading any more | dispatcher | it held checks at the last look | the first look leaves the round out (an editor may be saving); at the second one the built-in checks apply |

The run is one of the judgment batch: it comes after every other site, uses its daily cap and minimum gap, and while it runs (about a minute) an inbox entry waits. Its profile is `audit` (a small model), else `judgment`. It is started without tools, skills or MCP servers, because it reads words written by others. How far that holds depends on the provider: Claude gets no tool at all and is started with `--restricted` (as every judgment run), so the settings and instructions of the user are not loaded either; Codex cannot be started without its shell and runs in a read-only sandbox instead, so there it can read files but change nothing.

## Finding

The newest record of an `id` is the finding. `id` is `audit:<check>:<subject kind>:<subject id>`. Fields: `check`, `subject` (`task`, `project`, `milestone`, `run`, `grant`, `question`), `taskId` (the task it is told on, or null), `severity` (`info`, `warning`, `critical`), `who` (`coordinator`, `worker`, `owner`, `resource-holder`), `reason`, `next`, `state`, `missed`, `firstSeenAt`, `at`, `note`.

Code refuses an answer that names a check that is not a heading of the instruction, a subject that is not in the facts, the same pair twice, or a field outside its values. The run is told what was wrong and tries once more.

| From | To | When | Who |
|---|---|---|---|
| none, `resolved` | `open` | a judgment reports it; it is told once on its task, when that task is ready, running or waiting (on a held or finished one the finding is only in the list of the audit) | code, from the answer |
| `open`, `acknowledged` | the same | a judgment reports it with another severity or another one to act. The same thing in other words stores nothing | code, from the answer |
| `open`, `acknowledged` | the same, `missed` + 1 | one judgment does not report it | code |
| `open`, `acknowledged` | `resolved` (`not-reported`) | two judgments in a row do not report it | code |
| `open`, `acknowledged` | `resolved` (`subject-closed`, `check-removed`) | the subject is no longer in the facts, or the check no longer in the instruction | code, also in a round without a model |
| `open` | `acknowledged` | `kim audit ack` | owner or coordinator |

## Records

Evidence artifacts of the audit's own task (`body.kind` is `audit`, made in the backlog, so nobody is asked to work on it; one that was made before #2168 stays where it is): `path` `audit-finding` with the `id` as `hash`, written only when the finding changes, and `path` `audit-round` for each judgment that ended with an answer (time, source of the instruction, stamp, summary, counts, what was left out, tokens). Records of the audit before #2168 have a path that begins with `audit:`. They are history: nothing reads them.
