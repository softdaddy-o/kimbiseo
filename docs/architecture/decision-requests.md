# Decision requests: a decision for the owner is a request with options, not a question in a chat

Status: design, no code. Written against main `4aeed2e`.

## Executive Summary

- Goal: when a session needs the owner to choose between options, it files one decision request: the context, the question, 2 to 6 options each with pros and cons, and its recommendation. The owner opens one link, reads, and chooses with one click or one command. The session does not ask in conversation and gives the owner only the link.
- Change: one new artifact kind, `decision`, owned by the task the decision is about (the pattern of `request`, write-requests.md). Its `meta` is a closed schema (`DecisionMeta`); its state moves only through four rows (D1 to D4). An open decision is shown as an action item of the existing kind `decide` by `todoOf`.
- Surfaces: `kim decision file|show|list|decide|withdraw`; `kim todo answer decision:<id> <option>` and the web click call the same ledger operation, `decideDecision`. The web only shows the request and calls that path.
- Impact: ledger schema (one enum value, one artifact meta schema), four ledger commands and one read, one derived item source in `todoOf`, the CLI group, one web page. No change to the task state machine, the `asks` table or the waits.
- Risk: a decision is data, not a state transition, so choosing an option does nothing to the task by itself (it writes the choice and one thread line). The follow-up is the session's job; section 7 lists the open points the owner may change.

## Non-Obvious Decisions

