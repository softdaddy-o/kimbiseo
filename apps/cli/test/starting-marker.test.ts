import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// These cases are about real processes (a live pid in the marker, a real server), so they call the binary.
import { kimProcess as kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// The race "server start vs kim lock": a server waits for the database lock that a short-lived command holds. When the
// command lets go, a `kim` client must not take the lock before the waiting server does. The server leaves server.starting;
// a client honors it. The first tests set the exact instant of the race (the lock is free, a server waits) without any timing.

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const serverBin = join(root, 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const procs: Array<ReturnType<typeof spawn>> = [];
const timers: NodeJS.Timeout[] = [];
afterEach(() => {
  for (const t of timers.splice(0)) clearInterval(t);
  for (const p of procs.splice(0)) if (p.exitCode === null && p.signalCode === null) p.kill();
  for (const h of homes.splice(0)) h.cleanup();
});
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
const marker = (home: TestHome) => join(home.home, 'server.starting');
/** What a waiting server does: write the marker now and renew it, so it is never stale while the test runs. */
function waitingServer(home: TestHome, pid: number): void {
  // Written the way the server writes it (a temporary file, then a rename): a plain write truncates the file first, and a client that
  // reads in that instant sees an empty marker, takes it for none and takes the lock, which made this test fail now and then.
  const write = () => {
    const tmp = marker(home) + '.tmp';
    writeFileSync(tmp, JSON.stringify({ pid, at: Date.now() }));
    renameSync(tmp, marker(home));
  };
  write();
  timers.push(setInterval(write, 200));
}
const quick = (home: TestHome) => ({ ...home, env: { ...home.env, KIM_STARTUP_GRACE_MS: '800' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a client and a server that waits for the database lock', { timeout: 180_000 }, () => {
  it('the lock is free and a live server waits: the client does not take it, it reports that a server is starting', async () => {
    const home = fresh();
    waitingServer(home, process.pid);
    const r = await kim(quick(home), ['status', '--json']);
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/a server \(pid \d+\) is starting and waits for the database/);
  });

  it('the same instant with a stale marker, or the marker of a dead process: the client takes the lock as before (fail-open)', async () => {
    const home = fresh();
    writeFileSync(marker(home), JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 }));
    expect(JSON.parse((await kim(quick(home), ['status', '--json'])).stdout).mode).toBe('local');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid as number;
    writeFileSync(marker(home), JSON.stringify({ pid: dead, at: Date.now() }));
    expect(JSON.parse((await kim(quick(home), ['status', '--json'])).stdout).mode).toBe('local');
  });

  it('integration, not the race itself (that is the first test): a real server leaves the marker while it waits behind a holder, the client waits for it, and the marker is gone once it serves', async () => {
    const home = fresh();
    const env = { ...home.env, KIM_SERVER_LOCK_WAIT_MS: '120000' };
    // A holder that keeps the database until the test ends it.
    const code = "import { createHost } from '@kimbiseo/host'; await createHost({ home: process.env.KIMBISEO_HOME }); await new Promise(() => {});";
    const holder = spawn(process.execPath, ['--input-type=module', '-e', code], { env, cwd: join(root, 'apps', 'cli'), windowsHide: true, stdio: 'ignore' });
    procs.push(holder);
    const lockHeld = (dir: string): boolean =>
      readdirSync(dir, { withFileTypes: true }).some((e) => {
        const p = join(dir, e.name);
        return e.isDirectory() ? lockHeld(p) : e.name.endsWith('.lock') && readFileSync(p, 'utf8').includes('"pid":' + holder.pid);
      });
    for (const end = Date.now() + 120_000; !lockHeld(home.home); await sleep(100)) if (Date.now() > end) throw new Error('the holder never took the lock');
    const server = spawn(process.execPath, [serverBin, '--home', home.home], { env, windowsHide: true, stdio: 'ignore' });
    procs.push(server);
    for (const end = Date.now() + 60_000; !existsSync(marker(home)); await sleep(50)) if (Date.now() > end) throw new Error('the waiting server left no marker');
    expect(JSON.parse(readFileSync(marker(home), 'utf8')).pid).toBe(server.pid);

    // The holder lets go while the client is waiting with a long grace time: the server must be the one that gets the lock.
    const status = kim({ ...home, env: { ...home.env, KIM_STARTUP_GRACE_MS: '90000' } }, ['status', '--json']);
    await sleep(1000);
    holder.kill();
    const r = await status;
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).mode).toBe('server');
    expect(existsSync(marker(home))).toBe(false);
    await kim(home, ['server', 'stop']);
  });
});
