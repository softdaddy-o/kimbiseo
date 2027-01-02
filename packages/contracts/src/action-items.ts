import { z } from 'zod';
import { formatTaskId } from './task-id.js';
import { ActorRef, actorMatches, kindOf } from './actors.js';
import { RequestOp } from './request.js';
import type { AskView } from './modules/ledger.js';
import { BriefStanding, recommendOf } from './brief.js';

/**
 * Action items (docs/architecture/action-items.md): what an actor must do, as one derived read model. Nothing here is stored and nothing reads
 * a clock or a store: `todoOf` is a pure function over rows the caller has already read (unit AI-1; read only, no schema change).
 */

/** The owner report lists an item under one of these; a kind with no bucket is not listed there. */
export type OwnerBucket = 'submit' | 'review' | 'decide' | 'act';

export const ACTION_KIND_NAMES = ['decide', 'answer', 'review', 'submit', 'act', 'read', 'work', 'request', 'feedback'] as const;
export type ActionKind = (typeof ACTION_KIND_NAMES)[number];

/** The stored kinds of a question. Here, not in the ledger module, so the response schema of `todo` can name them without a circular value import; `AskKind` there is built from it. */
export const ASK_KIND_NAMES = ['direction', 'decision', 'user_action', 'result_review', 'spec_gap', 'notice'] as const;

/** The stored kinds of question that do not block a task: they belong to an owner or to a person, not to the task's state (I2 counts none of them). The one list; a new kind that must not block is one entry here. */
export const NON_BLOCKING_ASK_KINDS: readonly string[] = ['spec_gap', 'notice'];
export const blocksTask = (askKind: string): boolean => !NON_BLOCKING_ASK_KINDS.includes(askKind);
/** The stored kinds that are an acknowledgement and not a question: no reader of "open questions" may see them. `ledger.asks` leaves them out unless the caller asks for them (`includeNotices`), so a new reader is safe by default. */
export const NOTICE_ASK_KINDS: readonly string[] = ['notice'];
export const isQuestionKind = (askKind: string): boolean => !NOTICE_ASK_KINDS.includes(askKind);
/** The kinds `ledger.asks` returns when `includeNotices` is false: every known kind that is a question. */
export const QUESTION_ASK_KINDS: readonly string[] = ASK_KIND_NAMES.filter(isQuestionKind);

export interface ActionKindRow {
  /** Translation key of the label. */
  readonly labelKey: string;
  /** The label in English (the key of the translation). */
  readonly label: string;
  /** How completion is known: an answer write, a fact code observes, or an acknowledgement. */
  readonly completion: 'answered' | 'observed' | 'acked';
  /** What the actor gives: pick an option, give values, or nothing. */
  readonly input: 'choice' | 'value' | 'none';
  /** The list of the owner report this kind is shown in, or null. The one place this rule is written. */
  readonly bucket: OwnerBucket | null;
}

/** One row per kind. A new kind is one row. */
export const ACTION_KINDS = {
  decide: { labelKey: 'todo.kind.decide', label: 'Decision', completion: 'answered', input: 'choice', bucket: 'decide' },
  answer: { labelKey: 'todo.kind.answer', label: 'Specification gap', completion: 'answered', input: 'value', bucket: 'decide' },
  review: { labelKey: 'todo.kind.review', label: 'Result check', completion: 'answered', input: 'choice', bucket: 'review' },
  submit: { labelKey: 'todo.kind.submit', label: 'To submit', completion: 'observed', input: 'none', bucket: 'submit' },
  act: { labelKey: 'todo.kind.act', label: 'Your action', completion: 'answered', input: 'choice', bucket: 'act' },
  read: { labelKey: 'todo.kind.read', label: 'To read', completion: 'acked', input: 'none', bucket: null },
  work: { labelKey: 'todo.kind.work', label: 'To work on', completion: 'observed', input: 'none', bucket: null },
  /** A worker's request for a roadmap write (write-requests.md): it ends when its state is no longer `open` (applied, rejected or withdrawn), which code observes. Not listed in the owner report: that list reads questions. */
  request: { labelKey: 'todo.kind.request', label: 'Roadmap write request', completion: 'observed', input: 'none', bucket: null },
  /** A list of documents the owner writes about (feedback-requests.md): it ends when every document has a sent text or the request is closed, which code observes. */
  feedback: { labelKey: 'todo.kind.feedback', label: 'Your feedback', completion: 'observed', input: 'none', bucket: 'act' },
} as const satisfies Record<ActionKind, ActionKindRow>;

