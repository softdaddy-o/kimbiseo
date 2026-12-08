// R14 (grant-decisions.md): what a waiter of a request is told, and R14-e (a free resource is granted without reading anything else).
import { afterEach, describe, expect, it } from 'vitest';
import type { LeaseView } from '@kimbiseo/contracts';
import type { Booted } from './helpers.js';
import { boot, cid, def, sync } from './helpers.js';
import { waiterView } from '../src/status.js';

const open: Booted[] = [];
const make = async () => {
  const b = await boot();
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

const ask = (b: Booted, key: string, resource: string, o: { priority?: number; needs?: Array<{ resource: string }> } = {}) =>
  b.c.request({
    commandId: cid(),
    requestKey: key,
    holder: { key: `session-${key}`, taskId: null, kind: 'external', runId: null },
    needs: (o.needs ?? [{ resource }]).map((n) => ({ resource: n.resource, mode: 'write' as const })),
    priority: o.priority ?? 0,
    etaMin: 30,
  });
const release = (b: Booted, l: LeaseView) => b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: l.holder }, contractProtection: 'free' });

describe('R14-b: a wait needs an open or known request id', () => {
  it('an id that no lease carries is refused unknown-request', async () => {
    const b = await make();
    expect(await b.c.requestStatus({ requestKey: 'nope' })).toMatchObject({ refusal: 'unknown-request', state: null, event: null, leases: [] });
  });
});

describe('R14-a: the waiter is told how its request ended', () => {
  it('open: place in the queue and the hold reason; granted when the head releases; released after its own release', async () => {
    const b = await make();
    await sync(b, def('m'));
    const first = (await ask(b, 'a', 'm')).leases[0]!;
    await ask(b, 'b', 'm');
    await ask(b, 'c', 'm', { priority: 5 });
    const s = await b.c.requestStatus({ requestKey: 'b' });
    expect(s).toMatchObject({ refusal: null, state: 'open', event: null, reason: 'capacity' });
    // c has a higher priority, so b is second
    expect(s.reply).toMatchObject({ rank: 2 });
    expect((await b.c.requestStatus({ requestKey: 'c' })).reply).toMatchObject({ rank: 1 });
    expect(await b.c.requestStatus({ requestKey: 'a' })).toMatchObject({ state: 'held', event: 'granted' });

    await release(b, first);
    expect(await b.c.requestStatus({ requestKey: 'a' })).toMatchObject({ state: 'ended', event: 'released' });
    expect(await b.c.requestStatus({ requestKey: 'c' })).toMatchObject({ state: 'held', event: 'granted', reply: null });
    expect(await b.c.requestStatus({ requestKey: 'b' })).toMatchObject({ state: 'open', reply: { rank: 1 } });
  });

  it('a request that was denied is told at once with the reason', async () => {
    const b = await make();
    await sync(b, def('r1'), def('r2'));
    await ask(b, 'holder', 'r2');
    await ask(b, 'a', 'r1', { needs: [{ resource: 'r1' }, { resource: 'r2' }] });
    await sync(b, def('r2'));
    await b.c.sweep({});
    expect(await b.c.requestStatus({ requestKey: 'a' })).toMatchObject({ state: 'ended', event: 'denied', reason: 'unknown-resource' });
  });

  it('a withdrawn request is told withdrawn', async () => {
    const b = await make();
    await sync(b, def('m'));
    await ask(b, 'a', 'm');
    const waiting = (await ask(b, 'b', 'm')).leases[0]!;
    await release(b, waiting);
    expect(await b.c.requestStatus({ requestKey: 'b' })).toMatchObject({ state: 'ended', event: 'withdrawn' });
  });
});

describe('syncDefs: a list that comes back is applied again', () => {
  const view = async (b: Booted) => (await b.c.resources({})).map((r) => [r.id, r.capacity, r.active]);
  it('A, B, A applies the third list', async () => {
    const b = await make();
    await b.c.syncDefs({ commandId: 'host-sync', defs: [def('m1', { capacity: 1 })] });
    await b.c.syncDefs({ commandId: 'host-sync', defs: [def('m1', { capacity: 2 })] });
    expect(await view(b)).toEqual([['m1', 2, true]]);
    await b.c.syncDefs({ commandId: 'host-sync', defs: [def('m1', { capacity: 1 })] });
    expect(await view(b)).toEqual([['m1', 1, true]]);
  });
  it('turning a resource off and on again applies both', async () => {
    const b = await make();
    await sync(b, def('m1'));
    await sync(b, def('m1', { enabled: false }));
    expect(await view(b)).toEqual([['m1', 1, false]]);
    await sync(b, def('m1'));
    expect(await view(b)).toEqual([['m1', 1, true]]);
  });
});

describe('G7: a resource plugin that does not answer does not hold the sweep', () => {
  it('a hung observe counts as a failed observation after the time limit', async () => {
    const b = await boot({ options: { observeTimeoutMs: 50 } });
    open.push(b);
    await sync(b, def('m'));
    await ask(b, 'a', 'm');
    await ask(b, 'b', 'm');
    b.world.hang = new Set(['m']);
    const t = Date.now();
    const report = await b.c.sweep({});
    expect(Date.now() - t).toBeLessThan(5000);
    expect(report.observeFailures).toBeGreaterThanOrEqual(1);
  });
});

describe('waiterView', () => {
  const l = (o: Partial<Pick<LeaseView, 'state' | 'endReason' | 'denyReason' | 'blockedReason'>>) => ({ state: 'released' as const, endReason: null, denyReason: null, blockedReason: null, ...o });
  it('maps every end of a lease to one event', () => {
    expect(waiterView([])).toBeNull();
    expect(waiterView([l({ state: 'revoked', endReason: 'not-started' })])).toMatchObject({ event: 'revoked' });
    expect(waiterView([l({ state: 'expired', endReason: 'expired' })])).toMatchObject({ event: 'expired' });
    expect(waiterView([l({ endReason: 'superseded' })])).toMatchObject({ event: 'withdrawn' });
    expect(waiterView([l({ endReason: 'returned' })])).toMatchObject({ event: 'released' });
  });
});

describe('R14-e: a request for a free resource is granted without reading anything else', () => {
  it('the module has no work-item mirror to read: a request that names none is granted at once', async () => {
    const b = await make();
    await sync(b, def('m'));
    const r = await ask(b, 'a', 'm');
    expect(r.leases[0]).toMatchObject({ state: 'granted', taskId: null });
  });
});
