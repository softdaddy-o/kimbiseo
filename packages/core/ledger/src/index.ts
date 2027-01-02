import type { CallContext, Clock, Handlers, Logger, IdFactory, ModulePlugin, Rec, Storage, Tx } from '@kimbiseo/contracts';
import { createHash } from 'node:crypto';
import { ALL_ACTORS, QUESTION_ASK_KINDS, effectiveAssignees, kindOf, ActorRef, ActorSettingsInput, ConflictError, blocksTask, ContractError, actorMatches, actorOfCaller, askActionFlaw, askIdOfItem, decisionIdOfItem, dueActionOf, assigneesFlaw, assigneesOfExecutor, cacheOf, effectiveExecutor, ownedUnitMap, latestOfUnit, principalString, ProjectSettings, draftFromLegacy, SHIPPED_SPEC_TEMPLATES, Spec, SpecTemplates as SpecTemplatesSchema, claimBasis, importProfileOf, keepsApproval, specGate, selectKeyEntries, SCHEMA_VERSIONS, createOutbox, ensureSchema, requireTaskIdColumns, TASK_ID_COLUMNS, iso, ledgerContract, localTime, majorOf, newId, rowReadable, stateLabel, systemClock } from '@kimbiseo/contracts';
import { OwnerQuestions, asksForCommand, recommendOf, recordedWords } from '@kimbiseo/contracts';
import type { ActorSettings, AskView, BriefStanding, ImportProfile, JudgmentMark, JudgmentRead, SpecTemplates, TaskView } from '@kimbiseo/contracts';
import { originDescription, attentionOf, attentionText, stepText, checkWorkflow, guardHolds, milestoneAttention, permitsTransition, todoOf, heldBackText } from '@kimbiseo/contracts';
import type { GuardFacts, WorkflowActorClass, WorkflowDefinition } from '@kimbiseo/contracts';
import { MAX_OPEN_REQUESTS, MAX_REQUEST_ARGS_BYTES, REQUEST_ACTORS, RequestArgs, RequestMeta, STALE_COLUMNS, missingExpect } from '@kimbiseo/contracts';
import { DecisionInput, DecisionMeta, MAX_DECISION_BYTES, decisionFieldsMissing, MAX_OPEN_DECISIONS, canonicalJson, isDecisionOwner, newDecisionMeta, readDecisionReply, sameAnswer } from '@kimbiseo/contracts';
import type { AnswerStands, DecisionAnswer, ResultKind } from '@kimbiseo/contracts';
import type { RequestOp } from '@kimbiseo/contracts';
import { decide, wordsAskId } from './decide.js';
import { dryRunOf, guardOf, planMilestoneAdd, planMilestoneEdit, planProjectEdit } from './request-plan.js';
import { isStatusOnlyWrite } from './milestone-caller.js';
import type { MilestoneAddInput } from './request-plan.js';
import { ENGINE_SENT, defaultWorkflow, engineFacts } from './workflow-default.js';
import { createElicitation } from './elicit.js';
import { createBriefs } from './briefs.js';
import { threadPage, threadWalk } from './thread.js';
import type { Env, Plan } from './decide.js';
import { InvariantError, OWNED_UNIT_STATES, artifactViolations, assertArtifact, assertMilestone, assertMilestoneOrder, MilestoneOrderError, dependsOnProblem, assertTask, externalFieldViolations, unitOwner } from './invariants.js';
import { effectiveOf, evaluateTaskGate, gateSpecOf, pinFor, sameSpec, tierOfTask, withTemplateCheck } from './specs.js';
import { DEFAULT_CONFIG, INTAKE_START, callerClassesOf, holdOrigin, JUDGMENT_OPS, JudgmentOps, actorClass, isOwnerActor, ledgerSchema, projectMayChange } from './model.js';
import { mediaHandlers } from './media.js';
import { feedbackHandlers, feedbackTodo, sharedFeedbackMeta } from './feedback.js';
import type { EventName, Exhaustion, IntakeGateRefused, LedgerConfig, RetryPolicy, WaitPolicy } from './model.js';

export { decide, buildWait, isMet } from './decide.js';
export { isStatusOnlyWrite } from './milestone-caller.js';
export type { Env, Plan, Reject } from './decide.js';
export { checkTask, checkMilestone, violations, assertTask, assertMilestone, artifactViolations, assertArtifact, InvariantError, externalFieldViolations, EXTERNAL_FIELDS } from './invariants.js';
export { evaluateTaskGate, pinFor, tierOfTask, withTemplateCheck } from './specs.js';
export {
  DEFAULT_CONFIG,
  DEFAULT_ON_EXPIRE,
  DEFAULT_RETRY,
  DEFAULT_WAIT_POLICY,
  EVENT_ACTORS,
  EVIDENCE,
  JUDGMENT_OPS,
  PROJECT_TRANSITIONS,
  TRANSITION_TABLE,
  WAIT_ON,
  actorClass,
  isOwnerActor,
  ledgerSchema,
  projectMayChange,
} from './model.js';
export type { ActorClass, EventName, Exhaustion, LedgerConfig, RetryPolicy, TransitionRowDef, WaitPolicy } from './model.js';
export type { TaskView } from '@kimbiseo/contracts';

/** Version of the ledger collections. 0 -> 1 adopts data written before versions (the `v` column is added by `define`). */
export const LEDGER_SCHEMA_VERSION = SCHEMA_VERSIONS.ledger!;
export const MIGRATIONS = [
  { from: 0, to: 1, name: 'adopt unversioned data', run: async () => {} },
  {
    // MG2c: an import record written before the profile existed is `full` (every import then was a V1 file). The new `thread.kind`
    // values need the storage layer to bring the column's enum CHECK up to the current list when the collection is defined.
    from: 1,
    to: 2,
    name: 'import records get profile full',
    run: async (tx: Tx) => {
      for (const r of await tx.find('imports', {})) if (r.profile === undefined || r.profile === null) await tx.update('imports', r.id as string, { profile: 'full' });
    },
  },
  {
    // SP1: the specification columns of tasks and milestones, and `asks.taskId` that may be null, are added by `define`. A row written before
    // reads as a micro task with no milestone (`view()` gives the defaults), and `spec_gap` needs the enum CHECK of `asks.kind` to be replaced
    // (the storage layer does that when the collection is defined). No row needs rewriting.
    from: 2,
    to: 3,
    name: 'specification fields',
    run: async () => {},
  },
  {
    // SP1b: `asks.items` (the paths of a `spec_gap` question) is added by `define`; a question written before has no items and reads as null.
    from: 3,
    to: 4,
    name: 'spec_gap question items',
    run: async () => {},
  },
  {
    // Task ids are database-assigned integers (docs/architecture/task-ids.md). Only `kim migrate task-ids` converts an existing database.
    from: 4,
    to: 5,
    name: 'task ids are integers',
    check: requireTaskIdColumns(TASK_ID_COLUMNS.ledger!),
    run: async () => {},
  },
  {
    // Roadmap import: `artifacts.projectId` (a report of a project) is added, `artifacts.taskId` may be null and `projects.status` takes `done`;
    // `define` adds the column and the index, drops the NOT NULL and brings the enum CHECK up to the list. A row written before has a task
    // and no project, which is a valid row of I12, so no row needs rewriting.
    from: 5,
    to: 6,
    name: 'reports of projects, project status done',
    run: async () => {},
  },
  {
    // V25: `tasks.executor` (nullable) is added by `define`; a row written before reads as null (inherit the project's value, else `kim`).
    from: 6,
    to: 7,
    name: 'task executor',
    run: async () => {},
  },
  {
    // V26 and V27: `tasks.wakeAt`, `wakeEverySec` and `wakeNote` (nullable) and the index on `wakeAt` are added by `define`; a row written before reads as null (no wake).
    from: 7,
    to: 8,
    name: 'task wake',
    run: async () => {},
  },
  {
    // Workers (dual-execution.md section 13): the executor value `session` is now `external`. The column still lists `session` for this release (the alias period), so the rows can be rewritten.
    from: 8,
    to: 9,
    name: 'executor session is external',
    run: async (tx: Tx) => {
      for (const t of await tx.find('tasks', { where: { executor: 'session' } })) await tx.update('tasks', t.id as string, { executor: 'external' });
      for (const p of await tx.find('projects', {})) {
        const settings = (p.settings ?? {}) as Rec;
        if (settings.executor === 'session') await tx.update('projects', p.id as string, { settings: { ...settings, executor: 'external' } });
      }
    },
  },
  {
    // Owner questions are properties (workflow-config.md 5): `asks.decision` and `asks.conclusion` (nullable) are added by `define`. A question
    // written before gets its decision from what it was: a result review, an escalation after a wait, a conflict, a spec gap, else a run's question.
    from: 9,
    to: 10,
    name: 'asks carry their decision',
    run: async (tx: Tx) => {
      for (const a of await tx.find('asks', {})) {
        if (a.decision !== undefined && a.decision !== null) continue;
        const subject = String(a.subject ?? '');
        const decision = a.kind === 'result_review' ? 'accept-result' : a.kind === 'spec_gap' ? 'spec-gap' : subject.startsWith('vcs-conflict:') ? 'vcs-conflict' : subject.startsWith('wait-expired:') && a.fromWait ? 'escalation' : 'run-question';
        await tx.update('asks', a.id as string, { decision, ...(a.kind === 'result_review' ? { conclusion: { resultKind: 'done' } } : {}) });
      }
    },
  },
  {
    // Installation properties (workflow-config.md 1.2): `tasks.props` (nullable) is added by `define`; a row written before reads as `{}`. No row needs rewriting.
    from: 10,
    to: 11,
    name: 'task properties',
    run: async () => {},
  },
  {
    // #1998: a progress result asks nobody (V7p), but a question opened for one before that rule still waits for a person, and accepting it would close an unfinished
    // task. Each such open question is cancelled and its task goes on as `ready` with the result's summary as the next step: the same outcome as V7p, written as one
    // V7p row (event `run-end:result`, actor `ledger`, evidence names the question) so the log reads like a run that ended with progress.
    from: 11,
    to: 12,
    name: 'progress result questions are withdrawn',
    run: (tx: Tx) =>
      withdrawAcceptQuestions(tx, (a, art, meta) => {
        const concluded = ((a.conclusion ?? {}) as Rec).resultKind;
        // The question must come from a work run's result artifact: a review run that ends with progress has none (V7p does not apply to it) and keeps its question.
        if (!art || (concluded !== 'progress' && meta.kind !== 'progress')) return null;
        return { text: typeof meta.summary === 'string' && meta.summary.trim() !== '' ? meta.summary.trim().slice(0, 4000) : stepText('result-progress'), note: stepText('progress-question-withdrawn'), why: 'progress-question-withdrawn', rule: 'V7p', event: 'run-end:result', autoRun: true };
      }),
  },
  {
    // One-time repair decided by the coordinator on 2026-12-14. Three questions were opened for results that the dispatcher had stamped `done` although the runs did not
    // finish the work (the result carried no declared kind before #1998), so neither the kind nor the text tells them from a real final result. No person answers them:
    // each question is withdrawn as a `changes` answer by the ledger (V14), the task goes on as `ready`, and a superseded task is then held (V15). The reasons in
    // detail are posted to the task threads by the coordinator's session, not kept here. A row that is not open matches nothing, so another installation or a second run changes nothing.
    from: 12,
    to: 13,
    name: 'withdraw three result questions named by the coordinator',
    run: (tx: Tx) =>
      withdrawAcceptQuestions(tx, (a) => {
        const disposition = ONE_TIME_WITHDRAWALS[a.id as string];
        if (!disposition) return null;
        return disposition === 'continue'
          ? { text: stepText('withdrawn-continue'), note: stepText('result-question-withdrawn'), why: 'coordinator-decision-2026-12-14', rule: 'V14', event: 'answer', hold: false }
          : { text: stepText('withdrawn-superseded'), note: stepText('result-question-withdrawn'), why: 'coordinator-decision-2026-12-14', rule: 'V14', event: 'answer', hold: true };
      }),
  },
  {
    // A1 (assignee-model.md 3.3): `tasks.assignees` (nullable JSON) is added by `define`. The value of `tasks.executor` moves into it (kim: kimbiseo:auto; external: the class set;
    // null: null) and the old column is emptied, so there is one stored value, not two. Each project's `settings.executor` becomes `settings.assignees` the same way (kim or absent: absent).
    from: 13,
    to: 14,
    name: 'task assignees',
    run: async (tx: Tx) => {
      for (const t of await tx.find('tasks', { limit: 1000000 })) {
        if (t.executor === undefined || t.executor === null) continue;
        const set = t.assignees !== undefined && t.assignees !== null ? t.assignees : assigneesOfExecutor(t.executor as 'kim' | 'external' | 'session');
        await tx.update('tasks', t.id as string, { assignees: set, executor: null });
      }
      for (const p of await tx.find('projects', {})) {
        const { executor, ...rest } = (p.settings ?? {}) as Rec;
        if (executor === undefined) continue;
        // The old key is the later wording, as in `putProject`: `kim` clears a set, `external` or `session` is the class set.
        const { assignees: _kept, ...bare } = rest;
        const set = assigneesOfExecutor(executor as 'kim' | 'external' | 'session');
        await tx.update('projects', p.id as string, { settings: executor !== 'kim' && set !== null ? { ...bare, assignees: set } : bare });
      }
    },
  },
  {
    // AI-3 (action-items.md 2.1): `asks` gets `assignee`, `targets`, `dueAt`, `onDue`, `defaultOption`, all nullable and added by `define`. An old question has none of them
    // and keeps its meaning (for the owners, never due), so there is no row to rewrite.
    from: 14,
    to: 15,
    name: 'asks carry assignee, targets and due action',
    run: async () => {},
  },
  {
    // AI-6: `asks.kind` takes `notice` and `asks.noticeKey` (nullable) is added, with the unique index on (taskId, noticeKey). `define` replaces the enum CHECK, adds the column
    // and creates the unique index (a null never collides); an old row has no key and keeps its meaning, so there is no row to rewrite.
    from: 15,
    to: 16,
    name: 'notice kind and notice key',
    run: async () => {},
  },
  {
    // Write requests (write-requests.md 2): `artifacts.kind` takes `request`. `define` replaces the enum CHECK; no row has the new kind, so nothing is rewritten.
    from: 16,
    to: 17,
    name: 'request artifact kind',
    run: async () => {},
  },
  {
    // Decision requests (decision-requests.md 2): `artifacts.kind` takes `decision`. `define` replaces the enum CHECK; no row has the new kind, so nothing is rewritten.
    from: 17,
    to: 18,
    name: 'decision artifact kind',
    run: async () => {},
  },
  {
    // A result question also offers `continue` (accept the result and go on with the owner words, V14:continue): a question opened before gets it in its options, so every
    // surface lists it from the stored row alone. Open questions only; an answered one is history.
    from: 18,
    to: 19,
    name: 'open result questions offer continue',
    run: async (tx: Tx) => {
      for (const a of await tx.find('asks', { where: { kind: 'result_review', status: 'open' } })) {
        const options = (a.options as string[] | undefined) ?? [];
        if (!options.includes('continue')) await tx.update('asks', a.id as string, { options: [...options, 'continue'] });
      }
    },
  },
  {
    // Media (media.md 6): `artifacts.kind` takes `media`. `define` replaces the enum CHECK; no row has the new kind, so nothing is rewritten.
    from: 19,
    to: 20,
    name: 'media artifact kind',
    run: async () => {},
  },
  {
    // The brief of a question (question-brief.md): `asks.brief` (nullable) is added. A question opened before has none, so it is read for like a new one; no row is rewritten.
    from: 20,
    to: 21,
    name: 'brief of a question',
    run: async () => {},
  },
  {
    // Feedback requests (feedback-requests.md 2): `artifacts.kind` takes `feedback`. `define` replaces the enum CHECK; no row has the new kind, so nothing is rewritten.
    from: 21,
    to: 22,
    name: 'feedback artifact kind',
    run: async () => {},
  },
];
/** What migration 13 does with each named question (ask id): the task `continue`s as ready, or is `superseded` and held. */
const ONE_TIME_WITHDRAWALS: Record<string, 'continue' | 'superseded'> = {
  '01M9NTXEPE40NXFA73A77YP72H': 'continue',
  '01M9Q1NQZYPR8Y9NP1MY2K7Q73': 'superseded',
  '01M9Q4FZ1VGXBAQ981SDGRVJDY': 'superseded',
};

/**
 * Cancels open `accept-result` questions that `pick` selects and puts their tasks back to `ready` with the next step `pick` gives, as one V7p row each (the same outcome
 * as a progress result). A task counts only when it waits on that question alone: running, no run, no other open question (I2, I6).
 */
async function withdrawAcceptQuestions(tx: Tx, pick: (ask: Rec, art: Rec | null, meta: Rec) => { text: string; note: string; why: string; rule: string; event: string; hold?: boolean; autoRun?: boolean } | null): Promise<void> {
  for (const a of await tx.find('asks', { where: { status: 'open' }, limit: 5000 })) {
    if (a.decision !== 'accept-result') continue;
    const runId = String(a.subject ?? '').startsWith('result-review:') ? String(a.subject).slice('result-review:'.length) : '';
    const art = runId === '' ? null : (await tx.find('artifacts', { where: { taskId: a.taskId as string, kind: 'result' } })).find((x) => x.runId === runId) ?? null;
    let picked = pick(a, art, (art?.meta ?? {}) as Rec);
    if (!picked) continue;
    const task = await tx.get('tasks', a.taskId as string);
    if (!task || task.state !== 'running' || task.runId) continue;
    if ((await tx.find('asks', { where: { taskId: task.id as string, status: 'open' }, limit: 20 })).some((x) => x.id !== a.id && blocksTask(x.kind as string))) continue;
    const at = iso(new Date());
    const { rule, event } = picked;
    // A repair that hands a task to `ready` hands it to the dispatcher when the task's executor is `kim` (the #1966 incident, 2026-12-14: it started a run in the owner's workspace
    // seconds after the server came up). The author of a repair must say so with `autoRun: true`; without it such a task is held instead, and the owner decides.
    const project = task.project ? await tx.get('projects', task.project as string) : null;
    // This runs for migration 13, before the one that fills `assignees`: a row that has only the old `executor` is read through it.
    const own = ((task.assignees ?? assigneesOfExecutor(task.executor as 'kim' | 'external' | null)) ?? null) as string[] | null;
    const pset = ((project?.settings ?? {}) as Rec);
    const inherited = ((pset.assignees ?? assigneesOfExecutor(pset.executor as 'kim' | 'external' | null)) ?? null) as string[] | null;
    const autoStart = !picked.hold && effectiveExecutor({ assignees: own }, { settings: { assignees: inherited } }) === 'kim';
    const forcedHold = autoStart && !picked.autoRun;
    if (forcedHold) picked = { ...picked, hold: true };
    const rev = (task.rev as number) + 1;
    await tx.update('asks', a.id as string, { status: 'cancelled', answeredAt: at, answeredBy: 'ledger' });
    await tx.update('tasks', task.id as string, { state: 'ready', runId: null, nextRunAt: null, nextStep: { kind: 'work', text: picked.text, by: 'ledger', at }, rev, updatedAt: at });
    await tx.append('thread', { v: ROW_V, taskId: task.id, at, by: 'ledger', kind: 'system', text: picked.note, runId: null, ref: null });
    const seq = await tx.append('transitions', { v: ROW_V, taskId: task.id, from: 'running', to: 'ready', rule, event, actor: 'ledger', rev, evidence: { migration: picked.why, askId: a.id, runId }, commandId: `migrate:${picked.why}:${String(a.id)}`, at });
    await tx.append('events', { v: ROW_V, type: 'task.transitioned', taskId: task.id, actor: 'ledger', payload: { from: 'running', to: 'ready', rule, branch: rule, event, transitionSeq: seq }, at });
    if (picked.hold) {
      // V15: held from `ready`, the owner decides when it resumes.
      await tx.update('tasks', task.id as string, { state: 'held', heldFrom: 'ready', heldAt: at, holdUntil: null, runId: null, nextRunAt: null, rev: rev + 1, updatedAt: at });
      const hseq = await tx.append('transitions', { v: ROW_V, taskId: task.id, from: 'ready', to: 'held', rule: 'V15', event: 'hold', actor: 'ledger', rev: rev + 1, evidence: { reason: stepText(forcedHold ? 'repair-held-for-owner' : 'withdrawn-superseded'), decider: 'owner', migration: picked.why }, commandId: `migrate:${picked.why}:hold:${String(a.id)}`, at });
      await tx.append('events', { v: ROW_V, type: 'task.transitioned', taskId: task.id, actor: 'ledger', payload: { from: 'ready', to: 'held', rule: 'V15', branch: 'V15', event: 'hold', transitionSeq: hseq }, at });
      await tx.append('events', { v: ROW_V, type: 'task.held', taskId: task.id, actor: 'ledger', payload: { reason: stepText(forcedHold ? 'repair-held-for-owner' : 'withdrawn-superseded'), decider: 'owner' }, at });
    }
  }
}
type MediaOp = 'mediaReserve' | 'mediaCommit' | 'mediaAbort' | 'mediaEvict' | 'mediaRemoved' | 'mediaDelete' | 'mediaPin' | 'mediaRows' | 'mediaStatus';
type FeedbackOp = 'fileFeedback' | 'draftFeedback' | 'sendFeedback' | 'closeFeedback' | 'withdrawFeedback' | 'feedback';

/** `v` of the rows this ledger appends: the major version of its contract, which names the shape of its events. */
const ROW_V = majorOf(ledgerContract.version);

export interface LedgerOptions {
  /** Where the replaced caller names are logged (`identity.claim.overridden`). */
  logger?: Pick<Logger, 'info'>;
  /** A storage handle already scoped to this module (`storage.namespace('ledger')`). */
  storage: Storage;
  clock?: Clock;
  ids?: IdFactory;
  retry?: Partial<RetryPolicy>;
  waits?: Partial<WaitPolicy>;
  exhaustion?: Exhaustion;
  /** Stage 3a (occupancy-v2.md 3.0): V4 of a dispatcher start refuses an effective executor other than `kim`. On unless `false` (the rollback switch). */
  executorGuard?: boolean;
  /** The change-authorship rollout (vcs-conflicts.md 14): `warn` (the default) records each registration that would be refused for a missing or foreign run or an invalid reviewer, `on` refuses it, `off` does neither. */
  changeAuthorship?: 'off' | 'warn' | 'on';
  /** Whether a question goes to a coordinator until it was read for and has its sentence (question-brief.md). Default `off`: every question goes to the owner, as an installation without a coordinator needs. */
  questionBriefs?: 'off' | 'on' | OwnerQuestions;
  /** How many task ids one query of `readyQueue` carries (default 5000; a test sets a small value to reach the chunk boundary). */
  readyQueueChunk?: number;
  /** Phrases (case-insensitive) that keep a change list out of the hand-in requests when its description has one; the host reads them from its settings. */
  submitExclude?: string[] | 'unreadable';
  /** The specification templates (`spec-templates.json`, core-schema 5.3b); the shipped ones when absent. */
  templates?: SpecTemplates;
  /** The workflow definition the engine consults (workflow-config.md); the built-in default when absent. A definition that fails `checkWorkflow` refuses to start. */
  workflow?: WorkflowDefinition;
  /**
   * Test seam. Runs inside the write transaction after a transition is applied and before the invariants are checked,
   * so a test can corrupt the state and watch the write roll back. Never set in production.
   */
  unsafeTestAfterApply?: (tx: Tx, taskId: string) => Promise<void>;
  /**
   * Test seam of write requests (R2). Runs inside the apply transaction after the writer planned and before it writes the target, so a test can change the target through the same
   * transaction handle and watch the conditional write refuse. It is not a race (transactions are serialized, `storage-serial.test.ts`). Never set in production.
   */
  unsafeTestBeforeTargetWrite?: (tx: Tx, op: RequestOp, args: Record<string, unknown>) => Promise<void>;
}

export interface Ledger {
  handlers: Handlers<typeof ledgerContract>;
}

type Rejected = { ok: false; reason: string; state: TaskView['state'] | null; rev: number | null };
type Applied = { ok: true; taskId: string; state: TaskView['state']; rev: number; transitionSeq: number; waitId?: string; askId?: string; answer?: Rec; priority?: { from: number; to: number }; title?: { from: string; to: string } };
type Result = Applied | Rejected;

class RevConflict extends Error {
  override name = 'RevConflict';
}

/** A row of a newer version stays in the store and is skipped by readers that cannot interpret it. */
const readable = (r: Rec): boolean => rowReadable(r, ROW_V);
/** `v` is a storage detail of the row; the contract's row shape does not carry it. */
const external = ({ v: _v, ...rest }: Rec): Rec => rest;
/** Rows written before MG2c have no `importOutcome`: it reads as null. */
const view = (r: Rec): TaskView =>
  ({ ...r, importOutcome: r.importOutcome ?? null, executor: cacheOf((r.assignees ?? null) as string[] | null), assignees: r.assignees ?? null, wakeAt: r.wakeAt ?? null, wakeEverySec: r.wakeEverySec ?? null, wakeNote: r.wakeNote ?? null, props: r.props ?? {}, kind: r.kind ?? 'default', milestone: r.milestone ?? null, spec: r.spec ?? null, specRev: r.specRev ?? 0, specState: r.specState ?? 'draft', pin: r.pin ?? null }) as unknown as TaskView;
/** Rows written before SP1 have no specification columns; a question has an owner only when it is a `spec_gap`. */
const askView = (r: Rec): Rec => ({ ...r, ownerKind: r.ownerKind ?? null, ownerId: r.ownerId ?? null, items: r.items ?? null, decision: r.decision ?? null, conclusion: r.conclusion ?? null, noticeKey: r.noticeKey ?? null, brief: r.brief ?? null });
/** An action of a judgment run that puts a brief on a question decides who sees it: only the host, the owner or a coordinator may send one (question-brief.md B3). */
const mayBrief = (ctx: CallContext | undefined): boolean => !ctx || ctx.principal.kind === 'system' || isOwnerActor(principalString(ctx.principal));
/** A row written before the roadmap import has no `projectId`: it reads as null (and has a task). */
const artifactView = (r: Rec): Rec => ({ ...r, taskId: r.taskId ?? null, projectId: r.projectId ?? null, ...(r.kind === 'feedback' ? { meta: sharedFeedbackMeta(r.meta) } : {}) });
/** The row of a media upload that did not end is not an artifact to any reader. */
const shownArtifact = (r: Rec): boolean => !(r.kind === 'media' && (r.meta as Rec).state === 'aborted');
const milestoneView = (r: Rec): Rec => ({ ...r, spec: r.spec ?? null, specRev: r.specRev ?? 0, specState: r.specState ?? 'draft', pin: r.pin ?? null, importedBy: r.importedBy ?? null });
/**
 * The kind inside an import entry key. A V2 file may refine a legacy `comment` into `decision`, `question`, `answer` or `result`; those four
 * count as `comment` here, so importing the same task again from a V2 file adds nothing the V1 import already stored. `note` and `system`
 * keep their own value (an adapter does not move an entry between them and the others across versions).
 */
