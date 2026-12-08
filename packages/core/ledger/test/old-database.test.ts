import { afterEach, describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, schemaCollection, systemClock } from '@kimbiseo/contracts';
import type { Storage } from '@kimbiseo/contracts';
import { client, createDatabaseStorage, createInprocTransport, fixedClock } from '@kimbiseo/sdk/testing';
import { createLedger, ledgerSchema } from '@kimbiseo/ledger';

// Integration level (integration.json): it needs the real database plugin, because only that plugin keeps an enum CHECK on a column.
const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

const AT = '2030-01-01T00:00:00.000Z';

/** A ledger namespace as an older program left it: `_schema` version 1 and a `thread.kind` CHECK with the given list. */
async function oldDatabase(kinds: string[], rows: Array<{ kind: string; text: string }> = []) {
  const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
  open.push(storage);
  const space = storage.namespace('ledger');
  await space.define(ledgerSchema.map((c) => (c.name === 'thread' ? { ...c, fields: { ...c.fields, kind: { type: 'string' as const, enum: kinds } } } : c)));
  await space.define([schemaCollection]);
  await space.transaction(async (tx) => {
    await tx.insert('_schema', { id: 'ledger', version: 1, appliedAt: AT, appVersion: '0.0.0' });
    await tx.insert('imports', { id: JSON.stringify(['legacy', 'OLD']), taskId: 'x', importedRev: 1, entries: [], artifacts: [], at: AT });
    for (const r of rows) await tx.append('thread', { taskId: 'T', at: AT, by: 'u', kind: r.kind, text: r.text, runId: null });
  });
  return space;
}

const open2 = async (space: Storage) => {
  const ledger = await createLedger({ storage: space, clock: fixedClock(AT, 0) });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  return client(ledgerContract, t);
};

const NEW_TASK_FIELDS = ['kind', 'milestone', 'spec', 'specRev', 'specState', 'pin'];

/** A ledger namespace as the program before SP1 left it: no specification columns, `asks.taskId` NOT NULL, and no `spec_gap` in the `asks.kind` list. */
async function preSpecDatabase() {
  const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
  open.push(storage);
  const space = storage.namespace('ledger');
  const without = (fields: Record<string, unknown>, names: string[]) => Object.fromEntries(Object.entries(fields).filter(([k]) => !names.includes(k)));
  await space.define(
    ledgerSchema.map((c) => {
      if (c.name === 'tasks') return { ...c, fields: without(c.fields, NEW_TASK_FIELDS) } as typeof c;
      if (c.name === 'milestones') return { ...c, fields: without(c.fields, ['spec', 'specRev', 'specState', 'pin']) } as typeof c;
      if (c.name === 'asks') return { ...c, fields: { ...without(c.fields, ['ownerKind', 'ownerId']), taskId: { type: 'string' as const }, kind: { type: 'string' as const, enum: ['direction', 'decision', 'user_action', 'result_review'] } } } as typeof c;
      return c;
    }),
  );
  await space.define([schemaCollection]);
  await space.transaction(async (tx) => {
    await tx.insert('_schema', { id: 'ledger', version: 2, appliedAt: AT, appVersion: '0.0.0' });
    await tx.insert('projects', { id: 'alpha', title: 'Alpha', status: 'active', goal: {}, settings: {} });
    await tx.insert('milestones', { id: 'm1', projectId: 'alpha', order: 1, status: 'active', goal: {}, dependsOn: [] });
    await tx.insert('tasks', { id: 'old-1', state: 'ready', rev: 1, lane: 'normal', priority: 500, title: 'old task', body: {}, ack: 'auto', tier: 'small', nextStep: null, nextRunAt: null, blockedBy: [], needs: [], project: 'alpha', origin: 'local', heldFrom: null, heldAt: null, importOutcome: null, holdUntil: null, runId: null, createdAt: AT, updatedAt: AT });
  });
  return space;
}

describe('a database made by an older program', () => {
  it('is migrated to version 3: an old task reads as micro, a milestone can own a spec_gap question, and the specification can be written', async () => {
    const space = await preSpecDatabase();
    const c = await open2(space);
    expect(await c.get({ id: 'old-1' })).toMatchObject({ kind: 'default', milestone: null, spec: null, specRev: 0, specState: 'draft', pin: null });
    expect((await c.milestones({ projectId: 'alpha' }))[0]).toMatchObject({ spec: null, specRev: 0, specState: 'draft' });
    // `spec_gap` is in the CHECK of `asks.kind` now, and `asks.taskId` may be null.
    await space.transaction((tx) =>
      tx.insert('asks', { id: 'g1', taskId: null, kind: 'spec_gap', ownerKind: 'milestone', ownerId: 'm1', subject: 'spec-gap:1', question: 'q', options: [], recommend: null, reversible: true, status: 'open', createdAt: AT, answeredAt: null, answer: null, answeredBy: null, fromWait: null }),
    );
    expect((await c.asks({ status: 'open' }))[0]).toMatchObject({ id: 'g1', taskId: null, kind: 'spec_gap', ownerKind: 'milestone', ownerId: 'm1' });
    expect(await c.setSpec({ commandId: 'c1', ownerKind: 'task', ownerId: 'old-1', spec: { goal: 'now it has one' }, expectSpecRev: 0, actor: 'user' })).toMatchObject({ ok: true, specRev: 1 });
    expect((await c.healthSignals({}))[0]).toMatchObject({ level: 'ok', value: 0 });
    // The old question kinds still work for a task.
    expect(await c.putMilestone({ commandId: 'c2', id: 'm1', projectId: 'alpha', order: 1, status: 'done' })).toMatchObject({ ok: true });
    expect((await c.asks({}))[0]).toMatchObject({ id: 'g1', status: 'cancelled' });
  });


  it('is migrated to version 2 and accepts a V2 history import with the new thread kinds', async () => {
    const space = await oldDatabase(['comment', 'note', 'system']);
    const c = await open2(space);
    expect((await space.transaction((tx) => tx.get('imports', JSON.stringify(['legacy', 'OLD']))))?.profile).toBe('full');
    const e = (kind: string, minute: number) => ({ at: `2029-06-01T09:0${minute}:00.000Z`, by: 'worker', kind: kind as 'comment', text: `${kind} entry` });
    const r = await c.importTask({
      commandId: 'c1',
      source: 'legacy',
      sourceId: 'L-1',
      title: 'done task',
      state: 'done',
      portableVersion: 2,
      importOutcome: 'succeeded',
      createdAt: '2029-05-01T08:00:00.000Z',
      updatedAt: '2029-06-02T10:00:00.000Z',
      thread: [e('comment', 0), e('decision', 1), e('result', 2)],
    });
    expect(r).toMatchObject({ ok: true, profile: 'history', threadAdded: 2 });
    expect((await c.thread({ taskId: (r as { id: string }).id })).map((x) => x.kind)).toEqual(['decision', 'result']);
    expect((await c.healthSignals({}))[0]).toMatchObject({ level: 'ok', value: 0 });
  });

  it('reports warn on the health signal while a stored row holds a thread kind outside the current list', async () => {
    const space = await oldDatabase(['comment', 'note', 'system', 'legacy-kind'], [{ kind: 'legacy-kind', text: 'old' }]);
    const c = await open2(space);
    const [signal] = await c.healthSignals({});
    expect(signal).toMatchObject({ name: 'ledger.enum_check_pending', level: 'warn', value: 1 });
    expect(signal?.reason).toMatch(/thread\.kind/);
  });
});
