import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, FORMAT_VERSIONS, upgradeConfigDoc } from '@kimbiseo/contracts';
import { loadConfig, loadTopologyFile, migrateConfigFiles } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function home(files: Record<string, unknown>): string {
  const h = mkdtempSync(join(tmpdir(), 'kb-ver-'));
  dirs.push(h);
  for (const [rel, body] of Object.entries(files)) {
    const file = join(h, 'config', rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify(body));
  }
  return h;
}

const reasons = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems.map((p) => `${p.field}: ${p.reason}`);
    throw e;
  }
  return [];
};

const profile = { model: 'm', timeoutSec: 5, prefer: ['a'] };
const resource = { id: 'r1', plugin: 'p', capacity: 1, readCapacity: 1, startWithinMin: null };

describe('configuration file versions', () => {
  it('current version loads', () => {
    const h = home({ 'kimbiseo.json': { schemaVersion: 1 }, 'profiles/x.json': { schemaVersion: 1, ...profile }, 'resources.d/r.json': { schemaVersion: 1, ...resource }, 'plugins.json': { schemaVersion: 1 } });
    const c = loadConfig({ home: h });
    expect(c.profiles.x).toEqual(profile);
    expect(c.resources[0]?.id).toBe('r1');
  });

  it('a file without a version is read as the oldest version and upgraded in memory', () => {
    const h = home({ 'kimbiseo.json': {}, 'profiles/x.json': profile, 'resources.d/r.json': resource, 'plugins.json': { plugins: [] } });
    const c = loadConfig({ home: h });
    expect(c.config.schemaVersion).toBe(FORMAT_VERSIONS.config);
    expect(c.profiles.x).toEqual(profile);
    expect(c.resources).toHaveLength(1);
    expect(c.plugins.schemaVersion).toBe(FORMAT_VERSIONS.config);
  });

  it('a newer version is refused, naming the file', () => {
    const h = home({ 'kimbiseo.json': { schemaVersion: 2 } });
    const r = reasons(() => loadConfig({ home: h }));
    expect(r.join('\n')).toMatch(/schemaVersion: is 2; this program reads up to 1/);
  });

  it('a newer version is refused in each kind of file', () => {
    for (const files of [{ 'profiles/x.json': { schemaVersion: 9, ...profile } }, { 'resources.d/r.json': { schemaVersion: 9, ...resource } }, { 'plugins.json': { schemaVersion: 9 } }]) {
      const h = home({ 'kimbiseo.json': { schemaVersion: 1 }, ...files });
      expect(reasons(() => loadConfig({ home: h })).join('\n')).toMatch(/newer version/);
    }
  });

  it('a version that is not a whole number is refused', () => {
    for (const bad of ['1', -1, 1.5, true]) {
      const h = home({ 'kimbiseo.json': { schemaVersion: bad } });
      expect(reasons(() => loadConfig({ home: h })).join('\n')).toMatch(/whole number/);
    }
  });

  it('topology: old and missing are upgraded, newer is refused', () => {
    const body = { hosts: { main: { modules: ['a'] } }, modules: { a: { path: 'x' } } };
    const h = home({ 't0.json': body, 't1.json': { schemaVersion: 1, ...body }, 't2.json': { schemaVersion: 2, ...body } });
    expect(loadTopologyFile(join(h, 'config', 't0.json')).schemaVersion).toBe(1);
    expect(loadTopologyFile(join(h, 'config', 't1.json')).schemaVersion).toBe(1);
    expect(() => loadTopologyFile(join(h, 'config', 't2.json'))).toThrow(ConfigError);
  });

  it('non-object documents are left for the schema to describe', () => {
    expect(upgradeConfigDoc('f', [1])).toEqual({ doc: [1], migrated: false });
  });
});

describe('machines.json', () => {
  const body = { machines: { m1: { p1: { plugin: 'workspace-none', options: { dir: '/x' } } } } };

  it('is absent by default, and a file written before versions is upgraded in memory', () => {
    expect(loadConfig({ home: home({ 'kimbiseo.json': { schemaVersion: 1 } }) }).machines).toEqual({ schemaVersion: FORMAT_VERSIONS.machines, machines: {} });
    const c = loadConfig({ home: home({ 'kimbiseo.json': { schemaVersion: 1 }, 'machines.json': body }) });
    expect(c.machines.schemaVersion).toBe(FORMAT_VERSIONS.machines);
    expect(c.machines.machines.m1?.workspaces.p1).toEqual({ plugin: 'workspace-none', options: { dir: '/x' } });
  });

  it('a newer version is refused, naming the file, and a folder field is refused like any unknown key', () => {
    const newer = home({ 'kimbiseo.json': { schemaVersion: 1 }, 'machines.json': { schemaVersion: 9, ...body } });
    expect(reasons(() => loadConfig({ home: newer })).join('\n')).toMatch(/newer version/);
    const bad = home({ 'kimbiseo.json': { schemaVersion: 1 }, 'machines.json': { schemaVersion: 1, machines: { m1: { p1: { plugin: 'x', folder: '/no' } } } } });
    expect(reasons(() => loadConfig({ home: bad })).join('\n')).toMatch(/folder/);
  });

  it('a version 2 file is read as it is, with a link, a cap and provider settings', () => {
    const doc = { schemaVersion: 2, machines: { b2: { link: { plugin: 'link-ssh', options: { host: 'b2' } }, maxRuns: 2, workspaces: { '*': { plugin: 'workspace-none', options: {} } }, providers: { claude: { executable: '/opt/claude' } } } } };
    const c = loadConfig({ home: home({ 'kimbiseo.json': { schemaVersion: 1 }, 'machines.json': doc }) });
    expect(c.machines.machines.b2).toMatchObject({ link: { plugin: 'link-ssh' }, maxRuns: 2, providers: { claude: { executable: '/opt/claude' } } });
  });

  it('kim config migrate rewrites a version 1 file to the current version after a copy, and leaves the other files and a current file alone', () => {
    const h = home({ 'kimbiseo.json': { schemaVersion: 1 }, 'machines.json': { schemaVersion: 1, ...body } });
    const dir = join(h, 'config');
    const dry = migrateConfigFiles({ home: h, dryRun: true });
    expect(dry.migrated).toEqual([join(dir, 'machines.json')]);
    expect(JSON.parse(readFileSync(join(dir, 'machines.json'), 'utf8')).schemaVersion).toBe(1);
    const r = migrateConfigFiles({ home: h, now: () => new Date('2030-01-01T00:00:00Z') });
    expect(r.migrated).toEqual([join(dir, 'machines.json')]);
    expect(JSON.parse(readFileSync(join(r.backupDir as string, 'machines.json'), 'utf8'))).toEqual({ schemaVersion: 1, ...body });
    const after = JSON.parse(readFileSync(join(dir, 'machines.json'), 'utf8'));
    expect(after).toEqual({ schemaVersion: 3, machines: { m1: { workspaces: body.machines.m1 } } });
    expect(loadConfig({ home: h }).machines.machines.m1?.workspaces.p1).toBeDefined();
    expect(migrateConfigFiles({ home: h }).migrated).toEqual([]);
  });

  it('a version 2 file gets the new number by migrate and does not stop the migration of the other files', () => {
    const h = home({ 'kimbiseo.json': {}, 'machines.json': { schemaVersion: 2, machines: {} } });
    const r = migrateConfigFiles({ home: h, dryRun: true });
    expect(r.problems).toEqual([]);
    expect(r.migrated).toEqual([join(h, 'config', 'kimbiseo.json'), join(h, 'config', 'machines.json')]);
  });
});

