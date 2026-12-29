# Owner card: the fields that let the chair act in under a minute

## Executive Summary

- **Goal:** every item that waits for the owner (a decision, a result review, a change list to submit, an action to do, a specification gap) shows the same small set of fields, so the owner knows what to do without opening anything else or asking a follow-up.
- **Scope:** one schema (this file), one derived read model (`ownerCard`), one printer in the CLI (`kim report away`, `kim todo`, `kim decision show`, `kim show`), and a web page that draws the same data 1:1 and adds nothing the CLI lacks. Filing enforces the required fields.
- **Impact:** decision requests gain required fields (`whyNow`, `waitCost`, `undo`, `evidence`, per-option `effect`). A result review gets its card from the run result, not from a fixed English question.
- **Risk:** old rows lack the new fields. Reading is fail-open (the card lists the missing fields); filing is closed (a new request without them is refused).

## Non-Obvious Decisions

- The card is **derived**, never stored: each field has one source (section 2). The web has no field of its own; it draws `card.rows` as they come. This is what makes the web a 1:1 sugar of the CLI.
- A missing field is shown on the card as `missing: <names>`, so an incomplete item is visible to the owner, and not hidden by a polite layout.
- Result reviews take their text from the result report (its conclusion line, evidence links) because that is where the author already wrote it; the review question text stays a fixed label.
- `kim submit` only **warns** (the task would stall if it refused at the end of a long run); `kim decision file` **refuses**, because filing is the moment the author still knows the answer.

## 1. Why: the failures this fixes

