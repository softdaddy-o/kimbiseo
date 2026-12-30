import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';
import { HealthSignal } from './resources.js';
import { Assignees, autonomousOf } from '../actors.js';
import { ACTION_KIND_NAMES, ASK_KIND_NAMES, ActionItem, ActorSettingsInput } from '../action-items.js';
import { AskBrief, SearchedThread } from '../brief.js';
import { ResultKindSchema } from '../result-kind.js';
import { FeedbackMeta } from '../feedback.js';
import { RequestOp } from '../request.js';
import { ABILITIES, AbilitySchema } from '../abilities.js';
import { MEDIA_STORE_ID, MediaMimeSchema, MediaState } from '../media.js';
import type { LabelVal } from '../state-label.js';
import { PLAN_ASK_REASONS, Spec, SpecDefaultsList, SpecGapAnswer, SpecGapItem, SpecGateMode, SpecPin, SpecState, SpecTier } from '../spec.js';

export const TaskState = z.enum(['backlog', 'ready', 'running', 'waiting', 'held', 'done']);
export type TaskState = z.infer<typeof TaskState>;

const ts = z.string();
const json = z.record(z.string(), z.unknown());

/** What fills a slot of a state label (`LabelVal`); a label can hold another one. */
const LabelValSchema: z.ZodType<LabelVal> = z.lazy(() => z.union([z.string(), z.object({ at: z.string() }), z.object({ who: z.string() }), z.object({ say: LabelPartSchema })]));
const LabelPartSchema = z.object({ key: z.string(), vals: z.record(z.string(), LabelValSchema) });

/** `work` for an ordinary step, `review` when the next run must review `resultArtifact` (09 5.1). */
export const NextStep = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('work'), text: z.string(), by: z.string(), at: ts, reviewArtifact: z.string().optional() }),
  z.object({ kind: z.literal('review'), resultArtifact: z.string(), authorRunId: z.string(), by: z.string(), at: ts, text: z.string().optional() }),
]);
export type NextStep = z.infer<typeof NextStep>;

/** A resource a task asks for before it starts (09 4.15.2). */
export const Need = z
  .object({ resource: z.string().optional(), kind: z.string().optional(), mode: z.enum(['exclusive', 'shared']) })
  .refine((n) => Boolean(n.resource) !== Boolean(n.kind), { message: 'give resource or kind, not both' });
export type Need = z.infer<typeof Need>;

/** The kinds of a thread entry. `decision`, `question`, `answer` and `result` are written by `ledger.importTask` only (MG2c); an imported `question` is a thread entry and creates no `asks` row. */
export const ThreadKind = z.enum(['comment', 'note', 'system', 'decision', 'question', 'answer', 'result']);
export type ThreadKind = z.infer<typeof ThreadKind>;
/** How a finished task of another system ended (core-schema 5.1 `tasks.importOutcome`); not the outcome of a run. */
export const ImportOutcome = z.enum(['succeeded', 'failed', 'cancelled', 'abandoned']);
export type ImportOutcome = z.infer<typeof ImportOutcome>;
/** What an import keeps: `full` keeps every entry, `history` keeps only the entries of the key-entry table (MG2c). */
export const ImportProfile = z.enum(['full', 'history']);
export type ImportProfile = z.infer<typeof ImportProfile>;

/** Who works a task: the dispatcher (`kim`) or any worker that is not the dispatcher: a local session, a person or the owner (`external`). Docs: dual-execution.md section 13. */
export const Executor = z.enum(['kim', 'external']);
export type Executor = z.infer<typeof Executor>;
/** What a request may carry: `session` is the old name of `external` and is accepted for one release (old CLIs, stored settings); it is read as `external`. */
export const ExecutorInput = z.union([Executor, z.literal('session').transform((): 'external' => 'external')]);

/**
 * The executor a task has, read from its assignees (docs/architecture/assignee-model.md): `kim` when the effective set is one autonomous actor, else `external`.
 * Derived here and never stored as an authority; the old stored `executor` column is always null since schema 14. Readers move to `autonomousOf` (the dispatcher
 * start rule needs the actor itself); this stays for the ones that ask only "is this KimBiseo's task".
 */
export const effectiveExecutor = (task: { assignees?: readonly string[] | null }, project: { settings?: { assignees?: readonly string[] | null } } | null | undefined): Executor => (autonomousOf(task, project) !== null ? 'kim' : 'external');

export const TaskView = z.object({
  id: z.string(),
  state: TaskState,
  rev: z.number().int(),
  lane: z.enum(['fast', 'normal']),
  priority: z.number().int(),
  title: z.string(),
  body: json,
  ack: z.enum(['auto', 'user']),
  tier: z.enum(['small', 'large']),
  nextStep: NextStep.nullable(),
  nextRunAt: ts.nullable(),
  blockedBy: z.array(z.string()),
  needs: z.array(Need),
  project: z.string().nullable(),
  origin: z.string(),
  heldFrom: z.string().nullable(),
  heldAt: ts.nullable(),
  /** How the source system ended a finished task; set only by `ledger.importTask`, null for every task KimBiseo ran itself (MG2c). */
  importOutcome: ImportOutcome.nullable(),
  /** When a held task resumes by itself (`hold-expired`). Null: only an explicit resume ends the hold. */
  holdUntil: ts.nullable(),
  /** The run that currently holds the task: set by run-start, cleared when the run's result is applied. */
  runId: z.string().nullable(),
  /** Who is asked to perform the task: a set of actor references (I14); null inherits the project's set, else `kimbiseo:auto`. Written only by `setAssignees` (A1). */
  assignees: Assignees.nullable().default(null),
  /** Derived on read from `assignees` (`kim` when the task's own set is one autonomous actor, else `external`, null when it inherits); never stored. Dropped with the aliases (assignee-model.md 3.3). */
  executor: Executor.nullable().default(null),
  /** The next scheduled wake of the task (WK, roadmap): null for none. Written only by `setWake` and by the `wake` event. */
  wakeAt: ts.nullable().default(null),
  /** The repeat interval in seconds (300 to 31536000); null for a wake that happens once. */
  wakeEverySec: z.number().int().nullable().default(null),
  /** Why the task wakes; becomes the next step and a thread entry at each wake. */
  wakeNote: z.string().nullable().default(null),
  /** Installation properties by name (workflow-config.md 1.2); empty without a definition that declares any. */
  props: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  /** A key into the template file (core-schema 5.3b). Code never branches on its name. */
  kind: z.string(),
  /** The milestone whose specification the task inherits, or null. */
  milestone: z.string().nullable(),
  /** The task's own specification: `{goal, check}` for a light task, null for a micro task (the template applies). */
  spec: Spec.nullable(),
  specRev: z.number().int(),
  specState: SpecState,
  /** The revision of the project defaults and of the templates the task was created against. */
  pin: SpecPin.nullable(),
  createdAt: ts,
  updatedAt: ts,
});
export type TaskView = z.infer<typeof TaskView>;

export const WaitKind = z.enum(['time', 'task', 'lease', 'file', 'external', 'judgment', 'composite', 'vcs']);
export type WaitKind = z.infer<typeof WaitKind>;
export const OnExpire = z.enum(['recheck_extend', 'escalate_user', 'judgment', 'fail']);

export const WaitView = z.object({
  id: z.string(),
  taskId: z.string(),
  taskRev: z.number().int(),
  kind: WaitKind,
  on: json,
  createdAt: ts,
  span: z.number().int(),
  until: ts,
  escalateAfter: ts,
  onExpire: OnExpire,
  extendCount: z.number().int(),
  wakeKey: z.string(),
  label: z.string(),
  resolvedAt: ts.nullable(),
  resolution: z.enum(['met', 'expired', 'cancelled']).nullable(),
});
export type WaitView = z.infer<typeof WaitView>;

export const AskTarget = z.object({ type: z.enum(['change', 'report', 'artifact', 'ask', 'task', 'link']), ref: z.string(), label: z.string().optional() });
export const AskKind = z.enum(ASK_KIND_NAMES);
export const AskView = z.object({
  id: z.string(),
  /** Null for a question owned by a milestone (`ownerKind` is then `milestone`). */
  taskId: z.string().nullable(),
  kind: AskKind,
  ownerKind: z.enum(['task', 'milestone']).nullable().default(null),
  ownerId: z.string().nullable().default(null),
  /** The paths a `spec_gap` question asks about, each with the value it recommends (core-schema 5.3b); null for every other kind. */
  items: z.array(SpecGapItem).nullable().default(null),
  subject: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  recommend: z.string().nullable(),
  reversible: z.boolean(),
  status: z.enum(['open', 'answered', 'cancelled']),
  createdAt: ts,
  answeredAt: ts.nullable(),
  answer: json.nullable(),
  answeredBy: z.string().nullable(),
  fromWait: json.nullable(),
  /** The decision this question puts to the owner (workflow-config.md 5.3): `accept-result`, `escalation`, `vcs-conflict`, `run-question` or `spec-gap`. What the owner sees is rendered from it and the stored properties below, never from `question`. */
  decision: z.string().nullable().default(null),
  /** What the producer concluded (a normalized kind, e.g. the result kind of a run that finished); null when it has no conclusion. */
  conclusion: z.object({ resultKind: ResultKindSchema }).nullable().default(null),
  /** AI-3 (action-items.md 2.1): the one actor the question is for; null means the audience the workflow gives (the owners). */
  assignee: z.string().nullable().default(null),
  /** What the question is about besides its task (a change list, a report, an artifact). */
  targets: z.array(AskTarget).nullable().default(null),
  /** When the question falls due; null means it never does. `onDue` is then set (AI2). */
  dueAt: ts.nullable().default(null),
  onDue: z.enum(['escalate', 'default', 'cancel']).nullable().default(null),
  /** The option answered when `onDue` is `default`; one of `options`, and the question is `reversible` (AI2). */
  defaultOption: z.string().nullable().default(null),
  /** AI-6: the key of a `notice` (null for every other kind). A key is spent once any question of the task carries it, in any status; unique with the task. */
  noticeKey: z.string().nullable().default(null),
  /** Since when there is something to read near the question that its sentence does not know (question-brief.md); filled in for `audience: 'owner'` only. */
  rereadSince: ts.nullable().optional(),
  /** What the last reading for this question found (question-brief.md); null when nobody has read for it. */
  brief: AskBrief.nullable().default(null),
});
export type AskView = z.infer<typeof AskView>;