/** The kind of act each stored kind of question asks for. A `Record` over `AskKind`: a new `AskKind` without a row here is a compile error. */
export const ACTION_OF_ASK: Record<AskView['kind'], ActionKind> = {
  direction: 'decide',
  decision: 'decide',
  spec_gap: 'answer',
  result_review: 'review',
  user_action: 'act',
  notice: 'read',
};

/**
 * The one mapping from the stored kind of a question to the kind of act it asks for. A kind this build does not know (a newer row read by an older
 * build) is null: `todoOf` leaves such a row out, as the owner report always did.
 */
export function actionKindOfAsk(askKind: string): ActionKind | null {
  return Object.hasOwn(ACTION_OF_ASK, askKind) ? ACTION_OF_ASK[askKind as AskView['kind']] : null;
}

/** The actor of `todoOf` that means "everyone": every item of every actor (a read for the owner and a coordinator; the ledger refuses it to others). */
export const ALL_ACTORS = 'all';

/** The owners of the installation. Until a setting says otherwise, the owner is one person. */
export const DEFAULT_OWNERS: readonly ActorRef[] = ['person:owner'];
/** Any person: as the actor of a to-do query it gives the ready tasks that are open to any person and do not name the owner. */
export const ANY_PERSON: ActorRef = 'person:*';

/** Who gets a question the owner is not asked yet (question-brief.md): the coordinators, as one actor. It is only read; a coordinator answers for the owner as before. */
export const COORDINATOR_ACTOR: ActorRef = 'person:coordinator';

/** One list of actors in the settings: valid references, never empty, at most as many as an assignee set (a list that is absent means the default). */
const ActorRefList = z.array(ActorRef).min(1).max(8);
/** `ProjectSettings.actors` (AI-6a): structure and defaults only. Nothing is written by the code; a project names its own actors. */
export const ActorSettingsInput = z.object({ owners: ActorRefList, submitters: ActorRefList, escalation: ActorRefList }).partial().strict();

/** The facts `actorsOf` reads. */
export interface ActorSettings {
  /** Who the owner-class audience resolves to. Default `DEFAULT_OWNERS`. */
  owners?: readonly ActorRef[];
  /** Who submits change lists. Default: the owners. */
  submitters?: readonly ActorRef[];
  /** The chain a due `escalate` walks. Read and shown; acting on it waits for the decision of who may answer an unaddressed question (action-items-ai6.md, open 1). */
  escalation?: readonly ActorRef[];
}

/**
 * Who an item is for. A stored actor wins; else the audience class resolves through the settings. Never empty (AI1).
 * Only the classes this unit needs are resolved; the `assignee` and `reviewer` classes arrive with the unit that reads assignees.
 */
export function actorsOf(item: { storedActor?: ActorRef | null; audience: 'owner' | 'submit' }, settings: ActorSettings = {}): readonly ActorRef[] {
  if (item.storedActor) return [item.storedActor];
  const owners = settings.owners && settings.owners.length > 0 ? settings.owners : DEFAULT_OWNERS;
  if (item.audience === 'submit') return settings.submitters && settings.submitters.length > 0 ? settings.submitters : owners;
  return owners;
}

export const TargetRef = z.object({ type: z.enum(['change', 'report', 'artifact', 'ask', 'task', 'link']), ref: z.string(), label: z.string().optional() });
export type TargetRef = z.infer<typeof TargetRef>;

