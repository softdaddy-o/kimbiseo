// The example in README.md, run for real: the ledger with nothing but a memory storage.
import { expect, it } from 'vitest';
import { ledgerContract } from '@kimbiseo/contracts';
import { client, createInprocTransport, createMemoryStorage } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';

it('works alone on a memory storage', async () => {
  const storage = await createMemoryStorage();
  const ledger = await createLedger({ storage: storage.namespace('ledger') });
  const t = createInprocTransport();
  t.mount(ledgerContract, ledger.handlers);
  const kim = client(ledgerContract, t);

  const task = await kim.create({ commandId: 'c1', title: 'write the report', actor: 'user', ack: 'auto' });
  if (!task.ok) throw new Error(task.reason);
  expect(await kim.transition({ commandId: 'c2', taskId: task.id, event: 'promote', rev: 1, actor: 'user' })).toMatchObject({ ok: true, state: 'ready' });
  expect((await kim.transitions({ taskId: task.id })).map((r) => r.rule)).toEqual(['V1', 'V2']);
  await storage.close();
});
