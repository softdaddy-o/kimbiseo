// The ledger's data: collection schemas, the transition table, evidence schemas and defaults.
// The code that decides and applies transitions (decide.ts, index.ts) reads these tables; it does not
// repeat their facts. Every row of TRANSITION_TABLE has at least one test (test/transitions.test.ts).
import { z } from 'zod';
import type { CollectionSchema } from '@kimbiseo/contracts';
import { ABILITIES, AbilitySchema, StoredConflictSchema, UnitType } from '@kimbiseo/contracts';
import { actorMatches, actorOfCaller, Assignees, HoldDecider, OnExpire, PROJECT_TRANSITIONS, WaitKind, isHumanActor, projectMayChange, rowVersionField, traceOutboxSchema } from '@kimbiseo/contracts';
export { PROJECT_TRANSITIONS, projectMayChange };
import type { TaskState, TransitionEvent, WorkflowActorClass } from '@kimbiseo/contracts';

// ---------------------------------------------------------------------------------------------
// Configuration

export interface RetryPolicy {
  baseMs: number;
  capMs: number;
  maxAttempts: number;
}
export const DEFAULT_RETRY: RetryPolicy = { baseMs: 5 * 60_000, capMs: 60 * 60_000, maxAttempts: 3 };

export interface WaitPolicy {
  /** Lower bound of a wait's `span` (09 5.2 `spanMin`). */
  spanMinMs: number;
  /** Lower bound of the time until a wait goes to the user (`escalateMin`). */
  escalateMinMs: number;
  /** Lower bound of a judgment wait's `span` (`judgmentSpanMin`). */
  judgmentSpanMinMs: number;
}
export const DEFAULT_WAIT_POLICY: WaitPolicy = { spanMinMs: 15 * 60_000, escalateMinMs: 24 * 60 * 60_000, judgmentSpanMinMs: 60 * 60_000 };

/**
 * What V10/V11 do when a failed run has no retry left.
 * `reject` is the first slice's behavior (the caller holds the task, V15). `judgment` is the final one (V11).
 * The first slice still runs with `reject`; the switch to `judgment` belongs to the milestone that adds judgment runs (M6).
 */
/** What a run end does when no retry is left: `judgment` is V11. `reject` refuses the run end (`retry-exhausted`) for a ledger used without a dispatcher; the dispatcher needs `judgment`, since code never holds a task. */
export type Exhaustion = 'reject' | 'judgment';

export interface LedgerConfig {
  retry: RetryPolicy;
  waits: WaitPolicy;
  exhaustion: Exhaustion;
  /** V4 of a dispatcher start re-reads the task and project and refuses a non-`kim` executor (occupancy-v2.md 3.0). On unless `false`. */
  executorGuard?: boolean;
}
// `judgment` by default: a dispatcher has no other way out once the retries are used (code never holds a task, held-and-waiting.md).
export const DEFAULT_CONFIG: LedgerConfig = { retry: DEFAULT_RETRY, waits: DEFAULT_WAIT_POLICY, exhaustion: 'judgment' };

// ---------------------------------------------------------------------------------------------
// Collection schemas (09 5.1)

const enums = {
  state: ['backlog', 'ready', 'running', 'waiting', 'held', 'done'],
  waitKind: WaitKind.options,
  onExpire: OnExpire.options,
};