export const ActionOption = z.object({ id: z.string(), recommended: z.boolean() });
export type ActionOption = z.infer<typeof ActionOption>;

/** Where an item comes from: the row it is derived from, with the facts a surface needs to show it. */
/** What the owner's words alone do on a question (action-items.md 3.1): back to work with them, read by a judgment run, given to the next run, read by the drafting run, or nothing (a notice is seen, not answered). */
export const WORDS_USES = ['review', 'wait', 'question', 'spec'] as const;
export type WordsUse = (typeof WORDS_USES)[number];
export function wordsUseOfAsk(ask: { kind: AskView['kind']; decision?: string | null }): WordsUse | undefined {
  if (ask.kind === 'notice') return undefined;
  if (ask.kind === 'result_review') return 'review';
  if (ask.kind === 'spec_gap') return 'spec';
  return ask.decision === 'escalation' || ask.decision === 'vcs-conflict' ? 'wait' : 'question';
}

export const ActionOrigin = z.discriminatedUnion('source', [
  /** `words` says what the owner's words alone do on this question (`wordsUseOfAsk`), so a page needs no kind or decision to tell the owner. */
  z.object({ source: z.literal('ask'), askId: z.string(), askKind: z.enum(ASK_KIND_NAMES), words: z.enum(WORDS_USES).optional(), ownerKind: z.enum(['task', 'milestone']).nullable(), ownerId: z.string().nullable(), question: z.string(), options: z.array(z.string()) }),
  z.object({ source: z.literal('change'), ref: z.string(), description: z.string(), registeredAt: z.string() }),
  z.object({ source: z.literal('task'), taskId: z.string(), state: z.enum(['ready', 'running']) }),
  z.object({ source: z.literal('request'), requestId: z.string(), op: RequestOp, by: z.string(), target: z.string(), targetTitle: z.string().optional() }),
  /** A decision a session filed for the owner (decision-requests.md 2): the question and the lettered options, so a surface shows them without a second read. */
  z.object({ source: z.literal('decision'), decisionId: z.string(), by: z.string(), question: z.string(), options: z.array(z.object({ id: z.string(), label: z.string() })), recommend: z.string().nullable() }),
  /** A feedback request (feedback-requests.md): what it asks for and how many of its documents have a sent text or a draft. */
  z.object({ source: z.literal('feedback'), feedbackId: z.string(), by: z.string(), title: z.string(), items: z.number().int(), written: z.number().int(), drafts: z.number().int() }),
]);
export type ActionOrigin = z.infer<typeof ActionOrigin>;

/** The derived item (action-items.md 2.2). This schema is the authority for its shape; the query `ledger.todo` returns it. */
export const ActionItem = z.object({
  /** `ask:<askId>` or `change:<ref>`. */
  id: z.string(),
  kind: z.enum(ACTION_KIND_NAMES),
  actors: z.array(ActorRef),
  taskId: z.string().nullable(),
  /** The task title, the milestone title for a milestone question, else the subject of the question. */
  title: z.string(),
  targets: z.array(TargetRef),
  input: z.discriminatedUnion('type', [z.object({ type: z.literal('choice'), options: z.array(ActionOption) }), z.object({ type: z.literal('value') }), z.object({ type: z.literal('none') })]),
  /** When the item appeared: the question's creation time, or the registration time of the change list. */
  since: z.string(),
  /** The priority of the task, or of the best task of the milestone; 0 when unknown. */
  priority: z.number(),
  origin: ActionOrigin,
  /** When the item falls due and what the dispatcher then does; null when it never does (AI-3). */
  dueAt: z.string().nullable().default(null),
  onDue: z.enum(['escalate', 'default', 'cancel']).nullable().default(null),
  defaultOption: z.string().nullable().default(null),
  /** False when the answer cannot be taken back: a surface asks for a second confirmation (AI-5). A derived item (`submit`, `work`) has no answer, so it is true. */
  reversible: z.boolean().default(true),
  /** The project of the task (or of the milestone) the item belongs to; null when it has none (AI-6a). */
  projectId: z.string().nullable().default(null),
  /** What the last reading for this question found and why it is not put to the owner now (`gaps`; empty: it is); null for an item that needs no reading, or when the setting is off. */
  brief: BriefStanding.nullable().default(null),
});
export type ActionItem = z.infer<typeof ActionItem>;