const keyKind = (k: string): string => (k === 'decision' || k === 'question' || k === 'answer' || k === 'result' ? 'comment' : k);
const normTime = (t: string): string => new Date(t).toISOString();
/** An entry is identified by its content; identical entries are told apart by their count within the list. */
function entryKeysOf(entries: ReadonlyArray<{ at: string; by: string; kind: string; text: string }>): string[] {
  const seen = new Map<string, number>();
  return entries.map((e) => {
    const h = createHash('sha256').update(JSON.stringify([normTime(e.at), e.by, keyKind(e.kind), e.text])).digest('hex').slice(0, 24);
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return `${h}#${n}`;
  });
}
const stripPrefix = (v: string, p: string): string => (v.startsWith(p) ? v.slice(p.length) : v);

const P4_STATES = ['opened', 'shelved', 'submit_ready', 'submitted', 'withdrawn', 'released'];
/** Who may call a prototype change list a deliverable or reopen a closed one: the user or a coordinating session (caller-identity.md). */
const isIntentJudge = (by: string): boolean => isOwnerActor(by) || by === 'coordinator';

function isExcluded(description: string, phrases: string[]): boolean {
  const d = description.toLowerCase();
  return phrases.some((p) => p !== '' && d.includes(p.toLowerCase()));
}

/**
 * The rules of a p4 change list (a `change` artifact; the latest registration per `ref` is its state). `intent` is `deliverable` or `prototype` and is kept from the
 * earlier registration when not given (a first registration without it is a prototype). A prototype becomes a deliverable (after it was registered as one) only by the user or the coordinator with a
 * `basis` (the record that decided it). `author` (optional) names who made the change list when the owner or a coordinator registers it for a worker; any other caller can only name itself (`change-author-invalid`). `submit_ready` needs a deliverable, all checks, a reviewer other than the one who registered the change list, an earlier shelved
 * registration, and a description the host does not exclude. `by` is the caller's principal (bound at the handler boundary, caller-identity.md); `reviewedBy` is still a name the caller writes.
 */
/** The p4 registrations of one change list (or of all, without `ref`), oldest first by their own counter. */
function changesOf(rows: unknown, ref?: string): Rec[] {
  return (rows as Rec[]).filter((r) => (r.meta as Rec).vcs === 'p4' && (ref === undefined || (r.meta as Rec).ref === ref)).sort((a, b) => Number((a.meta as Rec).rev ?? 0) - Number((b.meta as Rec).rev ?? 0));
}

/**
 * What the authorship rules of vcs-conflicts.md 13 would refuse in a caller's p4 registration: an `opened` or `shelved` one that names no run of the task (`change-run-missing`) or a run that is not the caller's
 * (`change-run-not-caller`: the run-start of that run names another claimer, or the run is not the task's, or it was started by the dispatcher, or it is not the run that holds the task now); `submit_ready` whose `reviewedBy` is not an actor reference of a known kind
 * (`change-reviewer-invalid`). The dispatcher (code) and the owner or a coordinator are not asked for a run (13.8 decision 2). Reading fails open: a run-start that cannot be read counts as no flaw.
 */
async function authorshipFlaws(tx: Parameters<Parameters<Storage['transaction']>[0]>[0], taskId: string | undefined, runId: string | undefined, by: string, stored: Rec): Promise<string[]> {
  const out: string[] = [];
  const state = stored.state as string;
  if ((state === 'opened' || state === 'shelved') && by !== 'dispatcher' && !isIntentJudge(by)) {
    if (runId === undefined || runId === '') out.push('change-run-missing');
    else if (taskId !== undefined) {
      try {
        const starts = (await tx.find('transitions', { where: { taskId, event: 'run-start' } })) as unknown as Array<{ evidence: Rec | null }>;
        const start = starts.find((r) => r.evidence?.runId === runId);
        // The run must be the one that holds the task now: the id of a run that has ended is no proof of who is working. (The run-end registration of P1d-3a is not asked: it is written by the dispatcher through `claim-unit`.)
        const task = await tx.get('tasks', taskId);
        const live = task !== undefined && task !== null && task.state === 'running' && task.runId === runId;
        if (!start || start.evidence?.claimedBy !== by || !live) out.push('change-run-not-caller');
      } catch {
        // fail open
      }
    }
  }
  if (state === 'submit_ready') {
    const reviewer = (stored.checks as Rec | undefined)?.reviewedBy;
    if (typeof reviewer !== 'string' || !ActorRef.safeParse(reviewer).success || kindOf(reviewer) === undefined) out.push('change-reviewer-invalid');
  }
  return out;
}

async function p4ChangeRules(tx: Parameters<Parameters<Storage['transaction']>[0]>[0], meta: Rec, by: string, excluded: string[], unreadable: boolean, taskId: string | undefined): Promise<{ ok: true; meta: Rec } | { ok: false; reason: string }> {
  if (!P4_STATES.includes(meta.state as string)) return { ok: false, reason: 'change-state-invalid' };
  if (meta.intent !== undefined && meta.intent !== 'deliverable' && meta.intent !== 'prototype') return { ok: false, reason: 'change-intent-invalid' };
  if (typeof meta.ref !== 'string' || !/^[1-9][0-9]*$/.test(meta.ref)) return { ok: false, reason: 'change-ref-invalid' };
  // The order of the registrations of one change list is its own counter `rev`, not the clock (two registrations can share a millisecond and a clock can step back).
  const before = changesOf(await tx.find('artifacts', { where: { kind: 'change' } }), meta.ref);
  const prev = before.length > 0 ? (before[before.length - 1]!.meta as Rec) : undefined;
  // The author of a registration is the one who made the change list: `meta.author` when the owner or a coordinator registered it for a worker, else the registrant.
  let replaced: string[] = [];
  // The registrations a unit step wrote carry `via` (a caller cannot: registerArtifact strips it). A claim (V30, V31 claim) is no authorship; a `new` unit was made for the session that asked for it
  // (`requestedBy`, not the shared actor `dispatcher`); a run-end registration is by the worker of that run, whom the run-start of the task names (`claimedBy`, an `external` run) or, for a run the dispatcher started, the dispatcher.
  const runStarts = taskId === undefined || !before.some((x) => (x.meta as Rec).via === 'run') ? [] : ((await tx.find('transitions', { where: { taskId, event: 'run-start' } })) as unknown as Array<{ evidence: Rec | null }>);
  const workerOfRunId = (runId: unknown): string | undefined => {
    const st = runStarts.find((r) => r.evidence?.runId === runId);
    return typeof st?.evidence?.claimedBy === 'string' && st.evidence.claimedBy !== '' ? st.evidence.claimedBy : undefined;
  };
  const authorOf = (m: Rec): string => {
    if (m.via === 'new' && typeof m.requestedBy === 'string' && m.requestedBy !== '') return m.requestedBy;
    if (m.via === 'run') return workerOfRunId(m.runId) ?? String(m.by ?? 'unknown');
    return String(m.author ?? m.by ?? 'unknown');
  };
  if (meta.author !== undefined && !['opened', 'shelved'].includes(meta.state as string)) return { ok: false, reason: 'change-author-state' };
  if (meta.author !== undefined && (typeof meta.author !== 'string' || meta.author.trim() === '' || (meta.author !== by && !isIntentJudge(by)))) return { ok: false, reason: 'change-author-invalid' };
  // The author set: the registrants of the `opened` and `shelved` registrations. A registration that names an `author` and was made by the owner or a coordinator supersedes every earlier author: from then on the named author is the author source (the replaced ones are kept in `replacedAuthors` of that registration and in the thread).
  const authors = new Set<string>();
  const regs: Array<{ m: Rec; current: boolean }> = [...before.map((x) => ({ m: { ...(x.meta as Rec), runId: x.runId ?? (x.meta as Rec).runId } as Rec, current: false })), { m: { ...meta, by }, current: true }];
  for (const { m, current } of regs) {
    if (!['opened', 'shelved'].includes(m.state as string) || m.via === 'claim') continue;
    if (typeof m.author === 'string' && isIntentJudge(String(m.by ?? 'unknown'))) {
      if (current) replaced = [...authors].filter((x) => x !== m.author);
      authors.clear();
    }
    authors.add(authorOf(m));
  }
  const intent = (meta.intent as string | undefined) ?? (prev?.intent as string | undefined) ?? 'prototype';
  if (intent === 'deliverable' && prev?.intent !== 'deliverable') {
    // A run may register a deliverable from the first time with the task record that says so; a prototype already registered is changed only by the user or the coordinator.
    if (typeof meta.basis !== 'string' || meta.basis.trim() === '') return { ok: false, reason: 'change-basis-missing' };
    if (prev !== undefined && !isIntentJudge(by)) return { ok: false, reason: 'change-intent-needs-user' };
  }
  // A change list handed in or withdrawn is reopened only by the user or the coordinator.
  if ((prev?.state === 'submitted' || prev?.state === 'withdrawn' || prev?.state === 'released') && meta.state !== prev.state && !isIntentJudge(by)) return { ok: false, reason: 'change-closed' };
  if (meta.state === 'submit_ready') {
    if (intent !== 'deliverable') return { ok: false, reason: 'change-prototype-not-ready' };
    const checks = meta.checks as Rec | undefined;
    if (!checks || checks.shelved !== true || checks.built !== true || checks.tested !== true || typeof checks.reviewedBy !== 'string' || checks.reviewedBy.trim() === '') return { ok: false, reason: 'change-checks-incomplete' };
    if (prev === undefined || (prev.state !== 'shelved' && prev.state !== 'submit_ready')) return { ok: false, reason: 'change-not-shelved' };
    // A session is a principal `declared:<id>` and an actor reference `session:<id>`: both spellings of one session are the same author, so naming the author's own session by its reference is still a self-review.
    const same = (x: string) => (x.startsWith('declared:') ? `session:${x.slice('declared:'.length)}` : x);
    const authorRefs = new Set([...authors].map(same));
    if (authors.size === 0 || authors.has(checks.reviewedBy) || authors.has(by) || authors.has('unknown') || authorRefs.has(same(checks.reviewedBy)) || authorRefs.has(same(by))) return { ok: false, reason: 'change-self-review' };
    // A list of excluded phrases that exists but cannot be read stops hand-in requests altogether (a request to a person is the guarded action).
    if (unreadable) return { ok: false, reason: 'change-exclude-unreadable' };
    if (isExcluded(String(meta.description ?? prev.description ?? ''), excluded)) return { ok: false, reason: 'change-description-excluded' };
  }
  return { ok: true, meta: { ...meta, intent, by, rev: before.length + 1, description: meta.description ?? prev?.description ?? '', ...(replaced.length > 0 ? { replacedAuthors: replaced } : {}) } };
}

/** The effective assignees of a task row (its own set, else its project's, else the default), the one copy: `ledger.todo` (work items) and `ledger.readyQueue` both use it. `cache` holds the project sets already read in this transaction. */
async function assigneesOfRow(tx: Tx, r: Rec, cache: Map<string, readonly string[] | null>): Promise<readonly string[]> {
  const pid = (r.project as string | null | undefined) ?? null;
  if (pid !== null && !cache.has(pid)) cache.set(pid, (((await tx.get('projects', pid))?.settings as { assignees?: readonly string[] | null } | undefined)?.assignees) ?? null);
  return effectiveAssignees({ assignees: r.assignees as readonly string[] | null }, pid !== null ? { settings: { assignees: cache.get(pid) ?? null } } : null);
}

/**
 * The conditions that together mean "the field is not `value`": the storage has no not-equal operator, so a value below and a value above are two queries whose rows are joined.
 * Nothing here is about the order of states: any string other than `value` is below or above it.
 */
const notEqualConds = (value: string): Array<{ lt: string } | { gt: string }> => [{ lt: value }, { gt: value }];

/** True when every assignee is an autonomous actor: the dispatcher serves the task and nobody else is asked to work on it. */
const servedByDispatcher = (set: readonly string[]): boolean => set.every((e) => kindOf(e)?.autonomous === true);

