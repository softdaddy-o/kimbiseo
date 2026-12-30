# Action items: who must do what, as one normalized read model (`todoOf`)

Status: design proposal for task #2131 (owner request, 2026-12-18). Only unit AI-1 (the read-only contracts, section 7) is built and integrated; the rest is design. It generalises what #1998 did for "what the owner must do" (workflow-config.md section 5) from one task and one class (`owner`) to any actor across all tasks, and it absorbs the design of #2037 (assignee and owner model, M16) and #2039 (question queue by kind, M16).

## Executive Summary

- Goal: a task, a change list or a result that needs a person (or a session) carries **who** must act, **what kind** of act (decide, answer, review, submit, act, read, work), **on which targets** (change list, report, question, link), **with which answers and their consequences**, **by when**, and **how completion is known**. The owner is one actor among others; nothing is written for "the owner" only.
- Change: one pure read model, `ActionItem`, and one query, `todoOf(actor)`. It is **derived** from facts the ledger already stores (open asks, change artifacts, task assignees). It adds no second list. Only the facts a derivation cannot invent are stored: five nullable columns on the existing `asks` row (`assignee`, `targets`, `dueAt`, `onDue`, `defaultOption`) and one new ask kind, `notice`, that holds an acknowledgement (AI-6).
- Surfaces: `kim todo [--actor <ActorRef>|me|all]` and the web page `#/todo` render the same items and answer through one write op, `ledger.answerTodo`. `kim report away`, `kim report progress`, `kim ls --asked` and the chat page stop classifying asks themselves and group `todoOf` instead.
- Why it is safe: the schema and the transition table (sections 2 and 3) are checked in code; the first unit is read-only and must reproduce today's owner buckets exactly (section 7), so behaviour does not change until the stored columns land.
- Cost (estimate, not measured): about 7 working days in six review units (section 7). Rework risk is low because step one is a view.
- Decision needed from the owner: none that blocks. Section 8 lists defaults taken.

## Non-Obvious Decisions