export const ledgerSchema: CollectionSchema[] = [
  {
    name: 'tasks',
    // The number of a task is assigned by the database (docs/architecture/task-ids.md); code handles it as a decimal string.
    idKind: 'serial',
    fields: {
      state: { type: 'string', enum: enums.state },
      executor: { type: 'string', enum: ['kim', 'external', 'session'], nullable: true },
      /** A1: who is asked to perform the task, a JSON array of actor references (assignee-model.md 1.2); null inherits. `executor` above is always null since schema 14 (dropped in schema 15). */
      assignees: { type: 'json', nullable: true },
      wakeAt: { type: 'timestamp', nullable: true },
      wakeEverySec: { type: 'int', nullable: true },
      wakeNote: { type: 'string', nullable: true },
      /** Installation properties of the workflow definition (workflow-config.md 1.2), by name; written only by a manual route. */
      props: { type: 'json', nullable: true },
      rev: { type: 'int' },
      lane: { type: 'string', enum: ['fast', 'normal'] },
      priority: { type: 'int' },
      title: { type: 'string' },
      body: { type: 'json' },
      ack: { type: 'string', enum: ['auto', 'user'] },
      tier: { type: 'string', enum: ['small', 'large'] },
      nextStep: { type: 'json', nullable: true },
      nextRunAt: { type: 'timestamp', nullable: true },
      blockedBy: { type: 'json' },
      needs: { type: 'json' },
      project: { type: 'string', nullable: true },
      origin: { type: 'string' },
      heldFrom: { type: 'string', nullable: true },
      heldAt: { type: 'timestamp', nullable: true },
      importOutcome: { type: 'string', enum: ['succeeded', 'failed', 'cancelled', 'abandoned'], nullable: true },
      holdUntil: { type: 'timestamp', nullable: true },
      runId: { type: 'string', nullable: true },
      // Specification (core-schema 5.3b). Nullable in the table so that a column added to rows written before SP1 reads as null; `view()` gives the defaults.
      kind: { type: 'string', nullable: true },
      milestone: { type: 'string', nullable: true },
      spec: { type: 'json', nullable: true },
      specRev: { type: 'int', nullable: true },
      specState: { type: 'string', enum: ['draft', 'proposed', 'approved'], nullable: true },
      pin: { type: 'json', nullable: true },
      createdAt: { type: 'timestamp' },
      updatedAt: { type: 'timestamp' },
    },
    indexes: [['state'], ['nextRunAt'], ['project'], ['wakeAt']],
  },
  {
    name: 'waits',
    fields: {
      taskId: { type: 'intid' },
      taskRev: { type: 'int' },
      kind: { type: 'string', enum: enums.waitKind },
      on: { type: 'json' },
      createdAt: { type: 'timestamp' },
      span: { type: 'int' },
      until: { type: 'timestamp' },
      escalateAfter: { type: 'timestamp' },
      onExpire: { type: 'string', enum: enums.onExpire },
      extendCount: { type: 'int' },
      wakeKey: { type: 'string' },
      label: { type: 'string' },
      resolvedAt: { type: 'timestamp', nullable: true },
      resolution: { type: 'string', enum: ['met', 'expired', 'cancelled'], nullable: true },
    },
    indexes: [['taskId'], ['until']],
  },
  {
    name: 'asks',
    fields: {
      // Null for a question owned by a milestone (`ownerKind='milestone'`).
      taskId: { type: 'intid', nullable: true },
      kind: { type: 'string', enum: ['direction', 'decision', 'user_action', 'result_review', 'spec_gap', 'notice'] },
      ownerKind: { type: 'string', enum: ['task', 'milestone'], nullable: true },
      ownerId: { type: 'string', nullable: true },
      // The paths of a `spec_gap` question with the value each recommends (SP1b).
      items: { type: 'json', nullable: true },
      subject: { type: 'string' },
      question: { type: 'string' },
      options: { type: 'json' },
      recommend: { type: 'string', nullable: true },
      reversible: { type: 'bool' },
      status: { type: 'string', enum: ['open', 'answered', 'cancelled'] },
      createdAt: { type: 'timestamp' },
      answeredAt: { type: 'timestamp', nullable: true },
      answer: { type: 'json', nullable: true },
      answeredBy: { type: 'string', nullable: true },
      fromWait: { type: 'json', nullable: true },
      decision: { type: 'string', nullable: true },
      conclusion: { type: 'json', nullable: true },
      // AI-3 (action-items.md 2.1). All nullable: null is "for the owners", "no targets", "never due".
      assignee: { type: 'string', nullable: true },
      targets: { type: 'json', nullable: true },
      dueAt: { type: 'timestamp', nullable: true },
      onDue: { type: 'string', enum: ['escalate', 'default', 'cancel'], nullable: true },
      defaultOption: { type: 'string', nullable: true },
      // AI-6: the key of a `notice`. A key is spent once any question of the task carries it (unique with the task; a null never collides).
      noticeKey: { type: 'string', nullable: true },
      // What the last reading for the question found (question-brief.md); null: nobody has read for it. Who sees the question is derived from it.
      brief: { type: 'json', nullable: true },
    },
    indexes: [['taskId']],
    unique: [['taskId', 'noticeKey']],
  },
  {
    name: 'inbox',
    fields: {
      at: { type: 'timestamp' },
      by: { type: 'string' },
      text: { type: 'string' },
      channel: { type: 'string' },
      status: { type: 'string', enum: ['new', 'clarifying', 'routed', 'created', 'dropped'] },
      taskId: { type: 'intid', nullable: true },
      runId: { type: 'string', nullable: true },
      reply: { type: 'string', nullable: true },
      reason: { type: 'string', nullable: true },
    },
    indexes: [['status'], ['by']],
  },
  {
    name: 'thread',
    kind: 'log',
    fields: {
      v: rowVersionField,
      taskId: { type: 'intid' },
      at: { type: 'timestamp' },
      by: { type: 'string' },
      kind: { type: 'string', enum: ['comment', 'note', 'system', 'decision', 'question', 'answer', 'result'] },
      text: { type: 'string' },
      runId: { type: 'string', nullable: true },
      ref: { type: 'json', nullable: true },
    },
    indexes: [['taskId']],
  },
  {
    name: 'projects',
    fields: {
      title: { type: 'string' },
      status: { type: 'string', enum: ['planned', 'active', 'parked', 'retired', 'done'] },
      goal: { type: 'json' },
      settings: { type: 'json' },
    },
  },
  {
    name: 'milestones',
    fields: {
      projectId: { type: 'string' },
      order: { type: 'int' },
      status: { type: 'string', enum: ['pending', 'active', 'done', 'dropped'] },
      goal: { type: 'json' },
      dependsOn: { type: 'json' },
      spec: { type: 'json', nullable: true },
      specRev: { type: 'int', nullable: true },
      specState: { type: 'string', enum: ['draft', 'proposed', 'approved'], nullable: true },
      pin: { type: 'json', nullable: true },
      // Set only by an import (`import:<source>`); any other write of the milestone clears it. J4 drafts no specification for a milestone that has it.
      importedBy: { type: 'string', nullable: true },
    },
    indexes: [['projectId']],
  },
  {
    name: 'artifacts',
    fields: {
      // Exactly one of `taskId` and `projectId` is set (I12). `projectId` is only for a `report` of a project.
      taskId: { type: 'intid', nullable: true },
      projectId: { type: 'string', nullable: true },
      runId: { type: 'string', nullable: true },
      kind: { type: 'string', enum: ['result', 'report', 'evidence', 'change', 'review', 'request', 'decision', 'media', 'feedback'] },
      path: { type: 'string' },
      hash: { type: 'string' },
      meta: { type: 'json' },
      registeredAt: { type: 'timestamp' },
    },
    indexes: [['taskId'], ['projectId'], ['kind']],
  },
  {
    name: 'transitions',
    kind: 'log',
    fields: {
      v: rowVersionField,
      taskId: { type: 'string' },
      from: { type: 'string', nullable: true },
      to: { type: 'string' },
      rule: { type: 'string' },
      event: { type: 'string' },
      actor: { type: 'string' },
      rev: { type: 'int' },
      evidence: { type: 'json' },
      commandId: { type: 'string' },
      at: { type: 'timestamp' },
    },
    indexes: [['taskId']],
  },
  {
    name: 'events',
    kind: 'log',
    fields: {
      v: rowVersionField,
      type: { type: 'string' },
      taskId: { type: 'string' },
      actor: { type: 'string' },
      payload: { type: 'json' },
      at: { type: 'timestamp' },
    },
    indexes: [['taskId']],
  },
  {
    name: 'imports',
    fields: {
      taskId: { type: 'intid' },
      importedRev: { type: 'int' },
      profile: { type: 'string', enum: ['full', 'history'], nullable: true },
      entries: { type: 'json' },
      artifacts: { type: 'json' },
      at: { type: 'timestamp' },
    },
    indexes: [['taskId']],
  },
  /** The one home of the attempt counts and the handled mark of judgment entries (id = the key of the entry). An added collection: the schema version does not change, a program that does not know it leaves it alone. */
  { name: 'judgments', fields: { state: { type: 'string', enum: ['open', 'done', 'given-up'] }, attempts: { type: 'int' }, runFailures: { type: 'int' }, updatedAt: { type: 'timestamp' } } },
  /**
   * by and request: who made the command and the id they sent (an answer with words is remembered under a longer id), for `commandStored`. Null where it is not known: commands from before
   * these fields, and commands that only code makes. Added nullable fields: no migration.
   */
  { name: 'commands', fields: { result: { type: 'json' }, at: { type: 'timestamp' }, by: { type: 'string', nullable: true }, request: { type: 'string', nullable: true } }, indexes: [['request']] },
  traceOutboxSchema,
];

