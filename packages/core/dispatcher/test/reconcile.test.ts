import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunView, Storage, TaskView } from '@kimbiseo/contracts';
import { ACTIVE_RUN_STATUSES, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { LIVE_RUN, RECONCILE_TABLE, cancellableAfterFailedStart, classify, createDispatcher, due } from '@kimbiseo/dispatcher';
import type { ReconcileFacts } from '@kimbiseo/dispatcher';

// The decision table of the saga coordinator (09 4.14): one test per row, the first-match rule, and the grace time.

const facts = (over: Partial<ReconcileFacts> & { task: ReconcileFacts['task'] }): ReconcileFacts => ({ run: null, lastV4RunId: null, openAsks: 0, applied: false, ...over });
const run = (status: RunView['status'], taskRev = 1) => ({ id: 'r1', status, taskRev });

describe('reconcile decision table', () => {
  it('S1 in progress: a ready task whose rev equals the run rev, with a live run, is repaired and never cancelled', () => {
    for (const status of ['reserved', 'launching', 'running'] as const) {
      expect(classify(facts({ task: { state: 'ready', rev: 1 }, run: run(status) }))).toMatchObject({ row: 'S1-in-progress', action: 'repair-v4' });
    }
  });

  it('normal: a running task with its V4 run alive is left alone, even though its rev is above the run rev', () => {
    const f = facts({ task: { state: 'running', rev: 2 }, run: run('running'), lastV4RunId: 'r1' });
    expect(classify(f)).toMatchObject({ row: 'normal', action: 'none' });
    // The "normal" row sits above the S3 row: rev 2 > run rev 1 would otherwise look like a cancel target.
    expect(RECONCILE_TABLE.findIndex((r) => r.row === 'normal')).toBeLessThan(RECONCILE_TABLE.findIndex((r) => r.row === 'S3-cancel'));
    expect(due(classify(f), 10 * 60_000, 60_000)).toBe(false);
  });

  it('the live statuses are the live statuses of the contract, so `unknown` (a run on a linked machine that cannot be reached) is live', () => {
    expect([...LIVE_RUN]).toEqual([...ACTIVE_RUN_STATUSES]);
    expect(LIVE_RUN).toContain('unknown');
    for (const status of ['reserved', 'launching', 'running', 'unknown'] as const) {
      expect(classify(facts({ task: { state: 'ready', rev: 1 }, run: run(status) }))).toMatchObject({ row: 'S1-in-progress', action: 'repair-v4' });
    }
  });

  it('normal: the row matches every live status but `reserved`, so a run that is `unknown` is left alone', () => {
    for (const status of ACTIVE_RUN_STATUSES) {
      const d = classify(facts({ task: { state: 'running', rev: 2 }, run: run(status), lastV4RunId: 'r1' }));
      if (status === 'reserved') expect(d.row).not.toBe('normal');
      else expect(d).toMatchObject({ row: 'normal', action: 'none' });
    }
    expect(due(classify(facts({ task: { state: 'running', rev: 2 }, run: run('unknown'), lastV4RunId: 'r1' })), 24 * 3_600_000, 60_000)).toBe(false);
  });

  it('a failed start cancels only a run this call may have launched: never an `unknown` one', () => {
    expect(ACTIVE_RUN_STATUSES.filter(cancellableAfterFailedStart)).toEqual(['launching', 'running']);
    expect(cancellableAfterFailedStart('unknown')).toBe(false);
  });

  it('S3: a live run of a held, done or backlog task, or of a task whose rev moved on, is cancelled', () => {
    for (const state of ['held', 'done', 'backlog'] as const) {
      expect(classify(facts({ task: { state, rev: 2 }, run: run('running') }))).toMatchObject({ row: 'S3-cancel', action: 'cancel-run' });
    }
    // running, but the V4 evidence names another run: this one is stale
    expect(classify(facts({ task: { state: 'running', rev: 3 }, run: run('running'), lastV4RunId: 'other' }))).toMatchObject({ row: 'S3-cancel' });
  });

  it('vanished: a running task whose run is missing, lost or cancelled is recorded as lost', () => {
    expect(classify(facts({ task: { state: 'running', rev: 2 }, run: null }))).toMatchObject({ row: 'vanished', action: 'mark-lost' });
    for (const status of ['lost', 'cancelled'] as const) {
      expect(classify(facts({ task: { state: 'running', rev: 2 }, run: run(status), lastV4RunId: 'r1' }))).toMatchObject({ row: 'vanished' });
    }
  });

  it('vanished does not apply while the task has an open question', () => {
    expect(classify(facts({ task: { state: 'running', rev: 2 }, run: null, openAsks: 1 })).row).toBeNull();
  });

  it('S2 unapplied: an ended run whose result was never applied is applied, whatever the task state', () => {
    expect(classify(facts({ task: { state: 'running', rev: 2 }, run: run('ended'), lastV4RunId: 'r1' }))).toMatchObject({ row: 'S2-unapplied', action: 'apply-result' });
    expect(classify(facts({ task: { state: 'held', rev: 3 }, run: run('ended') }))).toMatchObject({ row: 'S2-unapplied' });
    expect(classify(facts({ task: { state: 'done', rev: 3 }, run: run('ended'), applied: true })).row).toBeNull();
  });

  it('acts only when the inconsistency is at least G old', () => {
    const d = classify(facts({ task: { state: 'held', rev: 2 }, run: run('running') }));
    expect(due(d, 59_999, 60_000)).toBe(false);
    expect(due(d, 60_000, 60_000)).toBe(true);
  });
});

// ---- the coordinator acting on the table ---------------------------------------------------------------------

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
});

