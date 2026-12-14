import { afterEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createTracker } from '@kimbiseo/tracker';
import { client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// An import writes history, not work on the task: the tracker must not mark a link dirty for it (that would re-sync, outward, every imported task).
const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

/** The storage with a spy on every `links` update that sets `dirty: true`. */
function spied(s: Storage, marks: string[]): Storage {
  const wrapTx = (tx: object): object =>
    new Proxy(tx, {
      get(t, k) {
        const v = (t as Record<string | symbol, unknown>)[k];
        if (k === 'update') return (c: string, id: string, patch: Record<string, unknown>) => (c === 'links' && patch.dirty === true && marks.push(id), (v as (...a: unknown[]) => unknown).call(t, c, id, patch));
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
  return new Proxy(s, {
    get(t, k) {
      const v = (t as unknown as Record<string | symbol, unknown>)[k];
      if (k === 'namespace') return (n: string) => spied((v as (n: string) => Storage).call(t, n), marks);
      if (k === 'transaction') return (fn: (tx: object) => unknown) => (v as (f: unknown) => unknown).call(t, (tx: object) => fn(wrapTx(tx)));
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

async function world() {
  const storage = await createMemoryStorage();
  open.push(storage);
  const marks: string[] = [];
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/tracker-fake' }] });
  const tracker = await createTracker({ storage: spied(storage, marks).namespace('tracker'), ledger: client(ledgerContract, t), plugins: registry.trackers, clock, logger: nullLogger });
  t.mount(trackerContract, tracker.handlers);
  const world = (registry.trackers.get('fake') as unknown as { world: { addIssue(): { id: string } } }).world;
  const c = client(ledgerContract, t);
  const tc = client(trackerContract, t);
  const issue = world.addIssue();
  const assigned = await tc.assign({ commandId: 'a1', tracker: 'fake', externalId: issue.id, via: 'entry-1' });
  if (!assigned.ok) throw new Error(assigned.reason);
  await tc.sync({});
  marks.length = 0;
  return { c, tc, marks, taskId: assigned.taskId };
}

describe('tracker and import events', () => {
  it('an artifact registered by an import does not mark the link dirty', async () => {
    const w = await world();
    await w.c.registerArtifact({ commandId: 'r1', taskId: w.taskId, kind: 'report', path: '/x.md', origin: 'import:roadmap' });
    await w.tc.sync({});
    expect(w.marks).toEqual([]);
  });

  it('an artifact registered by the ledger itself does', async () => {
    const w = await world();
    await w.c.registerArtifact({ commandId: 'r2', taskId: w.taskId, kind: 'report', path: '/y.md' });
    await w.tc.sync({});
    expect(w.marks).toHaveLength(1);
  });
});
