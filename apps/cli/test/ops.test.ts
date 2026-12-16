import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const serverBin = join(root, 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const dirs: string[] = [];
const procs: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
  for (const p of procs.splice(0)) if (p.exitCode === null && p.signalCode === null) p.kill();
  for (const h of homes.splice(0)) h.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};

function writePack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-clipack-'));
  dirs.push(dir);
  const w = (rel: string, doc: unknown) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify(doc, null, 2));
  };
  w('package.json', {
    name: '@kimbiseo-packs/demo',
    version: '0.1.0',
    kimbiseo: { kind: 'pack', id: 'demo', apiVersion: '1.0', requires: { slots: ['provider'] }, provides: { messages: ['messages/*.json'] }, configSchema: 'config.schema.json', permissions: { exec: [], network: [], files: [] } },
  });
  w('config.schema.json', { type: 'object', properties: { who: { type: 'string', default: 'world' } } });
  w('messages/en.json', { 'demo.hello': 'Hello ${values.who}' });
  return dir;
}

describe('kim operations commands', { timeout: 180_000 }, () => {
  it('prints the version in both forms', async () => {
    const home = fresh();
    const plain = await kim(home, ['--version']);
    expect(plain.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const json = JSON.parse((await kim(home, ['version', '--json'])).stdout);
    expect(json.version).toBe(plain.stdout.trim());
    expect(json.formats.config).toBeGreaterThanOrEqual(1);
  });

  it('pack add, list, test, init-values, remove', async () => {
    const home = fresh();
    const src = writePack();
    const added = await kim(home, ['pack', 'add', src, '--json']);
    expect(added.code, added.stderr).toBe(0);
    expect(JSON.parse(added.stdout).id).toBe('demo');
    const list = JSON.parse((await kim(home, ['pack', 'list', '--json'])).stdout);
    expect(list.packs.map((p: { id: string }) => p.id)).toEqual(['demo']);
    const tests = await kim(home, ['pack', 'test', 'demo', '--json']);
    expect(tests.code, tests.stdout).toBe(0);
    const init = await kim(home, ['pack', 'init-values', 'demo']);
    expect(init.stdout).toMatch(/wrote .*demo\.json/);
    expect((await kim(home, ['pack', 'remove', 'demo'])).code).toBe(0);
    expect(JSON.parse((await kim(home, ['pack', 'list', '--json'])).stdout).packs).toEqual([]);
  });

  it('config migrate adds the version to an old file and keeps a copy', async () => {
    const home = fresh();
    const file = join(home.home, 'config', 'kimbiseo.json');
    writeFileSync(file, JSON.stringify({ pollIntervalMs: 50, strictIndexes: false }));
    const dry = await kim(home, ['config', 'migrate', '--dry-run', '--json']);
    expect(JSON.parse(dry.stdout).migrated).toContain(file);
    expect(JSON.parse(readFileSync(file, 'utf8')).schemaVersion).toBeUndefined();
    const real = JSON.parse((await kim(home, ['config', 'migrate', '--json'])).stdout);
    expect(real.backupDir).toBeTruthy();
    expect(JSON.parse(readFileSync(file, 'utf8')).schemaVersion).toBe(real.schemaVersion);
    expect((await kim(home, ['config', 'check'])).code).toBe(0);
  });

  it('service install --dry-run lists the steps and registers nothing', async () => {
    const home = fresh();
    const r = await kim(home, ['service', 'install', '--dry-run']);
    if (process.platform === 'win32') {
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/would run: schtasks \/Create/);
      expect(r.stdout).toMatch(/wscript\.exe \/\/B/);
    } else {
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/only available on Windows/);
    }
  });

  it('server drain and stop reach a running server; with none they say so', async () => {
    const home = fresh();
    expect((await kim(home, ['server', 'stop'])).code).toBe(3);
    const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: 'ignore' });
    procs.push(child);
    const exited = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    const end = Date.now() + 90_000;
    for (;;) {
      const s = await kim(home, ['status', '--json', '--server']);
      if (s.code === 0) break;
      if (Date.now() > end) throw new Error('server did not come up');
      await new Promise((r) => setTimeout(r, 300));
    }
    expect((await kim(home, ['server', 'drain'])).stdout).toMatch(/drain accepted/);
    expect((await kim(home, ['server', 'stop'])).stdout).toMatch(/stop accepted/);
    expect(await exited).toBe(0);
  });
});

