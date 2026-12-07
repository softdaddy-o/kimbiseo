import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { createOutbox, nullLogger, parseTraceInputs, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage as createStorage, fixedClock } from '@kimbiseo/sdk/testing';
import { traceContract } from '@kimbiseo/contracts';
import { createTrace } from '@kimbiseo/trace';
import type { OutboxSource } from '@kimbiseo/trace';

let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

async function moduleOutbox(name: string) {
  const ns = storage.namespace(name);
  await ns.define([traceOutboxSchema]);
  const outbox = createOutbox(ns, fixedClock('2030-01-01T00:00:00.000Z', 1000));
  const source: OutboxSource = {
    traceOutbox: async (req) => (await outbox.read(req.afterSeq, req.limit)) as never,
    traceAck: async (req) => outbox.ack(req.uptoSeq),
  };
  return { ns, outbox, source };
}

/** A `dispatcher.rounds.window` input that matches its schema, with `n` rounds. */
const WINDOW = (n: number) => ({ windowStart: '2030-01-01T00:00:00.000Z', windowMs: 300000, n, p50Ms: 1, p95Ms: 1, maxMs: 1, maxGapMs: 0, stages: { settle: { p95Ms: 1, maxMs: 1 }, tracker: { p95Ms: 1, maxMs: 1 }, reconcile: { p95Ms: 1, maxMs: 1 }, schedules: { p95Ms: 1, maxMs: 1 }, start: { p95Ms: 1, maxMs: 1 }, afterTick: { p95Ms: 1, maxMs: 1 } }, skipped: {}, started: 0, discarded: 0 });

describe('trace', () => {
  it('pulls module outboxes once, keeps them in time order and trims the outboxes', async () => {
    const a = await moduleOutbox('alpha');
    const b = await moduleOutbox('beta');
    await a.outbox.recordAlone({ component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'user', taskId: 'T1', reason: 'V1' });
    await b.outbox.recordAlone({ component: 'sessions', kind: 'action', name: 'sessions.run.started', actor: 'sessions', taskId: 'T1', runId: 'R1' });
    await a.outbox.recordAlone({ component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'dispatcher', taskId: 'T2' });

    const trace = await createTrace({ storage: storage.namespace('trace'), sources: { alpha: a.source, beta: b.source } });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(traceContract, trace.handlers);
    const c = client(traceContract, t);

    expect(await trace.pull()).toBe(3);
    expect(await trace.pull()).toBe(0);
    const forT1 = await c.query({ taskId: 'T1' });
    expect(forT1.map((e) => e.name)).toEqual(['ledger.transition.applied', 'sessions.run.started']);
    expect(forT1[0]!.at <= forT1[1]!.at).toBe(true);
    expect((await c.query({ runId: 'R1' })).map((e) => e.component)).toEqual(['sessions']);
    expect(await a.ns.transaction((tx) => tx.read('trace_outbox', 0, 10))).toHaveLength(0);

    await a.outbox.recordAlone({ component: 'ledger', kind: 'failure', name: 'ledger.transition.rejected', actor: 'user', taskId: 'T1' });
    expect((await c.pull({})).pulled).toBe(1);
    expect((await c.query({ taskId: 'T1', kind: 'failure' })).map((e) => e.name)).toEqual(['ledger.transition.rejected']);
  });

  it('does not let one unreadable module stop the others', async () => {
    const good = await moduleOutbox('good');
    await good.outbox.recordAlone({ component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'user', taskId: 'T9' });
    const broken: OutboxSource = {
      traceOutbox: async () => {
        throw new Error('down');
      },
      traceAck: async () => undefined,
    };
    const trace = await createTrace({ storage: storage.namespace('trace'), sources: { broken, good: good.source } });
    expect(await trace.pull()).toBe(1);
  });

  it('rejects names and components outside the closed lists', async () => {
    const a = await moduleOutbox('alpha');
    await expect(a.ns.transaction((tx) => a.outbox.record(tx, { component: 'ledger', kind: 'action', name: 'ledger.made.up' as never, actor: 'x' }))).rejects.toThrow();
    await expect(a.ns.transaction((tx) => a.outbox.record(tx, { component: 'Elsewhere', kind: 'action', name: 'ledger.transition.applied', actor: 'x' }))).rejects.toThrow();
  });

  it('redacts secrets before they reach the outbox', async () => {
    const a = await moduleOutbox('alpha');
    await a.outbox.recordAlone({ component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'x', inputs: { apiKey: 'sk-abcdefghijklmnopqrstuvwxyz', note: 'ok' } });
    const row = (await a.outbox.read(0, 1))[0] as { inputs: Record<string, string> };
    expect(row.inputs.apiKey).toBe('[redacted]');
    expect(row.inputs.note).toBe('ok');
  });

  it('prunes what is older than the retention limit and nothing newer, and repeating it is harmless', async () => {
    const a = await moduleOutbox('alpha');
    for (let i = 0; i < 5; i++) await a.outbox.recordAlone({ component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'user', taskId: 'T' + i });
    const trace = await createTrace({ storage: storage.namespace('trace'), sources: { alpha: a.source } });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(traceContract, trace.handlers);
    const c = client(traceContract, t);
    await trace.pull();
    const all = await c.query({});
    expect(all).toHaveLength(5);
    // the test clock ticks one second per event
    const limit = all[3]!.at;
    expect(await c.prune({ olderThan: limit })).toEqual({ removed: 3 });
    expect((await c.query({})).map((e) => e.taskId)).toEqual(['T3', 'T4']);
    expect(await c.prune({ olderThan: limit })).toEqual({ removed: 0 });
    // a pulled event is not pulled again after it was pruned
    expect(await trace.pull()).toBe(0);
  });

  it('the query filters by name and by time, and a name filter returns only that name', async () => {
    const a = await moduleOutbox('alpha');
    const t = await createTrace({ storage, sources: { alpha: a.source } });
    const tt = createInprocTransport({ validateResponses: true });
    tt.mount(traceContract, t.handlers);
    const c = client(traceContract, tt);
    await a.outbox.recordAlone({ component: 'dispatcher', kind: 'action', name: 'dispatcher.rounds.window', actor: 'dispatcher', inputs: WINDOW(1) });
    await a.outbox.recordAlone({ component: 'dispatcher', kind: 'decision', name: 'dispatcher.candidate.skipped', actor: 'dispatcher' });
    await a.outbox.recordAlone({ component: 'dispatcher', kind: 'action', name: 'dispatcher.rounds.window', actor: 'dispatcher', inputs: WINDOW(2) });
    for (const e of [1, 2]) expect(parseTraceInputs('dispatcher.rounds.window', WINDOW(e))).toEqual({ ok: true });
    await t.pull();
    const all = await c.query({ name: 'dispatcher.rounds.window', limit: 100 });
    expect(all.map((e) => (e.inputs as { n: number }).n)).toEqual([1, 2]);
    // the fixed clock moves one second per event: the third event is the only one at or after its own time
    const since = await c.query({ name: 'dispatcher.rounds.window', since: all[1]!.at, limit: 100 });
    expect(since.map((e) => (e.inputs as { n: number }).n)).toEqual([2]);
    expect(await c.query({ name: 'no.such.name', limit: 100 })).toEqual([]);
  });
});