| Seen | Cause |
|---|---|
| `kim report away` lists a review as "A run finished with a result. Do you accept it?" | the card has no result conclusion, no evidence, no effect of the two answers |
| A decision lists options with pros and cons but no deadline, no cost of waiting, no undo steps, and the evidence is a sentence inside `context` | the schema has no fields for them |
| The chair's feedback was kept only in `nextStep` and no page showed it (#2212) | the answer text had no required place in the thread |
| The restyled web dropped content the current page shows (#2188) | the web had its own idea of what to show |
| A `spec_gap` says "3 item(s) need your answer" and lists none | the card does not carry the items |

## 2. The card (fields and their single source)

`ownerCard(item)` returns `{ kind, rows, answerWith, missing }`. `rows` is an ordered list of `{ key, label, text | list }`; the CLI prints each row, the web draws each row. A row of options also carries `parts`, the pieces its `list` lines are joined from, so the web can translate the word before each piece (`then`, `pros`, `cons`); `fixed` marks a text that is a sentence of the code, which the web translates too.

A sentence of the card itself (not of the asker) also carries `words`: its English key and what fills its slots - another key, a time (`at`), or a text as it was written (`is`). The CLI prints `text`, where a time names its zone (UTC); a page translates the key and shows the time where the reader is. A field whose values get a new form gets a new name (`words` was `say`): a page opened before a restart then shows the `text`, not a value it cannot read. `cardSentence` makes both from one key, so they cannot differ. Stored people, states and times become text on a page only in `apps/server/src/web/words.ts`; `raw-words.test.ts` draws every page and fails on a stored value that is shown as it is stored.

| Key | Meaning (one line) | Single source | Required at |
|---|---|---|---|
| `kind` | `decide`, `review`, `submit`, `act` or `spec` | the item origin (`ActionItem.origin`) | derived |
| `what` | the action to take, one sentence | decision `question`; review: the task title; submit: the change description; act: ask `question`; spec: milestone title | decision file |
| `ref` | task or milestone, with project name | task row | derived |
| `whyNow` | what this unblocks or what changed, one sentence | decision `whyNow`; review: derived "task #N is ready for your OK since <time>"; spec: the first open item | decision file |
| `blocks` | tasks waiting for this answer | ledger `blockedBy` graph | derived |
| `context` | at most 600 characters of background | decision `context`; review: the conclusion line of the result report | decision file |
| `options[]` (spec: every open item has its own `options[]`, listed one by one; a count alone is not a card) | `{ id, label, effect, pros, cons }`; `effect` says what happens next if chosen | decision `options`; review: the workflow table (`approve`: task is closed as done; `changes`: task returns to work with your text) | decision file (every option has `effect`) |
| `recommend` | option id and one-sentence reason, or none | decision `recommend`, `recommendWhy`; review: `ask.recommend` | decision file (when more than one option) |
| `evidence[]` | `{ label, ref }`: report refs, links, change lists | decision `evidence`; review: the result report and its artifacts | decision file (at least one, or `noEvidence` with a reason) |
| `waitCost` | what waiting costs, or `none`, one sentence | decision `waitCost`; review and others: derived from `blocks` and `dueAt` | decision file |
| `deadline` | a time or none | ask `dueAt` | optional |
| `undo` | how to undo the choice, one sentence; required when `reversible` is true | decision `undo`; review: fixed text (reopen the task); submit: revert the change | decision file |
| `answerWith` | one CLI line per option | derived from the item id and the option ids | derived |
| `missing` | required fields that are empty | derived | derived |

Wording rules: `whyNow` and `waitCost` are one short sentence in the owner's language (Korean for this owner) of plain cause and effect ("B cannot start before A is done", "waiting loses nothing"), nothing beyond that: no background, no hedging. `effect` is one sentence of what happens next. The source code and the labels of the card are English; the web translates the labels through the installation string file, and the texts a session writes are data in the owner's language.

`answerWith` has, per option, the exact CLI command and the web button label on one line (`A  kim decision decide <id> A   [button: A. Label]`), so the owner reads what to do and how in one line. Every card of a question that can be answered has one more line, for an answer in the owner's own words (`own words  kim decision decide <id> --text "..."   [button: Send my own answer]`; `kim todo answer <id> --text "..."` for any other question). For a review: `Finish as is  kim todo answer <id> approve  [button: Finish as is]`, `Give feedback  kim todo answer <id> changes --text "..."  [button: Give feedback]` and `Accept and continue  kim todo answer <id> continue --text "..."  [button: Accept and continue]` (accepts the result, keeps the words as the thread comment and as the next step of the same task; the words are required).

`missing` is a row of the card itself (the first row when not empty, `Missing: whyNow, undo`), so a weak card is visible at a glance, in the CLI and the web alike.

A filing also needs a report link in `evidence` (`report:...` or a `#/doc/` address; missing name `report`) and pictures to compare (`images: true` on an evidence entry) or `noImages` with the reason (missing name `images`): the owner dismissed decisions that had neither.

Limits: `whyNow` 200, `waitCost` 200, `undo` 200, `effect` 160, `evidence[].label` 80, at most 6 evidence entries, `context` 600 characters.

## 3. Where the fields are stored (no new table)

- Decision: `DecisionMeta` gains `whyNow`, `waitCost`, `undo`, `evidence`, `noEvidence`, `options[].effect`, all with default `null` or empty so that old rows parse (`z.object` with defaults; the row hash is unchanged for old rows).
- Review: the card reads the result text of the run that the question names (the ask `subject` is `result-review:<runId>`; `sessions.get` gives the text). Nothing new is stored. The words of each option (label, what it does) come from the workflow through `ledger.attention`, the one source of those words; the card holds no sentence of its own for them. `kim submit` warns when the result text has no conclusion line (see below), no evidence link, or longer than the limit; the warning is written to the task thread.
- Review card (`kind = review`), exactly four statements: the result conclusion in one line (of the result report: the first line under a `## Conclusion` heading, else the rest of a line labelled `Conclusion:`; the Korean word of the same meaning counts too. The dispatcher asks every worker run for the heading, and no other line is taken for it), what `approve` does (the task is closed as done), what `changes` does (the task goes back to work with your text), and where the evidence is (report ref and artifacts). A result with neither shows `Missing: conclusion`.
- Spec gap card (`kind = spec`): one block per open specification item with its question, its options and the recommended answer; `answerWith` gives one command per item.
- Ask kinds `user_action`, `spec_gap`, `notice`: fields come from the ask row and the specification items; `spec_gap` lists its open items (a missing list is a defect of the card, not of the ask).

## 4. Transitions (what changes when)

| Id | From | To | Who | Condition |
|---|---|---|---|---|
| O1 file decision | none | open decision | any session or the owner | every required field present, else refused with the names of the missing fields (`decision-field-missing:<names>`) |
| O2 submit result | running | review ask opened | the worker | always accepted; missing conclusion or evidence adds a warning thread line (fail-open) |
| O3 read card | any | none | CLI or web | derived on read; a missing field is listed in `missing`, never invented |

## 5. Audit of today's items (2026-12-22)

| Item | What the owner sees now | Missing for acting in under a minute |
|---|---|---|
| Decision 01MACQH5P5…: how to open the engine-build download | question, 4 options with pros and cons, recommendation, `reversible: yes` | what each option does next (only pros and cons), the cost of waiting, how to undo (only `yes`), the evidence link (a sentence says "see the #2212 report", no link), why now |
| Decision 01MACQ6T4P…: scope of the format work | question, options, recommendation | same gaps; also two earlier versions confused the owner (withdrawn, refiled) |
| Result review 01MACFXPV7…: the permissions task | "A run finished with a result. Do you accept it? [approve / changes]" | the result conclusion, the evidence report, what `approve` and `changes` do, what is blocked |
| Result review 01MACPWTXT…: the English learning app design | same text | same gaps |
| Spec gap 01MAB066TC…: market research | "2 item(s) need your answer. Answer accept-recommended ..." | the 2 items and their recommended answers |
| Feedback on #2212 | not visible on the task page | the words were stored only in `nextStep` (fixed in the ledger: answer text is a thread comment) |

## 6. Enforcement and tests

- `kim decision file` refuses with `decision-field-missing:` naming every missing field; tests per field, and a test that an old row (without the fields) still parses and shows `missing`.
- `kim report away`, `kim todo`, `kim decision show`, `kim show` print the same rows from `ownerCard`; one test compares the CLI text and the web rows for the same item (the web draws only `rows`).
- `kim submit` warns on a result without a conclusion line or evidence; a test asserts the task is still submitted (fail-open) and the thread has the warning.

- Each printer (`away`, `todo`, `decision show`, `show`) is tested against real items: the open #2212 decision (01MACQH5P50WYXMN1Z9WRYEG8B) and the reviews of #2180 and #2206 (their asks are copied into fixtures with the ids kept), and the test asserts the rows and the `missing` row for each.

## 6b. Where the card is read (unit 2, done)

| Surface | Reads | Prints |
|---|---|---|
| `kim decision show <id>` | the decision meta | the card rows, then how it ended or the link |
| `kim todo show <item>` | `readOwnerCards` (decision meta, open asks, `ledger.attention`, the run result) | the card rows in place of the origin lines |
| `kim todo --full` | the same | each item line with its card under it; without `--full` the list stays one line per item |
| `kim show <task>` | the snapshot it already reads | the card of each open owner question in place of the derived lines |
| `kim report away` | `readOwnerCards` after the base read | the card under each item of decide, act and review; `owner.*.rows[].card` in the JSON |

| Web `#/todo`, `#/todo/<item>`, `#/decision/<id>` (open) | `server.ownerCards`: the same `readOwnerCards`, for the owner's own items | `card.rows` as they come (label, then text or list; the `Missing` row marked), then the commands that answer it without the button words; the buttons, the words box, hand over and dismiss stay as they were |

The web has no field of its own for an item that has a card: `KimTodo.cardOf` returns the rows unchanged, and the page draws them. An item without a card (a server that could not read the sources, the list of everyone's items) keeps its one-line text. The loss test (`chat-page-dom.test.ts`, "the list draws the rows of every card as given") draws cards built from the shapes of the real items (a decision with missing fields, a review with and without a conclusion heading, a specification gap with and without proposed values), reads the rows back from the DOM and compares them with the card, row by row, in both directions.

A source that cannot be read adds a note (`ledger.asks`, `ledger.attention`, `sessions.get`) and the card shows `Missing: result`; the report is not partial because of it. `readOwnerCards` (reports) is the one reader; `ownerCardOfItem` (contracts) is the one place that picks the card by origin and kind.

## 7. Order

1. Schema and `ownerCard` (contracts), decision fields and the filing check.
2. CLI printers and the review card from the result report.
3. Web draws `rows` 1:1 (replaces the earlier styling proposal B and D).
4. Refile today's open decisions with the new fields.