// ---------------------------------------------------------------------------------------------
// Actors

export type ActorClass = 'user' | 'dispatcher' | 'judgment' | 'tracker';

/** `tracker:<id>` is a tracker, `judgment` and `judgment:<role>` are judgment runs. Anything else that is not a known name is unclassified. */
export function actorClass(actor: string): ActorClass | null {
  // The owner and a connection's principal (caller-identity.md) act in the user's class, as every caller did before identity was bound:
  // recording names who it was, and only the owner checks (isOwnerActor) tell the user from a session.
  if (isHumanActor(actor)) return 'user';
  if (actor === 'dispatcher') return 'dispatcher';
  if (actor === 'judgment' || actor.startsWith('judgment:')) return 'judgment';
  if (actor.startsWith('tracker:') && actor.length > 'tracker:'.length) return 'tracker';
  return null;
}

/**
 * The classes a caller is in for the workflow's route check: the ledger's class, plus the finer ones the checks of `decide` recognise
 * (the owner, a coordinator, any other session). `assignee` and `reviewer` are not granted to anyone yet: the dispatcher saga that resolves them
 * arrives with the assignee units, and `checkWorkflow` refuses a route that lists them until then.
 */
export function callerClassesOf(actor: string): WorkflowActorClass[] {
  const base = actorClass(actor);
  if (!base) return [];
  if (base !== 'user') return [base];
  const out: WorkflowActorClass[] = ['user'];
  if (isOwnerActor(actor)) out.push('owner');
  if (/^coordinator:./.test(actor)) out.push('coordinator');
  if (!isOwnerActor(actor)) out.push('any-session');
  return out;
}

/** The owner or a coordinating session acting for the owner (both proven by a credential). */
export const isOwnerActor = (actor: string): boolean => actor === 'user' || /^coordinator:./.test(actor);

/**
 * AI4, at the one place that applies an answer: may this caller answer this question? The owner and a coordinator may answer any. A question that is addressed to an
 * actor (`asks.assignee`) is answered by that actor only, with a proven principal (a declared session is not one, direction.md S4). A question that is addressed to nobody
 * keeps the rule it always had (any caller of the user class; the caller is recorded, caller-identity.md): this check does not change who may answer those. It is checked inside the transition that writes the
 * answer, in the same transaction that reads the question, so a hand-over between a check and the write cannot let the old actor answer. `answerTodo` checks it early only
 * to give an early, clear refusal.
 */
export function answerRefusal(ask: { assignee?: string | null }, actor: string): 'principal-not-proven' | 'not-your-item' | null {
  if (isOwnerActor(actor)) return null;
  if (typeof ask.assignee !== 'string' || ask.assignee === '') return null;
  if (actor.startsWith('declared:')) return 'principal-not-proven';
  const me = actorOfCaller(actor);
  return me !== null && typeof ask.assignee === 'string' && actorMatches(ask.assignee, me) ? null : 'not-your-item';
}

// ---------------------------------------------------------------------------------------------
// The transition table (09 5.3)

export type EventName = TransitionEvent | 'set-blocked-by' | 'sync-update' | 'set-priority' | 'set-assignees' | 'set-wake' | 'set-project' | 'set-tier' | 'release-import-hold' | 'set-wait' | 'clear-wait' | 'set-title' | 'set-body';

export interface TransitionRowDef {
  /** Unique label: the rule, plus `:branch` when one rule has several outcomes. */
  id: string;
  /** The design's row number (V1 ... V24). V19a-c and V20 were deleted in design v8. */
  rule: string;
  event: EventName;
  /** States the row may start from. `none` is V1. */
  from: TaskState[] | 'none';
  /** States the row may end in (`same` when the state does not change). */
  to: TaskState[] | 'same';
  summary: string;
}

const OPEN: TaskState[] = ['backlog', 'ready', 'running', 'waiting', 'held'];

