# Question briefs

A question reaches the owner only with its sentence: what is to be decided, what follows from each option, and which one is recommended. Before that sentence is written, somebody reads the threads that may already hold the owner's answer. A question without a brief, or one the owner has already answered, stays with the coordinator.

Setting: `owner-questions.json` in the config folder. Missing, unreadable or `briefs: "off"`: every question goes to the owner as it is, without a stored sentence (fail open; an installation without a coordinator or a judgment profile needs this). One exception holds with every setting: a plan with a command a model wrote is with the coordinator first (`command-check`).

| Field | Default | Meaning |
|---|---|---|
| `briefs` | `off` | `on`: the rules of this page hold |
| `notByOwner` | none | thread entries that are stored under the owner's name but were written by somebody else; they count as nobody's words |
| `limitWords` | `must not`, `not allowed`, `forbidden` | belong in `limits`, not in `effect` |
| `allMetWords` | `all criteria are met`, `every criterion is met` | allowed only when every check of the result has its page |

The words are data of the installation because they are in the language of its owner.

## The owner's words in a coordinator's entry

Often the owner speaks to a coordinator, who writes it down. Whose words an entry holds is a mark on the entry, never read out of its text: `ref.ownerWords`, a list of passages, set with `kim chat --task <id> --owner-words "<words>" ["<text>"]`. `addThread` takes it from a coordinator only (`owner-words-not-coordinator`) and only when each passage stands in the text, spaces and line breaks aside (`owner-words-not-in-text`); the command puts a missing passage before the text. An entry without the mark records nothing, also an older one with a quotation in it: the reading then gives `unrecorded` and names the entry, the question stays with the coordinator, who records the words in any thread that is read for it, and the new entry has it read for again at once. A question the owner already has is never taken back for such a report (`shown`): it stays on the list. An import keeps the entries of its source as they are, marks included.

## Schema

One nullable column, `asks.brief` (ledger schema 21). The types and the judge are in `packages/contracts/src/brief.ts`.

| Field | Values | Meaning |
|---|---|---|
| `state` | `ready`, `answered`, `not-for-owner`, `unrecorded` | what the reading found; a null brief is a question nobody has read for |
| `what` (`ready`) | one line, up to 120 characters | what is to be decided |
| `options[]` (`ready`) | the ids of the question, each with `label` (40), `effect` (160) and optionally `limits` (200) | the buttons; `effect` says what starts, ends or changes; `limits` says what is forbidden or left out |
| `recommend`, `recommendWhy` (`ready`) | an option id; one line, up to 200 | the recommendation and the fact it rests on |
| `checks[]` (`ready`, a result to check) | `text` (120), `state`: `shown`, `said`, `open`; `page` (`name`, `url`) with `shown` and only then | what the result must show, one by one: a page a person can open shows it, only the text of the result says so, not reached |
| `answer` (`answered`) | `taskId`, `seq`, `quote` | the entry with the owner's answer and its words: a whole passage, or a part of at least 6 characters |
| `reason` (`not-for-owner`) | one line, up to 300 | why nothing is left to decide |
| `entry` (`unrecorded`) | `taskId`, `seq` | an entry of a coordinator that reports words of the owner which would settle the question and does not mark them |
| `searched` (always) | list of `taskId`, `upTo` | the threads that were read, each up to its last comment of the owner or a coordinator |
| `source`, `by`, `at` (always) | `source` as the reading gave it (left out by a person: the one of now; null for the question of a run: only comments have it read for again); `by`, `at` by code | the revision the brief was written from, who wrote it, when |

Who sees a question is derived on every read and never stored: `briefGaps` is empty, the owner; else `person:coordinator`. A question that names an actor (`assignee`), a stop of the installation's policy (subject `policy:...`, it has no options to explain) and something the owner does by hand (`user_action`) have no gap. A filed decision ([decision-requests.md](decision-requests.md)) is not in `asks`; it has these fields already.

| Gap | When |
|---|---|
| `command-check` | the question is about a plan with a command a model wrote, and no coordinator (or the owner) has filed its sentence. No judgment run reads for it: the coordinator checks the command, then answers or files the sentence |
| `unread` | nobody has read for it. This holds for a result to check as well: a conclusion line does not prove that the owner has not answered already |
| `options` | the question has no options or an item without a proposed value (a session finds the value), or the brief does not explain exactly the options of the question. A plan that also holds a command a model wrote is the exception: the coordinator who checked it puts it to the owner with the one option `values` (the owner gives the values) |
| `recommend` | the recommendation is not one of the options |
| `machine-word` | an internal id, a path of a specification or a status word is in the sentence |
| `limits`, `checks`, `all-met` | only when it is written: an effect holds a word of `limitWords`; a result to check has no `checks`; "all met" is claimed while a check has no page |
| `answered`, `not-for-owner`, `unrecorded` | the state of the brief |
| `owner-commented` | the owner commented on a near thread after the reading, less than two hours ago |

A question without a sentence never goes to the owner, however long it waits: the health signal tells a coordinator.

