import { describe, expect, it } from 'vitest';
import { runKeepalive, spawnKeepalive } from '../src/keepalive.js';
import type { JobState } from '../src/keepalive.js';

// lease-reclaim.md 6.3: the transition table of `kim grant keepalive`, row by row, with fakes for the server and the job.

const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
};
const grantedStatus = { leases: [{ id: 'l1', state: 'granted' }, { id: 'l2', state: 'granted' }] };
const base = (c: ReturnType<typeof clock>, jobState: () => Promise<JobState>) => ({ key: 'k', session: 's', intervalMs: 60_000, maxUnknownMs: 10 * 60_000, jobState, ...c });

describe('runKeepalive', () => {
  it('beats every granted lease each interval while the job lives, and stops without a beat when it has exited (rows 3 and 2)', async () => {
    const c = clock();
    const beats: Array<{ id: string; at: number }> = [];
    const states: JobState[] = ['alive', 'alive', 'alive', 'dead'];
    const r = await runKeepalive(
      { requestStatus: async () => grantedStatus, heartbeat: async (x: { leaseId: string }) => { beats.push({ id: x.leaseId, at: c.now() }); return { ok: true, state: 'granted', refusal: null }; } } as never,
      base(c, async () => states.shift()!),
    );
    expect(r).toEqual({ end: 'job-exited', beats: 6 });
    expect(beats.map((b) => b.at)).toEqual([0, 0, 60_000, 60_000, 120_000, 120_000]);
  });

  it('stops when the lease has ended (row 1), by the status or by a beat that finds it no longer granted', async () => {
    const c = clock();
    let reads = 0;
    const r = await runKeepalive(
      { requestStatus: async () => (++reads < 3 ? grantedStatus : { leases: [{ id: 'l1', state: 'released' }] }), heartbeat: async () => ({ ok: true, state: 'granted', refusal: null }) } as never,
      base(c, async () => 'alive'),
    );
    expect(r.end).toBe('lease-ended');
    const c2 = clock();
    const r2 = await runKeepalive({ requestStatus: async () => grantedStatus, heartbeat: async () => ({ ok: false, state: 'released', refusal: null }) } as never, base(c2, async () => 'alive'));
    expect(r2.end).toBe('lease-ended');
  });

  it('a job that cannot be read keeps the lease beaten (fail-open), up to the limit, then stops (row 4)', async () => {
    const c = clock();
    let n = 0;
    const r = await runKeepalive(
      { requestStatus: async () => grantedStatus, heartbeat: async () => { n++; return { ok: true, state: 'granted', refusal: null }; } } as never,
      base(c, async () => 'unknown'),
    );
    expect(r.end).toBe('unreadable-job-limit');
    expect(n).toBe(20); // ticks at 0..9 minutes, two leases each
    // a probe that throws is unknown, not dead
    const c2 = clock();
    const r2 = await runKeepalive({ requestStatus: async () => grantedStatus, heartbeat: async () => ({ ok: true, state: 'granted', refusal: null }) } as never, { ...base(c2, async () => { throw new Error('no access'); }), maxUnknownMs: 60_000 });
    expect(r2.end).toBe('unreadable-job-limit');
  });

  it('a rule refusal stops it with the refusal (row 5)', async () => {
    const c = clock();
    const r = await runKeepalive({ requestStatus: async () => grantedStatus, heartbeat: async () => ({ ok: false, state: 'granted', refusal: 'not-holder' }) } as never, base(c, async () => 'alive'));
    expect(r).toMatchObject({ end: 'refused', refusal: 'not-holder' });
  });

  it('a server that cannot be reached is not the job: the schedule goes on, and the job exit still ends it (row 6)', async () => {
    const c = clock();
    let tick = 0;
    const states: JobState[] = ['alive', 'alive', 'dead'];
    const r = await runKeepalive(
      { requestStatus: async () => { throw new Error('server down'); }, heartbeat: async () => { tick++; throw new Error('server down'); } } as never,
      base(c, async () => states.shift()!),
    );
    expect(r.end).toBe('job-exited');
    expect(tick).toBe(0); // no status, so no lease to beat; nothing was refused or ended by the silence
    // a status that works but a beat that throws keeps going
    const c2 = clock();
    const states2: JobState[] = ['alive', 'alive', 'dead'];
    let thrown = 0;
    const r2 = await runKeepalive({ requestStatus: async () => grantedStatus, heartbeat: async () => { thrown++; throw new Error('timeout'); } } as never, base(c2, async () => states2.shift()!));
    expect(r2.end).toBe('job-exited');
    expect(thrown).toBe(4);
  });

  it('the sleep of an unreadable job is clamped to its limit: the stop is at the limit, not one interval after it (row 4)', async () => {
    const c = clock();
    const r = await runKeepalive(
      { requestStatus: async () => grantedStatus, heartbeat: async () => ({ ok: true, state: 'granted', refusal: null }) } as never,
      { ...base(c, async () => 'unknown'), intervalMs: 60_000, maxUnknownMs: 90_000 },
    );
    expect(r.end).toBe('unreadable-job-limit');
    expect(c.now()).toBe(90_000);
  });
});

describe('spawnKeepalive (the detach contract)', () => {
  it('starts the same program detached, hidden, with no stdio, and lets go of it', () => {
    const seen: Array<{ file: string; args: string[]; o: Record<string, unknown> }> = [];
    let unref = 0;
    const fake = ((file: string, args: string[], o: Record<string, unknown>) => {
      seen.push({ file, args, o });
      return { pid: 4242, unref: () => unref++ };
    }) as never;
    expect(spawnKeepalive('entry.js', ['grant', 'keepalive', 'k'], fake)).toBe(4242);
    expect(seen[0]).toMatchObject({ file: process.execPath, args: ['entry.js', 'grant', 'keepalive', 'k'], o: { detached: true, stdio: 'ignore', windowsHide: true } });
    expect(unref).toBe(1);
    const none = (() => ({ pid: undefined, unref: () => undefined })) as never;
    expect(spawnKeepalive('entry.js', [], none)).toBeNull();
  });
});
