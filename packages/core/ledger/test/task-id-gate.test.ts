import { afterEach, describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, schemaCollection, systemClock } from '@kimbiseo/contracts';
import type { CollectionSchema, Storage } from '@kimbiseo/contracts';
import { client, createDatabaseStorage, createInprocTransport, fixedClock } from '@kimbiseo/sdk/testing';
import { createLedger, ledgerSchema } from '@kimbiseo/ledger';

// Integration level: it needs the real database plugin, because only that plugin stores a column type that can be asked for.
const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

const AT = '2030-01-01T00:00:00.000Z';

/** The schema as the program before the integer ids declared it: text ids, no serial collection. */
const oldShape = (schema: CollectionSchema[]): CollectionSchema[] =>
  schema.map((c) => {
    const { idKind: _idKind, ...rest } = c;
    return { ...rest, fields: Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, f.type === 'intid' ? { ...f, type: 'string' as const } : f])) };
  });

describe('the ledger and the task id columns', () => {
  it('refuses a pglite database that still has text task ids, and says what to run', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const space = storage.namespace('ledger');
    await space.define([...oldShape(ledgerSchema), schemaCollection]);
    await space.transaction((tx) => tx.insert('_schema', { id: 'ledger', version: 4, appliedAt: AT, appVersion: '0.0.0' }));
    await expect(createLedger({ storage: space, clock: fixedClock(AT, 0) })).rejects.toThrow(/run `kim migrate task-ids`/);
    expect(await space.storedType?.('tasks', 'id')).toBe('text'); // nothing was changed
  });

  it('opens a new install, and numbers the first task 1', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const space = storage.namespace('ledger');
    const ledger = await createLedger({ storage: space, clock: fixedClock(AT, 0) });
    expect(await space.storedType?.('tasks', 'id')).toBe('bigint');
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    expect(await client(ledgerContract, t).get({ id: '1' })).toBeNull();
  });

  it('find by project filters in the database, project is indexed, and the limit counts matching tasks', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const space = storage.namespace('ledger');
    const ledger = await createLedger({ storage: space, clock: fixedClock(AT, 0) });
    await space.transaction(async (tx) => {
      for (const id of ['alpha', 'beta']) await tx.insert('projects', { id, title: id, status: 'active', goal: {}, settings: {} });
    });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const c = client(ledgerContract, t);
    const made: string[] = [];
    for (const [i, project] of ['alpha', 'beta', 'beta', 'beta'].entries()) {
      const r = await c.create({ commandId: `c${i}`, title: `t${i}`, body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto', project } as never);
      if (!r.ok) throw new Error(`create refused: ${r.reason}`);
      made.push(r.id);
    }
    // A project filter without states must pass the strict-index rule of the database plugin: the column is indexed.
    expect(ledgerSchema.find((x) => x.name === 'tasks')?.indexes).toContainEqual(['project']);
    const found = await c.find({ project: 'alpha', limit: 1 });
    expect(found.map((x) => x.id)).toEqual([made[0]]); // older than three beta tasks, still found with limit 1
    expect((await c.find({ project: 'beta', states: ['ready'], limit: 10 })).length).toBe(3);
  });
});