export async function createLedger(opts: LedgerOptions): Promise<Ledger> {
  const { storage } = opts;
  // A test seam that changes the target inside a write is for tests only: a production start with one set is refused, so a stray option cannot reach a real ledger.
  if (opts.unsafeTestBeforeTargetWrite && process.env.NODE_ENV !== 'test' && process.env.VITEST === undefined) throw new Error('unsafeTestBeforeTargetWrite is a test seam and cannot be set outside a test run');
  const authorshipMode = opts.changeAuthorship ?? 'warn';
  const unreadable = opts.submitExclude === 'unreadable';
  const excluded = Array.isArray(opts.submitExclude) ? opts.submitExclude : [];
  /** The change lists ready to submit (the latest artifact of each ref is `submit_ready` for a deliverable that is not excluded), in storage order. One reader for `submitRequests` and `todo`. */
  const submitRowsOf = (rows: unknown): Array<Record<string, unknown>> => {
    const latest = new Map<string, Rec>();
    for (const r of changesOf(rows)) {
      const m = r.meta as Rec;
      if (typeof m.ref === 'string') latest.set(m.ref, r);
    }
    const out: Array<Record<string, unknown>> = [];
    for (const r of latest.values()) {
      const m = r.meta as Rec;
      if (m.state !== 'submit_ready' || m.intent !== 'deliverable' || isExcluded(String(m.description ?? ''), excluded)) continue;
      out.push({ ref: m.ref, taskId: r.taskId, artifactId: r.id, description: String(m.description ?? ''), checks: m.checks ?? {}, by: String(m.by ?? ''), registeredAt: r.registeredAt });
    }
    return out;
  };
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const cfg: LedgerConfig = {
    retry: { ...DEFAULT_CONFIG.retry, ...opts.retry },
    waits: { ...DEFAULT_CONFIG.waits, ...opts.waits },
    exhaustion: opts.exhaustion ?? DEFAULT_CONFIG.exhaustion,
    executorGuard: opts.executorGuard,
  };
  const workflow = opts.workflow ?? defaultWorkflow();
  const flaws = checkWorkflow(workflow, engineFacts());
  if (flaws.length > 0) throw new Error(`the workflow definition ${workflow.id} is not valid: ${flaws.slice(0, 5).map((f) => `${f.code} at ${f.where}`).join('; ')}${flaws.length > 5 ? `; and ${flaws.length - 5} more` : ''}`);
  await storage.define(ledgerSchema);
  await ensureSchema({ storage, namespace: 'ledger', migrations: MIGRATIONS, current: LEDGER_SCHEMA_VERSION, appVersion: ledgerContract.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);
  // A template file that is not valid is refused here, not at the first task that reads it (review of SP1, P3).
  const templates = opts.templates ? SpecTemplatesSchema.parse(opts.templates) : SHIPPED_SPEC_TEMPLATES;

  /**
   * A question as readers get it: the recommendation is the one of its sentence. With the setting off a stored sentence is not shown (nobody keeps it up to date) and does not count, except the
   * one of a command that a coordinator looked at (`standingFor`): it says what was found.
   */
  const shownAsk = (a: Rec): Rec => (briefsOn || (a.kind === 'spec_gap' && asksForCommand((a.items ?? []) as never)) ? { ...a, recommend: recommendOf(a as never) } : { ...a, brief: null });
  /**
   * What stands between a question and the owner, for every list of open questions; null: nothing. A command a model wrote is looked at by a coordinator first, so a question
   * about one follows the same rule where the others are not held back (`briefs: 'off'`): it reaches the owner with a sentence, never without.
   */
  const standingFor = async (tx: Tx, a: unknown): Promise<BriefStanding | null> => {
    const ask = a as AskView;
    if (!briefsOn && !(ask.kind === 'spec_gap' && asksForCommand(ask.items ?? []))) return null;
    return briefs.standingOf(tx, ask as never, clock.now().getTime());
  };
  const mkEnv = (tx: Tx): Env => ({ tx, now: clock.now().getTime(), cfg, ids, templates, ...(briefsOn ? { briefOfRun: (ask, brief, by, at) => briefs.ofRun(tx, askView(ask) as unknown as AskView, brief, by, at) } : {}) });
  const stamp = (env: Env): string => iso(new Date(env.now));

  async function lookupCommand(tx: Tx, commandId: string): Promise<unknown | undefined> {
    const prev = await tx.get('commands', commandId);
    return prev ? prev.result : undefined;
  }
  /**
   * The one order of a command that is judged by its caller: judge the caller, THEN look up the command id, then write. A remembered success is the answer to the caller who made it;
   * a connection that repeats its id gets the refusal, not the result. The guard is a required argument, so a handler cannot take the replay without naming its caller rule. It returns a
   * refusal result, or null to go on (a guard that refuses by throwing, as the request handlers do, is also fine). Returns the refusal, or the remembered result, or undefined for a new command.
   */
  const judgedThenReplayed = async (tx: Tx, commandId: string, guard: () => unknown | Promise<unknown>): Promise<unknown | undefined> => {
    const refused = await guard();
    if (refused !== null && refused !== undefined) return refused;
    return lookupCommand(tx, commandId);
  };
  /** The guard of a command that has no caller rule (it is open to every caller, or its caller is judged by the connection layer before it reaches the ledger): said out loud, never left out. */
  const NO_CALLER_RULE = (): null => null;
  /**
   * The exception: a command whose caller is judged from a row or inside the state machine AFTER the command id is looked up (`answerSpecGap`, `answerTodo`, `assignTodo`, `fireCore`, `transitionCore`).
   * `replay-order.test.ts` lists them and fails when another handler calls this; moving one onto `judgedThenReplayed` needs the caller bound to the stored command (the next unit, #2161).
   */
  const replayedBeforeJudging = (tx: Tx, commandId: string): Promise<unknown | undefined> => lookupCommand(tx, commandId);
  /** The refusal of a command that is for the owner, a coordinator and the host only: any other connection gets `not-owner`. */
  const ownerOrHostOnly = (ctx: CallContext | undefined): { ok: false; reason: string; state: null; rev: null } | null =>
    ctx && ctx.principal.kind !== 'system' && !isOwnerActor(principalString(ctx.principal)) ? { ok: false, reason: 'not-owner', state: null, rev: null } : null;
  /** by: the caller, for a command whose maker can ask later whether it is stored (`commandStored`). */
  const remember = async (tx: Tx, commandId: string, result: unknown, at: string, by: string | null = null): Promise<void> => {
    await tx.insert('commands', { id: commandId, result, at, by, request: by === null ? null : commandId });
  };

  async function logTransition(
    tx: Tx,
    t: { taskId: string; from: string | null; to: string; rule: string; branch: string; event: string; actor: string; rev: number; evidence: Rec; commandId: string; at: string; events?: Plan['events'] },
  ): Promise<number> {
    const seq = await tx.append('transitions', { v: ROW_V, taskId: t.taskId, from: t.from, to: t.to, rule: t.rule, event: t.event, actor: t.actor, rev: t.rev, evidence: t.evidence, commandId: t.commandId, at: t.at });
    await tx.append('events', { v: ROW_V,
      type: 'task.transitioned',
      taskId: t.taskId,
      actor: t.actor,
      payload: { from: t.from, to: t.to, rule: t.rule, branch: t.branch, event: t.event, transitionSeq: seq },
      at: t.at,
    });
    for (const e of t.events ?? []) await tx.append('events', { v: ROW_V, type: e.type, taskId: t.taskId, actor: t.actor, payload: { ...e.payload, transitionSeq: seq }, at: t.at });
    await outbox.record(tx, {
      component: 'ledger',
      kind: 'decision',
      name: 'ledger.transition.applied',
      actor: t.actor,
      taskId: t.taskId,
      commandId: t.commandId,
      transitionSeq: seq,
      reason: t.rule,
      inputs: { event: t.event, from: t.from, to: t.to, rev: t.rev, branch: t.branch, evidence: t.evidence },
      outcome: `${t.from ?? 'none'}->${t.to}`,
    });
    return seq;
  }

  const reject = async (actor: string, taskId: string | null, commandId: string, reason: string, state: TaskView['state'] | null, rev: number | null, event?: string): Promise<Rejected> => {
    await outbox.recordAlone({
      component: 'ledger',
      kind: 'failure',
      name: 'ledger.transition.rejected',
      actor,
      taskId,
      commandId,
      reason,
      inputs: event ? { event } : {},
      outcome: 'rejected',
    });
    return { ok: false, reason, state, rev };
  };

  // -------------------------------------------------------------------------------------------
  // V1

  interface CreateInput {
    commandId: string;
    title: string;
    body: Rec;
    lane: 'fast' | 'normal';
    actor: string;
    ack: 'auto' | 'user';
    tier: 'small' | 'large';
    priority: number;
    project: string | null;
    origin: string;
    blockedBy: string[];
    needs: unknown[];
    state?: 'backlog' | 'ready';
    via?: string;
    kind?: string;
    milestone?: string | null;
    spec?: Spec | null;
    executor?: 'kim' | 'external' | null;
    /** Judgment `create` only: start `ready` when the gate passes (INTAKE_START); when a strict gate refuses, create `backlog` and write the `intake.gate-refused` line instead of refusing. */
    startIfGate?: boolean;
  }

  /** Creates a task inside the caller's transaction (V1). Returns the reason when the row is refused. */
  /**
   * The earlier `clarifying` entries of the same author and channel that `post` answers. An entry the judgment already handled (dropped, routed, created) between the question and `post`
   * breaks the pair: the user wrote something else in between (such as "ok thanks"), so `post` is not read as the answer and the question is neither closed nor mixed into the new task.
   */
  async function pairedQuestions(tx: Tx, post: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const mine = await tx.find('inbox', { where: { by: post.by, channel: post.channel }, orderBy: [{ field: 'at' }] });
    return mine.filter((q) => q.status === 'clarifying' && q.id !== post.id && (q.at as string) <= (post.at as string) && !mine.some((o) => o.id !== q.id && o.id !== post.id && o.status !== 'new' && o.status !== 'clarifying' && (o.at as string) > (q.at as string) && (o.at as string) < (post.at as string)));
  }

  async function createTask(tx: Tx, env: Env, req: CreateInput, requester?: string): Promise<{ ok: true; id: string; state: TaskView['state']; rev: number } | { ok: false; reason: string }> {
    if (!req.title.trim()) return { ok: false, reason: 'title-required' };
    if (req.lane === 'fast' && actorClass(req.actor) !== 'user') return { ok: false, reason: 'fast-lane-requires-user' };
    const cls = actorClass(req.actor);
    if (!cls) return { ok: false, reason: 'actor-not-allowed' };
    // An external task is created only by its own tracker (I8). A local task is not created by a tracker.
    if (req.origin !== 'local' && req.actor !== req.origin) return { ok: false, reason: 'origin-actor-mismatch' };
    if (req.origin === 'local' && cls === 'tracker') return { ok: false, reason: 'origin-actor-mismatch' };
    const blockedBy = [...new Set(req.blockedBy)];
    for (const b of blockedBy) if (!(await tx.get('tasks', b))) return { ok: false, reason: 'blockedBy-unknown' };
    const at = stamp(env);
    let state: TaskView['state'] = req.lane === 'fast' ? 'ready' : (req.state ?? (req.startIfGate ? INTAKE_START : 'backlog'));
    // Specification (core-schema 5.3b): the milestone must exist in the task's project, a light task without a check gets the template check,
    // and a task that starts `ready` passes the gate of its tier (SV9, V1 with `ready`).
    const kind = req.kind ?? 'default';
    const milestone = req.milestone ?? null;
    // A model's `basis.source='user'` is not a person's (only a user's create keeps it).
    let spec: Spec | null = req.spec ? claimBasis(req.spec, null, cls === 'user') : null;
    if (milestone !== null) {
      const m = await tx.get('milestones', milestone);
      if (!m) return { ok: false, reason: 'milestone-unknown' };
      if (req.project !== null && m.projectId !== req.project) return { ok: false, reason: 'milestone-project-mismatch' };
    }
    const pin = await pinFor(tx, templates, req.project);
    const specEvents: Array<{ type: string; payload: Rec }> = [];
    const subject = { id: null, project: req.project, kind, milestone, spec, specState: 'draft' as const, pin };
    if ((await tierOfTask(tx, subject)) === 'light' && spec?.goal && !spec.check) {
      const w = withTemplateCheck(templates, kind, pin, spec);
      spec = w.spec;
      specEvents.push(w.event);
    }
    let gateRefused: string | null = null;
    if (state === 'ready') {
      const g = await evaluateTaskGate(tx, templates, { ...subject, spec });
      if (g.refuse && req.startIfGate && req.lane !== 'fast' && req.state === undefined) {
        // The intake keeps the request: it waits in `backlog` and says why (the same refusal V2 gives to the stored task).
        gateRefused = g.refuse;
        state = 'backlog';
      } else if (g.refuse) return { ok: false, reason: g.refuse };
      else specEvents.push(...g.events);
    }
    const explicitAssignees = req.executor ? assigneesOfExecutor(req.executor) : null;
    const id = (await tx.insert('tasks', {
      state,
      executor: null,
      assignees: explicitAssignees,
      wakeAt: null,
      wakeEverySec: null,
      wakeNote: null,
      rev: 1,
      lane: req.lane,
      priority: req.priority,
      title: req.title,
      body: req.origin !== 'local' || (typeof req.body.description === 'string' && req.body.description.trim() !== '') ? req.body : { ...req.body, description: originDescription({ title: req.title, body: req.body, goal: spec?.goal, by: requester ?? req.actor, via: req.via ?? 'create', at }) },
      ack: req.ack,
      tier: req.tier,
      nextStep: null,
      nextRunAt: null,
      blockedBy,
      needs: req.needs,
      project: req.project,
      origin: req.origin,
      heldFrom: null,
      heldAt: null,
      importOutcome: null,
      holdUntil: null,
      runId: null,
      kind,
      milestone,
      spec,
      specRev: 0,
      specState: 'draft',
      pin,
      createdAt: at,
      updatedAt: at,
    })) as string;
    await logTransition(tx, {
      taskId: id,
      from: null,
      to: state,
      rule: 'V1',
      branch: 'V1',
      event: 'create',
      actor: req.actor,
      rev: 1,
      evidence: req.via ? { via: req.via } : {},
      commandId: req.commandId,
      at,
    });
    for (const e of specEvents) await tx.append('events', { v: ROW_V, type: e.type, taskId: id, actor: req.actor, payload: e.payload, at });
    if (gateRefused !== null) {
      const line: IntakeGateRefused = { event: 'intake.gate-refused', reason: gateRefused, tier: req.tier, via: req.via ?? '' };
      await tx.append('thread', { v: ROW_V, taskId: id, at, by: 'ledger', kind: 'system', text: JSON.stringify(line), runId: null, ref: null });
      if (opts.unsafeTestAfterApply) await opts.unsafeTestAfterApply(tx, id); // test seam: a failure here must roll back the task, its transition and the line together
    }
    await assertTask(tx, id);
    return { ok: true, id, state, rev: 1 };
  }

  // -------------------------------------------------------------------------------------------
  // The transition engine

  /** An owner's words on a finished task would reach nobody (no run, no list shows a done task), so they reopen it with those words as the next step (V18). */
  async function reopenForOwner(tx: Tx, env: Env, taskId: string, text: string, commandId: string): Promise<void> {
    const task = (await tx.get('tasks', taskId)) as unknown as TaskView | undefined;
    if (!task || task.state !== 'done') return;
    const p: Plan = { ok: true, rule: 'V18', branch: 'V18:user', to: 'ready', patch: { state: 'ready', runId: null, nextStep: { kind: 'work', text: text.slice(0, 4000), by: 'user', at: stamp(env) } }, bump: true, waitUpdates: [], askUpdates: [], thread: [], events: [], extra: {} };
    await applyPlan(tx, env, task, p, { event: 'reopen', actor: 'user', evidence: { text: text.slice(0, 4000) }, commandId: `${commandId}:reopen` });
  }

  async function applyPlan(tx: Tx, env: Env, task: TaskView, p: Plan, req: { event: EventName; actor: string; evidence: Rec; commandId: string }): Promise<Applied> {
    const at = stamp(env);
    const ext = externalFieldViolations(p.patch, p.rule);
    if (ext.length) throw new InvariantError(task.id, ext);
    const rev = p.bump ? task.rev + 1 : task.rev;
    const ok = await tx.update('tasks', task.id, { ...p.patch, rev, updatedAt: at }, { rev: task.rev });
    if (!ok) throw new RevConflict();
    for (const u of p.waitUpdates) await tx.update('waits', u.id, u.patch);
    if (p.newWait) await tx.insert('waits', p.newWait);
    for (const u of p.askUpdates) await tx.update('asks', u.id, u.patch);
    if (p.newAsk) await tx.insert('asks', p.newAsk);
    if (p.newNotice) await tx.insert('asks', p.newNotice);
    for (const a of p.newArtifacts ?? []) {
      const m = a.meta as Rec;
      // I13, checked again where the row is written: a unit another task owns is never taken over by a registration.
      if (OWNED_UNIT_STATES.includes(String(m.state)) && typeof m.unitKey === 'string') {
        const owner = unitOwner(await tx.find('artifacts', { where: { kind: 'change' } }), m.unitKey);
        if (owner !== null && owner !== task.id) throw new InvariantError(task.id, ['I13']);
      }
      await tx.insert('artifacts', a);
      await assertArtifact(tx, a.id as string);
    }
    for (const t of p.thread) await tx.append('thread', { v: ROW_V, taskId: task.id, at, by: t.by, kind: t.kind, text: t.text, runId: t.runId ?? null, ref: t.ref ?? null });
    const seq = await logTransition(tx, {
      taskId: task.id,
      from: task.state,
      to: p.to,
      rule: p.rule,
      branch: p.branch,
      event: req.event,
      actor: req.actor,
      rev,
      evidence: { ...req.evidence, ...(p.logEvidence ?? {}) },
      commandId: req.commandId,
      at,
      events: p.events,
    });
    // A task that is done has no open `spec_gap` question (I10) and no notice that was open before the move (N3): they are cancelled in the same transaction. The notice that this very transition opened (N1a) stays.
    if (p.to === 'done') for (const a of await tx.find('asks', { where: { taskId: task.id, status: 'open' }, limit: 20 })) if (!blocksTask(a.kind as string) && a.id !== p.newNotice?.id) await tx.update('asks', a.id as string, { status: 'cancelled' });
    if (opts.unsafeTestAfterApply) await opts.unsafeTestAfterApply(tx, task.id);
    await assertTask(tx, task.id);
    const out: Applied = { ok: true, taskId: task.id, state: p.to, rev, transitionSeq: seq };
    if (p.extra.waitId) out.waitId = p.extra.waitId;
    if (p.extra.askId) out.askId = p.extra.askId;
    if (p.extra.answer) out.answer = p.extra.answer;
    if (p.extra.priority) out.priority = p.extra.priority;
    if (p.extra.title) out.title = p.extra.title;
    return out;
  }

  const elicit = createElicitation({ rowV: ROW_V, ids });
  const questionSettings = typeof opts.questionBriefs === 'object' ? opts.questionBriefs : OwnerQuestions.parse({ briefs: opts.questionBriefs ?? 'off' });
  const briefs = createBriefs({ rowV: ROW_V, askView, settings: questionSettings });
  const briefsOn = questionSettings.briefs === 'on';
  /** Why a question is not put to the owner (question-brief.md); null when it is. */
  const heldBackOf = async (a: Rec): Promise<string | null> => {
    const s = await storage.transaction((tx) => standingFor(tx, a));
    return s !== null && s.gaps.length > 0 ? heldBackText(s) : null;
  };

  /**
   * A `manual:` route of the active definition (workflow-config.md 6.2 point 3): the owner-defined step inside one category. The route's class, guards and
   * `requires` are checked here; the effects are the closed ones that need no decider (`set-property`, `note`). Nothing else changes: not the category,
   * not an ask or a wait, so no invariant can be touched (`checkWorkflow` refuses the routes that would).
   */
  async function fireCore(req: { commandId: string; taskId: string; route: string; rev: number; actor: string; values: Record<string, string | number> }): Promise<Result> {
    type Out = { kind: 'done'; result: Result } | { kind: 'rejected'; reason: string; state: TaskView['state'] | null; rev: number | null };
    const event = `manual:${req.route}`;
    let out: Out;
    try {
      out = await storage.transaction(async (tx): Promise<Out> => {
        const prev = await replayedBeforeJudging(tx, req.commandId);
        if (prev) return { kind: 'done', result: prev as Result };
        const row = await tx.get('tasks', req.taskId);
        if (!row) return { kind: 'rejected', reason: 'no-such-task', state: null, rev: null };
        const task = view(row);
        const env = mkEnv(tx);
        const route = workflow.routes.find((r) => r.id === req.route && r.event.startsWith('manual:'));
        if (!route) return { kind: 'rejected', reason: 'workflow-route-missing', state: task.state, rev: task.rev };
        if (task.rev !== req.rev) return { kind: 'rejected', reason: 'rev-mismatch', state: task.state, rev: task.rev };
        if (!(route.from === 'any' || route.from.includes(task.state))) return { kind: 'rejected', reason: 'workflow-route-missing', state: task.state, rev: task.rev };
        if (!route.actors.some((c) => callerClassesOf(req.actor).includes(c))) return { kind: 'rejected', reason: 'workflow-actor-not-allowed', state: task.state, rev: task.rev };
        const facts = await guardFactsOf(tx, env, task);
        if (!route.guards.every((g) => guardHolds(g, facts))) return { kind: 'rejected', reason: 'workflow-guard-failed', state: task.state, rev: task.rev };
        const specs = new Map(workflow.properties.map((p) => [p.name, p] as const));
        const given: Record<string, string | number> = {};
        for (const name of route.requires) {
          const spec = specs.get(name);
          const raw = req.values[name];
          const v = spec?.type === 'number' && typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw;
          if (v === undefined || !spec) return { kind: 'rejected', reason: `requires:${name}`, state: task.state, rev: task.rev };
          const okType = spec.type === 'number' ? typeof v === 'number' : spec.type === 'enum' ? typeof v === 'string' && (spec.values ?? []).includes(v) : typeof v === 'string' && (spec.type !== 'timestamp' || !Number.isNaN(Date.parse(v)));
          if (!okType) return { kind: 'rejected', reason: `requires:${name}`, state: task.state, rev: task.rev };
          given[name] = v;
        }
        const props: Record<string, string | number> = { ...(task.props ?? {}) };
        const thread: Plan['thread'] = [];
        for (const e of route.effects) {
          if (e.name === 'set-property') {
            const name = String(e.args['name'] ?? '');
            const v = e.args['value'] !== undefined ? (e.args['value'] as string | number) : given[name];
            if (!specs.has(name) || v === undefined) return { kind: 'rejected', reason: `requires:${name}`, state: task.state, rev: task.rev };
            props[name] = v;
          } else if (e.name === 'note') thread.push({ by: req.actor, kind: 'note', text: String(e.args['key'] ?? route.id) });
        }
        const p: Plan = { ok: true, rule: route.id, branch: route.branch, to: task.state, patch: { props }, bump: true, waitUpdates: [], askUpdates: [], thread, events: [], extra: {}, logEvidence: { values: given } };
        const result = await applyPlan(tx, env, task, p, { event: event as EventName, actor: req.actor, evidence: {}, commandId: req.commandId });
        await remember(tx, req.commandId, result, stamp(env));
        return { kind: 'done', result };
      });
    } catch (e) {
      if (e instanceof InvariantError) out = { kind: 'rejected', reason: `invariant:${e.ids.join(',')}`, state: null, rev: null };
      else if (e instanceof RevConflict) out = { kind: 'rejected', reason: 'rev-mismatch', state: null, rev: null };
      else throw e;
    }
    if (out.kind === 'done') return out.result;
    return reject(req.actor, req.taskId, req.commandId, out.reason, out.state, out.rev, event);
  }

  /** What route guards read, from the task row and its open ask and wait in this transaction. A guard over anything else holds (GuardFacts). */
  async function guardFactsOf(tx: Tx, env: Env, task: TaskView): Promise<GuardFacts> {
    const openAsk = (await tx.find('asks', { where: { taskId: task.id, status: 'open' }, limit: 5 })).find((x) => blocksTask(x.kind as string));
    const openWait = (await tx.find('waits', { where: { taskId: task.id, resolvedAt: { isNull: true } }, limit: 1 }))[0];
    return {
      props: { ack: task.ack, project: task.project ?? null, priority: (task as unknown as { priority?: number }).priority ?? null, ...Object.fromEntries(workflow.properties.map((p) => [p.name, null] as const)), ...(task.props ?? {}) },
      hasOpenAsk: !!openAsk,
      openAskDecision: (openAsk?.decision as string | null | undefined) ?? null,
      hasOpenWait: !!openWait,
      now: iso(new Date(env.now)),
    };
  }

  /** Runs a step in a transaction of its own, or in the one the caller is in (transactions do not nest). */
  const runIn = (tx?: Tx) => <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => (tx ? fn(tx) : storage.transaction(fn));

  /** One transition in its own transaction, or in the caller's (`within`): then a broken invariant is thrown, so the caller's transaction rolls back as a whole. `quiet` leaves the rejection trace to the caller. */
  async function transitionCore(req: { commandId: string; taskId: string; event: EventName; rev: number; actor: string; evidence: Rec }, quiet = false, within?: Tx): Promise<Result> {
    type Out = { kind: 'done'; result: Result } | { kind: 'rejected'; reason: string; state: TaskView['state'] | null; rev: number | null };
    let out: Out;
    try {
      out = await runIn(within)(async (tx): Promise<Out> => {
        const prev = await replayedBeforeJudging(tx, req.commandId);
        if (prev) return { kind: 'done', result: prev as Result };
        const row = await tx.get('tasks', req.taskId);
        if (!row) return { kind: 'rejected', reason: 'no-such-task', state: null, rev: null };
        const task = view(row);
        const env = mkEnv(tx);
        const d = await decide(env, task, req);
        if (!d.ok) return { kind: 'rejected', reason: d.reason, state: task.state, rev: task.rev };
        // The decider decided what the event does; the definition says whether that route is open to this caller (workflow-config.md decision 2).
        const facts = await guardFactsOf(tx, env, task);
        const open = permitsTransition(workflow, { event: req.event, from: task.state, toCategory: d.to, callerClasses: callerClassesOf(req.actor), ...(ENGINE_SENT.includes(req.event) ? {} : { facts }) });
        if (!open.ok) return { kind: 'rejected', reason: ENGINE_SENT.includes(req.event) ? 'workflow-gap' : open.reason, state: task.state, rev: task.rev };
        const result = await applyPlan(tx, env, task, d, req);
        await remember(tx, req.commandId, result, stamp(env), req.actor);
        return { kind: 'done', result };
      });
    } catch (e) {
      if (within) throw e;
      if (e instanceof InvariantError) out = { kind: 'rejected', reason: `invariant:${e.ids.join(',')}`, state: null, rev: null };
      else if (e instanceof RevConflict) out = { kind: 'rejected', reason: 'rev-mismatch', state: null, rev: null };
      else throw e;
    }
    if (out.kind === 'done') return out.result;
    const rejected: Rejected = { ok: false, reason: out.reason, state: out.state, rev: out.rev };
    if (quiet) return rejected;
    return reject(req.actor, req.taskId, req.commandId, out.reason, out.state, out.rev, req.event);
  }

  // -------------------------------------------------------------------------------------------
  // Judgment actions (09 4.3)

  /** The sentence the assistant says back: one short line, or nothing. Returns null for none and undefined for a sentence that is not valid. */
  const sentenceOf = (v: unknown): string | null | undefined => {
    const t = typeof v === 'string' ? v.trim() : '';
    if (!t) return null;
    return /[\r\n]/.test(t) || t.length > 300 ? undefined : t;
  };

  const normalizeTitle = (t: string): string => t.trim().replace(/\s+/g, ' ').toLowerCase();

  type JResult = { index: number; op: string; ok: boolean; reason?: string; taskId?: string; outcome?: string };

  async function postOf(tx: Tx, via: string): Promise<{ by: string; at: string } | null> {
    if (via.startsWith('thread:')) {
      const rows = await tx.read('thread', Number(via.slice('thread:'.length)) - 1, 1);
      const r = rows[0];
      return r && r.seq === Number(via.slice('thread:'.length)) ? { by: r.by as string, at: r.at as string } : null;
    }
    const r = await tx.get('inbox', stripPrefix(via, 'inbox:'));
    return r ? { by: r.by as string, at: r.at as string } : null;
  }

  /** The ops that change the task a judgment run read. */
  const TASK_OPS: readonly string[] = ['answer', 'promote', 'demote', 'hold', 'close', 'resolve-judgment'];

  /** What a judgment run is about, as stored now: the task, and for J3 the wait, which must be open on a waiting task. Null when that is gone. The claim and the settle of a run ask this one question. */
  async function judgmentState(tx: Tx, about: { taskId: string; waitId?: string | undefined }): Promise<{ task: TaskView; wait: Rec | null } | null> {
    const row = await tx.get('tasks', about.taskId);
    if (!row) return null;
    const task = view(row);
    if (about.waitId === undefined) return { task, wait: null };
    const wait = await tx.get('waits', about.waitId);
    return wait && wait.taskId === task.id && wait.resolvedAt === null && wait.kind === 'judgment' && task.state === 'waiting' ? { task, wait } : null;
  }
  /** The request text of a task as a run read it. An edit of it does not raise the revision (V22, V36, V37: a running run would lose its result), so a judgment compares it too. */
  const textOf = (task: TaskView): string => createHash('sha256').update(canonicalJson([task.title, task.body])).digest('hex');
  async function judgmentMark(tx: Tx, key: string): Promise<JudgmentMark> {
    const r = await tx.get('judgments', key);
    return { key, state: (r?.state as JudgmentMark['state'] | undefined) ?? 'open', attempts: (r?.attempts as number | undefined) ?? 0, runFailures: (r?.runFailures as number | undefined) ?? 0 };
  }
  async function putJudgmentMark(tx: Tx, { key, ...rest }: JudgmentMark, at: string): Promise<void> {
    if (!(await tx.update('judgments', key, { ...rest, updatedAt: at }))) await tx.insert('judgments', { id: key, ...rest, updatedAt: at });
  }

  async function rejectJudgment(subId: string, index: number, op: string, reason: string, taskId: string | null, within?: Tx): Promise<JResult> {
    const result: JResult = { index, op, ok: false, reason, ...(taskId ? { taskId } : {}) };
    return runIn(within)(async (tx) => {
      const env = mkEnv(tx);
      const prev = await judgedThenReplayed(tx, `j:${subId}`, NO_CALLER_RULE);
      if (prev) return prev as JResult;
      const at = stamp(env);
      const task = taskId ? await tx.get('tasks', taskId) : null;
      const key = taskId ?? 'judgment';
      await tx.append('transitions', { v: ROW_V, taskId: key, from: task ? (task.state as string) : null, to: task ? (task.state as string) : 'none', rule: 'J0', event: `judgment:${op}`, actor: 'judgment', rev: task ? (task.rev as number) : 0, evidence: { reason }, commandId: subId, at });
      await tx.append('events', { v: ROW_V, type: 'judgment.action.rejected', taskId: key, actor: 'judgment', payload: { op, reason, index }, at });
      await outbox.record(tx, { component: 'ledger', kind: 'failure', name: 'ledger.judgment_action.rejected', actor: 'judgment', taskId, commandId: subId, reason, inputs: { op, index }, outcome: 'rejected' });
      await remember(tx, `j:${subId}`, result, at);
      return result;
    });
  }

  async function judgmentAction(runId: string | null, commandId: string, index: number, raw: { op: string } & Rec, within?: Tx, read?: JudgmentRead | null): Promise<JResult> {
    const subId = `${commandId}:${index}`;
    const op = raw.op;
    const refuse = (id: string, i: number, o: string, reason: string, tid: string | null) => rejectJudgment(id, i, o, reason, tid, within);
    const done = await runIn(within)((tx) => judgedThenReplayed(tx, `j:${subId}`, NO_CALLER_RULE));
    if (done) return done as JResult;
    if (!JUDGMENT_OPS.includes(op)) return refuse(subId, index, op, 'op-not-requestable', typeof raw.taskId === 'string' ? raw.taskId : null);
    const schema = JudgmentOps[op as keyof typeof JudgmentOps];
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return refuse(subId, index, op, 'action-invalid', typeof raw.taskId === 'string' ? raw.taskId : null);
    const a = parsed.data as Rec;
    const taskId = typeof a.taskId === 'string' ? a.taskId : null;

    const viaTransition = async (event: EventName, rev: number, actor: string, evidence: Rec, tid: string): Promise<JResult> => {
      const r = await transitionCore({ commandId: subId, taskId: tid, event, rev, actor, evidence }, true, within);
      if (!r.ok) return refuse(subId, index, op, r.reason, tid);
      return remember1(subId, { index, op, ok: true, taskId: tid });
    };
    const remember1 = (id: string, result: JResult): Promise<JResult> =>
      runIn(within)(async (tx) => {
        const prev = await judgedThenReplayed(tx, `j:${id}`, NO_CALLER_RULE);
        if (prev) return prev as JResult;
        await remember(tx, `j:${id}`, result, stamp(mkEnv(tx)));
        return result;
      });

    switch (op) {
      case 'promote':
      case 'demote':
        return viaTransition(op, a.rev as number, 'judgment', { reason: a.reason }, a.taskId as string);
      case 'draft': {
        const out = await runIn(within)(async (tx) => {
          const prev = await judgedThenReplayed(tx, subId, NO_CALLER_RULE);
          if (prev) return prev as { ok: true; outcome: string } | { ok: false; reason: string };
          const env = mkEnv(tx);
          const r = await elicit.draft(tx, env, { ownerId: a.ownerId as string, expectSpecRev: a.expectSpecRev as number, spec: a.spec, recommend: (a.recommend ?? {}) as Rec });
          return r.ok ? { ok: true as const, outcome: r.outcome } : r;
        });
        if (!out.ok) return refuse(subId, index, op, out.reason, null);
        return remember1(subId, { index, op, ok: true, outcome: out.outcome });
      }
      case 'brief': {
        const out = await runIn(within)((tx) => briefs.write(tx, { askId: a.askId as string, brief: a.brief, by: 'judgment', at: stamp(mkEnv(tx)) }));
        if (!out.ok) return refuse(subId, index, op, [out.reason, ...out.detail].join(': ').slice(0, 300), null);
        return remember1(subId, { index, op, ok: true, outcome: out.state });
      }
      case 'propose-split': {
        const out = await runIn(within)((tx) => elicit.proposeSplit(tx, mkEnv(tx), { ownerId: a.ownerId as string, reason: a.reason as string, parts: a.parts as unknown[] }));
        if (!out.ok) return refuse(subId, index, op, out.reason, null);
        return remember1(subId, { index, op, ok: true });
      }
      case 'hold':
        return viaTransition('hold', a.rev as number, 'judgment', { reason: a.reason, ...(read?.waitId !== undefined ? { waitId: read.waitId } : {}), ...(a.until !== undefined && a.until !== null ? { until: a.until } : {}) }, a.taskId as string);
      case 'close':
        return viaTransition('close', a.rev as number, 'judgment', { reason: a.evidence }, a.taskId as string);
      case 'resolve-judgment': {
        const w = await runIn(within)((tx) => tx.get('waits', a.waitId as string));
        if (!w) return refuse(subId, index, op, 'no-such-wait', null);
        const t = await runIn(within)((tx) => tx.get('tasks', w.taskId as string));
        if (!t) return refuse(subId, index, op, 'no-such-task', null);
        return viaTransition('resolve-judgment', t.rev as number, 'judgment', { waitId: a.waitId, verdict: a.verdict, until: a.until }, t.id as string);
      }
      case 'answer': {
        // The user wrote the answer; the judgment run only moves it. It counts only if the post is the user's and came after the question.
        const check = await runIn(within)(async (tx) => {
          const ask = await tx.get('asks', a.askId as string);
          if (!ask || ask.taskId !== a.taskId) return 'no-such-ask';
          const post = await postOf(tx, a.via as string);
          if (!post || !isOwnerActor(post.by)) return 'via-not-a-user-post';
          if (Date.parse(post.at) <= Date.parse(ask.createdAt as string)) return 'via-before-question';
          return null;
        });
        if (check) return refuse(subId, index, op, check, taskId);
        return viaTransition('answer', a.rev as number, 'user', { askId: a.askId, answer: a.answer, via: a.via, relayedBy: 'judgment', runId }, a.taskId as string);
      }
      case 'note': {
        const r = await runIn(within)(async (tx) => {
          if (!(await tx.get('tasks', a.taskId as string))) return 'no-such-task';
          await tx.append('thread', { v: ROW_V, taskId: a.taskId, at: stamp(mkEnv(tx)), by: 'judgment', kind: 'note', text: a.text, runId, ref: null });
          return null;
        });
        if (r) return refuse(subId, index, op, r, taskId);
        return remember1(subId, { index, op, ok: true, taskId: taskId as string });
      }
      case 'route':
      case 'drop': {
        const out = await runIn(within)(async (tx): Promise<{ reason?: string; taskId?: string }> => {
          const env = mkEnv(tx);
          const row = await tx.get('inbox', stripPrefix(a.inboxId as string, 'inbox:'));
          if (!row) return { reason: 'no-such-post' };
          // `drop` also closes a `clarifying` entry (a paired entry, or one that expired); `route` needs a `new` one.
          if (row.status !== 'new' && !(op === 'drop' && row.status === 'clarifying')) return { reason: 'post-not-new' };
          const said = sentenceOf(a.reply);
          if (said === undefined) return { reason: 'reply-invalid' };
          const at = stamp(env);
          // An earlier entry of the same author and channel that waits for more words ends with this answer (as with `create`). Only an answer that is routed closes it: a `drop` is no answer (it may be "ok thanks"), so J1 names the question in its own `drop` when it should close.
          if (op === 'route') {
            const earlier = await pairedQuestions(tx, row);
            if (!(await tx.get('tasks', a.taskId as string))) return { reason: 'no-such-task' };
            await tx.update('inbox', row.id as string, { status: 'routed', taskId: a.taskId, runId, reply: said });
            for (const r of earlier) await tx.update('inbox', r.id as string, { status: 'routed', taskId: a.taskId, runId });
            await tx.append('events', { v: ROW_V, type: 'inbox.routed', taskId: a.taskId, actor: 'judgment', payload: { inboxId: row.id }, at });
            return { taskId: a.taskId as string };
          }
          await tx.update('inbox', row.id as string, { status: 'dropped', runId, reply: said, reason: a.reason });
          await tx.append('events', { v: ROW_V, type: 'inbox.dropped', taskId: 'judgment', actor: 'judgment', payload: { inboxId: row.id, reason: a.reason }, at });
          return {};
        });
        if (out.reason) return refuse(subId, index, op, out.reason, taskId);
        return remember1(subId, { index, op, ok: true, ...(out.taskId ? { taskId: out.taskId } : {}) });
      }
      case 'create': {
        const out = await runIn(within)(async (tx): Promise<{ reason?: string; id?: string }> => {
          const env = mkEnv(tx);
          const prev = await judgedThenReplayed(tx, subId, NO_CALLER_RULE);
          if (prev) return { id: (prev as { id: string }).id };
          const post = await tx.get('inbox', stripPrefix(a.via as string, 'inbox:'));
          if (!post) return { reason: 'no-such-post' };
          if (post.status !== 'new') return { reason: 'post-not-new' };
          const said = sentenceOf(a.reply);
          if (said === undefined) return { reason: 'reply-invalid' };
          // The task must be complete for its specification tier: the code refuses a missing field, an unknown project and a repeat of an open task (4.3, core-schema 5.3b).
          // A micro task needs only the title and the project (the request text is its brief); a light task needs a goal.
          const title = (a.title as string).trim();
          const project = (a.project as string).trim();
          const given = a.body as Rec;
          const field = (k: string): string => (typeof given[k] === 'string' ? (given[k] as string).trim() : '');
          let spec: Spec | null = null;
          if (a.spec !== null) {
            const parsedSpec = Spec.safeParse(a.spec);
            if (!parsedSpec.success) return { reason: 'create-spec-invalid' };
            spec = claimBasis(parsedSpec.data, null, false);
          }
          const milestone = a.milestone as string | null;
          // "executor external" in the request words is a plain token of the filer: it wins over what the classification left out.
          const requestedExecutor = (/\bexecutor[\s:=(]*external\b/i.test(post.text as string) ? 'external' : a.executor) as 'kim' | 'external' | null | undefined;
          if (requestedExecutor !== undefined && requestedExecutor !== null && requestedExecutor !== 'kim' && requestedExecutor !== 'external') return { reason: 'create-executor-invalid' };
          const tier = await tierOfTask(tx, { id: null, milestone, spec });
          const missing = [['title', title], ['project', project], ...(tier === 'micro' ? [] : [['spec.goal', spec?.goal?.trim() ?? '']])].filter(([, v]) => !v).map(([k]) => k);
          if (missing.length > 0) return { reason: `create-incomplete:${missing.join(',')}` };
          const projectRow = await tx.get('projects', project);
          if (!projectRow) return { reason: 'create-project-unknown' };
          // A project with a privileged profile (e.g. code changes) is assigned by code or a person, never by an LLM classification.
          if (((projectRow.settings as Rec | undefined)?.judgmentAssignable) === false) return { reason: 'create-project-not-assignable' };
          const same = normalizeTitle(title);
          const open = await tx.find('tasks', { where: { project } });
          const repeat = open.find((t) => t.state !== 'done' && normalizeTitle(t.title as string) === same);
          if (repeat) return { reason: `create-duplicate:${repeat.id as string}` };
          // An earlier entry of the same author on the same channel that waits for more words is part of this request: its words come first, and it ends with the task.
          const earlier = await pairedQuestions(tx, post);
          const userWords = [...earlier.map((r) => r.text as string), post.text as string].join('\n');
          const purpose = field('purpose');
          const successDefinition = field('successDefinition');
          const detail = field('detail');
          const goalLines = spec?.goal ? `\n\nGoal: ${spec.goal}${spec.detail ? `\nDetail: ${spec.detail}` : ''}` : '';
          const prompt =
            typeof given.prompt === 'string' && given.prompt
              ? given.prompt
              : purpose && successDefinition && detail
                ? `${title}\n\nPurpose: ${purpose}\nSuccess definition: ${successDefinition}\nDetail: ${detail}`
                : `${title}${goalLines}\n\nRequest: ${userWords}`;
          const made = await createTask(tx, env, {
            commandId: subId,
            title,
            body: { ...given, userWords, prompt },
            lane: 'normal',
            actor: 'judgment',
            ack: 'user',
            tier: a.tier as 'small' | 'large',
            priority: 500,
            project,
            origin: 'local',
            blockedBy: a.blockedBy as string[],
            needs: [],
            via: `inbox:${post.id as string}`,
            kind: a.kind as string,
            milestone,
            spec,
            executor: requestedExecutor ?? null,
            startIfGate: true,
          }, post.by as string);
          if (!made.ok) return { reason: made.reason };
          await tx.update('inbox', post.id as string, { status: 'created', taskId: made.id, runId, reply: said });
          for (const r of earlier) await tx.update('inbox', r.id as string, { status: 'created', taskId: made.id, runId });
          await remember(tx, subId, made, stamp(env));
          return { id: made.id };
        });
        if (out.reason) return refuse(subId, index, op, out.reason, null);
        return remember1(subId, { index, op, ok: true, taskId: out.id as string });
      }
      case 'clarify': {
        const out = await runIn(within)(async (tx): Promise<{ reason?: string }> => {
          const prev = await judgedThenReplayed(tx, subId, NO_CALLER_RULE);
          if (prev) return {};
          const post = await tx.get('inbox', stripPrefix(a.via as string, 'inbox:'));
          if (!post) return { reason: 'no-such-post' };
          if (post.status !== 'new') return { reason: 'post-not-new' };
          const reply = (a.reply as string).trim();
          if (!reply || /[\r\n]/.test(reply) || reply.length > 300) return { reason: 'reply-invalid' };
          // An author has at most one clarifying entry per channel.
          const open = await tx.find('inbox', { where: { status: 'clarifying' } });
          if (open.some((r) => r.by === post.by && r.channel === post.channel)) return { reason: 'clarify-already-open' };
          const env = mkEnv(tx);
          const at = stamp(env);
          await tx.update('inbox', post.id as string, { status: 'clarifying', reply, runId });
          await tx.append('events', { v: ROW_V, type: 'inbox.clarifying', taskId: 'judgment', actor: 'judgment', payload: { inboxId: post.id }, at });
          await remember(tx, subId, { ok: true }, at);
          return {};
        });
        if (out.reason) return refuse(subId, index, op, out.reason, null);
        return remember1(subId, { index, op, ok: true });
      }
      case 'assign':
        // The tracker connection arrives with M5. Until then a judgment run cannot assign.
        return refuse(subId, index, op, 'assign-needs-tracker', null);
      default:
        return refuse(subId, index, op, 'op-not-requestable', null);
    }
  }

  // -------------------------------------------------------------------------------------------

    /** The insert of a new milestone row: one place for its defaults (no specification yet, the pin of the project's templates). Throws ConflictError on an existing id. */
    const insertMilestone = async (tx: Tx, id: string, row: { projectId: string; order: number; status: string; goal: unknown; dependsOn: string[]; importedBy: string | null }): Promise<void> => {
      await tx.insert('milestones', { id, ...row, spec: null, specRev: 0, specState: 'draft', pin: await pinFor(tx, templates, row.projectId) });
    };

    /** One milestone write inside the caller's transaction: the refusal or the result. The order check (I13) is the caller's, at the end of its transaction. */
    const writeMilestone = async (tx: Tx, req: { commandId: string; id: string; projectId: string; order: number; status: string; goal: unknown; dependsOn: string[]; origin?: string; actor: string }): Promise<Record<string, unknown>> => {
      const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
      if (prev) return prev as Record<string, unknown>;
      const bad = (reason: string) => ({ ok: false as const, reason, state: null, rev: null });
      if (!(await tx.get('projects', req.projectId))) return bad('no-such-project');
      const deps = [...new Set(req.dependsOn)];
      const problem = await dependsOnProblem(tx, req.projectId, req.id, deps);
      if (problem) return bad(problem);
      // Only an import keeps the mark; every other write clears it (an edit or a status change ends the import's hold on J4).
      const row = { projectId: req.projectId, order: req.order, status: req.status, goal: req.goal, dependsOn: deps, importedBy: req.origin ?? null };
      const existing = await tx.get('milestones', req.id);
      if (existing) await tx.update('milestones', req.id, row);
      else await insertMilestone(tx, req.id, row);
      // A milestone that is done or dropped has no open question (I11): they are cancelled in the same transaction.
      if (req.status === 'done' || req.status === 'dropped') for (const a of await tx.find('asks', { where: { ownerId: req.id, status: 'open' }, limit: 20 })) if (a.ownerKind === 'milestone') await tx.update('asks', a.id as string, { status: 'cancelled' });
      // A change of status has an author and a record, whoever wrote it (the roadmap import, a person's `kim roadmap status`, a session).
      if (existing && existing.status !== req.status) await tx.append('events', { v: ROW_V, type: 'milestone.status_changed', taskId: `milestone:${req.id}`, actor: req.origin ?? req.actor, payload: { from: existing.status, to: req.status }, at: stamp(mkEnv(tx)) });
      await assertMilestone(tx, req.id);
      const result = { ok: true as const, id: req.id };
      await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
      return result;
    };

  /** A refusal inside a request transaction: it rolls the whole transaction back (nothing of the request is written) and becomes the answer. */
  class RequestRefused extends Error {
    constructor(
      readonly reason: string,
      readonly extra: Rec = {},
    ) {
      super(reason);
    }
  }
  /** Runs one request transaction; a `RequestRefused` thrown inside is its answer. */
  const requestTransaction = async (fn: (tx: Tx) => Promise<unknown>): Promise<never> => {
    try {
      return (await storage.transaction(fn)) as never;
    } catch (e) {
      if (e instanceof RequestRefused) return { ok: false as const, reason: e.reason, state: null, rev: null, ...e.extra } as never;
      throw e;
    }
  };
  /** The write of a decided decision, once judged, with its command result (D2). Used by `decideDecision` and `answerTodo`, each in its own transaction. */
  const writeDecision = async (tx: Tx, d: { id: string; row: Rec; stored: DecisionMeta; fields: DecisionAnswer; caller: string; commandId: string }): Promise<{ ok: true; id: string; chosen: string | null }> => {
    const { chosen, note, answer } = d.fields;
    const at = stamp(mkEnv(tx));
    const next = DecisionMeta.parse({ ...d.stored, state: 'decided', ...d.fields, decidedBy: d.caller, decidedAt: at });
    if (!(await tx.update('artifacts', d.id, { meta: next }, { meta: d.row.meta }))) throw new RequestRefused('not-open', { current: { state: 'changed' } });
    const taskId = d.row.taskId as string;
    // History is not state: the event and the thread line name the decision and nothing else; the choice is read from the decision.
    await tx.append('events', { v: ROW_V, type: 'decision.decided', taskId, actor: d.caller, payload: { artifactId: d.id }, at });
    await tx.append('thread', { v: ROW_V, taskId, at, by: 'ledger', kind: 'system', text: JSON.stringify({ event: 'decision.decided', decisionId: d.id }), runId: null, ref: null });
    // The owner's words (their own answer, or the note on a choice) are also said in the task thread as their comment, so the task page and the next run read them. The comment is
    // the record of what was said; the answer of the decision is read from the decision only (the system line above stays id-only).
    const said = answer ?? note;
    if (said !== null) {
      await tx.append('thread', { v: ROW_V, taskId, at, by: d.caller, kind: 'comment', text: said, runId: null, ref: null });
      if (d.caller === 'user') await reopenForOwner(tx, mkEnv(tx), taskId, said, d.commandId);
    }
    const result = { ok: true as const, id: d.id, chosen };
    await remember(tx, d.commandId, result, at);
    return result;
  };
  /** The write of a text edit of a project, once planned: a conditional write on the columns the stale rule read (`STALE_COLUMNS`), then the event. False when the row changed after it was read. */
  const commitProjectEdit = async (tx: Tx, caller: string, id: string, stored: Rec, plan: { title: string; goal: Rec; diff: Record<string, unknown> }): Promise<boolean> => {
    if (Object.keys(plan.diff).length === 0) return true;
    if (!(await tx.update('projects', id, { title: plan.title, goal: plan.goal }, guardOf(stored, STALE_COLUMNS.project)))) return false;
    await tx.append('events', { v: ROW_V, type: 'project.edited', taskId: `project:${id}`, actor: caller, payload: { changes: plan.diff }, at: stamp(mkEnv(tx)) });
    return true;
  };
  /** The same for the four texts of a milestone. An edit ends the import's hold on the milestone (J4 may draft its specification), as every other write that is not the import does. */
  const commitMilestoneEdit = async (tx: Tx, caller: string, id: string, stored: Rec, plan: { goal: Rec; diff: Record<string, unknown> }): Promise<boolean> => {
    if (Object.keys(plan.diff).length === 0) return true;
    if (!(await tx.update('milestones', id, { goal: plan.goal, importedBy: null }, guardOf(stored, STALE_COLUMNS.milestone)))) return false;
    await tx.append('events', { v: ROW_V, type: 'milestone.edited', taskId: `milestone:${id}`, actor: caller, payload: { changes: plan.diff }, at: stamp(mkEnv(tx)) });
    return true;
  };

  /**
   * The one writer of a request (R2 and R5): plans with the same functions as the dry-run, on the state stored now, and writes with the same commit functions as the direct edits.
   * Throws `RequestRefused` (rolling everything back) for a plan that is refused, a row that changed after it was read (`stale`), an id that exists (`milestone-exists`) or an order
   * that breaks I13 (`milestone-order`). Returns the changed fields.
   */
  const writeRequested = async (tx: Tx, caller: string, op: RequestOp, args: Rec): Promise<string[]> => {
    const refuse = (r: { reason: string; current?: Rec }): never => {
      throw new RequestRefused(r.reason, r.current ? { current: r.current } : {});
    };
    if (op === 'milestone.add') {
      const a = args as unknown as MilestoneAddInput;
      const plan = await planMilestoneAdd(tx, a);
      if (!plan.ok) return refuse(plan);
      if (opts.unsafeTestBeforeTargetWrite) await opts.unsafeTestBeforeTargetWrite(tx, op, args);
      try {
        await insertMilestone(tx, a.id, { projectId: a.projectId, order: plan.row.order, status: 'pending', goal: plan.row.goal, dependsOn: plan.row.dependsOn, importedBy: null });
        await assertMilestone(tx, a.id);
        await assertMilestoneOrder(tx, a.projectId);
      } catch (e) {
        if (e instanceof ConflictError) throw new RequestRefused('milestone-exists');
        if (e instanceof MilestoneOrderError) throw new RequestRefused('milestone-order');
        throw e;
      }
      await tx.append('events', { v: ROW_V, type: 'milestone.added', taskId: `milestone:${a.id}`, actor: caller, payload: { projectId: a.projectId, order: plan.row.order }, at: stamp(mkEnv(tx)) });
      return Object.keys(plan.diff);
    }
    if (op === 'milestone.set') {
      const stored = await tx.get('milestones', args.id as string);
      if (!stored) return refuse({ reason: 'unknown' });
      const plan = planMilestoneEdit(stored.goal, args.set as never, args.expect as never);
      if (!plan.ok) return refuse(plan);
      if (opts.unsafeTestBeforeTargetWrite) await opts.unsafeTestBeforeTargetWrite(tx, op, args);
      if (!(await commitMilestoneEdit(tx, caller, args.id as string, stored, plan))) return refuse({ reason: 'stale' });
      return Object.keys(plan.diff);
    }
    const stored = await tx.get('projects', args.id as string);
    if (!stored) return refuse({ reason: 'unknown' });
    const plan = planProjectEdit({ title: stored.title as string, goal: stored.goal }, args.set as never, args.expect as never);
    if (!plan.ok) return refuse(plan);
    if (opts.unsafeTestBeforeTargetWrite) await opts.unsafeTestBeforeTargetWrite(tx, op, args);
    if (!(await commitProjectEdit(tx, caller, args.id as string, stored, plan))) return refuse({ reason: 'stale' });
    return Object.keys(plan.diff);
  };

  /**
   * R1 inside the caller's transaction: validates, takes the dry-run of the writer, stores the `open` request and its event. Throws `RequestRefused`. `direct` (R5) skips the flood guard:
   * the request is applied in the same transaction and never stays open.
   */
  const fileCore = async (tx: Tx, caller: string, taskId: string, op: RequestOp, rawArgs: Rec, direct: boolean): Promise<{ id: string; diff: Record<string, { from: unknown; to: unknown }>; at: string }> => {
    if (Buffer.byteLength(JSON.stringify(rawArgs), 'utf8') > MAX_REQUEST_ARGS_BYTES) throw new RequestRefused('args-too-large');
    const parsed = RequestArgs[op].safeParse(rawArgs);
    if (!parsed.success) throw new RequestRefused('evidence-invalid:args');
    const args = parsed.data as Rec;
    const missing = missingExpect(op, args as never);
    if (missing !== null) throw new RequestRefused('expect-required', { current: { key: missing } });
    const task = await tx.get('tasks', taskId);
    if (!task) throw new RequestRefused('no-such-task');
    if (task.state === 'done') throw new RequestRefused('task-done');
    // A flood guard: a count that cannot be read lets the filing through.
    if (!direct) {
      let held = 0;
      try {
        held = (await tx.find('artifacts', { where: { kind: 'request' }, limit: 100000 })).filter((r) => (r.meta as Rec).by === caller && (r.meta as Rec).state === 'open').length;
      } catch {
        held = 0;
      }
      if (held >= MAX_OPEN_REQUESTS) throw new RequestRefused('request-limit');
    }
    // The writer's dry-run on the stored state: a request that could not be applied now is refused with the writer's reason, and nothing is stored.
    const dry = await dryRunOf(tx, op, args);
    if (!dry.ok) throw new RequestRefused(dry.reason, dry.current ? { current: dry.current } : {});
    const env = mkEnv(tx);
    const at = stamp(env);
    const id = env.ids();
    const meta = RequestMeta.parse({ op, by: caller, args, state: 'open', dryRun: { ok: true, reason: null, diff: dry.diff }, resolution: null });
    await tx.insert('artifacts', { id, taskId, projectId: null, runId: null, kind: 'request', path: `request:${op}`, hash: '', meta, registeredAt: at });
    await assertArtifact(tx, id);
    await tx.append('events', { v: ROW_V, type: 'request.filed', taskId, actor: caller, payload: { artifactId: id, op }, at });
    return { id, diff: dry.diff, at };
  };

  /**
   * R2 inside the caller's transaction: the request must be `open` (`not-open` otherwise, `unknown` and `unreadable` for a row that is not one). The state change is written FIRST as a
   * conditional write on the row's `meta`, so a second caller on the same request writes nothing; then the writer. Any refusal of the writer rolls the state change back with it.
   */
  const applyOpen = async (tx: Tx, caller: string, id: string): Promise<{ changed: string[] }> => {
    const row = await tx.get('artifacts', id);
    if (!row || row.kind !== 'request') throw new RequestRefused('unknown');
    const parsed = RequestMeta.safeParse(row.meta);
    if (!parsed.success) throw new RequestRefused('unreadable');
    const stored = parsed.data;
    if (stored.state !== 'open') throw new RequestRefused('not-open', { current: { state: stored.state } });
    const at = stamp(mkEnv(tx));
    const resolution = (changed: string[]) => ({ by: caller, at, reason: null, result: { ok: true, reason: null, changed } });
    if (!(await tx.update('artifacts', id, { meta: { ...stored, state: 'applied', resolution: resolution([]) } }, { meta: row.meta }))) throw new RequestRefused('not-open', { current: { state: 'changed' } });
    const changed = await writeRequested(tx, caller, stored.op, stored.args as Rec);
    await tx.update('artifacts', id, { meta: { ...stored, state: 'applied', resolution: resolution(changed) } });
    await tx.append('events', { v: ROW_V, type: 'request.applied', taskId: row.taskId as string, actor: caller, payload: { artifactId: id, op: stored.op, changes: changed }, at });
    return { changed };
  };

  /**
   * R3 (reject) and R4 (withdraw): an `open` request becomes terminal. One transaction; the first write is a conditional write on the request row's `meta`, so two callers
   * with different command ids on one request give one answer and one `not-open`, and the loser writes nothing else.
   */
  const closeRequest = async (req: { commandId: string; id: string; by: string; reason?: string }, ctx: CallContext | undefined, to: 'rejected' | 'withdrawn'): Promise<never> =>
    storage.transaction(async (tx) => {
      const bad = (reason: string, extra: Rec = {}) => ({ ok: false as const, reason, state: null, rev: null, ...extra }) as never;
      const caller = callerOf(req.by, ctx);
      // The caller is judged before the command id is looked up. A row that is missing or unreadable is not a caller matter: the body answers `unknown` or `unreadable` for it.
      const early = await judgedThenReplayed(tx, req.commandId, async () => {
        if (isOwnerActor(caller)) return null;
        const stored = await tx.get('artifacts', req.id);
        const meta = stored && stored.kind === 'request' ? RequestMeta.safeParse(stored.meta) : null;
        if (!meta || !meta.success) return null;
        return to === 'withdrawn' && caller === meta.data.by ? null : bad('not-owner');
      });
      if (early) return early as never;
      const row = await tx.get('artifacts', req.id);
      if (!row || row.kind !== 'request') return bad('unknown');
      const parsedMeta = RequestMeta.safeParse(row.meta);
      if (!parsedMeta.success) return bad('unreadable');
      const stored = parsedMeta.data;
      // Reject is for the owner and a coordinator; withdraw adds the requester.
      const allowed = isOwnerActor(caller) || (to === 'withdrawn' && caller === stored.by);
      if (!allowed) return bad('not-owner');
      if (stored.state !== 'open') return bad('not-open', { current: { state: stored.state } });
      const at = stamp(mkEnv(tx));
      const reason = to === 'rejected' ? (req.reason ?? '') : null;
      const next = { ...stored, state: to, resolution: { by: caller, at, reason, result: { ok: false, reason: to, changed: [] } } };
      if (!(await tx.update('artifacts', req.id, { meta: next }, { meta: row.meta }))) return bad('not-open', { current: { state: 'changed' } });
      const taskId = row.taskId as string;
      await tx.append('events', { v: ROW_V, type: `request.${to}`, taskId, actor: caller, payload: { artifactId: req.id, op: stored.op, ...(reason ? { reason } : {}) }, at });
      // The requester sees why on its task: a structured system line (the engine writes no sentence; the reason is the owner's own text).
      if (to === 'rejected') await tx.append('thread', { v: ROW_V, taskId, at, by: 'ledger', kind: 'system', text: JSON.stringify({ event: 'request.rejected', requestId: req.id, op: stored.op, target: (stored.args as Rec).id, by: caller, reason }), runId: null, ref: null });
      const result = { ok: true as const, id: req.id };
      await remember(tx, req.commandId, result, at);
      return result as never;
    });

  /**
   * Who may write a milestone row (write-requests.md 7, step 4). A call of the host itself (`system`, or no connection) and a call with `origin` (the import; `bindCaller` already refuses
   * the name to anyone but the host, a person or a coordinator) keep today's rules. The owner and a coordinator write anything. Any other connection (a session, a declared session) may
   * only change the status: `isStatusOnlyWrite` against the stored row, else `not-owner`.
   */
  const milestoneCallerRefusal = async (tx: Tx, req: { id: string; projectId: string; order: number; goal?: unknown; dependsOn?: readonly string[]; origin?: string | undefined }, ctx: CallContext | undefined): Promise<{ ok: false; reason: string; state: null; rev: null } | null> => {
    if (!ctx || ctx.principal.kind === 'system' || isOwnerActor(principalString(ctx.principal)) || (req.origin !== undefined && req.origin !== null)) return null;
    if (isStatusOnlyWrite(await tx.get('milestones', req.id), { projectId: req.projectId, order: req.order, goal: req.goal, dependsOn: req.dependsOn, origin: req.origin })) return null;
    return { ok: false, reason: 'not-owner', state: null, rev: null };
  };

  const handlers: Ledger['handlers'] = {
    ...(mediaHandlers({
      storage,
      outbox,
      now: () => clock.now(),
      ids,
      eventVersion: ROW_V,
      judgedThenReplayed,
      remember,
    }) as unknown as Pick<Ledger['handlers'], MediaOp>),
    ...(feedbackHandlers({
      storage,
      now: () => clock.now(),
      ids,
      eventVersion: ROW_V,
      callerOf,
      judgedThenReplayed,
      remember,
      reopenForOwner: (tx, taskId, text, commandId) => reopenForOwner(tx, mkEnv(tx), taskId, text, commandId),
      markRead: (tx, seq, at) => putJudgmentMark(tx, { key: `thread:${seq}`, state: 'done', attempts: 0, runFailures: 0 }, at),
    }) as unknown as Pick<Ledger['handlers'], FeedbackOp>),
    async create(req) {
      type Out = { kind: 'done'; result: unknown } | { kind: 'rejected'; reason: string };
      const out = await storage.transaction(async (tx): Promise<Out> => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return { kind: 'done', result: prev };
        const env = mkEnv(tx);
        const made = await createTask(tx, env, { ...req, needs: req.needs });
        if (!made.ok) return { kind: 'rejected', reason: made.reason };
        await remember(tx, req.commandId, made, stamp(env));
        return { kind: 'done', result: made };
      });
      if (out.kind === 'rejected') return reject(req.actor, null, req.commandId, out.reason, null, null, 'create');
      return out.result as never;
    },

    transition: (req) => transitionCore({ ...req, event: req.event as EventName }) as never,
    fire: (req) => fireCore(req) as never,

    setBlockedBy: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-blocked-by', rev: req.rev, actor: req.actor, evidence: { blockedBy: req.blockedBy } }) as never,

    syncUpdate: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'sync-update', rev: 0, actor: req.actor, evidence: { fields: req.fields, version: req.version } }) as never,

    setPriority: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-priority', rev: 0, actor: req.actor, evidence: { priority: req.priority, reason: req.reason } }) as never,

    async setWait(req) {
      const rev = req.rev ?? ((await storage.transaction((tx) => tx.get('tasks', req.taskId)))?.rev as number | undefined) ?? 0;
      return transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-wait', rev, actor: req.actor, evidence: { kind: req.kind, on: req.on, reason: req.reason, ...(req.blockedBy ? { blockedBy: req.blockedBy } : {}) } }) as never;
    },
    async clearWait(req) {
      const rev = req.rev ?? ((await storage.transaction((tx) => tx.get('tasks', req.taskId)))?.rev as number | undefined) ?? 0;
      return transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'clear-wait', rev, actor: req.actor, evidence: { reason: req.reason, ...(req.clearBlockedBy ? { clearBlockedBy: true } : {}) } }) as never;
    },
    async waitFor(req) {
      // One transition per call: V34 (wait plus the new predecessors), V21 on a task that already waits on tasks, V35u or V21 for --clear.
      const read = await storage.transaction(async (tx) => {
        const t = await tx.get('tasks', req.taskId);
        const w = t ? (await tx.find('waits', { where: { taskId: req.taskId, resolvedAt: { isNull: true } }, limit: 5 }))[0] : undefined;
        return { t, w };
      });
      const t = read.t;
      if (!t) return { ok: false, reason: 'no-such-task' } as never;
      // V34 and V35 are the owner's: the V21 routes below must not let other callers in
      if (!isOwnerActor(req.actor)) return { ok: false, reason: 'not-owner' } as never;
      const w = read.w as { kind: string; on: { mode?: string; parts?: Array<{ kind: string }> } } | undefined;
      const onTasks = !!w && (w.kind === 'task' || (w.kind === 'composite' && (w.on.parts ?? []).some((x) => x.kind === 'task')));
      const rev = t.rev as number;
      const blocked = (t.blockedBy as string[] | undefined) ?? [];
      if (req.clear) {
        if (onTasks) return transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'clear-wait', rev, actor: req.actor, evidence: { reason: req.reason, clearBlockedBy: true } }) as never;
        return transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-blocked-by', rev, actor: req.actor, evidence: { blockedBy: [] } }) as never;
      }
      if (req.after.length === 0) return { ok: false, reason: 'nothing-to-wait-for' } as never;
      if (t.state === 'running') return { ok: false, reason: 'running-task' } as never;
      if (t.state === 'waiting') {
        if (!onTasks) return { ok: false, reason: 'already-waiting' } as never;
        if (w!.kind === 'task' && (w!.on.mode ?? 'all') !== req.mode) return { ok: false, reason: 'wait-mode-differs' } as never;
        return transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-blocked-by', rev, actor: req.actor, evidence: { blockedBy: [...new Set([...blocked, ...req.after])] } }) as never;
      }
      return transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-wait', rev, actor: req.actor, evidence: { kind: 'task', on: { mode: req.mode }, reason: req.reason, blockedBy: req.after } }) as never;
    },
    setWake: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-wake', rev: 0, actor: req.actor, evidence: { ...(req.at !== undefined ? { at: req.at } : {}), ...(req.everySec !== undefined ? { everySec: req.everySec } : {}), ...(req.note !== undefined ? { note: req.note } : {}), ...(req.for !== undefined ? { for: req.for } : {}), ...(req.clear !== undefined ? { clear: req.clear } : {}) } }) as never,

    setProject: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-project', rev: 0, actor: req.actor, evidence: { project: req.project, reason: req.reason } }) as never,

    releaseImportHold: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'release-import-hold', rev: 0, actor: req.actor, evidence: { reason: req.reason } }) as never,

    async stateLabels({ taskIds }) {
      // One transaction: the waiting and held tasks, their open waits, and for each held task only the rows that entered `held` (the board polls this).
      const { tasks, waits, holdRows } = await storage.transaction(async (tx) => {
        const tasks = taskIds === undefined ? [...(await tx.find('tasks', { where: { state: 'waiting' }, limit: 100000 })), ...(await tx.find('tasks', { where: { state: 'held' }, limit: 100000 }))] : ((await Promise.all(taskIds.map((id) => tx.get('tasks', id)))).filter(Boolean) as Rec[]);
        const ids = new Set(tasks.map((t) => t.id as string));
        const waits = (await tx.find('waits', { where: { resolvedAt: { isNull: true } }, orderBy: [{ field: 'createdAt' }], limit: 100000 })).filter((w) => ids.has(w.taskId as string));
        const holdRows = new Map<string, { decider: string; reason: string }>();
        for (const t of tasks) {
          if (t.state !== 'held') continue;
          const rows = (await tx.find('transitions', { where: { taskId: t.id as string, to: 'held' }, orderBy: [{ field: 'seq' }] })).filter(readable) as unknown as Parameters<typeof holdOrigin>[0];
          const o = holdOrigin(rows);
          holdRows.set(t.id as string, { decider: o.decider, reason: o.reason });
        }
        return { tasks, waits, holdRows };
      });
      const openWait = new Map<string, Rec>();
      for (const w of waits) if (!openWait.has(w.taskId as string)) openWait.set(w.taskId as string, w);
      const time = localTime(clock.now().getTime());
      return tasks.map((t) => {
        const l = stateLabel({ task: { state: t.state as string, blockedBy: (t.blockedBy as string[] | undefined) ?? [] }, openWait: (openWait.get(t.id as string) as never) ?? null, hold: holdRows.get(t.id as string) ?? null, time, reasonMax: 80 });
        return { taskId: t.id as string, state: l.state, words: l.words, text: l.text };
      }) as never;
    },

    async holds({ limit, taskId }) {
      const tasks = await storage.transaction(async (tx) => {
        if (taskId === undefined) return tx.find('tasks', { where: { state: 'held' }, orderBy: [{ field: 'id' }], limit });
        const one = await tx.get('tasks', taskId);
        return one && one.state === 'held' ? [one] : [];
      });
      const out = [] as Array<Rec>;
      for (const t of tasks) {
        const rows = (await storage.transaction((tx) => tx.find('transitions', { where: { taskId: t.id as string }, orderBy: [{ field: 'seq' }] }))).filter(readable) as unknown as Array<{ from: string | null; to: string; rule: string; actor: string; evidence: unknown; at: string }>;
        const o = holdOrigin(rows);
        out.push({ taskId: t.id as string, title: t.title as string, project: (t.project as string | null | undefined) ?? null, priority: t.priority as number, heldBy: o.heldBy, by: o.by, reason: o.reason, decider: o.decider, heldAt: o.at, untouched: o.untouched });
      }
      return { total: tasks.length, rows: out } as never;
    },

    setTitle: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-title', rev: 0, actor: req.actor, evidence: { title: req.title, ...(req.reason !== undefined ? { reason: req.reason } : {}), ...(req.expect !== undefined ? { expect: req.expect } : {}) } }) as never,

    setBody: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-body', rev: 0, actor: req.actor, evidence: { ...(req.description !== undefined ? { description: req.description } : {}), ...(req.abilities !== undefined ? { abilities: req.abilities } : {}), ...(req.expect !== undefined ? { expect: req.expect } : {}), ...(req.reason !== undefined ? { reason: req.reason } : {}) } }) as never,

    setTier: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-tier', rev: 0, actor: req.actor, evidence: { tier: req.tier, reason: req.reason } }) as never,

    setAssignees: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-assignees', rev: 0, actor: req.actor, evidence: { assignees: req.assignees, reason: req.reason } }) as never,
    // The old name for one release: `kim` is `kimbiseo:auto`, `external` (and `session`) is the class set, null inherits.
    setExecutor: (req) => transitionCore({ commandId: req.commandId, taskId: req.taskId, event: 'set-assignees', rev: 0, actor: req.actor, evidence: { assignees: assigneesOfExecutor(req.executor), reason: req.reason } }) as never,

    async setSpec(req) {
      // SV1. Only a user or a judgment run writes a specification (a model drafts, code gates); the run that holds a task never rewrites its own brief.
      const out = await storage.transaction(async (tx) => {
        const bad = (reason: string, state: TaskView['state'] | null = null, rev: number | null = null) => ({ ok: false as const, reason, state, rev });
        const cls = actorClass(req.actor);
        const early = await judgedThenReplayed(tx, req.commandId, () => (cls !== 'user' && cls !== 'judgment' ? bad('actor-not-allowed') : null));
        if (early) return early;
        if (req.approve && cls !== 'user') return bad('approve-needs-user');
        const parsed = Spec.safeParse(req.spec);
        if (!parsed.success) return bad('spec-invalid');
        const coll = req.ownerKind === 'task' ? 'tasks' : 'milestones';
        const row = await tx.get(coll, req.ownerId);
        if (!row) return bad(req.ownerKind === 'task' ? 'no-such-task' : 'no-such-milestone');
        // A milestone that is done or dropped is no longer written (review of SP1, P3-2).
        if (req.ownerKind === 'milestone' && (row.status === 'done' || row.status === 'dropped')) return bad('milestone-closed');
        const env = mkEnv(tx);
        const at = stamp(env);
        let task: TaskView | null = null;
        if (req.ownerKind === 'task') {
          task = view(row);
          if (req.runId !== null && task.runId === req.runId) return bad('spec-set-by-runner', task.state, task.rev);
          if (task.state === 'running') return bad('task-running', task.state, task.rev);
        }
        const cur = milestoneView(row) as { spec: Spec | null; specRev: number; specState: 'draft' | 'proposed' | 'approved' };
        // Only a user writes `basis.source='user'` (a model's mark becomes `inferred`).
        const next = claimBasis(parsed.data, (req.ownerKind === 'task' ? (task as TaskView).spec : cur.spec), cls === 'user');
        const have = req.ownerKind === 'task' ? { spec: (task as TaskView).spec, specRev: (task as TaskView).specRev, specState: (task as TaskView).specState } : cur;
        if (have.specRev !== req.expectSpecRev) return bad('spec-rev-mismatch');
        const changed = !sameSpec(have.spec, next);
        let spec: Spec = next;
        let specState = have.specState;
        const events: Array<{ type: string; payload: Rec }> = [];
        if (changed) specState = have.spec !== null && keepsApproval(have.spec, next) ? have.specState : 'draft';
        if (task) {
          const subject = { id: task.id, project: task.project, kind: task.kind, milestone: task.milestone, spec, specState, pin: task.pin };
          if ((await tierOfTask(tx, subject)) === 'light' && spec.goal && !spec.check) {
            const w = withTemplateCheck(templates, task.kind, task.pin, spec);
            spec = w.spec;
            events.push(w.event);
          }
        }
        if (task) specState = 'draft';
        if (changed && specState === 'approved' && !task) {
          // An approval survives only a change that adds no risk and leaves the gate passing (SV1, SV10, decision 8 of 5.3b).
          if (!specGate(spec, 'milestone').pass) specState = 'draft';
        }
        if (req.approve) {
          // SV7: the only way into `approved`: a milestone whose gate passes. A task needs no approval (SP1e).
          if (task) return bad('approve-not-needed');
          const gate = specGate(spec, 'milestone');
          if (!gate.pass) return bad(`spec-missing:${(gate.missing[0] as { path: string }).path}`);
          specState = 'approved';
        }
        const specRev = changed ? have.specRev + 1 : have.specRev;
        if (!changed && specState === have.specState) {
          const result = { ok: true as const, ownerKind: req.ownerKind, ownerId: req.ownerId, specRev, specState, changed: false };
          await remember(tx, req.commandId, result, at);
          return result;
        }
        // A specification written for a milestone ends the import's hold on it (`importedBy`, J4).
        await tx.update(coll, req.ownerId, { spec, specRev, specState, ...(task ? { updatedAt: at } : { importedBy: null }) });
        const subjectId = req.ownerKind === 'task' ? req.ownerId : `milestone:${req.ownerId}`;
        await tx.append('events', { v: ROW_V, type: 'spec.set', taskId: subjectId, actor: req.actor, payload: { ownerKind: req.ownerKind, ownerId: req.ownerId, specRev, specState, changed, approve: req.approve }, at });
        for (const e of events) await tx.append('events', { v: ROW_V, type: e.type, taskId: subjectId, actor: req.actor, payload: e.payload, at });
        // A question about a plan is open only while the plan is a draft: the approval given here answers it.
        if (!task && specState !== 'draft') await elicit.closeOpen(tx, req.ownerId);
        const result = { ok: true as const, ownerKind: req.ownerKind, ownerId: req.ownerId, specRev, specState, changed };
        await remember(tx, req.commandId, result, at);
        return result;
      });
      return out as never;
    },

    async answerSpecGap(req) {
      const out = await storage.transaction(async (tx) => {
        const prev = await replayedBeforeJudging(tx, req.commandId);
        if (prev) return prev;
        const env = mkEnv(tx);
        const r = await elicit.answer(tx, env, { askId: req.askId, answer: req.answer, actor: req.actor, via: req.via });
        if (!r.ok) return r;
        await remember(tx, req.commandId, r, stamp(env));
        return r;
      });
      return out as never;
    },

    // These two keep no result under a command id: `answerTodo` looks an id up before it looks at the question, so a remembered success would be taken for a stored answer. Sent twice, the second is refused.
    async withdrawPlanQuestion(req, ctx) {
      return (await storage.transaction(async (tx) => {
        const actor = callerOf(req.by, ctx);
        if (!isOwnerActor(actor)) return { ok: false, reason: 'not-owner', state: null, rev: null };
        const r = await elicit.withdraw(tx, mkEnv(tx), { askId: req.askId, reason: req.reason, actor });
        return r.ok ? r : { ...r, state: null, rev: null };
      })) as never;
    },

    async undoPlan(req, ctx) {
      return (await storage.transaction(async (tx) => {
        const actor = callerOf(req.by, ctx);
        if (!isOwnerActor(actor)) return { ok: false, reason: 'not-owner', state: null, rev: null };
        const r = await elicit.undo(tx, mkEnv(tx), { milestoneId: req.milestoneId, reason: req.reason, actor });
        return r.ok ? r : { ...r, state: null, rev: null };
      })) as never;
    },

    async setMilestone(req) {
      const out = await storage.transaction(async (tx) => {
        const bad = (reason: string, state: TaskView['state'] | null = null, rev: number | null = null) => ({ ok: false as const, reason, state, rev });
        const cls = actorClass(req.actor);
        const early = await judgedThenReplayed(tx, req.commandId, () => (cls !== 'user' && cls !== 'judgment' ? bad('actor-not-allowed') : null));
        if (early) return early;
        const row = await tx.get('tasks', req.taskId);
        if (!row) return bad('no-such-task');
        const task = view(row);
        if (task.rev !== req.rev) return bad('rev-mismatch', task.state, task.rev);
        if (task.state === 'running') return bad('task-running', task.state, task.rev);
        if (req.milestone !== null) {
          const m = await tx.get('milestones', req.milestone);
          if (!m) return bad('milestone-unknown', task.state, task.rev);
          if (task.project !== null && m.projectId !== task.project) return bad('milestone-project-mismatch', task.state, task.rev);
        }
        const env = mkEnv(tx);
        const at = stamp(env);
        let spec = task.spec;
        const events: Array<{ type: string; payload: Rec }> = [{ type: 'task.milestone_set', payload: { milestone: req.milestone, from: task.milestone } }];
        const tier = await tierOfTask(tx, { id: task.id, milestone: req.milestone, spec });
        if (tier === 'light' && spec?.goal && !spec.check) {
          const w = withTemplateCheck(templates, task.kind, task.pin, spec);
          spec = w.spec;
          events.push(w.event);
        }
        const rev = task.rev + 1;
        const ok = await tx.update('tasks', task.id, { milestone: req.milestone, spec, rev, updatedAt: at }, { rev: task.rev });
        if (!ok) return bad('rev-mismatch', task.state, task.rev);
        for (const e of events) await tx.append('events', { v: ROW_V, type: e.type, taskId: task.id, actor: req.actor, payload: e.payload, at });
        await assertTask(tx, task.id);
        const result = { ok: true as const, taskId: task.id, rev, specTier: tier };
        await remember(tx, req.commandId, result, at);
        return result;
      });
      return out as never;
    },

    async applyJudgment(req, ctx) {
      const results: JResult[] = [];
      if (!mayBrief(ctx) && req.actions.some((a) => (a as { op: string }).op === 'brief')) throw new ContractError('ledger.applyJudgment: a brief is stored by the host, the owner or a coordinator');
      for (const [i, raw] of req.actions.entries()) results.push(await judgmentAction(req.runId, req.commandId, i, raw as { op: string } & Rec));
      return { results } as never;
    },

    async settleJudgment(req, ctx) {
      if (!mayBrief(ctx) && req.end.kind === 'reply' && req.end.actions.some((a) => (a as { op: string }).op === 'brief')) throw new ContractError('ledger.settleJudgment: a brief is stored by the host, the owner or a coordinator');
      const settle = (broken: string | null) =>
        storage.transaction(async (tx) => {
          const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
          if (prev) return prev;
          const at = stamp(mkEnv(tx));
          const { end, read, site } = req;
          const before = await judgmentMark(tx, req.key);
          let mark = before;
          const now = read === null ? null : await judgmentState(tx, read);
          const same = read === null || (now !== null && now.task.rev === read.rev && textOf(now.task) === read.text);
          const results: JResult[] = [];
          if (same && end.kind === 'reply') {
            for (const [i, given] of end.actions.entries()) {
              const raw = given as { op: string } & Rec;
              const flaw = !end.allowed.includes(raw.op) ? 'op-not-allowed' : broken ?? (raw.taskId !== undefined && read !== null && raw.taskId !== read.taskId ? 'task-not-read' : read === null && TASK_OPS.includes(raw.op) ? 'task-not-read' : null);
              // The revision was compared once, above; inside this transaction only the reply itself moves it, so an action takes the current one. The number in the reply decides nothing.
              const rev = read === null ? undefined : (await tx.get('tasks', read.taskId))?.rev;
              results.push(flaw !== null ? await rejectJudgment(`${req.commandId}:${i}`, i, raw.op, flaw, read?.taskId ?? null, tx) : await judgmentAction(null, req.commandId, i, { ...raw, ...(rev !== undefined ? { rev } : {}) }, tx, read));
            }
          }
          const refused = results.filter((x) => !x.ok).length;
          const outcome = !same ? 'task-changed' : end.kind === 'failed' ? 'failed' : refused === 0 ? 'applied' : refused === results.length ? 'refused' : 'partial';
          // An empty reply is a decision of J2 (nothing to do). At the other sites it leaves the entry as it was, so it counts like a refused one.
          const charge = outcome === 'refused' || (outcome === 'applied' && results.length === 0 && site !== 'thread') ? 'attempts' : same && end.kind === 'failed' ? end.charge : null;
          const trace = (kind: 'decision' | 'action' | 'failure', reason: string, out: string, inputs: Rec = {}) =>
            outbox.record(tx, { component: 'ledger', kind, name: 'ledger.judgment.settled', actor: 'judgment', taskId: read?.taskId ?? null, commandId: req.commandId, correlationId: `wake:${req.key}`, reason, inputs: { site, key: req.key, ...inputs }, outcome: out });
          const about = { tries: req.tries, actions: results.length, rejected: refused, ...(end.kind === 'failed' ? { detail: end.detail } : {}) };
          if (outcome === 'task-changed') await trace('decision', outcome, outcome, about);
          else if (end.kind === 'failed') await trace('failure', end.reason, outcome, about);
          else await trace('action', end.summary.slice(0, 200), outcome, about);
          if (charge !== null) {
            mark = { ...mark, [charge]: mark[charge] + 1 };
            if (mark.state === 'open' && (mark.attempts >= req.limits.attempts || mark.runFailures >= req.limits.runFailures)) {
              mark = { ...mark, state: 'given-up' };
              await trace('failure', 'attempts-used', 'given-up', { attempts: mark.attempts, runFailures: mark.runFailures });
            }
          } else if ((outcome === 'applied' || outcome === 'partial') && (site === 'thread' || site === 'wait')) mark = { ...mark, state: 'done' };
          if (mark !== before) await putJudgmentMark(tx, mark, at);
          const result = { outcome, results, mark };
          await remember(tx, req.commandId, result, at);
          return result;
        });
      try {
        return (await settle(null)) as never;
      } catch (e) {
        // A broken invariant rolled everything back: the reply as a whole is refused, judged again on the state stored now.
        if (e instanceof InvariantError) return (await settle(`invariant:${e.ids.join(',')}`)) as never;
        throw e;
      }
    },

    async reopenJudgment(req) {
      return storage.transaction(async (tx) => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return prev as never;
        const before = await judgmentMark(tx, req.key);
        const at = stamp(mkEnv(tx));
        const mark = before.state === 'given-up' ? { key: req.key, state: 'open' as const, attempts: 0, runFailures: 0 } : before;
        if (mark !== before) await putJudgmentMark(tx, mark, at);
        await remember(tx, req.commandId, mark, at);
        return mark as never;
      });
    },

    async addThread(req) {
      const out = await storage.transaction(async (tx) => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return prev;
        if (!(await tx.get('tasks', req.taskId))) return { ok: false as const, reason: 'no-such-task', state: null, rev: null };
        const record = recordedWords(req.text, req.ref);
        if (record && (req.by === 'user' || !isOwnerActor(req.by))) return { ok: false as const, reason: 'owner-words-not-coordinator', state: null, rev: null };
        if (record && (record.missing.length > 0 || record.words.length === 0)) return { ok: false as const, reason: 'owner-words-not-in-text', state: null, rev: null };
        const env = mkEnv(tx);
        const at = stamp(env);
        // A post never changes the task (09 5.3): no rev bump, no transition.
        const seq = await tx.append('thread', { v: ROW_V, taskId: req.taskId, at, by: req.by, kind: req.kind, text: req.text, runId: req.runId, ref: req.ref });
        if (req.by === 'user' && req.kind === 'comment') await reopenForOwner(tx, env, req.taskId, req.text, req.commandId);
        const result = { ok: true as const, seq, by: req.by };
        await remember(tx, req.commandId, result, at, req.by);
        return result;
      });
      return out as never;
    },

    async addInbox(req) {
      return storage.transaction(async (tx) => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return prev as never;
        const env = mkEnv(tx);
        const id = env.ids();
        const at = stamp(env);
        await tx.insert('inbox', { id, at, by: req.by, text: req.text, channel: req.channel, status: 'new', taskId: null, runId: null, reply: null });
        const result = { ok: true as const, id };
        await remember(tx, req.commandId, result, at, req.by);
        return result as never;
      });
    },

    async registerArtifact(req) {
      const out = await storage.transaction(async (tx) => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return prev;
        const bad = (reason: string) => ({ ok: false as const, reason, state: null, rev: null });
        // I12 is checked on the request first, so a refusal names the cause; the stored row is checked again after the insert.
        const owner = artifactViolations({ taskId: req.taskId, projectId: req.projectId, kind: req.kind });
        if (owner.length > 0) return bad(req.taskId !== undefined && req.projectId !== undefined ? 'artifact-owner-both' : req.taskId === undefined && req.projectId === undefined ? 'artifact-owner-missing' : 'artifact-project-needs-report');
        if (req.taskId !== undefined && !(await tx.get('tasks', req.taskId))) return bad('no-such-task');
        if (req.projectId !== undefined && !(await tx.get('projects', req.projectId))) return bad('no-such-project');
        // A request and a decision have their own commands: filing one through here would skip their rules (who files, the bounds, the open one per task).
        if (req.kind === 'request' || req.kind === 'decision' || req.kind === 'media' || req.kind === 'feedback') return bad('kind-has-its-own-command');
        if (req.origin !== undefined && req.kind !== 'report') return bad('origin-needs-report');
        const meta = req.meta as Rec;
        if (req.kind === 'review' && meta.verdict !== 'approve' && meta.verdict !== 'changes') return { ok: false as const, reason: 'review-verdict-missing', state: null, rev: null };
        if (req.kind === 'change' && !(typeof meta.vcs === 'string' && typeof meta.ref === 'string' && typeof meta.state === 'string')) {
          return { ok: false as const, reason: 'change-meta-invalid', state: null, rev: null };
        }
        // A change registration of a ref that already has a unit keeps that unit's key, so a registration that leaves `unitKey` out cannot hide the unit from I13.
        let stored: Rec = meta;
        let flaws: string[] = [];
        if (req.kind === 'change') {
          const rows = await tx.find('artifacts', { where: { kind: 'change' } });
          const same = rows.filter((r) => (r.meta as Rec).vcs === meta.vcs && (r.meta as Rec).ref === meta.ref);
          // A p4 change number is carried to a keyless registration only when every registration of it agrees on one key (two servers can share a number). The same branch name in two
          // repositories is two units, so git never carries: a keyless git row has no unit (the design reads it as `unknown`).
          if (typeof meta.unitKey !== 'string' && meta.vcs === 'p4') {
            const known = [...new Set(same.map((r) => (r.meta as Rec).unitKey).filter((k): k is string => typeof k === 'string'))];
            if (known.length === 1) stored = { ...meta, unitKey: known[0] };
            else if (known.length > 1 && OWNED_UNIT_STATES.includes(String(meta.state))) return { ok: false as const, reason: 'unit-key-required', state: null, rev: null };
          }
          // I13: a registration over a unit (`unitKey`) is refused when another task owns it.
          // Any state, not only an owned one: another task's closing row over an owned unit would free it for a claim by anyone.
          if (typeof stored.unitKey === 'string') {
            const owner = unitOwner(rows, stored.unitKey);
            if (owner !== null && owner !== (req.taskId ?? null)) return { ok: false as const, reason: 'unit-owned', state: null, rev: null };
          }
          if (meta.vcs !== 'p4') stored = { ...stored, rev: same.length + 1 };
        }
        if (req.kind === 'change' && meta.vcs === 'p4') {
          // `via`, `requestedBy` and `runId` of a change meta are written only by the unit steps of the ledger: a caller's own are dropped, so nobody can name a claim as its registration or another session as the requester. This drops only what THIS registration carries; the rows the unit steps wrote earlier (decide.ts `unitRegistration`, which does not pass here) keep their `via`, `requestedBy` and run, and those rows are what `authorOf` reads.
          const { via: _via, requestedBy: _requestedBy, runId: _runId, ...plain } = stored as Rec;
          stored = plain;
          const judged = await p4ChangeRules(tx, stored, req.by ?? 'unknown', excluded, unreadable, req.taskId);
          if (!judged.ok) {
            // The older rules refuse first (13.8 decision 1: a self-review stays `change-self-review`). In `warn` the authorship flaws of that request are still recorded, so the 7-day count the switch waits on does not miss
            // a caller who is refused for another reason and would also be refused by these rules. The refusal itself is unchanged.
            if (authorshipMode === 'warn') {
              const missed = await authorshipFlaws(tx, req.taskId, req.runId ?? undefined, req.by ?? 'unknown', stored);
              const env0 = mkEnv(tx);
              const at0 = stamp(env0);
              for (const reason of missed) await tx.append('events', { v: ROW_V, type: 'change.would-refuse', taskId: req.taskId ?? 'unknown', actor: req.by ?? 'unknown', payload: { reason, ref: stored.ref, state: stored.state, refusedFor: judged.reason }, at: at0 });
            }
            return { ok: false as const, reason: judged.reason, state: null, rev: null };
          }
          stored = judged.meta;
          if (authorshipMode !== 'off') {
            flaws = await authorshipFlaws(tx, req.taskId, req.runId ?? undefined, req.by ?? 'unknown', stored);
            if (flaws.length > 0 && authorshipMode === 'on') return { ok: false as const, reason: flaws[0]!, state: null, rev: null };
          }
        }
        const env = mkEnv(tx);
        const at = stamp(env);
        // `warn`: each registration that `on` would have refused is a row of the events log, counted by `changeAuthorship` and by the health signal (never read from a thread text).
        for (const reason of flaws) await tx.append('events', { v: ROW_V, type: 'change.would-refuse', taskId: req.taskId ?? 'unknown', actor: req.by ?? 'unknown', payload: { reason, ref: stored.ref, state: stored.state }, at });
        const id = env.ids();
        await tx.insert('artifacts', { id, taskId: req.taskId ?? null, projectId: req.projectId ?? null, runId: req.runId, kind: req.kind, path: req.path, hash: req.hash, meta: stored, registeredAt: at });
        await assertArtifact(tx, id);
        // The events log is keyed by a subject text, as for a milestone (`milestone:<id>`): a project report has no task.
        await tx.append('events', { v: ROW_V, type: 'artifact.registered', taskId: req.taskId ?? `project:${req.projectId}`, actor: req.origin ?? 'ledger', payload: { artifactId: id, kind: req.kind }, at });
        if (req.taskId && Array.isArray(stored.replacedAuthors) && stored.replacedAuthors.length > 0) await tx.append('thread', { v: ROW_V, taskId: req.taskId, at, by: 'ledger', kind: 'system', text: JSON.stringify({ event: 'change.author', ref: stored.ref, author: stored.author, by: stored.by, replaced: stored.replacedAuthors }), runId: null, ref: null });
        const result = { ok: true as const, id };
        await remember(tx, req.commandId, result, at);
        return result;
      });
      return out as never;
    },

    async importTask(req) {
      type Out = { kind: 'done'; result: unknown } | { kind: 'rejected'; reason: string };
      const out = await storage.transaction(async (tx): Promise<Out> => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return { kind: 'done', result: prev };
        // Every check happens before the first write, so a refusal writes nothing.
        if (!req.title.trim()) return { kind: 'rejected', reason: 'title-required' };
        const times = [req.createdAt, req.updatedAt, ...(req.heldAt ? [req.heldAt] : []), ...req.thread.map((e) => e.at), ...req.artifacts.map((a) => a.at)];
        if (times.some((t) => !Number.isFinite(Date.parse(t)))) return { kind: 'rejected', reason: 'bad-time' };
        if (Date.parse(req.updatedAt) < Date.parse(req.createdAt)) return { kind: 'rejected', reason: 'time-order' };
        if (req.importOutcome !== null && req.state !== 'done') return { kind: 'rejected', reason: 'import-outcome-needs-done' };
        if (req.project !== null && !(await tx.get('projects', req.project))) return { kind: 'rejected', reason: 'no-such-project' };
        const keyId = JSON.stringify([req.source, req.sourceId]);
        const known = await tx.get('imports', keyId);
        const env = mkEnv(tx);
        const at = stamp(env);
        const norm = (t: string): string => new Date(t).toISOString();
        // The profile is derived once, at the first import, and read from the import record afterwards (MG2c); a record written before MG2c is `full`.
        const profile: ImportProfile = known ? ((known.profile as ImportProfile | null | undefined) ?? 'full') : importProfileOf(req.portableVersion, req.state);
        // `history` keeps the entries of the key-entry table only; the rest is never stored and never counted as seen.
        const thread = profile === 'history' ? selectKeyEntries(req.thread) : req.thread;
        const entryKeys = entryKeysOf(thread);
        const artKey = (a: { kind: string; path: string; hash: string }): string => JSON.stringify([a.kind, a.path, a.hash]);
        const knownEntries = new Set<string>((known?.entries as string[] | undefined) ?? []);
        const knownArts = new Set<string>((known?.artifacts as string[] | undefined) ?? []);

        let id: string;
        let created = false;
        let stateApplied = false;
        let rev: number;
        let state: TaskView['state'];
        let importedRev: number;
        if (!known) {
          created = true;
          state = req.state;
          rev = 1;
          importedRev = 1;
          // SV8 (SP1c): a task that is still open gets a draft specification from its old fields; a finished one (profile `history`) gets none. It is
          // written at the first import only, so a repeated import adds no second draft, and it never asks and never refuses.
          const drafted = state !== 'done' && profile !== 'history' ? draftFromLegacy({ title: req.title, body: req.body }) : null;
          const draftSpec = drafted && Spec.safeParse(drafted).success ? drafted : null;
          id = (await tx.insert('tasks', {
            state,
            rev,
            lane: 'normal',
            priority: req.priority,
            title: req.title,
            body: req.body,
            ack: req.ack,
            tier: req.tier,
            nextStep: null,
            nextRunAt: null,
            blockedBy: [],
            needs: [],
            project: req.project,
            origin: 'local',
            heldFrom: state === 'held' ? req.heldFrom : null,
            heldAt: state === 'held' ? norm(req.heldAt ?? req.updatedAt) : null,
            importOutcome: req.importOutcome,
            holdUntil: null,
            runId: null,
            kind: 'default',
            milestone: null,
            spec: draftSpec,
            specRev: 0,
            specState: 'draft',
            pin: await pinFor(tx, templates, req.project),
            createdAt: norm(req.createdAt),
            updatedAt: norm(req.updatedAt),
          })) as string;
          if (draftSpec) await tx.append('events', { v: ROW_V, type: 'spec.draft_imported', taskId: id, actor: `import:${req.source}`, payload: { paths: Object.keys(draftSpec.basis ?? {}) }, at });
          await logTransition(tx, { taskId: id, from: null, to: state, rule: 'import', branch: 'import', event: 'import', actor: `import:${req.source}`, rev, evidence: { source: req.source, sourceId: req.sourceId }, commandId: req.commandId, at });
          await assertTask(tx, id);
        } else {
          id = known.taskId as string;
          const task = await tx.get('tasks', id);
          if (!task) return { kind: 'rejected', reason: 'import-record-orphan' };
          rev = task.rev as number;
          state = task.state as TaskView['state'];
          importedRev = known.importedRev as number;
          // The state follows the source only while nothing has changed here and the source is newer.
          // A done task never moves back through an import: reopening is V18 (a user entry or a tracker actor).
          if (state !== 'done' && rev === importedRev && state !== req.state && Date.parse(req.updatedAt) > Date.parse(task.updatedAt as string)) {
            const to = req.state;
            rev += 1;
            await tx.update('tasks', id, {
              state: to,
              rev,
              updatedAt: norm(req.updatedAt),
              heldFrom: to === 'held' ? req.heldFrom : null,
              heldAt: to === 'held' ? norm(req.heldAt ?? req.updatedAt) : null,
              importOutcome: req.importOutcome,
              holdUntil: null,
            });
            await logTransition(tx, { taskId: id, from: state, to, rule: 'import', branch: 'import', event: 'import-sync', actor: `import:${req.source}`, rev, evidence: { source: req.source, sourceId: req.sourceId }, commandId: req.commandId, at });
            await assertTask(tx, id);
            state = to;
            importedRev = rev;
            stateApplied = true;
          }
        }

        // New thread entries go in the order of their original time.
        const freshEntries = thread
          .map((e, i) => ({ e, key: entryKeys[i] as string }))
          .filter((x) => !knownEntries.has(x.key))
          .sort((a, b) => Date.parse(a.e.at) - Date.parse(b.e.at));
        for (const { e } of freshEntries) {
          const seq = await tx.append('thread', { v: ROW_V, taskId: id, at: norm(e.at), by: e.by, kind: e.kind, text: e.text, runId: null, ref: e.ref });
          // History is not a new instruction: no judgment run is asked about an imported comment.
          if (e.by === 'user' && e.kind === 'comment') await putJudgmentMark(tx, { key: `thread:${seq}`, state: 'done', attempts: 0, runFailures: 0 }, at);
        }
        let artifactsAdded = 0;
        // `history` keeps the result and report files only; evidence files are not stored.
        for (const a of profile === 'history' ? req.artifacts.filter((x) => x.kind === 'result' || x.kind === 'report') : req.artifacts) {
          const k = artKey(a);
          if (knownArts.has(k)) continue;
          knownArts.add(k);
          await tx.insert('artifacts', { id: env.ids(), taskId: id, projectId: null, runId: null, kind: a.kind, path: a.path, hash: a.hash, meta: a.meta, registeredAt: norm(a.at) });
          artifactsAdded += 1;
        }
        const record = { taskId: id, importedRev, profile, entries: [...knownEntries, ...freshEntries.map((x) => x.key)], artifacts: [...knownArts], at };
        if (known) await tx.update('imports', keyId, record);
        else await tx.insert('imports', { id: keyId, ...record });
        if (created || freshEntries.length > 0 || artifactsAdded > 0 || stateApplied) {
          await tx.append('events', { v: ROW_V, type: 'task.imported', taskId: id, actor: `import:${req.source}`, payload: { source: req.source, sourceId: req.sourceId, created, threadAdded: freshEntries.length, artifactsAdded, stateApplied }, at });
        }
        const result = { ok: true as const, id, created, state, stateApplied, threadAdded: freshEntries.length, artifactsAdded, profile };
        await remember(tx, req.commandId, result, at);
        return { kind: 'done', result };
      });
      if (out.kind === 'rejected') return reject(`import:${req.source}`, null, req.commandId, out.reason, null, null, 'import');
      return out.result as never;
    },

    async verifyImport(req) {
      return storage.transaction(async (tx) => {
        const rec = await tx.get('imports', JSON.stringify([req.source, req.sourceId]));
        const none = { entriesExpected: 0, entriesStored: 0, artifactsExpected: 0, artifactsStored: 0 };
        if (!rec) return { found: false, taskId: null, profile: null, moved: false, counts: none, differences: [{ code: 'not-imported' as const, ref: null }] };
        const task = await tx.get('tasks', rec.taskId as string);
        if (!task) return { found: false, taskId: rec.taskId as string, profile: null, moved: false, counts: none, differences: [{ code: 'not-imported' as const, ref: 'task-missing' }] };
        const profile: ImportProfile = (rec.profile as ImportProfile | null | undefined) ?? 'full';
        const differences: Array<{ code: 'title' | 'state' | 'outcome' | 'entry-not-imported' | 'entry-missing-row' | 'entry-not-in-file' | 'artifact-missing'; ref: string | null }> = [];
        const moved = (task.rev as number) !== (rec.importedRev as number);
        if (task.title !== req.title) differences.push({ code: 'title', ref: null });
        if (!moved && task.state !== req.state) differences.push({ code: 'state', ref: `file=${req.state} stored=${String(task.state)}` });
        if (req.state === 'done' && (task.importOutcome ?? null) !== req.importOutcome) differences.push({ code: 'outcome', ref: `file=${String(req.importOutcome)} stored=${String(task.importOutcome ?? null)}` });

        const expected = profile === 'history' ? selectKeyEntries(req.thread) : req.thread;
        const expectedKeys = entryKeysOf(expected);
        const recorded = new Set<string>((rec.entries as string[] | undefined) ?? []);
        const rows = (await tx.find('thread', { where: { taskId: task.id }, orderBy: [{ field: 'seq' }] })).filter(readable);
        const rowKeys = new Set(entryKeysOf(rows as unknown as Array<{ at: string; by: string; kind: string; text: string }>));
        expectedKeys.forEach((k, i) => {
          const at = normTime(expected[i]!.at);
          if (!recorded.has(k)) differences.push({ code: 'entry-not-imported', ref: at });
          else if (!rowKeys.has(k)) differences.push({ code: 'entry-missing-row', ref: at });
        });
        const expectedSet = new Set(expectedKeys);
        for (const k of recorded) if (!expectedSet.has(k)) differences.push({ code: 'entry-not-in-file', ref: k });

        const expectedArts = (profile === 'history' ? req.artifacts.filter((a) => a.kind === 'result' || a.kind === 'report') : req.artifacts).map((a) => `${a.kind}|${a.hash !== '' ? a.hash : a.path}`);
        const stored = (await tx.find('artifacts', { where: { taskId: task.id } })).map((a) => `${a.kind as string}|${(a.hash as string) !== '' ? (a.hash as string) : (a.path as string)}`);
        const pool = new Map<string, number>();
        for (const k of stored) pool.set(k, (pool.get(k) ?? 0) + 1);
        for (const k of expectedArts) {
          const n = pool.get(k) ?? 0;
          if (n === 0) differences.push({ code: 'artifact-missing', ref: k });
          else pool.set(k, n - 1);
        }
        return { found: true, taskId: task.id as string, profile, moved, counts: { entriesExpected: expectedKeys.length, entriesStored: rows.length, artifactsExpected: expectedArts.length, artifactsStored: stored.length }, differences };
      }) as never;
    },

    async putProject(req) {
      // Checked again right before storing: a caller that reaches the handler without the transport's validation is held to the same schema.
      const checked = ProjectSettings.safeParse(req.settings);
      if (!checked.success) throw new ContractError(`ledger.putProject request invalid: ${checked.error.message}`);
      const settings = { ...checked.data } as typeof checked.data;
      // A1 for a project: `assignees` is the setting. A request in the old wording (`executor`) is read as the set it stands for and the old key is not stored. When a request carries both,
      // the old key is the later wording of a caller that merged stored settings, so it replaces the set.
      if (settings.executor !== undefined) {
        const set = assigneesOfExecutor(settings.executor);
        if (set !== null && cacheOf(set) === 'external') settings.assignees = set;
        else delete settings.assignees;
        delete settings.executor;
      }
      if (settings.assignees !== undefined) {
        const flaw = assigneesFlaw(settings.assignees);
        if (flaw) return { ok: false as const, reason: flaw, state: null, rev: null } as never;
      }
      return storage.transaction(async (tx) => {
        const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
        if (prev) return prev as never;
        const row = { title: req.title, status: req.status, goal: req.goal, settings };
        const stored = await tx.get('projects', req.id);
        // The revisions of `specDefaults` only grow at the end (SV12): an owner is pinned to a revision number, so a stored revision never changes or goes away.
        const old = ((stored?.settings as Rec | undefined)?.specDefaults as unknown[] | undefined) ?? [];
        const now = (settings.specDefaults as unknown[] | undefined) ?? [];
        if (old.length > 0 && !old.every((r, i) => sameSpec(r, now[i]))) return { ok: false as const, reason: 'spec-defaults-not-append-only', state: null, rev: null } as never;
        // `retired` and `done` end a project (core-schema 5.1): a change of status is checked against the table, a change of title or goal is not.
        if (stored && !projectMayChange(String(stored.status), req.status)) return { ok: false as const, reason: 'project-status-terminal', state: null, rev: null } as never;
        if (stored) await tx.update('projects', req.id, row);
        else await tx.insert('projects', { id: req.id, ...row });
        const result = { ok: true as const, id: req.id };
        await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
        return result as never;
      });
    },

    async putMilestone(req, ctx) {
      const out = await storage.transaction(async (tx) => {
        const refused = await milestoneCallerRefusal(tx, req, ctx);
        if (refused) return refused;
        const r = await writeMilestone(tx, req as never);
        if (r.ok === true) await assertMilestoneOrder(tx, req.projectId);
        return r;
      });
      return out as never;
    },

    async editProject(req, ctx) {
      return storage.transaction(async (tx) => {
        const bad = (reason: string, extra: Rec = {}) => ({ ok: false as const, reason, state: null, rev: null, ...extra }) as never;
        // The owner only: a project is the owner's roadmap. The caller is the connection's principal, never the name in the request.
        const caller = callerOf(req.actor, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => (caller !== 'user' ? bad('not-owner') : null));
        if (early) return early as never;
        const stored = await tx.get('projects', req.id);
        if (!stored) return bad('unknown');
        const plan = planProjectEdit({ title: stored.title as string, goal: stored.goal }, req.set, req.expect);
        if (!plan.ok) return bad(plan.reason, plan.current ? { current: plan.current } : {});
        const diff = plan.diff;
        if (!(await commitProjectEdit(tx, caller, req.id, stored, plan))) return bad('stale');
        const result = { ok: true as const, id: req.id, changed: Object.keys(diff) };
        await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
        return result as never;
      });
    },

    async editMilestone(req, ctx) {
      return storage.transaction(async (tx) => {
        const bad = (reason: string, extra: Rec = {}) => ({ ok: false as const, reason, state: null, rev: null, ...extra }) as never;
        const caller = callerOf(req.actor, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => (caller !== 'user' ? bad('not-owner') : null));
        if (early) return early as never;
        const stored = await tx.get('milestones', req.id);
        if (!stored) return bad('unknown');
        const plan = planMilestoneEdit(stored.goal, req.set, req.expect);
        if (!plan.ok) return bad(plan.reason, plan.current ? { current: plan.current } : {});
        const diff = plan.diff;
        if (!(await commitMilestoneEdit(tx, caller, req.id, stored, plan))) return bad('stale');
        const result = { ok: true as const, id: req.id, changed: Object.keys(diff) };
        await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
        return result as never;
      });
    },

    async fileRequest(req, ctx) {
      return requestTransaction(async (tx) => {
        // The requester is the connection's principal, never the name in the request. A call of the host's own code (`system`, which is also how the command line without a server calls) keeps the name it gives, as every ledger
        // command does (`callerOf`); that name must be a caller kind of `REQUEST_ACTORS.file`, so `dispatcher` and the other host names have no requester to withdraw and to answer.
        const caller = callerOf(req.by, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => {
          if (caller === 'unknown') throw new RequestRefused('identity-required');
          if (!requestFilerOk(caller)) throw new RequestRefused('caller-not-allowed');
          return null;
        });
        if (early) return early;
        const filed = await fileCore(tx, caller, req.taskId, req.op, req.args as Rec, false);
        const result = { ok: true as const, id: filed.id, diff: filed.diff };
        await remember(tx, req.commandId, result, filed.at);
        return result;
      });
    },

    async applyRequest(req, ctx) {
      return requestTransaction(async (tx) => {
        const caller = callerOf(req.by, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => {
          if (!isOwnerActor(caller)) throw new RequestRefused('not-owner');
          return null;
        });
        if (early) return early;
        const { changed } = await applyOpen(tx, caller, req.id);
        const result = { ok: true as const, id: req.id, changed };
        await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
        return result;
      });
    },

    /** R5: the owner or a coordinator writes directly; the ledger still keeps the request (applied) on the named task, so the write has an owner task and a record (I12). */
    async applyDirect(req, ctx) {
      return requestTransaction(async (tx) => {
        const caller = callerOf(req.by, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => {
          if (!isOwnerActor(caller)) throw new RequestRefused('not-owner');
          return null;
        });
        if (early) return early;
        const filed = await fileCore(tx, caller, req.taskId, req.op, req.args as Rec, true);
        const { changed } = await applyOpen(tx, caller, filed.id);
        const result = { ok: true as const, id: filed.id, changed };
        await remember(tx, req.commandId, result, filed.at);
        return result;
      });
    },

    rejectRequest: (req, ctx) => closeRequest(req, ctx, 'rejected'),
    withdrawRequest: (req, ctx) => closeRequest(req, ctx, 'withdrawn'),

    /**
     * D1 (decision-requests.md 3). The requester is the connection's principal (`callerOf`). A decision is not a state of the task: nothing of the task changes. A second filing while one is
     * open on the task writes nothing and names the open one. The caller is judged before the command id is looked up.
     */
    async fileDecision(req, ctx) {
      return requestTransaction(async (tx) => {
        const caller = callerOf(req.by, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => {
          if (caller === 'unknown') throw new RequestRefused('identity-required');
          if (!requestFilerOk(caller)) throw new RequestRefused('caller-not-allowed');
          return null;
        });
        if (early) return early;
        const parsed = DecisionInput.safeParse(req.decision);
        if (!parsed.success) throw new RequestRefused('evidence-invalid:decision');
        const lacking = decisionFieldsMissing(parsed.data);
        if (lacking.length > 0) throw new RequestRefused(`decision-field-missing:${lacking.join(',')}`);
        const meta = DecisionMeta.parse(newDecisionMeta(parsed.data, caller));
        if (Buffer.byteLength(JSON.stringify(meta), 'utf8') > MAX_DECISION_BYTES) throw new RequestRefused('decision-too-large');
        const task = await tx.get('tasks', req.taskId);
        if (!task) throw new RequestRefused('no-such-task');
        if (task.state === 'done') throw new RequestRefused('task-closed');
        const onTask = (await tx.find('artifacts', { where: { kind: 'decision', taskId: req.taskId }, limit: 1000 })).find((r) => (r.meta as Rec).state === 'open');
        if (onTask) throw new RequestRefused('open-decision-exists', { existing: onTask.id as string });
        // A flood guard: a count that cannot be read lets the filing through.
        let held = 0;
        try {
          held = (await tx.find('artifacts', { where: { kind: 'decision' }, limit: 100000 })).filter((r) => (r.meta as Rec).by === caller && (r.meta as Rec).state === 'open').length;
        } catch {
          held = 0;
        }
        if (held >= MAX_OPEN_DECISIONS) throw new RequestRefused('too-many-open');
        const env = mkEnv(tx);
        const at = stamp(env);
        const id = env.ids();
        await tx.insert('artifacts', { id, taskId: req.taskId, projectId: null, runId: null, kind: 'decision', path: '', hash: createHash('sha256').update(canonicalJson(meta)).digest('hex'), meta, registeredAt: at });
        await assertArtifact(tx, id);
        await tx.append('events', { v: ROW_V, type: 'decision.filed', taskId: req.taskId, actor: caller, payload: { artifactId: id }, at });
        const result = { ok: true as const, id };
        await remember(tx, req.commandId, result, at);
        return result;
      });
    },

    /** D2: only the owner decides (`isDecisionOwner`). The write is conditional on the stored meta, so two deciders give one answer and one `not-open`. */
    async decideDecision(req, ctx) {
      return requestTransaction(async (tx) => {
        const caller = callerOf(req.by, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, () => {
          if (!isDecisionOwner(caller)) throw new RequestRefused('not-owner');
          return null;
        });
        const row = await tx.get('artifacts', req.id);
        if (!row || row.kind !== 'decision') throw new RequestRefused('unknown');
        const parsed = DecisionMeta.safeParse(row.meta);
        if (!parsed.success) throw new RequestRefused('unreadable');
        const stored = parsed.data;
        const reply = readDecisionReply(stored, req);
        // D4: a repeat is the same command id with the same answer. Another answer under a used id was not taken, so it is never told that it was.
        if (early) {
          const same = reply.ok && stored.state === 'decided' && reply.fields.chosen === stored.chosen && reply.fields.note === stored.note && reply.fields.answer === stored.answer;
          if (!same) throw new RequestRefused('not-open', { current: { state: stored.state } });
          return early;
        }
        if (stored.state !== 'open') throw new RequestRefused('not-open', { current: { state: stored.state } });
        if (!reply.ok) throw new RequestRefused(reply.reason);
        return writeDecision(tx, { id: req.id, row, stored, fields: reply.fields, caller, commandId: req.commandId });
      });
    },

    /** D3: the requester (`meta.by`) or the owner withdraws an `open` decision. A row that is missing or unreadable is not a caller matter: the body answers `unknown` or `unreadable`. */
    async withdrawDecision(req, ctx) {
      return requestTransaction(async (tx) => {
        const caller = callerOf(req.by, ctx);
        const early = await judgedThenReplayed(tx, req.commandId, async () => {
          if (isDecisionOwner(caller)) return null;
          const stored = await tx.get('artifacts', req.id);
          const meta = stored && stored.kind === 'decision' ? DecisionMeta.safeParse(stored.meta) : null;
          if (!meta || !meta.success) return null;
          return caller === meta.data.by ? null : { ok: false as const, reason: 'not-owner', state: null, rev: null };
        });
        if (early) return early;
        const row = await tx.get('artifacts', req.id);
        if (!row || row.kind !== 'decision') throw new RequestRefused('unknown');
        const parsed = DecisionMeta.safeParse(row.meta);
        if (!parsed.success) throw new RequestRefused('unreadable');
        const stored = parsed.data;
        if (stored.state !== 'open') throw new RequestRefused('not-open', { current: { state: stored.state } });
        const at = stamp(mkEnv(tx));
        const next = DecisionMeta.parse({ ...stored, state: 'withdrawn', closedAt: at, closedBy: caller, closeReason: req.reason ?? null });
        if (!(await tx.update('artifacts', req.id, { meta: next }, { meta: row.meta }))) throw new RequestRefused('not-open', { current: { state: 'changed' } });
        await tx.append('events', { v: ROW_V, type: 'decision.withdrawn', taskId: row.taskId as string, actor: caller, payload: { artifactId: req.id, ...(req.reason !== undefined ? { reason: req.reason } : {}) }, at });
        // The owner dismissing a request someone else filed is told to the task: the filer reads it in the thread (D3).
        if (caller === 'user' && caller !== stored.by && req.reason !== undefined) await reopenForOwner(tx, mkEnv(tx), row.taskId as string, req.reason, req.commandId);
        if (caller !== stored.by) await tx.append('thread', { v: ROW_V, taskId: row.taskId as string, at, by: 'ledger', kind: 'system', text: JSON.stringify({ event: 'decision.dismissed', decisionId: req.id, by: caller, ...(req.reason !== undefined ? { reason: req.reason } : {}) }), runId: null, ref: null });
        const result = { ok: true as const, id: req.id };
        await remember(tx, req.commandId, result, at, caller);
        return result;
      });
    },

    async putMilestones(req, ctx) {
      // All writes and the order check of every project they touch are one transaction: a reordering is judged by its final result, never by a step in between (I13).
      try {
        const out = await storage.transaction(async (tx) => {
          const early = await judgedThenReplayed(tx, req.commandId, async () => {
            // Every write is judged first (a refusal rolls the whole batch back). For a caller that may write only a status, the stored rows are the ones the batch starts from: a write that keeps
            // everything but the status leaves the rows another write of the batch reads as they were.
            for (const w of req.writes) {
              const refused = await milestoneCallerRefusal(tx, w, ctx);
              if (refused) throw new MilestoneWriteRefused(w.id, refused.reason);
            }
            return null;
          });
          if (early) return early;
          for (const w of req.writes) {
            const r = await writeMilestone(tx, w as never);
            if (r.ok !== true) throw new MilestoneWriteRefused(w.id, String(r.reason));
          }
          for (const projectId of new Set(req.writes.map((w) => w.projectId))) await assertMilestoneOrder(tx, projectId);
          const result = { ok: true as const, written: req.writes.length };
          await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
          return result;
        });
        return out as never;
      } catch (e) {
        if (e instanceof MilestoneWriteRefused) return { ok: false as const, reason: e.reason, state: null, rev: null, id: e.id } as never;
        if (e instanceof MilestoneOrderError) return { ok: false as const, reason: 'order-not-unique', state: null, rev: null, id: e.milestoneIds[0], ids: e.milestoneIds } as never;
        throw e;
      }
    },

    async insertMilestone(req, ctx) {
      const out = await storage.transaction(async (tx) => {
        // A new milestone is never a status change: the owner and a coordinator add one, any other connection files a request (`milestone.add`). The host keeps today's rules.
        const early = await judgedThenReplayed(tx, req.commandId, () => ownerOrHostOnly(ctx));
        if (early) return early;
        const bad = (reason: string) => ({ ok: false as const, reason, state: null, rev: null });
        if (!(await tx.get('projects', req.projectId))) return bad('no-such-project');
        if (!req.id.startsWith(`${req.projectId}/`) || !/^[A-Za-z0-9._-]+$/.test(req.id.slice(req.projectId.length + 1))) return bad('bad-id');
        const mine = (await tx.find('milestones', { where: { projectId: req.projectId }, limit: 100000 })) as Array<Record<string, unknown>>;
        const deps = [...new Set(req.dependsOn)];
        const problem = await dependsOnProblem(tx, req.projectId, req.id, deps);
        if (problem) return bad(problem);
        const same = mine.find((m) => m.id === req.id);
        if (same) {
          // The same content is "already done" whatever the order of the dependencies; any other content is a different milestone.
          const g = (same.goal ?? {}) as Record<string, unknown>;
          const want = (req.goal ?? {}) as Record<string, unknown>;
          const keys = new Set([...Object.keys(g), ...Object.keys(want)]);
          const sameGoal = [...keys].every((k) => g[k] === want[k]);
          const have = new Set((same.dependsOn as string[]) ?? []);
          const sameDeps = have.size === deps.length && deps.every((d) => have.has(d));
          if (!(sameGoal && sameDeps && same.status === req.status)) return bad('exists-other-content');
          const result = { ok: true as const, id: req.id, order: same.order as number, moved: 0, unchanged: true };
          await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
          return result;
        }
        let order: number;
        if (req.after === null) order = mine.reduce((m, x) => Math.max(m, x.order as number), 0) + 1;
        else {
          const anchor = mine.find((m) => m.id === req.after) ?? mine.find((m) => m.id === `${req.projectId}/${req.after}`);
          if (!anchor) return bad('after-unknown');
          order = (anchor.order as number) + 1;
        }
        const later = mine.filter((m) => (m.order as number) >= order);
        for (const m of later) await tx.update('milestones', m.id as string, { order: (m.order as number) + 1 });
        await tx.insert('milestones', { id: req.id, projectId: req.projectId, order, status: req.status, goal: req.goal, dependsOn: deps, importedBy: null, spec: null, specRev: 0, specState: 'draft', pin: await pinFor(tx, templates, req.projectId) });
        await assertMilestone(tx, req.id);
        await assertMilestoneOrder(tx, req.projectId);
        const result = { ok: true as const, id: req.id, order, moved: later.length, unchanged: false };
        await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
        return result;
      });
      return out as never;
    },

    async releaseImported(req, ctx) {
      // Clearing the import mark is a roadmap correction (write-requests.md 7): the owner and a coordinator make it; the host keeps today's rules; any other connection is refused.
      // There is no request for it (the `RequestOp` set is closed), so a session asks the owner on its task.
      return storage.transaction(async (tx) => {
        const early = await judgedThenReplayed(tx, req.commandId, () => ownerOrHostOnly(ctx));
        if (early) return early as never;
        let released = 0;
        const unknown: string[] = [];
        const at = stamp(mkEnv(tx));
        for (const projectId of new Set(req.projectIds)) {
          if (!(await tx.get('projects', projectId))) {
            unknown.push(projectId);
            continue;
          }
          let n = 0;
          for (const m of await tx.find('milestones', { where: { projectId }, limit: 5000 })) {
            if (m.importedBy === null || m.importedBy === undefined) continue;
            await tx.update('milestones', m.id as string, { importedBy: null });
            n++;
          }
          released += n;
          await tx.append('events', { v: ROW_V, type: 'milestones.released', taskId: `project:${projectId}`, actor: req.actor, payload: { projectId, released: n }, at });
        }
        const result = { ok: true as const, released, unknown };
        await remember(tx, req.commandId, result, stamp(mkEnv(tx)));
        return result as never;
      });
    },

    async healthSignals() {
      const pending = (await storage.pendingChecks?.()) ?? [];
      // SV20: the open specification questions that nobody has answered for longer than the project allows (reported, never closed).
      const stale = await storage.transaction((tx) => elicit.staleGaps(tx, clock.now().getTime()));
      return [
        {
          name: 'ledger.enum_check_pending',
          level: pending.length === 0 ? ('ok' as const) : ('warn' as const),
          value: pending.reduce((n, x) => n + x.rows, 0),
          reason: pending.length === 0 ? 'every enum check is validated' : pending.map((x) => `${x.collection}.${x.field}: ${x.rows} row(s) hold a value outside the list`).join('; '),
        },
        {
          name: 'ledger.spec_gap_stale',
          level: stale.length === 0 ? ('ok' as const) : ('warn' as const),
          value: stale.length,
          reason: stale.length === 0 ? 'no specification question is stale' : stale.map((s) => `${s.ownerId}: ${s.ageDays} day(s)`).join('; '),
        },
      ];
    },

    async typedAnswers() {
      return storage.transaction(async (tx) => {
        const out: Array<{ askId: string; taskId: string | null; milestoneId: string | null; commentSeq: number | null; read: boolean }> = [];
        const inWords = (await tx.find('asks', { where: { status: 'answered' } })).filter((a) => typeof (a.answer as Rec | null)?.text === 'string');
        for (const id of new Set(inWords.filter((a) => a.ownerKind === 'milestone').map((a) => a.ownerId as string))) {
          const words = await elicit.unreadWords(tx, id);
          if (words) out.push({ askId: words.askId, taskId: null, milestoneId: id, commentSeq: null, read: false });
        }
        for (const a of inWords.filter((x) => x.ownerKind !== 'milestone' && x.fromWait !== null)) {
          const taskId = a.taskId as string;
          if ((await tx.get('tasks', taskId))?.state === 'done') continue;
          const said = (await tx.find('thread', { where: { taskId, kind: 'comment', at: a.answeredAt as string } })).find((e) => (e.ref as Rec | null)?.askId === a.id);
          const waitId = (said?.ref as Rec | undefined)?.waitId;
          if (!said || typeof waitId !== 'string') continue; // words together with an option: the option decided, no wait holds them
          const wait = await tx.get('waits', waitId);
          let read = !wait || wait.resolvedAt !== null;
          // The wait is still open after a run extended it: a queueing that is done says the words were read.
          if (!read) for (const e of await tx.find('events', { where: { taskId, type: 'wait.judgment-queued' } })) if ((e.payload as Rec | null)?.waitId === waitId && (await judgmentMark(tx, `wait:${waitId}:${String(e.seq)}`)).state === 'done') read = true;
          out.push({ askId: a.id as string, taskId, milestoneId: null, commentSeq: said.seq as number, read });
        }
        return out;
      }) as never;
    },

    async judgmentMarks({ keys }) {
      return storage.transaction(async (tx) => {
        const out: JudgmentMark[] = [];
        for (const key of keys) out.push(await judgmentMark(tx, key));
        return out;
      });
    },

    async claimJudgment({ key, taskId, waitId, threadLimit }) {
      return storage.transaction(async (tx) => {
        if ((await judgmentMark(tx, key)).state !== 'open') return { ok: false, reason: 'settled' } as never;
        const now = await judgmentState(tx, { taskId, waitId });
        if (!now) return { ok: false, reason: 'task-changed' } as never;
        const asks = await tx.find('asks', { where: { taskId, status: 'open', kind: { in: QUESTION_ASK_KINDS } }, orderBy: [{ field: 'createdAt' }], limit: 50 });
        const thread = await tx.find('thread', { where: { taskId }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: threadLimit });
        return { ok: true, read: { taskId, rev: now.task.rev, text: textOf(now.task), ...(waitId !== undefined ? { waitId } : {}) }, task: now.task, wait: now.wait, ownerWords: now.wait !== null && (await wordsAskId(tx, now.wait as never)) !== null, asks: asks.map(askView), thread: thread.reverse().filter(readable).map(external) } as never;
      });
    },

    async get({ id }) {
      const row = await storage.transaction((tx) => tx.get('tasks', id));
      return row ? view(row) : null;
    },

    async find({ states, dueBy, limit, order, project, wakeDue, summary }) {
      const base = { ...(states ? { state: { in: states } } : {}), ...(project !== undefined ? { project } : {}), ...(wakeDue !== undefined ? { wakeAt: { lte: wakeDue } } : {}) };
      // One rule for the order, used by the query and by the merge below.
      const sortField = wakeDue !== undefined ? 'wakeAt' : order === 'updated_desc' ? 'updatedAt' : 'createdAt';
      const desc = wakeDue === undefined && order === 'updated_desc';
      const orderBy = [{ field: sortField, dir: desc ? ('desc' as const) : ('asc' as const) }];
      // `dueBy` is part of the query (a task with no retry time, or one that is due), so the limit counts due tasks only: no task is hidden behind ones that are not due yet.
      // The storage has no OR: the two halves are read with the same limit and merged in the same order.
      const rows = await storage.transaction(async (tx) => {
        if (!dueBy) return tx.find('tasks', { where: Object.keys(base).length > 0 ? base : undefined, orderBy, limit });
        const [noTime, due] = await Promise.all([tx.find('tasks', { where: { ...base, nextRunAt: { isNull: true } }, orderBy, limit }), tx.find('tasks', { where: { ...base, nextRunAt: { lte: dueBy } }, orderBy, limit })]);
        const cmp = (a: Record<string, unknown>, b: Record<string, unknown>): number => {
          const x = String(a[sortField]);
          const y = String(b[sortField]);
          return (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1);
        };
        const merged = [...noTime, ...due].sort(cmp);
        return merged.slice(0, limit);
      });
      return rows.map(view).map((t) => (summary ? { ...t, body: {}, spec: null, pin: null } : t)).filter((t) => wakeDue === undefined || t.wakeAt !== null);
    },

    async transitions({ taskId }) {
      return (await storage.transaction((tx) => tx.find('transitions', { where: { taskId }, orderBy: [{ field: 'seq' }] }))).filter(readable).map(external) as never;
    },

    async events({ afterSeq, limit }) {
      // Rows of a newer version are skipped, not counted: keep reading until `limit` readable rows or the end of the log, so a
      // batch made only of skipped rows never leaves a subscriber stuck at the same seq.
      const out: Rec[] = [];
      let at = afterSeq;
      while (out.length < limit) {
        const rows = await storage.transaction((tx) => tx.read('events', at, limit));
        if (rows.length === 0) break;
        for (const r of rows) {
          at = Number(r.seq);
          if (readable(r) && out.length < limit) out.push(external(r));
        }
      }
      return out as never;
    },

    async attention({ taskId, milestoneId }) {
      if (milestoneId) {
        // A question owned by a milestone (a specification gap) belongs to no task workflow; it has the same shape of owner message.
        const rows = await storage.transaction((tx) => tx.find('asks', { where: { ownerKind: 'milestone', ownerId: milestoneId, status: 'open' }, orderBy: [{ field: 'createdAt', dir: 'asc' }], limit: 1 }));
        const a = rows[0] ? shownAsk(askView(rows[0])) : null;
        if (!a) return { items: [] };
        const t = milestoneAttention({ options: a.options as string[], recommend: (a.recommend as string | null) ?? null, items: (a.items as Array<{ path: string; reason: string }> | null) ?? null, since: String(a.createdAt) });
        const heldBack = await heldBackOf(a);
        return { items: [{ askId: a.id as string, audience: heldBack === null ? 'owner' : 'coordinator', heldBack, need: 'decide' as const, decision: 'spec-gap', headline: t.headline, conclusion: null, options: t.options, lines: t.lines }] };
      }
      if (!taskId) return { items: [] };
      const { task, ask } = await storage.transaction(async (tx) => ({ task: await tx.get('tasks', taskId), ask: (await tx.find('asks', { where: { taskId, status: 'open' }, orderBy: [{ field: 'createdAt', dir: 'asc' }], limit: 5 })).find((x) => blocksTask(x.kind as string)) }));
      if (!task) return { items: [] };
      const a = ask ? shownAsk(askView(ask)) : null;
      const found = attentionOf(workflow, {
        id: taskId,
        status: task.state as string,
        assignees: [],
        ...(a && a.decision ? { openAsk: { decision: a.decision as string, question: a.question as string, options: a.options as string[], ...(a.recommend ? { recommended: { option: a.recommend as string } } : {}) } } : {}),
        ...(a?.conclusion ? { resultKind: (a.conclusion as { resultKind: ResultKind }).resultKind } : {}),
        since: String((a ?? task).createdAt ?? task.updatedAt ?? ''),
      });
      const heldBack = a ? await heldBackOf(a) : null;
      return { items: found.map((i) => { const t = attentionText(i); return { askId: a ? (a.id as string) : null, audience: heldBack === null ? i.audience : 'coordinator', heldBack, need: i.need, decision: i.decision?.id ?? null, headline: t.headline, conclusion: t.conclusion, options: t.options, lines: t.lines }; }) };
    },

    async waits({ taskId, open, dueBy, limit }) {
      const where: Record<string, unknown> = {};
      if (taskId) where.taskId = taskId;
      if (open || dueBy) where.resolvedAt = { isNull: true };
      if (dueBy) where.until = { lte: dueBy };
      return (await storage.transaction((tx) => tx.find('waits', { where: Object.keys(where).length ? where : undefined, orderBy: [{ field: 'until' }], limit }))) as never;
    },

    async readyQueue({ limit }) {
      return await storage.transaction(async (tx) => {
        // Every ready task is read and filtered first; the limit cuts only the answer (oldest first), never the tasks looked at.
        const rows = await tx.find('tasks', { where: { state: 'ready' }, limit: 1000000 });
        const projectAssignees = new Map<string, readonly string[] | null>();
        const served: Rec[] = [];
        for (const r of rows) if (servedByDispatcher(await assigneesOfRow(tx, r, projectAssignees))) served.push(r);
        // The entry into ready of each served task, from the one source (`transitions`) by a fixed number of queries whatever the number of tasks: every transition INTO ready from another state
        // (`from` is null or not `ready`: a write that leaves the task ready has `from = ready` and never matches), the ids in chunks, the newest per task kept here.
        const entered = new Map<string, string>();
        const ids = served.map((r) => r.id as string);
        const chunk = Math.max(1, opts.readyQueueChunk ?? 5000);
        for (let k = 0; k < ids.length; k += chunk) {
          const taskId = { in: ids.slice(k, k + chunk) };
          for (const from of [{ isNull: true }, ...notEqualConds('ready')]) {
            for (const t of await tx.find('transitions', { where: { taskId, to: 'ready', from }, orderBy: [{ field: 'at', dir: 'asc' }], limit: 1000000 })) entered.set(t.taskId as string, [entered.get(t.taskId as string) ?? '', String(t.at)].sort()[1] as string);
          }
        }
        const out = served.map((r) => ({ taskId: r.id as string, since: entered.get(r.id as string) ?? String(r.updatedAt) }));
        return out.sort((a, b) => a.since.localeCompare(b.since) || a.taskId.localeCompare(b.taskId)).slice(0, limit);
      }) as never;
    },

    async writtenSince({ askId, seenAt }) {
      if (!briefsOn) return [];
      return await storage.transaction(async (tx) => { const ask = await tx.get('asks', askId); return ask ? briefs.sinceOf(tx, askView(ask) as unknown as AskView, seenAt) : []; });
    },

    async asks({ taskId, status, limit, includeNotices, audience }) {
      const where: Record<string, unknown> = {};
      if (taskId) where.taskId = taskId;
      if (status) where.status = status;
      // A notice is not a question: every reader of the open questions gets none unless it asks for them (one place, not one filter per reader).
      if (!includeNotices) where.kind = { in: QUESTION_ASK_KINDS };
      return (await storage.transaction(async (tx) => {
        const mineOnly = audience === 'owner';
        const rows = (await tx.find('asks', { where: Object.keys(where).length ? where : undefined, orderBy: [{ field: 'createdAt' }], limit: mineOnly ? 5000 : limit })).map(askView);
        // With the setting off a stored sentence is not shown: nobody keeps it up to date.
        if (!mineOnly) return rows.map(shownAsk);
        const out: Rec[] = [];
        for (const a of rows) {
          const s = a.status === 'open' ? await standingFor(tx, a) : null;
          if (s !== null && s.gaps.length > 0) continue;
          out.push({ ...shownAsk(a), rereadSince: s?.rereadSince ?? null });
          if (out.length >= limit) break;
        }
        return out;
      })) as never;
    },

    async inbox({ status, statuses, limit }) {
      const where = statuses ? { status: { in: statuses } } : status ? { status } : undefined;
      return (await storage.transaction((tx) => tx.find('inbox', { where, orderBy: [{ field: 'at' }], limit }))) as never;
    },

    async recentExchanges({ by, channel, limit }) {
      // The newest `limit` answered entries of the author on the channel, read newest first and turned oldest first.
      // The author is stored as the principal of the caller, so a person's name (`user`) stands for every author of the human class.
      const status = { in: ['created', 'routed', 'dropped'] };
      const rows = actorClass(by) === 'user'
        ? (await storage.transaction((tx) => tx.find('inbox', { where: { channel, status }, orderBy: [{ field: 'at', dir: 'desc' }], limit: 1000 }))).filter((r) => actorClass(String(r.by)) === 'user').slice(0, limit)
        : await storage.transaction((tx) => tx.find('inbox', { where: { by, channel, status }, orderBy: [{ field: 'at', dir: 'desc' }], limit }));
      return rows
        .reverse()
        .map((r) => ({ at: r.at as string, entryId: r.id as string, text: r.text as string, outcome: { status: r.status as 'created' | 'routed' | 'dropped', taskId: (r.taskId as string | null) ?? null, reason: (r.reason as string | null) ?? null }, assistant: (r.reply as string | null) ?? null })) as never;
    },

    async threadPage({ taskId, beforeSeq, limit }) {
      const page = await storage.transaction((tx) => threadPage(tx, { taskId, beforeSeq, limit }, readable));
      return { ...page, rows: page.rows.map(external) } as never;
    },

    async thread({ taskId, afterSeq, limit, order }) {
      // A row of a newer version is left out before the limit counts: a walk that gets less than `limit` entries is at the end, and never stands still before such rows.
      return (await storage.transaction((tx) => threadWalk(tx, { taskId, afterSeq, limit, order }, readable))).map(external) as never;
    },

    async ownerComments({ afterSeq, limit }) {
      return storage.transaction(async (tx) => {
        const rows = await tx.find('thread', { where: { seq: { gt: afterSeq }, by: 'user', kind: 'comment' }, orderBy: [{ field: 'seq' }], limit });
        const out = [];
        for (const r of rows) out.push({ ...external(r), taskId: r.taskId, settled: (await judgmentMark(tx, `thread:${r.seq}`)).state !== 'open' });
        const [last] = await tx.find('thread', { orderBy: [{ field: 'seq', dir: 'desc' }], limit: 1 });
        return { rows: out, lastSeq: (last?.seq as number | undefined) ?? 0, lastAt: (last?.at as string | undefined) ?? stamp(mkEnv(tx)) };
      }) as never;
    },

    async threadSince({ since, afterSeq, limit }) {
      const where: Record<string, unknown> = { at: { gte: since } };
      if (afterSeq !== undefined) where.seq = { gt: afterSeq };
      return (await storage.transaction((tx) => tx.find('thread', { where, orderBy: [{ field: 'seq' }], limit }))) as never;
    },

    async unitOwners({ taskId }) {
      const rows = await storage.transaction((tx) => tx.find('artifacts', { where: { kind: 'change' } }));
      const owners: Array<{ unitKey: string; taskId: string; vcs: string | null; type: string | null; ref: string | null; machine: string | null; project: string | null }> = [];
      for (const [unitKey, owner] of ownedUnitMap(rows)) {
        if (taskId !== undefined && owner !== taskId) continue;
        const m = (latestOfUnit(rows, unitKey)?.meta ?? {}) as Record<string, unknown>;
        const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
        owners.push({ unitKey, taskId: owner, vcs: text(m.vcs), type: text(m.unitType), ref: text(m.ref), machine: text(m.machine), project: text(m.project) });
      }
      return { owners };
    },

    async changeAuthorship({ sinceHours }) {
      const sinceMs = clock.now().getTime() - sinceHours * 3_600_000;
      const since = new Date(sinceMs).toISOString();
      return storage.transaction(async (tx) => {
        const would = (await tx.find('events', { where: { type: 'change.would-refuse', at: { gte: since } } })) as unknown as Array<{ payload: Rec }>;
        const byReason: Record<string, number> = {};
        for (const e of would) byReason[String(e.payload.reason)] = (byReason[String(e.payload.reason)] ?? 0) + 1;
        const rows = await tx.find('artifacts', { where: { kind: 'change', registeredAt: { gte: since } } });
        const registrations = rows.filter((r) => (r.meta as Rec).vcs === 'p4' && (r.meta as Rec).via === undefined).length;
        return { mode: authorshipMode, since, registrations, wouldRefuse: would.length, byReason, readyToSwitch: authorshipMode === 'warn' && registrations > 0 && would.length === 0 };
      });
    },

    async artifactsList({ taskId, projectId, kind, since, limit }) {
      const where: Record<string, unknown> = {};
      if (taskId) where.taskId = taskId;
      if (projectId) where.projectId = projectId;
      if (kind) where.kind = kind;
      if (since) where.registeredAt = { gte: since };
      return (await storage.transaction((tx) => tx.find('artifacts', { where: Object.keys(where).length ? where : undefined, orderBy: [{ field: 'registeredAt' }], limit }))).filter(shownArtifact).map(artifactView) as never;
    },

    async submitRequests({ limit }) {
      if (unreadable) return [];
      return (submitRowsOf(await storage.transaction((tx) => tx.find('artifacts', { where: { kind: 'change' } })))).slice(0, limit) as never;
    },

    /**
     * One answer of an item. The look at the command id, the judgment and the write are one transaction, so no other request comes between them (#2308). An open item is judged by its rules. A closed
     * item is never answered again: only the request that closed it, sent again (its command id, its caller, its answer), gets the result of the first sending; every other request is told
     * `not-open` with what stands. A command id that was used for something else answers no open item.
     */
    async answerTodo(req) {
      type Row = { result: Rec } | null;
      type No = { ok: false; reason: string; state: TaskView['state'] | null; rev: number | null; stands?: AnswerStands };
      const rej = (reason: string, state: TaskView['state'] | null = null, rev: number | null = null): No => ({ ok: false, reason, state, rev });
      const closed = (stands: AnswerStands): No => ({ ...rej('not-open'), stands });
      /** The answer of this command: what is remembered under its id holds the fields of the inner step too, which the caller does not get. */
      const answerOf = (r: Rec): Rec => Object.fromEntries(['ok', 'itemId', 'taskId', 'state', 'outcome', 'choice', 'since'].filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
      /** Keeps the whole answer with the result that the inner step remembered, so that a request sent again gets it unchanged. */
      const keep = async (tx: Tx, commandId: string, inner: object, answer: Rec): Promise<Rec> => {
        await tx.update('commands', commandId, { result: { ...inner, ...answer }, by: req.actor, request: req.commandId });
        return answer;
      };
      /** The first answer, when `row` is of this item. A row written before #2308 has no item: it holds the inner result, and the item gives the rest. */
      const first = (row: Row, mine: boolean, fromItem: Rec): Rec | null => {
        const r = row?.result;
        if (!r || r.ok !== true) return null;
        if (r.itemId !== undefined) return r.itemId === req.itemId ? answerOf(r) : null;
        return mine ? { ok: true, itemId: req.itemId, taskId: r.taskId ?? null, state: r.state ?? null, outcome: r.outcome ?? 'answered', ...fromItem } : null;
      };
      let refusedStep: { commandId: string; taskId: string } | null = null; // a refusal of the state machine is traced, after the transaction

      const answerDecision = async (tx: Tx, id: string): Promise<Rec> => {
        // A decision (`decision:<id>`) is judged as in `decideDecision` (decision-requests.md 3, D2), with the caller this call already carries. A choice, the recommendation or the owner's words alone
        // answer it: words alone are the answer, exactly as typed; words with a choice are its note.
        if (req.ack === true || req.values !== undefined) return rej('answer-shape');
        if (!isDecisionOwner(req.actor)) return rej('not-owner');
        const prev = (await replayedBeforeJudging(tx, req.commandId)) as Rec | undefined;
        const row = await tx.get('artifacts', id);
        if (!row || row.kind !== 'decision') return rej('unknown');
        const parsed = DecisionMeta.safeParse(row.meta);
        if (!parsed.success) return rej('unreadable');
        const stored = parsed.data;
        const picked = { ...(req.choice !== undefined ? { choice: req.choice } : {}), ...(req.acceptRecommended === true ? { acceptRecommended: true } : {}) };
        const words = req.text === undefined ? {} : Object.keys(picked).length > 0 ? { note: req.text } : { answer: req.text };
        const reply = readDecisionReply(stored, { ...picked, ...words });
        const choiceOf = (chosen: string | null): Rec => (chosen !== null ? { choice: chosen } : {});
        if (stored.state !== 'open') {
          const same = reply.ok && stored.state === 'decided' && stored.decidedBy === req.actor && reply.fields.chosen === stored.chosen && reply.fields.note === stored.note && reply.fields.answer === stored.answer;
          const again = same ? first(prev ? { result: prev } : null, prev?.id === id, { taskId: row.taskId ?? null, ...choiceOf(stored.chosen) }) : null;
          const text = stored.answer ?? stored.note;
          return again ?? closed(stored.state === 'decided' ? { status: 'answered', answer: { ...choiceOf(stored.chosen), ...(text !== null ? { text } : {}) }, by: stored.decidedBy ?? null } : { status: 'cancelled', answer: null, by: null });
        }
        if (prev) return rej('command-id-used');
        if (!reply.ok) return rej(reply.reason);
        const r = await writeDecision(tx, { id, row, stored, fields: reply.fields, caller: req.actor, commandId: req.commandId });
        return keep(tx, req.commandId, r, { ok: true, itemId: req.itemId, taskId: (row.taskId as string | undefined) ?? null, state: null, outcome: 'answered', ...choiceOf(r.chosen) });
      };

      const answerAsk = async (tx: Tx, id: string): Promise<Rec> => {
        // One answer is an acknowledgement, a choice (or the recommendation, or values) and the owner's words may come with it; words alone answer a question that has no options.
        const ack = req.ack === true;
        const picks = [req.choice !== undefined, req.values !== undefined, req.acceptRecommended === true].filter(Boolean).length;
        const said = typeof req.text === 'string' && req.text.trim() !== '' ? req.text.trim() : null;
        if (!ack && (picks > 1 || (picks === 0 && req.text === undefined) || (req.values !== undefined && req.text !== undefined))) return rej('answer-shape');
        if (!ack && picks === 0 && said === null) return rej('answer-empty');
        // The words, and the option they came with, are part of the command's identity: the same command id with other words is another command, so it is never told that its words were stored.
        const commandId = [req.commandId, ...(ack || req.text === undefined ? [] : [createHash('sha256').update(JSON.stringify([req.choice ?? null, req.acceptRecommended === true, req.text])).digest('hex').slice(0, 16)])].join(':');
        const prev = (await replayedBeforeJudging(tx, commandId)) as Rec | undefined;
        const ask = await tx.get('asks', id);
        if (!ask) return rej('no-such-item');
        if (ack && ask.kind !== 'notice') return rej('not-a-notice');
        const gap = ask.kind === 'spec_gap';
        const recommend = req.acceptRecommended === true && !gap ? shownAsk(ask).recommend : null;
        const words = said !== null ? { text: said } : {};
        /** The answer as the question stores it; null: this request can be no answer of it. */
        const answer: Rec | null = ack
          ? { acked: true }
          : gap
            ? said !== null && picks > 0 ? null : req.values !== undefined ? { values: req.values } : req.acceptRecommended === true ? { choice: 'accept-recommended' } : req.choice !== undefined ? { choice: req.choice } : { text: req.text }
            : req.values !== undefined ? null : req.acceptRecommended === true ? (typeof recommend === 'string' && recommend !== '' ? { choice: recommend, ...words } : null) : req.choice !== undefined ? { choice: req.choice, ...words } : { text: req.text };
        const choiceOf = (a: Rec | null): Rec => (typeof a?.choice === 'string' && !gap ? { choice: a.choice } : {});
        if (ask.status !== 'open') {
          const stored = (ask.answer as Rec | null) ?? null;
          const same = ask.status === 'answered' && ask.answeredBy === req.actor && answer !== null && sameAnswer(stored, answer);
          const mine = ask.taskId !== null && ask.taskId !== undefined ? prev?.taskId === ask.taskId : prev?.ownerId !== undefined && prev.ownerId === ask.ownerId;
          const again = same ? first(prev ? { result: prev } : null, mine, choiceOf(stored)) : null;
          return again ?? closed({ status: ask.status === 'answered' ? 'answered' : 'cancelled', answer: ask.status === 'answered' ? stored : null, by: (ask.answeredBy as string | null) ?? null });
        }
        // AI4: the owner and a coordinator may answer any item; another caller only an item that is addressed to it.
        const me = actorOfCaller(req.actor);
        if (req.actor.startsWith('declared:')) return rej('principal-not-proven');
        if (!isOwnerActor(req.actor) && !(me !== null && typeof ask.assignee === 'string' && actorMatches(ask.assignee, me))) return rej('not-your-item');
        if (prev) return rej('command-id-used');
        const env = mkEnv(tx);
        if (ack) {
          // T5 / N2: only a `notice` is closed by a mere acknowledgement; every other question refuses it.
          const at = stamp(env);
          await tx.update('asks', id, { status: 'answered', answeredAt: at, answer, answeredBy: req.actor });
          await tx.append('events', { v: ROW_V, type: 'notice.acked', taskId: String(ask.taskId ?? ask.ownerId), actor: req.actor, payload: { askId: id }, at });
          const result = { ok: true, itemId: req.itemId, taskId: (ask.taskId as string | null) ?? null, state: null, outcome: 'acked' };
          await remember(tx, commandId, result, at, req.actor);
          return result;
        }
        if (ask.kind === 'notice') return rej('use-ack'); // a notice is closed by an ack only, never by a choice (it must not reach the task's answer transition)
        // The answer counts whatever was said since the sentence was written; what the owner did not see comes back with it (question-brief.md).
        const since = !briefsOn ? [] : await briefs.sinceOf(tx, askView(ask) as unknown as AskView, req.seenAt ?? null);
        const unseen = since.length > 0 ? { since } : {};
        if (gap) {
          // The words of an owner are never dropped: a specification question takes values, a choice or words alone, not a choice with words (nowhere to keep them).
          if (answer === null) return rej('answer-shape');
          const r = await elicit.answer(tx, env, { askId: id, answer, actor: req.actor });
          if (!r.ok) return rej(r.reason);
          await remember(tx, commandId, r, stamp(env));
          return keep(tx, commandId, r, { ok: true, itemId: req.itemId, taskId: null, state: null, outcome: r.outcome, ...unseen });
        }
        if (ask.taskId === null || ask.taskId === undefined) return rej('item-not-answerable');
        if (req.values !== undefined) return rej('answer-shape');
        if (answer === null) return rej('no-recommendation');
        if (req.choice !== undefined) {
          // A review also takes `continue` (accept the result and go on with the owner's words), also on a question opened before that option existed.
          const options = (ask.options as string[] | undefined) ?? [];
          const extra = ask.decision === 'accept-result' && req.choice === 'continue';
          if (options.length > 0 && !options.includes(req.choice) && !extra) return rej('invalid-choice');
        }
        const task = await tx.get('tasks', ask.taskId as string);
        if (!task) return rej('no-such-task');
        refusedStep = { commandId, taskId: ask.taskId as string };
        const r = await transitionCore({ commandId, taskId: ask.taskId as string, event: 'answer', rev: task.rev as number, actor: req.actor, evidence: { askId: id, answer, answeredBy: req.actor } }, true, tx);
        if (!r.ok) return rej(r.reason, r.state, r.rev);
        refusedStep = null;
        return keep(tx, commandId, r, { ok: true, itemId: req.itemId, taskId: r.taskId, state: r.state, outcome: 'answered', ...choiceOf(answer), ...unseen });
      };

      const decisionId = decisionIdOfItem(req.itemId);
      const askId = askIdOfItem(req.itemId);
      if (decisionId === null && askId === null) return rej('item-not-answerable') as never;
      let out: Rec;
      try {
        out = await storage.transaction((tx) => (decisionId !== null ? answerDecision(tx, decisionId) : answerAsk(tx, askId as string)));
      } catch (e) {
        if (e instanceof RequestRefused) out = rej(e.reason);
        else if (e instanceof InvariantError) out = rej(`invariant:${e.ids.join(',')}`);
        else if (e instanceof RevConflict) out = rej('rev-mismatch');
        else throw e;
      }
      const step = refusedStep as { commandId: string; taskId: string } | null;
      if (step !== null && out.ok !== true) await reject(req.actor, step.taskId, step.commandId, out.reason as string, (out.state ?? null) as TaskView['state'] | null, (out.rev ?? null) as number | null, 'answer');
      return out as never;
    },

    async openNotice(req) {
      const rej = (reason: string) => ({ ok: false as const, reason, state: null, rev: null });
      if (req.actor.startsWith('declared:') || (!isOwnerActor(req.actor) && req.actor !== 'dispatcher')) return rej('not-allowed') as never;
      const flaw = req.assignee === undefined ? null : askActionFlaw({ assignee: req.assignee }, true);
      if (flaw) return rej(flaw) as never;
      const run = async (): Promise<unknown> =>
        storage.transaction(async (tx) => {
          const prev = await judgedThenReplayed(tx, req.commandId, NO_CALLER_RULE);
          if (prev) return prev;
          const task = await tx.get('tasks', req.taskId);
          if (!task) return rej('no-such-task');
          // N1: a key is spent once any question of the task carries it, whatever its status.
          const held = (await tx.find('asks', { where: { taskId: req.taskId, noticeKey: req.key }, limit: 1 }))[0];
          const env = mkEnv(tx);
          if (held) {
            const result = { ok: true as const, askId: held.id as string, outcome: 'exists' as const };
            await remember(tx, req.commandId, result, stamp(env));
            return result;
          }
          if (task.state === 'done') return rej('task-done');
          const id = env.ids();
          await tx.insert('asks', { id, taskId: req.taskId, kind: 'notice', decision: null, subject: `notice:${req.key}`, noticeKey: req.key, question: req.text, options: ['seen'], recommend: null, reversible: true, status: 'open', createdAt: stamp(env), answeredAt: null, answer: null, answeredBy: null, fromWait: null, ...(req.assignee !== undefined ? { assignee: req.assignee } : {}) });
          await tx.append('events', { v: ROW_V, type: 'notice.opened', taskId: req.taskId, actor: req.actor, payload: { askId: id, noticeKey: req.key }, at: stamp(env) });
          const result = { ok: true as const, askId: id, outcome: 'opened' as const };
          await remember(tx, req.commandId, result, stamp(env));
          return result;
        });
      try {
        return (await run()) as never;
      } catch (e) {
        // Two callers with the same key and different command ids: the unique index on (taskId, noticeKey) refused the second insert and rolled it back. It answers as a repeat.
        if (!(e instanceof ConflictError)) throw e;
        const winner = (await storage.transaction((tx) => tx.find('asks', { where: { taskId: req.taskId, noticeKey: req.key }, limit: 1 })))[0];
        if (!winner) throw e;
        return { ok: true, askId: winner.id as string, outcome: 'exists' } as never;
      }
    },

    async briefQuestion(req) {
      return (await storage.transaction(async (tx) => {
        const prev = await judgedThenReplayed(tx, req.commandId, () => (isOwnerActor(req.actor) ? null : { ok: false, reason: 'not-owner', detail: [] }));
        if (prev) return prev;
        const at = stamp(mkEnv(tx));
        const out = await briefs.write(tx, { askId: req.askId, brief: req.brief, by: req.actor, at });
        if (out.ok) await remember(tx, req.commandId, out, at);
        return out;
      })) as never;
    },

    async assignTodo(req) {
      const rej = (reason: string) => ({ ok: false as const, reason, state: null, rev: null });
      const id = askIdOfItem(req.itemId);
      if (id === null) return rej('item-not-assignable') as never;
      const flaw = askActionFlaw({ assignee: req.to }, true);
      if (flaw) return rej(flaw) as never;
      return (await storage.transaction(async (tx) => {
        const prev = await replayedBeforeJudging(tx, req.commandId);
        if (prev) return prev;
        const ask = await tx.get('asks', id);
        if (!ask) return rej('no-such-item');
        if (ask.status !== 'open') return rej('not-open');
        const me = actorOfCaller(req.actor);
        if (req.actor.startsWith('declared:')) return rej('principal-not-proven');
        const current = typeof ask.assignee === 'string' ? ask.assignee : null;
        if (!isOwnerActor(req.actor) && !(me !== null && current !== null && actorMatches(current, me))) return rej('not-your-item');
        const env = mkEnv(tx);
        await tx.update('asks', id, { assignee: req.to });
        await tx.append('events', { v: ROW_V, type: 'todo.reassigned', taskId: String(ask.taskId ?? ask.ownerId), actor: req.actor, payload: { askId: id, from: current, to: req.to, why: 'assign' }, at: stamp(env) });
        const result = { ok: true as const, itemId: req.itemId, assignee: req.to };
        await remember(tx, req.commandId, result, stamp(env), req.actor);
        return result;
      })) as never;
    },

    async dueActions() {
      const now = clock.now().getTime();
      const at = iso(new Date(now));
      const out = { overdue: 0, escalated: 0, answered: 0, cancelled: 0, failed: 0, stuck: 0 };
      // One read of the open questions that are due (the oldest due first, so a long backlog cannot hide one); each is then handled in its own transaction so one failure never stops the rest.
      const due = (await storage.transaction((tx) => tx.find('asks', { where: { status: 'open', dueAt: { lte: at } }, orderBy: [{ field: 'dueAt' }], limit: 1000 }))).filter((a) => a.onDue);
      for (const row of due) {
        out.overdue += 1;
        try {
          const outcome = await storage.transaction(async (tx): Promise<'escalated' | 'answered' | 'cancelled' | 'none' | { retry: string; rev: number }> => {
            const ask = await tx.get('asks', row.id as string);
            if (!ask || ask.status !== 'open') return 'none';
            const task = ask.taskId ? await tx.get('tasks', ask.taskId as string) : null;
            const project = task?.project ? await tx.get('projects', task.project as string) : null;
            const chain = (((project?.settings ?? {}) as { actors?: { escalation?: unknown } }).actors?.escalation ?? []) as string[];
            const act = dueActionOf({ assignee: (ask.assignee as string | null) ?? null, createdAt: ask.createdAt as string, dueAt: ask.dueAt as string, onDue: ask.onDue as 'escalate' | 'default' | 'cancel', defaultOption: (ask.defaultOption as string | null) ?? null, reversible: ask.reversible === true, kind: ask.kind as string, decision: (ask.decision as string | null) ?? null, subject: ask.subject as string, options: (ask.options as string[] | undefined) ?? [] }, Array.isArray(chain) ? chain : [], now);
            // The events of a milestone question carry the key the elicitation events use (`milestone:<id>`), not the bare id.
            const key = ask.taskId ? String(ask.taskId) : `milestone:${String(ask.ownerId)}`;
            if (act.do === 'escalate') {
              await tx.update('asks', ask.id as string, { assignee: act.to, dueAt: act.dueAt });
              await tx.append('events', { v: ROW_V, type: 'todo.reassigned', taskId: key, actor: 'dispatcher', payload: { askId: ask.id, from: ask.assignee ?? null, to: act.to, why: 'due' }, at });
              return 'escalated';
            }
            if (act.do === 'cancel') {
              // A question that holds a task is withdrawn by the paths that also move the task; only one that holds nothing is cancelled here.
              if (ask.kind !== 'spec_gap' && ask.ownerKind !== 'milestone') return 'none';
              await tx.update('asks', ask.id as string, { status: 'cancelled', answeredAt: at, answeredBy: 'dispatcher' });
              await tx.append('events', { v: ROW_V, type: 'todo.cancelled', taskId: key, actor: 'dispatcher', payload: { askId: ask.id, why: 'due' }, at });
              return 'cancelled';
            }
            if (act.do === 'default') return task ? { retry: act.option, rev: task.rev as number } : 'none';
            return 'none';
          });
          if (outcome === 'escalated') out.escalated += 1;
          else if (outcome === 'cancelled') out.cancelled += 1;
          else if (typeof outcome === 'object') {
            // The default answer goes through the one `answer` transition, so every guard of V14 holds; the dispatcher is allowed it for this case alone (decide.ts).
            const r = await transitionCore({ commandId: `due:${String(row.id)}:default`, taskId: row.taskId as string, event: 'answer', rev: outcome.rev, actor: 'dispatcher', evidence: { askId: row.id, answer: { choice: outcome.retry, byDefault: true }, answeredBy: 'dispatcher' } }, true);
            if (r.ok) out.answered += 1;
            // The owner answered in between (or the task moved on): the question is not open any more, which is the right end, not a failure.
            else if (['no-open-ask', 'ask-mismatch', 'rev-mismatch', 'not-running'].includes(r.reason) && (await storage.transaction((tx) => tx.get('asks', row.id as string)))?.status !== 'open') out.overdue -= 1;
            else out.failed += 1;
          }
        } catch {
          out.failed += 1;
        }
      }
      // A due question that nothing was done for (no action possible: an irreversible default, an escalation without a chain, a cancel of a task question) or that failed stays open and overdue: say so.
      out.stuck = out.overdue - out.escalated - out.answered - out.cancelled;
      return out;
    },

    async commandStored({ commandId }, ctx) {
      const caller = ctx ? principalString(ctx.principal) : 'user';
      if (!isOwnerActor(caller)) throw new ContractError('ledger.commandStored: only the owner and a coordinator ask for their own commands');
      return storage.transaction(async (tx) => {
        const row = (await tx.find('commands', { where: { request: commandId }, limit: 1 }))[0] ?? (await tx.get('commands', commandId));
        if (!row) return { stored: false };
        return { stored: row.by === caller && (row.result as { ok?: unknown } | null)?.ok === true ? true : null };
      });
    },

    async todo({ actor: asked, taskId, kinds, limit }, ctx) {
      // `me` is the caller as an actor; a caller that stands for no actor has no items.
      const actor = asked === 'me' ? actorOfCaller(ctx ? principalString(ctx.principal) : 'user', { declared: true }) : asked;
      if (actor === null) return [];
      // `all` is every actor's items: a read for the owner and a coordinator only.
      if (actor === ALL_ACTORS && !(ctx && (ctx.principal.kind === 'system' || isOwnerActor(principalString(ctx.principal))))) throw new ContractError('ledger.todo: the actor all is for the owner and a coordinator');
      // Everything is read in one transaction, then `todoOf` (contracts) derives the items. Only the tasks and milestones the items refer to are read.
      const data = await storage.transaction(async (tx) => {
        const asks = (await tx.find('asks', { where: { status: 'open' }, orderBy: [{ field: 'createdAt' }], limit: 1000 })).map(askView);
        const submits = unreadable ? [] : submitRowsOf(await tx.find('artifacts', { where: { kind: 'change' } }));
        // W1: the tasks that wait for work by someone who is not KimBiseo (the assignees of the task, else of its project, else the default).
        const workRows = await tx.find('tasks', { where: { state: { in: ['ready', 'running'] } }, limit: 100000 });
        const projectAssignees = new Map<string, readonly string[] | null>();
        const works: Array<{ taskId: string; state: 'ready' | 'running'; assignees: readonly string[]; since: string }> = [];
        for (const r of workRows) {
          const set = await assigneesOfRow(tx, r, projectAssignees);
          if (servedByDispatcher(set)) continue;
          works.push({ taskId: r.id as string, state: r.state as 'ready' | 'running', assignees: set, since: String(r.updatedAt) });
        }
        // The `open` requests for a roadmap write: one item each, for the owners (write-requests.md 4).
        const requests = [];
        for (const r of await tx.find('artifacts', { where: { kind: 'request' }, limit: 100000 })) {
          const parsed = RequestMeta.safeParse(r.meta);
          if (!parsed.success || parsed.data.state !== 'open') continue;
          const { op, args, by } = parsed.data;
          let title: unknown;
          if (op === 'milestone.add') title = args.title;
          else if (op === 'milestone.set') title = args.set.title || ((await tx.get('milestones', args.id))?.goal as Rec | undefined)?.title;
          const targetTitle = typeof title === 'string' ? title.trim() : '';
          requests.push({ id: r.id as string, taskId: r.taskId as string, op, by, target: args.id, since: String(r.registeredAt), ...(targetTitle ? { targetTitle } : {}) });
        }
        // The `open` decisions for the owner: one `decide` item each (decision-requests.md 2). A damaged row gives no item.
        const decisions = (await tx.find('artifacts', { where: { kind: 'decision' }, limit: 100000 })).flatMap((r) => {
          const m = DecisionMeta.safeParse(r.meta);
          return m.success && m.data.state === 'open' ? [{ id: r.id as string, taskId: r.taskId as string, by: m.data.by, question: m.data.question, options: m.data.options.map((o) => ({ id: o.id, label: o.label })), recommend: m.data.recommend, reversible: m.data.reversible, since: String(r.registeredAt) }] : [];
        });
        const feedbacks = await feedbackTodo(tx);
        const ownTasks = new Set<string>();
        for (const f of feedbacks) ownTasks.add(f.taskId);
        for (const w of works) ownTasks.add(w.taskId);
        for (const r of requests) ownTasks.add(r.taskId);
        for (const d of decisions) ownTasks.add(d.taskId);
        for (const a of asks) if (a.taskId) ownTasks.add(a.taskId as string);
        for (const s of submits) ownTasks.add(String(s.taskId));
        const milestoneIds = [...new Set(asks.filter((a) => a.ownerKind === 'milestone' && a.ownerId).map((a) => a.ownerId as string))];
        const tasks = new Map<string, { id: string; title: string; priority: number; milestone: string | null; project: string | null }>();
        const keep = (r: Rec): void => void tasks.set(r.id as string, { id: r.id as string, title: r.title as string, priority: r.priority as number, milestone: (r.milestone as string | null) ?? null, project: (r.project as string | null) ?? null });
        for (const id of ownTasks) {
          const r = await tx.get('tasks', id);
          if (r) keep(r);
        }
        const milestones: Array<{ id: string; goal: Record<string, unknown>; projectId: string | null }> = [];
        for (const id of milestoneIds) {
          const m = await tx.get('milestones', id);
          if (m) milestones.push({ id, goal: (m.goal as Record<string, unknown>) ?? {}, projectId: (m.projectId as string | null) ?? null });
          for (const r of await tx.find('tasks', { where: { milestone: id } })) keep(r);
        }
        // `settings.actors` of the projects the items belong to (only those: one read per project).
        const projectSettings: Record<string, ActorSettings> = {};
        for (const id of new Set([...tasks.values()].map((t) => t.project).concat(milestones.map((m) => m.projectId)))) {
          if (id === null) continue;
          const parsed = ActorSettingsInput.safeParse(((await tx.get('projects', id))?.settings as Rec | undefined)?.actors ?? {});
          if (parsed.success) projectSettings[id] = parsed.data;
        }
        const standings: Record<string, BriefStanding> = {};
        for (const a of asks) {
          const standing = await standingFor(tx, a);
          if (standing) standings[a.id as string] = standing;
        }
        return { standings, asks, submits, works, requests, decisions, feedbacks, tasks: [...tasks.values()], milestones, projectSettings };
      });
      const items = todoOf({
        actor,
        tasks: data.tasks,
        milestones: data.milestones,
        projectSettings: data.projectSettings,
        asks: data.asks as never,
        standings: data.standings,
        works: data.works,
        requests: data.requests,
        decisions: data.decisions,
        feedbacks: data.feedbacks,
        submits: data.submits.map((s) => ({ ref: String(s.ref), taskId: String(s.taskId), description: String(s.description), registeredAt: String(s.registeredAt) })),
      });
      return items.filter((i) => (taskId === undefined || i.taskId === taskId) && (kinds === undefined || kinds.includes(i.kind))).slice(0, limit) as never;
    },

    async artifactsGet({ id }) {
      const row = await storage.transaction((tx) => tx.get('artifacts', id));
      return (row && shownArtifact(row) ? artifactView(row) : null) as never;
    },

    async projects({ id }) {
      if (id) {
        const row = await storage.transaction((tx) => tx.get('projects', id));
        return (row ? [row] : []) as never;
      }
      return (await storage.transaction((tx) => tx.find('projects', { orderBy: [{ field: 'id' }] }))) as never;
    },

    async milestones({ projectId, summary }) {
      return (await storage.transaction((tx) => tx.find('milestones', { ...(projectId !== undefined ? { where: { projectId } } : {}), orderBy: [{ field: 'projectId' }, { field: 'order' }], limit: 100000 }))).map(milestoneView).map((m) => (summary ? { ...m, spec: null, pin: null, goal: { title: ((m.goal ?? {}) as { title?: unknown }).title ?? null } } : m)) as never;
    },

    async counts({ states }) {
      const tasks = await storage.transaction((tx) => tx.find('tasks', { ...(states ? { where: { state: { in: states } } } : {}), limit: 1000000 }));
      const seen = new Map<string, { project: string | null; state: string; n: number }>();
      for (const t of tasks) {
        const project = (t.project as string | null | undefined) ?? null;
        const key = `${project ?? ''}\u0000${t.state as string}`;
        const row = seen.get(key);
        if (row) row.n += 1;
        else seen.set(key, { project, state: t.state as string, n: 1 });
      }
      return { rows: [...seen.values()].sort((a, b) => (a.project ?? '') < (b.project ?? '') ? -1 : (a.project ?? '') > (b.project ?? '') ? 1 : a.state < b.state ? -1 : a.state > b.state ? 1 : 0) } as never;
    },

    async markStaleSpecGaps() {
      return (await storage.transaction((tx) => elicit.markStale(tx, mkEnv(tx)))) as never;
    },

    async planQuestions() {
      return (await storage.transaction((tx) => elicit.questions(tx))) as never;
    },

    async briefsDue({ limit }) {
      return briefsOn ? await storage.transaction((tx) => briefs.due(tx, clock.now().getTime(), limit)) : [];
    },

    async ownerWords({ since, limit }) {
      const from = Date.parse(since);
      if (Number.isNaN(from)) throw new ContractError('ledger.ownerWords: since must be an ISO time');
      return await storage.transaction((tx) => briefs.said(tx, new Date(from).toISOString(), limit));
    },

    async briefReading({ askId }) {
      return (await storage.transaction((tx) => briefs.read(tx, askId))) as never;
    },

    async specDrafts({ limit }) {
      return (await storage.transaction((tx) => elicit.drafts(tx, limit))) as never;
    },

    async spec({ taskId }) {
      return storage.transaction(async (tx) => {
        const row = await tx.get('tasks', taskId);
        if (!row) return null as never;
        const task = view(row);
        const tier = await tierOfTask(tx, task);
        const effective = await effectiveOf(tx, templates, task, tier, typeof task.body.userWords === 'string' ? task.body.userWords : task.title);
        const gate = specGate(tier === 'light' ? await gateSpecOf(tx, task) : effective, tier);
        return { tier, effective, gate: { pass: gate.pass, missing: gate.missing } } as never;
      });
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },

    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };

  return { handlers: bindCaller(handlers, opts.logger) };
}

