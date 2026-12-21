import { describe, expect, it } from 'vitest';
import { EXIT_GRANT_ENDED, exitCodeOf, runGrant } from '../src/grant-run.js';
import type { GrantRunOptions, RunningJob } from '../src/grant-run.js';

// lease-reclaim.md 6.4: the transition table of `kim grant run`, row by row, with fakes for the server and the command.

const granted = { requestKey: 'k', state: 'held', event: 'granted', leases: [{ id: 'l1', state: 'granted', resourceId: 'm' }] };
const queued = { requestKey: 'k', state: 'open', event: null, leases: [{ id: 'l1', state: 'requested', resourceId: 'm' }] };
const SIGNALS = { SIGINT: 2, SIGTERM: 15 };

interface Rig {
  res: { requestStatus: (a: unknown) => Promise<unknown>; heartbeat: (a: Record<string, unknown>) => Promise<unknown>; release: (a: Record<string, unknown>) => Promise<unknown> };
  opts: GrantRunOptions;
  beats: Array<Record<string, unknown>>;
  releases: Array<Record<string, unknown>>;
  started: string[];
  finish: (r: { code: number | null; signal: string | null; error?: string }) => void;
  clock: { t: number };
}

const rig = (o: { status?: () => unknown; lock?: boolean; keep?: boolean; exitAfterBeats?: number; exit?: { code: number | null; signal: string | null; error?: string }; abortCode?: () => number | null; releaseFails?: number; status2?: () => unknown; heartbeat?: (a: Record<string, unknown>, n: number) => unknown } = {}): Rig => {
  const clock = { t: 0 };
  const beats: Array<Record<string, unknown>> = [];
  const releases: Array<Record<string, unknown>> = [];
  const started: string[] = [];
  let finish!: Rig['finish'];
  let done = false;
  let releaseCalls = 0;
  let statusCalls = 0;
  const exited = new Promise<{ code: number | null; signal: string | null; error?: string }>((r) => {
    finish = (v) => {
      done = true;
      r(v);
    };
  });
  const job: RunningJob = { exited };
  const res = {
    requestStatus: async () => {
      statusCalls++;
      return o.status ? o.status() : granted;
    },
    heartbeat: async (a: Record<string, unknown>) => {
      beats.push(a);
      if (o.exitAfterBeats !== undefined && beats.filter((b) => b.jobOpen === true).length >= o.exitAfterBeats) finish(o.exit ?? { code: 0, signal: null });
      return o.heartbeat ? o.heartbeat(a, beats.length) : { ok: true, state: 'granted', refusal: null };
    },
    release: async (a: Record<string, unknown>) => {
      releaseCalls++;
      if (o.releaseFails !== undefined && releaseCalls <= o.releaseFails) throw new Error('server down');
      releases.push(a);
      return { refusal: null };
    },
  };
  const opts: GrantRunOptions = {
    key: 'k',
    session: 's',
    untilMs: 10 * 60_000,
    intervalMs: 60_000,
    keep: o.keep ?? false,
    now: () => clock.t,
    sleep: async (ms) => {
      if (done) return;
      clock.t += ms;
    },
    acquire: async () => o.lock !== false,
    releaseLock: () => undefined,
    start: () => {
      started.push('cmd');
      if (o.exit?.error) finish(o.exit);
      return job;
    },
    abortCode: o.abortCode ?? (() => null),
    releaseBackoffMs: [1000, 2000],
    newCommandId: () => 'cmd-1',
  };
  return { res, opts, beats, releases, started, finish, clock };
};

