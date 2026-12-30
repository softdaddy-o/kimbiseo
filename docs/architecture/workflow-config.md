# Configurable workflow: a state diagram over task status and assignee, and what each status asks of whom

Status: design proposal (owner decision P1 of the README, 2026-12-13). It generalises the assignee model of #1964 and absorbs #1998 (what the owner must do, without fixed message wording). Nothing here is built. Revised after an independent review against the code (decide.ts, model.ts, invariants).

## Executive Summary

- Goal: the task workflow is **data**: statuses, transitions, guards, who may fire each transition, what each status asks of whom. KimBiseo ships a built-in default; an installation changes and extends it without a code change, as a Jira project does.
- Change, in the order the owner gets value: (1) **Attention**: "what the owner must do" is a derived read model computed from status, assignee and properties, and a decision carries normalized properties (kind, options with consequence, recommendation); the fixed result-review question goes away (#1998). (2) A **workflow definition** (schema in section 1) describes statuses, routes, guards, actors and asks; the built-in default is generated from the decision code and checked by an equality test. (3) An installation overrides it by loading a definition like packs and values; an **activation** step validates it and migrates tasks. (4) The ledger gains `status` only when the first non-identity status is needed; until then status ids equal the six state names and nothing is stored twice. Stored changes overall: the ask `decision` property and option ids, `result.kind` on result artifacts (landing 3); installation `props` (landing 6, with the loader); `status`, `workflow_revisions` (landing 6).
- Honest limit: the definition **narrows and routes**; it does not invent logic. Who may fire, what a decider computes and the invariants stay code (section 7). A definition may add statuses, extra routes between statuses, manual transitions and asks, but every addition is checked against the invariants of its category (section 6.2).
- Scope: `contracts` (definition schema, `attentionOf`), `ledger` (one decider per event reads the active definition; one new stored property later), `packs`/host (loading, activation), reports/web/CLI (render from the derived model). The dispatcher changes by one rule (section 4).
- Cost: 15 to 20 working days in six landings (section 8), after the assignee units (about 3.5 days) land. Landings 1 and 2 change no stored data; landing 3 adds the ask and result properties and delivers #1998.
- Risks: a second copy of the V table (one is canonical, section 2); stranded tasks (section 6.4); wording left in code (section 5.6).

## Non-Obvious Decisions

1. **Authority and categories.** The authority for a task's position is one stored property. Today it is `state` (six values). Each status declares a `category` among the six; invariants (I1 to I14), the dispatcher, reports and the tracker `mapState` read the category. A status is not a seventh state. Until a status other than the six exists, `status` is not stored: the status id is the state name, so there is no second column and no migration. When the first extra status is needed (landing 6), `tasks.status` becomes the authority, `tasks.state` becomes a derived cache of `categoryOf(status)` rebuilt on every write and checked by the repair pass (the pattern of `tasks.executor` in assignee-model.md: on disagreement the cache wins, since it means an older server wrote it; repair maps a category with no matching status to that category's default status, and `transitions` rows written before the change are read as status = state), and `transitions` rows store both status and category for `from` and `to`. This amends core NOD 28 ("`item.state` is the one source of truth"): the authority becomes `status`, and `state` is its category.
2. **Every event has a decider; the definition routes and permits.** The ledger never reads `TRANSITION_TABLE` at runtime (it is documentation and test data); each event is a code handler. In this design every event keeps exactly one decider, a function of `(task, evidence, context)` (the context gives read access to the transaction: history, other tasks, project settings, artifacts) that returns a target **category** and effects. The definition says: which statuses the event may start from, which status of the returned category the task lands in, and which actor classes may fire it. A definition cannot change what a decider computes. This is the sense in which "code decides, data permits".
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

