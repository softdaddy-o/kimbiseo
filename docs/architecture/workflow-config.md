# Configurable workflow: a state diagram over task status and assignee, and what each status asks of whom

Status: design proposal (owner decision P1 of the README, 2026-12-13). It generalises the assignee model of #1964 and absorbs #1998 (what the owner must do, without fixed message wording). Nothing here is built. Revised after an independent review against the code (decide.ts, model.ts, invariants).

## Executive Summary

- Goal: the task workflow is **data**: statuses, transitions, guards, who may fire each transition, what each status asks of whom. KimBiseo ships a built-in default; an installation changes and extends it without a code change, as a Jira project does.
- Change, in the order the owner gets value: (1) **Attention**: "what the owner must do" is a derived read model computed from status, assignee and properties, and a decision carries normalized properties (kind, options with consequence, recommendation); the fixed result-review question goes away (#1998). (2) A **workflow definition** (schema in section 1) describes statuses, routes, guards, actors and asks; the built-in default is generated from the decision code and checked by an equality test. (3) An installation overrides it by loading a definition like packs and values; an **activation** step validates it and migrates tasks. (4) The ledger gains one stored property, `status`, only when the first non-identity status is needed; until then status ids equal the six state names and nothing is stored twice.
- Honest limit: the definition **narrows and routes**; it does not invent logic. Who may fire, what a decider computes and the invariants stay code (section 7). A definition may add statuses, extra routes between statuses, manual transitions and asks, but every addition is checked against the invariants of its category (section 6.2).
- Scope: `contracts` (definition schema, `attentionOf`), `ledger` (one decider per event reads the active definition; one new stored property later), `packs`/host (loading, activation), reports/web/CLI (render from the derived model). The dispatcher changes by one rule (section 4).
- Cost: 15 to 20 working days in six landings (section 8), after the assignee units (about 3.5 days) land. Landings 1 to 3 change no stored behaviour and deliver #1998.
- Risks: a second copy of the V table (one is canonical, section 2); stranded tasks (section 6.4); wording left in code (section 5.6).

## Non-Obvious Decisions

1. **Authority and categories.** The authority for a task's position is one stored property. Today it is `state` (six values). Each status declares a `category` among the six; invariants (I1 to I14), the dispatcher, reports and the tracker `mapState` read the category. A status is not a seventh state. Until a status other than the six exists, `status` is not stored: the status id is the state name, so there is no second column and no migration. When the first extra status is needed (landing 6), `tasks.status` becomes the authority, `tasks.state` becomes a derived cache of `categoryOf(status)` rebuilt on every write and checked by the repair pass (the pattern of `tasks.executor` in assignee-model.md), and `transitions` rows store both status and category for `from` and `to`. This amends core NOD 28 ("`item.state` is the one source of truth"): the authority becomes `status`, and `state` is its category.
2. **Every event has a decider; the definition routes and permits.** The ledger never reads `TRANSITION_TABLE` at runtime (it is documentation and test data); each event is a code handler. In this design every event keeps exactly one decider, a pure function of `(task, evidence, context)` that returns a target **category** and effects. The definition says: which statuses the event may start from, which status of the returned category the task lands in, and which actor classes may fire it. A definition cannot change what a decider computes. This is the sense in which "code decides, data permits".
3. **Data can narrow what code allows and add routes inside the code's allowed set; it cannot widen the actor rules the code enforces.** Owner-only checks (`isOwnerActor`), the V16 session rule (`mayResume`), V31's live-claimer rule and R1 (reviewer is not the author) are actor classes implemented in code. The class table (section 1.1) is the only place they are defined. A definition may restrict an event to fewer classes, and validation refuses an event/class pair the table does not allow. The generated default therefore equals today's behaviour, and an installation cannot make an event firable by someone the code would refuse.
4. **Guards and effects are a closed vocabulary with typed arguments.** A definition is not a program. Adding a guard or effect name is a code change; using names is configuration.
5. **What a status asks of whom is data on the status; the message is rendered.** Each status lists `asks`; `attentionOf` evaluates them over stored properties. Surfaces render text from properties and translation keys; none stores a sentence and none has its own rule (core NOD 29).
6. **A decision owns its options.** A decision spec lists its own options, each naming the answer route it fires. Options are not "every transition that leaves the status": in the default, result review, run questions, escalation and VCS conflict all sit in `running` and have different answers.
7. **Behaviour-neutral first, configurable last.** The default definition is generated from the branches the decision code can return, and a test proves the engine with it answers every scenario as today. The status column, loader and migration come last, and only when a non-identity status is first wanted.
8. **Per-project workflows are deferred.** One active definition per installation. Per-project selection brings stranding through project moves (V28) and per-project query expansion; it is designed separately when needed.

## 1. Schema of a workflow definition (contracts, versioned data format)

One JSON document, `formatVersion` 1, zod-validated in `contracts`.

```ts
WorkflowDefinition = {
  formatVersion: 1,
  id: string,
  extends?: string,            // a built-in or installed id; no cycles (validated)
  statuses: Status[],
  routes: Route[],
  decisions: DecisionSpec[],
  properties?: PropertySpec[], // installation properties (1.2)
  remove?: { statuses?: string[]; routes?: string[]; asks?: string[] },
  migrate?: Record<string, string>, // removed status id -> status taking its tasks (6.4)
}
```

The active revision number is **not** in the file. The ledger stores `workflow_revisions(id, revision, definition_hash, activated_at, by)` and the active pointer; the file is input only, so the last good revision survives a restart and a changed file.

```ts
Status = {
  id: string,                  // [a-z][a-z0-9-]*
  category: 'backlog'|'ready'|'running'|'waiting'|'held'|'done',
  labelKey: string,            // renders the status text; replaces STATE_LABEL / stateLabel
  initial?: boolean,
  autostart?: boolean,         // category ready only; the dispatcher may start a run here for an autonomous assignee
  asks: Ask[],
}

Ask = {
  id: string,
  when: Guard[],               // over stored properties only
  of: ActorClass | 'none',     // who must act
  need: 'decide'|'read'|'work'|'review'|'wait'|'none',
  decision?: string,           // DecisionSpec id; required iff need = decide, and then `has-open-ask { decision }` is required in `when`
}

Route = {
  id: string,                  // 'V12', 'accept-result', ...
  event: EventName,            // built-in event, or `manual:<name>`
  from: string[] | 'any',      // status ids; 'any' = every status of the categories the decider allows
  to: Target,
  guards: Guard[],             // closed vocabulary, 1.3
  actors: ActorClass[],        // subset of the classes the class table allows for this event
  effects: Effect[],           // closed vocabulary, 1.4; checked against the target category (6.2)
  requires: string[],          // properties the firing must supply, validated by type
  labelKey?: string,           // manual: the button text
}
Target = { status: string }                      // a fixed target
       | { stay: true }                          // stays in whichever status (V21, V22, V24, V25, V28, V31, V32, V26l ...)
       | { category: Category, status?: string } // the decider returns this category; `status` names the landing status when the workflow has several of it
```

### 1.1 Actor classes

Defined once, in code, each with the check that enforces it: `owner` (`isOwnerActor`), `user`, `dispatcher`, `judgment`, `tracker`, `coordinator`, `any-session`, `assignee` and `reviewer` (assignee-model.md rule P and R1). The class table also lists, per event, which classes are valid. `assignee` and `reviewer` need the claim or the run author, which live in sessions and artifacts, not in the ledger transaction (core NOD 24): the dispatcher saga resolves them before the ledger step, and the ledger step fires as `dispatcher` with the resolved principal and its class in the evidence. A definition states `actors: ['assignee']` as the intended class; the engine enforces it by requiring that evidence, and the generator marks which routes are resolved this way.

### 1.2 Properties

Closed built-in list: `assignees`, `ack`, `nextStep.kind`, `blockedBy`, `wait.kind`, `attempt`, `tier`, `project`, `priority`. `result.kind` is a property of the **result artifact**, not the task. `hold.reason` and `hold.decider` stay in the hold evidence (the code keeps the decider only there); guards cannot read them. When `status` lands, `heldFrom` is replaced by `resumeTo` (a status id) so V16 resume and V10/V29 retry return to the previous status. An installation adds `PropertySpec { name, type: enum|string|number|timestamp, values? }`, stored in a `props` map on the task and validated by type.

### 1.3 Guards (closed vocabulary)

`assignee-is`, `assignee-autonomous`, `property-equals`, `property-in`, `has-open-ask`, `has-open-wait`, `result-kind-is`, `ack-is`, `no-live-run`, `blocked-by-open`, `attempt-below-cap`, `after`. Guards that read sessions (`no-live-run`) are resolved by the dispatcher into the evidence, as in 1.1.

### 1.4 Effects (closed vocabulary)

`set-assignees`, `set-next-step { kind }`, `open-ask { decision }`, `close-ask`, `set-property`, `open-wait { kind }`, `close-wait`, `note { key }`, `emit { event }`. Effects that are inline code today (rule X, usage recording, saga steps) stay in the deciders and cannot be added or dropped.

## 2. The V table becomes the built-in default; one canonical source

- **One canonical source.** The decision code (`decide.ts`) is the authority for what each event can do. `workflows/default.json` is **generated** from a static inventory of every branch id a decider can emit, including ids with no row in the table today (`V14:changes`, `run-end:invalid`, `run-end:lost`). `TRANSITION_TABLE` is regenerated from the same inventory, and core-schema.md section 5 is the human rendering of the generated file. A drift test fails when the code inventory, the table and the generated file disagree. This replaces three hand-kept copies.
- **Every event has a decider.** The inventory includes single-target rows with logic (V1 fast lane and tracker origin, V2 spec gate, V17 open-ask and wrong-tracker guards, V18 two forms, V33 untouched), the policy and judgment waits (V7, V11, V11s, V12j, V13j, V13je, V13e, V13f), wake rules (V26, V26c, V26l), set-wait and clear-wait (V34, V35, V35u), V29c and release-unit. Rows with `to: same` become `stay`; `create` is not a route (it is the `initial` status).
- **Equality test (landing 2).** For every scenario in `transitions.test.ts`, the engine driven by the generated default answers as today (state, rule id, evidence). A difference is a defect in the generator or the engine, never a reason to change a scenario.
- **Done is not terminal in the default.** V22, V24, V25, V28, V32, V31r and V26 fire from `done`. The validation rule is therefore "a `done`-category status has no outgoing route that changes category except `reopen`".
- **Guards migrate gradually.** In landing 5 the guards an installation may reasonably tighten (the V2 spec gate, the V1 lane) become named guards with a default reproducing the code; the rest stay inside deciders.

## 3. Deciders (stay code)

A decider is `(task, evidence, context) -> { category, effects, evidence }`. The set is the inventory of section 2: run-end (result, next, wait, ask, fail, invalid, lost, conflict), start-failed, wait release and expiry, answer (approve, changes, keep-waiting, proceed, hold, close, adopt), resume, hold, close, reopen, wake, set-wait, sync-update, set-property events, claim and release unit, import release. Each declares `returns: Category[]`. A route may restrict `to` to a subset of `returns`; naming a category the decider cannot return is refused at load (`decider-target-not-allowed`). A decider that returns a category no route covers refuses the transition, keeps the task where it is and records a `workflow-gap` note, so a task never leaves the diagram.

## 4. Assignees (1964) in the workflow

- `tasks.assignees` is a normal property: guards read it, effects write it (`set-assignees`), `of: assignee` means the actors in that set (assignee-model.md).
- The dispatcher's start rule: a task is a candidate when its status has `autostart: true`, its category is `ready`, and `autonomousOf(task, project)` is a served actor. I14 (exactly one autonomous actor) is unchanged.
- Claim, release and hand over (A2, A5, A5h) are routes with `actors: ['assignee']`; they are dispatcher sagas whose ledger step carries the resolved principal (1.1). A QA stage after the author is two statuses with a `set-assignees` effect on the route between them.
- Reviewer eligibility is R1 of assignee-model.md; a status may set `of: reviewer`.

## 5. What the owner must do is derived (#1998)

### 5.1 The read model

```ts
Attention = { taskId: string, items: AttentionItem[] }   // zero or more, ordered; a held task can have an open wait and an open ask
AttentionItem = {
  audience: ActorClass,
  need: 'decide'|'read'|'work'|'review'|'wait'|'none',
  subject: { kind: 'result'|'question'|'conflict'|'wait'|'hold'|'spec', id: string },
  conclusion: { kind: ResultKind | OutcomeKind },   // normalized; the author's short summary is a separate optional field
  decision?: DecisionView,
  since: timestamp,
}
DecisionView = { id: string, options: Array<{ id: string, route: string, consequence: { toStatus: string, assignees?: string[], nextStepKind?: string }, recommended: boolean, reasonKey?: string }> }
```

`attentionOf(definition, task, context)` is a pure function in `contracts` over the task, its open asks and waits, the last result artifact and the assignees. Milestone-owned asks (`taskId` null: draft, spec gap, I11) are owner decisions outside any task workflow; a sibling `milestoneAttentionOf` returns the same shape, so every owner message has one contract.

### 5.2 Read versus decide

`need: read` is shown under "to read" and the task is not blocked on it. `need: decide` means the task cannot move without a person and requires an open ask carrying the decision properties; validation requires `has-open-ask` in `when` of every decide ask, so a decide ask with no ask row cannot exist.

### 5.3 Decision spec

`DecisionSpec = { id, options: Array<{ id, route, recommend?: 'producer' | RuleName, reasonKeys? }> }`. `route` names the answer route the option fires; the consequence is read from that route's target and effects (rendered, never written). A recommendation is **stored only when a producer set it** (on the ask); a rule-derived one is computed by `attentionOf` and not stored. An ask opened without its decision properties is refused (`ask-properties-missing`). An ask stores the option ids it was opened with; if the definition changes while it is open, the stored ids win, and activation (6.4) refuses to remove an option route that has an open ask.

### 5.4 The result review

The fixed `result_review` question goes. `result.kind` (`done`, `progress`, `blocked`) is a property of the result artifact, written when the run's result is registered. This is a **contract change** to the run result schema and the CLI (`--kind`), and it replaces the `result_review` branching in reports, CLI, web, chat page and notifier. The default keeps today's behaviour: a `done` result with ack `user` leaves the task in `running` with a `need: decide, decision: accept-result` ask (options: approve to `done`, request changes to `ready`, that is V14 approve and V14:changes, which gets a row of its own). The reviewer-run flow (V7r, V7c, `requireReview`) is a separate path and stays. `progress` is the existing `run-end:next` (V7), not a new event. `blocked` is not added to the default; routing a blocked result to a wait or decision is an installation choice using the existing wait and ask routes.

### 5.5 Rendering

One renderer per surface takes `Attention` and a locale and produces text from translation keys and properties; status `labelKey`s replace `stateLabel`/`STATE_LABEL`. The ask type becomes a property (`decision`), replacing the subject-prefix encoding (`vcs-conflict:`, `result-review:`) that `decide.ts` branches on today.

### 5.6 Wording already stored in code (to remove)

Stored English sentences today: the `question` written by V5, the default `nextStep.text` of V7c and V14:changes. They become `nextStep.kind` plus a translation key and are rendered. A test lists the call sites that open asks or write thread notes and fails when one passes a literal sentence (by call site, not by string heuristics).

## 6. Overrides, validation and migration

### 6.1 Where definitions live

Built-in `default`; an installation file `<config dir>/workflows/<id>.json`; packs may ship definitions (packs.md section 1.1 gains `workflows/`). Two packs providing the same id is a load error unless the installation overlay provides it, which wins. One active definition per installation (`defaultWorkflow` setting).

### 6.2 Validation (at load and at `kim workflow check`)

1. Schema, known guard and effect names, valid arguments, known actor classes; `extends` has no cycle; an override of a route may not change its event's decider.
2. Graph: one initial status per entry category; every status reachable; every status outside `done` has an outgoing route an `owner` class may fire; a `done`-category status has no outgoing route that changes category except `reopen`; no stuck ask: every `decide` ask has all its option routes present.
3. Engine contract: every event the engine can send has at least one route whose `actors` contain the class that sends it. Engine-only events with an empty actor list (`hold-expired`, `wake`) are validated as engine-only. `create` is not a route. A `manual:<name>` route gets a generated `EVENT_ACTORS` entry and an `EVIDENCE` schema from its typed `requires`. Event/class pairs outside the class table are refused.
4. **Invariants checked statically per category.** Effects are checked against the target's category: waiting needs exactly one open wait (I4), asks only in running or held (I5, I7), running needs a live run or an open ask (I6). So `open-ask` toward a `done` status is refused at load. Jira-like stages are therefore flavours of backlog, ready, held, or running-with-a-run; `kim workflow check` says so.
5. A code upgrade that adds an event: built-in routes are the floor for any event the installation does not mention, so an upgrade never leaves the engine without a route; check reports the gap as a warning.

### 6.3 Activation (`kim workflow diff|activate`)

`diff` lists statuses, routes and actors added, removed or changed and the number of tasks in each affected status. `activate` runs check, writes a new row in `workflow_revisions`, switches the active pointer and records an event in the event log (threads need a `taskId`, so not a thread). A pack upgrade or removal changes the loaded definition at the next start: the loader compares the hash with the active revision and, when it differs, does not switch; it raises an owner-visible `workflow-changed` notice and keeps the active revision until `activate` runs, so no overlay silently strands tasks.

### 6.4 Removing or recategorising a status; rollback

Refused unless `migrate` maps it. The activation saga moves each task by one `workflow-migrate` event (actor `dispatcher`; evidence `{ from, to, revision }`). A task with a live run or an open ask moves only within the same category. A category change waits, the activation reports the pending count, and **the old revision stays active for those tasks until none is pending** (the active pointer records `pendingFrom`), so no task sits in a status the active definition lacks. Rollback to a revision that lacks a status now occupied is an activation with `migrate` computed from the diff, refused when the older revision has no valid mapping for a status in use. Moving a task to another project does not change its workflow (decision 8).

## 7. What stays code

The event vocabulary and every decider; the guard and effect vocabularies; the actor class table and its checks; the invariants and their end-of-transaction check; sagas (run start, apply, cancel, reclaim); identity and caller binding; the wait engine and wake rules; the tracker sync (it maps tracker states to categories); storage and migrations; the dispatcher mechanics (only the start rule reads the definition). Renderers and translations: wording is a locale change, never a data migration. The six categories are fixed; an installation cannot add one.

## 8. Order of work (15 to 20 working days; the assignee units land first)

1. **Contracts and generator** (2 days): schema, class table, guard and effect types, `attentionOf` types, the branch inventory from the decision code, `workflow:default`, drift test across code, `TRANSITION_TABLE` and the generated file. No behaviour change.
2. **Engine reads the default** (3 days): each decider returns a category and the engine resolves the status through the definition; with identity statuses nothing new is stored; equality test over every scenario.
3. **Attention and decisions** (4 to 5 days): `attentionOf`, decision specs, `result.kind` on the result artifact (run result schema, CLI), ask properties and refusal, `renderAttention` on every surface (reports, CLI, web, chat page, notifier), removal of `result_review` branching and prefix-encoded ask types, stored sentences to keys. This delivers #1998.
4. **Assignee integration** (2 days, after the assignee units): `autostart`, assignee routes and dispatcher-resolved principals, reviewer rules.
5. **Named guards and manual routes** (2 days): the guards that reproduce today's code, `manual:` routes, `requires`, installation properties.
6. **Status column, loader, activation, migration** (4 to 5 days; only when the first non-identity status is wanted): `tasks.status`, `state` as a cache with a repair pass, transitions log with both, `resumeTo`, `workflow_revisions`, the loader (installation and packs), `kim workflow check|diff|activate`, the migration saga, per-category query expansion. About 320 non-test `state` comparisons exist; a lint forbids new direct `state` literals once this starts.

Each landing has a receipt and a fresh independent review. Landings 1 and 2 are behaviour-neutral by test; landing 3 changes the visible owner messages.

## 9. Open points (decided by default unless the owner says otherwise)

1. One workflow per installation (per-project selection deferred, decision 8).
2. The default ships only today's six statuses. A Jira-like "in review" status is documented as an installation example.