export const TRANSITION_TABLE: readonly TransitionRowDef[] = [
  { id: 'V1', rule: 'V1', event: 'create', from: 'none', to: ['backlog', 'ready'], summary: 'create; fast lane is user only; an external origin needs its tracker as actor' },
  { id: 'V2', rule: 'V2', event: 'promote', from: ['backlog'], to: ['ready'], summary: 'promote' },
  { id: 'V3', rule: 'V3', event: 'demote', from: ['ready'], to: ['backlog'], summary: 'demote' },
  { id: 'V4', rule: 'V4', event: 'run-start', from: ['ready'], to: ['running'], summary: 'a run holds the task' },
  { id: 'V5', rule: 'V5', event: 'run-end:result', from: ['running'], to: ['running'], summary: 'result with ack=user opens a result_review question' },
  { id: 'V6', rule: 'V6', event: 'run-end:result', from: ['running'], to: ['done'], summary: 'result with ack=auto finishes the task' },
  { id: 'V7', rule: 'V7', event: 'run-end:next', from: ['running'], to: ['ready'], summary: 'next step text' },
  { id: 'V7p', rule: 'V7p', event: 'run-end:result', from: ['running'], to: ['ready'], summary: 'progress result: the summary is the next step and no question is asked' },
  { id: 'V7r', rule: 'V7r', event: 'run-end:result', from: ['running'], to: ['ready'], summary: 'review required: next step is a review of the result' },
  { id: 'V7c', rule: 'V7c', event: 'run-end:result', from: ['running'], to: ['ready'], summary: 'review asked for changes: next step is work again' },
  { id: 'V11e', rule: 'V11', event: 'run-end:result', from: ['running'], to: ['waiting'], summary: 'waiting-only or blocked evidence: judgment wait without result review' },
  { id: 'V8', rule: 'V8', event: 'run-end:wait', from: ['running'], to: ['waiting'], summary: 'the run asks to wait' },
  { id: 'V9', rule: 'V9', event: 'run-end:ask', from: ['running'], to: ['running', 'ready'], summary: 'the run asks the user (a stored answer makes it ready)' },
  { id: 'V10', rule: 'V10', event: 'run-end:fail', from: ['running'], to: ['ready'], summary: 'retry with back-off' },
  { id: 'V11', rule: 'V11', event: 'run-end:policy', from: ['running'], to: ['waiting'], summary: 'no retry left, not retryable or forbidden: a judgment wait' },
  { id: 'V11s', rule: 'V11', event: 'start-failed', from: ['ready'], to: ['waiting'], summary: 'the dispatcher could not start a run maxStartFailures times in a row: a judgment wait (code never holds a task)' },
  { id: 'V9n', rule: 'V9', event: 'run-end:next', from: ['running'], to: ['running', 'ready'], summary: 'a policy question rides on a next-step ending: the question is asked (or its stored answer makes the task ready)' },
  { id: 'V9w', rule: 'V9', event: 'run-end:wait', from: ['running'], to: ['running', 'ready'], summary: 'a policy question rides on a wait ending' },
  { id: 'V9f', rule: 'V9', event: 'run-end:fail', from: ['running'], to: ['running', 'ready'], summary: 'a policy question rides on a failure ending' },
  { id: 'V9i', rule: 'V9', event: 'run-end:invalid', from: ['running'], to: ['running', 'ready'], summary: 'a policy question rides on an unusable-result ending' },
  { id: 'V9l', rule: 'V9', event: 'run-end:lost', from: ['running'], to: ['running', 'ready'], summary: 'a policy question rides on a lost-run ending' },
  { id: 'V10i', rule: 'V10', event: 'run-end:invalid', from: ['running'], to: ['ready'], summary: 'a run that ended with no usable result is retried with back-off like a failure' },
  { id: 'V10l', rule: 'V10', event: 'run-end:lost', from: ['running'], to: ['ready'], summary: 'a run that was lost (its process is gone) is retried with back-off like a failure' },
  { id: 'V11f', rule: 'V11', event: 'run-end:fail', from: ['running'], to: ['waiting'], summary: 'a failure with no retry left or not retryable: a judgment wait (exhaustion judgment)' },
  { id: 'V11i', rule: 'V11', event: 'run-end:invalid', from: ['running'], to: ['waiting'], summary: 'an unusable result with no retry left: a judgment wait' },
  { id: 'V11l', rule: 'V11', event: 'run-end:lost', from: ['running'], to: ['waiting'], summary: 'a lost run with no retry left: a judgment wait' },
  { id: 'V12', rule: 'V12', event: 'wait-met', from: ['waiting'], to: ['ready', 'waiting'], summary: 'the open wait is met; rule X: an unfinished blockedBy makes a task wait instead of ready' },
  { id: 'V29t', rule: 'V29', event: 'run-end:conflict', from: ['running', 'ready'], to: ['ready'], summary: 'a run ended on a version-control conflict that is retried (a lock seen for the first time): back-off as V10; at the attempt cap it is V11 (a judgment wait) as for any other failure' },
  { id: 'V29w', rule: 'V29', event: 'run-end:conflict', from: ['running', 'ready'], to: ['waiting'], summary: 'the holder is another task or run: a vcs wait that the plugin rechecks' },
  { id: 'V29a', rule: 'V29', event: 'run-end:conflict', from: ['running', 'ready'], to: ['running'], summary: 'the conflict needs a person: one vcs-conflict question with the standard options' },
  { id: 'V29r', rule: 'V29', event: 'run-end:conflict', from: ['running', 'ready'], to: ['ready'], summary: 'the base changed the same paths: a re-plan next step' },
  { id: 'V29c', rule: 'V29', event: 'conflict-cleared', from: ['running'], to: ['ready'], summary: 'the VCS says the conflict is gone before an answer: the question is cancelled' },
  { id: 'V30', rule: 'V30', event: 'answer', from: ['running'], to: ['ready'], summary: 'a conflict question answered adopt: the holder units become this task\'s (change registrations), checked by the plugin first' },
  { id: 'V31', rule: 'V31', event: 'claim-unit', from: ['backlog', 'ready', 'running', 'waiting', 'held'], to: 'same', summary: 'the dispatcher registers a unit for the task (owner or coordinator for any unit; the claimer of a live external run only for a new one); rev unchanged' },
  { id: 'V31r', rule: 'V31', event: 'release-unit', from: ['backlog', 'ready', 'running', 'waiting', 'held', 'done'], to: 'same', summary: 'the dispatcher registers the unit as released; the unit itself is untouched; rev unchanged' },
  { id: 'V12h', rule: 'V12', event: 'wait-met', from: ['held'], to: ['held'], summary: 'a wait met while held is closed; the state stays' },
  { id: 'V13r', rule: 'V13r', event: 'wait-expired', from: ['waiting'], to: ['waiting'], summary: 'recheck: until moves by one span, at most escalateAfter' },
  { id: 'V13e', rule: 'V13e', event: 'wait-expired', from: ['waiting'], to: ['running'], summary: 'escalate: the wait closes and the user is asked' },
  { id: 'V13f', rule: 'V13f', event: 'wait-expired', from: ['waiting'], to: ['ready'], summary: 'fail: the wait closes and the next run sees the failure' },
  { id: 'V12j', rule: 'V12', event: 'resolve-judgment', from: ['waiting'], to: ['ready', 'waiting'], summary: 'judgment verdict met; rule X as V12' },
  { id: 'V13j', rule: 'V13r', event: 'resolve-judgment', from: ['waiting'], to: ['waiting'], summary: 'judgment verdict extend' },
  { id: 'V13je', rule: 'V13e', event: 'resolve-judgment', from: ['waiting'], to: ['running'], summary: 'judgment verdict escalate' },
  { id: 'V14', rule: 'V14', event: 'answer', from: ['running'], to: ['ready'], summary: 'answer to an open question' },
  { id: 'V14:approve', rule: 'V14', event: 'answer', from: ['running'], to: ['done'], summary: 'result_review approved' },
  { id: 'V14:continue', rule: 'V14', event: 'answer', from: ['running'], to: ['ready'], summary: 'result_review accepted and continued: the owner words are the next step of the task' },
  { id: 'V14:changes', rule: 'V14', event: 'answer', from: ['running'], to: ['ready'], summary: 'result_review answered with changes: the next step is work again' },
  { id: 'V14:words', rule: 'V14', event: 'answer', from: ['running'], to: ['waiting'], summary: 'escalated or conflict question answered in words alone: a judgment wait that holds the question and the words, queued at once' },
  { id: 'V14:keep-waiting', rule: 'V14', event: 'answer', from: ['running'], to: ['waiting'], summary: 'escalated question answered keep-waiting: a new wait' },
  { id: 'V14:proceed', rule: 'V14', event: 'answer', from: ['running'], to: ['ready'], summary: 'escalated question answered proceed, or keep-waiting could not be rebuilt' },
  { id: 'V14:hold', rule: 'V14', event: 'answer', from: ['running'], to: ['held'], summary: 'escalated question answered hold' },
  { id: 'V14:close', rule: 'V14', event: 'answer', from: ['running'], to: ['done'], summary: 'escalated question answered close' },
  { id: 'V15', rule: 'V15', event: 'hold', from: ['backlog', 'ready', 'running', 'waiting'], to: ['held'], summary: 'a person stops the task with a reason and a resume decider (default owner); no end time; open waits and questions stay' },
  { id: 'V16', rule: 'V16', event: 'resume', from: ['held'], to: ['ready', 'waiting', 'running'], summary: 'resume by the owner, a coordinator or the decider session; the state follows the open wait or question, else rule X' },
  { id: 'V17', rule: 'V17', event: 'close', from: OPEN, to: ['done'], summary: 'close with evidence; open waits and questions are cancelled' },
  { id: 'V18', rule: 'V18', event: 'reopen', from: ['done'], to: ['ready'], summary: 'reopen by a user post or an external reopen' },
  { id: 'V21', rule: 'V21', event: 'set-blocked-by', from: ['backlog', 'ready', 'waiting', 'held', 'running'], to: 'same', summary: 'replace blockedBy; rev unchanged' },
  { id: 'V22', rule: 'V22', event: 'sync-update', from: OPEN.concat('done'), to: 'same', summary: 'tracker updates title, body or priority; rev unchanged' },
  { id: 'V28', rule: 'V28', event: 'set-project', from: ['backlog', 'ready', 'waiting', 'held', 'done'], to: 'same', summary: 'the owner or a coordinator moves the task to another project (or none); not while a run holds it, not with a milestone; rev unchanged' },
  { id: 'V26', rule: 'V26', event: 'set-wake', from: ['backlog', 'ready', 'held', 'done'], to: ['waiting'], summary: 'a wake is a time wait (held-and-waiting.md): backlog through the V2 gate, held by the V16 caller rule (the hold ends), done reopens; a repeating wake is refused' },
  { id: 'V26c', rule: 'V26', event: 'set-wake', from: ['waiting'], to: ['ready', 'waiting'], summary: 'clear a wake: the open time wait is cancelled; ready through rule X' },
  { id: 'V26l', rule: 'V26', event: 'set-wake', from: OPEN.concat('done'), to: 'same', summary: 'clear a wake written before wakes were waits (the task fields); rev unchanged' },
  { id: 'V34', rule: 'V34', event: 'set-wait', from: ['backlog', 'ready', 'held'], to: ['waiting'], summary: 'the owner or a coordinator puts the task in a time wait or a wait on other tasks (adding them to blockedBy in the same transition)' },
  { id: 'V35', rule: 'V35', event: 'clear-wait', from: ['waiting'], to: ['ready', 'waiting'], summary: 'the owner or a coordinator cancels the open wait of any kind (a judgment wait after a failed or stopped run too, #1993); ready through rule X; a task wait with unfinished predecessors is refused still-blocked' },
  { id: 'V35u', rule: 'V35', event: 'clear-wait', from: ['waiting'], to: ['ready', 'waiting'], summary: 'clear the precedence: blockedBy emptied, the task part of the wait dropped; the other parts stay with the old clock' },
  { id: 'V25', rule: 'V25', event: 'set-assignees', from: ['backlog', 'ready', 'waiting', 'held', 'done'], to: 'same', summary: 'A1: the owner or a coordinator sets who is asked to perform the task (a set of actors, or inherit); not while a run holds it; the set must satisfy I14; rev unchanged' },
  { id: 'V32', rule: 'V32', event: 'set-tier', from: ['backlog', 'ready', 'waiting', 'held', 'done'], to: 'same', summary: 'the owner or a coordinator sets the tier (small or large); not while a run holds it; rev unchanged' },
  { id: 'V33', rule: 'V33', event: 'release-import-hold', from: ['held'], to: ['backlog'], summary: 'the owner or a coordinator moves a task that the Song import held and nobody has handled since (its history is only import rows) from held to backlog; rev raised (a client that read the held task has a stale rev, and the import sync sees a handled task)' },
  { id: 'V24', rule: 'V24', event: 'set-priority', from: OPEN.concat('done'), to: 'same', summary: 'the owner or a coordinator sets priority with a reason; rev unchanged' },
  { id: 'V36', rule: 'V36', event: 'set-title', from: OPEN.concat('done'), to: 'same', summary: 'the owner or a coordinator renames the task; the thread keeps the old and the new title; rev unchanged' },
  { id: 'V37', rule: 'V37', event: 'set-body', from: ['backlog', 'ready', 'waiting', 'held', 'done'], to: 'same', summary: 'the owner or a coordinator sets the description of the request text of a local task; not while a run holds it; the thread keeps the old and the new text; rev unchanged' },
];

