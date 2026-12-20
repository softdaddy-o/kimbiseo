import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { processStartTime } from '@kimbiseo/contracts';
import { acquireKeepalive, awaitKeepaliveOwner, liveKeepalive, releaseKeepalive } from '../src/keepalive-lock.js';

// lease-reclaim.md 6.3: one keepalive per request. Real processes stand for the owners, so liveness is the real one.

const kids: ChildProcess[] = [];
const live = (): number => {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  kids.push(c);
  return c.pid!;
};
afterEach(() => {
  while (kids.length) kids.pop()!.kill();
});
// The file of a request's lock, written as `keepalive-lock.ts` names it, so a test can leave a lock of any shape.
const putLock = (d: string, key: string, o: Record<string, unknown>) => {
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`), JSON.stringify(o));
};
const dir = () => join(mkdtempSync(join(tmpdir(), 'kim-ka-')), 'keepalive');

describe('one keepalive per request', () => {
  it('the first takes it; a second, for the same request, is told who holds it; another request is free', async () => {
    const d = dir();
    const a = live();
    const b = live();
    expect(await acquireKeepalive(d, 'req-1', 111, a)).toMatchObject({ ok: true });
    expect(await acquireKeepalive(d, 'req-1', 111, b)).toMatchObject({ ok: false, owner: { pid: a, jobPid: 111 } });
    expect(await acquireKeepalive(d, 'req-2', 222, b)).toMatchObject({ ok: true });
    expect((await liveKeepalive(d, 'req-1'))?.pid).toBe(a);
  });

  it('the token of a start is written into its lock and read back; a lock without one has none', async () => {
    const d = dir();
    const a = live();
    await acquireKeepalive(d, 'tok', 1, a, 'start-1');
    expect((await liveKeepalive(d, 'tok'))?.token).toBe('start-1');
    await acquireKeepalive(d, 'plain', 1, a);
    expect((await liveKeepalive(d, 'plain'))?.token).toBeUndefined();
  });

  it('two starts at once end with exactly one owner', async () => {
    const d = dir();
    const [a, b] = [live(), live()];
    const r = await Promise.all([acquireKeepalive(d, 'req', 1, a), acquireKeepalive(d, 'req', 1, b)]);
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(readdirSync(d)).toHaveLength(1);
  });

  it('a dead owner leaves a stale file that is replaced; a file that cannot be read is replaced too', async () => {
    const d = dir();
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => gone.on('exit', r));
    const a = live();
    expect(await acquireKeepalive(d, 'req', 1, gone.pid!)).toMatchObject({ ok: true });
    expect(await liveKeepalive(d, 'req')).toBeNull();
    expect(await acquireKeepalive(d, 'req', 1, a)).toMatchObject({ ok: true });
    releaseKeepalive(d, 'req', { pid: a, born: await processStartTime(a) });
    const file = join(d, readdirSync(d).length ? readdirSync(d)[0]! : 'x');
    expect(existsSync(file)).toBe(false);
    expect(await acquireKeepalive(d, 'req', 1, a)).toMatchObject({ ok: true });
    writeFileSync(join(d, readdirSync(d)[0]!), 'not json');
    expect(await acquireKeepalive(d, 'req', 1, live())).toMatchObject({ ok: true });
  });

  it('only the holder gives it back', async () => {
    const d = dir();
    const a = live();
    await acquireKeepalive(d, 'req', 1, a);
    releaseKeepalive(d, 'req', { pid: a + 1, born: null });
    expect((await liveKeepalive(d, 'req'))?.pid).toBe(a);
    // the same pid with another start time is another process (pid reuse): the file stays
    releaseKeepalive(d, 'req', { pid: a, born: Date.now() - 3_600_000 });
    expect((await liveKeepalive(d, 'req'))?.pid).toBe(a);
    releaseKeepalive(d, 'req', { pid: a, born: await processStartTime(a) });
    expect(await liveKeepalive(d, 'req')).toBeNull();
  });

  const put = (d: string, key: string, o: Record<string, unknown>) => {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, readdirSync(d)[0] ?? 'f.json'), JSON.stringify(o));
  };

  it('a lock without a readable start time is not an eternal block: replaceable when its pid is gone or when it is older than the limit', async () => {
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => gone.on('exit', r));
    const a = live();
    // the file is made by a real acquire (it names the key), then rewritten with an unreadable start time
    const d = dir();
    await acquireKeepalive(d, 'req', 5, a);
    put(d, 'req', { pid: gone.pid, born: null, jobPid: 5, at: Date.now() });
    expect(await liveKeepalive(d, 'req')).toBeNull(); // owner gone
    put(d, 'req', { pid: a, born: null, jobPid: 5, at: Date.now() });
    expect((await liveKeepalive(d, 'req'))?.pid).toBe(a); // live pid, young file: live
    put(d, 'req', { pid: a, born: null, jobPid: 5, at: Date.now() - 25 * 3_600_000 });
    expect(await liveKeepalive(d, 'req')).toBeNull(); // too old to be believed
    expect(await acquireKeepalive(d, 'req', 5, live())).toMatchObject({ ok: true });
  });

  it('a recorded start time that cannot be read now (unknown) is bound by the age limit too: young is live, old is stale', async () => {
    const d = dir();
    const a = live();
    await acquireKeepalive(d, 'req', 5, a);
    const unknown = async () => 'unknown' as const;
    const day = 24 * 3_600_000;
    expect((await liveKeepalive(d, 'req', Date.now(), day, unknown))?.pid).toBe(a);
    expect(await liveKeepalive(d, 'req', Date.now() + day + 60_000, day, unknown)).toBeNull();
    // alive stays live whatever the age; dead is stale whatever the age
    expect((await liveKeepalive(d, 'req', Date.now() + 3 * day, day, async () => 'alive'))?.pid).toBe(a);
    expect(await liveKeepalive(d, 'req', Date.now(), day, async () => 'dead')).toBeNull();
  });

  it('a pid that exists but was started at another time than the lock records is not the owner (pid reuse)', async () => {
    const d = dir();
    const a = live();
    await acquireKeepalive(d, 'req', 5, a);
    put(d, 'req', { pid: a, born: Date.now() - 3_600_000, jobPid: 5, at: Date.now() });
    expect(await liveKeepalive(d, 'req')).toBeNull();
  });

  it('a start that nobody took in time ends the process that was started (pid and start time match) and leaves no file', async () => {
    const d = dir();
    mkdirSync(d, { recursive: true });
    const stray = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
    const exited = new Promise((r) => stray.on('exit', r));
    const born = await processStartTime(stray.pid!);
    expect(born).not.toBeNull();
    expect(await awaitKeepaliveOwner(d, 'req', { pid: stray.pid!, born }, { waitMs: 300 })).toBeNull();
    await exited;
    expect(readdirSync(d)).toHaveLength(0);
    // one that took it is returned and left alone
    const owner = live();
    await acquireKeepalive(d, 'req', 5, owner);
    expect(await awaitKeepaliveOwner(d, 'req', { pid: stray.pid!, born }, { waitMs: 300 })).toMatchObject({ pid: owner });
  });

  describe('the wait for a started keepalive (a fake clock: no test depends on real time)', () => {
    // `step` ms pass at each sleep; `pidAlive` and `state` answer from the test.
    const clock = () => {
      let t = 0;
      return { now: () => t, sleep: async (ms: number) => void (t += ms), at: () => t };
    };

    it('a child that is gone is given up at once, not at the cap', async () => {
      const d = dir();
      const c = clock();
      expect(await awaitKeepaliveOwner(d, 'req', { pid: 4242, born: 1 }, { waitMs: 300_000, now: c.now, sleep: c.sleep, pidAlive: () => false })).toBeNull();
      expect(c.at()).toBe(0);
    });

    it('a child that is alive is waited for until it takes the file (here after 40 s of fake time), and is never ended', async () => {
      const d = dir();
      const c = clock();
      const owner = live();
      const killed: number[] = [];
      const sleep = async (ms: number) => {
        await c.sleep(ms);
        if (c.at() >= 40_000) await acquireKeepalive(d, 'req', 5, owner);
      };
      const got = await awaitKeepaliveOwner(d, 'req', { pid: 4242, born: 1 }, { waitMs: 300_000, now: c.now, sleep, pidAlive: () => true, state: async () => 'alive', kill: (p) => killed.push(p) });
      expect(got).toMatchObject({ pid: owner });
      expect(killed).toEqual([]);
    });

    it('at the cap: a child that is identified as the one started is ended and its file removed; a child that exists but cannot be identified is left alone and reported unverified', async () => {
      const d = dir();
      const c = clock();
      const killed: number[] = [];
      let dead = false;
      expect(await awaitKeepaliveOwner(d, 'req', { pid: 4242, born: 1 }, { waitMs: 5_000, now: c.now, sleep: c.sleep, pidAlive: () => !dead, state: async () => 'alive', kill: (p) => void (killed.push(p), (dead = true)) })).toBeNull();
      expect(killed).toEqual([4242]);
      expect(c.at()).toBeGreaterThanOrEqual(5_000);
      const c2 = clock();
      expect(await awaitKeepaliveOwner(d, 'req', { pid: 4243, born: 1 }, { waitMs: 5_000, now: c2.now, sleep: c2.sleep, pidAlive: () => true, state: async () => 'unknown', kill: (p) => killed.push(p) })).toBe('unverified');
      expect(await awaitKeepaliveOwner(d, 'req', { pid: 4244, born: null }, { waitMs: 5_000, now: c2.now, sleep: c2.sleep, pidAlive: () => true, kill: (p) => killed.push(p) })).toBe('unverified');
      expect(killed).toEqual([4242]);
    });

    it('at the cap a kill that fails, or a process that is still there after it, leaves the lock and answers unverified; a process that is gone gives the lock back', async () => {
      const d = dir();
      const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
      const born = (await processStartTime(gone.pid!)) ?? Date.now();
      await new Promise((r) => (gone.exitCode !== null ? r(null) : gone.on('exit', r)));
      const lock = () => putLock(d, 'req', { pid: gone.pid!, born, jobPid: 1, at: Date.now() });
      const files = () => readdirSync(d).length;
      // the kill throws and the process stays
      lock();
      const c = clock();
      expect(await awaitKeepaliveOwner(d, 'req', { pid: gone.pid!, born }, { waitMs: 1_000, now: c.now, sleep: c.sleep, pidAlive: () => true, state: async () => 'alive', kill: () => { throw new Error('denied'); } })).toBe('unverified');
      expect(files()).toBe(1);
      // the kill returns but the process is still there
      const c1 = clock();
      expect(await awaitKeepaliveOwner(d, 'req', { pid: gone.pid!, born }, { waitMs: 1_000, now: c1.now, sleep: c1.sleep, pidAlive: () => true, state: async () => 'alive', kill: () => undefined })).toBe('unverified');
      expect(files()).toBe(1);
      // the kill throws because the process just ended: it is gone, the lock is given back
      const c2 = clock();
      let up = true;
      expect(await awaitKeepaliveOwner(d, 'req', { pid: gone.pid!, born }, { waitMs: 1_000, now: c2.now, sleep: c2.sleep, pidAlive: () => up, state: async () => 'alive', kill: () => { up = false; throw new Error('no such process'); } })).toBeNull();
      expect(files()).toBe(0);
    });

    it('a lock without a start time is the ready signal only when it is the started process\'s own: an earlier run\'s is not waited on', async () => {
      const d = dir();
      const other = live();
      putLock(d, 'req', { pid: other, born: null, jobPid: 1, at: Date.now() });
      const c = clock();
      // not the child's: the wait goes on to the cap and the child (identified) is ended
      let up = true;
      expect(await awaitKeepaliveOwner(d, 'req', { pid: 4242, born: 1 }, { waitMs: 1_000, now: c.now, sleep: c.sleep, pidAlive: (p) => (p === 4242 ? up : true), state: async () => 'alive', kill: () => void (up = false) })).toBeNull();
      // the child's own lock without a start time is the ready signal when it carries the token of this start ...
      const c3 = clock();
      putLock(d, 'req', { pid: other, born: null, jobPid: 1, at: Date.now(), token: 'this-start' });
      expect(await awaitKeepaliveOwner(d, 'req', { pid: other, born: 1 }, { waitMs: 1_000, now: c3.now, sleep: c3.sleep, token: 'this-start' })).toMatchObject({ pid: other });
      // ... and is an earlier run's leftover, not waited on, with another token, with no token, or when the caller gave none (whatever the pid, the time or the clock)
      for (const lock of [{ token: 'an-earlier-start' }, {}]) {
        putLock(d, 'req', { pid: other, born: null, jobPid: 1, at: Date.now(), ...lock });
        const c4 = clock();
        let up2 = true;
        expect(await awaitKeepaliveOwner(d, 'req', { pid: other, born: 1 }, { waitMs: 1_000, now: c4.now, sleep: c4.sleep, token: 'this-start', pidAlive: () => up2, state: async () => 'alive', kill: () => void (up2 = false) })).toBeNull();
      }
      putLock(d, 'req', { pid: other, born: null, jobPid: 1, at: Date.now(), token: 'this-start' });
      const c5 = clock();
      let up3 = true;
      expect(await awaitKeepaliveOwner(d, 'req', { pid: other, born: 1 }, { waitMs: 1_000, now: c5.now, sleep: c5.sleep, pidAlive: () => up3, state: async () => 'alive', kill: () => void (up3 = false) })).toBeNull();
      // a lock with a start time is a verified keepalive whatever its token (another start that won)
      const won = live();
      const d2 = dir();
      expect(await acquireKeepalive(d2, 'req', 5, won, 'someone-elses')).toMatchObject({ ok: true });
      expect(await awaitKeepaliveOwner(d2, 'req', { pid: 4242, born: 1 }, { waitMs: 1_000, now: () => 0, sleep: async () => undefined, token: 'this-start' })).toMatchObject({ pid: won, token: 'someone-elses' });
    });

    it('a recycled pid (the start time no longer matches) is noticed by the periodic full check, long before the cap', async () => {
      const d = dir();
      const c = clock();
      expect(await awaitKeepaliveOwner(d, 'req', { pid: 4242, born: 1 }, { waitMs: 300_000, now: c.now, sleep: c.sleep, pidAlive: () => true, state: async () => 'dead' })).toBeNull();
      expect(c.at()).toBeLessThan(10_000);
    });
  });

  it('a recycled pid is never ended and never costs another keepalive its file: an unrelated live process and its own lock survive a timed-out start', async () => {
    const d = dir();
    const other = live(); // stands for whatever now owns the pid the child had
    expect(await acquireKeepalive(d, 'req', 5, other)).toMatchObject({ ok: true });
    // the child's file was never made; its recorded start time is not that of the process that holds the pid now
    const killed: number[] = [];
    const wrongBorn = Date.now() - 3_600_000;
    // a different request, so the wait really times out
    expect(await awaitKeepaliveOwner(d, 'other-req', { pid: other, born: wrongBorn }, { waitMs: 200, kill: (p) => killed.push(p) })).toBeNull();
    expect(killed).toEqual([]);
    expect((await liveKeepalive(d, 'req'))?.pid).toBe(other);
    // an unknown start time: nothing is touched either
    expect(await awaitKeepaliveOwner(d, 'other-req', { pid: other, born: null }, { waitMs: 200, kill: (p) => killed.push(p) })).toBe('unverified');
    expect(killed).toEqual([]);
    // and when the file of the same request is another process's, the timed-out start does not remove it
    expect(await awaitKeepaliveOwner(d, 'req', { pid: other + 1, born: wrongBorn }, { waitMs: 0 })).not.toBeNull();
    expect((await liveKeepalive(d, 'req'))?.pid).toBe(other);
  });
});
