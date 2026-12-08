// RG1e: the grants and the queue of an earlier system are written as leases and waiting requests (grant-decisions.md section 8).
import { afterEach, describe, expect, it } from 'vitest';
import type { GrantSnapshotEntry } from '@kimbiseo/contracts';
import type { Booted } from './helpers.js';
import { boot, cid, def, sync } from './helpers.js';

const open: Booted[] = [];
const make = async () => {
  const b = await boot();
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

const T0 = '2029-12-31T10:00:00.000Z';
const entry = (key: string, resource: string, o: Partial<GrantSnapshotEntry> = {}): GrantSnapshotEntry => ({
  requestKey: key,
  resource,
  mode: 'write',
  holder: `session-${key}`,
  taskId: null,
  priority: 0,
  requestedAt: T0,
  grantedAt: null,
  startedAt: null,
  heartbeatAt: null,
  etaMin: 60,
  leaseKind: 'normal',
  need: { memGiB: 0, diskGiB: 0 },
  note: '',
  ...o,
});
const held = (key: string, resource: string, o: Partial<GrantSnapshotEntry> = {}) => entry(key, resource, { grantedAt: '2029-12-31T10:05:00.000Z', ...o });
const imp = (b: Booted, entries: GrantSnapshotEntry[], dryRun = false) => b.c.importGrants({ commandId: cid(), dryRun, entries });
const status = (b: Booted, key: string) => b.c.requestStatus({ requestKey: key });

describe('importGrants', () => {
  it('a held grant stays held by its owner, a waiting request waits behind it, and the owner can release', async () => {
    const b = await make();
    await sync(b, def('m1'));
    const r = await imp(b, [held('a', 'm1'), entry('b', 'm1', { requestedAt: '2029-12-31T10:01:00.000Z' })]);
    expect(r).toMatchObject({ imported: { held: 1, waiting: 1 }, refused: [], alreadyImported: [] });
    expect(await status(b, 'a')).toMatchObject({ state: 'held', event: 'granted', leases: [{ holder: 'session-a', grantedAt: '2029-12-31T10:05:00.000Z', startedAt: '2029-12-31T10:05:00.000Z' }] });
    expect(await status(b, 'b')).toMatchObject({ state: 'open', reply: { rank: 1 } });

    const lease = (await status(b, 'a')).leases[0]!;
    await b.c.release({ commandId: cid(), leaseId: lease.id, reason: 'done', caller: { sessionId: 'session-a' }, contractProtection: 'free' });
    expect(await status(b, 'b')).toMatchObject({ state: 'held' });
  });

  it('a grant is not reclaimed or revoked right after the import', async () => {
    const b = await make();
    await sync(b, def('m1', { startWithinMin: 5, reclaimable: true }));
    await imp(b, [held('a', 'm1', { grantedAt: '2029-12-30T10:00:00.000Z' })]);
    await b.c.sweep({});
    expect(await status(b, 'a')).toMatchObject({ state: 'held' });
  });

  it('running the same import twice, with another command id, changes nothing', async () => {
    const b = await make();
    await sync(b, def('m1'));
    const entries = [held('a', 'm1'), entry('b', 'm1')];
    await imp(b, entries);
    const before = JSON.stringify(await b.c.leases({}));
    const again = await imp(b, entries);
    expect(again).toMatchObject({ imported: { held: 0, waiting: 0 }, alreadyImported: ['a', 'b'] });
    expect(JSON.stringify(await b.c.leases({}))).toBe(before);
  });

  it('keeps the order of waiting requests of the same priority, also when the old times are equal or reversed', async () => {
    const b = await make();
    await sync(b, def('m1'));
    await imp(b, [held('h', 'm1'), entry('w1', 'm1', { requestedAt: T0 }), entry('w2', 'm1', { requestedAt: T0 }), entry('w3', 'm1', { requestedAt: '2029-12-31T09:00:00.000Z' })]);
    expect((await status(b, 'w1')).reply?.rank).toBe(1);
    expect((await status(b, 'w2')).reply?.rank).toBe(2);
    expect((await status(b, 'w3')).reply?.rank).toBe(3);
  });

  it('reports a snapshot queue that the rules would order differently (priority wins)', async () => {
    const b = await make();
    await sync(b, def('m1'));
    const r = await imp(b, [held('h', 'm1'), entry('low', 'm1', { priority: 0 }), entry('high', 'm1', { priority: 5 })]);
    expect([...r.orderDiffers].sort()).toEqual(['high', 'low']);
    expect((await status(b, 'high')).reply?.rank).toBe(1);
  });

  it('refuses a held grant that conflicts with a held one, a request on an unknown resource, and a mixed request, each as a whole', async () => {
    const b = await make();
    await sync(b, def('m1'), def('m2'));
    const r = await imp(b, [held('a', 'm1'), held('b', 'm1'), entry('c', 'nope'), held('d', 'm2'), entry('d', 'm1'), held('e', 'm2'), held('e', 'm2')]);
    expect(r.refused).toEqual([
      { requestKey: 'b', reason: 'conflicts-with-held' },
      { requestKey: 'c', reason: 'unknown-resource' },
      { requestKey: 'd', reason: 'mixed-state' },
      { requestKey: 'e', reason: 'duplicate-resource' },
    ]);
    expect(r.imported).toEqual({ held: 1, waiting: 0 });
    expect((await b.c.leases({})).map((l) => l.requestKey)).toEqual(['a']);
  });

  it('a request of several resources is held together or not at all', async () => {
    const b = await make();
    await sync(b, def('m1'), def('m2'));
    await imp(b, [held('x', 'm2')]);
    const r = await imp(b, [held('y', 'm1'), held('y', 'm2')]);
    expect(r.refused).toEqual([{ requestKey: 'y', reason: 'conflicts-with-held' }]);
    expect(await b.c.leases({ requestKey: 'y' })).toEqual([]);
  });

  it('a dry run writes nothing and reports what would happen', async () => {
    const b = await make();
    await sync(b, def('m1'));
    const r = await imp(b, [held('a', 'm1'), entry('b', 'm1')], true);
    expect(r).toMatchObject({ dryRun: true, imported: { held: 1, waiting: 1 } });
    expect(await b.c.leases({})).toEqual([]);
  });

  it('a waiting request for a free resource is granted by the first round', async () => {
    const b = await make();
    await sync(b, def('m1'));
    await imp(b, [entry('w', 'm1')]);
    expect(await status(b, 'w')).toMatchObject({ state: 'held' });
  });
});