export type HeldBy = 'import' | 'owner' | 'coordinator' | 'session' | 'system';
interface HistoryRow {
  from: string | null;
  to: string;
  rule: string;
  actor: string;
  evidence: unknown;
  at: string;
}
const isImportHoldRow = (r: HistoryRow): boolean => r.rule === 'import' || (r.rule === 'V15' && (r.evidence as { reason?: unknown } | null)?.reason === 'import-hold');
/**
 * Who put a held task on hold, read from its history (the rows of one task, oldest first): the last row that entered `held`.
 * `untouched`: every row is an import row or the bulk hold that the Song import made, so nobody has handled the task since it came over (V33).
 */
export function holdOrigin(rows: readonly HistoryRow[]): { heldBy: HeldBy; by: string; reason: string; decider: string; at: string | null; untouched: boolean } {
  let entered: HistoryRow | null = null;
  for (const r of rows) if (r.to === 'held' && r.from !== 'held') entered = r;
  const untouched = rows.length > 0 && rows.every(isImportHoldRow);
  if (!entered) return { heldBy: 'system', by: '', reason: '', decider: 'owner', at: null, untouched };
  const ev = entered.evidence as { reason?: unknown; decider?: unknown } | null;
  const reason = String(ev?.reason ?? '');
  // The decider lives only in the hold's evidence (NOD 28: never on the task); a hold written before it existed, or without one, is the owner's.
  const decider = typeof ev?.decider === 'string' && HoldDecider.safeParse(ev.decider).success ? ev.decider : 'owner';
  const heldBy: HeldBy = isImportHoldRow(entered) ? 'import' : entered.actor === 'user' ? 'owner' : entered.actor.startsWith('coordinator:') ? 'coordinator' : entered.actor.startsWith('session:') || entered.actor.startsWith('declared:') ? 'session' : 'system';
  return { heldBy, by: entered.actor, reason, decider, at: entered.at, untouched };
}

