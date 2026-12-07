import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { RECONCILE_TABLE, classify, createDispatcher, due } from '@kimbiseo/dispatcher';
import type { ReconcileFacts } from '@kimbiseo/dispatcher';

// The S5 row of the coordinator's decision table (core 4.14): an unfinished chat assignment has no task and no run.

const facts = (over: Partial<ReconcileFacts>): ReconcileFacts => ({ task: null, run: null, assignment: null, lastV4RunId: null, openAsks: 0, applied: false, ...over });

describe('S5 row of the decision table', () => {
  it('an intent row that is still assigning, with no task and no run, is continued', () => {
    const d = classify(facts({ assignment: { state: 'assigning' } }));
    expect(d).toMatchObject({ row: 'S5-unfinished', action: 'continue-assign' });
    expect(d.def?.inconsistent).toBe(true);
    expect(d.def?.ageBasis).toBe('assignment.at');
  });

  it('a finished or cancelled intent row is no inconsistency', () => {
    for (const state of ['done', 'cancelled'] as const) expect(classify(facts({ assignment: { state } })).row).toBeNull();
  });

  it('facts of a task never match the S5 row, and facts of an assignment never match a task row (the first-match rule holds)', () => {
    expect(classify(facts({ task: { state: 'ready', rev: 1 }, assignment: { state: 'assigning' } })).row).toBeNull();
    expect(classify(facts({ task: { state: 'held', rev: 2 }, run: { id: 'r1', status: 'running', taskRev: 1 } })).row).toBe('S3-cancel');
    const rows = RECONCILE_TABLE.filter((r) => r.matches(facts({ assignment: { state: 'assigning' } })));
    expect(rows.map((r) => r.row)).toEqual(['S5-unfinished']);
  });

  it('is acted on only when the row is at least G old', () => {
    const d = classify(facts({ assignment: { state: 'assigning' } }));
    expect(due(d, 59_999, 60_000)).toBe(false);
    expect(due(d, 60_000, 60_000)).toBe(true);
  });
});

// ---- the coordinator with a tracker ----------------------------------------------------------------------------

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
});

const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

interface Row {
  id: string;
  commandId: string;
  tracker: string;
  externalId: string;
  via: string;
  state: 'assigning' | 'done' | 'cancelled';
  at: string;
  taskId: string | null;
  reason: string | null;
}

const row = (over: Partial<Row> = {}): Row => ({ id: 'take:1', commandId: 'take:1', tracker: 'fake', externalId: 'EXT-1', via: 'cli:take:1', state: 'assigning', at: at(0), taskId: null, reason: null, ...over });

async function coordinator(o: { rows: Row[]; nowMs: number; failSync?: boolean; failAssign?: boolean; failRead?: boolean; withTracker?: boolean }) {
  const calls: string[] = [];
  const tracker = {
    sync: async () => {
      calls.push('sync');
      if (o.failSync) throw new Error('the tracker is down');
      return { pulled: 0, pushed: 0, applied: 0, failures: 0, conflicts: 0, recovered: 0 };
    },
    assignments: async ({ state }: { state?: string }) => {
      calls.push('assignments');
      if (o.failRead) throw new Error('cannot read');
      return o.rows.filter((r) => !state || r.state === state);
    },
    assign: async (req: { commandId: string; tracker: string; externalId: string; via: string }) => {
      calls.push(`assign ${req.commandId} ${req.tracker} ${req.externalId} ${req.via}`);
      if (o.failAssign) throw new Error('the plugin timed out');
      return { ok: true as const, taskId: 't1', linkId: 'fake:EXT-1' };
    },
  };
  const ledger = { get: async () => null, find: async () => [], transitions: async () => [], asks: async () => [], transition: async () => ({ ok: true }) };
  const sessions = { active: async () => [], get: async () => null, refresh: async () => ({ run: null }), byTask: async () => [], cancel: async () => ({ run: null }) };
  const tokens = { release: async () => ({ ok: true }), record: async () => ({ ok: true }) };
  const d = await createDispatcher({
    storage,
    ledger: ledger as never,
    sessions: sessions as never,
    tokens: tokens as never,
    ...(o.withTracker === false ? {} : { tracker: tracker as never }),
    providers: () => [],
    profiles: {},
    workDir: '/w',
    clock: { now: () => new Date(T0 + o.nowMs) },
    graceMs: 60_000,
    acceptNew: () => false,
  });
  return { d, calls };
}

