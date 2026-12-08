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

describe('a database made by an older program', () => {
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