/**
 * Events that a caller of the class `user` may send only as the owner or a coordinator (`isOwnerActor`): the classes that map to `user` (session, declared) pass the class check
 * and `decide` answers `not-owner`. The class `judgment` is not affected (coordinator-intake.md 2).
 */
export const OWNER_ONLY_FOR_USER_CLASS: readonly EventName[] = ['promote', 'demote'];

/** The one thread line of an intake task that waits in `backlog` because the specification gate refused it (coordinator-intake.md 7). The text is this object as JSON, never a sentence. */
export const IntakeGateRefused = z.object({ event: z.literal('intake.gate-refused'), reason: z.string().regex(/^[a-z-]+(:[A-Za-z0-9_.\[\]-]+)?$/), tier: z.enum(['small', 'large']), via: z.string() });
export type IntakeGateRefused = z.infer<typeof IntakeGateRefused>;

/** What a judgment `create` does with a task that passes the gate: the one rollback constant of the intake (coordinator-intake.md 7). `'backlog'` restores the old behaviour. */
export const INTAKE_START: 'ready' | 'backlog' = 'ready';

/** Which actor classes may send each event (the "who" column of 09 5.3). */
export const EVENT_ACTORS: Record<EventName, readonly ActorClass[]> = {
  create: ['user', 'judgment', 'tracker', 'dispatcher'],
  promote: ['user', 'judgment'],
  demote: ['user', 'judgment'],
  'run-start': ['dispatcher'],
  'run-end:result': ['dispatcher'],
  'run-end:next': ['dispatcher'],
  'run-end:wait': ['dispatcher'],
  'run-end:ask': ['dispatcher'],
  'run-end:fail': ['dispatcher'],
  'run-end:invalid': ['dispatcher'],
  'run-end:lost': ['dispatcher'],
  'run-end:policy': ['dispatcher'],
  'run-end:conflict': ['dispatcher'],
  'conflict-cleared': ['dispatcher'],
  // V31: the dispatcher alone writes it, on behalf of the caller it names in the evidence (`requestedBy`); a session's own call is refused `actor-not-allowed` by this list.
  'claim-unit': ['dispatcher'],
  'release-unit': ['dispatcher'],
  'wait-met': ['dispatcher'],
  'wait-expired': ['dispatcher'],
  'resolve-judgment': ['judgment', 'dispatcher'],
  // A judgment run relays a user's answer as actor `user` (`via` names the post), so it never sends `answer` as itself.
  // AI-3 (T7): the dispatcher may send it for one case only, the `defaultOption` of a due, reversible question; `answer` in decide.ts checks that.
  answer: ['user', 'dispatcher'],
  // Code never holds a task (held-and-waiting.md): the dispatcher's start failures go to V11 (`start-failed`), and its first-slice hold is gone.
  hold: ['user', 'judgment', 'tracker'],
  // The classes that map to `user` pass here; `decide` then applies the V16 caller rule (owner, coordinator or the decider session).
  resume: ['user'],
  // A hold has no end time any more (held-and-waiting.md V15); the event stays a name only so stored rows keep reading.
  'hold-expired': [],
  'start-failed': ['dispatcher'],
  close: ['user', 'judgment', 'tracker'],
  reopen: ['user', 'tracker'],
  'set-blocked-by': ['user', 'judgment'],
  'sync-update': ['tracker'],
  // The classes that map to `user` (coordinator, session, declared, unknown) pass here; `decide` then requires `isOwnerActor` and answers `not-owner` otherwise.
  'set-priority': ['user'],
  // Same as V24: the classes that map to `user` pass here and `decide` requires `isOwnerActor`.
  'set-assignees': ['user'],
  // V28: same as V24 and V25.
  'set-project': ['user'],
  // V32: same as V24 and V25.
  'set-tier': ['user'],
  // V33: same as V24; `decide` also requires an untouched import history.
  'release-import-hold': ['user'],
  // V36: same as V24.
  'set-title': ['user'],
  // V37: same as V24.
  'set-body': ['user'],
  // V26: any caller of the user class and a judgment run may set a wake (a `time` wait); from `held` the V16 caller rule applies, so a judgment run cannot.
  'set-wake': ['user', 'judgment'],
  // V27 is retired (held-and-waiting.md): a wake is a `time` wait that V12 releases. The name stays for stored rows.
  wake: [],
  // V34, V35: the classes that map to `user` pass here and `decide` requires `isOwnerActor` (a session parks its own task through V8).
  'set-wait': ['user'],
  'clear-wait': ['user'],
};

// ---------------------------------------------------------------------------------------------
// Waits (09 5.2)

const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/, 'ISO UTC timestamp');