describe('coordinator, S5', () => {
  it('before G it only counts the row: the status shows it with no task and the intent id, and nothing is sent', async () => {
    const { d, calls } = await coordinator({ rows: [row()], nowMs: 30_000 });
    await d.tick();
    expect(calls.filter((c) => c.startsWith('assign '))).toEqual([]);
    const s = await d.handlers.status({});
    expect(s.inconsistencies).toEqual([{ row: 'S5-unfinished', taskId: null, runId: null, ageSec: 30, assignmentId: 'take:1' }]);
    expect(s.oldestInconsistencyAgeSec).toBe(30);
  });

  it('after G it sends the same assign again with the row\'s own command id, tracker, external id and via, round after round', async () => {
    const { d, calls } = await coordinator({ rows: [row()], nowMs: 120_000 });
    await d.tick();
    await d.tick();
    const sent = calls.filter((c) => c.startsWith('assign '));
    expect(sent).toEqual(['assign take:1 fake EXT-1 cli:take:1', 'assign take:1 fake EXT-1 cli:take:1']);
  });

  it('a finished or cancelled row is left alone and is not an inconsistency', async () => {
    const { d, calls } = await coordinator({ rows: [row({ state: 'done', taskId: 't1' }), row({ id: 'take:2', commandId: 'take:2', state: 'cancelled', reason: 'closed' })], nowMs: 10 * 60_000 });
    await d.tick();
    expect(calls.filter((c) => c.startsWith('assign '))).toEqual([]);
    expect((await d.handlers.status({})).inconsistencies).toEqual([]);
  });

  it('the age comes from the stored time of the intent row: a new dispatcher (a restart) sees the same age', async () => {
    const a = await coordinator({ rows: [row()], nowMs: 45_000 });
    await a.d.tick();
    const b = await coordinator({ rows: [row()], nowMs: 45_000 });
    await b.d.tick();
    expect((await b.d.handlers.status({})).oldestInconsistencyAgeSec).toBe(45);
    expect((await a.d.handlers.status({})).oldestInconsistencyAgeSec).toBe(45);
  });

  it('a plugin that fails when the row is continued does not stop the round: the row is looked at again in the next one', async () => {
    const { d, calls } = await coordinator({ rows: [row()], nowMs: 120_000, failAssign: true });
    await expect(d.tick()).resolves.toBeDefined();
    await d.tick();
    expect(calls.filter((c) => c.startsWith('assign ')).length).toBe(2);
    expect((await d.handlers.status({})).inconsistencies).toHaveLength(1);
  });

  it('a tracker whose round fails, or whose assignments cannot be read, never stops the dispatcher round', async () => {
    const a = await coordinator({ rows: [row()], nowMs: 120_000, failSync: true });
    await expect(a.d.tick()).resolves.toBeDefined();
    const b = await coordinator({ rows: [row()], nowMs: 120_000, failRead: true });
    await expect(b.d.tick()).resolves.toBeDefined();
    expect(b.calls.filter((c) => c.startsWith('assign '))).toEqual([]);
  });

  it('one synchronization per round, before the coordinator reads the intent rows', async () => {
    const { d, calls } = await coordinator({ rows: [], nowMs: 0 });
    await d.tick();
    expect(calls.slice(0, 2)).toEqual(['sync', 'assignments']);
  });

  it('without a tracker the dispatcher knows nothing about assignments', async () => {
    const { d, calls } = await coordinator({ rows: [row()], nowMs: 120_000, withTracker: false });
    await d.tick();
    expect(calls).toEqual([]);
    expect((await d.handlers.status({})).inconsistencies).toEqual([]);
  });
});