The active revision number is **not** in the file. The ledger stores `workflow_revisions(id, revision, definition_json, definition_hash, activated_at, by)` where `definition_json` is the fully resolved definition (`extends` and the built-in floor flattened in), and the active pointer; the file is input only, so the active revision is rebuilt from the ledger, never from a file or pack that may have changed.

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
  branch: string,              // the decider branch this route serves (`V29t`, `V14:approve`); unique per (event, from-status)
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
       | { categories: Category[] }              // the decider picks among them (V9: running or ready); the landing status is the default status of the chosen category
       | { category: Category, status?: string } // the decider returns this category; `status` names the landing status when the workflow has several of it
```

### 1.1 Actor classes

Defined in code, each with the check that enforces it. Today the code has four event classes (`user`, `dispatcher`, `judgment`, `tracker`, `model.ts`); owner, coordinator and decider-session are inline checks in `decide.ts` and some depend on state (V26 from `held` uses `mayResume`; V17 with an open ask allows the user or the origin tracker; V18 requires the origin tracker; `claim-unit` checks `requestedBy`). Landing 1 turns each inline check into a named class or a named guard, so the generated default can equal today's behaviour. The classes: `owner` (`isOwnerActor`), `user`, `dispatcher`, `judgment`, `tracker`, `coordinator`, `any-session`, `assignee` and `reviewer` (assignee-model.md rule P and R1). The class table also lists, per event, which classes are valid. From landing 4, `assignee` and `reviewer` are resolved by the dispatcher saga before the ledger step (until then no caller is granted them and `checkWorkflow` refuses a route that lists them; the ledger step fires as `dispatcher` with the resolved principal and class in the evidence), except where the ledger can already read the fact in its own transaction (the live claimer from the V4 `claimedBy` evidence, the run author from the artifact's `runId`). A definition states `actors: ['assignee']` as the intended class; the engine enforces it by requiring that evidence, and the generator marks which routes are resolved this way.

### 1.2 Properties

Closed built-in list: `assignees`, `ack`, `nextStep.kind`, `blockedBy`, `wait.kind`, `attempt`, `tier`, `project`, `priority`. `result.kind` is a property of the **result artifact**, not the task. `hold.reason` and `hold.decider` stay in the hold evidence (the code keeps the decider only there); guards cannot read them. `heldFrom` is only displayed today and `resumeHeld` picks the target from the open wait or ask, else rule X. When `status` lands (landing 6) the same decider returns a category and the route maps it to a status; `heldFrom` becomes a status id used only on resume routes that omit `Target.status`, to choose among several statuses of the returned category; a route that names `Target.status` ignores it. This is not a second source of the landing status: the route decides, `heldFrom` is a hint recorded for display and for that choice. An installation adds `PropertySpec { name, type: enum|string|number|timestamp, values? }`, stored in a `props` map on the task and validated by type.

### 1.3 Guards (closed vocabulary)

`assignee-is`, `assignee-autonomous`, `property-equals`, `property-in`, `has-open-ask`, `has-open-wait`, `no-open-ask`, `no-open-wait`, `result-kind-is`, `ack-is`, `no-live-run`, `blocked-by-open`, `attempt-below-cap`, `after`. Guards that read sessions (`no-live-run`) are resolved by the dispatcher into the evidence, as in 1.1.

### 1.4 Effects (closed vocabulary)

`set-assignees`, `set-next-step { kind }`, `open-ask { decision }`, `close-ask`, `set-property`, `open-wait { kind }`, `close-wait`, `note { key }`, `emit { event }`. Effects that are inline code today (rule X, usage recording, saga steps) stay in the deciders and cannot be added or dropped.

## 2. The V table becomes the built-in default; one canonical source

- **Deciders declare their branches.** Some branch ids are built at run time (`${rule}:${task.state}` in `enterWait`, `${branch}:blocked` in `readyOrBlocked`). Landing 1 includes a refactor in which each decider declares its branch ids and `returns` as data next to the code, and the generator reads that declaration; otherwise the inventory would be a third hand-kept copy.
- **One canonical source.** The decision code (`decide.ts`) is the authority for what each event can do. `workflows/default.json` is **generated** from a static inventory of every branch id a decider can emit, including ids with no row in the table today (`V14:changes`, `run-end:invalid`, `run-end:lost`). `TRANSITION_TABLE` is regenerated from the same inventory, and core-schema.md section 5 is the human rendering of the generated file. A drift test fails when the code inventory, the table and the generated file disagree. This replaces three hand-kept copies.
- **Every event has a decider.** The inventory includes single-target rows with logic (V1 fast lane and tracker origin, V2 spec gate, V17 open-ask and wrong-tracker guards, V18 two forms, V33 untouched), the policy and judgment waits (V7, V11, V11s, V12j, V13j, V13je, V13e, V13f), wake rules (V26, V26c, V26l), set-wait and clear-wait (V34, V35, V35u), V29c and release-unit. Rows with `to: same` become `stay`; `create` is not a route (it is the `initial` status).
- **State writers outside `decide`.** The import paths and `createTask` (`req.state`) write `state` directly; in landing 6 they also write `status`, and landing 2 audits them so none bypasses the engine.
- **Equality test (landing 2).** For every scenario in `transitions.test.ts`, the engine driven by the generated default answers as today (state, rule id, evidence). A difference is a defect in the generator or the engine, never a reason to change a scenario.
- **Done is not terminal in the default.** V22, V24, V25, V28, V32, V31r and V26 fire from `done`. The validation rule is therefore "a `done`-category status has no outgoing route that changes category except `reopen` and the wake of a done task (V26 `set-wake`, which reopens it into `waiting`); both are named exceptions in the validation".
- **Guards migrate gradually.** In landing 5 the guards an installation may reasonably tighten (the V2 spec gate, the V1 lane) become named guards with a default reproducing the code; the rest stay inside deciders.

## 3. Deciders (stay code)

A decider is `(task, evidence, context) -> { category, effects, evidence }`. The set is the inventory of section 2: run-end (result, next, wait, ask, fail, invalid, lost, conflict), start-failed, wait release and expiry, answer (approve, changes, keep-waiting, proceed, hold, close, adopt), resume, hold, close, reopen, wake, set-wait, sync-update, set-property events, claim and release unit, import release. Each declares `returns: Category[]`. A route may restrict `to` to a subset of `returns`; naming a category the decider cannot return is refused at load (`decider-target-not-allowed`). Load-time validation (implemented in landing 1 as `checkWorkflow`) must prove coverage, not discover gaps at run time: for every (event, from-status, category the decider can return) there is exactly one route (uniqueness removes ambiguity; "category" here means the decider's branch, since several branches of one event can return the same category), at least for events sent by the engine or the dispatcher (run-end, wait-met, wait-expired, start-failed). Routes of those events carry **no guards** (a guard could only refuse, which is the gap the proof rules out), or, where a guard is wanted, the guards on one (event, from-status, category) triple must be declared exhaustive, and validation checks that only for guards over closed values (enum properties, `ack-is`, `has-open-*`, `no-open-*`); all other guards (`assignee-is`, `assignee-autonomous`, `result-kind-is`, `no-live-run`, `blocked-by-open`, `attempt-below-cap`, `after`, and any over string, number or timestamp properties) are refused on such routes. Because rule X turns a `ready` result into `waiting` when predecessors are open, a route may not narrow `to` below the categories the decider can return for engine-sent events; narrowing is allowed only for owner-fired events. A refusal at run time (`workflow-gap`) is therefore a defect that check should have caught, and it is surfaced as an owner notice, never retried silently.

## 4. Assignees (1964) in the workflow

- `tasks.assignees` is a normal property: guards read it, effects write it (`set-assignees`), `of: assignee` means the actors in that set (assignee-model.md).
- The dispatcher's start rule: a task is a candidate when its status has `autostart: true`, its category is `ready`, and `autonomousOf(task, project)` is a served actor. I14 is unchanged: an assignee set that contains an autonomous actor contains only that entry, and the class form is not allowed on the autonomous kind.
- Claim, release and hand over (A2, A5, A5h) run over the existing events (V4 run-start, V7 run-end:next) and also allow non-assignees as assignee-model.md defines (the owner for A5 `--to`, A5h and X8 force-release; A2 review claims; A2d is the dispatcher's own start). Their `actors` are therefore `['assignee', 'owner', 'coordinator']` or `['dispatcher']` as the assignee design states, never `['assignee']` alone; the ledger step carries the resolved principal (1.1). A QA stage after the author is two statuses with a `set-assignees` effect on the route between them.
- Reviewer eligibility is R1 of assignee-model.md; a status may set `of: reviewer`.

## 5. What the owner must do is derived (#1998)

### 5.1 The read model

```ts
Attention = { taskId: string, items: AttentionItem[] }   // at most one ordinary decide item (I2: one open ask; I3: never a wait and an ask together), at most one spec-gap decide item (I10; spec-gap asks are counted apart and can coexist with a wait or an ordinary ask), plus read or work items, ordered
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

