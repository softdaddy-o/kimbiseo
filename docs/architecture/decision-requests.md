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
5. **Choosing writes the choice, not the consequence.** The ledger cannot know what "B" means for a task. It stores `chosen`, `decidedBy` and `decidedAt` in the artifact `meta`, the only place they live, and appends one thread line and one event that carry only the decision id; a session reads the choice with `kim decision show`. Automatic follow-up (wake the requester, promote the task) is an open point, not hidden behaviour.
6. **The owner decides; a coordinator does not.** A decision request exists so that the choice is the owner's. This is the opposite of `REQUEST_ACTORS.resolve`, where a coordinator may apply. "Owner" is one rule, `callerOf(...) = user` (section 4), and the assignee of the item is not a choice of the requester (point 7). Changing it is one constant (open point D-1).
7. **A decision is the owner's by definition; there is no assignee field.** The chair asked that the assignee be the owner. Making that a stored field would let a session name someone else (or nobody), and sessions may not assign. So the rule is fixed and derived: the item of an open decision is always assigned to the owners of the task's project (`settings.actors.owners`, default `DEFAULT_OWNERS` = `person:owner`), whatever the task's own assignees are, so it is always on the owner's to-do list. The task's own assignees are not changed by a decision: they say who works the task, and a decision about a task that nobody is working (a backlog task) is not work on it. The owner is told by the item, not by a reassignment of the task.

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
| `chosen` | an option id or null; set by D2 only | D2 |
| `note` | owner comment up to 400 characters or null | D2 |
| `decidedBy`, `decidedAt` | the principal, a timestamp or null | D2 |
| `closedAt` | a timestamp or null (D3) | D3 |

Bounds: at most `MAX_OPEN_DECISIONS = 20` open decisions per requester and 16 KB serialized `meta` (a flood guard, as `MAX_OPEN_REQUESTS`). The artifact row has `kind = 'decision'`, `taskId` the owner task, `path` empty, `hash` the sha256 of the canonical JSON of the filed `meta`.

Derived item (nothing stored): `ActionItem` with `id = decision:<artifactId>`, `kind = decide`, `assignee` always the owners of the task's project (the same resolution the `request` items use; nothing in the artifact names an assignee), `origin = {source: 'decision', decisionId, by, taskId}`, `question`, `options = [{id, label}]`, `recommended = recommend`. It exists while `state = open`.

## 3. Transition table

"Who" is the bound principal of the connection (`callerOf`; a host call keeps its name). Every row is decidable in code.

| Row | From | To | When | Who | Conditions | Effect |
|---|---|---|---|---|---|---|
| D1 file | none | open | `fileDecision` | `user`, `coordinator`, `session`, `declared` (the bound principal; `unknown` is refused `identity-required`) | the task exists and is not `done` (`task-closed`); `DecisionMeta` valid; 2 to 6 options; `recommend` is an option id; the task has no other open decision (`open-decision-exists`); the requester holds fewer than `MAX_OPEN_DECISIONS` (`too-many-open`) | artifact row with `meta.state = open`, `meta.by` = the principal, `chosen`, `decidedBy`, `decidedAt` and `closedAt` null; no change to the task (its state, assignees and rev stay); event `decision.filed`; the item appears; result `{ok: true, id}` |
| D2 decide | open | decided | `decideDecision` | the owner: the caller whose name resolves to `user` (see 4) | `state = open`; `choice` is an option id, or `acceptRecommended` and a recommendation exists; the write is conditional on `state = open` (a concurrent decide loses with `not-open`) | `meta.state = decided`, with `chosen`, `note`, `decidedBy`, `decidedAt` (the only place the choice is stored); `closedAt` stays null; event `decision.decided` and one thread line, both only a reference `{decisionId}`; the item disappears; result `{ok: true, id, chosen}` |
| D3 withdraw | open | withdrawn | `withdrawDecision` | the requester (`meta.by`), or the owner | `state = open` | `meta.state = withdrawn` and `meta.closedAt` = now; `chosen`, `decidedBy` and `decidedAt` stay null; event `decision.withdrawn`; the item disappears; result `{ok: true, id}` |
| D4 replay | any | unchanged | the same command id | the same caller | the caller is judged first, then the command id is looked up (`judgedThenReplayed`): a stored result is the answer to its own caller only | `meta.state` and every other field stay as they are; the first result, nothing written |

