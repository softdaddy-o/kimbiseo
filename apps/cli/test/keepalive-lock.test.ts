import { spawn } from 'node:child_process';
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
    expect((await awaitKeepaliveOwner(d, 'req', { pid: stray.pid!, born }, { waitMs: 300 }))?.pid).toBe(owner);
  });

  it('a start whose process has already ended is given up at once, not after the whole wait; a slow start is waited for and not ended', async () => {
    const d = dir();
    mkdirSync(d, { recursive: true });
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    const goneExit = new Promise((r) => gone.on('exit', r));
    const born = await processStartTime(gone.pid!);
    await goneExit;
    const t0 = Date.now();
    expect(await awaitKeepaliveOwner(d, 'req', { pid: gone.pid!, born }, { waitMs: 60_000 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5_000);
    // a child that is alive and takes the file late: waited for (the wait is not a guess of the start time), and left alone
    const slow = live();
    const killed: number[] = [];
    const late = setTimeout(() => void acquireKeepalive(d, 'late', 5, slow), 1_500);
    const owner = await awaitKeepaliveOwner(d, 'late', { pid: slow, born: await processStartTime(slow) }, { waitMs: 30_000, kill: (p) => killed.push(p) });
    clearTimeout(late);
    expect(owner?.pid).toBe(slow);
    expect(killed).toEqual([]);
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
    expect(await awaitKeepaliveOwner(d, 'other-req', { pid: other, born: null }, { waitMs: 200, kill: (p) => killed.push(p) })).toBeNull();
    expect(killed).toEqual([]);
    // and when the file of the same request is another process's, the timed-out start does not remove it
    expect(await awaitKeepaliveOwner(d, 'req', { pid: other + 1, born: wrongBorn }, { waitMs: 0 })).not.toBeNull();
    expect((await liveKeepalive(d, 'req'))?.pid).toBe(other);
  });
});
