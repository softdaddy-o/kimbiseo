import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// A change of a milestone's status is recorded with its author; a write that keeps the status records nothing.

describe('putMilestone status event', () => {
  it('writes milestone.status_changed with the actor, old and new status, only when the status changes', async () => {
    const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(T0, 0), ids: sequentialIds('id') });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const host = client(ledgerContract, t);
    await host.putProject({ commandId: 'p', id: 'P', title: 'p', status: 'active', goal: {}, settings: {} } as never);
    const put = (commandId: string, status: 'pending' | 'active' | 'done') => host.putMilestone({ commandId, id: 'P/M1', projectId: 'P', order: 1, status, goal: {}, dependsOn: [], actor: 'user' } as never);
    expect(await put('m1', 'pending')).toMatchObject({ ok: true });
    expect(await put('m2', 'active')).toMatchObject({ ok: true });
    expect(await put('m3', 'active')).toMatchObject({ ok: true });
    const events = (await host.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'milestone.status_changed');
    expect(events.map((e) => [e.actor, e.payload])).toEqual([['user', { from: 'pending', to: 'active' }]]);
  });
});