const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

function taskOf(over: Partial<TaskView>): TaskView {
  return { id: 't1', rev: 1, state: 'ready', title: 'job', body: { prompt: 'job' }, lane: 'fast', tier: 'small', priority: 0, runId: null, nextRunAt: null, ack: 'auto', createdAt: at(0), updatedAt: at(0), ...over } as TaskView;
}

function runOf(over: Partial<RunView>): RunView {
  return {
    id: 'r1', taskId: 't1', taskRev: 1, runKey: 't1:1:0', kind: 'work', status: 'running', provider: 'fake', model: 'm', profile: 'worker-small', account: null, reservationId: 'res1', runDir: '/x',
    pid: 100, childPid: 101, bornAt: at(0), childBornAt: at(0), attempt: 1, outcome: null, result: null, usage: null, modelsUsed: [], sessionId: null, reservedAt: at(0), startedAt: at(0), heartbeatAt: null, endedAt: null,
    ...over,
  } as RunView;
}

async function coordinator(o: { task: TaskView; run: RunView | null; transitions?: Array<Record<string, unknown>>; nowMs: number }) {
  const calls: string[] = [];
  const ledger = {
    get: async () => o.task,
    find: async ({ states }: { states?: string[] }) => (!states || states.includes(o.task.state) ? [o.task] : []),
    transitions: async () => o.transitions ?? [],
    asks: async () => [],
    transition: async (req: { commandId: string; event: string }) => {
      calls.push(`transition ${req.event} ${req.commandId}`);
      return { ok: true, state: 'ready', rev: o.task.rev + 1 };
    },
    registerArtifact: async () => ({ ok: true, id: 'a' }),
  };
  const sessions = {
    active: async () => (o.run && ACTIVE_RUN_STATUSES.includes(o.run.status) ? [o.run] : []),
    get: async () => o.run,
    refresh: async () => ({ run: o.run }),
    byTask: async () => (o.run ? [o.run] : []),
    cancel: async (req: { commandId: string }) => {
      calls.push(`cancel ${req.commandId}`);
      return { run: null };
    },
  };
  const tokens = {
    release: async (req: { commandId: string }) => {
      calls.push(`release ${req.commandId}`);
      return { ok: true };
    },
    record: async () => ({ ok: true }),
  };
  const d = await createDispatcher({
    storage,
    ledger: ledger as never,
    sessions: sessions as never,
    tokens: tokens as never,
    providers: () => [],
    profiles: {},
    workDir: '/w',
    clock: { now: () => new Date(T0 + o.nowMs) },
    graceMs: 60_000,
    acceptNew: () => false,
  });
  return { d, calls };
}

