# Configurable workflow: a state diagram over task status and assignee, and what each status asks of whom

Status: design proposal (owner decision P1 of the README, 2026-12-13). It generalises the assignee model of #1964 and absorbs #1998 (what the owner must do, without fixed message wording). Nothing here is built. Where it differs from core-schema.md section 5 (the V table), this document is the target and core-schema.md is the built-in default it is generated from.

## Executive Summary

- Goal: the task workflow is **data**: statuses, transitions, guards, who may fire each transition, what each status asks of whom. KimBiseo ships a built-in default (today's V table). An installation, and optionally a project, changes and extends it without a code change, as Jira projects do.
- Change: (1) a **workflow definition** (schema in section 1) is loaded, validated and versioned like packs and settings values; (2) the ledger's engine checks every transition against the active definition, and the deciders that need real logic (retry back-off, wait release, conflict disposition) stay code and are *named* by transitions; (3) a task's position is its **status** (one stored property), whose **category** (one of the six core states) is read from the definition; (4) "what the owner must do" is a **derived read model** (`attentionOf`) computed from status, assignee and the task's properties, never a stored sentence; (5) the question the owner answers carries properties (kind, decision, options with consequence and recommendation), and the result review is one case of it.
- Scope: `contracts` (definition schema, `attentionOf`), `ledger` (engine reads the definition, one new stored property, a migration), `packs`/`host` (loading and the install-time check), `reports`/web/CLI (render from the derived read model), the built-in default generated from `TRANSITION_TABLE`. The dispatcher changes by one rule (section 4).
- Cost: about 8 working days in five landings (section 8), after the assignee units. Landings 1 and 2 change no behaviour: the default definition reproduces the current table and a test proves it.
- Risks: the engine becoming a second copy of the V table (prevented by generating the default from the table and checking equality in a test); a definition that strands tasks (prevented by install-time validation and the removal migration); wording left in code (prevented by renderers reading only properties and by a lint-like test that rejects a new fixed sentence in `decide.ts`).

## Non-Obvious Decisions

1. **The authority is `status`; `state` is its category.** Today `tasks.state` is one of six values that code, invariants and queries use. Extra statuses (a Jira "in review", "waiting for QA") must not multiply those six. Each status declares a `category` among the six, and `state` becomes a pure function of `status` and the definition (`categoryOf`). The ledger keeps one stored property, `tasks.status`. For the built-in default the status ids equal the state names, so every stored task, query and test is valid unchanged; `state` filters expand to the statuses of that category inside the ledger.
2. **Code decides, data permits.** A transition in the definition says *which* events may move a task from *which* statuses to *which* statuses, for *which* actors, under *which* named guards. Where the target depends on logic (V10 retry or give up, V12 ready or waiting by blockers, V29 retry, wait, ask or re-plan, V14 by the answer), the transition names a **decider** (a registered function) and lists every target it may return; the definition cannot change what a decider computes, only which of its targets are legal and where each leads. A decider that returns a target the definition does not list is a bug and the transition is refused with `decider-target-not-allowed`.
3. **Guards and effects are a closed vocabulary with typed arguments.** A definition is not a program. It uses guard names (`assignee-is`, `property-equals`, `has-open-ask`, `result-kind-is`, `after-time`, `no-live-run`, and so on, section 1.4) and effect names (`set-assignees`, `open-ask`, `set-next-step`, `register-artifact`, `set-property`, `notify`). Adding a name is a code change; using names is configuration. This keeps every definition decidable, testable and safe to load.
4. **What a status asks of whom is data on the status, and the message is rendered.** Each status lists `asks`: for a guard over the task's properties, the audience (an actor class), the need (`decide`, `read`, `work`, `review`, `wait`, `none`) and, for `decide`, the decision it requires. `attentionOf` evaluates these and returns normalized properties. The web, the CLI and the reports render text from those properties with their translations; none of them has its own rule (core NOD 25) and none stores a sentence.
5. **The result review stops being a fixed question.** A result is registered with a normalized **result kind** (`done`, `progress`, `blocked`). The status after a result, and whether the owner must decide or only read, follow from the result kind, the task's acknowledgement property and the definition. The option list of a decision is built from the transitions that leave the status, each option showing the status and assignee it leads to. A recommendation is a property of the decision (`recommended: option id` with a reason code), set by the producer or by a rule and validated.
6. **One definition per installation, selectable per project, versioned.** `workflows/<id>.json` in the installation overlay (and in packs), the project setting `workflow` picks one (default `default`). Every change is a new revision; a task has no pinned revision (it follows its project's active one), so a migration is needed only when a status disappears (section 6).
7. **The first landings are behaviour-neutral.** The default definition is generated from `TRANSITION_TABLE` and `EVENT_ACTORS`, and a test proves that the engine with the default definition answers the existing transition scenarios exactly as the table does. Configuration only becomes possible after that equality is a test.

## 1. Schema of a workflow definition (contracts, versioned data format)

A definition is one JSON document, `formatVersion` 1, validated by a zod schema in `contracts`.

```ts
WorkflowDefinition = {
  formatVersion: 1,
  id: string,                 // 'default', or an installation id
  revision: number,           // raised by every change; written by the loader, never by hand
  extends?: string,           // an id: statuses, transitions and asks are inherited and may be overridden by id or removed with `remove`
  statuses: Status[],
  transitions: Transition[],
  decisions: DecisionSpec[],  // named decisions a status may require of a person (section 5)
  remove?: { statuses?: string[]; transitions?: string[]; asks?: string[] },
  migrate?: Record<string, string>, // removed status id -> status id that takes its tasks (section 6)
}

Status = {
  id: string,                 // [a-z][a-z0-9-]*, unique; the built-in ids are the six state names
  category: 'backlog' | 'ready' | 'running' | 'waiting' | 'held' | 'done',  // fixed vocabulary: invariants and the dispatcher read the category
  labelKey: string,           // translation key; the text is never stored
  initial?: boolean,          // a task is created here (exactly one per category `backlog` or `ready`, the default has both as in V1)
  autostart?: boolean,        // the dispatcher may start a run for a task here, if the assignee is autonomous (section 4); only for category `ready`
  asks: Ask[],                // what this status asks of whom (section 5)
}

Ask = {
  id: string,
  when: Guard[],              // all must hold; over stored properties only
  of: ActorClass,             // who must act: owner | assignee | reviewer | coordinator | judgment | dispatcher | tracker | none
  need: 'decide' | 'read' | 'work' | 'review' | 'wait' | 'none',
  decision?: string,          // id of a DecisionSpec, required when need = decide
}

Transition = {
  id: string,                 // 'V12', 'accept-result', ... unique
  event: EventName,           // a built-in event (the TransitionEvent enum), or `manual:<name>` for a person-fired transition
  from: string[],             // status ids
  to: string[],               // status ids; with `decider`, every target the decider may return
  decider?: string,           // a registered decider (section 3); absent: the single `to` is the target
  guards: Guard[],            // all must hold
  actors: ActorClass[],       // who may fire it; the engine maps a principal to a class (identity rules, caller-identity.md)
  effects: Effect[],          // run in the same transaction, in order
  requires: string[],         // property names the firing must supply (e.g. a reason, a next step, a result kind); validated by type
  labelKey?: string,          // for a manual transition: the button text key
}
```

### 1.1 Actor classes

`owner` (the user or a coordinator, as `isOwnerActor`), `user` (the user only), `assignee` (a principal that is an assignee of the task or acts for one, assignee-model.md rule P), `reviewer` (an actor eligible to claim a review step, assignee-model.md R1), `coordinator`, `dispatcher`, `tracker`, `judgment`, `any-session`. A class is a function of the principal and the task's properties; the table of classes is code, and a definition may only name them. This is what lets "who may fire each transition" be configuration without a definition being able to invent identities.

### 1.2 Properties a transition may require or a guard may read

A closed list of normalized task properties: `assignees`, `result.kind`, `result.artifact`, `ack`, `nextStep.kind`, `blockedBy`, `hold.reason`, `hold.decider`, `wait.kind`, `ask.decision`, `attempt`, `tier`, `project`, `priority`, `tags` (an extension point: free named string properties an installation adds in `properties` of the definition, typed `enum`, `string`, `number` or `timestamp`, with allowed values). An installation property is a column of data, stored in the task's `props` map and validated by the declared type; it is how an extension records a situation in a normalized way instead of in text.

### 1.3 Guards (closed vocabulary)

`assignee-is { actor | class }`, `assignee-autonomous`, `property-equals { name, value }`, `property-in { name, values }`, `has-open-ask { decision? }`, `has-open-wait { kind? }`, `result-kind-is { kinds }`, `ack-is { value }`, `no-live-run`, `blocked-by-open`, `attempt-below-cap`, `after { property }`. Each guard has an argument schema; a definition that names an unknown guard or gives a wrong argument is refused at load.

### 1.4 Effects (closed vocabulary)

`set-assignees { actors | inherit }`, `set-next-step { kind, text? }` (the text is optional; the kind is the property), `open-ask { decision }`, `close-ask`, `register-artifact { kind }`, `set-property { name, value | from }`, `open-wait { kind }`, `close-wait`, `note { key }` (a thread entry by translation key and properties), `emit { event }` (an outbox event for subscribers). Effects that today are inline code in `decide.ts` (rule X, usage recording, saga steps) remain in the deciders; they are not effects a definition can add or drop.

## 2. The current V table becomes the built-in default definition

- **Generation, not copying.** A build step `workflow:default` turns `TRANSITION_TABLE` (id, rule, event, from, to, summary) and `EVENT_ACTORS` into `workflows/default.json`: statuses = the six states (ids equal the names; category = itself); one transition per row, with `actors` from `EVENT_ACTORS`, `decider` = the row's `rule` when the row has more than one `to` or its choice depends on logic, `guards` empty where the guard is inside the decider. The generated file is checked in and a test fails when the table and the file disagree, so the table cannot drift from the default.
- **Equality test (landing 2).** For every scenario in `transitions.test.ts` (one per row id), the engine driven by `workflows/default.json` produces the same state, rule and evidence as the engine today. Any difference is a bug in the generator or the engine, not a reason to change a scenario.
- **Guards migrate gradually.** Today the guards of a row are code inside `decide.ts` (for example the V2 gate, V1's fast lane rule). In landing 3 the ones that an installation may reasonably tighten or relax become named guards with a default value that reproduces the code (for example `spec-complete` on the V2 transition); the rest stay inside deciders. The definition never loosens an invariant: invariants (I1 to I14) are checked by the engine after every transition whatever the definition says.
- **Rows that become manual transitions.** Today's owner commands that are not driven by a run or a signal (`promote`, `demote`, `hold`, `resume`, `close`, `reopen`, `set-wait`, `clear-wait`, `set-wake`) keep their events; an installation may restrict their `from`, `actors` and `requires`, or add `manual:<name>` transitions with a `labelKey` (a Jira button), whose effects come from the closed vocabulary.

## 3. Deciders (stay code)

A decider is a pure function `(task, evidence, context) -> { to: statusId, effects, evidence }` registered by name. The built-in set is exactly today's decision code: `run-end-result` (V5, V6, V7r, V7c), `run-end-fail` (V10, V11, retry back-off and cap), `run-end-wait`, `run-end-ask`, `run-end-conflict` (V29, disposition), `wait-release` (V12, rule X), `wait-expire` (V13), `answer` (V14, V30 by option), `resume` (V16), `claim-unit`. A decider declares the set of statuses it can return **in terms of categories** (`returns: ['ready','waiting']`); the definition maps each category to the concrete status of that workflow (so a workflow with an extra ready-like status, "triaged", can say where a retry lands). If the definition maps a category to several statuses, it must name which by a guard or fail validation.

## 4. Assignees (1964) in the workflow

- The assignee property is `tasks.assignees` (assignee-model.md). It is a normal property: guards read it (`assignee-is`, `assignee-autonomous`), effects write it (`set-assignees`), and `of: assignee` in an `Ask` means the actors in that set.
- The dispatcher's start rule becomes: a task is a candidate when its status has `autostart: true`, its category is `ready`, and `autonomousOf(task, project)` is a served actor. The old comparison on the executor is gone; the rule "exactly one autonomous actor" is invariant I14 and does not change.
- A person's work is the same workflow: claim, submit, release, hand over are the events of assignee-model.md (A2, A5, A5h), now rows of the definition with `actors: ['assignee']`. A different organisation of the same people (a QA assignee after the author) is two statuses and a `set-assignees` effect on the transition between them, not code.
- `reviewer` classes use R1 of assignee-model.md; a definition may require a different reviewer set by status (`of: reviewer` in the review status).

## 5. What the owner must do is derived (the case of #1998)

### 5.1 The derived read model

```ts
Attention = {
  taskId: string,
  audience: ActorClass,        // who must act now
  need: 'decide' | 'read' | 'work' | 'review' | 'wait' | 'none',
  decision?: DecisionView,     // present iff need = decide
  subject: { kind: 'result' | 'question' | 'conflict' | 'wait' | 'hold' | ..., id: string },
  conclusion: { kind: ResultKind | OutcomeKind, summary?: string },  // normalized kind; summary is a short author text, optional
  since: timestamp,
}
DecisionView = {
  id: string,                  // DecisionSpec id
  options: Array<{ id: string; transition: string; consequence: { toStatus: string; assignees?: string[]; nextStep?: string }; recommended: boolean; reasonKey?: string }>,
}
```

`attentionOf(definition, task, context)` is a pure function in `contracts`: find the task's status, evaluate its `asks` in order, return the first whose guards hold. `context` is the task's open ask, open wait, last result artifact, `nextStep`, hold and assignee (all stored properties). Nothing in it is text. An empty result means `need: none`.

### 5.2 Read-only versus decide

`need: read` means the person should look and nothing blocks (a `progress` result with ack `auto`, a finished conflict note); the task is not waiting on them, so it carries no open ask and the report lists it under "to read". `need: decide` means the task cannot move without the person: it has an open ask (the existing `asks` collection, kept), and the ask carries the properties below. This is the distinction the owner asked for: whether it is enough to read the report or a decision is required.

### 5.3 The decision and its options are properties

`DecisionSpec = { id, optionsFrom: 'transitions' | { options: string[] }, recommend?: 'producer' | RuleName, reasonKeys?: string[] }`. For a decision the options are the transitions that leave the status for the `answer` event (or manual transitions the decision names); each option's `consequence` is read from that transition's target status and effects (what status the task goes to, whether the assignee changes, what next step is set), so the text "if you accept, the task is done; if you ask for changes, it goes back to ready for the same worker" is rendered from the transition, not written by anyone. The recommended option is a property (`recommended` and a `reasonKey`) set by the producer of the result or ask (a run, a judgment, a rule) and validated: it must name one of the options. The ledger refuses an ask opened without its decision properties (`ask-properties-missing`), which is how a producer cannot fall back to a free sentence.

### 5.4 The result review

The fixed `result_review` question is removed. A result registration carries `result.kind` (`done`, `progress`, `blocked`) and an optional `summary` (author text, shown as the conclusion). The default definition's result transitions are, in terms of the existing rules (the guards are the same conditions V5, V6, V7r, V7c test today, now readable as guards): `done` with ack `auto` goes to `done`; `done` with ack `user` goes to a status of category `running` whose ask is `need: decide, decision: accept-result` (options: accept to `done`, request changes to `ready` with a `work` next step for the same assignee); `progress` goes to `ready` with the next step stored, and the owner sees it under `read` if ack is `user`; `blocked` goes to `waiting` or opens `decide: unblock` depending on whether a wait kind is known. The word "accept" is a translation of the option id `accept`, and the conclusion line is `conclusion.kind` plus the summary. The earlier plan to unify every message to the owner into one contract is this: `Attention` is that contract, and the producers fill properties.

### 5.5 Rendering

One function per surface (`renderAttention` for board, CLI, report, web, and one for thread entries) takes `Attention` and a locale and produces text from translation keys and the properties. Producers never write the owner's sentence. A test fails when `decide.ts`, `dispatcher` or `sessions` build a user-facing sentence outside a renderer (a check of string literals that contain a space in the files that open asks or write thread notes, with an allow list that starts as today's strings and only shrinks).

## 6. Overrides, validation and migration

- **Where definitions live.** Built-in: `workflows/default.json` (generated). Installation: `<config dir>/workflows/<id>.json`. Packs may ship definitions the same way they ship values (packs.md). Selection: `ProjectSettings.workflow`; the installation's `defaultWorkflow` setting picks the default for projects that name none.
- **Loading and validation (`kim workflow check <file>`, and at every start and every change).**
  1. Schema: the document matches the zod schema; every guard and effect is a known name with valid arguments; every actor class is known.
  2. Graph: exactly one initial status per entry category; every status is reachable from an initial one; every status outside the category `done` has at least one outgoing transition an `owner` may fire (no stuck status); every `to` and `from` names an existing status; a category-`done` status has no outgoing transition except `reopen`.
  3. Engine contract: every built-in event the engine sends (the `TransitionEvent` enum) has at least one transition, with `actors` that include the class that sends it (`dispatcher`, `tracker`, `judgment`); every decider's `returns` categories are mapped to a status; invariants that depend on categories (I1 to I14) hold for the definition (for example a `waiting` category status must be reachable only by transitions that open a wait).
  4. Safety diff (`kim workflow diff`): lists statuses, transitions and actors added, removed or changed relative to the active revision, and counts the tasks in each removed or recategorised status.
- **Activation.** `kim workflow activate <id>` validates, shows the diff, and writes a new revision only when the check passes. The engine uses the previous revision until then, so a broken file never becomes active (fail-open to the last good revision, never to no workflow). Activation is an owner action and is recorded in the thread of the project and in the event log.
- **Removing or recategorising a status.** Refused unless `migrate` maps the removed id to a status whose category is allowed for each task's situation (the target must be reachable by the same transitions); the activation runs one saga: for every task in a removed status, one `workflow-migrate` transition (a new event, actor `dispatcher`, evidence `{ from, to, revision }`) moves it and writes a note by translation key; tasks with a live run or an open ask are moved only to a status of the same category, and a change of category waits until the run or ask ends (the activation reports the count still pending and completes on the next rounds). Rollback is activating the previous revision, whose statuses still exist (removed statuses cannot be removed from the revision history, so the rollback target is always valid).
- **Adding.** Adding statuses, transitions, manual transitions, decisions, asks and installation properties needs no migration. A new status has no tasks.

## 7. What stays code

- The event vocabulary, the guard and effect vocabularies, the actor classes (a function of principal and task), the deciders and their `returns`, the invariants (I1 to I14) and their end-of-transaction check, the saga steps (run start, apply, cancel, reclaim), identity and caller binding, the wait engine and wake rules, the tracker sync, storage and migrations, and the dispatcher's mechanics (only its start rule reads the definition).
- Renderers and translations: a renderer reads properties; wording is a translation, so changing a sentence is a locale change and never a data migration.
- The six categories: the dispatcher, the reports and the invariants read categories. An installation cannot add a category.

## 8. Order of work

1. **Contracts** (1 day): `WorkflowDefinition` schema, actor classes, guard and effect vocabularies, `attentionOf` and `Attention` types, the `workflow:default` generator and its drift test. No behaviour change.
2. **Engine reads the definition, default only** (2 days): the ledger loads `default`, checks every transition against it, stores `status` next to the migration that fills it from `state` (one schema bump; the default's status ids equal state names), `state` expansion in queries; the equality test over every V scenario.
3. **Guards and manual transitions** (1.5 days): the named guards that reproduce today's code, `manual:` transitions, `requires` validation, installation properties, the loader for `workflows/*.json`, `kim workflow check|diff|activate`, the removal migration saga.
4. **Attention and the owner message** (2 days): `attentionOf` with the default `asks`, `result.kind` on result registration (the run result schema gains it, the CLI `kim submit` gains `--kind`), the decision properties and the ledger refusal of an ask without them, `renderAttention`, the web, CLI and report surfaces switched to render from `Attention`, the fixed result-review wording removed, and the sentence lint.
5. **Assignee integration and the dispatcher rule** (1.5 days): `autostart`, `of: assignee`, the assignee-model transitions as definition rows, reviewer rules by status.

Each landing has a receipt and a fresh independent review. Landings 1 and 2 are behaviour-neutral by test; 3 to 5 are visible.

## 9. Open points (decided by default unless the owner says otherwise)

1. **Per-project workflows.** Included (section 6): one definition per installation is the default, a project may select another. If the owner wants only one workflow per installation, the `workflow` project setting is dropped and nothing else changes.
2. **The first extra statuses to ship in the default.** None. The default is today's six. A Jira-like "in review" status is an installation example in the docs, not a default.