A duplicate filing (D1 with an open decision on the task) writes nothing and changes nothing: the result is the refusal `{ok: false, reason: 'open-decision-exists', existing: <id of the open decision>}`, so a session shows the owner the link of the one that is open. It may file again after that one is decided or withdrawn (D-4).

History is not state. The event and the thread line of D2 carry only the decision id; the choice, who chose and when are read from `meta` and nowhere else. A reader that wants the choice reads the artifact (`kim decision show`). The thread line exists so that a session reading the task sees that a decision was made and where to read it.

Refusals are `RequestRefused`-style: thrown inside the transaction, nothing written, not remembered. A closed task does not cancel its decision: the choice is still the owner's to make (as a request). A decision on a `done` task is refused at D1 (`task-closed`).

## 4. Permission table

The owner is one rule that code can decide: the caller `callerOf(request.by, ctx)` equals `user`. That is the principal of the owner's credential and of the web entrance, and the name the command line uses without a server (local mode is the owner); a coordinator is not `user`, and neither are a session, a declared session, `unknown` or a host name such as `dispatcher`. It is the same rule the owner-only roadmap edits use (`editProject`). The assignee of the item is always the owner (point 7 of the decisions above) and is derived, so it is never a second source of who may decide: the right to decide is this one rule.

| Caller | file | decide | withdraw | read |
|---|---|---|---|---|
| owner (`callerOf` = `user`; the host in local mode) | yes | yes | yes | yes |
| coordinator | yes | no | its own only | yes |
| session, declared session | yes | no | its own only | yes |
| host with another name (`dispatcher`, `judgment`) | no | no | no | yes |
| unnamed (`unknown`) | no (`identity-required`) | no | no | yes |

Reads are not restricted by caller. The caller is checked before the command id is looked up.

## 5. Surfaces

CLI (`apps/cli/src/main.ts`, view code in `decision-view.ts`):