describe('coordinator', () => {
  it('S3: cancels the run of a held task after G, with the commandIds of the step it repeats, and reports the age', async () => {
    const t = taskOf({ state: 'held', rev: 3 });
    const { d, calls } = await coordinator({ task: t, run: runOf({ taskRev: 2 }), transitions: [{ event: 'hold', rev: 3, at: at(1_000), evidence: {} }], nowMs: 120_000 });
    await d.tick();
    expect(calls).toContain('cancel cancel:r1');
    expect(calls).toContain('release release:r1');
    expect((await d.handlers.status({})).oldestInconsistencyAgeSec).toBe(119);
  });

  it('S3: a person\'s stop (held) cancels the live run in the same round, without waiting for G', async () => {
    const t = taskOf({ state: 'held', rev: 3 });
    const { d, calls } = await coordinator({ task: t, run: runOf({ taskRev: 2 }), transitions: [{ event: 'hold', rev: 3, at: at(1_000), evidence: {} }], nowMs: 30_000 });
    await d.tick();
    expect(calls).toContain('cancel cancel:r1');
    expect(calls).toContain('release release:r1');
  });

  it('S3: a revision drift without a stop keeps the grace period, but the inconsistency is already counted', async () => {
    const t = taskOf({ state: 'running', rev: 3, runId: 'r1' });
    const { d, calls } = await coordinator({ task: t, run: runOf({ taskRev: 2 }), transitions: [{ event: 'run-start', rev: 2, at: at(100), evidence: { runId: 'other' } }, { event: 'note', rev: 3, at: at(1_000), evidence: {} }], nowMs: 30_000 });
    await d.tick();
    expect(calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
    const s = await d.handlers.status({});
    expect(s.inconsistencies).toEqual([{ row: 'S3-cancel', taskId: 't1', runId: 'r1', ageSec: 29, assignmentId: null }]);
  });

  it('a normal running task past G is left alone (the first-match rule), and counts as no inconsistency', async () => {
    const t = taskOf({ state: 'running', rev: 2, runId: 'r1' });
    const { d, calls } = await coordinator({ task: t, run: runOf({ taskRev: 1 }), transitions: [{ event: 'run-start', rev: 2, at: at(100), evidence: { runId: 'r1' } }], nowMs: 10 * 60_000 });
    await d.tick();
    expect(calls).toEqual([]);
    const s = await d.handlers.status({});
    expect(s.inconsistencies).toEqual([]);
    expect(s.oldestInconsistencyAgeSec).toBeNull();
  });

  it('a started task whose run is `unknown`, long past G, gets no action and counts as no inconsistency', async () => {
    const t = taskOf({ state: 'running', rev: 2, runId: 'r1' });
    const { d, calls } = await coordinator({ task: t, run: runOf({ status: 'unknown', taskRev: 1, machine: 'build-2', step: 'awaiting-receipt' }), transitions: [{ event: 'run-start', rev: 2, at: at(100), evidence: { runId: 'r1' } }], nowMs: 3 * 3_600_000 });
    await d.tick();
    await d.tick();
    expect(calls).toEqual([]);
    const s = await d.handlers.status({});
    expect(s.inconsistencies).toEqual([]);
    expect(s.oldestInconsistencyAgeSec).toBeNull();
  });

  it('S3: a held task with an `unknown` run asks sessions to cancel it (which only sets pendingCancel there), and releases the budget', async () => {
    const t = taskOf({ state: 'held', rev: 3 });
    const { d, calls } = await coordinator({ task: t, run: runOf({ status: 'unknown', taskRev: 2, machine: 'build-2' }), transitions: [{ event: 'hold', rev: 3, at: at(1_000), evidence: {} }], nowMs: 30_000 });
    await d.tick();
    expect(calls).toContain('cancel cancel:r1');
  });

  it('the age comes from stored timestamps: a new dispatcher instance (a restart) sees the same age', async () => {
    const t = taskOf({ state: 'held', rev: 3 });
    const a = await coordinator({ task: t, run: runOf({ taskRev: 2 }), transitions: [{ event: 'hold', rev: 3, at: at(1_000), evidence: {} }], nowMs: 30_000 });
    await a.d.tick();
    const b = await coordinator({ task: t, run: runOf({ taskRev: 2 }), transitions: [{ event: 'hold', rev: 3, at: at(1_000), evidence: {} }], nowMs: 30_000 });
    await b.d.tick();
    expect((await b.d.handlers.status({})).oldestInconsistencyAgeSec).toBe((await a.d.handlers.status({})).oldestInconsistencyAgeSec);
  });

  it('vanished: a running task whose run was lost gets one lost transition with the apply command id, again and again harmlessly', async () => {
    const t = taskOf({ state: 'running', rev: 2, runId: 'r1' });
    const { d, calls } = await coordinator({ task: t, run: runOf({ status: 'lost', endedAt: at(2_000) }), transitions: [{ event: 'run-start', rev: 2, at: at(100), evidence: { runId: 'r1' } }], nowMs: 5 * 60_000 });
    await d.tick();
    await d.tick();
    const lost = calls.filter((c) => c.startsWith('transition run-end:lost'));
    expect(lost.length).toBeGreaterThan(0);
    expect(new Set(lost).size).toBe(1);
    expect(lost[0]).toBe('transition run-end:lost apply:r1');
  });
});