export const InboxView = z.object({
  id: z.string(),
  at: ts,
  by: z.string(),
  text: z.string(),
  channel: z.string(),
  /** `clarifying`: the judgment asked one question (`reply`) and waits for the next entry of the same author. */
  status: z.enum(['new', 'clarifying', 'routed', 'created', 'dropped']),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  /** The one sentence the assistant answered with (the question of a `clarify`, or the reply of a `create`, `route` or `drop`), which the entrance shows; null when none. */
  reply: z.string().nullable().default(null),
  /** Why the entry was dropped (`drop` only), otherwise null. */
  reason: z.string().nullable().default(null),
});
export type InboxView = z.infer<typeof InboxView>;

/**
 * One earlier exchange of the same author, read from the ledger (the entry, what became of it, and what the assistant said back), so that
 * a sentence like "do that" can be read against what was said just before. Never stored as a copy: the ledger records are the source.
 */
export const RecentExchange = z.object({
  at: z.string(),
  entryId: z.string().min(1),
  /** The user's words, as written. */
  text: z.string(),
  /** What became of the entry: `created`, `routed` or `dropped`, with the task it ended in and the reason of a drop. */
  outcome: z.object({ status: z.enum(['created', 'routed', 'dropped']), taskId: z.string().nullable().default(null), reason: z.string().nullable().default(null) }),
  /** The sentence the assistant answered with (a reply, a question or a suggestion), or null. */
  assistant: z.string().nullable().default(null),
});
export type RecentExchange = z.output<typeof RecentExchange>;


export const ThreadView = z.object({
  seq: z.number().int(),
  taskId: z.string(),
  at: ts,
  by: z.string(),
  kind: ThreadKind,
  text: z.string(),
  runId: z.string().nullable(),
  ref: json.nullable(),
});
export type ThreadView = z.infer<typeof ThreadView>;

/** A follow-up task a project creates when a task finishes (09 4.15.10). */
export const FollowUp = z.object({ title: z.string().min(1), body: json.default({}), tier: z.enum(['small', 'large']).default('small') }).strict();

/**
 * The settings of a project. Only the keys in use are allowed; anything else is refused, in particular any
 * workspace, folder or path: where work happens is a property of the machine, not of the project.
 */
export const ProjectSettings = z
  .object({
    requireReview: z.boolean(),
    /** Who is asked to perform the project's tasks that have no assignees of their own. Absent: `kimbiseo:auto`. */
    assignees: Assignees,
    /** Old name of `assignees`, accepted as input for one release and never stored: `kim` is the default, `external` and `session` are the class set. */
    executor: ExecutorInput,
    queuePolicy: z.enum(['gate', 'exempt']),
    /** `false`: a judgment run (an LLM) may not put a new task into this project; only an import or a person's command may. Default: allowed. */
    judgmentAssignable: z.boolean(),
    onDone: z.array(FollowUp).max(20),
    onResult: z.array(FollowUp).max(20),
    /** Append-only revisions of what milestones and tasks inherit when their own value is absent (core-schema 5.3b). */
    specDefaults: SpecDefaultsList,
    /** `off`: no gate; `warn`: a failing task passes with a decision event; `strict` (default): the gate refuses. */
    specGate: SpecGateMode,
    /** SV20: a `spec_gap` question open longer than this many days is reported as stale (default 3). */
    specGapStaleDays: z.number().int().min(1).max(365),
    /** AI-6a: who the project's items are for (owners, submitters, an escalation chain). Absent keys mean the defaults of `actorsOf`. */
    actors: ActorSettingsInput,
    /** AI-6: a result that is accepted automatically (`ack` auto) opens a notice "task finished" for the owners. Default false. */
    noticeOnDone: z.boolean(),
  })
  .partial()
  .strict();
export type ProjectSettings = z.infer<typeof ProjectSettings>;

/** The status of a project. `retired` (given up) and `done` (finished) end it; the transition table is `PROJECT_TRANSITIONS` of the ledger and core-schema 5.1. */
export const ProjectStatus = z.enum(['planned', 'active', 'parked', 'retired', 'done']);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/**
 * The status changes of a project (core-schema 5.1). A project that is not ended may take any other status. `retired` (given up) and
 * `done` (finished) end it: neither leaves, with one exception, `retired -> done`, which corrects a project that an older status list
 * could only record as retired. `putProject` is the only writer; it is reachable by a person's command, a coordinator and an import,
 * and by no worker run and no judgment op.
 */
export const PROJECT_TRANSITIONS: Readonly<Record<ProjectStatus, readonly ProjectStatus[]>> = {
  planned: ['active', 'parked', 'retired', 'done'],
  active: ['planned', 'parked', 'retired', 'done'],
  parked: ['planned', 'active', 'retired', 'done'],
  retired: ['done'],
  done: [],
};

/** True when a project may go from `from` to `to` (the same status is always allowed: a title or goal change). */
export const projectMayChange = (from: string, to: string): boolean => from === to || (PROJECT_TRANSITIONS[from as ProjectStatus] ?? []).includes(to as ProjectStatus);

export const ProjectView = z.object({
  id: z.string(),
  title: z.string(),
  status: ProjectStatus,
  goal: json,
  /** Per-project settings the ledger reads: `requireReview`. Others (`queuePolicy`, `onDone`) are read by other modules. */
  settings: ProjectSettings,
});
export type ProjectView = z.infer<typeof ProjectView>;

/** One thread entry of an imported task: the original time and author role are kept. */
export const ImportThreadEntry = z.object({
  at: z.string(),
  by: z.string().min(1),
  kind: ThreadKind.default('comment'),
  text: z.string().min(1),
  ref: json.nullable().default(null),
});
export const ImportArtifact = z.object({
  kind: z.enum(['result', 'report', 'evidence']),
  path: z.string().min(1),
  hash: z.string().default(''),
  meta: json.default({}),
  at: z.string(),
});

export const MilestoneView = z.object({
  id: z.string(),
  projectId: z.string(),
  order: z.number().int(),
  status: z.enum(['pending', 'active', 'done', 'dropped']),
  goal: json,
  dependsOn: z.array(z.string()),
  /** The full specification that its tasks inherit, or null. */
  spec: Spec.nullable(),
  specRev: z.number().int(),
  specState: SpecState,
  pin: SpecPin.nullable(),
  /** `import:<source>` while the milestone is as an import wrote it and nobody has changed it since; null otherwise. J4 drafts no specification for a milestone with a value here. */
  importedBy: z.string().nullable().default(null),
});
export type MilestoneView = z.infer<typeof MilestoneView>;

export const ArtifactKind = z.enum(['result', 'report', 'evidence', 'change', 'review', 'request', 'decision', 'media', 'feedback']);
export const ArtifactView = z.object({
  id: z.string(),
  /** The task the artifact belongs to. Exactly one of `taskId` and `projectId` is set (invariant I12); `projectId` is only for a `report`. */
  taskId: z.string().nullable(),
  projectId: z.string().nullable().default(null),
  runId: z.string().nullable(),
  kind: ArtifactKind,
  path: z.string(),
  hash: z.string(),
  meta: json,
  registeredAt: ts,
});
export type ArtifactView = z.infer<typeof ArtifactView>;

export const TransitionEvent = z.enum([
  'create',
  'promote',
  'demote',
  'run-start',
  'run-end:result',
  'run-end:next',
  'run-end:wait',
  'run-end:ask',
  'run-end:fail',
  'run-end:invalid',
  'run-end:lost',
  'run-end:policy',
  'run-end:conflict',
  'conflict-cleared',
  'claim-unit',
  'release-unit',
  'wait-met',
  'wait-expired',
  'resolve-judgment',
  'answer',
  'hold',
  'resume',
  'hold-expired',
  'start-failed',
  'close',
  'reopen',
  'wake',
]);
export type TransitionEvent = z.infer<typeof TransitionEvent>;

export const TransitionRow = z.object({
  seq: z.number().int(),
  taskId: z.string(),
  from: z.string().nullable(),
  to: z.string(),
  /** Transition table row, e.g. `V4`. Rejected judgment actions use `J0`. */
  rule: z.string(),
  event: z.string(),
  actor: z.string(),
  rev: z.number().int(),
  evidence: json,
  commandId: z.string(),
  at: ts,
});
export type TransitionRow = z.infer<typeof TransitionRow>;

export const LedgerEventRow = z.object({
  seq: z.number().int(),
  type: z.string(),
  taskId: z.string(),
  actor: z.string(),
  payload: json,
  at: ts,
});

const Rejected = z.object({ ok: z.literal(false), reason: z.string(), state: TaskState.nullable().default(null), rev: z.number().int().nullable().default(null) });

export const CreateReq = z.object({
  commandId: z.string(),
  title: z.string().min(1),
  body: json.default({}),
  lane: z.enum(['fast', 'normal']).default('normal'),
  actor: z.string(),
  ack: z.enum(['auto', 'user']).default('user'),
  tier: z.enum(['small', 'large']).default('small'),
  priority: z.number().int().min(0).max(1000).default(500),
  project: z.string().nullable().default(null),
  origin: z.string().default('local'),
  blockedBy: z.array(z.string()).default([]),
  needs: z.array(Need).default([]),
  /** Requested start state for a normal lane task. Fast lane tasks always start `ready`. */
  state: z.enum(['backlog', 'ready']).optional(),
  /** Evidence for V1 (for example the user post a judgment run turned into this task). */
  via: z.string().optional(),
  /** Specification (core-schema 5.3b): the template key, the milestone it belongs to, and its own specification (null: a micro task). */
  kind: z.string().min(1).default('default'),
  milestone: z.string().nullable().default(null),
  spec: Spec.nullable().default(null),
  executor: Executor.nullable().default(null),
});
export const CreateRes = z.union([
  z.object({ ok: z.literal(true), id: z.string(), state: TaskState, rev: z.number().int() }),
  Rejected,
]);

