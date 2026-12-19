import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnJob } from '../src/grant-run-process.js';
import { kim, kimProcess, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const serverBin = join(resolve(fileURLToPath(new URL('../../..', import.meta.url))), 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  // One fake resource plugin and two resources of capacity 1.
  const pluginsFile = join(h.home, 'config', 'plugins.json');
  const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
  const world = { m1: { present: true, available: true }, m2: { present: true, available: true } };
  plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world } });
  writeFileSync(pluginsFile, JSON.stringify(plugins));
  const dir = join(h.home, 'config', 'resources.d');
  mkdirSync(dir, { recursive: true });
  for (const id of ['m1', 'm2']) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schemaVersion: 1, id, plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

const json = (s: string) => JSON.parse(s) as Record<string, any>;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// lease-reclaim.md 6.4: `kim grant run` against a real server and real commands.
describe('kim grant run', () => {
  it('waits for the grant, runs the command under it and gives the grant back; --keep keeps it; a command that is not granted in time is never started; a failed start is 127', async () => {
    const home = fresh();
    const dir = mkdtempSync(join(tmpdir(), 'kim-run-'));
    const mark = (n: string) => join(dir, n);
    const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    const touch = (n: string, code = 0, ms = 0) => ['node', '-e', `setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(mark(n))}, 'x'); process.exit(${code}); }, ${ms})`];
    try {
      const end = Date.now() + 90_000;
      for (;;) {
        const r = await kim(home, ['status', '--json', '--server']);
        if (r.code === 0 && json(r.stdout).mode === 'server') break;
        if (Date.now() > end) throw new Error('server did not come up');
        await wait(300);
      }
      // a granted request: the command runs, its exit code is ours, the grant is given back with outcome fail
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
      const a = await kimProcess(home, ['grant', 'run', 'ka', '--session', 'sess-a', '--json', '--', ...touch('a', 3)]);
      expect(a.code, a.stderr).toBe(3);
      expect(existsSync(mark('a'))).toBe(true);
      expect(json(a.stdout.trim().split('\n').pop()!)).toMatchObject({ started: true, exitCode: 3, released: [expect.any(String)] });
      expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout).leases[0].state).toBe('released');

      // --keep: the grant stays, the job is closed
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
      const b = await kimProcess(home, ['grant', 'run', 'kb', '--session', 'sess-b', '--keep', '--json', '--', ...touch('b')]);
      expect(b.code, b.stderr).toBe(0);
      expect(json((await kim(home, ['grant', 'status', 'kb', '--json'])).stdout).leases[0]).toMatchObject({ state: 'granted', jobOpen: false });

      // not granted in time: exit 4, the command is not started
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-c', '--key', 'kc']);
      const c = await kimProcess(home, ['grant', 'run', 'kc', '--session', 'sess-c', '--timeout', '2', '--', ...touch('c')]);
      expect(c.code, c.stderr).toBe(4);
      expect(existsSync(mark('c'))).toBe(false);
      expect(c.stderr).toMatch(/NOT GRANTED YET/);

      // the request ends while waiting: exit 5, not started
      const waiting = kimProcess(home, ['grant', 'run', 'kc', '--session', 'sess-c', '--timeout', '60', '--', ...touch('c2')]);
      await wait(2500);
      expect((await kim(home, ['grant', 'release', 'kc', '--session', 'sess-c'])).code).toBe(0);
      const c2 = await waiting;
      expect(c2.code, c2.stderr).toBe(5);
      expect(existsSync(mark('c2'))).toBe(false);

      // while the command runs the lease is beaten as working with a job open; the grant arrives in the queue and the command starts at once
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-d', '--key', 'kd']);
      const running = kimProcess(home, ['grant', 'run', 'kd', '--session', 'sess-d', '--timeout', '60', '--', ...touch('d', 0, 15000)]);
      await wait(2500);
      expect((await kim(home, ['grant', 'release', 'kb', '--session', 'sess-b', '--contract-protection', 'free'])).code).toBe(0);
      // the command starts when the grant arrives; poll until its lease shows the job open (no fixed sleep: a loaded machine starts late)
      let live: Record<string, any> = {};
      for (let i = 0; i < 40; i++) {
        live = json((await kim(home, ['grant', 'status', 'kd', '--json'])).stdout).leases[0];
        if (live.jobOpen === true) break;
        await wait(1000);
      }
      expect(live).toMatchObject({ state: 'granted', phase: 'working', jobOpen: true });
      const d = await running;
      expect(d.code, d.stderr).toBe(0);
      expect(existsSync(mark('d'))).toBe(true);
      expect(json((await kim(home, ['grant', 'status', 'kd', '--json'])).stdout).leases[0].state).toBe('released');

      // a command that cannot be started: 127, and the grant is still given back
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-e', '--key', 'ke']);
      const e = await kimProcess(home, ['grant', 'run', 'ke', '--session', 'sess-e', '--', 'no-such-command-for-kim-grant-run']);
      expect(e.code, e.stderr).toBe(127);
      expect(e.stderr).toMatch(/could not start the command/);
      expect(json((await kim(home, ['grant', 'status', 'ke', '--json'])).stdout).leases[0].state).toBe('released');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  }, 180_000);
});

describe('spawnJob', () => {
  it('runs the command with no shell, inherited stdio, and as its own process group leader off Windows (killTree signals the group)', () => {
    let seen: Record<string, unknown> = {};
    const fake = ((_f: string, _a: string[], o: Record<string, unknown>) => {
      seen = o;
      const h: Record<string, unknown> = {};
      return { pid: 4242, once: (e: string, fn: unknown) => void (h[e] = fn) };
    }) as never;
    spawnJob('cmd', ['x'], fake);
    expect(seen).toMatchObject({ stdio: 'inherit', shell: false, windowsHide: true, detached: process.platform !== 'win32' });
  });
});