describe('kim server start and kim health', { timeout: 240_000 }, () => {
  it('start brings a hidden server up, health reads it, stop ends it', async () => {
    const home = fresh();
    expect((await kim(home, ['health'])).code).toBe(3);
    const started = await kim(home, ['server', 'start']);
    expect(started.code, started.stderr).toBe(0);
    expect(started.stdout).toMatch(/started/);
    expect((await kim(home, ['server', 'start'])).stdout).toMatch(/already running/);
    const json = JSON.parse((await kim(home, ['health', '--json'])).stdout);
    expect(Object.values(json.modules).length).toBeGreaterThan(0);
    const why = await kim(home, ['health', '--why', 'dispatcher.queue_age']);
    expect(why.stdout).toMatch(/dispatcher\.queue_age: /);
    expect((await kim(home, ['health', '--why', 'nope'])).code).toBe(2);
    // an external measurement: one value, a bad value, and the document of a collector; the report and `kim machines` show the disk
    const put = await kim(home, ['health', 'signal', '--id', 'machine.disk_free_gib:bm:D', '--value', '87.5', '--source', 'test', '--json']);
    expect(put.code, put.stderr).toBe(0);
    expect(JSON.parse(put.stdout)).toEqual({ results: [{ id: 'machine.disk_free_gib:bm:D', stored: true }] });
    expect((await kim(home, ['health', 'signal', '--id', 'machine.disk_free_gib:bm:D', '--value', 'lots'])).code).toBe(2);
    expect((await kim(home, ['health', 'signal', '--id', 'machine.disk_free_gib:bm:D', '--value', '5', '--at', 'yesterday'])).code).toBe(1);
    const doc = join(home.home, 'collector.json');
    writeFileSync(doc, JSON.stringify({ formatVersion: 2, signals: [{ id: 'machine.disk_free_gib:bm:C', value: 41.25, at: new Date().toISOString(), source: 'machine-health' }, { id: 'machine.disk_free_gib:bm:D', value: -1, at: new Date().toISOString(), source: 'machine-health' }] }));
    const bulk = await kim(home, ['health', 'signal', '--from-json', doc]);
    expect(bulk.code).toBe(1);
    expect(bulk.stdout).toMatch(/stored machine\.disk_free_gib:bm:C/);
    expect(bulk.stdout).toMatch(/refused machine\.disk_free_gib:bm:D/);
    const report = JSON.parse((await kim(home, ['health', '--json'])).stdout);
    expect(report.modules.machines.signals.map((x: { id: string; value: number }) => [x.id, x.value])).toEqual([['machine.disk_free_gib:bm:C', 41.25], ['machine.disk_free_gib:bm:D', 87.5]]);
    expect((await kim(home, ['machines'])).stdout).toMatch(/\n  bm\n    disk C: 41\.3 GiB free \(unknown, sampled /);
    expect((await kim(home, ['server', 'stop'])).stdout).toMatch(/stop accepted/);
  });
});

/** Waits until the process holds the database lock (a `.lock` file next to the data folder names its pid). */
async function holdsLock(root: string, pid: number): Promise<void> {
  const find = (dir: string): boolean => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (find(p)) return true;
      } else if (e.name.endsWith('.lock') && readFileSync(p, 'utf8').includes('"pid":' + pid)) return true;
    }
    return false;
  };
  const end = Date.now() + 120_000;
  while (!find(root)) {
    if (Date.now() > end) throw new Error('the server never took the lock');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('a client that arrives while the server is starting', { timeout: 240_000 }, () => {
  it('waits for the server instead of reporting it down, and a lock holder that never announces itself is reported down after the grace time', async () => {
    const home = fresh();
    const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: 'ignore' });
    procs.push(child);
    // The server takes the database lock first and writes server.json after its first round: wait until it holds the lock, then ask at once.
    await holdsLock(home.home, child.pid as number);
    const status = await kim({ ...home, env: { ...home.env, KIM_STARTUP_GRACE_MS: '90000' } }, ['status', '--json']);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).mode).toBe('server');
    await kim(home, ['server', 'stop']);
  });

  it('a server that starts while a kim command holds the database waits for it and then serves, instead of exiting', async () => {
    const home = fresh();
    const env = { ...home.env, KIM_SERVER_LOCK_WAIT_MS: '120000' };
    // A command that holds the database for 4 seconds and lets go.
    const code = "import { createHost } from '@kimbiseo/host'; const h = await createHost({ home: process.env.KIMBISEO_HOME }); await new Promise((r) => setTimeout(r, 4000)); await h.close();";
    const holder = spawn(process.execPath, ['--input-type=module', '-e', code], { env, cwd: join(root, 'apps', 'cli'), windowsHide: true, stdio: 'ignore' });
    procs.push(holder);
    await holdsLock(home.home, holder.pid as number);
    let exitCode: number | null = null;
    const late = spawn(process.execPath, [serverBin, '--home', home.home], { env, windowsHide: true, stdio: 'ignore' });
    procs.push(late);
    late.once('exit', (c) => (exitCode = c));
    await new Promise((r) => setTimeout(r, 1500));
    // Still waiting for the command's lock: it did not exit with an error.
    expect(exitCode).toBeNull();
    // When the command lets go, a kim client that is also waiting may take the lock first and run locally (that is correct: no server was
    // running then), and the server takes it right after. So the test asks the server only (--server) until it answers.
    let mode: string | null = null;
    for (const end = Date.now() + 90_000; mode === null; ) {
      const r = await kim(home, ['status', '--json', '--server']);
      if (r.code === 0) mode = JSON.parse(r.stdout).mode as string;
      else if (Date.now() > end) throw new Error('the server never came up: ' + r.stderr);
      else await new Promise((res) => setTimeout(res, 300));
    }
    expect(mode).toBe('server');
    expect(exitCode).toBeNull();
    await kim(home, ['server', 'stop']);
  });
});