/**
 * The ledger as a module a topology can load (`package: "@kimbiseo/ledger"`).
 * `options.deterministic` ({ start, stepMs, idPrefix }) makes the clock and ids repeatable, for contract tests across transports.
 */
export const module: ModulePlugin<typeof ledgerContract> = {
  contract: ledgerContract,
  async create(ctx) {
    const o = ctx.options as { deterministic?: { start?: string; stepMs?: number; idPrefix?: string }; exhaustion?: Exhaustion; waits?: Partial<WaitPolicy>; retry?: Partial<RetryPolicy>; templates?: unknown };
    let clock: Clock = ctx.clock;
    let ids: IdFactory = newId;
    if (o.deterministic) {
      let t = Date.parse(o.deterministic.start ?? '2030-01-01T00:00:00.000Z');
      const step = o.deterministic.stepMs ?? 0;
      clock = { now: () => { const d = new Date(t); t += step; return d; } };
      let n = 0;
      // A task takes the storage counter (1, 2, ...); every other collection keeps this prefixed counter (docs/architecture/task-ids.md 1.3).
      const prefix = o.deterministic.idPrefix ?? 'task';
      ids = () => `${prefix}-${String(++n).padStart(4, '0')}`;
    }
    return createLedger({ storage: ctx.storage, clock, ids, retry: o.retry, waits: o.waits, exhaustion: o.exhaustion, templates: o.templates as never, logger: ctx.logger });
  },
};

