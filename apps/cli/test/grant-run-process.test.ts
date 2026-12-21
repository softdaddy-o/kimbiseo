import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
// One server serves the whole describe (it comes up in `beforeAll`, with a limit of its own). Each scenario is a test of its own, so each has its own
// limit: the five of them in one test shared one, and a busy machine failed it although every step was right. A scenario leaves no grant behind.
describe('kim grant run', () => {
  let home: TestHome;
  let dir: string;
  let child: ReturnType<typeof spawn>;
  let exited: Promise<void>;
  const mark = (n: string) => join(dir, n);
  const touch = (n: string, code = 0, ms = 0) => ['node', '-e', `setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(mark(n))}, 'x'); process.exit(${code}); }, ${ms})`];
  /** Another session holds the only place of m1 (so a request for it queues). */
  const hold = async (session: string, key: string) => {
    await kim(home, ['grant', 'request', 'm1', '--session', session, '--key', key]);
    expect(json((await kim(home, ['grant', 'status', key, '--json'])).stdout).leases[0].state).toBe('granted');
  };
  const free = async (session: string, key: string) => {
    expect((await kim(home, ['grant', 'release', key, '--session', session, '--contract-protection', 'free'])).code).toBe(0);
  };

  beforeAll(async () => {
    home = fresh();
    homes.splice(homes.indexOf(home), 1); // the home lives until `afterAll`, not until the end of the first test
    dir = mkdtempSync(join(tmpdir(), 'kim-run-'));
    child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    exited = new Promise<void>((r) => child.once('exit', () => r()));
    const end = Date.now() + 90_000;
    for (;;) {
      const r = await kim(home, ['status', '--json', '--server']);
      if (r.code === 0 && json(r.stdout).mode === 'server') break;
      if (Date.now() > end) throw new Error('server did not come up');
      await wait(300);
    }
  }, 240_000);
  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await exited?.catch(() => undefined);
    await home?.cleanup();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('passes an argument that starts with - to the command untouched, with no -- written (task 2063)', async () => {
    await kim(home, ['grant', 'request', 'm2', '--session', 'sess-f', '--key', 'kf']);
    const f = await kimProcess(home, ['grant', 'run', 'kf', '--session', 'sess-f', '--json', ...touch('f', 7)]);
    expect(f.code, f.stderr).toBe(7);
    expect(existsSync(mark('f'))).toBe(true);
    expect(json(f.stdout.trim().split('\n').pop()!)).toMatchObject({ started: true, exitCode: 7 });
  });

  it('runs the command under a granted request, gives its exit code, and gives the grant back as released', async () => {
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const a = await kimProcess(home, ['grant', 'run', 'ka', '--session', 'sess-a', '--json', '--', ...touch('a', 3)]);
    expect(a.code, a.stderr).toBe(3);
    expect(existsSync(mark('a'))).toBe(true);
    expect(json(a.stdout.trim().split('\n').pop()!)).toMatchObject({ started: true, exitCode: 3, released: [expect.any(String)] });
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout).leases[0].state).toBe('released');
  }, 180_000);

  it('--keep keeps the grant and closes the job', async () => {
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    try {
      const b = await kimProcess(home, ['grant', 'run', 'kb', '--session', 'sess-b', '--keep', '--json', '--', ...touch('b')]);
      expect(b.code, b.stderr).toBe(0);
      expect(json((await kim(home, ['grant', 'status', 'kb', '--json'])).stdout).leases[0]).toMatchObject({ state: 'granted', jobOpen: false });
    } finally {
      await free('sess-b', 'kb');
    }
  }, 180_000);

  it('a command that is not granted in time is never started (exit 4); a request that ends while waiting is exit 5, not started', async () => {
    await hold('sess-h1', 'kh1');
    try {
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-c', '--key', 'kc']);
      const c = await kimProcess(home, ['grant', 'run', 'kc', '--session', 'sess-c', '--timeout', '2', '--', ...touch('c')]);
      expect(c.code, c.stderr).toBe(4);
      expect(existsSync(mark('c'))).toBe(false);
      expect(c.stderr).toMatch(/NOT GRANTED YET/);

      const waiting = kimProcess(home, ['grant', 'run', 'kc', '--session', 'sess-c', '--timeout', '60', '--', ...touch('c2')]);
      await wait(2500);
      expect((await kim(home, ['grant', 'release', 'kc', '--session', 'sess-c'])).code).toBe(0);
      const c2 = await waiting;
      expect(c2.code, c2.stderr).toBe(5);
      expect(existsSync(mark('c2'))).toBe(false);
    } finally {
      await free('sess-h1', 'kh1');
    }
  }, 180_000);

  it('while the command runs the lease is working with a job open; the grant arrives in the queue and the command starts at once', async () => {
    await hold('sess-h2', 'kh2');
    let held = true;
    try {
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-d', '--key', 'kd']);
      const running = kimProcess(home, ['grant', 'run', 'kd', '--session', 'sess-d', '--timeout', '60', '--', ...touch('d', 0, 15000)]);
      await wait(2500);
      await free('sess-h2', 'kh2');
      held = false;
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
    } finally {
      // the holder is given back by the scenario itself; a scenario that failed before that leaves nothing behind
      if (held) await free('sess-h2', 'kh2').catch(() => undefined);
      await free('sess-d', 'kd').catch(() => undefined);
    }
  }, 180_000);

  it('a command that cannot be started is 127, and the grant is still given back', async () => {
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-e', '--key', 'ke']);
    const e = await kimProcess(home, ['grant', 'run', 'ke', '--session', 'sess-e', '--', 'no-such-command-for-kim-grant-run']);
    expect(e.code, e.stderr).toBe(127);
    expect(e.stderr).toMatch(/could not start the command/);
    expect(json((await kim(home, ['grant', 'status', 'ke', '--json'])).stdout).leases[0].state).toBe('released');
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