1. **Extend `asks`, do not add an entity or a state.** The ask row already has the lifecycle an action item needs (`open`, `answered`, `cancelled`), the options, the recommendation, `reversible`, and the invariants I2, I3, I5, I10, I11 around it. A new `action_items` table would be a second place for the same fact (P-77, core NOD 28). A new task state ("owner's turn") is refused by core NOD 6 and I5, and #1684 asks to remove it. The alternatives are in section 6.
2. **The item is derived; only facts that cannot be derived are stored.** A change list ready to submit is a `change` artifact with `meta.state = submit_ready` (`ledger.submitRequests`, `packages/core/ledger/src/index.ts:1715`); it is already stored once. The item `change:<ref>` is computed from it and disappears when the artifact leaves that state. No row is written, so nothing can disagree.
3. **"Who" is an `ActorRef`, resolved from a class when the producer named nobody.** The ledger already has `ActorRef` (`<kind>:<id>`, `person:owner`, `session:<guid>`, class form `session:*`; assignee-model.md 1.1). A stored `asks.assignee` wins. Otherwise the workflow ask's audience class (`owner`, `assignee`, `reviewer`, `any-session`; `packages/contracts/src/workflow.ts:12`) resolves to actors through one function, `actorsOf(class, task, project, settings)`. The literal `owner` and the principal `user` stop being the way a surface says "the owner".
4. **Completion is data, from a closed vocabulary.** `answered` (an answer write), `observed` (code checks a stored fact: change list submitted, task state reached) or `acked` (the `notice` ask is answered; the acknowledgement is a stored ask, not an event read back as state). A person is never asked to confirm what code can observe (principle: facts are looked up, not asked). When an observation source is unavailable the item stays open and offers the manual answer (fail open).
5. **Due time is a property with a stated consequence.** `dueAt` is never alone: `onDue` says what code does at that time (`none`, `escalate`, `default`, `cancel`). `default` is allowed only for a `reversible` ask and names an option. An unanswered item may not wait without end by accident, and code never takes an irreversible default.
6. **One write path for answers.** `ledger.answerTodo(itemId, answer, by, via)` dispatches by source to the existing writes (`answer` event, `answerSpecGap`). A surface never calls a source-specific write. The principal rule is the existing one: the answering principal must resolve to an actor of the item (the owner's `user` principal is the proxy of `person:owner`, caller-identity.md).
7. **Kinds are rows of a table in `contracts`, not an enum scattered over code.** Adding a kind is one row (label key, completion mode, input type). Surfaces order and label from the table.

## 1. What exists today (verified by reading the code; line numbers are at `edd3542`, before AI-1)

"Who must do what" is expressed in nine places. Canonical sources are marked **C**, derived views **D**, duplicates of a rule **X**.

| # | Expression | Where | Role |
|---|---|---|---|
| 1 | Ask row: `kind` in `direction, decision, user_action, result_review, spec_gap`, `options`, `recommend`, `reversible`, `status`, `answeredBy`, `decision`, `conclusion` | `packages/core/ledger/src/model.ts:124-150` (schema), `packages/contracts/src/modules/ledger.ts:124` (`AskKind`), `model.ts:533` (`AskSpec`: a run may open only `direction`, `decision`, `user_action`) | **C** |
| 2 | Open question per task: I2, I3, I5, I10, I11. "Owner (a derived value, not stored)" is `user` when a question is open | `docs/architecture/core-schema.md:45-49` | **C** (invariants) |
| 3 | Workflow `asks`: per status, `of` (actor class or `none`), `need` in `decide, read, work, review, wait, none`, guards, decision spec with option consequences | `packages/contracts/src/workflow.ts:12`, `:55-67` (schema), `:459-469` (`AttentionItem`), `:485` (`attentionOf`) | **C** for the rule, items are **D** |
| 4 | `ledger.attention({taskId \| milestoneId})`: one task, owner view, calls `attentionOf` with `assignees: []` (a placeholder, so `of: assignee` can never match) | `packages/core/ledger/src/index.ts:1635`; text in `packages/contracts/src/attention-text.ts:178-198` | **D**, incomplete |
| 5 | Away and progress report: buckets `submit`, `review`, `decide`, `act` | `packages/core/reports/src/index.ts:477` (submit), `:499-501` (kind to bucket), `packages/core/reports/src/overview.ts:140-149` (`OwnerSection`), `:261-273` (reshapes the same lists for the progress report), `:379-382` (rendering) | **D** (the kind to bucket rule is written once, in `buildOwner`; AI-1 moves it into `ACTION_KINDS`) |
| 6 | Change lists the owner must submit: `ledger.submitRequests`, link from the workspace plugin option `submitLink` | `packages/core/ledger/src/index.ts:1715`, `packages/contracts/src/workspace.ts:43-53`, `packages/contracts/src/modules/dispatcher.ts:167` | **C** (artifact) and **D** (list) |
| 7 | `kim ls --asked` and the `review` label of a running task | `apps/cli/src/main.ts:245-252`, `:349` at `edd3542` (now `listTasks` and `todoOrAsks`, `apps/cli/src/main.ts:203-225`) | **D**, **X** |
| 8 | Chat page card label per ask kind | `apps/server/src/chat-page.ts:248` (`KIND_LABEL`), `:268` at `edd3542` (now `:17-18` and `:252`) | **D**, **X** |
| 9 | Who performs a task: `tasks.assignees` as `ActorRef[]`, `kim task assign` | `docs/architecture/assignee-model.md` section 1.2, `apps/cli/src/main.ts` (`task assign`) | **C** |

Findings:

- **Verified duplication.** The rule "which ask kind belongs to which owner bucket" is written once, in `reports/src/index.ts:499-501` (correction: an earlier draft of this document said it was also in `overview.ts`; `overview.ts` only reshapes the lists it is given). `kim ls --asked` and the chat page count and label asks their own ways, and the workflow `attentionOf` is a separate classification by audience and need.
- **Verified gap.** `attentionOf` has the audience class and the need, but is called for one task, with no assignees, and only the owner reads it. Nothing answers "what does `session:abc` have to do" or "what is overdue".
- **Verified gap.** There is no `dueAt`, no target reference list (the change ref lives in artifact meta; a question's targets are only in its prose), and no completion rule besides "answered".
- **Verified gap.** A submit request is not an ask, so a task with an open question and a change ready for submit shows two unrelated lists with different vocabularies.
- **Inferred (not tested).** `of: assignee`, `of: reviewer` and `need: work` are defined in the workflow schema but have no consumer that lists them for a person, because `attentionOf` receives `assignees: []`.

## 2. Schema (contracts; stored data and derived model)

### 2.1 Stored: five nullable columns on `asks`

| Field | Type and range | Canonical place | Written by |
|---|---|---|---|
| `assignee` | `ActorRef` or null. Null means "resolve from the audience class" | `asks` row | the producer at open time (T1) or the owner or the current actor (T8) |
| `targets` | JSON array of `TargetRef`, 0 to 8 entries | `asks` row | the producer at open time |
| `dueAt` | ISO timestamp or null | `asks` row | the producer at open time; the default comes from the kind row (2.4) |
| `onDue` | `none`, `escalate`, `default`, `cancel`; required when `dueAt` is set, else `none` | `asks` row | with `dueAt` |
| `defaultOption` | an option id of the ask or null; required when `onDue = default` | `asks` row | with `onDue` |

`TargetRef = { type: 'change' | 'report' | 'artifact' | 'ask' | 'task' | 'link', ref: string, label?: string }`. `ref` is the identifier in the owning system (a change number, an artifact id, a task number, a URL); the full URL of a change is **not** stored: it is derived with the existing `submitLink` template (`dispatcher.changeLink`). All columns are nullable, so no backfill is needed and old rows read as "no assignee, no target, no due".

### 2.2 Derived: `ActionItem`

```ts
ActionItem = {
  id: string,                      // `<source>:<key>`: ask:<askId> | change:<ref> | task:<taskId>; the source is `origin.source`, stored nowhere twice
  origin: ...,                     // the row it came from and what a surface needs of it: `{ source:'ask', askId, askKind, ownerKind, ownerId, question, options }` | `{ source:'change', ref, description, registeredAt }`
  title: string,                   // task title, milestone title for a milestone question, else the subject
  kind: ActionKind,                // 2.3
  actors: ActorRef[],              // resolved, never empty (AI1)
  taskId: string | null,
  milestoneId: string | null,
  targets: TargetRef[],            // with `url` filled in where a template exists
  prompt: { key: string, vals: Record<string, string>, text?: string },  // attention-text.ts renders; `text` only for a producer's own wording
  input: { type: 'choice', options: Option[] } | { type: 'value', items: Array<{ path: string, recommend: string | null }> } | { type: 'none' },
  completion: { mode: 'answered' } | { mode: 'observed', fact: Fact } | { mode: 'acked' },
  since: string,
  dueAt: string | null,
  onDue: 'none' | 'escalate' | 'default' | 'cancel',
  overdue: boolean,                // derived: dueAt !== null && now > dueAt
  reversible: boolean,
  priority: number,                // of the task, or the best task of the milestone (as buildOwner does today)
}
Option = { id: string, label?: string, consequence?: {   // consequence is present once the workflow can derive it (AI-2); AI-1 gives `{ id, recommended }` only
   toStatus: string | null, stay: boolean, assignees?: ActorRef[] }, recommended: boolean, reasonKey?: string, own?: boolean }
Fact  = { name: 'change-state', args: { ref: string, equals: 'submitted' } } | { name: 'task-state', args: { taskId: string, in: string[] } }
```

What is built is the `ActionItem` interface in `packages/contracts/src/action-items.ts` (that file is the authority, not this block). The fields above that it does not have yet are `milestoneId` (AI-1 keeps the milestone in `origin.ownerId`), `prompt`, `completion`, `dueAt`, `onDue`, `overdue`, `reversible`, `Fact`, `input.value.items` and option `consequence` (AI-2 to AI-4). `Option` is today's `AttentionDecisionOption` (`workflow.ts:450`). `Fact` is a closed vocabulary like guards (workflow-config.md 1.3): adding a name is a code change, using names is data.

### 2.3 `ACTION_KINDS` (a table in `contracts`)

| kind | Meaning | `input` | `completion` | Source today | `ask.kind` it comes from |
|---|---|---|---|---|---|
| `decide` | choose one option | `choice` | `answered` | ask | `direction`, `decision` |
| `feedback` | write about a list of documents (feedback-requests.md) | `none` | `observed` | feedback request | none |
| `answer` | give values for open items | `value` | `answered` | ask | `spec_gap` (`items`) |
| `review` | check a result and accept or ask for changes | `choice` | `answered` | ask | `result_review` |
| `submit` | hand a deliverable into a shared system | `none` | `observed` (`change-state` is `submitted`) | change artifact | none (derived) |
| `act` | do something outside the system and say it is done | `choice` (`done`, `cannot`) | `answered` | ask | `user_action` |
| `read` | take note of a result that blocks nothing | `none` | `acked` | a stored ask of the new kind `notice`, opened by code when a workflow ask with `need: read` first holds (AI-6) | `notice` |
| `work` | perform a task assigned to an actor that does not start by itself; not when the task has an open question (the question is the item), and for the owner only when the task names the owner and is not running: the ready tasks open to any person that do not name the owner are the list of the actor `person:*`, which the page and `kim todo` give as a number | `none` | `observed` (`task-state` leaves `ready`/`running` for this actor) | task | none (derived) |

Each row also carries: the label key, the sort order inside `todoOf`, the default `dueAt` offset (null for none), and whether `onDue = default` is allowed. `ask.kind` stays the stored discriminator; `actionKindOfAsk(askKind)` is the one mapping and is exhaustive over `AskKind` at compile time (a missing row is a type error); it replaces the places in section 1 that classify asks themselves; a kind this build does not know (a newer row read by an older build) gives no item, as the owner report always left such a row out. The enum `AskKind` gains one value, `notice`, in AI-6.

### 2.4 Actor resolution

`actorsOf(item)` is one pure function. Its audience classes are the workflow classes `owner`, `assignee`, `reviewer` and `any-session`, plus `submit`, which is a resolution class only (it is not a workflow actor class; it exists because a change list has no workflow ask):

1. A stored `asks.assignee` is the single actor.
2. Else the audience class of the workflow ask: `owner` and `user` give `settings.actors.owners` (default `[person:owner]`); `assignee` gives `effectiveAssignees(task, project)` minus autonomous actors; `reviewer` gives the actors R1 of assignee-model.md allows; `any-session` gives `session:*`.
3. Else (a derived `submit` item) the actors of the project's submit role: `settings.actors.submitters` (default the owners).

`todoOf(actor)` keeps an item when `actor` equals a resolved actor, or a resolved class form matches it (`session:*` matches `session:<guid>`). `me` is resolved from the caller: the `user` principal is `person:owner`, a session principal is `session:<guid>` (caller-identity.md).

### 2.5 Invariants

- **AI1** Every open item has at least one resolved actor. A producer that names an actor with no ledger meaning (not a registered kind) is refused at open time.
- **AI2** `dueAt` set implies `onDue` set; `onDue = default` implies `defaultOption` is one of the ask's options and `reversible = true`.
- **AI3** A `submit` or `work` item has no stored row: it exists exactly while its source fact holds. A `read` item is a stored ask (kind `notice`), because an acknowledgement is a fact that must live in the ledger and not in the observation stream; it is outside I1 to I9, as `spec_gap` is (core-schema.md 5.1): it does not block a task's state, and closing its task cancels an open `notice` (T9; new code in AI-6, the existing cancel paths know only `spec_gap`). Two stored places for one item are refused by a test that lists every writer of `asks` and of the derived sources.
- **AI4** A question addressed to an actor (`asks.assignee`) is answered by that actor or by the owner or a coordinator, and by no other caller (`not-your-item`; a declared session is `principal-not-proven`). The rule is `answerRefusal` and it runs inside the transition that writes the answer (`decide.ts` `answer`, and `elicit.answer` for a specification question), in the transaction that reads the question, so a hand-over between a check and the write cannot let the old actor answer; `answerTodo` repeats it early only for a clear refusal. A question addressed to nobody keeps the rule it always had (any caller of the user class, recorded by name): AI4 does not change who may answer those.
- **AI5** I2 stays: at most one open ask per task (spec-gap and milestone asks as today). Several items of one task are allowed only from different sources, for example one open ask and one `submit` item. **Decided for AI-3 (the coordinating session, from the written default; the owner may change it):** an open ask addressed (`assignee`) to a non-owner actor still occupies the task's one open-ask slot, so an owner question on the same task waits for it. I2 stays task-wide; relaxing it to per-actor is a change of I2 and needs its own review.

## 3. Transitions

Item lifecycle. `open` and `overdue` are one state (`overdue` is derived from the clock). "Who" is `code` (ledger or dispatcher), `run` (the session that opened the ask), `actor` (a principal that resolves to an actor of the item), `owner` (`isOwnerActor`).

| Row | From | To | When | Who | Conditions (all decidable in code) | Effect |
|---|---|---|---|---|---|---|
| T1 open ask | none | open | a run ends with a question (V5, V9, V13 escalation, V29 conflict), or a producer opens a question, or code opens a `notice` when a workflow ask with `need: read` first holds | run or code | `AskSpec` valid; I2, I3, I5 hold; AI1, AI2 hold; `dueAt` defaults from the kind row. **Decided for AI-3 (the coordinating session, from the written default; the owner may change it):** which callers may name an `assignee` other than the default. A run may set `targets` and `dueAt` only, and `dueAt` is a strict ISO time in the future with the one action a run may name, `escalate`; a run is refused `assignee`, `defaultOption`, the actions `default` and `cancel`, a past or loose `dueAt`, and the subject `policy:...` (built: `askActionFlaw(…, false, now)` and `runEndAsk`; refusals `ask-assignee-not-allowed`, `ask-default-not-allowed`, `ask-action-not-allowed`, `ask-due-in-past`, `ask-subject-reserved`). The review of AI-3 found that a run could give itself a default answer and have it answered at once; this is the structural close, not a test of one input; the owner, a coordinator and code may set `assignee`; a refused value is `ask-assignee-not-allowed` | `asks` row with the new columns; event `todo.opened` |
| T2 appear derived | none | open | a `change` artifact is registered with `state = submit_ready` and `intent = deliverable`; a task becomes `ready` with a non-autonomous assignee | code | the source fact holds; not excluded by the existing filters of `submitRequests` | none stored; the item shows in the next read |
| T3 answer | open | done | `kim todo answer`, web button, or the existing answer paths | actor or owner | AI4; the option is in `options`, or the value matches `items`, or the answer is words alone (3.1); `rev` check as today | the existing answer event or `answerSpecGap`; the ask becomes `answered` with `answeredBy` the principal |
| T4 observe | open | done | each read | code | `completion.mode = observed` and the fact holds (`change-state`, `task-state`) | a derived item (`submit`, `work`) simply stops existing; an ask is never closed by observation, because an ask stores no fact to observe |
| T5 acknowledge | open | done | `kim todo ack <id>` or the web | actor | kind is `read` | the `notice` ask becomes `answered` with `answer = { acked: true }` and `answeredBy` the principal; no event is read back as state |
| T6 become overdue | open | open, `overdue` | the clock passes `dueAt` | none (derived) | none | shown first within its kind |
| T7 due action | open | done or reassigned | the dispatcher round after `dueAt` | code | `onDue = escalate`: `assignee` becomes the successor of the current actor in the chain `settings.actors.escalation` and `dueAt` becomes `now + (old dueAt - since)`; when the current actor is already the last entry of the chain (or is not in it) the action is `none` and the item stays overdue, so the number of escalations is bounded by the chain position (at most once per chain step) and needs no counter; `default`: AI2 holds, the `defaultOption` is answered with `answeredBy = dispatcher` (a registered system id, caller-identity.md). The ledger event `answer` today accepts only `user` (`EVENT_ACTORS.answer`, `packages/core/ledger/src/model.ts:441`); AI-3 widens it to `dispatcher` for this one case (guard: the ask is `reversible` and carries a `defaultOption`), and AI-4 replaces the user-only check for a non-owner actor by AI4 (the principal resolves to an actor of the item); `cancel`: the ask is cancelled | the changed or answered ask, and one trace record of the action (observation, not state) |
| T8 reassign | open | open | `kim todo assign <id> <actor>` or an owner call | owner or the current actor | target is a valid `ActorRef`; the item is an ask (a derived item has no row to change: change the assignees of the task or the project setting instead) | `asks.assignee` updated; event `todo.reassigned`; same `commandId` rule as `task assign` |
| T9 cancel | open | cancelled | the task is closed, held, reopened or its run is cancelled (the existing cancel paths) | code | as built for the questions that exist today; for a `notice`: the one new path, a task that is closed (`done`) cancels its open `notice` (AI-6). A hold, a reopen or a cancelled run does not | unchanged |

### 3.1 Words alone: the owner's own answer (T3)

Every question except a `notice` takes the owner's own words as a formal answer, with no option (task 2287). The one stored place is `asks.answer`, exactly as typed: `{text}` with no `choice`, `values` or `approve` is an answer in own words, so code tells it from an option by its shape and never reads the prose. Blank words are refused (`answer-empty`). No option is ever guessed from words by code. The words are also the owner's comment in the task thread (as for every answer with words), except for a milestone question, which has no thread.

| `words` (`wordsUseOfAsk`) | Question | Row | State | Who reads the words |
|---|---|---|---|---|
| `review` | a result review | `V14:changes` | `running` → `ready` | the next work run: they are the next step |
| `question` | a question a run asked (with or without options), a policy question | `V14` | `running` → `ready` | the next run: its prompt carries the newest answer to a question of the task whole, read from `asks.answer` and not from the bounded history (this holds for every row of this table that ends in `ready`); a run that asks the same subject again gets them whole (`V9:answered`) |
| `wait` | a wait that ran out, a version-control conflict | `V14:words` | `running` → `waiting` | a judgment run (J3): a new `judgment` wait holds the question, and the words, and is queued in the same transaction. `met` → `ready`, `extend` → wait longer, `hold` → `held` (the wait ends with it, so a later resume goes to `ready`; any other hold leaves the wait open, and the resume queues the words again), `close` → `done` (these two only for such a wait), `escalate` → the same question is asked again, with its options and `fromWait`. J3 is the only judgment that reads them: the comment carries `ref.readBy = wait`, so it does not wake J2, and `ref.waitId` and `ref.askId`, the only link between the wait and the question (never in `on`: an earlier version refuses a field it does not know) |
| `spec` | a specification question | SV5w | the milestone stays `draft` | the drafting run (J4): `ledger.specDrafts` gives them as `ownerWords` until one draft has read them (`spec.drafted` names the question in `readWords`), also after the second question. They fill no item and approve nothing. The answer raises `specRev`, so a draft written before it is refused and the new draft goes through the gate again (a question, a proposal or a split, SV4, SV6, SV3). An edit in between does not lose the words, and milestones with unread words are listed first. An empty reply is refused for this owner; when the attempts are used it is recorded and tried again once a day |

A judgment run that relays an owner's comment (J2 `answer`) to a `wait` question names an option; words alone are refused there (`invalid-choice`), because that run has read them already. A typed reply in Telegram stays a thread comment that J2 reads; a tracker comment stays in the thread and wakes nobody. In the `kim chat` loop an answer to a question with options that names none of them is refused with the command for own words, so a mistyped option is never taken as an answer. The same command id with other words is refused (`not-open`): words that were not recorded are never reported as sent.

Failure rows (fail open, as the account rule asks): an observation that cannot run (the workspace plugin is unreachable) leaves the item open and adds a note `observe-failed` to the item; the manual answer stays available. A due action that cannot run is retried in the next round and counted; it never answers an irreversible ask.

### 3.2 One answer per item (T3 and T5)

`answerTodo` looks at the command id, judges and writes in one transaction, so no other request comes between these steps. Two requests that come together are judged one after the other.

| Request | Item | Result |
|---|---|---|
| the command id, the caller and the answer that closed it (the request sent again) | closed | the first result, unchanged |
| the same command id with another answer | closed | `not-open` with `stands` |
| the same command id from another caller | closed | `not-open` with `stands` |
| another command id, with any answer | closed | `not-open` with `stands` |
| a command id that was used for another item or another command | open | `command-id-used` |

- `stands` is `{ status, answer, by }`: the stored answer and who gave it, or `cancelled`. It is there to be shown. Whether a request was stored, only `ok` says.
- Nothing is written in these cases.
- A decision (`decision:<id>`) is judged for its caller first: a caller who is not the owner gets `not-owner`, whatever its state is.
- Every client shows `not-open` with what stands: the pages (`web/requests.ts`), `kim todo answer`, `kim todo ack` and `kim decision decide`. The words that were typed on a page stay.
- Tests: `packages/core/ledger/test/answer-once.test.ts` (it forces the order of the two requests), `answer-once-db.test.ts` (the same on the database), `resend.test.ts`.

## 4. Moving the existing expressions onto the model

| Existing | Becomes | Removed or changed | Behaviour risk |
|---|---|---|---|
| `asks` rows | same rows plus five nullable columns | nothing removed; `kind` stays | none: nullable |
| `OwnerTurn` buckets (`reports/index.ts:477, 499-501`) | `ownerBuckets(todoOf(owners))`: `submit`, `review`, `decide` (+`answer`), `act`; the bucket is a column of `ACTION_KINDS` | the inline kind to bucket rule (done in AI-1) | equality test against a frozen copy of the old builder (AI-1, done) |
| `ledger.attention` | `todoOf({ taskId })` filtered by actor `owners`; keeps `attentionText` | the `assignees: []` placeholder; the separate milestone branch becomes `source: ask` with `milestoneId` | text snapshot test |
| `ledger.submitRequests` | stays the source function of `submit` items | none | none |
| `kim ls --asked` / `--unasked` and the `review` label (`main.ts:245-252` at `edd3542`) | count of the owner's `ask` items per task from `ledger.todo` (built in AI-2); `review` is the item kind `review` | its own ask query | list tests |
| chat page `KIND_LABEL` (`chat-page.ts:248` at `edd3542`) | label of the kind of act from the `ACTION_KINDS` row (built in AI-2; the page text of `direction` and `decision` is now one label, "Decision") | the map | page test |
| workflow `need` (`workflow.ts:55`) | maps to `ActionKind`: `decide` to `decide`/`answer`, `review` to `review`, `read` to `read`, `work` to `work`; `wait` and `none` give no item | none; the workflow schema is unchanged | definition check unchanged |
| core-schema "Owner (a derived value)" line (`core-schema.md:49`) | one sentence pointing at `todoOf` | the rule text | doc only |
| #2037 (assignee and owner model) | covered by `actorsOf` and `asks.assignee`; remains as the unit that adds `settings.actors` | none | none |
| #2039 (question queue by kind, one at a time) | `todoOf --kind` ordering and the one-open-ask invariant (I2) already there; the "one at a time" display is a surface filter, `--first` | none | none |

No data is migrated. Existing open asks read as `assignee = null` (resolved from the workflow class: the owner), `targets = []`, `dueAt = null`, so every report and screen shows the same rows as before.

## 5. CLI and web

### 5.1 CLI (1:1 with the web, core.md NOD 25)

```
kim todo [--actor <ActorRef>|me|all] [--kind <list>] [--project <id>] [--task <n>] [--overdue] [--first] [--json]
kim todo show <itemId> [--json]
kim todo answer <itemId> (<optionId> | --value <path>=<value>... | --accept-recommended | --text <free text>) [--command-id <id>]
kim todo ack <itemId>
kim todo assign <itemId> <actor>
```

Default actor is `me`. Example for the owner (the names are examples; the kinds and counts come from the data):

```
$ kim todo
person:owner - 5 open, 1 overdue

submit (2)
  change 75737  #2098 "p4-submit: shelf clients"        ready since 12-18 08:10   https://.../submit?change=75737
  change 75741  #2102 "tools: report image"             ready since 12-18 08:42   https://.../submit?change=75741
review (1)
  #2006 result of "report images"  accept? [approve*] [changes]            since 12-18 07:55
decide (1)
  #1998 "V7p for progress results?"  [yes*] [no] [later]   due 12-19 09:00, then default: later
act (1)
  #2077 "log in again at the build site"  [done] [cannot]
```

`kim todo --actor session:7ffa0cb1-...` lists the `work` items assigned to that session and the questions addressed to it. `kim todo --json` prints `ActionItem[]` as in 2.2 and nothing else: a script or the web can use it without parsing text.

### 5.2 Web `#/todo`

- Reads one query, `ledger.todo({actor})`; the header has an actor picker (`me`, the default; everyone; the ready tasks open to any person, with their number) and the "Same in the CLI: `kim todo`" line (web.md 1.1).
- Grouped by kind in the order of the `ACTION_KINDS` rows, overdue first; each row is one line (task tag, prompt, due). A row opens at `#/todo/<itemId>` (shareable, reloadable; web.md 1.2).
- **Answer in place.** A `choice` item shows its options as buttons with the consequence under each (`consequence.toStatus`, `assignees`) and the recommended one marked; one tap calls `ledger.answerTodo`. An irreversible ask (`reversible = false`) needs a second tap. A `value` item shows one field per `item.path` with the recommended value filled and a single "accept recommended" button. A `submit` item shows the change links and no button (completion is observed); an `observe-failed` note shows "I submitted it" as the manual answer. A `read` item has one "seen" button.
- Phone width, light and dark, empty, loading and failed states as web.md section 1. A refresh that changes nothing does not redraw.
- The per-task card on the board and the chat page keep their layout; they render the items of their task from the same query.

## 6. Alternatives and recommendation

| Option | What | For | Against |
|---|---|---|---|
| **A. Extend `asks` + derive the rest + one read model (recommended)** | section 2 | no second store; reuses invariants, answer paths, options, text rendering; step one is read-only; each unit is reviewable alone | `asks` gains five columns; `submit` and `work` items have no row, so "snooze" or "assign" cannot act on them (they act on the source); `read` is a stored `notice` ask |
| B. New `action_items` collection; asks, changes and reads write into it | a normalized list as the one store | one table to query | a second place for facts the ask and the artifact already own (P-77); I2, I3, I5, I10, I11 and every answer path move; two writers per fact; migration of open asks; rework of days |
| C. Add task states (`owner-turn`, `awaiting-submit`) | the state says whose turn | simple to filter | refused by core NOD 6 and I5; `#1684` asks to remove "owner's turn"; one task can need two things at once |
| D. Derive only, add no column | `todoOf` over what exists | zero migration | cannot express a named actor other than by class, targets, due or a default; this is step one of A, not an end state |

Recommendation: A, delivered in the order D first, then the columns. The deciding rule is the account rule "to express more, extend the values and transitions of the source state; a design with a second place for the fact is refused in review".

## 7. Order of work (estimate about 7 working days; unmeasured)

| Unit | Content | Done when | Est. |
|---|---|---|---|
| AI-1 | `contracts`: `ACTION_KINDS`, `TargetRef`, `ActionItem`, `actorsOf`, `actionKindOfAsk`, pure `todoOf` over existing data; the owner report builder uses it (built; `Fact` and the workflow audiences wait for later units) | unit tests; `todoOf(owner)` buckets equal the old `OwnerTurn` on 60 generated fixtures in every source-missing variant | 1.5 d |
| AI-2 | `ledger.todo` query (contract `ActionItem` is now a zod schema, the type is inferred from it); `kim ls --asked` and the chat page labels use it; `submitRequests` and `todo` share one reader of change lists. The report builder already uses `todoOf` (AI-1); moving its collection to `ledger.todo` and the web board's `accept-result` split (`chat-page.ts` board) wait for AI-5 | report, list and page tests unchanged and passing; ledger test of `todo` (built) | 1 d |
| AI-3 | `asks` columns (`assignee`, `targets`, `dueAt`, `onDue`, `defaultOption`), `AskSpec` fields, AI1, AI2, schema version bump, the due sweep T7 in the dispatcher round | invariant tests, fault tests (due action fails, observation fails) | 1.5 d. Built: the five columns, schema version 15 (no rows to rewrite), `AskSpec` fields, `askActionFlaw` (AI1, AI2), `ledger.dueActions` called in the dispatcher round, `answer` by the dispatcher for the default case only. Limits: a `cancel` acts only on a question that holds no task (`spec_gap`, milestone); on a task question it does nothing and the question stays open and overdue (the paths that withdraw a task's question also move the task, and a sweep must not). Reversibility is decided in code (`defaultAnswerable`: a plain `direction` or `decision` choice by a run, default among the options, not a policy or result question) and not by the asker's `reversible` flag alone; the sweep and `decide.ts` both check it. The sweep reads the due questions oldest first, returns `stuck` (due and still open) and the dispatcher warns with the counts, so a stuck question is visible. The `escalate` chain `settings.actors.escalation` is read as it is, and it has no setting to hold it until AI-6, so until then `escalate` does nothing (the rule of T7 for an actor outside the chain). The assignee of a question opened by the owner or a coordinator has no entry point before AI-4 (`kim todo assign`). |
| AI-4 | `ledger.answerTodo`, `kim todo` (list, show, answer, ack, assign), T3, T4, T5, T8 | CLI tests on every transition row | 1 d. Built: `ledger.answerTodo` (T3; a question goes through the answer path it always had, after AI4), `ledger.assignTodo` (T8), `ledger.todo` accepting `me`, `kim todo` with list, show, answer, assign. Built as a stub: `kim todo ack` and the `ack` mode of `answerTodo` exist and refuse every question with `not-a-notice`, because T5 itself needs the `notice` kind of AI-6. The CLI makes the command id from the item (one answer per question, one assignment per item and actor), so a retry writes nothing more; `--command-id` overrides it. Not built, `--project` and `--actor all` (an item carries no project; the picker needs the actor list of AI-6). T4 is not a command: derived items stop existing when their fact holds. |
| AI-5 | web `#/todo` with in-place answer, the 1:1 CLI line; detail in [action-items-web.md](action-items-web.md). AI-5a built: the page model `todo-logic.ts` (state table, groups, controls, requests, second tap) with a row-by-row test, and `ActionItem.reversible` (contract 2.18.0). AI-5b (readers) and AI-5c (route and view) follow | DOM tests; web.md checklist | 1.5 d AI-5b built: the reports owner turn and the board groups read `ledger.todo`. AI-5c built: `#/todo` and `#/todo/<id>` (`todo-view.ts`), the disarm timer, and `accept-result` no longer decides the review rule in the board, the question card and the notifier (the item kind does). |
| AI-6 | `read` ack and `work` sources, the `notice` kind and its cancel when the task is closed (T9), the success path of `kim todo ack` (T5); `settings.actors` (`owners`, `submitters`, `escalation`); #2037 and #2039 closed against this design | the M25 success definition | 1 d Design: [action-items-ai6.md](action-items-ai6.md). AI-6a built: `ProjectSettings.actors` (owners, submitters, escalation; structure and defaults only), items resolve their actors through the project, `ActionItem.projectId`, `kim todo --project` and `--actor all` (owner and coordinator), the `#/todo` actor picker; contract 2.20.0. AI-6b built: ledger schema 16 (`asks.kind` takes `notice`, `asks.noticeKey` with a unique index on `(taskId, noticeKey)`), `NON_BLOCKING_ASK_KINDS` as the one list of kinds that do not block a task, `ledger.openNotice`, the V6 producer with the project setting `noticeOnDone`, `answerTodo` `ack` (T5) and the cancel of an open notice when the task is done (T9); contract 2.21.0. AI-6c built: the `work` source (rows W1 and W2): `todoOf` input `works`, `ActionOrigin` `{ source: 'task', taskId, state }`, item id `work:<taskId>`, drawn by `kim todo` and the page; no schema change, so no restart is needed for this unit beyond the build. |
| AI-7 | one classification of the kinds of question: every reader asks `ACTION_OF_ASK`, `actionKindOfAsk` or `ledger.todo`; the fallback of `kim ls` for a server without `todo` is removed | the sites that tested `result_review`, `accept-result` or `spec_gap` themselves (the board page, `kim submit` wording, the chat loop, the reports) | a source scan fails when a reader outside the contracts and the ledger names those kinds |

Landing follows the repository rules: one review unit per commit, a gate receipt bound to the sha, an independent review, then `origin/main`.

## 8. Open points (defaults taken; the owner may change them)

1. `settings.actors.owners` defaults to `[person:owner]`. A second owner is one value. **One definition of the owner:** who may act as the owner is the code of `isOwnerActor` (the user and a coordinator, caller-identity.md) and nothing else; `owners` only names the actor reference the read model shows for it (`actorOfCaller` maps an owner caller to `owners[0]`). Setting `owners` never gives anyone the right to answer as the owner.
5. **Occupancy boundary (occupancy-v2.md, #2089).** An action item says who must act on a question or a deliverable; occupancy says who holds a resource, a run or a task. This design adds no occupancy state and reads none. A lost external run that needs the owner is one `act` item (a stored question opened by code), and a later `occupancyOf` flag can be one more source of `todoOf`, not a second list.
6. **The dispatcher answers for the owner in one case (T7, `onDue = default`).** It is limited to a question that is due, `reversible`, whose answer equals its `defaultOption` (checked in `decide.ts`, not only in the sweep). The decision is recorded as made in place of the owner: `answeredBy = dispatcher` and `answer.byDefault = true`.
7. **Acting needs a proven principal (direction.md S4).** A declared session (a GUID the caller names without a credential) can read its list (`todo`, `me`) but `answerTodo` and `assignTodo` refuse it with `principal-not-proven`; a session with a credential answers the questions addressed to it.
2. A held task that waits for the owner to resume (`held-by-owner` in the report) is **not** an item in v1. It is the next derived source (`kind: act`, fact `task-state`), added when the report needs it.
3. Snooze (hide an item until a time) is not designed: it would be a stored fact per actor and item. Not needed while `dueAt` and `onDue` exist.
4. The `submit` item's actor comes from the project setting, not from the author of the change list in the version-control system. Mapping an author to an actor is a later change (the actor kind `person` needs a user directory).
5. Notifications ride the existing `notify` events (`question`, `result`); the new events `todo.*` are not forwarded until the channel design (M18) says so.