export const TransitionReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  event: TransitionEvent,
  rev: z.number().int(),
  actor: z.string(),
  evidence: json.default({}),
});
export const FireReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  /** The id of a route of the active definition whose event is `manual:<name>`. */
  route: z.string().min(1),
  rev: z.number().int(),
  actor: z.string(),
  /** Values for the route's `requires`, by property name; validated by the property's type. */
  values: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
});
export const TransitionRes = z.union([
  z.object({
    ok: z.literal(true),
    taskId: z.string(),
    state: TaskState,
    rev: z.number().int(),
    transitionSeq: z.number().int(),
    /** The wait the transition opened (V8, V11, V13e keep-waiting). */
    waitId: z.string().optional(),
    /** The question the transition opened or reused (V5, V9, V13e). */
    askId: z.string().optional(),
    /** V9: the stored answer when the same question key was already answered. */
    answer: json.optional(),
    /** V24: the priority before and after (equal for a repeat, which changes nothing). */
    priority: z.object({ from: z.number().int(), to: z.number().int() }).optional(),
    /** V36: the title before and after (equal for a repeat, which changes nothing). */
    title: z.object({ from: z.string(), to: z.string() }).optional(),
  }),
  Rejected,
]);

/** `ledger.setSpec` (SV1): the owner is a task or a milestone; `expectSpecRev` guards a stale write. */
export const SetSpecReq = z.object({
  commandId: z.string(),
  ownerKind: z.enum(['task', 'milestone']),
  ownerId: z.string().min(1),
  spec: Spec,
  expectSpecRev: z.number().int().min(0),
  actor: z.string(),
  /** The user approves the specification (SV7): only for `actor=user`, and only when the gate passes. */
  approve: z.boolean().default(false),
  /** The run that sends the request, when a worker does. A run that holds the task cannot rewrite its own brief. */
  runId: z.string().nullable().default(null),
});
export const SetSpecRes = z.union([
  z.object({ ok: z.literal(true), ownerKind: z.enum(['task', 'milestone']), ownerId: z.string(), specRev: z.number().int(), specState: SpecState, changed: z.boolean() }),
  Rejected,
]);
/** `ledger.answerSpecGap` (SV5): the person's answer to a `spec_gap` question. It fills the items, writes the specification (SV1) and approves a milestone when `approve` is set. */
export const AnswerSpecGapReq = z.object({ commandId: z.string(), askId: z.string().min(1), answer: SpecGapAnswer, actor: z.string(), via: z.string().optional() });
export const AnswerSpecGapRes = z.union([
  z.object({ ok: z.literal(true), ownerKind: z.literal('milestone'), ownerId: z.string(), specRev: z.number().int(), specState: SpecState, outcome: z.string() }),
  Rejected,
]);
/** AI-4 T3: the answer to an item. Exactly one of `choice`, `values`, `acceptRecommended`, `text`. Only an item that is a stored question can be answered; the others are observed. */
export const AnswerTodoReq = z.object({
  commandId: z.string(),
  itemId: z.string().min(1),
  actor: z.string(),
  choice: z.string().min(1).optional(),
  values: z.record(z.string(), z.unknown()).optional(),
  acceptRecommended: z.boolean().optional(),
  text: z.string().min(1).optional(),
  /** T5: the acknowledgement of a `read` item (a `notice` question). Every other kind of question refuses it with `not-a-notice`. */
  ack: z.boolean().optional(),
  /** When the sentence the caller answers from was written (`brief.at`); what was said since then comes back in `since`. The answer counts either way. */
  seenAt: ts.optional(),
});
/** What stands on an item that is closed: the stored answer (an option, words or values) and who gave it; `cancelled`: it was closed without one. Only to be shown: whether a request was stored, `ok` alone says. */
export const AnswerStands = z.object({ status: z.enum(['answered', 'cancelled']), answer: json.nullable(), by: z.string().nullable() });
export type AnswerStands = z.infer<typeof AnswerStands>;
export const AnswerTodoRes = z.union([z.object({ ok: z.literal(true), itemId: z.string(), taskId: z.string().nullable(), state: z.string().nullable(), outcome: z.string(), /** The option that was recorded; with `acceptRecommended` the caller did not name it. */ choice: z.string().optional(), /** Comments of coordinators the caller did not see when answering (question-brief.md). */ since: z.array(z.object({ taskId: z.string(), seq: z.number().int(), at: z.string(), text: z.string() })).optional() }), Rejected.extend({ /** With `not-open`: what stands on the closed item. */ stands: AnswerStands.optional() })]);
/** AI-6 N1: opens a `notice` for a task. A repeat of the key (any status) answers `outcome: 'exists'` with the same ask and writes nothing. */
export const OpenNoticeReq = z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), key: z.string().min(1).max(200), text: z.string().min(1).max(4000), assignee: z.string().optional() });
export const OpenNoticeRes = z.union([z.object({ ok: z.literal(true), askId: z.string(), outcome: z.enum(['opened', 'exists']) }), Rejected]);
/** AI-4 T8: hands a stored question to another actor. The owner, a coordinator or the current actor may. */
export const AssignTodoReq = z.object({ commandId: z.string(), itemId: z.string().min(1), actor: z.string(), to: z.string().min(1) });
export const AssignTodoRes = z.union([z.object({ ok: z.literal(true), itemId: z.string(), assignee: z.string() }), Rejected]);
export const SetMilestoneReq = z.object({ commandId: z.string(), taskId: z.string(), rev: z.number().int(), actor: z.string(), milestone: z.string().nullable() });
export const SetMilestoneRes = z.union([z.object({ ok: z.literal(true), taskId: z.string(), rev: z.number().int(), specTier: SpecTier }), Rejected]);

export const SetBlockedByReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  rev: z.number().int(),
  actor: z.string(),
  blockedBy: z.array(z.string()),
});

/** The fields a tracker owns on an external task (09 5.1 I8). */
export const SyncFields = z
  .object({ title: z.string().min(1), body: json, priority: z.number().int().min(0).max(1000) })
  .partial()
  .strict()
  .refine((f) => Object.keys(f).length > 0, { message: 'give at least one field' });

export const SyncUpdateReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  fields: SyncFields,
  /** Version of the external record the fields come from. */
  version: z.string().optional(),
});

/** V24: the owner or a coordinator sets the priority of a task (0 to 1000) with a reason. The ledger checks `actor` (the server writes the bound principal there). */
export const SetPriorityReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  priority: z.number().int().min(0).max(1000),
  reason: z.string(),
});

/** V36: the owner or a coordinator renames a task: one line of 1 to 200 characters after trimming; the reason is optional. The ledger checks `actor` (the server writes the bound principal there). */
export const SetTitleReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  title: z.string(),
  reason: z.string().optional(),
  /** The title the caller started from; a different stored title refuses the write (`stale`). */
  expect: z.string().optional(),
});

/** V37: the owner or a coordinator sets the description of the request text of a local task. `expect` is the description the caller started from. */
export const SetBodyReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  /** The request text. Omit it to change only the abilities. */
  description: z.string().optional(),
  /** What the task needs from the profile of its runs (abilities.md); an empty list clears it. Omit it to leave it as it is. */
  abilities: z.array(AbilitySchema).max(ABILITIES.length).optional(),
  expect: z.string().optional(),
  reason: z.string().optional(),
});

/** V25: the owner sets who works a task (`kim`, `external`, or null to inherit the project's value). */
export const SetExecutorReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  executor: ExecutorInput.nullable(),
  reason: z.string().default(''),
});

/** A1: the owner sets who is asked to perform a task (a set of actor references, or null to inherit the project's set). */
export const SetAssigneesReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  assignees: Assignees.nullable(),
  reason: z.string().default(''),
});

/** V33: the owner or a coordinator moves a task that the import held and nobody handled since to backlog. */
export const ReleaseImportHoldReq = z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), reason: z.string().default('') });
export const HeldBy = z.enum(['import', 'owner', 'coordinator', 'session', 'system']);
/**
 * Who decides to start a held task again (held-and-waiting.md 1): a worker id in the NOD 28 format. `owner`, `person:<name>` (1 to 64
 * characters, no spaces) or `session:<principal>`. Stored only in the V15 evidence; a hold without one derives `owner`.
 */
export const HoldDecider = z.string().regex(/^(owner|person:\S{1,64}|session:\S+)$/, 'owner, person:<name> or session:<principal>');
export const HoldRow = z.object({ taskId: z.string(), title: z.string(), project: z.string().nullable(), priority: z.number().int(), heldBy: HeldBy, by: z.string(), reason: z.string(), decider: HoldDecider, heldAt: ts.nullable(), untouched: z.boolean() });
export type HoldRow = z.infer<typeof HoldRow>;

/** V32: the owner sets the tier of a task (`small` or `large`: the profile and model class its runs get). */
export const SetTierReq = z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), tier: z.enum(['small', 'large']), reason: z.string().default('') });

/** V28: the owner moves a task to another project (null: none). */
export const SetProjectReq = z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), project: z.string().min(1).nullable(), reason: z.string().default('') });

/** V26: sets or clears the wake of a task (`clear: true`, or `at` and/or `everySec`). Without `at`, `everySec` starts the first wake one interval from now. */
export const SetWakeReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  actor: z.string(),
  at: z.string().optional(),
  everySec: z.number().int().optional(),
  /** What to do then. It needs `for`: who the reminder speaks to is said by the writer, never read from the text. */
  note: z.string().optional(),
  /** `owner`: the task is assigned to the owner in the same transition, so it reaches the owner's list when it is due. `task`: whoever the task is assigned to. */
  for: z.enum(['owner', 'task']).optional(),
  clear: z.boolean().optional(),
});