- `kim decision file --task <id> --from <file.json>`: the file carries `question`, `context`, `options[{label, pros, cons}]`, `recommend`, `recommendWhy`, `reversible` (no assignee: a decision is the owner's by definition). A file, not flags, because the text is long and multi-line. Prints the decision id and the owner link.
- `kim decision show <id>`: context, question, the options with pros and cons side by side, the recommendation, the state and the link.
- `kim decision list [--state open|decided|withdrawn|all] [--task <id>]`.
- `kim decision decide <id> <option> [--note <text>]` and `--accept-recommended`.
- `kim decision withdraw <id>`.
- `kim todo answer decision:<id> <option>` is the same operation as `decide` (`answerTodo` routes the id prefix to `decideDecision`).

Web: the existing `#/todo` lists the item; its row links to `#/decision/<id>`, which shows the same fields as `kim decision show` and one button per option (the recommended one marked). The button calls the same answer path as `kim todo answer`; the page has no rule of its own. The link a session gives the owner is the full address of that page.

## 6. Tests the code must have

- Contract: `DecisionMeta` accepts a full decision; refuses 1 or 7 options, a `recommend` that is not an option, `recommend` with no `recommendWhy`, an unknown key, texts over the bounds.
- Transition rows: D1 (the task's state, assignees and rev are the same before and after filing; valid, a second filing while one is open is refused and names the open one, a new filing after a decision or a withdrawal works, closed task, flood guard, forged `by` replaced by the principal), D2 (owner, coordinator refused, session refused, host name refused, not-open, stale concurrent decide, accept-recommended with and without a recommendation), D3 (requester, owner, another session refused), D4 (a session repeating an owner's command id is refused, the owner gets its answer back).
- `todoOf`: an open decision is one `decide` item with the options and the recommendation; a decided and a withdrawn one are not listed; the item is in the owner's list whatever the task's own assignees are, and not in another actor's list; a task whose assignee is a session still shows the decision to the owner; the thread line and the event of a decision hold no choice.
- CLI: file from a JSON file, show, list, decide, `todo answer decision:<id>`, withdraw; the Korean text round-trips.
- Web: the page renders the options; the click calls the answer path (a logic test of the page state table, as `todo-logic.ts`).
- The three real decisions (#2139, #2136, #2092) are filed with this CLI as the first use.

## 7. Open points (the owner may change them; defaults taken)

- D-1 Who may decide: default the owner only (`callerOf` = `user`); a coordinator may not. The other choice (the coordinator may decide like it applies a request) is one constant, but it lets a session chain decide for the owner.
- D-2 Follow-up after a choice: default none (a thread line only). The other choices: wake the requesting session, or move the task to `ready`. Each is one more transition row and needs the owner's direction.
- D-3 A decision with no deadline: default none; a due time and a default option (`onDue`, as the asks have) is a later unit.
- D-4 How many decisions a task may have: at most one open at a time. A task may file again after its decision is decided or withdrawn (decisions in sequence, for example the settings first and then the scope). A repeat filing while one is open is refused `open-decision-exists` and names the open one. A decision about a project instead of a task is a later unit.

## 8. Alternatives

| Option | For | Against |
|---|---|---|
| A. An artifact of kind `decision` (this design) | no change to the task state machine or `asks`; same pattern as `request`; works for a `backlog` task | one more artifact kind and four commands |
| B. Extend the `asks` row (`context`, `optionsDetail`) and open a `decision` ask | one place for every question; `kim todo answer` already works | needs a task that is `running` to answer (V14) and obeys I2, so a backlog task cannot hold one; every ask producer sees the new fields |
| C. A new task assigned to the owner for each decision | matches "a task assigned to the chair" literally | a session cannot create a task; the decision is separated from the task it is about; more rows to keep in step |

Recommendation: A.

## 9. Order of work (each step lands alone, after its review)

1. (built, #2162) Contracts and ledger: `DecisionMeta`, `MAX_OPEN_DECISIONS`, `DECISION_ACTORS`, the artifact kind, the four commands, the read, the thread line (ledger contract bump, schema bump for the enum). Tests of sections 3 and 4.
2. (built, #2162) `todoOf` source and `answerTodo` routing of `decision:<id>`.
3. (built, #2162) CLI `kim decision ...`; the owner link is `#/decision/<id>` behind the `webBase` of `notify.json` (the notifier's setting) when set.
4. (built, #2162) Web page and its logic test: `#/decision/<id>` is the item page of the todo state table (`decision:<id>`), so the buttons, the two taps of an irreversible choice and the refusals are the existing ones; it also reads the stored decision (`ledger.artifactsGet`, as `kim decision show`) to show the options and how it ended.
5. File the three real decisions and show the links; deploy after each step that is user visible, with a backup.

Step 1 also closes a gap the `request` kind had: `registerArtifact` refuses the kinds `request` and `decision` (`kind-has-its-own-command`), because filing through it would skip who files, the bounds and the one open decision per task. Ledger schema 18 and contract 2.29.0; the read is `artifactsList` with `kind = decision`.

## 11. Decision of the chair: the artifact now, a one-time move to Ask at W3

Status: chosen (2026-12-20, #2162). The Ask as the store (the option B of the storage report, #2162 artifact 01MA9VE02N4V2PVTFMCR15S2TP) is the target of the move and is not built now. This section is the whole contract of the move; nothing in it depends on another document.

- **Why.** The workflow design (#2163) holds approvals in `asks`; a second store for the same fact breaks the single-source rule. The artifact is built and reviewed, and the three waiting decisions need it now.
- **Trigger.** The move is part of the W3 work item (Ask-based approval inbox), not a background job. It runs once, as one command with one fixed command id, after the Ask store is built and reviewed. The W3 task must list it, and a W3 review that does not find the move refuses the landing.

### 11.1 Outcome: one Ask per decision, whatever its state

Every row of `artifacts` with `kind = 'decision'` (open, decided or withdrawn) becomes exactly one `asks` row. There is no second outcome: a closed decision is not skipped and not kept only as an artifact. The artifact rows are then kept, unchanged, as history (section 11.4).

### 11.2 Mapping (artifact meta to Ask)

| Artifact (`DecisionMeta`, row) | Ask |
|---|---|
| row `id` | `asks.id` (the same string; the two tables are separate id spaces) and `asks.detail.sourceArtifactId` |
| row `taskId` | `asks.taskId`, `ownerKind = 'task'`, `ownerId = taskId` |
| `state = open` | `status = 'open'` |
| `state = decided` | `status = 'answered'`; `answer = { choice: chosen }`; `answeredBy = decidedBy`; `answeredAt = decidedAt` |
| `state = withdrawn` | `status = 'cancelled'`; `answeredAt = closedAt`; `answeredBy` = the `actor` of the one event `decision.withdrawn` whose payload `artifactId` is the row id (the handler writes it with the bound caller), and `null` when no such event exists; the rule has no other input |
| `question` | `question`; `subject` = the title of the task |
| options (`id` letters) | `options` = the letters in order |
| option `label`, `pros`, `cons` | `detail.options[]` |
| `recommend`, `recommendWhy` | `recommend`; `detail.recommendWhy` |
| `reversible` | `reversible` |
| `context`, `by` (requester), `note` | `detail.context`, `detail.by`, `detail.note` |
| owner of the decision | not stored: `assignee = null`, the item goes to the owners of the task's project (as section 2) |
| `registeredAt` | `createdAt` |
| kind | the non-blocking Ask kind of the Ask store (a kind that is in `NON_BLOCKING_ASK_KINDS`) |

A row whose `meta` does not parse as `DecisionMeta` is not moved and is listed in the move report; the move is refused as a whole (writes nothing) if any such row exists, so the owner decides what to do with it first.

### 11.3 Bijection and checks

- **Key.** The Ask `id` equals the artifact `id`. One artifact therefore has at most one Ask, and a second insert of the same id is refused by the primary key; there is no other way to link them. The test `packages/core/ledger/test/decision-ask-id.test.ts` pins it on the real storage: a decision and an Ask can share one id, each table returns its own row, and a second Ask with that id is refused.
- **Re-run.** Before writing, the move reads which artifact ids already have an Ask. It inserts only the missing ones. A second run inserts nothing and reports `moved: 0`.
- **Checks, run on a real backup before the real move and again after it:**
  1. the count of decision artifacts equals the count of Asks of the new kind, per state (open to open, decided to answered, withdrawn to cancelled);
  2. the set of artifact ids equals the set of Ask ids (no missing, no extra, no duplicate);
  3. for every decided one, `answer.choice = chosen`, `answeredBy = decidedBy`, `answeredAt = decidedAt`;
  4. `todo` lists the same open decision items before and after (the item id changes from `decision:<id>` to `ask:<id>`; the set of ids behind it, the title and the options are equal);
  5. a second run of the move writes nothing.
  Any failed check stops the move; section 11.3a says what that undoes.

### 11.3a Transaction scope and rollback

- **One transaction.** The move is one ledger command (one fixed command id) and one storage transaction. Inside it, in this order: read all decision artifacts and the ids already present in `asks`; refuse (writing nothing) if an unparsable row exists or if an Ask with one of the ids exists that was not written by this move (its `detail.sourceArtifactId` differs or is absent); insert the missing Asks; run checks 1 to 3 and 5 of 11.3 on the rows now visible inside the transaction. A failed check throws, and the storage transaction rolls back every insert of the move. Nothing else is written, and the command id is not remembered, so the move can be run again after the cause is fixed.
- **Existing Asks stay untouched.** The move only inserts. It never updates or deletes an `asks` row. Before the commit it reads the count and the sorted ids of the Asks that are not artifact ids and fails if they differ from the same read at its start; this proves it changed no other Ask.
- **After the commit.** Check 4 (`todo`) cannot run inside the transaction, because the read path switches with the same landing (11.4). It runs after the commit, read-only. The move runs with the server drained (no filing or deciding during it) and a backup (`kim backup`) taken right before. If check 4 fails, stop the server and restore that backup: the decisions filed between the backup and the restore are none, because the server was drained.
- **No partial state.** Either the transaction committed and every decision has its Ask, or nothing was written. A crash inside the transaction leaves nothing.

### 11.4 Read boundary after the move

After the move, every read and write of decision state goes to `asks` only; the artifact rows of kind `decision` are history and no code reads them for state. These paths switch in the W3 change, in the same landing as the move:

- `fileDecision`, `decideDecision`, `withdrawDecision` (the ledger handlers) read and write the Ask;
- the `todo` read stops collecting `decision` artifacts, and `todoOf` loses its `decisions` input and the `decision` origin (the item is the existing `ask:<id>` item);
- `kim decision show` and `list`, and the web page `#/decision/<id>`, read the Ask (`ledger.asks`, with an `id` filter added to it);
- the one-open-per-task rule and the flood guard count open Asks of the kind;
- `registerArtifact` keeps refusing the kind `decision`.

A test scans for reads of `artifacts` with `kind = 'decision'` outside the move itself and fails on one. The move is one-time: it is deleted from the code once it has run on the real ledger and its report is attached to the W3 task.

### 11.5 Not decided here

`approvalType`, `workflowRef` and `approverRoute` are added with the Ask store at W3 as optional fields of `detail`.
