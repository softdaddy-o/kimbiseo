// RG1g: the reader that writes the grant review note passes the evidence source of the lease explicitly (R15), read from the lease row alone.
// Everything runs on the real resources module over memory storage; no process, no socket.
import { afterEach, describe, expect, it } from 'vitest';
import type { GrantSnapshotEntry } from '@kimbiseo/contracts';
import { evidenceSourceOf, writeGrantReviewNote } from '@kimbiseo/resources';
import type { ReviewNoteSources } from '@kimbiseo/resources';
import type { Booted } from './helpers.js';
import { ask, boot, cid, def, sync } from './helpers.js';

const open: Booted[] = [];
const make = async () => {
  const b = await boot();
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

const sources = (b: Booted): ReviewNoteSources => ({ lease: (leaseId) => b.c.lease({ leaseId }) });

const T0 = '2029-12-31T10:00:00.000Z';
const imported = (key: string, resource: string, o: Partial<GrantSnapshotEntry> = {}): GrantSnapshotEntry => ({
  requestKey: key,
  resource,
  mode: 'write',
  holder: `session-${key}`,
  taskId: null,
  priority: 0,
  requestedAt: T0,
  grantedAt: '2029-12-31T10:05:00.000Z',
  startedAt: null,
  heartbeatAt: null,
  etaMin: 60,
  leaseKind: 'normal',
  need: { memGiB: 0, diskGiB: 0 },
  note: '',
  ...o,
});

describe('the review note writer', () => {
  it('an imported lease with no legacy evidence: used false, usedMs null, evidence unknown (R15-b), delay known', async () => {
    const b = await make();
    await sync(b, def('m1'));
    await b.c.importGrants({ commandId: cid(), dryRun: false, entries: [imported('a', 'm1')] });
    const lease = (await b.c.requestStatus({ requestKey: 'a' })).leases[0]!;
    b.clock.advance(60_000);
    const note = await writeGrantReviewNote(sources(b), { leaseId: lease.id, state: 'retrospective', decision: 'agree' });
    expect(note).toMatchObject({ used: false, usedMs: null, delayMs: 300_000, decision: 'agree', identity: 'session-a', quality: { usedMs: 'unknown', delayMs: 'known', decision: 'known' } });
  });

  it('an imported lease whose old record had both its own start and heartbeat keeps them as recorded; one missing makes them substituted', async () => {
    const b = await make();
    await sync(b, def('m1'), def('m2'), def('m3'));
    await b.c.importGrants({
      commandId: cid(),
      dryRun: false,
      entries: [
        imported('both', 'm1', { startedAt: '2029-12-31T10:10:00.000Z', heartbeatAt: '2029-12-31T10:40:00.000Z' }),
        imported('start', 'm2', { startedAt: '2029-12-31T10:10:00.000Z' }),
        imported('beat', 'm3', { heartbeatAt: '2029-12-31T10:40:00.000Z' }),
      ],
    });
    const note = async (key: string) => writeGrantReviewNote(sources(b), { leaseId: (await b.c.requestStatus({ requestKey: key })).leases[0]!.id, state: 'retrospective' });
    expect(await note('both')).toMatchObject({ used: true, usedMs: 30 * 60_000, quality: { usedMs: 'known' } });
    expect(await note('start')).toMatchObject({ used: false, usedMs: null });
    expect(await note('beat')).toMatchObject({ used: false, usedMs: null });
  });

  it('an imported lease and a native lease side by side: each gets its own source, from the lease row alone', async () => {
    const b = await make();
    await sync(b, def('m1'), def('m2'));
    await b.c.importGrants({ commandId: cid(), dryRun: false, entries: [imported('old', 'm1')] });
    const old = (await b.c.requestStatus({ requestKey: 'old' })).leases[0]!;
    const fresh = await ask(b, 'new', 'm2');
    expect(old.evidenceSource).toBe('substituted');
    expect(fresh.evidenceSource).toBe('recorded');
    b.clock.advance(60_000);
    await b.c.heartbeat({ leaseId: fresh.id, caller: { sessionId: fresh.holder } });
    b.clock.advance(60_000);
    await b.c.heartbeat({ leaseId: fresh.id, caller: { sessionId: fresh.holder } });
    await b.c.heartbeat({ leaseId: old.id, caller: { sessionId: old.holder } });
    expect(await writeGrantReviewNote(sources(b), { leaseId: old.id, state: 'retrospective' })).toMatchObject({ used: false, usedMs: null });
    expect(await writeGrantReviewNote(sources(b), { leaseId: fresh.id, state: 'retrospective' })).toMatchObject({ used: true, usedMs: 60_000 });
  });

  it('a waiting imported request is granted natively later and then counts as recorded', async () => {
    const b = await make();
    await sync(b, def('m1'));
    await b.c.importGrants({ commandId: cid(), dryRun: false, entries: [imported('a', 'm1'), imported('w', 'm1', { grantedAt: null })] });
    const holder = (await b.c.requestStatus({ requestKey: 'a' })).leases[0]!;
    const waiting = (await b.c.requestStatus({ requestKey: 'w' })).leases[0]!;
    expect(waiting.state).toBe('requested');
    expect(waiting.evidenceSource).toBe('recorded');
    // The held import ends; the manager grants the waiting one itself, with its own times.
    await b.c.release({ commandId: cid(), leaseId: holder.id, reason: 'done', caller: { sessionId: holder.holder }, contractProtection: 'free' });
    const granted = (await b.c.requestStatus({ requestKey: 'w' })).leases[0]!;
    expect(granted.state).toBe('granted');
    expect(granted.evidenceSource).toBe('recorded');
    // Its own first heartbeat sets the start; the second gives the use.
    b.clock.advance(60_000);
    await b.c.heartbeat({ leaseId: granted.id, caller: { sessionId: granted.holder } });
    b.clock.advance(60_000);
    await b.c.heartbeat({ leaseId: granted.id, caller: { sessionId: granted.holder } });
    expect(await writeGrantReviewNote(sources(b), { leaseId: granted.id, state: 'retrospective' })).toMatchObject({ used: true, usedMs: 60_000, quality: { usedMs: 'known' } });
  });

  it('a lease the resource manager granted, with its own heartbeats, gives the R15 values', async () => {
    const b = await make();
    await sync(b, def('m1'));
    const lease = await ask(b, 'n', 'm1');
    b.clock.advance(60_000);
    await b.c.heartbeat({ leaseId: lease.id, caller: { sessionId: lease.holder } });
    b.clock.advance(120_000);
    await b.c.heartbeat({ leaseId: lease.id, caller: { sessionId: lease.holder } });
    const note = await writeGrantReviewNote(sources(b), { leaseId: lease.id, state: 'pre-review', decision: 'disagree' });
    expect(note).toMatchObject({ used: true, usedMs: 120_000, delayMs: 0, decision: 'disagree', state: 'pre-review', quality: { usedMs: 'known' } });
  });

  it('a native lease with no heartbeat has no evidence; a review without a decision is null with quality unknown (R15-a)', async () => {
    const b = await make();
    await sync(b, def('m1'));
    const lease = await ask(b, 'n', 'm1');
    expect(await writeGrantReviewNote(sources(b), { leaseId: lease.id, state: 'retrospective' })).toMatchObject({ used: false, usedMs: null, decision: null, quality: { decision: 'unknown' } });
  });

  it('no such lease gives null', async () => {
    const b = await make();
    expect(await writeGrantReviewNote(sources(b), { leaseId: 'nope', state: 'retrospective' })).toBeNull();
  });
});

describe('the evidence source of a lease', () => {
  it('only a recorded source is recorded; substituted and unknown (a lease from before version 3) are substituted', () => {
    expect(evidenceSourceOf({ evidenceSource: 'recorded' })).toBe('recorded');
    expect(evidenceSourceOf({ evidenceSource: 'substituted' })).toBe('substituted');
    expect(evidenceSourceOf({ evidenceSource: null })).toBe('substituted');
  });
});
