// Decides one task transition from the table in model.ts. It reads the ledger's own rows through the
// caller's transaction and returns a plan; it writes nothing. index.ts applies the plan and checks the invariants.
// abilities (abilities.md)
import { ResultKindSchema } from '@kimbiseo/contracts';
import type { Ability, ResultKind } from '@kimbiseo/contracts';
import type { IdFactory, Rec, SpecTemplates, Tx } from '@kimbiseo/contracts';
import type { AskView, TaskState, TaskView, WaitView } from '@kimbiseo/contracts';
import { DEFAULT_OWNERS, wantsBrief, abilitiesOf, abilitiesUnion, askActionFlaw, blocksTask, defaultAnswerable, assigneesFlaw, buildConflictQuestion, effectiveExecutor, questionText, stepText, canonicalJson, conflictSetKey, disposeConflicts, oneLine, stateLabel } from '@kimbiseo/contracts';
import { TransitionEvent } from '@kimbiseo/contracts';
import type { StoredConflict } from '@kimbiseo/contracts';
import { holdOrigin } from './model.js';
import { latestOfUnit, unitOwner } from './invariants.js';
import { AskSpec, answerRefusal, CompositeOn, DEFAULT_ON_EXPIRE, ESCALATION_OPTIONS, EVENT_ACTORS, EVIDENCE, OWNER_ONLY_FOR_USER_CLASS, WAIT_ON, actorClass, isOwnerActor } from './model.js';
import type { EventName, LedgerConfig, WaitSpec } from './model.js';
import { evaluateTaskGate, pinFor } from './specs.js';

export interface Env {
  tx: Tx;
  /** The current time in epoch milliseconds, read once per transaction. */
  now: number;
  cfg: LedgerConfig;
  ids: IdFactory;
  /** The specification templates (core-schema 5.3b); the shipped ones when absent. */
  templates: SpecTemplates;
  /** Checks the brief a run gives with its question; absent when questions need none (question-brief.md). */
  briefOfRun?: (ask: Rec, brief: unknown, by: string, at: string) => Promise<{ brief: Rec } | { lacks: string[] }>;
}

export interface Reject {
  ok: false;
  reason: string;
}

export interface Plan {
  ok: true;
  /** Row number of the design (V1 ... V28). */
  rule: string;
  /** Which branch of the row ran, for the event log. */
  branch: string;
  to: TaskState;
  patch: Rec;
  /** Whether `rev` goes up. V21, V22, V24, V25 and V28 keep it. */
  bump: boolean;
  waitUpdates: Array<{ id: string; patch: Rec }>;
  newWait?: Rec;
  askUpdates: Array<{ id: string; patch: Rec }>;
  newAsk?: Rec;
  /** AI-6 N1a: a notice that the same transition opens (V6 with `noticeOnDone`). It does not block the task and the cancel of N3 leaves it alone. */
  newNotice?: Rec;
  /** `change` registrations written with the transition (V30, V31), in the same transaction. */
  newArtifacts?: Rec[];
  thread: Array<{ by: string; kind: 'comment' | 'note' | 'system'; text: string; runId?: string | null; ref?: Rec }>;
  events: Array<{ type: string; payload: Rec }>;
  extra: { waitId?: string; askId?: string; answer?: Rec; priority?: { from: number; to: number }; title?: { from: string; to: string } };
  /** Fields to add to the evidence stored with the transition (for example both artifacts of an approved review). */
  logEvidence?: Rec;
}

export type Request = { event: EventName; rev: number; actor: string; evidence: Rec };

const iso = (ms: number): string => new Date(ms).toISOString();
const reject = (reason: string): Reject => ({ ok: false, reason });
const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);

function plan(rule: string, branch: string, to: TaskState, patch: Rec, extra: Partial<Plan> = {}): Plan {
  return { ok: true, rule, branch, to, patch: { state: to, ...patch }, bump: true, waitUpdates: [], askUpdates: [], thread: [], events: [], extra: {}, ...extra };
}

// ---------------------------------------------------------------------------------------------
// Reading helpers

export async function openWaitOf(tx: Tx, taskId: string): Promise<WaitView | null> {
  const rows = await tx.find('waits', { where: { taskId, resolvedAt: { isNull: true } }, orderBy: [{ field: 'createdAt' }], limit: 5 });
  return (rows[0] as unknown as WaitView | undefined) ?? null;
}

export async function openAskOf(tx: Tx, taskId: string): Promise<AskView | null> {
  const rows = (await tx.find('asks', { where: { taskId, status: 'open' }, orderBy: [{ field: 'createdAt' }], limit: 5 })).filter((a) => blocksTask(a.kind as string));
  return (rows[0] as unknown as AskView | undefined) ?? null;
}

/** True when following `blockedBy` from any of `from` reaches `target`. */
export async function reaches(tx: Tx, from: string[], target: string): Promise<boolean> {
  const seen = new Set<string>();
  const stack = [...from];
  while (stack.length) {
    const id = stack.pop() as string;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = await tx.get('tasks', id);
    if (row) stack.push(...((row.blockedBy as string[] | undefined) ?? []));
  }
  return false;
}

