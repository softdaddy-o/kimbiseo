import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { VersionError, createOutbox, nullLogger, readSchemaVersion, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import { createTestStorage as createStorage, fixedClock } from '@kimbiseo/sdk/testing';
import { createTrace } from '@kimbiseo/trace';

let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

describe('trace data version', () => {
  it('fresh data is stamped; missing is adopted; newer is refused', async () => {
    const ns = storage.namespace('trace');
    await createTrace({ storage: ns, sources: {} });
    expect(await readSchemaVersion(ns, 'trace')).toBe(1);
    await ns.transaction((tx) => tx.update('_schema', 'trace', { version: 0 }));
    await createTrace({ storage: ns, sources: {} });
    expect(await readSchemaVersion(ns, 'trace')).toBe(1);
    await ns.transaction((tx) => tx.update('_schema', 'trace', { version: 2 }));
    await expect(createTrace({ storage: ns, sources: {} })).rejects.toBeInstanceOf(VersionError);
  });

  it('events carry v from the outbox; a legacy row without v is read; a row of a newer v is kept and skipped', async () => {
    const src = storage.namespace('alpha');
    await src.define([traceOutboxSchema]);
    const outbox = createOutbox(src, fixedClock('2030-01-01T00:00:00.000Z', 1000));
    await outbox.recordAlone({ component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'user', taskId: 'T1' });
    const ns = storage.namespace('trace');
    const trace = await createTrace({
      storage: ns,
      sources: { alpha: { traceOutbox: async (r) => (await outbox.read(r.afterSeq, r.limit)) as never, traceAck: async (r) => outbox.ack(r.uptoSeq) } },
    });
    await trace.pull();
    const base = { at: '2030-01-01T00:00:05.000Z', component: 'ledger', kind: 'action', name: 'ledger.transition.applied', actor: 'user', taskId: 'T1', inputs: {} };
    await ns.transaction(async (tx) => {
      await tx.append('trace', { ...base, src: 'old:1' });
      await tx.append('trace', { ...base, src: 'future:1', v: 99 });
    });
    const stored = await ns.transaction((tx) => tx.read('trace', 0, 10));
    expect(stored.find((r) => String(r.src).startsWith('alpha:'))?.v).toBe(1);
    const got = (await trace.handlers.query({ taskId: 'T1', limit: 10 } as never)) as unknown as Array<{ src?: string }>;
    expect(got).toHaveLength(2);
    expect(stored).toHaveLength(3);
  });
});
