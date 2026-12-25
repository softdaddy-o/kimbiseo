# Question briefs

A question reaches the owner only with its sentence: what is to be decided, what follows from each option, and which one is recommended. Before that sentence is written, somebody reads the threads that may already hold the owner's answer. A question without a brief, or one the owner has already answered, stays with the coordinator.

Setting: `owner-questions.json` in the config folder, `{"briefs": "on" | "off"}`. Missing, unreadable or `off`: every question goes to the owner as it is, without a stored sentence (fail open; an installation without a coordinator or a judgment profile needs this).

## Schema

One nullable column, `asks.brief` (ledger schema 21). The types and the judge are in `packages/contracts/src/brief.ts`.

| Field | Values | Meaning |
|---|---|---|
| `state` | `ready`, `answered`, `not-for-owner` | what the reading found; a null brief is a question nobody has read for |
| `what` (`ready`) | one line, up to 120 characters | what is to be decided |
| `options[]` (`ready`) | the ids of the question, each with `label` (40) and `effect` (160) | the buttons and what follows from each |
| `recommend`, `recommendWhy` (`ready`) | an option id; one line, up to 200 | the recommendation and the fact it rests on |
| `answer` (`answered`) | `taskId`, `seq`, `quote` | the entry with the owner's answer and its words |
| `reason` (`not-for-owner`) | one line, up to 300 | why nothing is left to decide |
| `searched` (always) | list of `taskId`, `upTo` | the threads that were read, each up to its last comment of the owner or a coordinator |
| `source`, `by`, `at` (always) | filled in by code | the revision the brief was written from, who wrote it, when |

Who sees a question is derived on every read and never stored: `briefGaps` is empty, the owner; else `person:coordinator`. A question that names an actor (`assignee`) and something the owner does by hand (`user_action`) have no gap. A filed decision ([decision-requests.md](decision-requests.md)) is not in `asks`; it has these fields already.

| Gap | When |
|---|---|
| `unread` | nobody has read for it; a result to check with a conclusion line does not need it, because the page shows that line and what each answer does |
| `overtaken` | a result to check without a brief, and the owner or a coordinator commented after it was opened |
| `options` | the question has an item without a proposed value (a session finds the value), or the brief does not explain exactly the options of the question |
| `recommend` | the recommendation is not one of the options |
| `machine-word` | an internal id, a path of a specification or a status word is in the sentence |
| `answered`, `not-for-owner` | the state of the brief |
| `stale` | the task or the milestone changed after the reading |
| `unsearched` | the owner or a coordinator commented on a near thread after the reading |

## Which threads must be read

Code decides it, not the writer.

- Of a task's question: the task, the tasks it is blocked by, the tasks of its milestone. Near: the task.
- Of a milestone's question: its tasks, the tasks its goal text names (`#n`), the tasks of the milestones it depends on, and the 20 most recently changed tasks of the project that have no milestone. Near: its tasks and the named ones.

A comment on a near thread makes a reading old. Comments of the dispatcher, the audit and workers do not count.

## Transitions

| Id | From | To | Who | Condition checked by code |
|---|---|---|---|---|
| B1 | a result with a conclusion line is opened for review | with the owner | ledger | the dispatcher recorded what the result text lacks (`artifact.meta.lacks`) |
| B2 | any other question is opened (a question of a run, the end of a wait, a conflict, a specification gap) | with the coordinator | ledger | `briefGaps` is not empty |
| B3 | no brief, or an old one | a brief | a judgment run (site `brief`, J5), or the owner or a coordinator (`kim todo brief <id> --file`) | the question is open; every required thread was read to its last comment; a far thread without such a comment may be left out (else `unsearched`: read it and file again); no flaw in the sentence; for `answered` the entry is the owner's or a coordinator's and holds the quote |
| B4 | with the coordinator | answered or withdrawn | the coordinator | the answers of the question, unchanged |
| B5 | a brief | an old brief | nobody writes, seen on read | `stale` or `unsearched` |
| B6 | not read for 2 hours, or not settled by the coordinator for a day | unchanged | health signal `ledger.held_back_questions` | yellow at most; never sent to the owner |

An old brief is read for again at most once an hour per question. A run that used its attempts tries again when somebody comments near the question or its source changes. A reading answers, closes and withdraws nothing. The event is `question.brief`.

The budget of a specification is not a question. Turns and minutes can be raised later, so code keeps the one that was stored, else takes the recommended value and records it (`spec.budget_set`). The approval of a milestone stays a question, with that one item when nothing else is open. Anything that costs money is a filed decision and still goes to the owner.

## Surfaces

`ledger.todo`, `ledger.attention`, `ledger.asks` with `audience: 'owner'`, the cards, the web pages, `kim chat`, the notifier and the channels all read the same judgment. `kim todo` of a coordinator lists the held-back questions first, each with the reason; `kim show` names it on the task.
