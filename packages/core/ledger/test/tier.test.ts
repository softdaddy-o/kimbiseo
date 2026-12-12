import { describe, expect, it } from 'vitest';
import { USER, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { T0 } from './helpers.js';

// V32: the owner or a coordinator sets the tier of a task. A session is refused; a task that a run holds keeps its tier.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: GUID, credentialId: 'c1' };
const coordinator: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c2' };

async function boot() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(T0, 0), ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  let n = 0;
  const host = client(ledgerContract, t);
  const cid = () => `cmd-${++n}`;
  const as = (p: Principal) => client(ledgerContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) });
  const r = await host.create({ commandId: cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
  if (!r.ok) throw new Error(r.reason);
  const set = (p: Principal, tier: 'small' | 'large') => as(p).setTier({ commandId: cid(), taskId: r.id, actor: 'user', tier, reason: 'needs more time' });
  return { host, id: r.id, set };
}

describe('V32 set-tier', () => {
  it('the owner sets it: value, one note, one event, no rev change; the same value again changes nothing', async () => {
    const h = await boot();
    const before = (await h.host.get({ id: h.id }))!;
    const r = await h.set(USER, before.tier === 'small' ? 'large' : 'small');
    expect(r).toMatchObject({ ok: true });
    const after = (await h.host.get({ id: h.id }))!;
    expect(after.tier).not.toBe(before.tier);
    expect(after.rev).toBe(before.rev);
    expect((await h.host.thread({ taskId: h.id })).map((e) => e.kind)).toEqual(['note']);
    expect((await h.host.transitions({ taskId: h.id })).at(-1)).toMatchObject({ rule: 'V32', event: 'set-tier' });
    expect(await h.set(coordinator, after.tier)).toMatchObject({ ok: true });
    expect(await h.host.thread({ taskId: h.id })).toHaveLength(1);
  });

  it('a session is refused with not-owner', async () => {
    const h = await boot();
    expect(await h.set(session, 'large')).toMatchObject({ ok: false, reason: 'not-owner' });
  });
});