`attentionOf(definition, task, context)` is a pure function in `contracts` over the task, its open asks and waits, the last result artifact and the assignees. Spec-gap asks can belong to a task (I10) and be open in `backlog` or `ready`; `attentionOf` covers them and the "asks only in running or held" rule exempts them. Milestone-owned asks (`taskId` null: draft, I11) are owner decisions outside any task workflow; a sibling `milestoneAttentionOf` returns the same shape, so every owner message has one contract.

### 5.2 Read versus decide

`need: read` is shown under "to read" and the task is not blocked on it. `need: decide` means the task cannot move without a person and requires an open ask carrying the decision properties; validation requires `has-open-ask` in `when` of every decide ask, so a decide ask with no ask row cannot exist.

### 5.3 Decision spec

`DecisionSpec = { id, options: Array<{ id, route, recommend?: 'producer' | RuleName, reasonKeys? }> }`. `route` names the answer route the option fires; the consequence is read from that route's target and effects (rendered, never written). A recommendation is **stored only when a producer set it** (on the ask); a rule-derived one is computed by `attentionOf` and not stored. An ask opened without its decision properties is refused (`ask-properties-missing`). An ask stores the option ids it was opened with; if the definition changes while it is open, the stored ids win, and activation (6.4) refuses to remove an option route that has an open ask.