1. **The store is an artifact, not an `asks` row.** An ask is part of the task state machine: a blocking question needs a `running` task for V14 (`decide.ts:1171`), and a task may hold one (I2). The tasks that wait for a decision today are in `backlog` with no run (#2139, #2136, #2092), so an ask would either break the invariants or need a fake run. An artifact has a task owner, a `meta` and a bound `by`, and needs no state of the task.
2. **The item reuses the kind `decide`.** `ACTION_KINDS.decide` (input `choice`, bucket `decide`) already says "the owner picks an option"; the owner report and `kim todo` list it with no change. Only the source differs: `origin = {source: 'decision', decisionId, by, taskId}`.
3. **Option ids are letters the ledger assigns (A, B, C, ...).** The chair clicks "B"; a session cannot invent an id that collides or is hard to type. The CLI and the web show the letter next to the label.
4. **One decide path.** `kim decision decide`, `kim todo answer decision:<id>` and the web button all end in `ledger.decideDecision`. The web has no logic of its own (core.md NOD 25: the CLI is 1:1 with the web).
5. **Choosing writes the choice, not the consequence.** The ledger cannot know what "B" means for a task. It stores `chosen`, `by`, `at` and one structured thread line on the task (`{event: 'decision.decided', decisionId, choice, by}`); a session reads it with `kim show`. Automatic follow-up (wake the requester, promote the task) is an open point, not hidden behaviour.
6. **The owner decides; a coordinator does not.** A decision request exists so that the choice is the owner's. This is the opposite of `REQUEST_ACTORS.resolve`, where a coordinator may apply. Changing it is one constant (open point D-1).

## 1. Facts this design is built on (main 4aeed2e)

| Fact | Where |
|---|---|
| `kim todo answer <itemId> [option]` answers an item that is an `asks` row; `ask:<id>` is the only answerable id form | `apps/cli/src/main.ts:1663`, `ledger.answerTodo` in `packages/core/ledger/src/index.ts:2271` |
| `todoOf` derives items from rows read by the caller; the `request` items come from open `request` artifacts | `packages/contracts/src/action-items.ts:161`, `:269` |
| `ACTION_KINDS.decide`: completion `answered`, input `choice`, bucket `decide` | `action-items.ts:45` |
| A blocking question is answered only while its task is `running` (V14) | `packages/core/ledger/src/decide.ts:1171` |
| The three decisions waiting now (#2139, #2136, #2092) are `backlog` tasks with no open ask | read of the live tasks, 12-20 |
| Artifact kinds are a closed enum; an artifact has one owner (a task, or a project for a `report`) | `packages/contracts/src/modules/ledger.ts:309` |
| A request artifact keeps its state in `meta` and its requester in `meta.by`, bound to the principal | write-requests.md sections 2 and 4 |
| A session cannot create a task (no command; intake is free text), so a decision is filed on an existing task | `kim --help`, `kim chat` |
| `#/todo` renders the items and calls `todo` and the answer path | `apps/server/src/web/todo-logic.ts`, `todo-view.ts` |

## 2. Schema

`DecisionMeta` (strict, every nested object strict). The state is stored here once.

| Field | Type and range | Written by |
|---|---|---|
| `v` | `1` | D1 |
| `by` | the requester: the bound principal string (never taken from the request) | D1 |
| `state` | `open`, `decided`, `withdrawn` | D1 to D4 |
| `question` | text, 1 to 300 characters | D1 |
| `context` | text, 1 to 2000 characters: what happened and why a choice is needed | D1 |
| `options` | 2 to 6 entries, in order | D1 |
| `options[].id` | `A` to `F`, assigned in order by the ledger | D1 |
| `options[].label` | text, 1 to 120 characters | D1 |
| `options[].pros`, `options[].cons` | 0 to 5 texts each, 1 to 200 characters each | D1 |
| `recommend` | an option id or null | D1 |
| `recommendWhy` | text up to 400 characters; required when `recommend` is set | D1 |
| `reversible` | boolean: whether the choice can be undone later (shown to the owner) | D1 |
| `assignee` | an `ActorRef` or null; null means the owners of the project (`DEFAULT_OWNERS`) | D1 |
| `chosen` | an option id or null; set by D2 only | D2 |
| `note` | owner comment up to 400 characters or null | D2 |
| `decidedBy`, `decidedAt` | the principal, a timestamp or null | D2 |
| `closedAt` | a timestamp or null (D3) | D3 |

Bounds: at most `MAX_OPEN_DECISIONS = 20` open decisions per requester and 16 KB serialized `meta` (a flood guard, as `MAX_OPEN_REQUESTS`). The artifact row has `kind = 'decision'`, `taskId` the owner task, `path` empty, `hash` the sha256 of the canonical JSON of the filed `meta`.

Derived item (nothing stored): `ActionItem` with `id = decision:<artifactId>`, `kind = decide`, `assignee` resolved as for the other owner items, `origin = {source: 'decision', decisionId, by, taskId}`, `question`, `options = [{id, label}]`, `recommended = recommend`. It exists while `state = open`.

## 3. Transition table

"Who" is the bound principal of the connection (`callerOf`; a host call keeps its name). Every row is decidable in code.

| Row | From | To | When | Who | Conditions | Effect |
|---|---|---|---|---|---|---|
| D1 file | none | open | `fileDecision` | `user`, `coordinator`, `session`, `declared` | the task exists; `DecisionMeta` valid; 2 to 6 options; `recommend` is an option id; `by` is the principal; the requester holds fewer than `MAX_OPEN_DECISIONS`; no open decision on the same task has the same question (a repeat answers the open one, `outcome: exists`) | artifact row; event `decision.filed`; the item appears |
| D2 decide | open | decided | `decideDecision` | the assignee actors of the item, and `user` (owner); never a coordinator, a session or a declared caller | `state = open`; `choice` is an option id (or `acceptRecommended` and a recommendation exists); written conditionally on `state` (a concurrent decide loses with `not-open`) | `chosen`, `note`, `decidedBy`, `decidedAt`; event `decision.decided`; one structured thread line on the task; the item disappears |
| D3 withdraw | open | withdrawn | `withdrawDecision` | the requester (`meta.by`), or `user` | `state = open` | `closedAt`; event `decision.withdrawn`; the item disappears |
| D4 replay | any | unchanged | the same command id | the same caller | the caller is judged first, then the command id is looked up (the stored result is the answer to its own caller only) | the first result |

Refusals are `RequestRefused`-style: thrown inside the transaction, nothing written, not remembered. A closed task does not cancel its decision: the choice is still the owner's to make (as a request). A decision on a `done` task is refused at D1 (`task-closed`).

## 4. Permission table

| Caller | file | decide | withdraw | read |
|---|---|---|---|---|
| host (`system`, no connection) | yes | yes | yes | yes |
| owner (`user`) | yes | yes | yes | yes |
| coordinator | yes | no | no (its own only) | yes |
| session, declared session | yes | no | its own only | yes |
| the named assignee (a person) | no | yes | no | yes |
| unnamed (`unknown`) | no (`identity-required`) | no | no | yes |

Reads are not restricted by caller. The caller is checked before the command id is looked up.

## 5. Surfaces

CLI (`apps/cli/src/main.ts`, view code in `decision-view.ts`):

- `kim decision file --task <id> --from <file.json>`: the file carries `question`, `context`, `options[{label, pros, cons}]`, `recommend`, `recommendWhy`, `reversible`, `assignee`. A file, not flags, because the text is long and multi-line. Prints the decision id and the owner link.
- `kim decision show <id>`: context, question, the options with pros and cons side by side, the recommendation, the state and the link.
- `kim decision list [--state open|decided|withdrawn|all] [--task <id>]`.
- `kim decision decide <id> <option> [--note <text>]` and `--accept-recommended`.
- `kim decision withdraw <id>`.
- `kim todo answer decision:<id> <option>` is the same operation as `decide` (`answerTodo` routes the id prefix to `decideDecision`).

Web: the existing `#/todo` lists the item; its row links to `#/decision/<id>`, which shows the same fields as `kim decision show` and one button per option (the recommended one marked). The button calls the same answer path as `kim todo answer`; the page has no rule of its own. The link a session gives the owner is the full address of that page.

## 6. Tests the code must have

- Contract: `DecisionMeta` accepts a full decision; refuses 1 or 7 options, a `recommend` that is not an option, `recommend` with no `recommendWhy`, an unknown key, texts over the bounds.
- Transition rows: D1 (valid, exists-repeat, closed task, flood guard, forged `by` replaced by the principal), D2 (owner, assignee person, coordinator refused, session refused, not-open, stale concurrent decide, accept-recommended with and without a recommendation), D3 (requester, owner, another session refused), D4 (a session repeating an owner's command id is refused, the owner gets its answer back).
- `todoOf`: an open decision is one `decide` item with the options and the recommendation; a decided and a withdrawn one are not listed; an item of another assignee is not shown to a different actor.
- CLI: file from a JSON file, show, list, decide, `todo answer decision:<id>`, withdraw; the Korean text round-trips.
- Web: the page renders the options; the click calls the answer path (a logic test of the page state table, as `todo-logic.ts`).
- The three real decisions (#2139, #2136, #2092) are filed with this CLI as the first use.

## 7. Open points (the owner may change them; defaults taken)

- D-1 Who may decide: default the owner and the named assignee; a coordinator may not. The other choice (the coordinator may decide like it applies a request) is one constant, but it lets a session chain decide for the owner.
- D-2 Follow-up after a choice: default none (a thread line only). The other choices: wake the requesting session, or move the task to `ready`. Each is one more transition row and needs the owner's direction.
- D-3 A decision with no deadline: default none; a due time and a default option (`onDue`, as the asks have) is a later unit.
- D-4 Several tasks one decision: default one decision per task; a decision about the project, not a task, is a later unit.

## 8. Alternatives

| Option | For | Against |
|---|---|---|
| A. An artifact of kind `decision` (this design) | no change to the task state machine or `asks`; same pattern as `request`; works for a `backlog` task | one more artifact kind and four commands |
| B. Extend the `asks` row (`context`, `optionsDetail`) and open a `decision` ask | one place for every question; `kim todo answer` already works | needs a task that is `running` to answer (V14) and obeys I2, so a backlog task cannot hold one; every ask producer sees the new fields |
| C. A new task assigned to the owner for each decision | matches "a task assigned to the chair" literally | a session cannot create a task; the decision is separated from the task it is about; more rows to keep in step |

Recommendation: A.

## 9. Order of work (each step lands alone, after its review)

1. Contracts and ledger: `DecisionMeta`, `MAX_OPEN_DECISIONS`, `DECISION_ACTORS`, the artifact kind, the four commands, the read, the thread line (ledger contract bump, schema bump for the enum). Tests of sections 3 and 4.
2. `todoOf` source and `answerTodo` routing of `decision:<id>`.
3. CLI `kim decision ...`.
4. Web page and its logic test.
5. File the three real decisions and show the links; deploy after each step that is user visible, with a backup.