/** V34 (held-and-waiting.md): the owner or a coordinator puts a task in a `time` wait (`on = {at}`; a reminder with a note is `setWake`) or a wait on other tasks (`on = {mode}`, `blockedBy` adds them). Without `rev` the current one is used. */
export const SetWaitReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  rev: z.number().int().optional(),
  actor: z.string(),
  kind: z.enum(['time', 'task']),
  on: z.record(z.string(), z.unknown()),
  reason: z.string(),
  blockedBy: z.array(z.string()).max(100).optional(),
});
/** V35 and V35u: the owner or a coordinator cancels the open wait; `clearBlockedBy` also drops the precedence (the task part of the wait and `blockedBy`). */
export const ClearWaitReq = z.object({ commandId: z.string(), taskId: z.string(), rev: z.number().int().optional(), actor: z.string(), reason: z.string(), clearBlockedBy: z.boolean().optional() });
/** `kim task after`: the task waits until the others are done (all, or `any`), in one transition; `clear` drops the precedence. */
export const WaitForReq = z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), after: z.array(z.string()).max(100).default([]), mode: z.enum(['all', 'any']).default('all'), reason: z.string(), clear: z.boolean().default(false) });

export const JudgmentSite = z.enum(['inbox', 'thread', 'wait', 'spec', 'brief']);

/**
 * One requested action. `op` stays a plain string so that an action outside the allowed set is rejected
 * and recorded on its own instead of failing the whole request.
 */
export const JudgmentAction = z.object({ op: z.string() }).passthrough();
export type JudgmentAction = z.infer<typeof JudgmentAction>;

/** The task a judgment run read: the revision and the digest of the request text (title and body) it had then, and the wait it was given to decide (J3). */
export const JudgmentRead = z.object({ taskId: z.string(), rev: z.number().int(), text: z.string(), waitId: z.string().optional() });
export type JudgmentRead = z.infer<typeof JudgmentRead>;
/** What a judgment run that gave nothing usable costs its entry: an unusable reply, or a run that failed while the provider works. */
export const JudgmentCharge = z.enum(['attempts', 'runFailures']);
export type JudgmentCharge = z.infer<typeof JudgmentCharge>;
/** The one record of what became of a judgment entry: the counts and whether it is handled. */
export const JudgmentMark = z.object({ key: z.string(), state: z.enum(['open', 'done', 'given-up']), attempts: z.number().int(), runFailures: z.number().int() });
export type JudgmentMark = z.infer<typeof JudgmentMark>;
export const JudgmentResult = z.object({
  index: z.number().int(),
  op: z.string(),
  ok: z.boolean(),
  reason: z.string().optional(),
  taskId: z.string().optional(),
  /** What the code did with a specification draft (`proposed`, `asked`, `split-requested`, `none`). */
  outcome: z.string().optional(),
});

/** The fields of one imported task: the request of `ledger.importTask` (with a `commandId`) and of `ledger.verifyImport` (without). */
const importTaskFields = {
  source: z.string().min(1).max(64),
  sourceId: z.string().min(1).max(200),
  title: z.string(),
  body: json.default({}),
  state: z.enum(['backlog', 'ready', 'held', 'done']),
  priority: z.number().int().min(0).max(1000).default(500),
  tier: z.enum(['small', 'large']).default('small'),
  ack: z.enum(['auto', 'user']).default('user'),
  project: z.string().nullable().default(null),
  /** For `held`: the state the task resumes to. */
  heldFrom: z.enum(['backlog', 'ready']).default('ready'),
  heldAt: z.string().optional(),
  /** The version of the portable file the request comes from. The import profile is derived from it and `state` at the first import (MG2c). */
  portableVersion: z.union([z.literal(1), z.literal(2)]).default(1),
  importOutcome: ImportOutcome.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  thread: z.array(ImportThreadEntry).max(2000).default([]),
  artifacts: z.array(ImportArtifact).max(500).default([]),
};

/** A refusal of a media command (media.md section 4). `artifactId` names the artifact the reason is about; `holders` and `outsideBytes` explain `store-full`. */
export const MediaRefusal = z.object({
  ok: z.literal(false),
  reason: z.string(),
  artifactId: z.string().optional(),
  holders: z.array(z.object({ artifactId: z.string(), taskId: z.string(), title: z.string(), bytes: z.number().int() })).optional(),
  outsideBytes: z.number().int().optional(),
});
export type MediaRefusal = z.infer<typeof MediaRefusal>;
const MediaStoreId = z.string().regex(MEDIA_STORE_ID);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
/** What the store reported holding, and when it was read. Null: not read. */
const StoreUsage = z.object({ bytes: z.number().int().nonnegative(), at: z.string() }).nullable().default(null);
const MediaLimits = z.object({
  capBytes: z.number().int().positive(),
  headroomBytes: z.number().int().nonnegative(),
  evict: z.enum(['oldest-first', 'off']),
  maxAgeDays: z.number().positive().optional(),
});
/** An object the store must now delete; each is recorded with `mediaRemoved`. */
export const MediaVictim = z.object({ artifactId: z.string(), key: z.string(), bytes: z.number().int() });
export type MediaVictim = z.infer<typeof MediaVictim>;
const MediaDone = z.union([z.object({ ok: z.literal(true), artifactId: z.string() }), MediaRefusal]);

/** The used bytes of a store, the cap and who holds the room. */
export const MediaStatus = z.object({
  usedBytes: z.number().int(),
  ledgerBytes: z.number().int(),
  outsideBytes: z.number().int(),
  capBytes: z.number().int(),
  freeBytes: z.number().int(),
  evictableBytes: z.number().int(),
  largest: z.array(z.object({ artifactId: z.string(), taskId: z.string(), title: z.string(), bytes: z.number().int() })),
});
export type MediaStatus = z.infer<typeof MediaStatus>;

/** One page of a thread (`rows` oldest first) and what is not in it: `older` entries before the first row, `newer` after the last, of `total` in the thread. */
export const ThreadPage = z.object({ rows: z.array(ThreadView), total: z.number().int(), older: z.number().int(), newer: z.number().int() });
export type ThreadPage = z.infer<typeof ThreadPage>;