/** Did the condition of a wait come true? `null` when only another module can tell. */
export async function isMet(tx: Tx, task: TaskView, wait: Pick<WaitView, 'kind' | 'on'>, nowMs: number): Promise<boolean | null> {
  switch (wait.kind) {
    case 'time':
      return nowMs >= Date.parse(String((wait.on as Rec).at));
    case 'task': {
      const mode = (wait.on as Rec).mode === 'any' ? 'any' : 'all';
      if (task.blockedBy.length === 0) return false;
      const done: boolean[] = [];
      for (const id of task.blockedBy) done.push((await tx.get('tasks', id))?.state === 'done');
      return mode === 'all' ? done.every(Boolean) : done.some(Boolean);
    }
    case 'composite': {
      const on = wait.on as { mode?: string; parts?: Array<{ kind: string; on: Rec }> };
      const parts = on.parts ?? [];
      const results: Array<boolean | null> = [];
      for (const p of parts) results.push(p.kind === 'time' || p.kind === 'task' ? await isMet(tx, task, p as never, nowMs) : null);
      if (on.mode === 'any') return results.some((r) => r === true) ? true : results.every((r) => r === false) ? false : null;
      return results.some((r) => r === false) ? false : results.every((r) => r === true) ? true : null;
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Waits and questions

type Built = { ok: true; row: Rec } | Reject;

/** Builds a wait row after checking its shape. `rev` is the task revision after the transition. */
export async function buildWait(env: Env, task: TaskView, spec: WaitSpec, rev: number): Promise<Built> {
  const { now, cfg } = env;
  if (spec.kind === 'composite') {
    const p = CompositeOn.safeParse(spec.on);
    if (!p.success) return reject('wait-on-invalid');
    for (const part of p.data.parts) if (!WAIT_ON[part.kind].safeParse(part.on).success) return reject('wait-on-invalid');
  } else if (!WAIT_ON[spec.kind].safeParse(spec.on).success) return reject('wait-on-invalid');

  if (spec.kind === 'task' || (spec.kind === 'composite' && (spec.on as { parts: Array<{ kind: string }> }).parts.some((p) => p.kind === 'task'))) {
    if (task.blockedBy.length === 0) return reject('task-wait-needs-blockedBy');
    if (await reaches(env.tx, task.blockedBy, task.id)) return reject('blockedBy-cycle');
  }

  let untilMs: number;
  if (spec.kind === 'time') untilMs = Date.parse(String((spec.on as Rec).at));
  else if (spec.until) untilMs = Date.parse(spec.until);
  else return reject('wait-until-required');

  const w = cfg.waits;
  const requested = Math.max(0, untilMs - now);
  const spanMs = spec.kind === 'judgment' ? Math.max(requested, w.spanMinMs, w.judgmentSpanMinMs) : Math.max(requested, w.spanMinMs);
  if (spec.kind === 'judgment') untilMs = now + spanMs;
  return {
    ok: true,
    row: {
      id: env.ids(),
      taskId: task.id,
      taskRev: rev,
      kind: spec.kind,
      on: spec.on,
      createdAt: iso(now),
      span: Math.ceil(spanMs / 1000),
      until: iso(untilMs),
      escalateAfter: iso(now + Math.max(3 * spanMs, w.escalateMinMs)),
      onExpire: spec.onExpire ?? DEFAULT_ON_EXPIRE[spec.kind],
      extendCount: 0,
      wakeKey: `task:${task.id}`,
      label: spec.label,
      resolvedAt: null,
      resolution: null,
    },
  };
}

/** The wait a task gets when no retry is left (V11). */
async function judgmentWait(env: Env, task: TaskView, rev: number, question: string, label = question): Promise<Rec> {
  const b = await buildWait(env, task, { kind: 'judgment', on: { question }, until: iso(env.now), label, onExpire: 'judgment' }, rev);
  if (!b.ok) throw new Error(`judgment wait could not be built: ${b.reason}`);
  return b.row;
}

/** The question whose answer in words a judgment wait holds (V14:words), or null for any other wait. The link is on the comment with the words (`ref.waitId`), not in the wait: `on` is checked by a strict schema, also by an earlier version after a rollback. */
export async function wordsAskId(tx: Tx, wait: WaitView): Promise<string | null> {
  if (wait.kind !== 'judgment') return null;
  // The comment is written with the wait, so it has the time of the wait.
  const said = await tx.find('thread', { where: { taskId: wait.taskId, kind: 'comment', at: wait.createdAt } });
  const ref = said.map((e) => e.ref as { waitId?: unknown; askId?: unknown } | null).find((r) => r?.waitId === wait.id);
  return typeof ref?.askId === 'string' ? ref.askId : null;
}

function escalationAsk(env: Env, task: TaskView, wait: WaitView): Rec {
  return {
    id: env.ids(),
    taskId: task.id,
    kind: 'decision',
    decision: 'escalation',
    subject: `wait-expired:${wait.id}`,
    question: questionText('escalation', { label: wait.label || wait.kind }),
    options: [...ESCALATION_OPTIONS],
    recommend: 'keep-waiting',
    reversible: true,
    status: 'open',
    createdAt: iso(env.now),
    answeredAt: null,
    answer: null,
    answeredBy: null,
    fromWait: { kind: wait.kind, on: wait.on, span: wait.span },
  };
}

// ---------------------------------------------------------------------------------------------

function nextStepAfter(task: TaskView, text: string, by: string, now: number): Rec {
  const at = iso(now);
  // V7 keeps the kind and the fields of that kind (a review that must be redone stays a review of the same result).
  if (task.nextStep) return { ...task.nextStep, text, by, at };
  return { kind: 'work', text, by, at };
}

const isRunning = (t: TaskView): boolean => t.state === 'running' && t.runId !== null;

/**
 * Rule X (held-and-waiting.md 3.1): a transition that would end in `ready` with no open wait and no open question, while `blockedBy`
 * holds a task that is not `done`, ends in `waiting` with a new `task` wait (`mode=all`, one minimum span) instead. The callers make
 * sure no wait or question stays open. A wait that cannot be built (a `blockedBy` cycle) leaves the task `ready`, as before.
 */
async function readyOrBlocked(env: Env, task: TaskView, rule: string, branch: string, patch: Rec, extra: Partial<Plan> = {}): Promise<Plan> {
  let pending = false;
  for (const id of task.blockedBy) if ((await env.tx.get('tasks', id))?.state !== 'done') pending = true;
  if (pending) {
    const built = await buildWait(env, task, { kind: 'task', on: { mode: 'all' }, until: iso(env.now + env.cfg.waits.spanMinMs), label: '', onExpire: 'recheck_extend' }, task.rev + 1);
    if (built.ok) return plan(rule, `${branch}:blocked`, 'waiting', patch, { ...extra, newWait: built.row, extra: { waitId: built.row.id as string } });
  }
  return plan(rule, branch, 'ready', patch, extra);
}

type HistoryRows = Parameters<typeof holdOrigin>[0];
const historyOf = async (tx: Tx, taskId: string): Promise<HistoryRows> => (await tx.find('transitions', { where: { taskId }, orderBy: [{ field: 'seq' }] })) as unknown as HistoryRows;

/**
 * V26 and V34 (held-and-waiting.md 3.2): a task that is not running and not waiting enters a wait. `backlog` passes the V2 gate,
 * `held` the V16 caller rule (the hold ends), `done` reopens with a work step. A held task with an open wait or question keeps it
 * (one open wait, I1; an open question keeps the task out of `waiting`), so it is refused.
 */
async function enterWait(env: Env, task: TaskView, actor: string, rule: string, spec: WaitSpec, o: { patch?: Rec; note: string; event: { type: string; payload: Rec }; work?: string }): Promise<Plan | Reject> {
  const { tx, now } = env;
  if (task.state === 'running') return reject('running-task');
  if (task.state === 'waiting') return reject('already-waiting');
  const patch: Rec = { wakeAt: null, wakeEverySec: null, wakeNote: null, runId: null, nextRunAt: null, ...(o.patch ?? {}) };
  let events: Plan['events'] = [];
  if (task.state === 'backlog') {
    const g = await evaluateTaskGate(tx, env.templates, task);
    if (g.refuse) return reject(g.refuse);
    Object.assign(patch, g.patch ?? {});
    events = [...g.events];
  }
  if (task.state === 'held') {
    if (!(await mayResume(tx, task, actor))) return reject('not-decider');
    if (await openWaitOf(tx, task.id)) return reject('already-waiting');
    if (await openAskOf(tx, task.id)) return reject('open-question');
    Object.assign(patch, { heldAt: null, holdUntil: null });
  }
  if (task.state === 'done') patch.nextStep = { kind: 'work', text: o.work ?? stepText('woken-on-schedule'), by: actor, at: iso(now) };
  const view: TaskView = { ...task, ...(Array.isArray(patch.blockedBy) ? { blockedBy: patch.blockedBy as string[] } : {}) };
  const built = await buildWait(env, view, spec, task.rev + 1);
  if (!built.ok) return built;
  const p = plan(rule, `${rule}:${task.state}`, 'waiting', patch, { newWait: built.row, extra: { waitId: built.row.id as string }, events: [...events, { type: o.event.type, payload: { ...o.event.payload, waitId: built.row.id } }] });
  p.thread.push({ by: actor, kind: 'note', text: o.note });
  return p;
}

/** The English wording of a wait for a thread entry (`stateLabel` without the leading state). */
const waitWords = (blockedBy: readonly string[], kind: string, on: unknown): string => stateLabel({ task: { state: 'waiting', blockedBy }, openWait: { kind, on }, hold: null }).text.replace(/^waiting \u2014 /, '');

/** A5: a step that also names the next assignees (`assignTo`) sets them in the same transition; the owner check was made by the caller. The same set again changes nothing. */
function withAssignees(p: Plan, task: TaskView, actor: string, ev: Rec, reason?: string): Plan | Reject {
  const assignTo = ev.assignTo as { assignees: string[] | null } | undefined;
  if (!assignTo) return p;
  const to = assignTo.assignees;
  const flaw = to === null ? null : assigneesFlaw(to);
  if (flaw) return reject(flaw);
  const from = (task.assignees ?? null) as string[] | null;
  if (JSON.stringify(from && [...from].sort()) === JSON.stringify(to && [...to].sort())) return p;
  p.patch.assignees = to;
  p.events.push({ type: 'task.assignees.changed', payload: { from, to, reason: reason ?? '' } });
  p.thread.push({ by: actor, kind: 'note', text: stepText('assignees-changed', { from: from && from.join(', '), to: to && to.join(', '), reason: reason || undefined }) });
  return p;
}

/** V16 caller rule (held-and-waiting.md 1): the owner, a coordinator, or the hold's decider when it is a session principal. */
async function mayResume(tx: Tx, task: TaskView, actor: string): Promise<boolean> {
  if (isOwnerActor(actor)) return true;
  // Only a proven session principal (`session:<guid>`) matches; a declared or unknown caller never resumes as the decider.
  if (!actor.startsWith('session:')) return false;
  return holdOrigin(await historyOf(tx, task.id)).decider === actor;
}

/** V16: what a held task becomes when it is released (a resume, an expired hold, or a wake). */
async function resumeHeld(env: Env, task: TaskView): Promise<Plan | Reject> {
  const { tx, now } = env;
  const wait = await openWaitOf(tx, task.id);
  const ask = await openAskOf(tx, task.id);
  const heldAt = task.heldAt ? Date.parse(task.heldAt) : now;
  const base: Rec = { heldAt: null, holdUntil: null };
  if (wait) {
    // The hold period does not count toward the escalation clock (09 5.1).
    const shift = Math.max(0, now - heldAt);
    const until = Math.max(Date.parse(wait.until), now + wait.span * 1000);
    return plan('V16', 'V16:wait', 'waiting', base, {
      waitUpdates: [{ id: wait.id, patch: { escalateAfter: iso(Date.parse(wait.escalateAfter) + shift), until: iso(until) } }],
      // The owner's words that nobody has read yet are read now, not at the next `until`.
      ...((await wordsAskId(tx, wait)) !== null ? { events: [{ type: 'wait.judgment-queued', payload: { waitId: wait.id, wakeKey: wait.wakeKey } }] } : {}),
    });
  }
  if (ask) return plan('V16', 'V16:ask', 'running', { ...base, runId: null });
  return readyOrBlocked(env, task, 'V16', 'V16:ready', base);
}

/** Decides one transition. Returns the plan or the reason it is refused. */
export async function decide(env: Env, task: TaskView, req: Request): Promise<Plan | Reject> {
  const { event, actor } = req;
  if (event === ('create' as string)) return reject('create-is-not-a-transition');
  if (event !== 'sync-update' && event !== 'set-priority' && event !== 'set-assignees' && event !== 'set-project' && event !== 'set-tier' && event !== 'release-import-hold' && event !== 'set-title' && event !== 'set-body' && event !== 'set-wake' && event !== 'wake' && event !== 'claim-unit' && event !== 'release-unit' && task.rev !== req.rev) return reject('rev-mismatch');
  const cls = actorClass(actor);
  if (!cls || !EVENT_ACTORS[event].includes(cls)) return reject('actor-not-allowed');
  // V24: the actor is the bound principal, so this reads a proven identity; a session or a declared name is not the owner.
  if ((event === 'set-priority' || event === 'set-assignees' || event === 'set-project' || event === 'set-tier' || event === 'release-import-hold' || event === 'set-wait' || event === 'clear-wait' || event === 'set-title' || event === 'set-body') && !isOwnerActor(actor)) return reject('not-owner');

  // V2, V3: a caller of the class `user` must be the owner or a coordinator; the judgment keeps its own rule.
  if (cls === 'user' && OWNER_ONLY_FOR_USER_CLASS.includes(event) && !isOwnerActor(actor)) return reject('not-owner');

  const schema = EVIDENCE[event];
  let ev: Rec = req.evidence;
  if (schema) {
    const p = schema.safeParse(req.evidence);
    if (!p.success) return reject(`evidence-invalid:${p.error.issues[0]?.path.join('.') || 'evidence'}`);
    ev = p.data as Rec;
  }
  const now = env.now;
  const at = iso(now);
  const { tx } = env;

  // A policy question from the run overrides whatever outcome the run reported (09 4.15.4).
  if (event.startsWith('run-end:') && isObj(ev.policyAsk) && event !== 'run-end:policy') return runEndAsk(env, task, actor, ev, { policy: ev.policyAsk as Rec });

  switch (event) {
    case 'promote': // V2
      if (task.state !== 'backlog') return reject('not-backlog');
      {
        // SV9: the specification gate of the task's tier. A refusal leaves the task in `backlog`.
        const g = await evaluateTaskGate(tx, env.templates, task);
        if (g.refuse) return reject(g.refuse);
        return plan('V2', 'V2', 'ready', g.patch ?? {}, { events: g.events });
      }

    case 'demote': // V3
      if (task.state !== 'ready') return reject('not-ready');
      return plan('V3', 'V3', 'backlog', {});

    case 'run-start': // V4
      if (task.state !== 'ready') return reject('not-ready');
      // N4 (occupancy-v2.md 3.0): V25 and V28 change the executor without a rev change, so the rev check does not see them. A start by the dispatcher (evidence without `claimedBy`)
      // re-reads the task and its project here, inside the transaction, and refuses a task that is not for `kim`. An external claim names `claimedBy` and is the way such a task starts.
      if (env.cfg.executorGuard !== false && ev.claimedBy === undefined) {
        const project = task.project ? await tx.get('projects', task.project as string) : null;
        if (effectiveExecutor({ assignees: task.assignees ?? null }, project as { settings?: { assignees?: string[] | null } } | null) !== 'kim') return reject('executor-external');
      }
      return plan('V4', 'V4', 'running', { runId: ev.runId, nextRunAt: null });

    case 'run-end:result':
      return runEndResult(env, task, actor, ev);

    case 'run-end:next': {
      // V7
      const gate = runGate(task, ev);
      if (gate) return reject(gate);
      const next = ev.next as { text: string; tier?: 'small' | 'large' };
      const patch: Rec = { runId: null, nextRunAt: null, nextStep: nextStepAfter(task, next.text, actor, now) };
      if (next.tier) patch.tier = next.tier;
      // A5: the hand-back names the next assignees; they are set with the end of the run, in this one step (the owner check was made by the caller).
      return withAssignees(plan('V7', 'V7', 'ready', patch), task, actor, ev, next.text);
    }

    case 'run-end:wait': {
      // V8
      const gate = runGate(task, ev);
      if (gate) return reject(gate);
      const built = await buildWait(env, task, ev.wait as WaitSpec, task.rev + 1);
      if (!built.ok) return reject(built.reason);
      return withAssignees(plan('V8', 'V8', 'waiting', { runId: null }, { newWait: built.row, extra: { waitId: built.row.id as string } }), task, actor, ev);
    }

    case 'run-end:ask':
      return runEndAsk(env, task, actor, ev, {});

    case 'run-end:fail':
    case 'run-end:invalid':
    case 'run-end:lost':
    case 'run-end:policy': {
      // V10 and V11
      const gate = runGate(task, ev);
      if (gate) return reject(gate);
      if (event === 'run-end:policy') return runEndEscalate(env, task, ev, 'policy');
      const attempt = ev.attempt as number;
      const retryable = event === 'run-end:fail' ? ev.retryable === true : true;
      if (retryable && attempt < env.cfg.retry.maxAttempts) {
        const delay = Math.min(env.cfg.retry.capMs, env.cfg.retry.baseMs * 2 ** (attempt - 1));
        return plan('V10', 'V10', 'ready', { runId: null, nextRunAt: iso(now + delay) });
      }
      if (env.cfg.exhaustion === 'reject') return reject('retry-exhausted');
      return runEndEscalate(env, task, ev, retryable ? 'retries-exhausted' : 'not-retryable');
    }

    case 'claim-unit':
      return claimUnit(env, task, ev);

    case 'release-unit':
      return releaseUnit(env, task, ev);

    case 'run-end:conflict':
      return runEndConflict(env, task, ev);

    case 'conflict-cleared':
      return conflictCleared(env, task, ev);

    case 'wait-met':
      return waitMet(env, task, ev);

    case 'wait-expired':
      return waitExpired(env, task, ev);

    case 'resolve-judgment':
      return resolveJudgment(env, task, ev);

    case 'answer':
      return answer(env, task, actor, ev);

    case 'hold': {
      // V15: a person stops the task with a reason and a resume decider (stored only in this evidence). A hold has no end time: that is a `time` wait.
      if (ev.until !== undefined && ev.until !== null) return reject('hold-until-removed');
      if (task.state === 'done' || task.state === 'held') return reject('not-holdable');
      const p = plan('V15', 'V15', 'held', { heldFrom: task.state, heldAt: at, holdUntil: null, runId: null, nextRunAt: null });
      // The judgment run read the owner's words in this wait and they say stop: the words are used, so a later resume goes on. Any other hold leaves them to be read.
      const read = actorClass(actor) === 'judgment' && typeof ev.waitId === 'string' ? await openWaitOf(tx, task.id) : null;
      if (read && read.id === ev.waitId) p.waitUpdates.push({ id: read.id, patch: { resolvedAt: at, resolution: 'met' } });
      p.events.push({ type: 'task.held', payload: { reason: ev.reason as string, decider: (ev.decider as string | undefined) ?? 'owner' } });
      // A run that was active has to be stopped by its owner; the dispatcher hears it from this event (a late result then fails on rev).
      if (isRunning(task)) p.events.push({ type: 'task.run-cancel-requested', payload: { runId: task.runId } });
      return p;
    }

    case 'resume': {
      // V16: the owner, a coordinator or the hold's decider session; `hold-expired` is gone with the hold's end time.
      if (task.state !== 'held') return reject('not-held');
      if (!(await mayResume(tx, task, actor))) return reject('not-decider');
      return resumeHeld(env, task);
    }

    case 'start-failed': {
      // V11 from `ready`: the dispatcher could not start a run `maxStartFailures` times in a row. The task waits for a judgment; code never holds it.
      if (task.state !== 'ready') return reject('not-ready');
      if (task.runId !== null) return reject('task-has-run');
      const row = await judgmentWait(env, task, task.rev + 1, stepText('start-failed', { subject: String(ev.failures), reason: ev.lastReason ? String(ev.lastReason) : undefined }));
      return plan('V11', 'V11:start-failed', 'waiting', { nextRunAt: null }, { newWait: row, extra: { waitId: row.id as string }, logEvidence: { reason: 'start-failed' } });
    }

    case 'set-wake': {
      // V26 (held-and-waiting.md): a wake is a `time` wait; the task fields `wakeAt`, `wakeEverySec`, `wakeNote` are only cleared here (W2 drops them).
      if (ev.everySec !== undefined) return reject('wake-repeat-removed');
      const note = ((ev.note as string | undefined) ?? '').trim() || null;
      if (ev.clear === true) {
        if (ev.at !== undefined || note !== null || ev.for !== undefined) return reject('evidence-invalid:clear');
        const wait = await openWaitOf(tx, task.id);
        if (task.state === 'waiting' && wait?.kind === 'time') {
          const p = await readyOrBlocked(env, task, 'V26', 'V26c', { nextRunAt: null }, { waitUpdates: [{ id: wait.id, patch: { resolvedAt: at, resolution: 'cancelled' } }], events: [{ type: 'task.wait.cleared', payload: { waitId: wait.id, kind: 'time' } }] });
          p.thread.push({ by: actor, kind: 'note', text: stepText('wake-cleared') });
          return p;
        }
        if (task.wakeAt !== null || task.wakeEverySec !== null) {
          const p = plan('V26', 'V26l', task.state, { wakeAt: null, wakeEverySec: null, wakeNote: null }, { bump: false, events: [{ type: 'task.wake.changed', payload: { from: task.wakeAt, to: null, everySec: null } }] });
          p.thread.push({ by: actor, kind: 'note', text: stepText('wake-cleared') });
          return p;
        }
        return reject('no-wake');
      }
      if (ev.at === undefined) return reject('evidence-invalid:at');
      const when = iso(Date.parse(ev.at as string));
      if (Date.parse(when) <= now) return reject('wake-in-past');
      // Who a reminder speaks to is a field of the write: with a note and no `for`, a reminder for the owner would wake as anyone's work.
      if (note !== null && ev.for === undefined) return reject('wake-for-required');
      // The assignee is the owner's or a coordinator's to set (V25), so nobody else does it through a wake either.
      if (ev.for === 'owner' && !isOwnerActor(actor)) return reject('not-owner');
      const on: Rec = { at: when, ...(note ? { note } : {}) };
      const p = await enterWait(env, task, actor, 'V26', { kind: 'time', on, label: note ?? '' }, { note: stepText('wake-set', { subject: when, ...(note ? { note } : {}) }), event: { type: 'task.wake.changed', payload: { from: task.wakeAt, to: when } }, ...(note ? { work: note } : {}) });
      return p.ok ? withAssignees(p, task, actor, ev.for === 'owner' ? { assignTo: { assignees: [...DEFAULT_OWNERS] } } : {}) : p;
    }

    case 'set-wait': {
      // V34: the owner or a coordinator puts the task in a `time` wait or a wait on other tasks (`blockedBy` gets the new ids in the same transition).
      // Not from `done` (V34 has no done row; only a wake, V26, reopens a finished task).
      if (task.state === 'done') return reject('done-task');
      const reason = ev.reason as string;
      const kind = ev.kind as 'time' | 'task';
      const on = ev.on as Rec;
      if (kind === 'time') {
        const tp = WAIT_ON.time.safeParse(on);
        if (!tp.success) return reject('wait-on-invalid');
        const when = Date.parse(String(on.at));
        if (when <= now) return reject('wake-in-past');
        const tOn: Rec = { ...(tp.data as Rec), at: iso(when) };
        // A reminder with a note says who it is for: that is `set-wake` (V26).
        if (tOn.note !== undefined) return reject('wake-for-required');
        const words = waitWords(task.blockedBy, 'time', tOn);
        return enterWait(env, task, actor, 'V34', { kind: 'time', on: tOn, label: '' }, { note: stepText('wait-set', { subject: words, reason }), event: { type: 'task.wait.set', payload: { kind, reason } } });
      }
      if (!WAIT_ON.task.safeParse(on).success) return reject('wait-on-invalid');
      const added = [...new Set((ev.blockedBy as string[] | undefined) ?? [])];
      if (added.includes(task.id)) return reject('blockedBy-self');
      for (const id of added) if (!(await tx.get('tasks', id))) return reject('blockedBy-unknown');
      const ids = [...new Set([...task.blockedBy, ...added])];
      if (ids.length === 0) return reject('nothing-to-wait-for');
      let open = 0;
      for (const id of ids) if ((await tx.get('tasks', id))?.state !== 'done') open++;
      if (open === 0) return reject('nothing-to-wait-for');
      const p = await enterWait(env, task, actor, 'V34', { kind: 'task', on, until: iso(now + env.cfg.waits.spanMinMs), label: '', onExpire: 'recheck_extend' }, {
        patch: ids.length !== task.blockedBy.length ? { blockedBy: ids } : {},
        note: stepText('wait-set', { subject: waitWords(ids, 'task', on), reason }),
        event: { type: 'task.wait.set', payload: { kind, reason } },
      });
      if (p.ok && ids.length !== task.blockedBy.length) p.events.push({ type: 'task.blockedBy.changed', payload: { blockedBy: ids, openWait: p.extra.waitId ?? null } });
      return p;
    }

    case 'clear-wait': {
      // V35 and V35u: the owner or a coordinator cancels the open wait.
      if (task.state !== 'waiting') return reject('not-waiting');
      const wait = await openWaitOf(tx, task.id);
      if (!wait) return reject('no-open-wait');
      const reason = ev.reason as string;
      const cancel = { id: wait.id, patch: { resolvedAt: at, resolution: 'cancelled' } };
      const comp = wait.on as { mode?: string; parts?: Array<{ kind: string; on: Rec }> };
      const hasTaskPart = wait.kind === 'task' || (wait.kind === 'composite' && (comp.parts ?? []).some((x) => x.kind === 'task'));
      if (ev.clearBlockedBy === true) {
        // V35u: the precedence goes; the other parts of a composite stay, with the cancelled wait's clock.
        if (!hasTaskPart) return reject('no-task-wait');
        const rest = wait.kind === 'composite' ? (comp.parts ?? []).filter((x) => x.kind !== 'task') : [];
        const events = [{ type: 'task.wait.cleared', payload: { waitId: wait.id, kind: wait.kind, reason } }, { type: 'task.blockedBy.changed', payload: { blockedBy: [], openWait: null } }];
        const patch: Rec = { blockedBy: [], nextRunAt: null };
        let p: Plan;
        if (rest.length === 0) p = plan('V35', 'V35u', 'ready', patch, { waitUpdates: [cancel], events });
        else {
          const kept = rest.length === 1 ? { kind: rest[0]!.kind, on: rest[0]!.on } : { kind: 'composite', on: { mode: comp.mode ?? 'all', parts: rest } };
          // the composite's label described the parts that are gone; the reader derives the words from `kind` and `on`
          const row: Rec = { ...(wait as unknown as Rec), id: env.ids(), taskRev: task.rev + 1, kind: kept.kind, on: kept.on, label: '', onExpire: DEFAULT_ON_EXPIRE[kept.kind as keyof typeof DEFAULT_ON_EXPIRE] ?? wait.onExpire, resolvedAt: null, resolution: null };
          p = plan('V35', 'V35u', 'waiting', patch, { waitUpdates: [cancel], newWait: row, extra: { waitId: row.id as string }, events });
        }
        p.thread.push({ by: actor, kind: 'note', text: stepText('precedence-cleared', { reason }) });
        return p;
      }
      if (hasTaskPart) {
        for (const id of task.blockedBy) if ((await tx.get('tasks', id))?.state !== 'done') return reject('still-blocked');
      }
      const p = await readyOrBlocked(env, task, 'V35', 'V35', { nextRunAt: null }, { waitUpdates: [cancel], events: [{ type: 'task.wait.cleared', payload: { waitId: wait.id, kind: wait.kind, reason } }] });
      p.thread.push({ by: actor, kind: 'note', text: stepText('wait-cleared', { reason }) });
      return p;
    }

    case 'close': {
      // V17
      if (task.state === 'done') return reject('already-done');
      const ask = await openAskOf(tx, task.id);
      if (ask && cls !== 'user' && !(cls === 'tracker' && actor === task.origin)) return reject('open-ask-user-only');
      if (cls === 'tracker' && actor !== task.origin) return reject('wrong-tracker');
      const wait = await openWaitOf(tx, task.id);
      const p = plan('V17', 'V17', 'done', { runId: null, nextRunAt: null, heldAt: null, holdUntil: null });
      if (wait) p.waitUpdates.push({ id: wait.id, patch: { resolvedAt: at, resolution: 'cancelled' } });
      if (ask) p.askUpdates.push({ id: ask.id, patch: { status: 'cancelled' } });
      if (isRunning(task)) p.events.push({ type: 'task.run-cancel-requested', payload: { runId: task.runId } });
      return p;
    }

    case 'reopen': {
      // V18
      if (task.state !== 'done') return reject('not-done');
      if (cls === 'user') {
        if (!ev.text) return reject('evidence-invalid:text');
        const p = plan('V18', 'V18:user', 'ready', { runId: null });
        p.thread.push({ by: 'user', kind: 'comment', text: String(ev.text) });
        return p;
      }
      if (actor !== task.origin) return reject('wrong-tracker');
      if (!ev.version) return reject('evidence-invalid:version');
      return plan('V18', 'V18:tracker', 'ready', { runId: null });
    }

    case 'set-blocked-by': {
      // V21
      if (task.state === 'done') return reject('done-task');
      if (isRunning(task)) return reject('running-task');
      const raw = ev.blockedBy;
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) return reject('evidence-invalid:blockedBy');
      const ids = [...new Set(raw as string[])];
      if (ids.includes(task.id)) return reject('blockedBy-self');
      for (const id of ids) if (!(await tx.get('tasks', id))) return reject('blockedBy-unknown');
      if (await reaches(tx, ids, task.id)) return reject('blockedBy-cycle');
      const wait = await openWaitOf(tx, task.id);
      if (wait && ids.length === 0 && (wait.kind === 'task' || wait.kind === 'composite')) return reject('task-wait-needs-blockedBy');
      return plan('V21', 'V21', task.state, { blockedBy: ids }, { bump: false, events: [{ type: 'task.blockedBy.changed', payload: { blockedBy: ids, openWait: wait?.id ?? null } }] });
    }

    case 'sync-update': {
      // V22
      if (task.origin === 'local') return reject('not-external');
      if (actor !== task.origin) return reject('wrong-tracker');
      const f = ev.fields;
      if (!isObj(f)) return reject('evidence-invalid:fields');
      // SP1c: a tracker change of the request text (`title` or `body`) is not applied to the specification (it belongs to KimBiseo); when the task has one, a
      // decision event says the source moved, so the reader of the specification sees the difference.
      // The body is compared by content, not by key order (a tracker may send the same body with its keys in another order), and only the fields that really changed are listed.
      const changedText = task.spec === null ? [] : (['title', 'body'] as const).filter((k) => k in f && (k === 'title' ? f.title !== task.title : canonicalJson(f.body) !== canonicalJson(task.body)));
      const events = [{ type: 'task.synced', payload: { fields: Object.keys(f), version: (ev.version as string | undefined) ?? null } }, ...(changedText.length > 0 ? [{ type: 'spec.source_changed', payload: { fields: changedText, specRev: task.specRev } }] : [])];
      return plan('V22', 'V22', task.state, { ...f }, { bump: false, events });
    }

    case 'set-priority': {
      // V24: an absolute set like V22, so `rev` is neither compared nor raised. The value is the ledger's; the tracker pull keeps it (core-schema V24).
      const to = ev.priority as number;
      const from = task.priority;
      if (from === to) return plan('V24', 'V24:same', task.state, {}, { bump: false, extra: { priority: { from, to } } });
      const p = plan('V24', 'V24', task.state, { priority: to }, {
        bump: false,
        extra: { priority: { from, to } },
        events: [{ type: 'task.priority.changed', payload: { from, to, reason: ev.reason as string } }],
      });
      p.thread.push({ by: actor, kind: 'note', text: stepText('priority-changed', { from, to, reason: ev.reason as string }) });
      return p;
    }

    case 'set-title': {
      // V36: an absolute set like V24. A linked task keeps the new title until the tracker's own title changes (the three-way pull, core-schema I8).
      const to = ev.title as string;
      const from = task.title;
      // A page that started from another title than the stored one is told so and nothing is written (the compare of the web edit, web-edit.md section 5).
      if (typeof ev.expect === 'string' && ev.expect !== from) return reject('stale');
      if (from === to) return plan('V36', 'V36:same', task.state, {}, { bump: false, extra: { title: { from, to } } });
      const reason = (ev.reason as string) ?? '';
      const p = plan('V36', 'V36', task.state, { title: to }, { bump: false, extra: { title: { from, to } }, events: [{ type: 'task.title.changed', payload: { from, to, reason } }] });
      p.thread.push({ by: actor, kind: 'note', text: stepText('title-changed', { from, to, reason: reason || undefined }) });
      return p;
    }

    case 'set-body': {
      // V37: an absolute set like V24 of `body.description` and/or `body.abilities`; the other keys of the body stay. A tracker owns the request text of a linked task, and a run was started from the text it holds.
      // The abilities are our own data (abilities.md): they may be set on a task of any origin; the description only on a local one.
      if (ev.description !== undefined && task.origin !== 'local') return reject('tracker-owned');
      if (task.state === 'running' || task.runId !== null) return reject('running-task');
      const body = (isObj(task.body) ? task.body : {}) as Rec;
      const reason = (ev.reason as string) ?? '';
      const from = typeof body.description === 'string' ? body.description : '';
      const to = typeof ev.description === 'string' ? ev.description : from;
      if (typeof ev.expect === 'string' && ev.expect !== from) return reject('stale');
      const haveAbilities = abilitiesOf(body);
      const wantAbilities = ev.abilities === undefined ? haveAbilities : abilitiesUnion([], ev.abilities as Ability[]);
      const sameAbilities = haveAbilities.join(',') === wantAbilities.join(',');
      if (from === to && sameAbilities) return plan('V37', 'V37:same', task.state, {}, { bump: false });
      const nextBody: Rec = { ...body, description: to };
      // A run is told one thing: a description set by hand replaces the request the task was filed with, or a correction never reaches the next run.
      if (from !== to && to !== '' && typeof body.prompt === 'string') {
        nextBody.replacedPrompt = body.prompt;
        delete nextBody.prompt;
      }
      if (!sameAbilities) {
        if (wantAbilities.length === 0) delete nextBody.abilities;
        else nextBody.abilities = wantAbilities;
      }
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      if (from !== to) events.push({ type: 'task.body.changed', payload: { from, to, reason } });
      if (!sameAbilities) events.push({ type: 'task.abilities.changed', payload: { from: haveAbilities, to: wantAbilities, reason } });
      const p = plan('V37', 'V37', task.state, { body: nextBody }, { bump: false, events });
      if (from !== to) p.thread.push({ by: actor, kind: 'note', text: stepText('body-changed', { from, to, reason: reason || undefined }) });
      if (!sameAbilities) p.thread.push({ by: actor, kind: 'note', text: stepText('abilities-changed', { from: haveAbilities.join(', ') || null, to: wantAbilities.join(', ') || null, reason: reason || undefined }) });
      return p;
    }

    case 'set-assignees': {
      // A1 (V25 generalised): an absolute set like V24. A task that a run holds keeps its assignees, so the claim and the preference cannot disagree. I14 is checked here and by putProject.
      if (task.state === 'running') return reject('running-task');
      const to = (ev.assignees as string[] | null) ?? null;
      const from = (task.assignees ?? null) as string[] | null;
      if (to !== null) {
        const flaw = assigneesFlaw(to);
        if (flaw) return reject(flaw);
      }
      // A set has no order: the same members again change nothing (no note, no event).
      if (JSON.stringify(from === null ? null : [...from].sort()) === JSON.stringify(to === null ? null : [...to].sort())) return plan('V25', 'V25:same', task.state, {}, { bump: false });
      const p = plan('V25', 'V25', task.state, { assignees: to }, { bump: false, events: [{ type: 'task.assignees.changed', payload: { from, to, reason: (ev.reason as string) ?? '' } }] });
      p.thread.push({ by: actor, kind: 'note', text: stepText('assignees-changed', { from: from === null ? null : from.join(', '), to: to === null ? null : to.join(', '), reason: (ev.reason as string | undefined) || undefined }) });
      return p;
    }

    case 'release-import-hold': {
      // V33: only a task that the import held and nobody handled since; the move out of `held` is the one that `resumeHeld` would make for a task that never ran: to backlog, where the dispatcher does not start it.
      if (task.state !== 'held') return reject('not-held');
      const rows = (await env.tx.find('transitions', { where: { taskId: task.id }, orderBy: [{ field: 'seq' }] })) as unknown as Array<{ from: string | null; to: string; rule: string; actor: string; evidence: unknown; at: string }>;
      if (!holdOrigin(rows).untouched) return reject('touched-since-import');
      const p = plan('V33', 'V33', 'backlog', { heldFrom: null, heldAt: null, holdUntil: null }, { events: [{ type: 'task.import-hold.released', payload: { reason: (ev.reason as string) ?? '' } }] });
      p.thread.push({ by: actor, kind: 'note', text: stepText('import-released', { reason: (ev.reason as string | undefined) || undefined }) });
      return p;
    }

    case 'set-tier': {
      // V32: an absolute set like V25. A task that a run holds keeps its tier, so the profile of the run and the task cannot disagree.
      if (task.state === 'running' || task.runId !== null) return reject('running-task');
      const to = ev.tier as 'small' | 'large';
      const from = task.tier;
      if (from === to) return plan('V32', 'V32:same', task.state, {}, { bump: false });
      const p = plan('V32', 'V32', task.state, { tier: to }, { bump: false, events: [{ type: 'task.tier.changed', payload: { from, to, reason: (ev.reason as string) ?? '' } }] });
      p.thread.push({ by: actor, kind: 'note', text: stepText('tier-changed', { from, to, reason: (ev.reason as string | undefined) || undefined }) });
      return p;
    }

    case 'set-project': {
      // V28: an absolute set like V25. A task that a run holds stays where it is; a task with a milestone must leave the milestone first (the milestone belongs to the project of the task).
      if (task.state === 'running') return reject('running-task');
      const to = ev.project as string | null;
      const from = task.project ?? null;
      if (from === to) return plan('V28', 'V28:same', task.state, {}, { bump: false });
      if (task.milestone) return reject('milestone-linked');
      if (to !== null) {
        const target = await env.tx.get('projects', to);
        if (!target) return reject('no-such-project');
        if (target.status === 'retired' || target.status === 'done') return reject('project-ended');
      }
      // The pin of the defaults revision counts revisions of one project, so it is set again against the new project (the template revision is per kind and stays).
      const pin = task.pin ? { ...task.pin, defaultsRev: (await pinFor(env.tx, env.templates, to)).defaultsRev } : null;
      const p = plan('V28', 'V28', task.state, { project: to, ...(pin ? { pin } : {}) }, { bump: false, events: [{ type: 'task.project.changed', payload: { from, to, reason: (ev.reason as string) ?? '' } }] });
      p.thread.push({ by: actor, kind: 'note', text: stepText('project-changed', { from, to, reason: (ev.reason as string | undefined) || undefined }) });
      return p;
    }

    default:
      return reject('unknown-event');
  }
}

/** The run named in the evidence must be the run that holds the task, and no question may be open (invariant I6). */
function runGate(task: TaskView, ev: Rec): string | null {
  if (task.state !== 'running' || task.runId === null) return 'not-running';
  if (ev.runId !== task.runId) return 'run-mismatch';
  return null;
}

// ---------------------------------------------------------------------------------------------
// V5, V6, V7r, V7c: a run reports a result

async function runEndResult(env: Env, task: TaskView, actor: string, ev: Rec): Promise<Plan | Reject> {
  const { tx, now } = env;
  const gate = runGate(task, ev);
  if (gate) return reject(gate);
  const art = await tx.get('artifacts', ev.artifactId as string);
  if (!art || art.taskId !== task.id) return reject('artifact-missing');

  const project = task.project ? await tx.get('projects', task.project) : null;
  const requireReview = (project?.settings as Rec | undefined)?.requireReview === true;
  const expected = task.nextStep?.kind === 'review' ? 'review' : 'work';
  const step = (ev.step as 'work' | 'review' | undefined) ?? expected;
  const at = iso(now);

  const evidence = ev.workEvidence as string | undefined;
  if (step === 'work' && expected === 'work' && (evidence === 'waiting_only' || evidence === 'blocked')) {
    const question = typeof ev.summary === 'string' && ev.summary.trim() ? ev.summary.trim().slice(0, 4000) : stepText('result-progress');
    const row = await judgmentWait(env, task, task.rev + 1, question);
    return plan('V11', `V11:${evidence}`, 'waiting', { runId: null, nextRunAt: null }, { newWait: row, extra: { waitId: row.id as string }, logEvidence: { workEvidence: evidence } });
  }

  // V7p (#1998): a progress result does not answer "is it finished?". The task goes on with the summary as its next step and nobody is asked
  // to accept it (an accepted progress result would close an unfinished task). A review run's result is never progress.
  const workResult = step === 'work' && expected === 'work' && art.kind !== 'review' && evidence !== 'waiting_only' && evidence !== 'blocked';
  const kind = statedKind(ev);
  if (kind === 'progress' && workResult) {
    const text = typeof ev.summary === 'string' && ev.summary.trim() !== '' ? ev.summary.trim().slice(0, 4000) : stepText('result-progress');
    return plan('V7p', 'V7p', 'ready', { runId: null, nextRunAt: null, nextStep: nextStepAfter(task, text, actor, now) });
  }

  // V5 for every other work result that does not state `done`, whatever ack and requireReview say: a blocked result, and one that says nothing about its state, is
  // neither finished (V6) nor a deliverable to review (V7r); the owner is asked, and the question carries the kind and no recommendation.
  if (kind !== 'done' && workResult) return finish(env, task, ev, {}, true);

  const notice = (project?.settings as Rec | undefined)?.noticeOnDone === true ? await noticeOnDone(env, task, ev) : null;
  if (!requireReview) {
    if (step === 'review' || art.kind === 'review') return reject('review-not-required');
    return finish(env, task, ev, {}, false, notice);
  }
  if (step !== expected) return reject('step-mismatch');

  if (step === 'work') {
    if (art.kind === 'review') return reject('artifact-kind');
    // V7r
    return plan('V7r', 'V7r', 'ready', {
      runId: null,
      nextRunAt: null,
      nextStep: { kind: 'review', resultArtifact: art.id, authorRunId: task.runId, by: actor, at },
    });
  }

  // step === 'review'
  if (art.kind !== 'review') return reject('artifact-kind');
  const meta = (art.meta as Rec | undefined) ?? {};
  const verdict = meta.verdict;
  if (verdict !== 'approve' && verdict !== 'changes') return reject('review-verdict-missing');
  const reviewed = (task.nextStep as { resultArtifact: string }).resultArtifact;
  if (meta.of !== undefined && meta.of !== reviewed) return reject('review-of-mismatch');
  if (verdict === 'changes') {
    // V7c
    const text = typeof meta.notes === 'string' && meta.notes ? meta.notes : typeof ev.summary === 'string' && ev.summary ? ev.summary : stepText('review-changes');
    return plan('V7c', 'V7c', 'ready', { runId: null, nextRunAt: null, nextStep: { kind: 'work', text, reviewArtifact: art.id, by: actor, at } });
  }
  return finish(env, task, ev, { resultArtifact: reviewed, reviewArtifact: art.id }, false, notice);
}

/** What the worker stated. Absent or unknown is `unstated`, never `done` (workflow-config.md 5.4). */
const statedKind = (ev: Rec): ResultKind => {
  const r = ResultKindSchema.safeParse(ev.resultKind);
  return r.success ? r.data : 'unstated';
};

/** The notice a finished task leaves for the owners (N1a): none when the run has no summary or when its key is spent already (any status). */
async function noticeOnDone(env: Env, task: TaskView, ev: Rec): Promise<Rec | null> {
  const summary = typeof ev.summary === 'string' ? ev.summary.trim() : '';
  if (summary === '') return null;
  const key = `done:${String(ev.runId)}`;
  if ((await env.tx.find('asks', { where: { taskId: task.id, noticeKey: key }, limit: 1 })).length > 0) return null;
  const told = `${task.title}: ${summary}`.slice(0, 4000); // the owner's own data, not a sentence of ours
  return {
    id: env.ids(), taskId: task.id, kind: 'notice', decision: null, subject: `notice:${key}`, noticeKey: key,
    question: told, options: ['seen'], recommend: null, reversible: true, status: 'open',
    createdAt: iso(env.now), answeredAt: null, answer: null, answeredBy: null, fromWait: null,
  };
}

/** V6 (ack=auto) or V5 (ack=user): the result is accepted. */
function finish(env: Env, task: TaskView, ev: Rec, logEvidence: Rec, ask = false, notice: Rec | null = null): Plan {
  if (task.ack === 'auto' && !ask) return plan('V6', 'V6', 'done', { runId: null, nextRunAt: null, nextStep: null }, { logEvidence, ...(notice ? { newNotice: notice, events: [{ type: 'notice.opened', payload: { askId: notice.id, noticeKey: notice.noticeKey } }] } : {}) });
  const askId = env.ids();
  // An approved review stands for the `done` result it approved: no other kind reaches a review step.
  const kind = 'reviewArtifact' in logEvidence ? 'done' : statedKind(ev);
  return plan('V5', 'V5', 'running', { runId: null, nextRunAt: null, nextStep: null }, {
    logEvidence,
    newAsk: {
      id: askId,
      taskId: task.id,
      kind: 'result_review',
      decision: 'accept-result',
      conclusion: { resultKind: kind },
      subject: `result-review:${String(ev.runId)}`,
      question: questionText('accept-result'),
      options: ['approve', 'changes', 'continue'],
      recommend: kind === 'done' ? 'approve' : null,
      reversible: true,
      status: 'open',
      createdAt: iso(env.now),
      answeredAt: null,
      answer: null,
      answeredBy: null,
      fromWait: null,
    },
    extra: { askId },
  });
}

// ---------------------------------------------------------------------------------------------
// V9: a run asks

async function runEndAsk(env: Env, task: TaskView, actor: string, ev: Rec, o: { policy?: Rec }): Promise<Plan | Reject> {
  const { tx, now } = env;
  const gate = runGate(task, ev);
  if (gate) return reject(gate);
  let spec: Rec;
  if (o.policy) {
    const pa = o.policy as { action?: unknown; key?: unknown; reason?: unknown };
    if (typeof pa.action !== 'string' || typeof pa.key !== 'string' || !pa.action || !pa.key) return reject('evidence-invalid:policyAsk');
    spec = { kind: 'decision', subject: `policy:${pa.action}:${pa.key}`, question: String(pa.reason ?? questionText('policy', { action: pa.action })) || 'policy', options: [], recommend: null, reversible: false };
  } else {
    const parsed = AskSpec.safeParse(ev.ask);
    if (!parsed.success) return reject('evidence-invalid:ask');
    spec = parsed.data;
    // AI-3: a run may set `targets` and `dueAt`; naming an `assignee` is for the owner, a coordinator and code (AI1, AI2).
    const flaw = askActionFlaw(spec as never, false, now);
    if (flaw) return reject(flaw);
    // The subject `policy:<action>:<key>` belongs to the question the host opens for a policy stop; a run cannot open or answer one by naming it.
    if (String(spec.subject).startsWith('policy:')) return reject('ask-subject-reserved');
  }
  const prior = (await tx.find('asks', { where: { taskId: task.id, subject: spec.subject as string }, orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 5 })).find((a) => a.status !== 'cancelled');
  if (prior && prior.status === 'answered') {
    // The same question key was answered already: the run does not ask again. It gets the answer as its next step (like V7).
    const given = prior.answer as Rec | null;
    const text = stepText('answer-on-file', { subject: String(spec.subject), answer: isWordsOnly(given) ? String(given!.text) : JSON.stringify(given) });
    const p = plan('V9', 'V9:answered', 'ready', { runId: null, nextRunAt: null, nextStep: nextStepAfter(task, text, actor, now) });
    p.extra = { askId: prior.id as string, answer: (prior.answer as Rec) ?? {} };
    if (o.policy) p.thread.push({ by: actor, kind: 'note', text: stepText('policy-answered', { subject: String(spec.subject) }), runId: task.runId });
    return p;
  }
  const id = env.ids();
  const { brief: given, ...asked } = spec;
  const newAsk: Rec = { id, taskId: task.id, decision: 'run-question', ...asked, status: 'open', createdAt: iso(now), answeredAt: null, answer: null, answeredBy: null, fromWait: null };
  // A run that asks the owner writes the sentence itself: what is missing is named, so the run can add it and ask again.
  if (env.briefOfRun && wantsBrief(newAsk as never)) {
    const r = await env.briefOfRun(newAsk, given, actor, iso(now));
    if ('lacks' in r) return reject(`ask-brief-missing:${r.lacks.join(',')}`);
    newAsk.brief = r.brief;
  }
  const p = plan('V9', o.policy ? 'V9:policy' : 'V9', 'running', { runId: null, nextRunAt: null }, {
    newAsk,
    extra: { askId: id },
  });
  if (o.policy) p.thread.push({ by: actor, kind: 'note', text: stepText('policy-stopped', { subject: String(spec.subject) }), runId: task.runId });
  return p;
}

// ---------------------------------------------------------------------------------------------
// V11: no retry left, not retryable, or forbidden

async function runEndEscalate(env: Env, task: TaskView, ev: Rec, why: string, logEvidence?: Rec): Promise<Plan | Reject> {
  const row = await judgmentWait(env, task, task.rev + 1, stepText('run-ended', { subject: String(ev.runId), reason: why }));
  return plan('V11', 'V11', 'waiting', { runId: null, nextRunAt: null }, { newWait: row, extra: { waitId: row.id as string }, ...(logEvidence ? { logEvidence } : {}) });
}

// ---------------------------------------------------------------------------------------------
// V29: a run ended on a version-control conflict (vcs-conflicts.md 4.2). The disposition is one pure function of the conflicts and of the task's own history, read here in the transaction.

const VCS_ASK_PREFIX = 'vcs-conflict:';

const conflictLine = (c: StoredConflict): string => `${c.kind} ${oneLine(c.resource.id)} (holder ${c.holderKind})`;
const RUN_END_EVENTS: string[] = TransitionEvent.options.filter((e) => e.startsWith('run-end:'));

async function runEndConflict(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  const { tx, now, cfg } = env;
  const phase = ev.phase as 'prepare' | 'run';
  // At `prepare` the task is still `ready` (no run holds it yet); after a run it is the running task of that run (NOD 8).
  if (phase === 'prepare') {
    if (task.state !== 'ready') return reject('not-ready');
  } else {
    const gate = runGate(task, ev);
    if (gate) return reject(gate);
  }
  const conflicts = ev.conflicts as StoredConflict[];
  const setKey = conflictSetKey(conflicts);
  // Bounded reads: the newest 200 V29 rows cover the caps of 2 and 3 for any set that is still recurring, and only the last run end tells the previous keys.
  type Row = { rule: string; event: string; evidence: Rec | null };
  const rows = (await tx.find('transitions', { where: { taskId: task.id, rule: 'V29', event: 'run-end:conflict' }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: 200 })) as unknown as Row[];
  const mine = rows.filter((r) => r.evidence?.setKey === setKey);
  const lastRunEnd = ((await tx.find('transitions', { where: { taskId: task.id, event: { in: RUN_END_EVENTS } }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: 1 })) as unknown as Row[])[0];
  const previousRunKeys = lastRunEnd?.event === 'run-end:conflict' ? ((lastRunEnd.evidence?.conflictKeys as string[] | undefined) ?? []) : [];
  const supportsRecheck = ev.supportsRecheck === true;
  const disposition = disposeConflicts(conflicts, {
    previousRunKeys,
    replanCount: mine.filter((r) => r.evidence?.disposition === 'replan').length,
    waitCount: mine.filter((r) => r.evidence?.disposition === 'wait').length,
    supportsRecheck,
  });
  const logEvidence: Rec = { setKey, disposition, conflictKeys: conflicts.map((c) => c.key), holderKinds: [...new Set(conflicts.map((c) => c.holderKind))].sort() };
  const lines = conflicts.slice(0, 5).map(conflictLine);
  const own = typeof ev.summary === 'string' ? oneLine(ev.summary) : '';
  const summary = `${lines.join('; ')}${conflicts.length > 5 ? `; and ${conflicts.length - 5} more` : ''}`;
  const system = (text: string) => ({ by: 'dispatcher', kind: 'system' as const, text, runId: phase === 'run' ? task.runId : null });
  const spanMs = cfg.waits.spanMinMs;

  switch (disposition) {
    case 'retry': {
      // As V10: back-off, and the attempt cap ends in a judgment wait as for any other failure.
      const attempt = ev.attempt as number;
      if (attempt >= cfg.retry.maxAttempts) {
        if (cfg.exhaustion === 'reject') return reject('retry-exhausted');
        return runEndEscalate(env, task, ev, 'retries-exhausted', logEvidence);
      }
      const delay = Math.min(cfg.retry.capMs, cfg.retry.baseMs * 2 ** (attempt - 1));
      const p = plan('V29', 'V29t', 'ready', { runId: null, nextRunAt: iso(now + delay) }, { logEvidence });
      p.thread.push(system(stepText('vcs-lock-retry', { subject: summary })));
      return p;
    }
    case 'wait': {
      const on = { machine: ev.machine ?? null, project: ev.project ?? null, plugin: ev.plugin, conflicts };
      const built = await buildWait(env, task, { kind: 'vcs', on, until: iso(now + spanMs), label: stepText('vcs-holder-wait') } as WaitSpec, task.rev + 1);
      if (!built.ok) return reject(built.reason);
      const p = plan('V29', 'V29w', 'waiting', { runId: null, nextRunAt: null }, { newWait: built.row, extra: { waitId: built.row.id as string }, logEvidence });
      p.thread.push(system(stepText('vcs-waiting', { subject: summary })));
      return p;
    }
    case 'replan': {
      const paths = [...new Set(conflicts.map((c) => oneLine(c.resource.id)))].slice(0, 5).join(', ');
      const p = plan('V29', 'V29r', 'ready', { runId: null, nextRunAt: null, nextStep: nextStepAfter(task, stepText('vcs-replan-next', { subject: paths }), 'dispatcher', now) }, { logEvidence });
      p.thread.push(system(stepText('vcs-replan-note', { subject: summary })));
      return p;
    }
    default: {
      // ask: one question per set and wait cycle; a set that comes back after its wait cap gets a new one (`<n>` counts the earlier ones).
      const prefix = `${VCS_ASK_PREFIX}${setKey}:`;
      const earlier = (await tx.find('asks', { where: { taskId: task.id, subject: { gte: prefix, lt: `${prefix}\uffff` } }, limit: 500 })).length;
      const q = buildConflictQuestion(conflicts, { supportsRecheck, adopt: ev.adopt === true });
      const askId = env.ids();
      const on = { machine: ev.machine ?? null, project: ev.project ?? null, plugin: ev.plugin, conflicts };
      const p = plan('V29', 'V29a', 'running', { runId: null, nextRunAt: null }, {
        logEvidence,
        newAsk: {
          id: askId,
          taskId: task.id,
          kind: 'decision',
          decision: 'vcs-conflict',
          subject: `${VCS_ASK_PREFIX}${setKey}:${earlier + 1}`,
          question: q.text,
          options: q.options,
          recommend: q.recommend,
          reversible: true,
          status: 'open',
          createdAt: iso(now),
          answeredAt: null,
          answer: null,
          answeredBy: null,
          fromWait: { kind: 'vcs', on, span: Math.ceil(spanMs / 1000) },
        },
        extra: { askId },
      });
      p.thread.push(system(stepText('vcs-needs-decision', { subject: summary })));
      // The run's own words about what it needed (doc 4.2: V29a records the summary as a note).
      if (own) p.thread.push({ by: 'dispatcher', kind: 'note', text: own, runId: phase === 'run' ? task.runId : null });
      return p;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// V31 (claim or release a unit) and V30 (adopt): ownership of an existing unit is `change` registrations (vcs-conflicts.md 5).

type UnitMeta = { vcs: string; type: string; ref: string; unitKey: string; machine: string | null; project: string | null };

/** The registration of a unit for a task: the next `rev` of that unit's own list, so the latest is the state. */
async function unitRegistration(env: Env, task: TaskView, u: UnitMeta, state: 'opened' | 'released', extra: { via: string; requestedBy: string; runId: string | null; basis?: string }): Promise<Rec> {
  const rows = await env.tx.find('artifacts', { where: { kind: 'change' } });
  const same = rows.filter((r) => (r.meta as Rec).vcs === u.vcs && (r.meta as Rec).ref === u.ref);
  const prev = [...same].sort((a, b) => Number((a.meta as Rec).rev ?? 0) - Number((b.meta as Rec).rev ?? 0)).at(-1);
  const prevMeta = (prev?.meta ?? {}) as Rec;
  return {
    id: env.ids(),
    taskId: task.id,
    projectId: null,
    runId: extra.runId,
    kind: 'change',
    path: `unit:${u.vcs}:${u.ref}`,
    hash: '',
    meta: {
      vcs: u.vcs,
      ref: u.ref,
      state,
      unitKey: u.unitKey,
      machine: u.machine,
      project: u.project,
      unitType: u.type,
      via: extra.via,
      requestedBy: extra.requestedBy,
      by: 'dispatcher',
      intent: (prevMeta.intent as string | undefined) ?? 'prototype',
      rev: same.length + 1,
      description: (prevMeta.description as string | undefined) ?? '',
    },
    registeredAt: iso(env.now),
  };
}

async function claimUnit(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  const { tx } = env;
  const u = ev as unknown as UnitMeta & { requestedBy: string; via: 'claim' | 'new' | 'run'; runId?: string };
  if (task.state === 'done') return reject('task-done');
  let runId: string | null = null;
  if (u.via === 'run') {
    // The run-end registration (vcs-conflicts.md 5): the dispatcher writes it for the run that holds the task, before it applies the end of that run. Nobody else holds the task, so no claimer is looked up.
    if (task.state !== 'running' || task.runId === null || task.runId !== u.runId) return reject('not-live-run');
    runId = task.runId;
  } else if (!isOwnerActor(u.requestedBy)) {
    // A session gets a unit KimBiseo made for it (`--new`) and never claims an existing one. It must be the claimer of the task's live run: read here, in the transaction.
    if (u.via !== 'new') return reject('not-owner');
    if (task.state !== 'running' || task.runId === null) return reject('not-live-claimer');
    const starts = (await tx.find('transitions', { where: { taskId: task.id, event: 'run-start' }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: 1 })) as unknown as Array<{ seq: number; evidence: Rec | null }>;
    const start = starts[0];
    if (!start || start.evidence?.claimedBy !== u.requestedBy || start.evidence?.runId !== task.runId) return reject('not-live-claimer');
    const ended = await tx.find('transitions', { where: { taskId: task.id, event: { in: RUN_END_EVENTS }, seq: { gte: start.seq + 1 } }, limit: 1 });
    if (ended.length > 0) return reject('not-live-claimer');
    runId = task.runId;
  }
  const rows = await tx.find('artifacts', { where: { kind: 'change' } });
  const owner = unitOwner(rows, u.unitKey);
  if (owner !== null && owner !== task.id) return reject('unit-owned');
  if (owner === task.id) return reject('already-owned');
  // A unit KimBiseo made for a session is new: no registration of it exists yet.
  if (u.via === 'new' && latestOfUnit(rows, u.unitKey) !== undefined) return reject('unit-exists');
  const art = await unitRegistration(env, task, u, 'opened', { via: u.via === 'new' ? 'new' : u.via === 'run' ? 'run' : 'claim', requestedBy: u.requestedBy, runId });
  const p = plan('V31', 'V31', task.state, {}, { bump: false, newArtifacts: [art], events: [{ type: 'task.unit.changed', payload: { unitKey: u.unitKey, ref: u.ref, state: 'opened', via: u.via } }] });
  p.thread.push({ by: 'dispatcher', kind: 'note', text: stepText('unit-claimed', { ref: oneLine(u.ref) }) });
  return p;
}

async function releaseUnit(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  const { tx } = env;
  const r = ev as unknown as { requestedBy: string; unitKey: string };
  if (!isOwnerActor(r.requestedBy)) return reject('not-owner');
  const rows = await tx.find('artifacts', { where: { kind: 'change' } });
  if (unitOwner(rows, r.unitKey) !== task.id) return reject('not-owned');
  const last = rows.filter((x) => (x.meta as Rec).unitKey === r.unitKey).sort((a, b) => Number((a.meta as Rec).rev ?? 0) - Number((b.meta as Rec).rev ?? 0)).at(-1)!;
  const m = last.meta as Rec;
  const art = await unitRegistration(env, task, { vcs: String(m.vcs), type: String(m.unitType ?? 'change'), ref: String(m.ref), unitKey: r.unitKey, machine: (m.machine as string | null) ?? null, project: (m.project as string | null) ?? null }, 'released', { via: 'release', requestedBy: r.requestedBy, runId: null });
  const p = plan('V31', 'V31:release', task.state, {}, { bump: false, newArtifacts: [art], events: [{ type: 'task.unit.changed', payload: { unitKey: r.unitKey, ref: String(m.ref), state: 'released' } }] });
  p.thread.push({ by: 'dispatcher', kind: 'note', text: stepText('unit-released', { ref: oneLine(String(m.ref)) }) });
  return p;
}

/** V30: the owner answered `adopt`. Each holder unit of the question becomes this task's, after the plugin said it exists, is pending and is the same identity. */
async function adoptUnits(env: Env, task: TaskView, actor: string, ask: AskView, ans: Rec, answered: { id: string; patch: Rec }): Promise<Plan | Reject> {
  const from = ask.fromWait as { on: { machine: string | null; project: string | null; conflicts: StoredConflict[] } };
  if (!isOwnerActor(String(answered.patch.answeredBy ?? actor))) return reject('not-owner');
  const holders = new Map<string, { type: string; ref: string; vcs: string }>();
  for (const c of from.on.conflicts) {
    // Every holder must be a unit the plugin can name; taking some of them would leave the next run in conflict again.
    if (!c.holder.unit || !c.holder.unitKey) return reject('adopt-unverified');
    holders.set(c.holder.unitKey, { type: c.holder.unit.type, ref: c.holder.unit.ref, vcs: c.vcs });
  }
  if (holders.size === 0) return reject('adopt-no-unit');
  // The plugin's `describeUnit` was asked before this call; its answer is in the evidence and must say yes for every unit.
  const described = Array.isArray(ans.describe) ? (ans.describe as Array<Rec>) : [];
  for (const unitKey of holders.keys()) {
    const d = described.find((x) => x.unitKey === unitKey);
    if (!d || d.exists !== true || d.state !== 'pending' || d.sameIdentity !== true) return reject('adopt-unverified');
  }
  const rows = await env.tx.find('artifacts', { where: { kind: 'change' } });
  const arts: Rec[] = [];
  for (const [unitKey, h] of holders) {
    const owner = unitOwner(rows, unitKey);
    if (owner !== null && owner !== task.id) return reject('unit-owned');
    arts.push(await unitRegistration(env, task, { vcs: h.vcs, type: h.type, ref: h.ref, unitKey, machine: from.on.machine, project: from.on.project }, 'opened', { via: 'claim', requestedBy: String(answered.patch.answeredBy ?? actor), runId: null }));
  }
  const refs = [...holders.values()].map((h) => oneLine(h.ref)).join(', ');
  const p = plan('V30', 'V30', 'ready', { runId: null, nextRunAt: null, nextStep: nextStepAfter(task, stepText('adopted', { subject: refs }), actor, env.now) }, {
    askUpdates: [answered],
    newArtifacts: arts,
    logEvidence: { askId: ask.id, units: [...holders.keys()], describe: described },
    events: [{ type: 'task.unit.changed', payload: { units: [...holders.keys()], state: 'opened', via: 'adopt' } }],
  });
  return p;
}

/** V29c: the VCS says the conflict is gone before the owner answered. The dispatcher checked it with the plugin; the ledger checks the question. */
async function conflictCleared(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  if (task.state !== 'running') return reject('not-running');
  const ask = await openAskOf(env.tx, task.id);
  if (!ask) return reject('no-open-ask');
  if (ask.id !== ev.askId) return reject('ask-mismatch');
  if (ask.decision !== 'vcs-conflict') return reject('not-a-conflict-question');
  const p = plan('V29', 'V29c', 'ready', { runId: null, nextRunAt: null }, { askUpdates: [{ id: ask.id, patch: { status: 'cancelled', answeredAt: iso(env.now), answer: { cleared: true }, answeredBy: 'dispatcher' } }], extra: { askId: ask.id } });
  p.thread.push({ by: 'dispatcher', kind: 'system', text: stepText('conflict-cleared') });
  return p;
}

// ---------------------------------------------------------------------------------------------
// V12, V13: waits

async function waitMet(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  const { tx, now } = env;
  if (task.state !== 'waiting' && task.state !== 'held') return reject('not-waiting');
  const wait = await openWaitOf(tx, task.id);
  if (!wait || wait.id !== ev.waitId) return reject('no-such-open-wait');
  if (wait.kind === 'judgment') return reject('judgment-wait-needs-judgment');
  if ((await isMet(tx, task, wait, now)) === false) return reject('wait-not-met');
  const close = { id: wait.id, patch: { resolvedAt: iso(now), resolution: 'met' } };
  // A `time` wait with a note (a wake) leaves the note as the next step and says so in the thread (what V27 did); a review stays a review of the same result, as in V7.
  const note = wait.kind === 'time' && typeof (wait.on as Rec).note === 'string' ? ((wait.on as Rec).note as string) : null;
  if (task.state === 'held') {
    // the task stays held; the note is kept as its next step for when it is resumed
    if (note === null) return plan('V12', 'V12:held', 'held', {}, { waitUpdates: [close] });
    const hp = plan('V12', 'V12:held', 'held', { nextStep: nextStepAfter(task, note, 'dispatcher', now) }, { waitUpdates: [close], events: [{ type: 'task.woken', payload: { waitId: wait.id, at: (wait.on as Rec).at } }] });
    hp.thread.push({ by: 'dispatcher', kind: 'system', text: stepText('woken', { note }) });
    return hp;
  }
  if (note !== null) {
    const p = await readyOrBlocked(env, task, 'V12', 'V12', { nextRunAt: null, nextStep: nextStepAfter(task, note, 'dispatcher', now) }, { waitUpdates: [close], events: [{ type: 'task.woken', payload: { waitId: wait.id, at: (wait.on as Rec).at } }] });
    p.thread.push({ by: 'dispatcher', kind: 'system', text: stepText('woken', { note }) });
    return p;
  }
  // A wait on the predecessors (`task`, or a `composite` with a `task` part) already decided them, `any` included: rule X is for the other kinds.
  // An `any` composite can be released by a part that is not about the predecessors, so only `all` counts.
  const comp = wait.on as { mode?: string; parts?: Array<{ kind: string }> };
  const onTasks = wait.kind === 'task' || (wait.kind === 'composite' && comp.mode !== 'any' && (comp.parts ?? []).some((x) => x.kind === 'task'));
  if (onTasks) return plan('V12', 'V12', 'ready', { nextRunAt: null }, { waitUpdates: [close] });
  return readyOrBlocked(env, task, 'V12', 'V12', { nextRunAt: null }, { waitUpdates: [close] });
}

async function escalate(env: Env, task: TaskView, wait: WaitView, branch: string): Promise<Plan> {
  // The owner's words did not settle the question they answered: that question is asked again as it was (its options, what they do and the wait behind it), not a question about the reading of the words.
  const sourceId = await wordsAskId(env.tx, wait);
  const source = sourceId === null ? null : await env.tx.get('asks', sourceId);
  const ask: Rec = source ? { ...source, id: env.ids(), status: 'open', createdAt: iso(env.now), answeredAt: null, answer: null, answeredBy: null, dueAt: null, onDue: null } : escalationAsk(env, task, wait);
  return plan('V13e', branch, 'running', { runId: null }, {
    waitUpdates: [{ id: wait.id, patch: { resolvedAt: iso(env.now), resolution: 'expired' } }],
    newAsk: ask,
    extra: { askId: ask.id as string },
    ...(source ? { thread: [{ by: 'ledger', kind: 'system', text: stepText('words-unsettled') }] } : {}),
  });
}

/** What an internal wait is still waiting for, for the coordinator's note: the open predecessors with their state, or the question of a judgment wait. */
async function waitingOn(env: Env, task: TaskView, wait: WaitView): Promise<string> {
  const open: string[] = [];
  for (const id of task.blockedBy) {
    const t = await env.tx.get('tasks', id);
    if (t && t.state !== 'done') open.push(`#${id} ${String(t.state)}`);
  }
  if (open.length > 0) return open.join(', ');
  if ((await wordsAskId(env.tx, wait)) !== null) return 'a judgment run to read the owner answer'; // the words are for J3 alone; this line is read by others
  const q = (wait.on as Rec).question;
  return typeof q === 'string' ? q.slice(0, 300) : wait.kind;
}

async function waitExpired(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  const { tx, now } = env;
  // A held task has no deadline processing (09 5.1).
  if (task.state !== 'waiting') return reject('not-waiting');
  const wait = await openWaitOf(tx, task.id);
  if (!wait || wait.id !== ev.waitId) return reject('no-such-open-wait');
  if (Date.parse(wait.until) > now) return reject('not-due');
  // The deadline is not the release: a condition that is already true must go through wait-met.
  if ((await isMet(tx, task, wait, now)) === true) return reject('wait-already-met');

  if (wait.onExpire === 'fail') {
    return plan('V13f', 'V13f', 'ready', { nextRunAt: null }, { waitUpdates: [{ id: wait.id, patch: { resolvedAt: iso(now), resolution: 'expired' } }] });
  }
  // Only a real choice goes to the owner. A wait on other tasks, or for a judgment, has no choice the owner can make: it goes on by itself, and at its limit the thread tells the coordinator why.
  const comp = wait.on as { parts?: Array<{ kind: string }> };
  const internal = wait.kind === 'task' || wait.kind === 'judgment' || (wait.kind === 'composite' && (comp.parts ?? []).some((x) => x.kind === 'task'));
  const over = Date.parse(wait.until) >= Date.parse(wait.escalateAfter);
  if (wait.onExpire === 'escalate_user' || (over && !internal)) return escalate(env, task, wait, 'V13e');
  if (internal && over) {
    const limit = now + Math.max(3 * wait.span * 1000, env.cfg.waits.escalateMinMs);
    const again = plan('V13r', 'V13r', 'waiting', {}, { bump: true, waitUpdates: [{ id: wait.id, patch: { until: iso(now + wait.span * 1000), escalateAfter: iso(limit), extendCount: wait.extendCount + 1 } }] });
    again.thread.push({ by: 'dispatcher', kind: 'system', text: stepText('wait-still-open', { subject: wait.kind, reason: await waitingOn(env, task, wait) }) });
    if (wait.onExpire === 'judgment') again.events.push({ type: 'wait.judgment-queued', payload: { waitId: wait.id, wakeKey: wait.wakeKey } });
    return again;
  }
  const until = Math.min(Date.parse(wait.until) + wait.span * 1000, Date.parse(wait.escalateAfter));
  const p = plan('V13r', 'V13r', 'waiting', {}, { bump: true, waitUpdates: [{ id: wait.id, patch: { until: iso(until), extendCount: wait.extendCount + 1 } }] });
  if (wait.onExpire === 'judgment') p.events.push({ type: 'wait.judgment-queued', payload: { waitId: wait.id, wakeKey: wait.wakeKey } });
  return p;
}

async function resolveJudgment(env: Env, task: TaskView, ev: Rec): Promise<Plan | Reject> {
  const { tx, now } = env;
  if (task.state !== 'waiting') return reject('not-waiting');
  const wait = await openWaitOf(tx, task.id);
  if (!wait || wait.id !== ev.waitId) return reject('no-such-open-wait');
  if (wait.kind !== 'judgment') return reject('not-a-judgment-wait');
  const verdict = ev.verdict as 'met' | 'extend' | 'escalate';
  if (verdict === 'met') {
    return readyOrBlocked(env, task, 'V12', 'V12:judgment', { nextRunAt: null }, { waitUpdates: [{ id: wait.id, patch: { resolvedAt: iso(now), resolution: 'met' } }] });
  }
  if (verdict === 'escalate') return escalate(env, task, wait, 'V13e:judgment');
  // At the limit the limit moves: asking the owner is a choice the judgment makes with `escalate`, never a timeout.
  const reached = Date.parse(wait.until) >= Date.parse(wait.escalateAfter);
  const escalateAt = reached ? now + Math.max(3 * wait.span * 1000, env.cfg.waits.escalateMinMs) : Date.parse(wait.escalateAfter);
  const asked = typeof ev.until === 'string' ? Date.parse(ev.until) : NaN;
  const until = Math.min(Number.isFinite(asked) && asked > now ? asked : now + wait.span * 1000, escalateAt);
  return plan('V13r', 'V13r:judgment', 'waiting', {}, { waitUpdates: [{ id: wait.id, patch: { until: iso(until), ...(reached ? { escalateAfter: iso(escalateAt) } : {}), extendCount: wait.extendCount + 1 } }] });
}

// ---------------------------------------------------------------------------------------------
// V14: the user answers

/** The owner's words alone (action-items.md 3.1): `{text}` and nothing else. */
const isWordsOnly = (a: Rec | null | undefined): boolean => typeof a?.text === 'string' && Object.keys(a).length === 1;

async function answer(env: Env, task: TaskView, actor: string, ev: Rec): Promise<Plan | Reject> {
  const { tx, now } = env;
  if (task.state !== 'running') return reject('not-running');
  const ask = await openAskOf(tx, task.id);
  if (!ask) return reject('no-open-ask');
  if (ask.id !== ev.askId) return reject('ask-mismatch');
  const ans = ev.answer as Rec;
  // Words alone (no option, no approval) are an answer of every kind of question (action-items.md 3.1); blank words are none.
  const wordsOnly = isWordsOnly(ans);
  if (wordsOnly && (ans.text as string).trim() === '') return reject('answer-empty');
  // AI4: who may answer is decided here, where the answer is written (see `answerRefusal`).
  if (actorClass(actor) === 'user') {
    const refused = answerRefusal(ask, actor);
    if (refused) return reject(refused);
  }
  // AI-3 (T7): the dispatcher answers only the `defaultOption` of a question that is due and reversible; anything else is for a person.
  if (actorClass(actor) === 'dispatcher') {
    const due = typeof ask.dueAt === 'string' && Date.parse(ask.dueAt) <= env.now;
    const allowed = ask.onDue === 'default' && due && ans.choice === ask.defaultOption && defaultAnswerable({ kind: ask.kind, decision: ask.decision ?? null, subject: ask.subject, reversible: ask.reversible, options: ask.options, defaultOption: ask.defaultOption ?? null });
    if (!allowed) return reject('actor-not-allowed');
  }
  const answered = { id: ask.id, patch: { status: 'answered', answeredAt: iso(now), answer: ans, answeredBy: typeof ev.answeredBy === 'string' ? ev.answeredBy : actor } };
  // The words of an answer are the owner's own: they go to the task thread as a comment, whatever the branch, so the task page shows them. The ask row and the next step keep them too, but no page reads those.
  const said = typeof ans.text === 'string' ? ans.text.trim() : '';
  const done = (to: TaskState, branch: string, patch: Rec = {}, extra: Partial<Plan> = {}): Plan =>
    plan('V14', branch, to, { runId: null, ...patch }, { askUpdates: [answered], ...extra, thread: [...(extra.thread ?? []), ...(said !== '' ? [{ by: actor, kind: 'comment' as const, text: said, ...(branch === 'V14:words' ? { ref: { askId: ask.id, readBy: 'wait', waitId: (extra.newWait as Rec).id } } : {}) }] : [])] });

  if (ask.decision === 'accept-result') {
    if (ans.approve === true || ans.choice === 'approve') return done('done', 'V14:approve', { nextStep: null });
    // V14:continue: the result is accepted and the owner's own words are the next step of the same task (the next work starts from the approved result). Words are required: there is no next step without them.
    if (ans.choice === 'continue') {
      if (said === '') return reject('text-required');
      return done('ready', 'V14:continue', { nextRunAt: null, nextStep: { kind: 'work', text: said, by: 'user', at: iso(now) } }, { thread: [{ by: 'ledger', kind: 'system', text: stepText('result-accepted-continue') }] });
    }
    const text = typeof ans.text === 'string' && ans.text ? ans.text : stepText('result-not-accepted');
    return done('ready', 'V14:changes', { nextRunAt: null, nextStep: { kind: 'work', text, by: 'user', at: iso(now) } });
  }

  const from = ask.fromWait as { kind: WaitView['kind']; on: Rec; span: number } | null;
  if (!from) return done('ready', 'V14', { nextRunAt: null });

  // V14:words: no option is guessed from words. A judgment wait holds the question and the words, queued now, so a judgment run reads them (J3). A judgment run that relays an answer has read the words already: it names an option.
  if (wordsOnly && ev.relayedBy !== 'judgment') {
    const row = await judgmentWait(env, task, task.rev + 1, stepText('answered-in-words', { subject: ask.question, answer: said }), stepText('reading-words', { answer: said }));
    return done('waiting', 'V14:words', { nextRunAt: null }, { newWait: row, extra: { waitId: row.id as string }, events: [{ type: 'wait.judgment-queued', payload: { waitId: row.id, wakeKey: row.wakeKey } }] });
  }
  const choice = ans.choice;
  const vcsAsk = ask.decision === 'vcs-conflict';
  const known = vcsAsk ? [...ESCALATION_OPTIONS, 'adopt'] : (ESCALATION_OPTIONS as readonly string[]);
  if (typeof choice !== 'string' || !known.includes(choice)) return reject('invalid-choice');
  // A question that listed its options accepts only those (a conflict question without `keep-waiting` has nothing that could recheck).
  const offered = ask.options as unknown;
  if (Array.isArray(offered) && offered.length > 0 && !offered.includes(choice)) return reject('invalid-choice');
  if (choice === 'adopt') return adoptUnits(env, task, actor, ask as AskView, ans, answered);
  switch (choice) {
    case 'hold':
      // A person's answer holds the task: the evidence names the reason and the decider like V15 does.
      return done('held', 'V14:hold', { heldFrom: 'running', heldAt: iso(now), holdUntil: null, nextRunAt: null }, { logEvidence: { reason: vcsAsk ? `vcs-handover:${ask.subject.split(':')[1] ?? ''}` : `answer to ${ask.subject}`, decider: 'owner' } });
    case 'close':
      return done('done', 'V14:close', { nextStep: null, nextRunAt: null });
    case 'proceed':
      return done('ready', 'V14:proceed', { nextRunAt: null });
    default: {
      // keep-waiting: the same wait again, with a fresh clock. If it cannot be built any more, proceed (09 5.2).
      const w = env.cfg.waits;
      const spanMs = from.span * 1000;
      const spec: WaitSpec = { kind: from.kind, on: from.on, until: iso(now + spanMs), label: from.kind === 'vcs' ? stepText('vcs-holder-wait') : '' };
      const built = await buildWait(env, task, spec, task.rev + 1);
      if (!built.ok) {
        return done('ready', 'V14:proceed', { nextRunAt: null }, { thread: [{ by: 'ledger', kind: 'system', text: stepText('keep-waiting-failed', { reason: built.reason }) }] });
      }
      // Same span as before, not the minimum again.
      built.row.span = from.span;
      built.row.until = iso(now + spanMs);
      built.row.escalateAfter = iso(now + Math.max(3 * spanMs, w.escalateMinMs));
      return done('waiting', 'V14:keep-waiting', {}, { newWait: built.row, extra: { waitId: built.row.id as string } });
    }
  }
}