/** The caller of a command that a connection made is its principal (caller-identity.md); only a call of the host itself (`system`) or one with no context keeps the name it gives. A handler that decides who may write reads this, so it does not depend on the order of the binding and the validation. */
function callerOf(named: string, ctx: CallContext | undefined): string {
  return ctx && ctx.principal.kind !== 'system' ? principalString(ctx.principal) : named;
}

/** May this bound principal file a request? A caller kind of `REQUEST_ACTORS.file`, with an id for every kind but the owner. */
const requestFilerOk = (caller: string): boolean => caller === 'user' || (/^[a-z]+:./.test(caller) && (REQUEST_ACTORS.file as readonly string[]).includes(caller.slice(0, caller.indexOf(':'))));

/** Request fields that name the caller. A caller that is not the host itself cannot set them: they become its principal. */
const CALLER_FIELDS = ['actor', 'by', 'answeredBy'] as const;
/** The ops whose `origin` names an import (on `create` and `importTask` the same word is the origin of the task, which is another thing). */
const ORIGIN_OPS: ReadonlySet<string> = new Set(['registerArtifact', 'putMilestone', 'putMilestones']);
const COMMAND_OPS: ReadonlySet<string> = new Set(Object.keys(ledgerContract.commands));

/**
 * Binds the caller (caller-identity.md, ID1b): for a call that a connection made, every caller field of the request is the
 * principal of that connection, and a registered artifact's `by` is set even when the request leaves it out. A different
 * name in the request is not refused (recording fails open): it is replaced and logged as `identity.claim.overridden`.
 * Calls of the host itself (`system`: the dispatcher, judgment runs, the notifier) keep the names they give.
 */