describe('kim config migrate: reclaimable became reclaimMode (lease-reclaim.md 7.3)', () => {
  const res = (extra: Record<string, unknown>) => ({ schemaVersion: 1, id: 'r', plugin: 'machine', capacity: 1, readCapacity: 1, startWithinMin: null, ...extra });

  it('the loader refuses a leftover reclaimable and says to run the migration; migrate rewrites true to on and false to off after a copy; the files then load', () => {
    const h = home({ 'kimbiseo.json': { schemaVersion: 1 }, 'resources.d/a.json': res({ id: 'a', reclaimable: true }), 'resources.d/b.json': res({ id: 'b', reclaimable: false }), 'resources.d/c.json': res({ id: 'c', reclaimMode: 'warn' }) });
    expect(reasons(() => loadConfig({ home: h })).join('\n')).toMatch(/kim config migrate/);
    const dir = join(h, 'config', 'resources.d');
    const dry = migrateConfigFiles({ home: h, dryRun: true });
    expect(dry.migrated).toEqual([join(dir, 'a.json'), join(dir, 'b.json')]);
    expect(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf8')).reclaimable).toBe(true);
    const r = migrateConfigFiles({ home: h, now: () => new Date('2030-01-01T00:00:00Z') });
    expect(JSON.parse(readFileSync(join(r.backupDir as string, 'resources.d', 'a.json'), 'utf8')).reclaimable).toBe(true);
    const a = JSON.parse(readFileSync(join(dir, 'a.json'), 'utf8'));
    expect(a).toMatchObject({ reclaimMode: 'on' });
    expect('reclaimable' in a).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'b.json'), 'utf8'))).toMatchObject({ reclaimMode: 'off' });
    expect(loadConfig({ home: h }).resources.map((x) => [x.id, x.reclaimMode])).toEqual([['a', 'on'], ['b', 'off'], ['c', 'warn']]);
    expect(migrateConfigFiles({ home: h }).migrated).toEqual([]);
  });
});

describe('topology listen.http', () => {
  const body = (listen: unknown) => ({ schemaVersion: 1, hosts: { main: { modules: ['a'], listen } }, modules: { a: { path: 'x' } } });
  const load = (listen: unknown) => {
    const h = home({ 't.json': body(listen) });
    return () => loadTopologyFile(join(h, 'config', 't.json'));
  };

  it('accepts a loopback or private literal address with a port, and a token variable name', () => {
    expect(load({ http: '127.0.0.1:8787', httpTokenEnv: 'MY_TOKEN' })().hosts.main?.listen?.http).toBe('127.0.0.1:8787');
    expect(load({ http: '[::1]:8787' })().hosts.main?.listen?.http).toBe('[::1]:8787');
  });

  it('refuses a wildcard, a host name, a missing port, a token value in place of a name, and a token name without http', () => {
    for (const http of ['0.0.0.0:8787', '[::]:8787', 'localhost:8787', '127.0.0.1', '127.0.0.1:99999', '8.8.8.8:8787', '169.254.1.1:8787']) expect(load({ http })).toThrow(ConfigError);
    expect(load({ http: '127.0.0.1:8787', httpTokenEnv: 'not a name' })).toThrow(ConfigError);
    expect(load({ httpTokenEnv: 'MY_TOKEN' })).toThrow(ConfigError);
    expect(load({ http: '127.0.0.1:8787', httpHostNames: ['box.example.net'] })().hosts.main?.listen?.httpHostNames).toEqual(['box.example.net']);
    expect(load({ http: '127.0.0.1:8787', httpHostNames: ['Not A Name'] })).toThrow(ConfigError);
    expect(load({ httpHostNames: ['box.example.net'] })).toThrow(ConfigError);
    expect(load({ socket: '/tmp/x' })).toThrow(ConfigError);
  });
});
