import { describe, expect, it } from 'vitest';
import { ReadOnlyStorageError, nullLogger, storageReadContract, systemClock } from '@kimbiseo/contracts';
import type { Storage } from '@kimbiseo/contracts';
import { createInprocTransport, createMemoryStorage, readOnlyStorageCases, storageReadHandlers } from '@kimbiseo/sdk/testing';
import { create } from '@kimbiseo/storage-remote';

const ctx = (options: Record<string, unknown>) => ({ id: 'remote', options, clock: systemClock, logger: nullLogger });

/** An owner process (here: a memory storage) that serves its data for reading. */
async function owner(): Promise<{ remote: Storage; owner: Storage }> {
  const owned = await createMemoryStorage();
  const ns = owned.namespace('ledger');
  await ns.define([
    { name: 'tasks', fields: { title: { type: 'string' }, n: { type: 'int' } } },
    { name: 'events', kind: 'log', fields: { text: { type: 'string' } } },
  ]);
  await ns.transaction(async (tx) => {
    await tx.insert('tasks', { id: 't1', title: 'first', n: 1 });
    await tx.insert('tasks', { id: 't2', title: 'second', n: 2 });
    await tx.append('events', { text: 'one' });
    await tx.append('events', { text: 'two' });
  });
  const transport = createInprocTransport({ validateResponses: true });
  transport.mount(storageReadContract, storageReadHandlers(owned));
  return { owner: owned, remote: await create(ctx({ transport })) };
}

describe('storage-remote', () => {
  it('reads what the owner holds, in the same namespace', async () => {
    const { remote, owner: owned } = await owner();
    const ledger = remote.namespace('ledger');
    await ledger.transaction(async (tx) => {
      expect(await tx.get('tasks', 't1')).toEqual({ id: 't1', title: 'first', n: 1 });
      expect(await tx.get('tasks', 'missing')).toBeNull();
      expect((await tx.find('tasks', { where: { n: { gt: 1 } } })).map((r) => r.id)).toEqual(['t2']);
      expect((await tx.find('tasks', { orderBy: [{ field: 'n', dir: 'desc' }], limit: 1 })).map((r) => r.id)).toEqual(['t2']);
      expect((await tx.read('events', 0, 10)).map((r) => r.text)).toEqual(['one', 'two']);
    });
    await remote.close();
    await owned.close();
  });

  it('refuses every write call, and the owner data stays unchanged', async () => {
    const { remote, owner: owned } = await owner();
    const ledger = remote.namespace('ledger');
    const refused = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(ReadOnlyStorageError);
    await refused(ledger.transaction((tx) => tx.insert('tasks', { id: 't3', title: 'x', n: 3 })));
    await refused(ledger.transaction((tx) => tx.update('tasks', 't1', { title: 'changed' })));
    await refused(ledger.transaction((tx) => tx.append('events', { text: 'three' })));
    await refused(ledger.transaction((tx) => tx.trim('events', 1)));
    await refused(ledger.define([{ name: 'more', fields: { v: { type: 'int' } } }]));
    await refused(remote.define([{ name: 'more', fields: { v: { type: 'int' } } }]));
    await owned.namespace('ledger').transaction(async (tx) => {
      expect((await tx.get('tasks', 't1'))?.title).toBe('first');
      expect(await tx.get('tasks', 't3')).toBeNull();
      expect((await tx.read('events', 0, 10)).length).toBe(2);
    });
  });

  it('passes the read-only conformance cases', async () => {
    for (const c of readOnlyStorageCases) await c.run(async () => (await owner()).remote);
  });

  it('needs a transport option', async () => {
    await expect(create(ctx({}))).rejects.toThrow(/transport/);
  });
});
