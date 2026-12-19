import { describe, expect, it } from 'vitest';
import { waitForGrant } from '../src/grant-wait.js';
import type { GrantStatus } from '../src/grant-wait.js';

// The contract of `kim grant wait`: a failed read is never an answer about the request (#2089).

const granted = { requestKey: 'k', state: 'held', event: 'granted', leases: [{ id: 'l1', state: 'granted', resourceId: 'm' }] } as unknown as GrantStatus;
const open = { requestKey: 'k', state: 'open', event: null, leases: [{ id: 'l1', state: 'requested', resourceId: 'm' }] } as unknown as GrantStatus;

const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
};

describe('waitForGrant', () => {
  it('a re-read that fails after the arrival still returns the grant it saw (heartbeat counted or not)', async () => {
    let reads = 0;
    const c = clock();
    const r = await waitForGrant(
      { requestStatus: async () => { if (++reads === 1) return granted; throw new Error('link broke'); }, heartbeat: async () => ({ ok: true }) } as never,
      'k',
      { session: 's', until: 10_000, ...c },
    );
    expect(r).toMatchObject({ kind: 'event', status: granted, shown: granted });
  });
  it('a waiter says it is alive on its queued lease about once a minute (lease-reclaim.md 6), and a failing beat never fails the wait', async () => {
    const c = clock();
    const beats: Array<{ leaseId: string; at: number }> = [];
    const r = await waitForGrant(
      { requestStatus: async () => open, heartbeat: async (x: { leaseId: string }) => { beats.push({ leaseId: x.leaseId, at: c.now() }); if (beats.length === 2) throw new Error('boom'); return { ok: true }; } } as never,
      'k',
      { session: 's', until: 150_000, ...c },
    );
    expect(r.kind).toBe('timeout');
    expect(beats.map((b) => b.at)).toEqual([0, 60_000, 120_000]);
    expect(beats.every((b) => b.leaseId === 'l1')).toBe(true);
    // without a session there is no one to speak for
    const c2 = clock();
    const none: unknown[] = [];
    await waitForGrant({ requestStatus: async () => open, heartbeat: async () => { none.push(1); return { ok: true }; } } as never, 'k', { session: undefined, until: 70_000, ...c2 });
    expect(none).toEqual([]);
  });
  it('a failed heartbeat does not fail the wait either', async () => {
    const c = clock();
    const r = await waitForGrant({ requestStatus: async () => granted, heartbeat: async () => { throw new Error('boom'); } } as never, 'k', { session: 's', until: 10_000, ...c });
    expect(r.kind).toBe('event');
  });
  it('status reads that fail are kept waiting on, then reported as unreadable (never as done)', async () => {
    const c = clock();
    const r = await waitForGrant({ requestStatus: async () => { throw new Error('server restarting'); }, heartbeat: async () => ({ ok: true }) } as never, 'k', { session: undefined, until: 3_000, ...c });
    expect(r).toEqual({ kind: 'unreadable', readError: 'server restarting' });
  });
  it('a read that fails for a while and then answers with the grant is a grant', async () => {
    let reads = 0;
    const c = clock();
    const r = await waitForGrant({ requestStatus: async () => { if (++reads < 3) throw new Error('late'); return granted; }, heartbeat: async () => ({ ok: true }) } as never, 'k', { session: undefined, until: 60_000, ...c });
    expect(r.kind).toBe('event');
  });
  it('an open request at the deadline is a timeout; a refusal is a refusal', async () => {
    const c = clock();
    expect((await waitForGrant({ requestStatus: async () => open, heartbeat: async () => ({ ok: true }) } as never, 'k', { session: undefined, until: 2_500, ...c })).kind).toBe('timeout');
    const d = clock();
    expect((await waitForGrant({ requestStatus: async () => ({ refusal: 'unknown-request', leases: [] }), heartbeat: async () => ({ ok: true }) } as never, 'k', { session: undefined, until: 2_500, ...d })).kind).toBe('refused');
  });
});