describe('runGrant', () => {
  it('row 1: a keepalive already beats the request: nothing is started, exit 2', async () => {
    const r = rig({ lock: false });
    expect(await runGrant(r.res as never, r.opts, SIGNALS)).toMatchObject({ started: false, exitCode: 2, reason: 'keepalive-exists' });
    expect(r.started).toEqual([]);
  });

  it('rows 2, 3, 4: an unknown request is exit 2, a timeout (or an unreadable status) is exit 4, a request that ends without a grant is exit 5; the command is never started', async () => {
    const unknown = rig({ status: () => ({ requestKey: 'k', state: 'ended', event: null, leases: [], refusal: 'unknown-request' }) });
    expect(await runGrant(unknown.res as never, unknown.opts, SIGNALS)).toMatchObject({ started: false, exitCode: 2, reason: 'unknown-request' });
    const slow = rig({ status: () => queued });
    expect(await runGrant(slow.res as never, { ...slow.opts, untilMs: 3000 }, SIGNALS)).toMatchObject({ started: false, exitCode: 4, reason: 'wait-timeout' });
    const down = rig({ status: () => { throw new Error('server down'); } });
    expect(await runGrant(down.res as never, { ...down.opts, untilMs: 3000 }, SIGNALS)).toMatchObject({ started: false, exitCode: 4, reason: 'wait-unreadable' });
    const gone = rig({ status: () => ({ requestKey: 'k', state: 'ended', event: 'withdrawn', leases: [{ id: 'l1', state: 'released' }] }) });
    expect(await runGrant(gone.res as never, gone.opts, SIGNALS)).toMatchObject({ started: false, exitCode: 5, reason: 'ended-before-grant' });
    for (const x of [unknown, slow, down, gone]) expect(x.started).toEqual([]);
  });

  it('rows 5, 7, 8: granted starts the command, which is beaten as working with a job open each interval; at its exit the final beat closes the job and the grant is given back (outcome ok), the exit code is the command\'s', async () => {
    const r = rig({ exitAfterBeats: 3, exit: { code: 0, signal: null } });
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(r.started).toEqual(['cmd']);
    expect(res).toMatchObject({ started: true, exitCode: 0, grantEnded: null, released: ['l1'] });
    const working = r.beats.filter((b) => b.jobOpen === true);
    expect(working.length).toBeGreaterThanOrEqual(3);
    expect(working.every((b) => b.phase === 'working')).toBe(true);
    expect(r.beats[r.beats.length - 1]).toMatchObject({ leaseId: 'l1', phase: 'idle', jobOpen: false });
    expect(r.releases).toEqual([expect.objectContaining({ leaseId: 'l1', contractProtection: 'free', outcome: 'ok', reason: 'returned' })]);
  });

  it('row 8: a failing command gives the grant back with outcome fail and its own exit code; a signal is 128 + n; --keep gives nothing back', async () => {
    const failed = rig({ exitAfterBeats: 1, exit: { code: 3, signal: null } });
    expect(await runGrant(failed.res as never, failed.opts, SIGNALS)).toMatchObject({ exitCode: 3 });
    expect(failed.releases[0]).toMatchObject({ outcome: 'fail' });
    const sig = rig({ exitAfterBeats: 1, exit: { code: null, signal: 'SIGTERM' } });
    expect(await runGrant(sig.res as never, sig.opts, SIGNALS)).toMatchObject({ exitCode: 143, signal: 'SIGTERM' });
    const kept = rig({ exitAfterBeats: 1, exit: { code: 0, signal: null }, keep: true });
    expect(await runGrant(kept.res as never, kept.opts, SIGNALS)).toMatchObject({ exitCode: 0, released: [] });
    expect(kept.releases).toEqual([]);
    expect(kept.beats[kept.beats.length - 1]).toMatchObject({ phase: 'idle', jobOpen: false }); // the job is closed even when the grant is kept
  });

  it('row 6: a command that cannot be started gives exit 127, still closes the job and gives the grant back', async () => {
    const r = rig({ exit: { code: null, signal: null, error: 'spawn nope ENOENT' } });
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ started: true, exitCode: 127, spawnError: 'spawn nope ENOENT', released: ['l1'] });
    expect(r.releases[0]).toMatchObject({ outcome: 'fail' });
  });

  it('row 9: a grant that ends while the command runs stops the command (and its children), and the exit code is 6, not the command\'s (task 2063)', async () => {
    let reads = 0;
    const r = rig({ status: () => (++reads <= 3 ? granted : { requestKey: 'k', state: 'ended', event: null, leases: [{ id: 'l1', state: 'released' }] }) });
    let stops = 0;
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      (r as unknown as { stopJob: () => void }).stopJob = () => resolve({ code: 1, signal: 'SIGTERM' });
    });
    r.opts.start = () => ({ exited, stop: () => { stops++; (r as unknown as { stopJob: () => void }).stopJob(); } });
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(stops).toBe(1);
    expect(res).toMatchObject({ started: true, exitCode: EXIT_GRANT_ENDED, grantEnded: 'lease-ended', released: [] });
  });

  it('row 10: a stop signal ends the grant with outcome aborted', async () => {
    const r = rig({ exitAfterBeats: 1, exit: { code: null, signal: 'SIGINT' }, abortCode: () => 130 });
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ exitCode: 130 });
    expect(r.releases[0]).toMatchObject({ outcome: 'aborted' });
  });

  it('a failing beat or release by transport never changes the command\'s exit code', async () => {
    const r = rig({ exitAfterBeats: 2, exit: { code: 4, signal: null }, heartbeat: (_a, n) => { if (n === 2) throw new Error('timeout'); return { ok: true, state: 'granted', refusal: null }; } });
    (r.res as { release: unknown }).release = async () => { throw new Error('server down'); };
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ exitCode: 4, released: [], releaseRefusals: [{ leaseId: 'l1', refusal: expect.stringContaining('server down') }] });
  });

  it('exitCodeOf: the code, 128 + n for a signal, 127 for a spawn error', () => {
    expect(exitCodeOf({ code: 5, signal: null }, SIGNALS)).toBe(5);
    expect(exitCodeOf({ code: null, signal: 'SIGINT' }, SIGNALS)).toBe(130);
    expect(exitCodeOf({ code: null, signal: null, error: 'x' }, SIGNALS)).toBe(127);
    expect(exitCodeOf({ code: null, signal: null }, SIGNALS)).toBe(1);
  });

  it('the grant is given back at the exit even when the server cannot be read then: the ids are those seen when the grant arrived, and a failing release is tried again after each pause', async () => {
    let reads = 0;
    const r = rig({ exitAfterBeats: 2, exit: { code: 0, signal: null }, status: () => { if (++reads > 4) throw new Error('server down'); return granted; }, releaseFails: 2 });
    const t0 = r.clock.t;
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ started: true, exitCode: 0, released: ['l1'], releaseRefusals: [] });
    expect(r.releases).toHaveLength(1);
    expect(r.clock.t - t0).toBeGreaterThanOrEqual(3000); // the two pauses of the backoff, 1 s and 2 s, were waited
  });

  it('a release that never gets through is said so, keeps the command\'s exit code and leaves the lease to the inactive rule', async () => {
    const r = rig({ exitAfterBeats: 1, exit: { code: 9, signal: null }, releaseFails: 99 });
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ started: true, exitCode: 9, released: [] });
    expect((res as { releaseRefusals: Array<{ refusal: string }> }).releaseRefusals[0]?.refusal).toMatch(/inactive rule/);
  });

  it('a stop during the wait cancels it: the request is withdrawn, nothing is started, the exit code says which signal', async () => {
    let stop: number | null = null;
    const r = rig({ status: () => queued, abortCode: () => stop });
    const open = { ...r.opts, sleep: async (ms: number) => { r.clock.t += ms; if (r.clock.t >= 3000) stop = 130; } };
    const res = await runGrant(r.res as never, open, SIGNALS);
    expect(res).toMatchObject({ started: false, exitCode: 130, reason: 'aborted', released: ['l1'] });
    expect(r.started).toEqual([]);
    expect(r.releases[0]).toMatchObject({ leaseId: 'l1', outcome: 'aborted' });
  });

  it('a stop that arrives together with the grant does not start the command: the grant is given back', async () => {
    const r = rig({ abortCode: () => 143 });
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ started: false, exitCode: 143, reason: 'aborted', released: ['l1'] });
    expect(r.started).toEqual([]);
  });

  it('a stop whose child ends with a plain code (no signal, as after a tree kill on Windows) still exits with the stop code', async () => {
    let stopped = false;
    const r = rig({ exitAfterBeats: 1, exit: { code: 1, signal: null }, abortCode: () => (stopped ? 143 : null) });
    const start = r.opts.start;
    r.opts.start = () => {
      stopped = true;
      return start();
    };
    const res = await runGrant(r.res as never, r.opts, SIGNALS);
    expect(res).toMatchObject({ started: true, exitCode: 143 });
    expect(r.releases[0]).toMatchObject({ outcome: 'aborted' });
  });

  it('a start that throws gives the grant back by the ids seen at its arrival, drops the lock and rethrows', async () => {
    const r = rig();
    let lockDropped = false;
    const opts = { ...r.opts, releaseLock: () => { lockDropped = true; }, start: () => { throw new Error('spawn blew up'); } };
    await expect(runGrant(r.res as never, opts, SIGNALS)).rejects.toThrow('spawn blew up');
    expect(r.releases[0]).toMatchObject({ outcome: 'fail' });
    expect(lockDropped).toBe(true);
  });

  it('a keepalive that breaks while the command runs stops the command, then gives the grant back and rethrows', async () => {
    const r = rig();
    let up = false;
    r.opts.sleep = async () => {
      if (up) throw new TypeError('bad state');
    };
    const order: string[] = [];
    const start = r.opts.start;
    r.opts.start = () => {
      const job = start();
      up = true;
      return { ...job, stop: () => { order.push('stop'); r.finish({ code: 1, signal: null }); } };
    };
    await expect(runGrant(r.res as never, r.opts, SIGNALS)).rejects.toThrow('bad state');
    expect(order).toEqual(['stop']);
    expect(r.releases[0]).toMatchObject({ outcome: 'fail' });
  });
});