The recommendation is the one of the sentence (`recommendOf`), on every list and card and for `--accept-recommended`; the one the question was opened with counts only without a sentence.

## What was said after the reading

| Who said it | The question for the owner | Read for again |
|---|---|---|
| the owner | off the list; after two hours without a reading it comes back with a line that there are newer comments | at once |
| a coordinator, with words of the owner (`ref.ownerWords`), in any thread that is read; or the owner in a far thread | stays, with that line | at once |
| a coordinator; or the task or the milestone changed | stays, with that line | one hour after the reading |
| the judgment run, a worker, the dispatcher, the audit, an entry of `notByOwner` | stays | no |

A brief that a person or a coordinator filed is read for again only for words of the owner. So is one that found the answer of the owner (`answered`): the question stays open and with the coordinator, with the quote, until the coordinator answers or withdraws it.

The owner's answer always counts, also when the question was taken back or read for again while the page was open. `answerTodo` takes `seenAt` (when the sentence that is on the page was written; a command without it uses the current one) and returns `since`: up to five comments of a coordinator that were written after it. The to-do page and `kim todo answer` show them; the chat page and `kim chat` ask for the same list with `writtenSince`. A question that is already closed is refused as before (`not-open`).

## Which threads must be read

Code decides it, not the writer.

- Of a task's question: the task, the tasks it is blocked by, the tasks of its milestone. Near: the task.
- Of a milestone's question: its tasks, the tasks its goal text names (`#n`), the tasks of the milestones it depends on, and the 20 most recently changed tasks of the project that have no milestone. Near: its tasks and the named ones.

The reading also gives `pages`: the reports attached to the task and the web addresses in its last entries and in the result text. A feed or a data file (`.xml`, `.json`, `.log`, ...) is no page; the site it is on stands for it. A judgment run may name only a page of this list in a check; who files a brief by hand answers for the page.

## Transitions

| Id | From | To | Who | Condition checked by code |
|---|---|---|---|---|
| B1 | a run asks a question with its sentence (`run-end:ask`, `ask.brief`) | with the owner | the run, through the ledger | the sentence passes the same checks as in B3; without it, or with a flaw, the question is refused as `ask-brief-missing:<names>`, so the run can correct it. This is the rule of the ledger; no run asks this way yet (runs file a decision, which has the same fields) |
| B2 | any other question is opened (a result to check, the end of a wait, a conflict, a specification gap) | with the coordinator | ledger | `briefGaps` is not empty |
| B3 | no brief, or an old one | a brief | a judgment run (site `brief`, J5), or the owner or a coordinator (`kim todo brief <id> --file`) | the question is open; every required thread was read to its last comment; a far thread without such a comment may be left out (else `unsearched`: read it and file again); no flaw in the sentence; for `answered` the quote is in an entry of the owner or in the `ownerWords` of a coordinator's entry, spaces and line breaks aside (else `quote-not-found`); for `unrecorded` the entry is one of a coordinator without a mark in a thread that is read (else `not-an-unmarked-report`) and the owner does not have the question yet: what an agent says the owner meant is no answer |
| B4 | with the coordinator | answered or withdrawn | the coordinator | the answers of the question, unchanged |
| B5 | with the owner | with the coordinator, and back after two hours | nobody writes, seen on read | `owner-commented` |
| B6 | not read for (or not read for again) for 2 hours, or not settled by the coordinator for a day | unchanged | health signal `ledger.held_back_questions` | yellow at most; it tells the coordinator |

A run that used its attempts tries again when somebody comments near the question or its source changes. A reading answers, closes and withdraws nothing. The event is `question.brief`.

The budget of a specification is not a question. Turns and minutes can be raised later, so code keeps the one that was stored, else takes the recommended value and records it (`spec.budget_set`). A draft does not replace a budget a person wrote, unless it was written from new words of that person. It stops nothing and permits nothing.

The approval of a plan is a question only where a person has to decide (SV3 in [core-schema.md](core-schema.md)): a step that cannot be undone, a command a model wrote, a missing value without a proposal, a plan changed after its approval or taken back once, a project that is not active. Everything else code takes, records and can take back (SV4, SV4u). The `approve` item names the reasons in `why`, and the sentence says what is chosen because of them. A plan with a command goes to the coordinator first (gap `command-check`). `kim roadmap plan list` shows what the rule says about each open question; one that nobody has to answer is taken back with a reason (`kim roadmap plan withdraw`), never deleted. Anything that costs money is a filed decision and still goes to the owner.

## Surfaces

The card of a question shows the sentence, what must be shown (each point with its page and state), each option with its effect and its limits, and the recommendation. With `checks` it does not repeat the conclusion line and the addresses of the result text. The commands are in a fold. A question is not listed a second time as work on its task, and a running task is no work for the owner.

`ledger.todo`, `ledger.attention`, `ledger.asks` with `audience: 'owner'`, the cards, the web pages, `kim chat`, the notifier and the channels all read the same judgment. `kim todo` of a coordinator lists the held-back questions first, each with the reason; `kim show` names it on the task.