export function bindCaller<H extends Record<string, (req: never, ctx: CallContext) => Promise<unknown>>>(handlers: H, logger?: Pick<Logger, 'info'>): H {
  const out: Record<string, (req: never, ctx: CallContext) => Promise<unknown>> = {};
  for (const [op, fn] of Object.entries(handlers)) {
    out[op] = (req, ctx) => {
      // Only commands write a caller name. A query's `by` is a filter, not a claim: it is neither rewritten nor logged.
      if (!COMMAND_OPS.has(op) || !ctx || ctx.principal.kind === 'system' || req === null || typeof req !== 'object') return fn(req, ctx);
      const me = principalString(ctx.principal);
      const r = { ...(req as Rec) };
      // `origin` names an import as the cause of a write (it hides the write's event from the tracker and `export --since`, and keeps an imported mark on a milestone): only the host, a person or a coordinator may say it.
      const originOf = (t: Rec): unknown => (op === 'putMilestones' ? ((t.writes as Rec[] | undefined) ?? []).find((w) => w.origin !== undefined && w.origin !== null)?.origin : t.origin);
      if (ORIGIN_OPS.has(op) && originOf(r) !== undefined && originOf(r) !== null && ctx.principal.kind !== 'user' && ctx.principal.kind !== 'coordinator') {
        logger?.info('origin refused for the principal', { event: 'identity.origin.refused', op: 'ledger.' + op, principal: me });
        return Promise.resolve({ ok: false, reason: 'origin-not-allowed', state: null, rev: null });
      }
      const replace = (target: Rec, field: string, label: string): void => {
        if (!(field in target) || target[field] === null || target[field] === undefined) return;
        if (target[field] !== me) logger?.info('caller name replaced by the principal', { event: 'identity.claim.overridden', op: 'ledger.' + op, field: label, claimed: String(target[field]), principal: me });
        target[field] = me;
      };
      for (const field of CALLER_FIELDS) replace(r, field, field);
      if (op === 'putMilestones' && Array.isArray(r.writes)) r.writes = (r.writes as Rec[]).map((w) => { const t = { ...w }; for (const field of CALLER_FIELDS) replace(t, field, field); return t; });
      // The answer of a question names who answered in its evidence (stored as `asks.answeredBy`).
      if (r.evidence !== null && typeof r.evidence === 'object' && !Array.isArray(r.evidence)) {
        const evidence = { ...(r.evidence as Rec) };
        replace(evidence, 'answeredBy', 'evidence.answeredBy');
        r.evidence = evidence;
      }
      if (op === 'registerArtifact') r.by = me;
      return fn(r as never, ctx);
    };
  }
  return out as H;
}

/** A write of `putMilestones` that was refused: the whole batch is rolled back and the refusal is the answer. */
class MilestoneWriteRefused extends Error {
  constructor(
    readonly id: string,
    readonly reason: string,
  ) {
    super(`milestone ${id} refused: ${reason}`);
  }
}

export { OCCUPANCY_STATES, RESULT_STATES, WAIT_STATES, canOccupancyTransition, canResultTransition, canWaitTransition } from './m8-occupancy.js';
export type { OccupancyRecord, OccupancyState, ResultArrivalRecord, ResultState, WaitRecord, WaitState } from './m8-occupancy.js';