const timeOn = z.object({ at: iso, note: z.string().trim().min(1).max(500).optional() }).strict();
const taskOn = z.object({ mode: z.enum(['all', 'any']) }).strict();
const leaseOn = z.object({ leaseIds: z.array(z.string().min(1)).min(1) }).strict();
const fileOn = z.object({ path: z.string().min(1), after: iso }).strict();
const externalOn = z.object({ source: z.string().min(1), key: z.string().min(1) }).strict();
/** `askId`: the owner answered this question in own words (V14:words); the judgment run reads them and an `escalate` asks that question again. */
const judgmentOn = z.object({ question: z.string().min(1), askId: z.string().min(1).optional() }).strict();
/** The VCS fact a task waits on (vcs-conflicts.md 4.1): where to ask and what is held. */
export const VcsWaitOn = z.object({ machine: z.string().nullable(), project: z.string().nullable(), plugin: z.string().min(1), conflicts: z.array(StoredConflictSchema).min(1) }).strict();

/** `on` shape per wait kind. `composite` is checked in decide.ts (its parts use the other entries). */
export const WAIT_ON: Record<Exclude<WaitKind, 'composite'>, z.ZodType> = {
  time: timeOn,
  task: taskOn,
  lease: leaseOn,
  file: fileOn,
  external: externalOn,
  judgment: judgmentOn,
  vcs: VcsWaitOn,
};

export const CompositeOn = z
  .object({
    mode: z.enum(['all', 'any']),
    parts: z.array(z.object({ kind: z.enum(['time', 'task', 'lease', 'file', 'external', 'judgment']), on: z.record(z.string(), z.unknown()) })).min(1),
  })
  .strict();

/** Every kind has an `onExpire` default. */
export const DEFAULT_ON_EXPIRE: Record<WaitKind, z.infer<typeof OnExpire>> = {
  time: 'recheck_extend',
  task: 'recheck_extend',
  lease: 'recheck_extend',
  file: 'recheck_extend',
  external: 'recheck_extend',
  judgment: 'judgment',
  composite: 'recheck_extend',
  vcs: 'recheck_extend',
};

/** The wait a run asks for (result schema `wait`, 09 4.3). */
export const WaitSpec = z.object({
  kind: WaitKind,
  on: z.record(z.string(), z.unknown()),
  until: iso.optional(),
  label: z.string().default(''),
  onExpire: OnExpire.optional(),
});
export type WaitSpec = z.infer<typeof WaitSpec>;

// ---------------------------------------------------------------------------------------------
// Evidence schemas per event

const runId = z.string().min(1);

export const AskSpec = z.object({
  kind: z.enum(['direction', 'decision', 'user_action']),
  subject: z.string().min(1),
  question: z.string().min(1),
  options: z.array(z.string()).default([]),
  recommend: z.string().nullable().default(null),
  reversible: z.boolean().default(true),
  // AI-3. A run may set `targets` and `dueAt`; `assignee` is refused for a run (`ask-assignee-not-allowed`), see `runEndAsk`.
  assignee: z.string().nullable().optional(),
  targets: z.array(z.object({ type: z.enum(['change', 'report', 'artifact', 'ask', 'task', 'link']), ref: z.string().min(1), label: z.string().optional() })).max(20).optional(),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  onDue: z.enum(['escalate', 'default', 'cancel']).nullable().optional(),
  defaultOption: z.string().nullable().optional(),
  /** The sentence for the owner (`AskBriefInput`, question-brief.md); needed when the setting is on, judged by `briefOfRun`. */
  brief: z.unknown().optional(),
});

export const EVIDENCE: Partial<Record<EventName, z.ZodType>> = {
  'run-start': z.object({ runId }).passthrough(),
  'run-end:result': z
    .object({
      runId,
      /** `work` or `review`. Absent means what the task's `nextStep` says. */
      step: z.enum(['work', 'review']).optional(),
      /** The result artifact (work step) or the review artifact (review step). */
      artifactId: z.string().min(1),
      policyAsk: z.object({ action: z.string().min(1), key: z.string().min(1), reason: z.string() }).optional(),
      workEvidence: z.enum(['meaningful_work', 'waiting_only', 'blocked']).optional(),
    })
    .passthrough(),
  'run-end:next': z.object({ runId, next: z.object({ text: z.string().min(1), tier: z.enum(['small', 'large']).optional() }), assignTo: z.object({ assignees: z.array(z.string()).nullable() }).optional(), policyAsk: z.unknown().optional() }).passthrough(),
  'run-end:wait': z.object({ runId, wait: WaitSpec }).passthrough(),
  'run-end:ask': z.object({ runId, ask: AskSpec.optional() }).passthrough(),
  'run-end:fail': z.object({ runId, attempt: z.number().int().min(1), retryable: z.boolean().optional() }).passthrough(),
  'run-end:invalid': z.object({ runId, attempt: z.number().int().min(1) }).passthrough(),
  'run-end:lost': z.object({ runId, attempt: z.number().int().min(1) }).passthrough(),
  'run-end:policy': z.object({ runId, attempt: z.number().int().min(1).optional(), reason: z.string().optional() }).passthrough(),
  // V29: the conflicts as the core attributed them (holder kinds included). The disposition is decided here, in the transaction, from the task's own history.
  'run-end:conflict': z.object({ runId, attempt: z.number().int().min(1), phase: z.enum(['prepare', 'run']), machine: z.string().nullable(), project: z.string().nullable(), plugin: z.string().min(1), supportsRecheck: z.boolean(), summary: z.string().max(500).optional(), adopt: z.boolean().default(false), conflicts: z.array(StoredConflictSchema).min(1).max(50) }).passthrough(),
  'conflict-cleared': z.object({ askId: z.string().min(1) }).passthrough(),
  'claim-unit': z.object({ requestedBy: z.string().min(1), vcs: z.enum(['p4', 'git', 'svn', 'hg']), type: UnitType, ref: z.string().min(1).max(200), unitKey: z.string().regex(/^[0-9a-f]{16}$/), machine: z.string().nullable(), project: z.string().nullable(), via: z.enum(['claim', 'new', 'run']), runId: z.string().min(1).optional() }).passthrough(),
  'release-unit': z.object({ requestedBy: z.string().min(1), unitKey: z.string().regex(/^[0-9a-f]{16}$/) }).passthrough(),
  'wait-met': z.object({ waitId: z.string().min(1) }).passthrough(),
  'wait-expired': z.object({ waitId: z.string().min(1) }).passthrough(),
  'resolve-judgment': z.object({ waitId: z.string().min(1), verdict: z.enum(['met', 'extend', 'escalate']), until: iso.nullable().optional() }).passthrough(),
  answer: z.object({ askId: z.string().min(1), answer: z.record(z.string(), z.unknown()), via: z.string().optional() }).passthrough(),
  hold: z.object({ reason: z.string().trim().min(1).max(500), decider: HoldDecider.optional() }).passthrough(),
  'start-failed': z.object({ failures: z.number().int().min(1), lastReason: z.string().default('') }).passthrough(),
  close: z.object({ reason: z.string().min(1) }).passthrough(),
  reopen: z.object({ text: z.string().min(1).optional(), version: z.string().min(1).optional() }).passthrough(),
  'set-assignees': z.object({ assignees: Assignees.nullable(), reason: z.string().trim().max(500).default('') }),
  'release-import-hold': z.object({ reason: z.string().trim().max(500).default('') }),
  'set-tier': z.object({ tier: z.enum(['small', 'large']), reason: z.string().trim().max(500).default('') }),
  'set-project': z.object({ project: z.string().trim().min(1).nullable(), reason: z.string().trim().max(500).default('') }),
  'set-wake': z.object({ at: iso.optional(), everySec: z.number().int().optional(), note: z.string().trim().max(500).optional(), for: z.enum(['owner', 'task']).optional(), clear: z.boolean().optional() }),
  'set-wait': z.object({ kind: z.enum(['time', 'task']), on: z.record(z.string(), z.unknown()), reason: z.string().trim().min(1).max(500), blockedBy: z.array(z.string().min(1)).max(100).optional() }),
  'clear-wait': z.object({ reason: z.string().trim().min(1).max(500), clearBlockedBy: z.boolean().optional() }),
  wake: z.object({ wakeAt: iso }).passthrough(),
  'set-priority': z.object({ priority: z.number().int().min(0).max(1000), reason: z.string().trim().min(1).max(500) }),
  'set-title': z.object({ title: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/), reason: z.string().trim().max(500).default(''), expect: z.string().optional() }),
  'set-body': z
    .object({ description: z.string().max(20000).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]*$/).optional(), abilities: z.array(AbilitySchema).max(ABILITIES.length).optional(), expect: z.string().optional(), reason: z.string().trim().max(500).default('') })
    .refine((e) => e.description !== undefined || e.abilities !== undefined, { message: 'set-body needs a description or abilities' }),
};

