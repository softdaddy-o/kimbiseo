import type { Clock, CollectionSchema, Handlers, IdFactory, Rec, Storage, Tx } from '@kimbiseo/contracts';
import { createOutbox, iso, newId, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import type { TaskView, ledgerContract } from '@kimbiseo/contracts';
import { DEFAULT_RETRY, decide } from './transitions.js';
import type { RetryPolicy } from './transitions.js';

export { decide, DEFAULT_RETRY } from './transitions.js';
export type { RetryPolicy } from './transitions.js';

export const ledgerSchema: CollectionSchema[] = [
  {
    name: 'tasks',
    fields: {
      state: { type: 'string', enum: ['backlog', 'ready', 'running', 'waiting', 'held', 'done'] },
      rev: { type: 'int' },
      lane: { type: 'string', enum: ['fast', 'normal'] },
      priority: { type: 'int' },
      title: { type: 'string' },
      body: { type: 'json' },
      ack: { type: 'string', enum: ['auto', 'user'] },
      tier: { type: 'string', enum: ['small', 'large'] },
      nextRunAt: { type: 'timestamp', nullable: true },
      blockedBy: { type: 'json' },
      project: { type: 'string', nullable: true },
      origin: { type: 'string' },
      heldFrom: { type: 'string', nullable: true },
      heldAt: { type: 'timestamp', nullable: true },
      runId: { type: 'string', nullable: true },
      createdAt: { type: 'timestamp' },
      updatedAt: { type: 'timestamp' },
    },
    indexes: [['state'], ['nextRunAt']],
  },
  {
    name: 'transitions',
    kind: 'log',
    fields: {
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
      type: { type: 'string' },
      taskId: { type: 'string' },
      actor: { type: 'string' },
      payload: { type: 'json' },
      at: { type: 'timestamp' },
    },
    indexes: [['taskId']],
  },
  {
    name: 'commands',
    fields: { result: { type: 'json' }, at: { type: 'timestamp' } },
  },
  traceOutboxSchema,
];

export interface LedgerOptions {
  /** A storage handle already scoped to this module (`storage.namespace('ledger')`). */
  storage: Storage;
  clock?: Clock;
  ids?: IdFactory;
  retry?: Partial<RetryPolicy>;
}

export interface Ledger {
  handlers: Handlers<typeof ledgerContract>;
}

const view = (r: Rec): TaskView => r as unknown as TaskView;

export async function createLedger(opts: LedgerOptions): Promise<Ledger> {
  const { storage } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const retry: RetryPolicy = { ...DEFAULT_RETRY, ...opts.retry };
  await storage.define(ledgerSchema);
  const outbox = createOutbox(storage, clock);

  async function replayed(tx: Tx, commandId: string): Promise<unknown | undefined> {
    const prev = await tx.get('commands', commandId);
    return prev ? prev.result : undefined;
  }

  async function remember(tx: Tx, commandId: string, result: unknown, at: string): Promise<void> {
    await tx.insert('commands', { id: commandId, result, at });
  }

  async function logTransition(
    tx: Tx,
    t: { taskId: string; from: string | null; to: string; rule: string; event: string; actor: string; rev: number; evidence: Record<string, unknown>; commandId: string; at: string },
  ): Promise<number> {
    const seq = await tx.append('transitions', t);
    await tx.append('events', {
      type: 'task.transitioned',
      taskId: t.taskId,
      actor: t.actor,
      payload: { from: t.from, to: t.to, rule: t.rule, event: t.event, transitionSeq: seq },
      at: t.at,
    });
    await outbox.record(tx, {
      component: 'ledger',
      kind: 'action',
      name: 'ledger.transition.applied',
      actor: t.actor,
      taskId: t.taskId,
      commandId: t.commandId,
      transitionSeq: seq,
      reason: t.rule,
      inputs: { event: t.event, from: t.from, to: t.to, rev: t.rev, evidence: t.evidence },
      outcome: `${t.from ?? 'none'}->${t.to}`,
    });
    return seq;
  }

  const reject = async (actor: string, taskId: string | null, commandId: string, reason: string, state: TaskView['state'] | null, rev: number | null) => {
    await outbox.recordAlone({
      component: 'ledger',
      kind: 'failure',
      name: 'ledger.transition.rejected',
      actor,
      taskId,
      commandId,
      reason,
      outcome: 'rejected',
    });
    return { ok: false as const, reason, state, rev };
  };

  const handlers: Ledger['handlers'] = {
    async create(req) {
      if (req.lane === 'fast' && req.actor !== 'user') return reject(req.actor, null, req.commandId, 'fast-lane-requires-user', null, null);
      const out = await storage.transaction(async (tx) => {
        const prev = await replayed(tx, req.commandId);
        if (prev) return prev as { ok: true; id: string; state: TaskView['state']; rev: number };
        const at = iso(clock.now());
        const state: TaskView['state'] = req.lane === 'fast' ? 'ready' : (req.state ?? 'backlog');
        const id = ids();
        await tx.insert('tasks', {
          id,
          state,
          rev: 1,
          lane: req.lane,
          priority: req.priority,
          title: req.title,
          body: req.body,
          ack: req.ack,
          tier: req.tier,
          nextRunAt: null,
          blockedBy: [],
          project: req.project,
          origin: req.origin,
          heldFrom: null,
          heldAt: null,
          runId: null,
          createdAt: at,
          updatedAt: at,
        });
        await logTransition(tx, { taskId: id, from: null, to: state, rule: 'V1', event: 'create', actor: req.actor, rev: 1, evidence: {}, commandId: req.commandId, at });
        const result = { ok: true as const, id, state, rev: 1 };
        await remember(tx, req.commandId, result, at);
        return result;
      });
      return out;
    },

    async transition(req) {
      type Outcome =
        | { kind: 'done'; result: unknown }
        | { kind: 'rejected'; reason: string; state: TaskView['state'] | null; rev: number | null };
      const out: Outcome = await storage.transaction(async (tx): Promise<Outcome> => {
        const prev = await replayed(tx, req.commandId);
        if (prev) return { kind: 'done', result: prev };
        const row = await tx.get('tasks', req.taskId);
        if (!row) return { kind: 'rejected', reason: 'no-such-task', state: null, rev: null };
        const task = view(row);
        const now = clock.now();
        const d = decide(task, { event: req.event, rev: req.rev, evidence: req.evidence }, now.getTime(), retry);
        if (!d.ok) return { kind: 'rejected', reason: d.reason, state: task.state, rev: task.rev };
        const at = iso(now);
        const rev = task.rev + 1;
        const ok = await tx.update('tasks', task.id, { ...d.patch, rev, updatedAt: at }, { rev: task.rev });
        if (!ok) return { kind: 'rejected', reason: 'rev-mismatch', state: task.state, rev: task.rev };
        const seq = await logTransition(tx, {
          taskId: task.id,
          from: task.state,
          to: d.to,
          rule: d.rule,
          event: req.event,
          actor: req.actor,
          rev,
          evidence: req.evidence,
          commandId: req.commandId,
          at,
        });
        const result = { ok: true as const, taskId: task.id, state: d.to, rev, transitionSeq: seq };
        await remember(tx, req.commandId, result, at);
        return { kind: 'done', result };
      });
      if (out.kind === 'rejected') return reject(req.actor, req.taskId, req.commandId, out.reason, out.state, out.rev);
      return out.result as never;
    },

    async get({ id }) {
      const row = await storage.transaction((tx) => tx.get('tasks', id));
      return row ? view(row) : null;
    },

    async find({ states, dueBy, limit }) {
      const rows = await storage.transaction((tx) =>
        tx.find('tasks', {
          where: states ? { state: { in: states } } : undefined,
          orderBy: [{ field: 'createdAt', dir: 'asc' }],
          limit: dueBy ? 1000 : limit,
        }),
      );
      const tasks = rows.map(view).filter((t) => !dueBy || t.nextRunAt === null || t.nextRunAt <= dueBy);
      return tasks.slice(0, limit);
    },

    async transitions({ taskId }) {
      return (await storage.transaction((tx) => tx.find('transitions', { where: { taskId }, orderBy: [{ field: 'seq' }] }))) as never;
    },

    async events({ afterSeq, limit }) {
      return (await storage.transaction((tx) => tx.read('events', afterSeq, limit))) as never;
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },

    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };

  return { handlers };
}
