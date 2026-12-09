import { afterEach, describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Spec, Storage } from '@kimbiseo/contracts';
import { client, createDatabaseStorage, createInprocTransport, fixedClock } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';

// Integration level (integration.json): the real database plugin gives a json column back with its keys in its own order (review of SP1, P2-1),
// so a compatible change has to be told from a breaking one by content, not by the order of the keys.
const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

const AT = '2030-01-01T00:00:00.000Z';

const spec = (extra: Spec['exceptions'] = []): Spec => ({
  goal: 'retry a failed sync three times',
  detail: 'add a bounded retry to the sync job',
  successCriteria: [{ id: 'c1', text: 'a failed sync is retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }],
  exceptions: [{ id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true, note: 'a person decides' }, ...(extra ?? [])],
  output: { artifactKind: 'change' },
  budget: { maxTurns: 20, maxMinutes: 60 },
});

describe('the specification on the real database', () => {
  it('an approved full task stays approved when a safe exception row is added, whatever order the database returns the keys in', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(AT, 0) });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const c = client(ledgerContract, t);
    await c.putProject({ commandId: 'p', id: 'alpha', title: 'Alpha', status: 'active' });
    const made = (await c.create({ commandId: 'c1', title: 'change it', actor: 'user', project: 'alpha', spec: spec() })) as { ok: true; id: string };
    expect(await c.setSpec({ commandId: 's1', ownerKind: 'task', ownerId: made.id, spec: spec(), expectSpecRev: 0, actor: 'user', approve: true })).toMatchObject({ ok: true, specState: 'approved' });
    const safe = { id: 'x2', when: { kind: 'timeout' as const }, action: 'retry' as const, reversible: true };
    expect(await c.setSpec({ commandId: 's2', ownerKind: 'task', ownerId: made.id, spec: spec([safe]), expectSpecRev: 0, actor: 'judgment' })).toMatchObject({ ok: true, specRev: 1, specState: 'approved' });
    const risky = { id: 'x3', when: { kind: 'conflict' as const }, action: 'fallback' as const, reversible: false };
    expect(await c.setSpec({ commandId: 's3', ownerKind: 'task', ownerId: made.id, spec: spec([safe, risky]), expectSpecRev: 1, actor: 'judgment' })).toMatchObject({ ok: true, specRev: 2, specState: 'draft' });
  });

  it('a milestone draft is asked once and answered "as recommended" on the real database (items, a null task id, the answer and the approval)', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(AT, 0) });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const c = client(ledgerContract, t);
    await c.putProject({ commandId: 'p', id: 'alpha', title: 'Alpha', status: 'active' });
    await c.putMilestone({ commandId: 'm', id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } });
    expect(await c.specDrafts({ limit: 5 })).toMatchObject([{ ownerKind: 'milestone', ownerId: 'm1', questionsUsed: 0 }]);
    const draft = { goal: 'a failed sync is retried', detail: 'bounded retry', output: { artifactKind: 'result' }, successCriteria: spec().successCriteria, scope: { allow: ['src'], forbid: ['secrets'] } };
    const r = await c.applyJudgment({ commandId: 'j', site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec: draft }] } as never);
    expect(r.results[0]).toMatchObject({ ok: true, outcome: 'asked' });
    const asks = (await c.asks({ status: 'open' })).filter((a) => a.kind === 'spec_gap');
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ taskId: null, ownerKind: 'milestone', ownerId: 'm1' });
    expect(asks[0]!.items!.map((i) => i.path)).toEqual(['budget', 'exceptions.other', 'scope.forbid', 'approve']);
    expect(await c.specDrafts({ limit: 5 })).toEqual([]);
    expect(await c.answerSpecGap({ commandId: 'a', askId: asks[0]!.id, answer: { choice: 'accept-recommended' }, actor: 'user' })).toMatchObject({ ok: true, specState: 'approved' });
    expect((await c.milestones({ projectId: 'alpha' }))[0]).toMatchObject({ specState: 'approved', spec: { budget: { maxTurns: 30, maxMinutes: 120 }, basis: { budget: { source: 'user' } } } });
  });
});