/** The options of an escalated-wait question (09 5.2 `escalate_user`). */
export const ESCALATION_OPTIONS = ['keep-waiting', 'hold', 'close', 'proceed'] as const;

// ---------------------------------------------------------------------------------------------
// Judgment actions (09 4.3)

export const JudgmentOps = {
  // `title` and `project` default to empty text, and the fields of `body` are read by the code, so a missing one is refused as `create-incomplete` with the field names, not as an invalid action.
  create: z.object({ op: z.literal('create'), via: z.string().min(1), reply: z.string().default(''), title: z.string().default(''), project: z.string().default(''), body: z.record(z.string(), z.unknown()).default({}), lane: z.literal('normal').default('normal'), tier: z.enum(['small', 'large']).default('small'), blockedBy: z.array(z.string()).default([]), kind: z.string().min(1).default('default'), milestone: z.string().nullable().default(null), spec: z.record(z.string(), z.unknown()).nullable().default(null), recommend: z.record(z.string(), z.unknown()).default({}) }),
  clarify: z.object({ op: z.literal('clarify'), via: z.string().min(1), reply: z.string().default('') }),
  promote: z.object({ op: z.literal('promote'), taskId: z.string().min(1), rev: z.number().int(), reason: z.string().default('') }),
  demote: z.object({ op: z.literal('demote'), taskId: z.string().min(1), rev: z.number().int(), reason: z.string().default('') }),
  answer: z.object({ op: z.literal('answer'), taskId: z.string().min(1), rev: z.number().int(), askId: z.string().min(1), answer: z.record(z.string(), z.unknown()), via: z.string().min(1) }),
  // `until` is only read to refuse it (`hold-until-removed`): a hold has no end time any more.
  hold: z.object({ op: z.literal('hold'), taskId: z.string().min(1), rev: z.number().int(), reason: z.string().min(1), until: z.unknown().optional() }),
  close: z.object({ op: z.literal('close'), taskId: z.string().min(1), rev: z.number().int(), evidence: z.string().min(1) }),
  'resolve-judgment': z.object({ op: z.literal('resolve-judgment'), waitId: z.string().min(1), verdict: z.enum(['met', 'extend', 'escalate']), until: iso.nullable().default(null) }),
  note: z.object({ op: z.literal('note'), taskId: z.string().min(1), text: z.string().min(1) }),
  route: z.object({ op: z.literal('route'), inboxId: z.string().min(1), taskId: z.string().min(1), reply: z.string().default('') }),
  drop: z.object({ op: z.literal('drop'), inboxId: z.string().min(1), reason: z.string().min(1), reply: z.string().default('') }),
  // J4 (SP1b): a model drafts the specification of a milestone, and proposes a split. Code gates the draft and asks the person.
  draft: z.object({ op: z.literal('draft'), ownerKind: z.literal('milestone'), ownerId: z.string().min(1), expectSpecRev: z.number().int().min(0), spec: z.record(z.string(), z.unknown()), recommend: z.record(z.string(), z.unknown()).default({}) }),
  'propose-split': z.object({ op: z.literal('propose-split'), ownerKind: z.literal('milestone'), ownerId: z.string().min(1), reason: z.string().min(1), parts: z.array(z.object({ title: z.string().min(1), goal: z.string().min(1) })).min(2).max(8) }),
  // J5 (question-brief.md): what the reading for an open question found. The ledger checks the threads read, the sentence and the quote.
  brief: z.object({ op: z.literal('brief'), askId: z.string().min(1), brief: z.record(z.string(), z.unknown()) }),
  assign: z.object({ op: z.literal('assign'), via: z.string().min(1), tracker: z.string().min(1), externalId: z.string().min(1) }),
} as const;

/** Every op the ledger knows how to apply, which is its own op schemas. Which ops a site may request is a policy of the dispatcher, not of the ledger. Anything else (V4~V11, V18, V22 ...) is not requestable. */
export const JUDGMENT_OPS: readonly string[] = Object.keys(JudgmentOps);