export const ledgerContract = defineContract({
  module: 'ledger',
  version: '2.39.0',
  commands: {
    create: { req: CreateReq, res: CreateRes },
    transition: { req: TransitionReq, res: TransitionRes },
    /** Fires a `manual:` route of the active workflow definition (workflow-config.md 1.1, 6.2): the route's guards, class and `requires` are checked, its effects run, the task keeps its category. */
    fire: { req: FireReq, res: TransitionRes },
    setBlockedBy: { req: SetBlockedByReq, res: TransitionRes },
    /** SV1: writes the specification of a task or a milestone; `specRev` +1 when it changes, `specState` kept for a compatible change and `draft` otherwise. Refused while the task runs and for the run that holds it. */
    setSpec: { req: SetSpecReq, res: SetSpecRes },
    /** SV5: the person's answer to a `spec_gap` question, matched by `askId`, not by the task's `rev`. */
    answerSpecGap: { req: AnswerSpecGapReq, res: AnswerSpecGapRes },
    /**
     * SV5x: the owner or a coordinator takes an open `spec_gap` question back, with the reason. The question stays in the ledger as cancelled. Refused (`question-still-needed`, with `why`) while
     * SV3 would ask it again; otherwise code takes the plan at once (SV4), so it is not asked a second time. No result is kept under the command id: sent again, it is refused, because the question is not open any more.
     */
    withdrawPlanQuestion: {
      req: z.object({ commandId: z.string().min(1), askId: z.string().min(1), by: z.string(), reason: z.string().trim().min(1).max(400) }),
      res: z.union([z.object({ ok: z.literal(true), askId: z.string(), milestoneId: z.string(), specState: SpecState }), Rejected.extend({ why: z.array(z.enum(PLAN_ASK_REASONS)).optional() })]),
    },
    /** SV4u: the owner or a coordinator takes back a plan that code took: it is a draft again, the next draft reads the reason, and from then on this plan is asked for. */
    undoPlan: {
      req: z.object({ commandId: z.string().min(1), milestoneId: z.string().min(1), by: z.string(), reason: z.string().trim().min(1).max(1000) }),
      res: z.union([z.object({ ok: z.literal(true), milestoneId: z.string(), specRev: z.number().int(), specState: SpecState }), Rejected]),
    },
    /** AI-4: answers an item of `todo` (T3): a question goes through the one answer path it always had (`transition` `answer`, or `answerSpecGap`), after the check that the caller is an actor of the item (AI4, `not-your-item`). */
    answerTodo: { req: AnswerTodoReq, res: AnswerTodoRes },
    /** AI-6 N1: opens a notice (a question that only asks to be seen) for a task; owner, coordinator and the host only. */
    openNotice: { req: OpenNoticeReq, res: OpenNoticeRes },
    /** B3 (question-brief.md): a coordinator or the owner stores what a reading for an open question found. Refused with the names of what is missing. */
    briefQuestion: {
      req: z.object({ commandId: z.string().min(1), askId: z.string().min(1), brief: z.unknown(), actor: z.string() }),
      res: z.union([z.object({ ok: z.literal(true), state: z.enum(['ready', 'answered', 'not-for-owner', 'unrecorded']) }), z.object({ ok: z.literal(false), reason: z.string(), detail: z.array(z.string()) })]),
    },
    /** AI-4: T8. */
    assignTodo: { req: AssignTodoReq, res: AssignTodoRes },
    /** Sets or clears the milestone of a task (`rev` +1). */
    setMilestone: { req: SetMilestoneReq, res: SetMilestoneRes },
    syncUpdate: { req: SyncUpdateReq, res: TransitionRes },
    /** V24: sets `priority` with a reason, for the owner or a coordinator; a thread note and an event record it. `rev` is neither compared nor raised. */
    setPriority: { req: SetPriorityReq, res: TransitionRes },
    /** V36: sets `title` for the owner or a coordinator; a thread note and an event keep the old and the new title. `rev` is neither compared nor raised. */
    setTitle: { req: SetTitleReq, res: TransitionRes },
    /** V37: sets `body.description` of a local task for the owner or a coordinator; refused for a tracker-owned task (`tracker-owned`) and while a run holds the task; a thread note and an event keep the change. `rev` is neither compared nor raised. */
    setBody: { req: SetBodyReq, res: TransitionRes },
    /** V25 in the old wording of `setAssignees` (`kim` is `[kimbiseo:auto]`, `external` and `session` are the class set, null inherits), for the owner or a coordinator; refused while a run holds the task. `rev` is neither compared nor raised. The CLI goes through `dispatcher.setExecutor`, which also refuses when a session run is live. */
    setExecutor: { req: SetExecutorReq, res: TransitionRes },
    /** A1 (V25 generalised): sets `assignees` for the owner or a coordinator; refused while a run holds the task or when the set breaks I14. `rev` is neither compared nor raised. */
    setAssignees: { req: SetAssigneesReq, res: TransitionRes },
    /** V32: sets `tier` for the owner or a coordinator; refused while a run holds the task. `rev` is neither compared nor raised. */
    setTier: { req: SetTierReq, res: TransitionRes },
    /** V33: held -> backlog for a task whose whole history is the import (`touched-since-import` otherwise). `rev` is not compared (the event reads the history) but is raised. */
    releaseImportHold: { req: ReleaseImportHoldReq, res: TransitionRes },
    /** V26: sets or clears the wake of a task; a thread note and an event record it. `rev` is neither compared nor raised. The dispatcher fires a due wake with the `wake` event (V27). */
    setWake: { req: SetWakeReq, res: TransitionRes },
    setWait: { req: SetWaitReq, res: TransitionRes },
    clearWait: { req: ClearWaitReq, res: TransitionRes },
    waitFor: { req: WaitForReq, res: TransitionRes },
    /** V28: moves a task to another project (or none) for the owner or a coordinator; refused while a run holds it or while it has a milestone. `rev` is neither compared nor raised. */
    setProject: { req: SetProjectReq, res: TransitionRes },
    /** Applies the actions of one judgment run, each in its own transaction (09 4.3). The ledger checks the data (fields, ids, state transitions, repeats) and not which ops a site may request: the end of a run goes through `settleJudgment`, which applies them in one transaction. `site` is the label of where the run came from, kept for the caller's record and not read here. */
    applyJudgment: {
      req: z.object({ commandId: z.string(), site: JudgmentSite, runId: z.string().nullable().default(null), actions: z.array(JudgmentAction) }),
      res: z.object({ results: z.array(JudgmentResult) }),
    },
    /**
     * The one end of a judgment run (core.md, "Settling a judgment run"). In one transaction the revision of the task the run read is compared and then either everything of the end is written
     * (actions, notes, the mark of the entry, the trace) or, when the task changed, nothing but the trace `task-changed`: the entry stays open and is read again.
     */
    settleJudgment: {
      req: z.object({
        commandId: z.string(),
        key: z.string().min(1),
        site: JudgmentSite,
        /** What the run read (`claimJudgment`); null at a site that reads no task (J1, J4). */
        read: JudgmentRead.nullable().default(null),
        tries: z.number().int().default(1),
        /** Counts at which the entry is given up (settings of the dispatcher). */
        limits: z.object({ attempts: z.number().int().min(1), runFailures: z.number().int().min(1) }),
        end: z.discriminatedUnion('kind', [
          /** `allowed`: the ops the site may request (the policy of the dispatcher); another op is refused as `op-not-allowed`. */
          z.object({ kind: z.literal('reply'), summary: z.string().default(''), allowed: z.array(z.string()), actions: z.array(JudgmentAction) }),
          z.object({ kind: z.literal('failed'), reason: z.string(), detail: z.string().default(''), charge: JudgmentCharge.nullable() }),
        ]),
      }),
      res: z.object({ outcome: z.enum(['applied', 'partial', 'refused', 'failed', 'task-changed']), results: z.array(JudgmentResult), mark: JudgmentMark }),
    },
    /** The author of a given-up entry wrote again: its mark is `open` with no counts. */
    reopenJudgment: { req: z.object({ commandId: z.string(), key: z.string().min(1) }), res: JudgmentMark },
    addThread: {
      req: z.object({
        commandId: z.string(),
        taskId: z.string(),
        by: z.string(),
        kind: z.enum(['comment', 'note', 'system']).default('comment'),
        text: z.string().min(1),
        runId: z.string().nullable().default(null),
        ref: json.nullable().default(null),
      }),
      /** `by`: the caller the entry was recorded for, which is not always the one the request names. */
      res: z.union([z.object({ ok: z.literal(true), seq: z.number().int(), by: z.string().optional() }), Rejected]),
    },
    addInbox: {
      req: z.object({ commandId: z.string(), by: z.string(), text: z.string().min(1), channel: z.string().default('cli') }),
      res: z.object({ ok: z.literal(true), id: z.string() }),
    },
    /** media.md 4: none -> `pending`. Duplicate rule, cap check and the marking of victims are this one transaction. Host only (`server-only`). */
    mediaReserve: {
      req: z.object({
        commandId: z.string(),
        by: z.string().min(1),
        taskId: z.string(),
        runId: z.string().nullable().default(null),
        store: MediaStoreId,
        name: z.string().min(1).max(500),
        title: z.string().max(300).default(''),
        capturedBy: z.string().max(64).default('person'),
        mime: MediaMimeSchema,
        bytes: z.number().int().positive(),
        /** The hash the client announced. */
        hash: Sha256,
        durationSec: z.number().nonnegative().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        limits: MediaLimits.extend({ maxFileBytes: z.number().int().positive() }),
        storeUsage: StoreUsage,
      }),
      res: z.union([z.object({ ok: z.literal(true), artifactId: z.string(), key: z.string(), victims: z.array(MediaVictim) }), MediaRefusal]),
    },
    /** `pending` -> `stored`: the hash and size the store saw must be the announced ones. Host only. */
    mediaCommit: { req: z.object({ commandId: z.string(), artifactId: z.string(), bytes: z.number().int().nonnegative(), hash: Sha256 }), res: MediaDone },
    /** `pending` -> removed (`aborted`, shown to no reader). The object is deleted by key before. Host only. */
    mediaAbort: { req: z.object({ commandId: z.string(), artifactId: z.string(), reason: z.string().max(200) }), res: MediaDone },
    /** `stored` -> `evicting` by the cap or age rule. Host only. */
    mediaEvict: { req: z.object({ commandId: z.string(), store: MediaStoreId, limits: MediaLimits, storeUsage: StoreUsage }), res: z.union([z.object({ ok: z.literal(true), victims: z.array(MediaVictim) }), MediaRefusal]) },
    /** `evicting` -> `evicted` or `deleted` after the store deleted the object; with `lost`, `stored` -> `evicted` for an object something else removed. Host only. */
    mediaRemoved: { req: z.object({ commandId: z.string(), artifactId: z.string(), lost: z.boolean().default(false) }), res: MediaDone },
    /** `stored` -> `evicting`, ending `deleted`. Owner, coordinator or host. */
    mediaDelete: { req: z.object({ commandId: z.string(), by: z.string().min(1), artifactId: z.string() }), res: z.union([z.object({ ok: z.literal(true), artifactId: z.string(), store: z.string(), key: z.string() }), MediaRefusal]) },
    /** Sets `meta.pinned` of a `stored` artifact. Owner, coordinator or host. */
    mediaPin: { req: z.object({ commandId: z.string(), by: z.string().min(1), artifactId: z.string(), pinned: z.boolean() }), res: MediaDone },
    registerArtifact: {
      req: z.object({
        commandId: z.string(),
        /** Exactly one of `taskId` and `projectId`. A `projectId` is accepted only for kind `report` (the report of a project, not of a task). */
        taskId: z.string().optional(),
        projectId: z.string().min(1).optional(),
        /** Names an import (`import:<source>`) as the cause of the write: its `artifact.registered` event then has this actor, so the tracker and `export --since` do not count it as work on the task. Default: `ledger`. */
        origin: z.string().regex(/^import:[A-Za-z0-9._-]+$/).optional(),
        runId: z.string().nullable().default(null),
        kind: ArtifactKind,
        path: z.string().min(1),
        hash: z.string().default(''),
        meta: json.default({}),
        /** Who registers it. A p4 `change` keeps it (`meta.by`): who may mark a change list ready, and who may call a prototype a deliverable, depends on it. */
        by: z.string().min(1).optional(),
      }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected]),
    },
    /**
     * Stores one task of another system as it was (the migration entrance, roadmap MG1): its state, times, thread entries
     * (original time, role as `by`, order) and report or evidence files. `(source, sourceId)` makes it idempotent: a re-run adds only the
     * thread entries and artifacts not seen before, and moves the state forward only while the task has had no change here.
     */
    importTask: {
      req: z.object({
        commandId: z.string(),
        ...importTaskFields,
      }),
      res: z.union([
        z.object({
          ok: z.literal(true),
          id: z.string(),
          created: z.boolean(),
          state: TaskState,
          stateApplied: z.boolean(),
          threadAdded: z.number().int(),
          artifactsAdded: z.number().int(),
          /** The profile recorded in the import record (never changes after the first import). */
          profile: ImportProfile,
        }),
        Rejected,
      ]),
    },
    putProject: {
      req: z.object({
        commandId: z.string(),
        id: z.string().min(1),
        title: z.string().min(1),
        status: ProjectView.shape.status.default('planned'),
        goal: json.default({}),
        settings: ProjectSettings.default({}),
      }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected]),
    },
    putMilestone: {
      req: z.object({
        commandId: z.string(),
        id: z.string().min(1),
        projectId: z.string().min(1),
        order: z.number().int(),
        status: MilestoneView.shape.status.default('pending'),
        goal: json.default({}),
        dependsOn: z.array(z.string()).default([]),
        /** `import:<source>` marks the milestone as imported (`importedBy`). A write without it clears the mark: a person's or a session's edit ends the import's hold. */
        origin: z.string().regex(/^import:[A-Za-z0-9._-]+$/).optional(),
        /** Who writes it; kept on the `milestone.status_changed` event written when the status changes. */
        actor: z.string().default('user'),
      }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected]),
    },
    /**
     * The owner edits the name, the text and the place keys of a project (web-edit.md). `set` carries only the keys to change; every other key of the project and of its
     * `goal` stays. `expect` carries the values the caller started from for `title`, `text`, `group` and `rank`: a different stored value refuses with `stale` and writes
     * nothing (`current` holds the stored values of those keys). Tags are added and removed, so two edits of tags never collide. One `project.edited` event keeps the old
     * and the new values. The same values again change nothing.
     */
    editProject: {
      req: z.object({
        commandId: z.string(),
        id: z.string().min(1),
        actor: z.string(),
        expect: z.object({ title: z.string().optional(), text: z.string().optional(), group: z.string().nullable().optional(), rank: z.number().int().nullable().optional(), tags: z.array(z.string()).optional() }).default({}),
        set: z.object({
          title: z.string().optional(),
          text: z.string().optional(),
          group: z.string().nullable().optional(),
          addTags: z.array(z.string()).optional(),
          removeTags: z.array(z.string()).optional(),
          rank: z.number().int().nullable().optional(),
        }),
      }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), changed: z.array(z.string()) }), Rejected.extend({ current: json.optional() })]),
    },
    /**
     * The owner edits the four texts of a milestone (title, goal, deliverable, success; web-edit.md). Status, order, dependencies and the specification are untouched and the import
     * mark is cleared (an edit ends the import's hold). `expect` carries the texts the caller started from; a different stored text refuses with `stale` (`current`). One
     * `milestone.edited` event keeps the old and the new texts.
     */
    editMilestone: {
      req: z.object({
        commandId: z.string(),
        id: z.string().min(1),
        actor: z.string(),
        expect: z.object({ title: z.string().optional(), goal: z.string().optional(), deliverable: z.string().optional(), success: z.string().optional() }).default({}),
        set: z.object({ title: z.string().optional(), goal: z.string().optional(), deliverable: z.string().optional(), success: z.string().optional() }),
      }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), changed: z.array(z.string()) }), Rejected.extend({ current: json.optional() })]),
    },
    /**
     * A worker asks for a roadmap write it may not make (write-requests.md, R1). The request is an artifact of kind `request` owned by `taskId`; `op` is one of the closed
     * `RequestOp`, `args` its arguments (strict, at most 8 KB). Refused with the writer's reason when the dry-run of the arguments fails (nothing is stored), `expect-required`
     * when a `set` request does not name the stored value of every field it changes, and `request-limit` past 20 open requests of the caller. `diff` is what the write would change now.
     * The requester is the principal of the connection (the `by` of a connection's call is never read); a call of the host's own code keeps its name, which must be a caller that may file (`caller-not-allowed`
     * otherwise). A refused command is not remembered: the same
     * command id sent again is judged again on the state then (only a success is replayed).
     */
    fileRequest: {
      req: z.object({ commandId: z.string(), taskId: z.string(), by: z.string(), op: RequestOp, args: json }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), diff: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })) }), Rejected.extend({ current: json.optional() })]),
    },
    /** The owner or a coordinator refuses an `open` request with a reason (R3); the requesting task gets one note with the reason. */
    rejectRequest: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), reason: z.string().min(1).max(500) }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ current: json.optional() })]),
    },
    /**
     * The owner or a coordinator applies an `open` request (R2): the same plan the dry-run made is made again on the state stored now and written by the one writer. Answers `stale`
     * (with `current`) when the target changed after the requester looked, `not-open` when the request is not open, or the writer's reason; a refusal writes nothing and the request stays `open`.
     */
    applyRequest: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string() }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), changed: z.array(z.string()) }), Rejected.extend({ current: json.optional() })]),
    },
    /** R5: the owner or a coordinator writes directly. The request is filed on `taskId` and applied in one transaction, so the write has an owner task and a record. */
    applyDirect: {
      req: z.object({ commandId: z.string(), taskId: z.string(), by: z.string(), op: RequestOp, args: json }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), changed: z.array(z.string()) }), Rejected.extend({ current: json.optional() })]),
    },
    /**
     * D1 (decision-requests.md 3): a session files one decision for the owner on a task: the question, the context, 2 to 6 options with pros and cons, a recommendation. `decision` is
     * checked by `DecisionInput` in the ledger. A second filing while one is open on the task answers `open-decision-exists` with the open one in `existing`; nothing is written then.
     */
    fileDecision: {
      req: z.object({ commandId: z.string(), taskId: z.string(), by: z.string(), decision: json }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ existing: z.string().optional(), current: json.optional() })]),
    },
    /**
     * D2: the owner chooses an option (a letter), takes the recommendation, or answers in their own words (`answer`, kept as typed); nobody else may. Exactly one of the three; `note` goes
     * with an option only. The answer is stored in the decision only. `chosen` is null for an answer in own words.
     */
    decideDecision: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), choice: z.string().optional(), acceptRecommended: z.boolean().optional(), answer: z.string().optional(), note: z.string().max(400).optional() }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), chosen: z.string().nullable() }), Rejected.extend({ current: json.optional() })]),
    },
    /** D3: the requester or the owner withdraws an `open` decision; the owner doing it is a dismissal of a wrong request, and an optional reason (up to 200 characters) is kept with it. */
    withdrawDecision: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), reason: z.string().trim().min(1).max(200).optional() }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ current: json.optional() })]),
    },
    /**
     * F1 (feedback-requests.md 3): a session asks the owner to write about a list of documents on a task. `feedback` is checked by `FeedbackInput` in the ledger; `detail` says what does not
     * match. A second one while one is open on the task answers `open-feedback-exists` with it in `existing`.
     */
    fileFeedback: {
      req: z.object({ commandId: z.string(), taskId: z.string(), by: z.string(), feedback: json }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ existing: z.string().optional(), detail: z.array(z.string()).optional() })]),
    },
    /** F2: the owner's unsent words of one item, kept as typed; blank ends the draft. `rev`: the one of the item the words were typed on, else `stale` with what stands in `current`. */
    draftFeedback: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), item: z.string(), text: z.string(), rev: z.number().int().min(0) }),
      res: z.union([z.object({ ok: z.literal(true), rev: z.number().int(), at: z.string().nullable() }), Rejected.extend({ current: json.optional() })]),
    },
    /** F3: the owner sends the texts of one or more items, all or none. A text is added to what was sent before. `turn`: whose turn it is then. */
    sendFeedback: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), items: z.array(z.object({ item: z.string(), text: z.string(), rev: z.number().int().min(0) })).min(1).max(40) }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), seq: z.number().int(), turn: z.enum(['owner', 'requester']), revs: z.record(z.string(), z.number().int()) }), Rejected.extend({ current: json.optional() })]),
    },
    /** F4: the owner says that this is all, or the requester that it has read everything. Refused while a draft is not sent (`draft-not-sent`), and to the requester in the owner's turn (`owner-turn`). */
    closeFeedback: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), reason: z.string().trim().min(1).max(200).optional() }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ current: json.optional() })]),
    },
    /** F5: the requester takes the request back, or the owner dismisses it. What was written stays readable. */
    withdrawFeedback: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string(), reason: z.string().trim().min(1).max(200).optional() }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ current: json.optional() })]),
    },
    /** The requester, the owner or a coordinator withdraws an `open` request (R4). */
    withdrawRequest: {
      req: z.object({ commandId: z.string(), id: z.string(), by: z.string() }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string() }), Rejected.extend({ current: json.optional() })]),
    },
    /**
     * Writes several milestones in one transaction (the roadmap import). Each write is a `putMilestone`; the order of every touched project is checked once at the end (I13),
     * so a reordering is judged by its final result. The first refusal rolls the whole batch back and is the answer (`id` names the milestone).
     */
    putMilestones: {
      req: z.object({
        /** The batch's own id: the same call again answers the same result. */
        commandId: z.string(),
        writes: z
          .array(
            z.object({
              commandId: z.string(),
              id: z.string().min(1),
              projectId: z.string().min(1),
              order: z.number().int(),
              status: MilestoneView.shape.status.default('pending'),
              goal: json.default({}),
              dependsOn: z.array(z.string()).default([]),
              origin: z.string().regex(/^import:[A-Za-z0-9._-]+$/).optional(),
              actor: z.string().default('user'),
            }),
          )
          .min(1)
          .max(2000),
      }),
      res: z.union([z.object({ ok: z.literal(true), written: z.number().int() }), Rejected.extend({ id: z.string().optional(), ids: z.array(z.string()).optional() })]),
    },
    /**
     * Adds one milestone at a place in the roadmap in one transaction: the place is computed inside it (right after `after`, or at the end when `after` is null), the
     * later milestones of the project move down by one place and the new row is written, so two writers cannot take the same place and a stop cannot leave a half-moved
     * order. The same call again with the same content answers `unchanged`; with other content for an existing id it is refused (`exists-other-content`).
     * The moved milestones keep every other field, including the import mark.
     */
    insertMilestone: {
      req: z.object({
        commandId: z.string(),
        id: z.string().min(1),
        projectId: z.string().min(1),
        after: z.string().nullable().default(null),
        status: z.enum(['pending', 'active']).default('pending'),
        goal: json.default({}),
        dependsOn: z.array(z.string()).default([]),
        actor: z.string().default('user'),
      }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), order: z.number().int(), moved: z.number().int(), unchanged: z.boolean().default(false) }), Rejected]),
    },
    /** Clears `importedBy` on every milestone of the given projects, so that J4 may draft their specifications, and writes one `milestones.released` event per project (actor = the caller). Returns how many milestones were released and the project ids that do not exist. */
    releaseImported: {
      req: z.object({ commandId: z.string(), actor: z.string().default('user'), projectIds: z.array(z.string().min(1)).min(1).max(100) }),
      res: z.union([z.object({ ok: z.literal(true), released: z.number().int(), unknown: z.array(z.string()).default([]) }), Rejected]),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    get: { req: z.object({ id: z.string() }), res: TaskView.nullable() },
    /** Health signals this module owns (core 4.9): `ledger.enum_check_pending`, the enum checks that are still NOT VALID. */
    healthSignals: { req: z.object({}).default({}), res: z.array(HealthSignal) },
    find: {
      req: z.object({
        states: z.array(TaskState).optional(),
        /** Only tasks whose `nextRunAt` is empty or not later than this time. */
        dueBy: z.string().optional(),
        /** Only tasks whose `wakeAt` is set and not later than this time, earliest wake first (the dispatcher's wake step). */
        wakeDue: z.string().optional(),
        /** Only tasks of this project (the database filters, so `limit` counts matching tasks). */
        project: z.string().optional(),
        /** The order the `limit` cuts: `created_asc` (the default, oldest first) or `updated_desc` (the most recently changed first). */
        order: z.enum(['created_asc', 'updated_desc']).default('created_asc'),
        limit: z.number().int().min(1).max(1000).default(200),
        /** A list view: `body` comes back empty and `spec` and `pin` null (a reader of a list does not use them; they are most of the bytes). Everything else is as without it. */
        summary: z.boolean().default(false),
      }),
      res: z.array(TaskView),
    },
    /** How many tasks there are per project and state (a row for each pair that has tasks; `project` null for tasks without one). The count is made inside the module, so no task rows travel. */
    counts: { req: z.object({ /** Only tasks in these states (the database filters, so tasks of other states are not read). */ states: z.array(TaskState).optional() }).default({}), res: z.object({ rows: z.array(z.object({ project: z.string().nullable(), state: TaskState, n: z.number().int().min(1) })) }) },
    /** Who held each held task, read from its history (computed, never stored); `untouched` means V33 may release it. */
    holds: { req: z.object({ limit: z.number().int().min(1).max(100000).default(5000), /** Only this task (no row when it is not held). */ taskId: z.string().optional() }).default({ limit: 5000 }), res: z.object({ total: z.number().int(), rows: z.array(HoldRow) }) },
    /** The one wording of each waiting or held task (`stateLabel`, held-and-waiting.md 5), derived from its open wait and its hold; nothing is stored. */
    stateLabels: {
      req: z.object({ /** Only these tasks; default every waiting and held task. */ taskIds: z.array(z.string()).max(5000).optional() }).default({}),
      res: z.array(z.object({ taskId: z.string(), state: z.string(), words: LabelPartSchema, text: z.string() })),
    },
    transitions: { req: z.object({ taskId: z.string() }), res: z.array(TransitionRow) },
    events: { req: z.object({ afterSeq: z.number().int(), limit: z.number().int().min(1).max(1000).default(200) }), res: z.array(LedgerEventRow) },
    /**
     * The tasks the dispatcher serves that wait to start: `ready`, and every effective assignee (the task's own, else the project's, else the default) is an autonomous actor.
     * A ready task meant for a person, a session or a model is not in this queue. `since` is when the task last became ready (the time of that transition), not the time of its last write.
     */
    readyQueue: {
      req: z.object({ limit: z.number().int().min(1).max(5000).default(1000) }),
      res: z.array(z.object({ taskId: z.string(), since: z.string() })),
    },
    waits: {
      req: z.object({
        taskId: z.string().optional(),
        /** Only waits without `resolvedAt`. */
        open: z.boolean().default(false),
        /** Only open waits whose `until` is not later than this time. */
        dueBy: z.string().optional(),
        limit: z.number().int().min(1).max(1000).default(200),
      }),
      res: z.array(WaitView),
    },
    /** What the owner must do for a task, derived from its status, its open question and the workflow definition (workflow-config.md 5): no sentence is stored, the text is rendered from properties. Empty when nothing is asked. */
    attention: {
      req: z.object({ taskId: z.string().optional(), /** The milestone whose specification question is asked (a question owned by a milestone belongs to no task). */ milestoneId: z.string().optional() }).refine((r) => !!r.taskId !== !!r.milestoneId, 'give a taskId or a milestoneId'),
      res: z.object({
        items: z.array(
          z.object({
            askId: z.string().nullable(),
            /** `owner`, or `coordinator` for a question the owner is not asked yet (question-brief.md). */
            audience: z.string(),
            /** For a question whose audience is `coordinator`: why it is not put to the owner. */
            heldBack: z.string().nullable().default(null),
            need: z.enum(['decide', 'read', 'work', 'review', 'wait', 'none']),
            decision: z.string().nullable(),
            headline: z.string(),
            conclusion: z.string().nullable(),
            options: z.array(z.object({ id: z.string(), label: z.string(), consequence: z.string(), consequenceKey: z.string().default(''), consequenceVals: z.record(z.string(), z.string()).default({}), recommended: z.boolean() })),
            lines: z.array(z.string()),
          }),
        ),
      }),
    },
    /**
     * What `actor` must do (action-items.md): the open questions and the change lists ready to submit that are for that actor, as normalized items, most urgent first.
     * `actor` is an actor reference (default the owner, `person:owner`). `taskId` and `kinds` narrow the list. Derived on every call; nothing is stored.
     */
    /** AI-3 (T7): the due sweep of the dispatcher round. Each open question whose `dueAt` has passed gets its `onDue` action: `escalate` hands it to the next actor of the chain, `default` answers the `defaultOption` (reversible questions only), `cancel` cancels a question that holds no task. One failing question never stops the others; it is counted and retried next round. */
    dueActions: {
      req: z.object({}),
      res: z.object({ overdue: z.number().int(), escalated: z.number().int(), answered: z.number().int(), cancelled: z.number().int(), failed: z.number().int(), /** Due and still open after the sweep (nothing could be done, or it failed): the number a person should look at. */ stuck: z.number().int() }),
    },
    todo: {
      req: z.object({ actor: z.string().default('person:owner'), taskId: z.string().optional(), kinds: z.array(z.enum(ACTION_KIND_NAMES)).min(1).optional(), limit: z.number().int().min(1).max(1000).default(200) }),
      res: z.array(ActionItem),
    },
    asks: {
      req: z.object({ taskId: z.string().optional(), status: z.enum(['open', 'answered', 'cancelled']).optional(), limit: z.number().int().min(1).max(1000).default(200),
        /** Notices (acknowledgements) are not questions and are left out unless this is true; only a reader of the todo items wants them (AI-6b). */
        includeNotices: z.boolean().default(false),
        /** `owner`: without the open questions the owner is not asked yet (question-brief.md); every surface that puts questions to the owner reads with it. */
        audience: z.literal('owner').optional() }),
      res: z.array(AskView),
    },
    /** Is the command with this id stored? Only for the caller who made it: `null` means that the ledger does not say (another caller, or a command from before the caller was kept). It gives nothing of the result away (web-requests.md). */
    commandStored: { req: z.object({ commandId: z.string().min(1).max(200) }), res: z.object({ stored: z.boolean().nullable() }) },
    /** `statuses` reads several statuses at once, oldest first: a judgment reads `['new', 'clarifying']`, so a follow-up entry arrives with the entry it answers. */
    inbox: { req: z.object({ status: InboxView.shape.status.optional(), statuses: z.array(InboxView.shape.status).min(1).optional(), limit: z.number().int().min(1).max(1000).default(200) }), res: z.array(InboxView) },
    /** The entries of one author on one channel that were answered (`created`, `routed`, `dropped`), newest `limit`, oldest first, with what became of each and what the assistant said back. Read from the entries themselves, nothing is copied. */
    recentExchanges: { req: z.object({ by: z.string().min(1), channel: z.string().default('cli'), limit: z.number().int().min(1).max(50).default(12) }), res: z.array(RecentExchange) },
    /** The present end of a thread, or the page before `beforeSeq`, always with how many entries it leaves out. For a reader that shows a thread. */
    threadPage: { req: z.object({ taskId: z.string(), beforeSeq: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(1000).default(200) }), res: ThreadPage },
    /**
     * A walk through a thread from a position: a caller that wants all of it goes on after the last `seq` until a page is not full. An answer does not say that it is cut, so a caller
     * names its position (`afterSeq`) or its direction (`order: 'desc'`, the newest first); `thread-readers.test.ts` holds every call to that. To show a thread: `threadPage`.
     */
    thread: { req: z.object({ taskId: z.string(), afterSeq: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).default(200), order: z.enum(['asc', 'desc']).default('asc') }), res: z.array(ThreadView) },
    /** The thread entries of every task written at or after `since`, oldest sequence first (`afterSeq` pages). A read for `kim export --since`: a post writes no ledger event. */
    /** The comments of the owner (`user`) after `afterSeq` in the threads of all tasks, oldest first, each with whether its judgment is settled, and the newest entry of the log at that moment. */
    ownerComments: {
      req: z.object({ afterSeq: z.number().int().min(0), limit: z.number().int().min(1).max(1000).default(200) }),
      res: z.object({ rows: z.array(ThreadView.extend({ taskId: z.string(), settled: z.boolean() })), lastSeq: z.number().int(), lastAt: z.string() }),
    },
    threadSince: { req: z.object({ since: z.string(), afterSeq: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).default(200) }), res: z.array(ThreadView) },
    /** Which task owns each unit now (vcs-conflicts.md 3.4: the latest registration of the unit, in an owned state), read over every `change` registration, not a page of them. */
    unitOwners: {
      req: z.object({ taskId: z.string().optional() }).default({}),
      /** Each owned unit with the facts of its newest registration, so no reader pages through the `change` rows to find them (`taskId` limits the answer to one task's units). */
      res: z.object({ owners: z.array(z.object({ unitKey: z.string(), taskId: z.string(), vcs: z.string().nullable().default(null), type: z.string().nullable().default(null), ref: z.string().nullable().default(null), machine: z.string().nullable().default(null), project: z.string().nullable().default(null) })) }),
    },
    /**
     * The state of the change-authorship rollout (vcs-conflicts.md 14): the mode (`warn` records every registration it would refuse, `on` refuses, `off` does neither), the registrations
     * and would-refuse records of the last `sinceHours`, and `readyToSwitch`: mode `warn`, at least one registration seen, and none would have been refused. Counted from the stored rows, never from a thread text.
     */
    changeAuthorship: {
      req: z.object({ sinceHours: z.number().int().min(1).max(24 * 90).default(168) }).default({ sinceHours: 168 }),
      res: z.object({ mode: z.enum(['off', 'warn', 'on']), since: z.string(), registrations: z.number().int(), wouldRefuse: z.number().int(), byReason: z.record(z.string(), z.number().int()), readyToSwitch: z.boolean() }),
    },
    /** `artifacts.list` of 09 4.15.11. */
    artifactsList: {
      req: z.object({ taskId: z.string().optional(), projectId: z.string().optional(), kind: ArtifactKind.optional(), since: z.string().optional(), limit: z.number().int().min(1).max(1000).default(200) }),
      res: z.array(ArtifactView),
    },
    /**
     * The change lists the user may be asked to hand in: of every p4 `change` (the latest registration per `ref` is its state), those in `submit_ready` whose `intent` is `deliverable`
     * and whose description is not excluded by the host's list of phrases. Computed, never stored. See the p4 change rules at `registerArtifact`.
     */
    submitRequests: {
      req: z.object({ limit: z.number().int().min(1).max(500).default(100) }).default({ limit: 100 }),
      res: z.array(z.object({ ref: z.string(), taskId: z.string(), artifactId: z.string(), description: z.string(), checks: json, by: z.string(), registeredAt: ts })),
    },
    /** Every media artifact of the filter, oldest first, without a page limit (recovery reads all of them). Aborted uploads only when asked for by state. */
    mediaRows: { req: z.object({ store: z.string().optional(), taskId: z.string().optional(), states: z.array(MediaState).optional() }), res: z.array(ArtifactView) },
    /** The used-bytes rule of media.md 4 and what `kim media usage` shows. */
    mediaStatus: {
      req: z.object({ store: MediaStoreId, capBytes: z.number().int().positive(), storeUsage: StoreUsage }),
      res: MediaStatus,
    },
    /** The open questions about a plan, each with what the rule of SV3 and SV4 says about it now. Read only. */
    planQuestions: {
      req: z.object({}).default({}),
      res: z.array(
        z.object({
          askId: z.string(),
          milestoneId: z.string(),
          title: z.string(),
          projectId: z.string(),
          since: z.string(),
          /** `take`: code would take the plan; `ask`: it would be asked again, for `why`; `closed`: the milestone is not a draft any more. */
          verdict: z.enum(['take', 'ask', 'closed']),
          why: z.array(z.enum(PLAN_ASK_REASONS)),
          /** The paths whose proposed value code would take. */
          taken: z.array(z.string()),
        }),
      ),
    },
    /** The owner's answers in own words that a judgment run is to read (a wait on an open task, a milestone that is not closed), and whether it did. Words that a later answer of the same milestone replaced are not listed. */
    typedAnswers: {
      req: z.object({}).default({}),
      res: z.array(z.object({ askId: z.string(), taskId: z.string().nullable(), milestoneId: z.string().nullable(), /** The comment with the words, in the thread of the task. */ commentSeq: z.number().int().nullable(), read: z.boolean() })),
    },
    /** The marks of judgment entries, in the order of the keys; an entry nobody has settled is `open` with no counts. */
    judgmentMarks: { req: z.object({ keys: z.array(z.string().min(1)).max(1000) }), res: z.array(JudgmentMark) },
    /** What a judgment run is given to read about a task, as one snapshot. Refused when the entry is settled, the task is gone, or the wait is not open on a waiting task any more. */
    claimJudgment: {
      req: z.object({ key: z.string().min(1), taskId: z.string(), waitId: z.string().optional(), threadLimit: z.number().int().min(1).max(100) }),
      res: z.union([
        z.object({ ok: z.literal(true), read: JudgmentRead, task: TaskView, wait: WaitView.nullable(), ownerWords: z.boolean(), asks: z.array(AskView), thread: z.array(ThreadView) }),
        z.object({ ok: z.literal(false), reason: z.enum(['settled', 'task-changed']) }),
      ]),
    },
    /** `artifacts.get` of 09 4.15.11. */
    artifactsGet: { req: z.object({ id: z.string() }), res: ArtifactView.nullable() },
    /** One feedback request (feedback-requests.md 4): its list, the sent texts, whose turn it is and how much is written. The drafts are in it for the owner only. */
    feedback: {
      req: z.object({ id: z.string() }),
      res: z.object({ id: z.string(), taskId: z.string(), at: ts, turn: z.enum(['owner', 'requester']).nullable(), items: z.number().int(), written: z.number().int(), drafts: z.number().int(), request: FeedbackMeta }).nullable(),
    },
    projects: { req: z.object({ id: z.string().optional() }), res: z.array(ProjectView) },
    /**
     * The milestones whose specification is a draft that a judgment run may fill in (J4): per project the active ones, or the first open one when none is active, `draft`,
     * not done, with no open `spec_gap` question and none asked yet for this `specRev`, and either fewer than the limit of questions used or (`splitRequested`) all of them used and no split proposed for this `specRev`. Computed, never stored.
     */
    specDrafts: {
      req: z.object({ limit: z.number().int().min(1).max(200).default(20) }).default({ limit: 20 }),
      res: z.array(
        z.object({
          ownerKind: z.literal('milestone'),
          ownerId: z.string(),
          title: z.string(),
          project: z.string().nullable(),
          specRev: z.number().int(),
          spec: Spec.nullable(),
          missing: z.array(z.object({ path: z.string(), reason: z.string() })),
          risk: z.array(z.string()),
          questionsUsed: z.number().int(),
          /** The owner used its questions and is to be split: a model may `propose-split` (J4). */
          splitRequested: z.boolean(),
          /** The owner answered the last question in words alone (SV5w) and no draft has read them yet; the draft that comes next does. */
          ownerWords: z.object({ askId: z.string(), text: z.string() }).nullable(),
        }),
      ),
    },
    /** The open questions a judgment run should read for now (site `brief`): nobody has read for them, or `briefReread` says that something new was said or changed since. Computed, never stored; empty when the setting is off. */
    briefsDue: {
      req: z.object({ limit: z.number().int().min(1).max(200).default(50) }).default({ limit: 50 }),
      res: z.array(z.object({ askId: z.string(), taskId: z.string().nullable(), key: z.string() })),
    },
    /**
     * What the owner said from `since` on, newest first: their own comments (not the entries `notByOwner` lists) and the words a
     * coordinator's entry records word for word. `cut`: how many older ones did not fit.
     */
    ownerWords: {
      req: z.object({ since: z.string().min(1), limit: z.number().int().min(1).max(2000).default(1000) }),
      res: z.object({ entries: z.array(z.object({ taskId: z.string(), seq: z.number().int(), at: z.string(), words: z.array(z.string()) })), cut: z.number().int() }),
    },
    /** What there is to read before the owner is asked one question: the threads that must be read, with the comments of the owner and of coordinators in them. */
    briefReading: {
      req: z.object({ askId: z.string().min(1) }),
      res: z
        .object({
          ask: AskView,
          title: z.string(),
          about: z.record(z.string(), z.unknown()),
          searched: z.array(SearchedThread),
          source: z.string().nullable(),
          tasks: z.array(z.object({ id: z.string(), title: z.string(), state: z.string() })),
          comments: z.array(z.object({ taskId: z.string(), seq: z.number().int(), at: z.string(), by: z.enum(['owner', 'coordinator']), text: z.string(), /** The owner's own words that a coordinator's entry records word for word; only these can be quoted as the owner's answer from it. */ ownerWords: z.array(z.string()).optional() })),
          cut: z.number().int(),
          /** Pages a person can open: the attached reports and the addresses in the thread. */
          pages: z.array(z.object({ name: z.string(), url: z.string() })),
          lastThread: z.array(z.object({ by: z.string(), at: z.string(), text: z.string() })),
          /** How many entries of that thread are older than those. */
          olderThread: z.number().int().optional(),
          /** The words the ledger refuses in a sentence, so a writer can be told before it sends one. */
          words: z.object({ limitWords: z.array(z.string()), allMetWords: z.array(z.string()) }),
        })
        .nullable(),
    },
    /** What coordinators wrote near a question after `seenAt`, for a surface that answers through `transition`; the same list as `answerTodo` gives back. Empty when the setting is off. */
    writtenSince: {
      req: z.object({ askId: z.string().min(1), seenAt: ts }),
      res: z.array(z.object({ taskId: z.string(), seq: z.number().int(), at: z.string(), text: z.string() })),
    },
    /** The specification tier of a task, what a worker is to follow (inherited, merged) and whether the gate passes (core-schema 5.3b). Computed, never stored. */
    spec: {
      req: z.object({ taskId: z.string() }),
      res: z
        .object({
          tier: SpecTier,
          effective: Spec,
          gate: z.object({ pass: z.boolean(), missing: z.array(z.object({ path: z.string(), reason: z.string() })) }),
        })
        .nullable(),
    },
    /** The milestones of one project, or of every project when `projectId` is left out (one call for a list of projects). */
    milestones: { req: z.object({ projectId: z.string().optional(), /** A list view: `spec` and `pin` come back null and `goal` keeps only its `title`. */ summary: z.boolean().default(false) }), res: z.array(MilestoneView) },
    /**
     * SV20: writes one `spec_gap.stale` event for each `spec_gap` question that has been open longer than the project setting `specGapStaleDays` (default 3) and has none yet.
     * The question stays open and no state moves. The dispatcher calls it once a round; calling it again writes nothing new.
     */
    markStaleSpecGaps: { req: z.object({}).default({}), res: z.object({ marked: z.number().int().min(0), open: z.number().int().min(0) }) },
    /**
     * Compares one task of another system, given as an import request, with what the ledger stored for it (MG4 `verify`). Reads only.
     * The recorded profile decides what is expected: `history` expects the entries of the key-entry table and the result and report files.
     * Differences are typed (`code`, and `ref` naming the entry time, the file hash or the two values); the state is compared only while the
     * task has had no local change (`rev == importedRev`), because a task that went on in KimBiseo is no longer the source's state. The title and the import outcome are compared whether or not the task moved: nothing here changes them locally; a path that does must put them under the same `moved` rule.
     */
    verifyImport: {
      req: z.object(importTaskFields),
      res: z.object({
        found: z.boolean(),
        taskId: z.string().nullable(),
        profile: ImportProfile.nullable(),
        /** The task changed here after the import (its `rev` moved), so its state was not compared. */
        moved: z.boolean(),
        counts: z.object({ entriesExpected: z.number().int(), entriesStored: z.number().int(), artifactsExpected: z.number().int(), artifactsStored: z.number().int() }),
        differences: z.array(z.object({ code: z.enum(['not-imported', 'title', 'state', 'outcome', 'entry-not-imported', 'entry-missing-row', 'entry-not-in-file', 'artifact-missing']), ref: z.string().nullable() })),
      }),
    },
    ...traceOutboxOps.queries,
  },
});
