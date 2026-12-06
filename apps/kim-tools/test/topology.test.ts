import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { GoldenFixture } from '@kimbiseo/contracts';
import { checkTopologyPlugins, loadTopologyFile, startTopologyHost } from '@kimbiseo/host';
import type { Topology, TopologyHost } from '@kimbiseo/host';
import { loadRegistry } from '@kimbiseo/registry';
import { fakeModules, runGolden } from '@kimbiseo/sdk/testing';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'bin.js');

const scratch: string[] = [];
const started: TopologyHost[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'kb-topo-'));
  scratch.push(d);
  return d;
};
afterEach(async () => {
  for (const h of started.splice(0)) await h.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const golden = (name: 'alpha' | 'beta'): GoldenFixture => JSON.parse(readFileSync(fakeModules[name].golden, 'utf8')) as GoldenFixture;

const modules = {
  alpha: { path: fakeModules.alpha.path, storage: 'memory-db' },
  beta: { path: fakeModules.beta.path, storage: 'memory-db' },
};

/** The only thing that differs between the two runs below is this file. */
function writeLayout(dir: string, hosts: Topology['hosts'], crossProcess?: string): string {
  const file = join(dir, 'kimbiseo.topology.json');
  writeFileSync(file, JSON.stringify({ hosts, modules, ...(crossProcess ? { transport: { sameProcess: 'inproc', crossProcess } } : {}) }));
  return file;
}

async function start(file: string, hostName: string, home: string): Promise<TopologyHost> {
  const registry = await loadRegistry({ clock: systemClock, logger: nullLogger });
  const topology = loadTopologyFile(file);
  const host = await startTopologyHost({
    topology,
    baseDir: dirname(file),
    host: hostName,
    registry,
    clock: systemClock,
    logger: nullLogger,
    resolveFrom: dirname(fileURLToPath(import.meta.url)),
    launch: (name) => ({ file: process.execPath, args: [bin, 'serve', '--topology', file, '--host', name, '--leaf'], env: { KIMBISEO_HOME: home } }),
    validateResponses: true,
  });
  started.push(host);
  return host;
}

describe('the same modules in one process and in two', () => {
  it('give the same golden results; only the layout file differs', async () => {
    const home = tmp();
    const one = writeLayout(tmp(), { main: { modules: ['alpha', 'beta'] } });
    const two = writeLayout(tmp(), { main: { modules: ['alpha'] }, second: { modules: ['beta'] } });

    const inOne = await start(one, 'main', home);
    expect(inOne.children).toEqual([]);
    const inTwo = await start(two, 'main', home);
    expect(inTwo.children).toEqual(['second']);

    const observed: Record<string, string[]> = {};
    for (const [label, host] of [['inproc', inOne], ['stdio', inTwo]] as const) {
      observed[label] = [];
      for (const name of ['alpha', 'beta'] as const) {
        const diffs = await runGolden(host.transport, golden(name));
        expect(diffs, `${label} ${name}`).toEqual([]);
        observed[label]?.push(...diffs);
      }
    }
    expect(observed.inproc).toEqual(observed.stdio);

    // The modules really ran where the layout says.
    const where = async (host: TopologyHost, module: string) => ((await host.transport.call(module, 'where', {})) as { pid: number }).pid;
    expect(await where(inOne, 'alpha')).toBe(process.pid);
    expect(await where(inOne, 'beta')).toBe(process.pid);
    expect(await where(inTwo, 'alpha')).toBe(process.pid);
    expect(await where(inTwo, 'beta')).not.toBe(process.pid);
  });

  it('give the same golden results over a loopback socket as over stdio; only the layout file differs', async () => {
    const home = tmp();
    const two = writeLayout(tmp(), { main: { modules: ['alpha'] }, second: { modules: ['beta'] } }, 'socket');
    const host = await start(two, 'main', home);
    expect(host.children).toEqual(['second']);
    for (const name of ['alpha', 'beta'] as const) {
      expect(await runGolden(host.transport, golden(name)), `socket ${name}`).toEqual([]);
    }
    const where = async (module: string) => ((await host.transport.call(module, 'where', {})) as { pid: number }).pid;
    expect(await where('alpha')).toBe(process.pid);
    expect(await where('beta')).not.toBe(process.pid);
  });

  it('keeps module storage apart: each module sees only its own namespace', async () => {
    const one = writeLayout(tmp(), { main: { modules: ['alpha', 'beta'] } });
    const host = await start(one, 'main', tmp());
    await host.transport.call('alpha', 'add', { commandId: 'x', key: 'k', n: 1 });
    await host.transport.call('beta', 'note', { commandId: 'y', text: 't' });
    expect(await host.transport.call('alpha', 'get', { key: 'k' })).toEqual({ total: 1 });
    expect(await host.transport.call('beta', 'notes', {})).toEqual({ texts: ['t'] });
  });

  it('refuses a call to a module nobody runs', async () => {
    const one = writeLayout(tmp(), { main: { modules: ['alpha', 'beta'] } });
    const host = await start(one, 'main', tmp());
    await expect(host.transport.call('gamma', 'get', {})).rejects.toThrow(/not mounted/);
  });
});

describe('a layout file', () => {
  const write = (body: unknown) => {
    const file = join(tmp(), 'kimbiseo.topology.json');
    writeFileSync(file, JSON.stringify(body));
    return file;
  };
  const problems = (file: string): string => {
    try {
      loadTopologyFile(file);
    } catch (e) {
      if (e instanceof ConfigError) return e.message;
      throw e;
    }
    return '';
  };

  it('must list each module on exactly one host, give each an implementation, and list every module it describes', () => {
    expect(problems(write({ hosts: { a: { modules: ['alpha'] }, b: { modules: ['alpha'] } }, modules: { alpha: { path: './x.mjs' } } }))).toMatch(/module "alpha" is also listed on host "a"/);
    expect(problems(write({ hosts: { a: { modules: ['alpha'] } } }))).toMatch(/modules\.alpha: module "alpha" is listed on host "a" but has no "package" or "path"/);
    expect(problems(write({ hosts: { a: { modules: ['alpha'] } }, modules: { alpha: { path: './x.mjs' }, stray: { path: './y.mjs' } } }))).toMatch(/modules\.stray: module "stray" is not listed on any host/);
    expect(problems(write({ hosts: { a: { modules: ['alpha'], listen: { socket: 'x' } } }, modules: { alpha: { path: './x.mjs' } } }))).toMatch(/hosts\.a\.listen/);
    expect(problems(write({ hosts: { a: { modules: [] } } }))).toMatch(/hosts\.a\.modules/);
    expect(problems(write({ hosts: { a: { modules: ['alpha'] } }, modules: { alpha: { path: './x.mjs', extra: 1 } } }))).toMatch(/extra/);
  });

  it('is checked against the plugins: unknown transports and storages, and an exclusive storage shared by two hosts', async () => {
    const registry = await loadRegistry({ clock: systemClock, logger: nullLogger });
    const check = (body: unknown) => {
      const t = loadTopologyFile(write(body));
      try {
        checkTopologyPlugins(t, registry, 'layout');
      } catch (e) {
        if (e instanceof ConfigError) return e.message;
        throw e;
      }
      return '';
    };
    const hosts = { a: { modules: ['alpha'] }, b: { modules: ['beta'] } };
    const base = { alpha: { path: './x.mjs' }, beta: { path: './y.mjs' } };
    expect(check({ hosts, modules: { alpha: { ...base.alpha, storage: 'memory-db' }, beta: { ...base.beta, storage: 'memory-db' } } })).toBe('');
    expect(check({ hosts, modules: base })).toMatch(/storage "main-db" holds an exclusive lock but hosts "a" and "b" both use it/);
    expect(check({ hosts, modules: { alpha: { ...base.alpha, storage: 'nope' }, beta: { ...base.beta, storage: 'memory-db' } } })).toMatch(/no loaded storage plugin "nope"/);
    expect(check({ hosts, modules: { alpha: { ...base.alpha, storage: 'memory-db' }, beta: { ...base.beta, storage: 'memory-db' } }, transport: { crossProcess: 'inproc' } })).toMatch(/cannot cross processes/);
    expect(check({ hosts, modules: { alpha: { ...base.alpha, storage: 'memory-db' }, beta: { ...base.beta, storage: 'memory-db' } }, transport: { sameProcess: 'missing' } })).toMatch(/no loaded transport plugin "missing"/);
  });
});

describe('kim-tools', () => {
  const run = (args: string[], input?: string, home = tmp()) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveP) => {
      const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, KIMBISEO_HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.once('exit', (code) => resolveP({ code, stdout, stderr }));
      child.stdin.end(input ?? '');
    });

  it('runs one module alone: JSON lines in, JSON lines out', async () => {
    const child = spawn(process.execPath, [bin, 'module', fakeModules.beta.path], { env: { ...process.env, KIMBISEO_HOME: tmp() }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value as string) as Record<string, unknown>;
    const ask = async (id: number, op: string, req: unknown) => {
      child.stdin.write(JSON.stringify({ id, module: 'beta', op, req }) + '\n');
      return next();
    };
    try {
      expect(await next()).toEqual({ ready: true });
      expect(await ask(1, 'double', { n: 21 })).toEqual({ id: 1, ok: true, res: { value: 42 } });
      expect(await ask(2, 'note', { commandId: 'a', text: 'solo' })).toEqual({ id: 2, ok: true, res: { count: 1 } });
      expect(await ask(3, 'notes', {})).toEqual({ id: 3, ok: true, res: { texts: ['solo'] } });
      expect(await ask(4, 'double', { n: 'x' })).toMatchObject({ id: 4, ok: false });
    } finally {
      const exited = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
      child.stdin.end();
      expect(await exited).toBe(0);
    }
  });

  it('checks a layout and refuses a bad one with the file and field', async () => {
    const good = writeLayout(tmp(), { main: { modules: ['alpha', 'beta'] } });
    const ok = await run(['check', good]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('host main: alpha, beta');
    const bad = join(tmp(), 'kimbiseo.topology.json');
    writeFileSync(bad, JSON.stringify({ hosts: { main: { modules: ['alpha'] } }, modules: {} }));
    const r = await run(['check', bad]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(bad);
    expect(r.stderr).toContain('modules.alpha');
  });

  it('refuses to serve a layout that names the same module on two hosts, before starting anything', async () => {
    const bad = join(tmp(), 'kimbiseo.topology.json');
    writeFileSync(bad, JSON.stringify({ hosts: { a: { modules: ['alpha'] }, b: { modules: ['alpha'] } }, modules: { alpha: modules.alpha } }));
    const r = await run(['serve', '--topology', bad, '--host', 'a']);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/also listed on host/);
  });
});