### 5.4 The result review

The fixed `result_review` question goes. `result.kind` (`done`, `progress`, `blocked`) is a property of the result artifact, written when the run's result is registered. This is a **contract change** to the run result schema and the CLI (`--kind`), and it replaces the `result_review` branching in reports, CLI, web, chat page and notifier. The default keeps today's behaviour: a `done` result with ack `user` leaves the task in `running` with a `need: decide, decision: accept-result` ask (options: approve to `done`, request changes to `ready`, that is V14 approve and V14:changes, which gets a row of its own). The reviewer-run flow (V7r, V7c, `requireReview`) is a separate path and stays. A `progress` result takes the default route V7p (#1998): `run-end:result` with `result.kind = progress` on a work step ends in `ready` with the result summary as the next step and no question, for any `ack` and with or without `requireReview` (a progress result is not a deliverable, so nobody is asked to accept it; accepting one would close an unfinished task). A `blocked` result always takes V5 (whatever `ack` and `requireReview` say, so it is never finished by V6 and never sent to review): the question carries the kind as its conclusion and has no recommendation. A `done` result with ack `user` keeps V5 with the recommendation `approve`. The next step of V7p is the result summary (`--summary`, else the first line of the result); the full text stays on the run. `blocked` is not added to the default; routing a blocked result to a wait or decision is not expressible by routes (the run-end deciders choose wait or ask from what the run outputs, not from `result.kind`); if wanted it is a new decider branch, a code change.

**Who states the kind, and what a missing one means.** The kind is a statement of the worker. Code never fills in `done` for a worker that said nothing: a missing statement is the fourth value, `unstated`.

| Source of the result | Stored kind |
|---|---|
| `kim submit --kind done\|progress\|blocked` | the given kind |
| `kim submit --result` without `--kind` | refused by the command before anything is attached or stored; the message shows the command to repeat once per kind (a review with `--verdict` needs no kind) |
| `dispatcher.submit` without `resultKind` (an older client) | `unstated` |
| own run, last line `KIM-OUTCOME: done` | `done` |
| own run, last line `KIM-OUTCOME: not-done`, or no such line although the prompt asks for it | no result (`fail`, `invalid`) |
| own run that says it lacks a tool its profile has | `blocked` |
| own run whose prompt does not ask for the line | `unstated` |

| Kind of a work result | Task | Question | Recommendation |
|---|---|---|---|
| `done`, `ack=auto` | `done` (V6), or a review step (V7r) | none | none |
| `done`, `ack=user` | `running` (V5), or a review step (V7r) | `accept-result` | `approve` |
| `progress` | `ready` (V7p) | none | none |
| `blocked` | `running` (V5), any `ack` and `requireReview` | `accept-result` | none |
| `unstated` | `running` (V5), any `ack` and `requireReview` | `accept-result` | none |

So only a stated `done` can close a task without a person or be recommended for acceptance. An approved review counts as `done`: only a `done` result reaches a review step. Questions and artifacts stored before this rule keep the kind they were stored with: an old `done` may be an omitted kind, and nothing in the store tells the two apart.

### 5.5 Rendering

One renderer per surface takes `Attention` and a locale and produces text from translation keys and properties; status `labelKey`s replace `stateLabel`/`STATE_LABEL`. The ask type becomes a property (`decision`), replacing `ask.kind === 'result_review'` and the `vcs-conflict:` subject prefix that `decide.ts` branches on today. `subject` keeps its role as a key (V9 earlier-answer lookup, V29a prefix count). Open `result_review` asks already stored are migrated by one ledger migration that sets their `decision` to `accept-result`.

### 5.6 Wording already stored in code (to remove)

Stored English sentences today: the `question` written by V5, the escalation question, the V9 policy question and V9:answered next step, the judgment wait question and label, the V29r and V30 texts and V29 notes, `Woken on schedule`, the VCS-holder wait label, the V14:proceed thread text, `buildConflictQuestion`, and the default `nextStep.text` of V7c and V14:changes. As built (landing 3): one function per kind of stored wording writes them (`questionText`, `stepText`), the sentence is stored in English, and a test fails when a ledger source passes a literal sentence to a writer (by the argument positions of the writers, see the test). Storing a key and rendering it at read time is not built: a surface with a locale would need the key, which the rows do not keep yet; the open point is whether thread rows and `nextStep` gain a `key` and `vals` beside `text`.

## 6. Overrides, validation and migration

### 6.1 Where definitions live

Built-in `default`; an installation file `<config dir>/workflows/<id>.json`; packs may ship definitions (packs.md section 1.1 gains `workflows/`). For workflows, two packs providing the same id is a load error (a workflow is one document and a silent shadow would hide a stranding risk); this deliberately differs from packs.md section 1.3, where the later layer wins with a `shadowed` event; the installation overlay always wins. One active definition per installation (`defaultWorkflow` setting).

### 6.2 Validation (at load and at `kim workflow check`)

1. Schema, known guard and effect names, valid arguments, known actor classes; `extends` has no cycle; an override of a route may not change its event's decider.
2. Graph: one initial status per entry category (backlog, ready and held, since import creates held tasks); every status reachable; every status outside `done` has an outgoing route an `owner` class may fire; a `done`-category status has no outgoing route that changes category except `reopen` and `set-wake` (V26); no stuck ask: every `decide` ask has all its option routes present.
3. Engine contract: every event the engine can send has at least one route whose `actors` contain the class that sends it. Retired event names kept only so stored rows still read (`hold-expired`, `wake`) are validated as retired. `create` is not a route. A `manual:<name>` route stays within one category (it cannot change category, so it skips no spec gate, rule X, V16 caller rule or I6); a category change always goes through a built-in event and its decider. A `manual:<name>` route gets a generated `EVENT_ACTORS` entry and an `EVIDENCE` schema from its typed `requires`. Event/class pairs outside the class table are refused.
4. **Invariants checked statically per category.** Effects are checked against the target's category and, for a built-in event, against the effects its decider already declares (I2 one ask, I3 no wait with an ask, I6 a run or an ask, not both). `open-ask` and `open-wait` effects are therefore refused on routes of built-in events. On `manual:` routes (which stay in one category) both `open-wait` and `open-ask` are allowed only from `held`-category statuses (a running task can never take a second ask: I6 and I2), and the route must carry the guards `no-open-wait` and `no-open-ask` (I2, I3); anything else is refused at load. Checks: waiting needs exactly one open wait (I4), asks only in running or held except spec-gap asks (I5, I7, I10), running needs a live run or an open ask (I6). So `open-ask` toward a `done` status is refused at load. Jira-like stages are therefore flavours of backlog, ready, held, or running-with-a-run; `kim workflow check` says so.
5. A code upgrade that adds or changes a built-in route: the flattened floor is part of the stored revision, so the upgrade is detected as a hash difference between the stored revision and the current resolved one, and the loader treats it like any change (a `workflow-changed` notice and an explicit `activate`); the engine keeps running the stored revision, which stays internally complete.

### 6.3 Activation (`kim workflow diff|activate`)

`diff` lists statuses, routes and actors added, removed or changed and the number of tasks in each affected status. `activate` runs check, writes a new row in `workflow_revisions`, switches the active pointer and records an event in the event log (threads need a `taskId`, so not a thread). A pack upgrade or removal changes the loaded definition at the next start: the loader compares the hash with the active revision and, when it differs, does not switch; it raises an owner-visible `workflow-changed` notice and keeps the active revision until `activate` runs, so no overlay silently strands tasks.

### 6.4 Removing or recategorising a status; rollback

Refused unless `migrate` maps it. All moves and the pointer switch happen in one transaction; "pending" only delays that transaction, so no task ever occupies a status the active definition lacks. While an activation is pending, owner-fired and manual routes cannot enter the status being removed (refused with `status-closing`); engine-sent events are never refused: one that lands on the closing status lands there and the task joins the pending set, so the single migrate transaction moves it with the rest (the coverage proof of section 3 stays true and no task is ever outside the active definition), and a pending activation that does not complete within a configured time is cancelled and reported. The moves: each task by one `workflow-migrate` event (actor `dispatcher`; evidence `{ from, to, revision }`). A task with a live run or an open ask moves only within the same category. A category change waits: the activation stays **in progress** and the old revision remains the single active definition until no task is pending, then the pointer switches in one step. While in progress, the dispatcher, `attentionOf` and the engine all read the old revision, and the activation reports the pending count. There is never more than one active definition. Rollback to a revision that lacks a status now occupied is an activation with `migrate` computed from the diff, refused when the older revision has no valid mapping for a status in use. Moving a task to another project does not change its workflow (decision 8).

## 7. What stays code

The event vocabulary and every decider; the guard and effect vocabularies; the actor class table and its checks; the invariants and their end-of-transaction check; sagas (run start, apply, cancel, reclaim); identity and caller binding; the wait engine and wake rules; the tracker sync (it maps tracker states to categories); storage and migrations; the dispatcher mechanics (only the start rule reads the definition). Renderers and translations: wording is a locale change, never a data migration. The six categories are fixed; an installation cannot add one.

## 8. Order of work (15 to 20 working days; the assignee units land first)

1. **Contracts and generator** (2 days): schema, class table, guard and effect types, `attentionOf` types, the branch inventory from the decision code, `workflow:default`, drift test across code, `TRANSITION_TABLE` and the generated file. No behaviour change.
2. **Engine reads the default** (3 days): each decider returns a category and the engine resolves the status through the definition; with identity statuses nothing new is stored; equality test over every scenario.
3. **Attention and decisions** (4 to 5 days): `attentionOf`, decision specs, `result.kind` on the result artifact (run result schema, CLI), ask properties and refusal, `renderAttention` on every surface (reports, CLI, web, chat page, notifier), removal of `result_review` branching and prefix-encoded ask types, stored sentences to keys. This delivers #1998.
4. **Assignee integration** (2 days, after the assignee units): `autostart`, assignee routes and dispatcher-resolved principals, reviewer rules.
5. **Named guards and manual routes** (2 days): the guards that reproduce today's code, `manual:` routes, `requires`, installation properties.
6. **Status column, loader, activation, migration** (4 to 5 days; only when the first non-identity status is wanted): `tasks.status`, `state` as a cache with a repair pass, transitions log with both, `resumeTo`, `workflow_revisions`, the loader (installation and packs), `kim workflow check|diff|activate`, the migration saga, per-category query expansion. About 108 non-test direct comparisons against a state literal exist (grep of non-test TypeScript); a lint forbids new direct `state` literals once this starts.

Each landing has a receipt and a fresh independent review. Landings 1 and 2 are behaviour-neutral by test; landing 3 changes the visible owner messages.

### Built so far (local, not landed)

Landing 1 (schema, `checkWorkflow`, `resolveWorkflow`, `attentionOf`, the generated default) and the first cut of landing 3 (ledger schema 10: `asks.decision` and `asks.conclusion`, with a migration for stored questions; `V14:changes` is a table row; the default definition has the four running-task decisions `accept-result`, `escalation`, `vcs-conflict`, `run-question`; `ledger.attention` and `attentionText` render the owner message from properties; `kim show`, the chat page, the notifier and the reports read the question's decision instead of its kind; `result.kind` goes from `kim submit --kind` through the run result and the result artifact to the question's conclusion). Landing 3 is complete: the stored detail sentences of questions come from `questionText`, milestone-owned questions get the owner message (`milestoneAttention`), and the sentences the engine writes into a task (the next step it hands a run, the system and note lines of the thread, the vcs wait label) come from `stepText` in `attention-text.ts`, keyed (`wake-cleared`, `precedence-cleared`, `wait-cleared`, `woken-on-schedule`, `review-changes`, `answer-on-file`, `result-not-accepted`, `policy-answered`, `policy-stopped`, `conflict-cleared`, `keep-waiting-failed`, `woken`, `vcs-holder-wait`, the owner-change notes, the unit notes, `start-failed` and `run-ended` for the judgment waits, `wake-set` and `wait-set`, and the V29 and V30 lines `vcs-*` and `adopted`). `buildConflictQuestion` stays in contracts as the one writer of the conflict question, like `questionText`. `question-writers.test.ts` fails when a ledger source passes a literal sentence (one that starts with a capital or an interpolation, or has a space in it) as a `question`, `text`, `note` or `label` property or assignment, to `system()`, `nextStepAfter` or `judgmentWait`, or as a `?? 'Sentence'` default; a text supplied by a person or a run is stored as given. The sentence is stored in English; no locale reads it yet (the rows keep no key), so wording in another language needs the open point of 5.6.

### Landing 2 as built (local)

The ledger takes a `workflow` option (the built-in default when absent), runs `checkWorkflow` at start and refuses to start on a definition that fails it. After a decider has decided, `permitsTransition` asks the definition whether some route of the event, from the task's status, lands in the category the decider returned and lists a class the caller is in (`callerClassesOf`: the ledger class plus owner, coordinator and any-session; `assignee` and `reviewer` are resolved by the dispatcher saga before the ledger step). A refusal is `workflow-route-missing` or `workflow-actor-not-allowed` and leaves the task where it was. The consult is keyed by (event, from, landing category), not by branch id, so deciders do not yet declare their branches; that refactor waits until a definition needs the finer key. Running the whole unit suite through the consult found five real branches the table lacked (V10i, V10l: invalid or lost runs retried; V11f, V11i, V11l: no retry left for a failure, an invalid result or a lost run), which are now table rows with scenarios, and the policy question that can ride on any run ending (V9n, V9w, V9f, V9i, V9l), so the table (the inventory) is complete for every event the suite exercises and every combination `decide` can produce, as a review checked.

Limits, stated so landing 6 does not assume more: (1) the consult covers the `decide` path only; `importTask` sync and `createTask` write a state directly and do not ask the definition (harmless while only the default exists). (2) The plugin factory and the host do not forward a `workflow` option yet. (3) A refusal of an engine-sent event is reported as `workflow-gap` (the reason comes back to the sender, and the dispatcher traces every refusal it gets); the owner notice of section 3 is not built. (4) A coordinator is also in the `owner` class (as `isOwnerActor` already treats it), so narrowing a route to `owner` does not exclude coordinators. (5) Removing a route is enforced only when no other route of the same event, from-status and landing category remains (for example removing V35u leaves clear-wait of the precedence allowed through V35); `resolve-judgment` is sent by the dispatcher but is not in the engine-sent list, so its refusal reads `workflow-route-missing`. (6) `assignee` and `reviewer` are not granted to any caller and `checkWorkflow` refuses a route that lists them until landing 4; routes that the consult cannot tell apart (same event, from-status and landing category) may not differ in who may fire them (`route-not-enforceable`).

## 9. Open points (decided by default unless the owner says otherwise)

1. One workflow per installation (per-project selection deferred, decision 8).
2. The default ships only today's six statuses. A Jira-like "in review" status is documented as an installation example.

### Landing 5 as built (local, first part)

Guards are read. `permitsTransition` takes `GuardFacts` (assignees, properties, open ask and its decision, open wait, now) that the ledger gathers inside the transaction, and a route whose guards fail is not open: the refusal is `workflow-guard-failed`. A guard over a fact the ledger cannot read (`assignee-is` until tasks carry assignees, `assignee-autonomous`, `no-live-run`, `blocked-by-open`, `attempt-below-cap`, `result-kind-is`) holds, so a fact the code cannot see never strands a task (fail-open); those guards become enforced when the dispatcher resolves the fact into the evidence (landing 4). Guards are not evaluated for engine-sent events: the decider already chose the branch, so an event that only the dispatcher sends is never refused by a guard (`resolve-judgment`, which a judgment run also sends, is still guarded) (a closed-value guard on such a route is only the declared exhaustiveness of section 3).

Manual routes run. `ledger.fire { taskId, route, rev, actor, values }` fires a route whose event is `manual:<name>`: the route must start from the task's status, list a class of the caller, and its guards must hold; each name in `requires` needs a value of the declared property's type (an enum value must be one of `values`). The effects are `set-property` and `note`; `checkWorkflow` refuses a manual route that names any other effect (`effect-not-enforceable`), a `requires` or `set-property` that no declared property names (`unknown-property`), a `set-property` with neither a fixed value nor a `requires` (`set-property-no-value`) or a fixed value that does not fit the type (`set-property-bad-value`), a route that is not a stay (`manual-to-not-stay`) or starts from a done status (`manual-from-done`: it would write a done-to-done row that readers take for a second finish), and a property named like a built-in (`property-shadows-builtin`). A number property takes a numeric string, so `kim fire --set points=5` works. The task keeps its status; `rev` goes up; the transition log carries the route id, the branch and the values. Installation properties are stored in `tasks.props` (ledger schema 11, ledger contract 2.15.0); a property is readable by `property-equals` and `property-in` guards of any route. `kim fire <id> <route> --set name=value` is the CLI. Still open in landing 5: manual routes that move between statuses of one category and manual routes that open an ask or a wait from a held status (both allowed by sections 1 and 6.2 and refused for now at load, as is any manual route with `from: any`, which includes done statuses), the named guards for the V2 specification gate and the V1 lane, effects other than `set-property` and `note` on manual routes, and a `workflow check` listing of the fail-open guards.

