// lease-reclaim.md: a grant that nobody uses is taken back by the server, the queue of a dead holder is cancelled, the owner can release someone else's lease, and an idle machine shows.
import { afterEach, describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { LeaseView, Principal } from '@kimbiseo/contracts';
import { inactiveReclaimAtMs, machineIdle, queueSilentMs } from '@kimbiseo/resources';
import type { Booted } from './helpers.js';
import { boot, cid, def, sync } from './helpers.js';

const open: Booted[] = [];
// The module defaults are the point here: no option switches the start limit off.
const make = async (o: Parameters<typeof boot>[0] = {}) => {
  const b = await boot({ ...o, options: { startWithinDefaultMin: undefined, ...o.options } });
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

const ask = (b: Booted, key: string, resource: string, session: string, etaMin = 60) =>
  b.c.request({
    commandId: cid(),
    requestKey: key,
    holder: { key: session, taskId: `work-${key}`, kind: 'external', runId: null },
    needs: [{ resource, mode: 'write' }],
    priority: 0,
    etaMin,
    need: { memGiB: 0, diskGiB: 0 },
    reference: null,
    irreversible: false,
    touchesOrphan: false,
    leaseKind: 'normal',
    note: '',
    additional: false,
  });
const one = async (b: Booted, key: string, resource: string, session: string, etaMin?: number): Promise<LeaseView> => (await ask(b, key, resource, session, etaMin)).leases[0]!;
const get = async (b: Booted, id: string): Promise<LeaseView> => (await b.c.lease({ leaseId: id }))!;
const min = (n: number) => n * 60_000;
const trace = async (b: Booted) => await b.c.traceOutbox({ afterSeq: 0, limit: 1000 });
const session: Principal = { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' };

describe('R8 default start limit, for every resource id', () => {
  it('the machine itself (a plain id) gets a start limit of 30 minutes; an unstarted grant is revoked at it, after the warning', async () => {
    const b = await make();
    await sync(b, def('pc'));
    const l = await one(b, 'a', 'pc', 'session-a');
    expect(l.startBy).toBe(b.at(30 * 60));
    b.clock.advance(min(26));
    await b.c.sweep({});
    expect((await get(b, l.id)).notices.map((n) => n.kind)).toEqual(['unstarted']);
    b.clock.advance(min(5));
    await b.c.sweep({});
    expect(await get(b, l.id)).toMatchObject({ state: 'revoked', endReason: 'not-started' });
  });

  it('a person or the owner as holder has no limit; a resource with its own limit keeps it', async () => {
    const b = await make();
    await sync(b, def('pc'), def('own', { startWithinMin: 7 }));
    expect((await one(b, 'p', 'pc', 'person:anna')).startBy).toBeNull();
    expect((await one(b, 'o', 'own', 'session-o')).startBy).toBe(b.at(7 * 60));
  });
});

describe('a grant made before the default existed (no stored startBy)', () => {
  it('is judged by the same rule: the limit is grantedAt + the default now, so it is warned and revoked like a new one', async () => {
    const b = await make({ ns: 'legacy' });
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-old');
    const queued = await one(b, 'q', 'pc', 'session-old');
    // the row as an older version wrote it: no startBy
    await b.storage.namespace('legacy').transaction(async (tx) => void (await tx.update('leases', held.id, { startBy: null })));
    expect((await get(b, held.id)).startBy).toBeNull();
    b.clock.advance(min(26));
    await b.c.sweep({});
    expect((await get(b, held.id)).notices.map((n) => n.kind)).toEqual(['unstarted']);
    expect((await b.c.healthSignals({})).find((x) => x.name === 'resources.lease_unstarted')).toMatchObject({ level: 'warn', value: 1 });
    b.clock.advance(min(5));
    await b.c.sweep({});
    expect(await get(b, held.id)).toMatchObject({ state: 'revoked', endReason: 'not-started' });
    // the queued request of the same holder string is not judged by this: it waits on its own
    expect(queued.state).toBe('requested');
  });

  it('a person holder with no stored startBy stays without a limit', async () => {
    const b = await make({ ns: 'legacy2' });
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'person:anna');
    await b.storage.namespace('legacy2').transaction(async (tx) => void (await tx.update('leases', held.id, { startBy: null })));
    b.clock.advance(min(600));
    await b.c.sweep({});
    expect((await get(b, held.id)).state).toBe('granted');
  });
});

describe('a queued request is judged by its own liveness (lease-reclaim.md 6)', () => {
  it('a grant that ends for silence (not-started or inactive) cancels no queued request of the same holder string: the holder is not an identity', async () => {
    const b = await make({ options: { inactiveMin: 30 } });
    await sync(b, def('pc'), def('other'));
    const held = await one(b, 'a', 'pc', 'session-shared');
    const sibling = await one(b, 'q1', 'pc', 'session-shared');
    expect(sibling.state).toBe('requested');
    b.clock.advance(min(31));
    const report = await b.c.sweep({});
    expect(await get(b, held.id)).toMatchObject({ state: 'revoked', endReason: 'not-started' });
    expect(report.holderGone).toBe(0);
    // the sibling is granted next (the grant pass), not cancelled
    expect((await get(b, sibling.id)).state).toBe('granted');
    expect((await trace(b)).filter((r) => r.name === 'resources.lease.holder_gone')).toHaveLength(0);
  });

  it('inactive reclaim of one grant leaves a queued request of the same holder string queued', async () => {
    const b = await make({ options: { inactiveMin: 30 } });
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-shared', 10);
    await b.c.heartbeat({ leaseId: held.id, caller: { sessionId: 'session-shared' } });
    const queued = await one(b, 'q', 'pc', 'session-shared', 10);
    expect(queued.state).toBe('requested');
    b.clock.advance(min(50));
    await b.c.sweep({});
    expect(await get(b, held.id)).toMatchObject({ state: 'released', endReason: 'inactive' });
    // it is granted by the same sweep's grant pass, so it was not cancelled
    expect((await get(b, queued.id)).state).not.toBe('released');
  });

  it('a queued request whose own waiter is silent past queueMaxSilentMin is cancelled with an event that names the rule; one whose waiter beats stays', async () => {
    const b = await make({ options: { queueMaxSilentMin: 60 } });
    await sync(b, def('pc'));
    await one(b, 'a', 'pc', 'person:anna');
    const silent = await one(b, 'silent', 'pc', 'session-a');
    const beating = await one(b, 'beating', 'pc', 'session-b');
    for (let i = 0; i < 7; i++) {
      b.clock.advance(min(10));
      expect(await b.c.heartbeat({ leaseId: beating.id, caller: { sessionId: 'session-b' } })).toMatchObject({ ok: true, state: 'requested' });
    }
    // 70 minutes: the silent one is over the limit, the beating one is 10 minutes since its last sign
    const report = await b.c.sweep({});
    expect(report.holderGone).toBe(1);
    expect(await get(b, silent.id)).toMatchObject({ state: 'released', endReason: 'holder-gone' });
    expect((await get(b, beating.id)).state).toBe('requested');
    const events = (await trace(b)).filter((r) => r.name === 'resources.lease.holder_gone');
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).toContain('queue-silent');
  });

  it('a heartbeat on a queued lease is refused for a caller that is not its holder and changes nothing; only heartbeatAt changes for the holder', async () => {
    const b = await make();
    await sync(b, def('pc'));
    await one(b, 'a', 'pc', 'person:anna');
    const q = await one(b, 'q', 'pc', 'session-a');
    expect(await b.c.heartbeat({ leaseId: q.id, caller: { sessionId: 'session-other' } })).toMatchObject({ ok: false });
    expect(await b.c.heartbeat({ leaseId: q.id })).toMatchObject({ ok: false });
    expect((await get(b, q.id)).heartbeatAt).toBeNull();
    b.clock.advance(min(5));
    expect(await b.c.heartbeat({ leaseId: q.id, caller: { sessionId: 'session-a' } })).toMatchObject({ ok: true, state: 'requested' });
    expect(await get(b, q.id)).toMatchObject({ state: 'requested', startedAt: null, heartbeatAt: b.at(5 * 60) });
  });

  it('a person or owner request is never cancelled for silence (fail open), and a queued request younger than the limit stays', async () => {
    const b = await make();
    await sync(b, def('pc'));
    await one(b, 'a', 'pc', 'person:anna');
    const q = await one(b, 'q', 'pc', 'person:bert');
    const young = await one(b, 'young', 'pc', 'session-waiting');
    b.clock.advance(min(239));
    await b.c.sweep({});
    expect((await get(b, young.id)).state).toBe('requested');
    b.clock.advance(min(600));
    await b.c.sweep({});
    expect((await get(b, q.id)).state).toBe('requested');
  });
});

describe('the warning before an inactive reclaim (lease-reclaim.md 6)', () => {
  it('an overdue silent grant is warned once, 5 minutes before R11 can reclaim it; a grant with a fresh heartbeat or a reclaimable false resource is not warned', async () => {
    const b = await make({ options: { inactiveMin: 30 } });
    await sync(b, def('pc'), def('keep', { reclaimMode: 'off' }));
    const held = await one(b, 'a', 'pc', 'session-a', 10);
    await b.c.heartbeat({ leaseId: held.id, caller: { sessionId: 'session-a' } });
    const kept = await one(b, 'k', 'keep', 'session-k', 10);
    await b.c.heartbeat({ leaseId: kept.id, caller: { sessionId: 'session-k' } });
    // the reclaim moment is the heartbeat (0) + 30 min quiet = 30; the lease end (10) is earlier
    b.clock.advance(min(24));
    await b.c.sweep({});
    expect((await get(b, held.id)).notices.map((n) => n.kind)).toEqual([]);
    b.clock.advance(min(2));
    await b.c.sweep({});
    expect((await get(b, held.id)).notices.map((n) => n.kind)).toEqual(['inactive']);
    expect((await get(b, kept.id)).notices.map((n) => n.kind)).toEqual([]);
    // once only
    b.clock.advance(min(1));
    await b.c.sweep({});
    expect((await get(b, held.id)).notices.filter((n) => n.kind === 'inactive')).toHaveLength(1);
    expect((await trace(b)).filter((r) => r.name === 'resources.lease.inactive_warning')).toHaveLength(1);
    // and then it is reclaimed at the moment named
    b.clock.advance(min(5));
    await b.c.sweep({});
    expect(await get(b, held.id)).toMatchObject({ state: 'released', endReason: 'inactive' });
  });

  it('a heartbeat after the warning moves the reclaim moment: the lease is not reclaimed at the old one', async () => {
    const b = await make({ options: { inactiveMin: 30 } });
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-a', 10);
    await b.c.heartbeat({ leaseId: held.id, caller: { sessionId: 'session-a' } });
    b.clock.advance(min(27));
    await b.c.sweep({});
    expect((await get(b, held.id)).notices.map((n) => n.kind)).toEqual(['inactive']);
    await b.c.heartbeat({ leaseId: held.id, caller: { sessionId: 'session-a' } });
    b.clock.advance(min(10));
    await b.c.sweep({});
    expect((await get(b, held.id)).state).toBe('granted');
  });
});

describe('the warning follows R11 and unreadable times keep a request (lease-reclaim.md 6)', () => {
  it('a lease in a critical phase or with an open job is not warned, because R11 would not reclaim it', async () => {
    const b = await make({ ns: 'warnprot', options: { inactiveMin: 30 } });
    await sync(b, def('pc'), def('pc2'), def('pc3'));
    const crit = await one(b, 'c', 'pc', 'session-c', 10);
    const job = await one(b, 'j', 'pc2', 'session-j', 10);
    const plain = await one(b, 'p', 'pc3', 'session-p', 10);
    for (const l of [crit, job, plain]) await b.c.heartbeat({ leaseId: l.id, caller: { sessionId: l.holder.replace(/^.*:/, '') } }).catch(() => undefined);
    await b.storage.namespace('warnprot').transaction(async (tx) => {
      await tx.update('leases', crit.id, { phase: 'critical' });
      await tx.update('leases', job.id, { jobOpen: true });
    });
    b.clock.advance(min(27));
    await b.c.sweep({});
    expect((await get(b, crit.id)).notices.map((n) => n.kind)).toEqual([]);
    expect((await get(b, job.id)).notices.map((n) => n.kind)).toEqual([]);
    expect((await get(b, plain.id)).notices.map((n) => n.kind)).toEqual(['inactive']);
  });

  it('an unreadable timestamp is unknown, not silent: the queue rule keeps the request and the warning window is empty', () => {
    const now = Date.parse('2026-01-01T10:00:00.000Z');
    expect(queueSilentMs({ requestedAt: 'garbage', heartbeatAt: null }, now)).toBeNull();
    expect(queueSilentMs({ requestedAt: '2026-01-01T00:00:00.000Z', heartbeatAt: 'garbage' }, now)).toBeNull();
    expect(queueSilentMs({ requestedAt: '2026-01-01T00:00:00.000Z', heartbeatAt: null }, now)).toBe(10 * 3_600_000);
    expect(Number.isFinite(inactiveReclaimAtMs({ grantedAt: 'garbage', etaMin: 5, heartbeatAt: null, startedAt: null }, 30))).toBe(false);
  });
});

describe('R11 reclaim is on unless the resource opts out', () => {
  it('a resource without the flag is reclaimed after its estimate and silence; reclaimable false is never reclaimed', async () => {
    const b = await make({ options: { inactiveMin: 30 } });
    await sync(b, def('plain'), def('keep', { reclaimMode: 'off' }));
    const a = await one(b, 'a', 'plain', 'session-a', 10);
    await b.c.heartbeat({ leaseId: a.id, caller: { sessionId: 'session-a' } });
    const k = await one(b, 'k', 'keep', 'session-k', 10);
    await b.c.heartbeat({ leaseId: k.id, caller: { sessionId: 'session-k' } });
    b.clock.advance(min(60));
    const report = await b.c.sweep({});
    expect(report.reclaimed).toBe(1);
    expect((await get(b, a.id)).endReason).toBe('inactive');
    expect((await get(b, k.id)).state).toBe('granted');
  });
});

describe('releaseAsOwner', () => {
  it('the owner ends another holder\'s granted and queued leases with a reason on the event; the next request is granted at once; a repeat of the command id writes nothing', async () => {
    const b = await make();
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-gone');
    const next = await one(b, 'n', 'pc', 'session-next');
    const commandId = cid();
    const r = await b.as(USER).releaseAsOwner({ actor: 'user', commandId, requestKey: 'a', reason: 'the owner does not use the PC and the holder is gone' });
    expect(r).toMatchObject({ ok: true, released: [{ leaseId: held.id, from: 'granted' }] });
    expect(await get(b, held.id)).toMatchObject({ state: 'released', endReason: 'owner-released' });
    expect((await get(b, next.id)).state).toBe('granted');
    const ev = (await trace(b)).filter((x) => x.name === 'resources.lease.owner_released');
    expect(ev).toHaveLength(1);
    expect(JSON.stringify(ev[0])).toContain('the owner does not use the PC');
    expect(JSON.stringify(ev[0])).toContain('user');
    expect(await b.as(USER).releaseAsOwner({ actor: 'user', commandId, requestKey: 'a', reason: 'the owner does not use the PC and the holder is gone' })).toMatchObject({ ok: true });
    expect((await trace(b)).filter((x) => x.name === 'resources.lease.owner_released')).toHaveLength(1);
    // a queued request is released the same way
    const q = await one(b, 'q', 'pc', 'session-q');
    expect(q.state).toBe('requested');
    expect(await b.as(USER).releaseAsOwner({ actor: 'user', commandId: cid(), requestKey: 'q', reason: 'not needed' })).toMatchObject({ ok: true, released: [{ from: 'requested' }] });
    expect(await get(b, q.id)).toMatchObject({ state: 'released', endReason: 'owner-released' });
  });

  it('only the owner or a coordinator: the host process that names anything else, and a system principal that names a session, are refused; a session that names user stays a session', async () => {
    const b = await make();
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-gone');
    expect(await b.c.releaseAsOwner({ commandId: cid(), actor: 'session:x', requestKey: 'a', reason: 'host' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await b.as({ kind: 'system', id: null, credentialId: null } as Principal).releaseAsOwner({ commandId: cid(), actor: 'dispatcher', requestKey: 'a', reason: 'system' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await b.as(session).releaseAsOwner({ commandId: cid(), actor: 'user', requestKey: 'a', reason: 'claims user' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect((await get(b, held.id)).state).toBe('granted');
    // the owner's CLI without a server is the host process and names `user`
    expect(await b.c.releaseAsOwner({ commandId: cid(), actor: 'user', requestKey: 'a', reason: 'local owner' })).toMatchObject({ ok: true });
  });

  it('a session (even one that names the holder) is refused, nothing changes; an unknown or already ended key is unknown-request; a reason is required', async () => {
    const b = await make();
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-gone');
    expect(await b.as(session).releaseAsOwner({ actor: 'user', commandId: cid(), requestKey: 'a', reason: 'mine now' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect((await get(b, held.id)).state).toBe('granted');
    expect(await b.as(USER).releaseAsOwner({ actor: 'user', commandId: cid(), requestKey: 'nope', reason: 'x' })).toMatchObject({ ok: false, reason: 'unknown-request' });
    await expect(b.as(USER).releaseAsOwner({ actor: 'user', commandId: cid(), requestKey: 'a', reason: '' })).rejects.toThrow();
  });

  it('a coordinator with an empty id is not a coordinator', async () => {
    const b = await make();
    await sync(b, def('pc'));
    const held = await one(b, 'a', 'pc', 'session-gone');
    expect(await b.c.releaseAsOwner({ commandId: cid(), actor: 'coordinator:', requestKey: 'a', reason: 'empty id' })).toMatchObject({ ok: false, reason: 'not-owner' });
    for (const actor of ['coordinator:   ', 'coordinator:\t', 'coordinator: x']) {
      expect(await b.c.releaseAsOwner({ commandId: cid(), actor, requestKey: 'a', reason: 'blank id' })).toMatchObject({ ok: false, reason: 'not-owner' });
    }
    expect((await get(b, held.id)).state).toBe('granted');
    expect(await b.c.releaseAsOwner({ commandId: cid(), actor: 'coordinator:1f8fad5b', requestKey: 'a', reason: 'with id' })).toMatchObject({ ok: true });
  });

  it('a coordinator may release as well', async () => {
    const b = await make();
    await sync(b, def('pc'));
    await one(b, 'a', 'pc', 'session-gone');
    const coordinator: Principal = { kind: 'coordinator', id: '1f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c2' };
    expect(await b.as(coordinator).releaseAsOwner({ actor: 'user', commandId: cid(), requestKey: 'a', reason: 'gone' })).toMatchObject({ ok: true });
  });
});

describe('machine idle (pure)', () => {
  const H = 3_600_000;
  const NOW = Date.parse('2030-01-02T00:00:00.000Z');
  const at = (hoursAgo: number) => new Date(NOW - hoursAgo * H).toISOString();
  const fact = (o: Partial<Parameters<typeof machineIdle>[0][number]> = {}) => ({ resourceId: 'pc', state: 'granted', holder: 'session-a', holderKind: 'external', grantedAt: at(12), startedAt: null, heartbeatAt: null, endedAt: null, ...o });

  it('a machine held for 12 hours with no sign of use is 12 hours idle and names the holder; a recent heartbeat makes it 1; a machine with no lease is not listed', () => {
    expect(machineIdle([fact()], NOW)).toMatchObject([{ machine: 'pc', idleHours: 12, heldBy: { holder: 'session-a', resourceId: 'pc' } }]);
    expect(machineIdle([fact({ heartbeatAt: at(1) })], NOW)).toMatchObject([{ machine: 'pc', idleHours: 1 }]);
    expect(machineIdle([], NOW)).toEqual([]);
  });

  it('sub-resources count for their machine; a granted run holder means 0; a free machine whose last use is old is idle and named free', () => {
    expect(machineIdle([fact({ resourceId: 'pc.editor', startedAt: at(1), state: 'granted' })], NOW)).toMatchObject([{ machine: 'pc', idleHours: 1 }]);
    expect(machineIdle([fact({ holderKind: 'run', holder: 'run-1', resourceId: 'pc.ubt' })], NOW)).toMatchObject([{ idleHours: 0 }]);
    expect(machineIdle([fact({ state: 'released', holderKind: 'run', endedAt: at(9) })], NOW)).toMatchObject([{ machine: 'pc', idleHours: 9, heldBy: null }]);
  });

  it('the query machineIdle reads the stored leases', async () => {
    const b = await make();
    await sync(b, def('pc'));
    await one(b, 'a', 'pc', 'session-a');
    b.clock.advance(min(60 * 7));
    // read before the sweep revokes the unstarted grant
    expect(await b.c.machineIdle({})).toMatchObject([{ machine: 'pc', heldBy: { holder: 'session-a' } }]);
    const row = (await b.c.machineIdle({}))[0];
    expect(Math.round(row?.idleHours ?? -1)).toBe(7);
  });

  it('a machine whose resources are switched off (enabled: false) is retired and not listed', async () => {
    const b = await make();
    await sync(b, def('pc'), def('old'));
    await one(b, 'a', 'pc', 'session-a');
    await one(b, 'b', 'old', 'session-b');
    expect((await b.c.machineIdle({})).map((r) => r.machine).sort()).toEqual(['old', 'pc']);
    await sync(b, def('pc'), def('old', { enabled: false }));
    expect((await b.c.machineIdle({})).map((r) => r.machine)).toEqual(['pc']);
  });
});
