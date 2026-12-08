// Cases added after the independent review of RG1b-2: queue reservation by path overlap (R2, G9), atomic acquisition of a
// request, read/write contention (G3, R3-b), holder rules on heartbeat and release (R10, R12), and the typed entry errors (R1).
import { afterEach, describe, expect, it } from 'vitest';
import type { LeaseView } from '@kimbiseo/contracts';
import type { Booted } from './helpers.js';
import { boot, cid, def, sync } from './helpers.js';

const open: Booted[] = [];
const make = async (o: Parameters<typeof boot>[0] = {}) => {
  const b = await boot(o);
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

type Mode = 'exclusive' | 'read' | 'write';
const ask = (b: Booted, key: string, needs: Array<{ resource: string; mode?: Mode }>, o: { session?: string; priority?: number; irreversible?: boolean } = {}) =>
  b.c.request({
    commandId: cid(),
    requestKey: key,
    holder: { key: o.session ?? `session-${key}`, taskId: `work-${key}`, kind: 'external', runId: null },
    needs: needs.map((n) => ({ resource: n.resource, mode: n.mode ?? 'write' })),
    priority: o.priority ?? 0,
    etaMin: 30,
    irreversible: o.irreversible ?? false,
  });
const one = async (b: Booted, key: string, resource: string, mode: Mode = 'write'): Promise<LeaseView> => (await ask(b, key, [{ resource, mode }])).leases[0]!;
const get = async (b: Booted, id: string): Promise<LeaseView> => (await b.c.lease({ leaseId: id }))!;
const free = (b: Booted, l: LeaseView) => b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done', caller: { sessionId: l.holder }, contractProtection: 'free' });

describe('R2 / G9: a held request reserves the paths it overlaps', () => {
  it('an exclusive request for an ancestor is not pushed back by a stream of writes on a descendant', async () => {
    const b = await make();
    await sync(b, def('m'), def('m.p.binaries', { capacity: 4 }));
    const w1 = await one(b, 'w1', 'm.p.binaries');
    const ex = await one(b, 'ex', 'm', 'exclusive');
    expect(ex).toMatchObject({ state: 'requested', blockedReason: 'resource-lock' });
    // later writes on the descendant are held behind the exclusive head, although the descendant has free capacity
    const w2 = await one(b, 'w2', 'm.p.binaries');
    const w3 = await one(b, 'w3', 'm.p.binaries');
    expect([w2.state, w2.blockedReason]).toEqual(['requested', 'queue']);
    expect(w3.state).toBe('requested');
    await free(b, w1);
    expect((await get(b, ex.id)).state).toBe('granted');
    await free(b, ex);
    expect((await get(b, w2.id)).state).toBe('granted');
    expect((await get(b, w3.id)).state).toBe('granted');
  });

  it('G3 / R3-b: a read is not held back by a write head, and an exclusive head holds back both', async () => {
    const b = await make();
    await sync(b, def('m', { capacity: 1, readCapacity: 4 }));
    await one(b, 'holder', 'm');
    const writeHead = await one(b, 'wh', 'm');
    expect(writeHead.blockedReason).toBe('capacity');
    expect((await one(b, 'r', 'm', 'read')).state).toBe('granted');
    expect((await one(b, 'w', 'm')).state).toBe('requested');

    const c = await make();
    await sync(c, def('m', { capacity: 1, readCapacity: 4 }));
    await one(c, 'holder', 'm');
    const ex = await one(c, 'ex', 'm', 'exclusive');
    expect(ex.blockedReason).toBe('resource-lock');
    expect((await one(c, 'r', 'm', 'read')).blockedReason).toBe('queue');
  });
});

describe('R2: a request is granted as a unit', () => {
  it('no lease of a request is granted while one of them cannot be, and the free one is reserved for it', async () => {
    const b = await make();
    await sync(b, def('r1'), def('r2'));
    const holder = await one(b, 'holder', 'r2');
    const a = await ask(b, 'a', [{ resource: 'r1' }, { resource: 'r2' }]);
    expect(a.leases.map((l) => l.state)).toEqual(['requested', 'requested']);
    expect(a.leases.map((l) => l.blockedReason)).toEqual(['capacity', 'capacity']);
    // the free resource r1 is held for A: a later request for it waits behind A and cannot take it
    const slip = await one(b, 'slip', 'r1');
    expect(slip).toMatchObject({ state: 'requested', blockedReason: 'queue' });
    await free(b, holder);
    expect((await b.c.leases({ requestKey: 'a' })).map((l) => l.state)).toEqual(['granted', 'granted']);
    expect((await get(b, slip.id)).state).toBe('requested');
  });

  it('two requests that want the same two resources in opposite order cannot block each other', async () => {
    const b = await make();
    await sync(b, def('r1'), def('r2'));
    const a = await ask(b, 'a', [{ resource: 'r1' }, { resource: 'r2' }]);
    const c = await ask(b, 'c', [{ resource: 'r2' }, { resource: 'r1' }]);
    expect(a.leases.map((l) => l.state)).toEqual(['granted', 'granted']);
    expect(c.leases.map((l) => l.state)).toEqual(['requested', 'requested']);
    for (const l of a.leases) await free(b, l);
    expect((await b.c.leases({ requestKey: 'c' })).map((l) => l.state)).toEqual(['granted', 'granted']);
  });

  it('opposite order with both requests blocked at first: the older gets both, the other none, then the other gets both', async () => {
    const b = await make();
    await sync(b, def('r1'), def('r2'));
    const holder = await one(b, 'holder', 'r2');
    const a = await ask(b, 'a', [{ resource: 'r1' }, { resource: 'r2' }]);
    const c = await ask(b, 'c', [{ resource: 'r2' }, { resource: 'r1' }]);
    expect(a.leases.map((l) => l.state)).toEqual(['requested', 'requested']);
    expect(c.leases.map((l) => l.state)).toEqual(['requested', 'requested']);
    await free(b, holder);
    // never one lease of a request alone: that would be the deadlock this rule prevents
    expect((await b.c.leases({ requestKey: 'a' })).map((l) => l.state)).toEqual(['granted', 'granted']);
    expect((await b.c.leases({ requestKey: 'c' })).map((l) => l.state)).toEqual(['requested', 'requested']);
    for (const l of await b.c.leases({ requestKey: 'a' })) await free(b, l);
    expect((await b.c.leases({ requestKey: 'c' })).map((l) => l.state)).toEqual(['granted', 'granted']);
  });

  it('a request with one unknown need is refused as a whole: nothing is leased', async () => {
    const b = await make();
    await sync(b, def('r1'));
    const r = await ask(b, 'a', [{ resource: 'r1' }, { resource: 'nope' }]);
    expect(r.leases).toEqual([]);
    expect(r.rejected).toEqual([{ need: 'nope', reason: 'unknown-resource' }]);
    expect(await b.c.leases({})).toEqual([]);
  });

  it('a waiting request whose resource was removed is denied as a unit by a sweep', async () => {
    const b = await make();
    await sync(b, def('r1'), def('r2'));
    await one(b, 'holder', 'r2');
    const a = await ask(b, 'a', [{ resource: 'r1' }, { resource: 'r2' }]);
    await sync(b, def('r2'));
    expect((await b.c.sweep({})).denied).toBe(2);
    expect((await b.c.leases({ requestKey: 'a' })).map((l) => [l.state, l.denyReason])).toEqual([['released', 'unknown-resource'], ['released', 'unknown-resource']]);
    expect(a.leases).toHaveLength(2);
  });
});

describe('R10 / R12: holder rules cannot be skipped', () => {
  it('a session grant is released only with a caller; a missing protection check counts as needed', async () => {
    const b = await make();
    await sync(b, def('m'));
    const l = await one(b, 'a', 'm');
    expect(await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'x' })).toMatchObject({ refusal: 'caller-required' });
    expect(await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'x', caller: { sessionId: l.holder } })).toMatchObject({ refusal: 'contract-needs-lease' });
    expect((await get(b, l.id)).state).toBe('granted');
    expect((await free(b, l)).lease?.state).toBe('released');
  });

  it('a heartbeat of a session grant needs the owner or an actor', async () => {
    const b = await make();
    await sync(b, def('m', { startWithinMin: 5 }));
    const l = await one(b, 'a', 'm');
    expect(await b.c.heartbeat({ leaseId: l.id })).toMatchObject({ ok: false, refusal: 'not-holder' });
    expect(await b.c.heartbeat({ leaseId: l.id, caller: { sessionId: 'stranger' } })).toMatchObject({ ok: false, refusal: 'not-holder' });
    expect((await get(b, l.id)).startedAt).toBeNull();
    b.clock.advance(6 * 60_000);
    await b.c.sweep({});
    expect((await get(b, l.id)).state).toBe('revoked');
  });

  it('extend is for the owner: an actor is refused', async () => {
    const b = await make();
    await sync(b, def('m'));
    const l = await one(b, 'a', 'm');
    await b.c.registerActor({ commandId: cid(), leaseId: l.id, caller: { sessionId: l.holder }, actor: 'helper' });
    expect((await b.c.extend({ commandId: cid(), leaseId: l.id, caller: { sessionId: 'helper' }, etaMin: 99 })).refusal).toBe('not-holder');
  });

  it('G8: another session that repeats an open request id with the same needs is refused, not given the lease', async () => {
    const b = await make();
    await sync(b, def('m'));
    await one(b, 'a', 'm');
    const again = await ask(b, 'a', [{ resource: 'm' }], { session: 'someone-else' });
    expect(again.refusal).toBe('request-conflict');
    expect(again.leases).toEqual([]);
  });

  it('approve is for an open request and never by the requester', async () => {
    const b = await make();
    await sync(b, def('m'));
    const l = await one(b, 'a', 'm');
    expect((await b.c.approve({ commandId: cid(), requestKey: 'ghost', scope: 'irreversible', approver: 'chair' })).refusal).toBe('unknown-request');
    expect((await b.c.approve({ commandId: cid(), requestKey: 'a', scope: 'irreversible', approver: l.holder })).refusal).toBe('self-approval');
    await free(b, l);
    expect((await b.c.approve({ commandId: cid(), requestKey: 'a', scope: 'irreversible', approver: 'chair' })).refusal).toBe('not-open');
  });

  it('R13: an ignored yield notice is an escalation to the user', async () => {
    const b = await make({ options: { yieldIgnoredMin: 10 } });
    await sync(b, def('m'));
    const l = await one(b, 'a', 'm');
    await b.c.notice({ commandId: cid(), leaseId: l.id, kind: 'yield' });
    expect(await b.c.leaseEscalations({})).toEqual([]);
    b.clock.advance(11 * 60_000);
    await b.c.sweep({});
    expect(await b.c.leaseEscalations({})).toEqual([{ leaseId: l.id, resourceId: 'm', owner: l.holder, subject: 'yield:m' }]);
  });
});

describe('R1: typed errors at entry', () => {
  it('R1-c: a request with no need, or a need that names neither a resource nor a kind, is denied with an error on kind', async () => {
    const b = await make();
    await sync(b, def('m'));
    const none = await b.c.request({ commandId: cid(), requestKey: 'a', holder: { key: 's', taskId: 'w', kind: 'external', runId: null }, needs: [], etaMin: 10 });
    expect(none.errors).toEqual([{ field: 'kind', code: 'required' }]);
    const blank = await b.c.request({ commandId: cid(), requestKey: 'b', holder: { key: 's', taskId: 'w', kind: 'external', runId: null }, needs: [{ mode: 'write' }], etaMin: 10 });
    expect(blank.errors).toEqual([{ field: 'kind', code: 'required' }]);
    expect(await b.c.leases({})).toEqual([]);
  });
});