/** What `todoOf` reads. A missing source is left out: the items of that source are absent, never "none". */
export interface TodoInput {
  actor: ActorRef;
  settings?: ActorSettings;
  tasks: ReadonlyArray<{ id: string; title: string; priority: number; milestone?: string | null; project?: string | null }>;
  /** Without the milestones (their source failed) a milestone question shows its owner id and has priority 0. */
  milestones?: ReadonlyArray<{ id: string; goal: Record<string, unknown>; projectId?: string | null }>;
  /** `settings.actors` of each project by project id (AI-6a). An item resolves its actors through the project of its task, or of its milestone; none given means `settings`. */
  projectSettings?: Readonly<Record<string, ActorSettings>>;
  asks?: readonly AskView[];
  /** By question id, when questions are held back until they were read for (question-brief.md). A question with a gap is an item of `COORDINATOR_ACTOR`, not of the owners. */
  standings?: Readonly<Record<string, BriefStanding>>;
  submits?: ReadonlyArray<{ ref: string; taskId: string; description: string; registeredAt: string }>;
  /** Tasks that are `ready` or `running` with their effective assignees (AI-6c). The `work` items come from these; a task whose assignees are all autonomous gives none. */
  works?: ReadonlyArray<{ taskId: string; state: 'ready' | 'running'; assignees: readonly string[]; since: string }>;
  /** The `open` requests for a roadmap write (artifacts of kind `request`). The `request` items come from these. */
  requests?: ReadonlyArray<{ id: string; taskId: string; op: RequestOp; by: string; target: string; targetTitle?: string; since: string }>;
  /** The `open` decisions (artifacts of kind `decision`). The `decide` items of source `decision` come from these, always for the owners of the task's project. */
  decisions?: ReadonlyArray<{ id: string; taskId: string; by: string; question: string; options: ReadonlyArray<{ id: string; label: string }>; recommend: string | null; reversible: boolean; since: string }>;
  /** The open feedback requests whose turn is the owner's (artifacts of kind `feedback`), one item each. */
  feedbacks?: ReadonlyArray<{ id: string; taskId: string; by: string; title: string; items: number; written: number; drafts: number; since: string }>;
}

/** The title a goal object carries, else `fallback`. The one copy; reports use it too. */
export const goalTitle = (goal: Record<string, unknown>, fallback: string): string => (typeof goal.title === 'string' && goal.title !== '' ? goal.title : fallback);

/**
 * The open items of `actor`. Questions come first, most urgent first (priority of the task, a milestone question by its best task, then oldest first,
 * then id); change lists after them, by priority, then oldest first, then ref. Each source keeps its own order, so a list per kind is a filter.
 */
export function todoOf(input: TodoInput): ActionItem[] {
  const { tasks } = input;
  const titleOf = new Map(tasks.map((t) => [t.id, t.title]));
  const priorityOf = new Map(tasks.map((t) => [t.id, t.priority]));
  const mine = (actors: readonly ActorRef[]): boolean => input.actor === ALL_ACTORS || actors.some((e) => actorMatches(e, input.actor));
  const projectOfTask = new Map(tasks.map((t) => [t.id, t.project ?? null]));
  const settingsOf = (projectId: string | null): ActorSettings | undefined => (projectId !== null ? input.projectSettings?.[projectId] : undefined) ?? input.settings;
  const out: ActionItem[] = [];

  if (input.asks) {
    const ms = new Map((input.milestones ?? []).map((m) => [m.id, m]));
    const milestonePriority = (id: string): number => (!input.milestones ? 0 : tasks.filter((t) => t.milestone === id).reduce((m, t) => Math.max(m, t.priority), 0));
    const asks: ActionItem[] = [];
    for (const a of input.asks) {
      if (a.status !== 'open') continue;
      const kind = actionKindOfAsk(a.kind);
      const own = a.ownerKind === 'milestone' && a.ownerId !== null;
      const projectId = own ? (ms.get(a.ownerId as string)?.projectId ?? null) : a.taskId ? (projectOfTask.get(a.taskId) ?? null) : null;
      const brief = input.standings?.[a.id] ?? null;
      const actors: readonly ActorRef[] = a.assignee ? [a.assignee] : brief !== null && brief.gaps.length > 0 ? [COORDINATOR_ACTOR] : actorsOf({ audience: 'owner' }, settingsOf(projectId));
      if (kind === null || !mine(actors)) continue;
      asks.push({
        id: `ask:${a.id}`,
        kind,
        actors: [...actors],
        taskId: a.taskId,
        title: own ? goalTitle(ms.get(a.ownerId as string)?.goal ?? {}, a.ownerId as string) : a.taskId ? (titleOf.get(a.taskId) ?? formatTaskId(a.taskId)) : a.subject,
        targets: (a.targets ?? []).map((t) => ({ ...t })),
        input: ACTION_KINDS[kind].input === 'choice' ? { type: 'choice', options: a.options.map((id) => ({ id, recommended: recommendOf({ recommend: a.recommend, brief: brief?.brief }) === id })) } : ACTION_KINDS[kind].input === 'value' ? { type: 'value' } : { type: 'none' },
        since: a.createdAt,
        priority: own ? milestonePriority(a.ownerId as string) : a.taskId ? (priorityOf.get(a.taskId) ?? 0) : 0,
        origin: { source: 'ask', askId: a.id, askKind: a.kind, words: wordsUseOfAsk(a), ownerKind: a.ownerKind ?? null, ownerId: a.ownerId ?? null, question: a.question, options: a.options },
        dueAt: a.dueAt ?? null,
        onDue: a.onDue ?? null,
        defaultOption: a.defaultOption ?? null,
        reversible: a.reversible !== false,
        projectId,
        brief,
      });
    }
    asks.sort((a, b) => b.priority - a.priority || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    out.push(...asks);
  }

  if (input.submits) {
    {
      const rows = input.submits
        .filter((s) => mine(actorsOf({ audience: 'submit' }, settingsOf(projectOfTask.get(s.taskId) ?? null))))
        .map((s): ActionItem => {
          const actors = actorsOf({ audience: 'submit' }, settingsOf(projectOfTask.get(s.taskId) ?? null));
          return {
          id: `change:${s.ref}`,
          kind: 'submit',
          actors: [...actors],
          taskId: s.taskId,
          title: titleOf.get(s.taskId) ?? formatTaskId(s.taskId),
          targets: [{ type: 'change', ref: s.ref }],
          input: { type: 'none' },
          since: s.registeredAt,
          priority: priorityOf.get(s.taskId) ?? 0,
          origin: { source: 'change', ref: s.ref, description: s.description, registeredAt: s.registeredAt },
          dueAt: null,
          onDue: null,
          defaultOption: null,
          reversible: true,
          projectId: projectOfTask.get(s.taskId) ?? null, brief: null,
          };
        })
        .sort((a, b) => b.priority - a.priority || a.since.localeCompare(b.since) || (a.origin as { ref: string }).ref.localeCompare((b.origin as { ref: string }).ref));
      out.push(...rows);
    }
  }
  if (input.works) {
    const rows: ActionItem[] = [];
    // A task that has an open question is in the list with that question, or waits for a coordinator: it is not listed a second time as work.
    const asked = new Set((input.asks ?? []).filter((a) => a.status === 'open' && a.kind !== 'notice' && a.taskId).map((a) => a.taskId as string));
    for (const w of input.works) {
      if (asked.has(w.taskId)) continue;
      // W1: the actors that are not autonomous; a task served by KimBiseo itself gives no item.
      const actors = w.assignees.filter((e) => kindOf(e)?.autonomous !== true);
      const owner = DEFAULT_OWNERS.includes(input.actor);
      // A running task has somebody on it already, so it is no work for the owner to take.
      if (w.state === 'running' && (owner || input.actor === ANY_PERSON)) continue;
      // The owner's list holds the work given to the owner by name. Work open to any person is the list of `ANY_PERSON`, where a task that names the owner is left out.
      if (owner ? !actors.includes(input.actor) : actors.length === 0 || !mine(actors) || (input.actor === ANY_PERSON && actors.some((e) => DEFAULT_OWNERS.includes(e)))) continue;
      rows.push({
        id: `work:${w.taskId}`,
        kind: 'work',
        actors,
        taskId: w.taskId,
        title: titleOf.get(w.taskId) ?? formatTaskId(w.taskId),
        targets: [],
        input: { type: 'none' },
        since: w.since,
        priority: priorityOf.get(w.taskId) ?? 0,
        origin: { source: 'task', taskId: w.taskId, state: w.state },
        dueAt: null,
        onDue: null,
        defaultOption: null,
        reversible: true,
        projectId: projectOfTask.get(w.taskId) ?? null, brief: null,
      });
    }
    rows.sort((a, b) => b.priority - a.priority || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    out.push(...rows);
  }
  if (input.requests) {
    const rows: ActionItem[] = [];
    for (const r of input.requests) {
      const projectId = projectOfTask.get(r.taskId) ?? null;
      // The owners of the task's project decide a request (the settings the other owner-class items use).
      const actors = actorsOf({ audience: 'owner' }, settingsOf(projectId));
      if (!mine(actors)) continue;
      rows.push({
        id: `request:${r.id}`,
        kind: 'request',
        actors: [...actors],
        taskId: r.taskId,
        title: `${r.op} ${r.target}`,
        targets: [{ type: 'artifact', ref: r.id }],
        input: { type: 'none' },
        since: r.since,
        priority: priorityOf.get(r.taskId) ?? 0,
        origin: { source: 'request', requestId: r.id, op: r.op, by: r.by, target: r.target, ...(r.targetTitle ? { targetTitle: r.targetTitle } : {}) },
        dueAt: null,
        onDue: null,
        defaultOption: null,
        reversible: true,
        projectId, brief: null,
      });
    }
    rows.sort((a, b) => b.priority - a.priority || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    out.push(...rows);
  }
  if (input.decisions) {
    const rows: ActionItem[] = [];
    for (const d of input.decisions) {
      const projectId = projectOfTask.get(d.taskId) ?? null;
      // A decision is the owner's by definition (decision-requests.md 2, point 7): always the owners of the task's project, whatever the task's own assignees are.
      const actors = actorsOf({ audience: 'owner' }, settingsOf(projectId));
      if (!mine(actors)) continue;
      rows.push({
        id: `decision:${d.id}`,
        kind: 'decide',
        actors: [...actors],
        taskId: d.taskId,
        title: titleOf.get(d.taskId) ?? d.question,
        targets: [{ type: 'artifact', ref: d.id }],
        input: { type: 'choice', options: d.options.map((o) => ({ id: o.id, recommended: d.recommend === o.id })) },
        since: d.since,
        priority: priorityOf.get(d.taskId) ?? 0,
        origin: { source: 'decision', decisionId: d.id, by: d.by, question: d.question, options: d.options.map((o) => ({ id: o.id, label: o.label })), recommend: d.recommend },
        dueAt: null,
        onDue: null,
        defaultOption: null,
        reversible: d.reversible,
        projectId, brief: null,
      });
    }
    rows.sort((a, b) => b.priority - a.priority || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    out.push(...rows);
  }
  if (input.feedbacks) {
    const rows: ActionItem[] = [];
    for (const f of input.feedbacks) {
      const projectId = projectOfTask.get(f.taskId) ?? null;
      const actors = actorsOf({ audience: 'owner' }, settingsOf(projectId));
      if (!mine(actors)) continue;
      rows.push({
        id: `feedback:${f.id}`,
        kind: 'feedback',
        actors: [...actors],
        taskId: f.taskId,
        title: f.title,
        targets: [{ type: 'artifact', ref: f.id }],
        input: { type: 'none' },
        since: f.since,
        priority: priorityOf.get(f.taskId) ?? 0,
        origin: { source: 'feedback', feedbackId: f.id, by: f.by, title: f.title, items: f.items, written: f.written, drafts: f.drafts },
        dueAt: null,
        onDue: null,
        defaultOption: null,
        reversible: true,
        projectId, brief: null,
      });
    }
    rows.sort((a, b) => b.priority - a.priority || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    out.push(...rows);
  }
  return out;
}

/** The lists of the owner report: the items whose kind has that bucket, in the order `todoOf` returned them. */
export function ownerBuckets(items: readonly ActionItem[]): Record<OwnerBucket, ActionItem[]> {
  const out: Record<OwnerBucket, ActionItem[]> = { submit: [], review: [], decide: [], act: [] };
  for (const i of items) {
    const b = ACTION_KINDS[i.kind].bucket;
    if (b) out[b].push(i);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// AI-3: what an opened question may carry, and what the due sweep does

/** The fields of a question that AI-3 adds. All optional: a question without them behaves as before. */
export interface AskActionFields {
  assignee?: string | null;
  dueAt?: string | null;
  onDue?: 'escalate' | 'default' | 'cancel' | null;
  defaultOption?: string | null;
  options?: readonly string[];
  reversible?: boolean;
}

export type AskActionFlaw = 'ask-assignee-not-allowed' | 'ask-assignee-invalid' | 'ask-due-needs-action' | 'ask-default-needs-option' | 'ask-default-not-reversible' | 'ask-due-invalid' | 'ask-due-in-past' | 'ask-default-not-allowed' | 'ask-action-not-allowed' | 'ask-subject-reserved';

/**
 * AI1 and AI2 for one question, as one pure function. `mayAssign` is false for a run: a run may set `targets` and `dueAt`, and `escalate` as the action of
 * `dueAt` (the one action that cannot answer for anyone); it may not name an `assignee`, a `defaultOption`, or the actions `default` and `cancel`. The owner, a
 * coordinator and code pass true. `nowMs` (when given) refuses a `dueAt` that is not in the future. Returns the first flaw, else null.
 */
export function askActionFlaw(f: AskActionFields, mayAssign: boolean, nowMs?: number): AskActionFlaw | null {
  if (!mayAssign) {
    if (f.defaultOption !== undefined && f.defaultOption !== null) return 'ask-default-not-allowed';
    if (f.onDue === 'default' || f.onDue === 'cancel') return 'ask-action-not-allowed';
  }
  if (f.assignee !== undefined && f.assignee !== null) {
    if (!mayAssign) return 'ask-assignee-not-allowed';
    if (!ActorRef.safeParse(f.assignee).success || kindOf(f.assignee) === undefined) return 'ask-assignee-invalid';
  }
  if (f.dueAt !== undefined && f.dueAt !== null) {
    if (Number.isNaN(Date.parse(f.dueAt))) return 'ask-due-invalid';
    if (nowMs !== undefined && Date.parse(f.dueAt) <= nowMs) return 'ask-due-in-past';
    if (!f.onDue) return 'ask-due-needs-action';
  }
  if (f.onDue === 'default') {
    if (!f.defaultOption || !(f.options ?? []).includes(f.defaultOption)) return 'ask-default-needs-option';
    if (f.reversible === false) return 'ask-default-not-reversible';
  }
  return null;
}

/**
 * May the dispatcher answer this question with its default? Reversibility is decided here, in code, from what the question is, and not taken from the producer's own
 * `reversible` flag alone: only a plain choice between options (kind `direction` or `decision`, asked by a run, not a policy or result question) can be answered by default,
 * and the default must still be one of its options.
 */
export function defaultAnswerable(ask: { kind: string; decision: string | null; subject: string; reversible: boolean; options: readonly string[]; defaultOption: string | null }): boolean {
  if (!ask.reversible || !ask.defaultOption || !ask.options.includes(ask.defaultOption)) return false;
  if (ask.kind !== 'direction' && ask.kind !== 'decision') return false;
  if (ask.decision !== null && ask.decision !== 'run-question') return false;
  return !ask.subject.startsWith('policy:');
}

/** What the due sweep does with one overdue question (T7). Pure: `chain` is `settings.actors.escalation`, empty when none is configured. */
export type DueAction = { do: 'none' } | { do: 'escalate'; to: ActorRef; dueAt: string } | { do: 'default'; option: string } | { do: 'cancel' };

export function dueActionOf(ask: { assignee: string | null; createdAt: string; dueAt: string | null; onDue: 'escalate' | 'default' | 'cancel' | null; defaultOption: string | null; reversible: boolean; kind?: string; decision?: string | null; subject?: string; options?: readonly string[] }, chain: readonly ActorRef[], nowMs: number): DueAction {
  if (!ask.dueAt || !ask.onDue || Date.parse(ask.dueAt) > nowMs) return { do: 'none' };
  if (ask.onDue === 'cancel') return { do: 'cancel' };
  if (ask.onDue === 'default') return defaultAnswerable({ kind: ask.kind ?? '', decision: ask.decision ?? null, subject: ask.subject ?? '', reversible: ask.reversible, options: ask.options ?? [], defaultOption: ask.defaultOption }) ? { do: 'default', option: ask.defaultOption! } : { do: 'none' };
  const at = chain.indexOf(ask.assignee ?? DEFAULT_OWNERS[0]!);
  const next = at >= 0 ? chain[at + 1] : undefined;
  if (!next) return { do: 'none' };
  const span = Math.max(1000, Date.parse(ask.dueAt) - Date.parse(ask.createdAt));
  return { do: 'escalate', to: next, dueAt: new Date(nowMs + span).toISOString() };
}

// ---------------------------------------------------------------------------------------------
// AI-4: who a caller is as an actor

/**
 * The actor a caller stands for, from the caller name the ledger binds (caller-identity.md): the owner and a coordinator stand for `person:owner`,
 * a session for `session:<guid>`. A declared session (a GUID the caller names, not proven by a credential) stands for an actor only when `declared` is true, which
 * is for reading a list: acting (answering, handing over) needs a proven principal (direction.md S4). The owner is not defined here: who is the owner is the code
 * of `isOwnerActor` (user and coordinator), and `owners` only names the actor the read model shows for it.
 */
export function actorOfCaller(caller: string, o: { declared?: boolean; owners?: readonly ActorRef[] } = {}): ActorRef | null {
  if (caller === 'user' || /^coordinator:./.test(caller)) return (o.owners && o.owners.length > 0 ? o.owners : DEFAULT_OWNERS)[0]!;
  const m = (o.declared ? /^(?:session|declared):(.+)$/ : /^session:(.+)$/).exec(caller);
  return m ? `session:${m[1]}` : null;
}

/** The id of the stored question behind an item id (`ask:<id>`), else null: `change:` and other derived items have no row to answer. */
export const askIdOfItem = (itemId: string): string | null => (itemId.startsWith('ask:') && itemId.length > 4 ? itemId.slice(4) : null);
/** The id of the decision behind an item id (`decision:<id>`), else null: the one answer path of a decision is `decideDecision`. */
export const decisionIdOfItem = (itemId: string): string | null => (itemId.startsWith('decision:') && itemId.length > 9 ? itemId.slice(9) : null);
