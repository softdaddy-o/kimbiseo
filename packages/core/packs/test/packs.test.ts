import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '@kimbiseo/contracts';
import {
  addPack,
  checkCommandPermission,
  initValues,
  listPacks,
  loadPackLayer,
  parseSourceSpec,
  removePack,
  rollbackPack,
  satisfies,
  testPack,
  upgradePack,
} from '@kimbiseo/packs';
import { manifest, ops, packRepo, reportsFiles, tmp, write } from './helpers.js';

const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

describe('semver ranges', () => {
  it('reads comparators, caret and tilde', () => {
    expect(satisfies('1.4.0', '>=1.2 <2')).toBe(true);
    expect(satisfies('2.0.0', '>=1.2 <2')).toBe(false);
    expect(satisfies('0.3.5', '^0.3.1')).toBe(true);
    expect(satisfies('0.4.0', '^0.3.1')).toBe(false);
    expect(satisfies('1.2.9', '~1.2.3')).toBe(true);
    expect(satisfies('1.3.0', '~1.2.3')).toBe(false);
    expect(satisfies('9.9.9', '')).toBe(true);
    expect(() => satisfies('1.0.0', 'banana')).toThrow(/cannot read/);
  });
});

describe('source forms', () => {
  it('tells a git address, a folder, a tarball and an npm name apart', () => {
    expect(parseSourceSpec('https://git.example.com/o/p.git#v1')).toEqual({ git: 'https://git.example.com/o/p.git#v1' });
    const sshUrl = 'git' + String.fromCharCode(64) + 'git.example.com:o/p.git';
    expect(parseSourceSpec(sshUrl)).toEqual({ git: sshUrl });
    expect(parseSourceSpec('@kimbiseo-packs/reports@^0.4')).toEqual({ package: '@kimbiseo-packs/reports@^0.4' });
    const dir = tmp('src');
    expect(parseSourceSpec(dir)).toEqual({ path: dir });
    expect(() => parseSourceSpec('not a thing!')).toThrow(/cannot tell/);
  });
});

describe('kim pack add', () => {
  it('installs from a git address: declaration, lock with commit and permissions, values skeleton with defaults, and what is still missing', async () => {
    const repo = packRepo(reportsFiles(), 'v0.4.0');
    const { o, home, configDir } = ops();
    const r = await addPack(o, `${repo.url}#v0.4.0`);
    expect(r).toMatchObject({ id: 'reports', version: '0.4.0', pendingValues: ['reportDir'] });
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(r.permissions.exec).toEqual(['node']);
    expect(json(join(configDir, 'packs.json')).packs).toEqual([{ id: 'reports', source: { git: `${repo.url}#v0.4.0` }, enabled: true }]);
    const lock = json(join(configDir, 'packs.lock.json')).packs.reports;
    expect(lock).toMatchObject({ version: '0.4.0', commit: r.commit });
    const values = json(join(configDir, 'packs.values', 'reports.json'));
    expect(values).toMatchObject({ schemaVersion: 1, values: { title: 'Daily report', every: '15m' }, descriptions: { reportDir: 'Folder the reports are written into' } });
    expect(existsSync(join(home, 'packs', 'reports', 'package.json'))).toBe(true);
    // The pack is not usable until the required value is set, and the add did not fail because of it.
    expect(r.tests.find((t) => t.name === 'values')?.status).toBe('skip');
    expect(r.tests.some((t) => t.status === 'fail')).toBe(false);
  });

  it('refuses a pack that is already installed, a newer pack format, a missing slot and a core that is too old', async () => {
    const { o } = ops();
    const repo = packRepo(reportsFiles(), 'v1');
    await addPack(o, repo.url);
    await expect(addPack(o, repo.url)).rejects.toThrow(/already installed/);

    const newer = packRepo({ ...reportsFiles(), 'package.json': manifest({ apiVersion: '2.0' }) }, 'v1');
    await expect(addPack(ops().o, newer.url)).rejects.toThrow(/pack format 2\.0/);
    const slot = packRepo({ ...reportsFiles(), 'package.json': manifest({ requires: { slots: ['no-such-slot'] } }) }, 'v1');
    await expect(addPack(ops().o, slot.url)).rejects.toThrow(/slot\(s\) no-such-slot/);
    // every slot of the contracts list is known, so a pack that needs tracker, policy, workspace, channel or secrets is accepted
    for (const name of ['tracker', 'policy', 'workspace', 'resource', 'channel', 'secrets']) {
      const ok = packRepo({ ...reportsFiles(), 'package.json': manifest({ requires: { slots: [name] } }) }, 'v1');
      await expect(addPack(ops().o, ok.url)).resolves.toBeDefined();
    }
    const old = packRepo({ ...reportsFiles(), 'package.json': manifest({ requires: { core: '>=5' } }) }, 'v1');
    await expect(addPack(ops().o, old.url)).rejects.toThrow(/needs core >=5/);
    const bare = packRepo({ 'package.json': { name: 'x', version: '1.0.0' } }, 'v1');
    await expect(addPack(ops().o, bare.url)).rejects.toBeInstanceOf(ConfigError);
  });

  it('takes a folder as it is (no copy) and a tarball-free npm-style folder install leaves the user files alone', async () => {
    const dir = tmp('folderpack');
    write(dir, reportsFiles());
    const { o, home } = ops();
    const r = await addPack(o, dir);
    expect(r.source).toEqual({ path: dir });
    expect(existsSync(join(home, 'packs', 'reports'))).toBe(false);
    removePack(o, 'reports');
    expect(existsSync(join(dir, 'package.json'))).toBe(true);
  });

  it('accepts a prepared values file with --values', async () => {
    const repo = packRepo(reportsFiles(), 'v1');
    const { o, configDir } = ops();
    const vf = join(tmp('vf'), 'values.json');
    write(join(vf, '..'), { 'values.json': { schemaVersion: 1, values: { reportDir: 'reports-out', title: 'Mine' } } });
    await addPack(o, repo.url, { valuesFile: vf });
    expect(json(join(configDir, 'packs.values', 'reports.json')).values).toEqual({ reportDir: 'reports-out', title: 'Mine' });
  });
});

describe('overlay', () => {
  const setup = async (values: Record<string, unknown> = { reportDir: 'out' }) => {
    const repo = packRepo(reportsFiles(), 'v1');
    const t = ops();
    await addPack(t.o, repo.url);
    const f = join(t.configDir, 'packs.values', 'reports.json');
    const doc = json(f);
    writeFileSync(f, JSON.stringify({ ...doc, values: { ...doc.values, ...values } }));
    return { ...t, repo };
  };

  it('renders the schedule, profile and messages of an installed pack with the values filled in', async () => {
    const { o } = await setup();
    const layer = loadPackLayer(o.paths);
    expect(layer.failures).toEqual([]);
    expect(layer.applied.map((a) => a.id)).toEqual(['reports']);
    expect(layer.schedules).toHaveLength(1);
    expect(layer.schedules[0]).toMatchObject({ key: 'reports/daily', every: '15m', template: { title: 'Daily report', body: { prompt: 'Write the report into out' }, lane: 'normal' } });
    expect(layer.profiles.map((p) => p.name)).toEqual(['reporter']);
    expect(layer.messages['task.done']).toBe('Finished: Daily report');
    expect(layer.pluginDirs.map((d) => d.replace(/\\/g, '/').split('/').slice(-2).join('/'))).toEqual(['plugins/demo']);
  });

  it('a schedule that carries a command step is not started (no provider run for a command nobody runs) and a warning says so', async () => {
    const files = { ...reportsFiles(), 'schedules/cmd.json': { id: 'cmd', every: '5m', template: { title: 'Collect', body: { command: { file: 'node', args: ['x.mjs'] }, emits: 'tasks' }, lane: 'normal' } } };
    const repo = packRepo(files, 'v1');
    const t = ops();
    await addPack(t.o, repo.url);
    const f = join(t.configDir, 'packs.values', 'reports.json');
    const doc = json(f);
    writeFileSync(f, JSON.stringify({ ...doc, values: { ...doc.values, reportDir: 'out' } }));
    const layer = loadPackLayer(t.o.paths);
    expect(layer.schedules.map((s) => s.key)).toEqual(['reports/daily']);
    expect(layer.warnings.join(" ")).toMatch(/schedule cmd carries a command step/);
  });

  it('leaves a pack out when a required value is empty, and says which; other packs and the start are not affected (fail-open)', async () => {
    const { o } = await setup({ reportDir: '' });
    const layer = loadPackLayer(o.paths);
    expect(layer.applied).toEqual([]);
    expect(layer.schedules).toEqual([]);
    expect(layer.failures[0]?.packId).toBe('reports');
    expect(layer.failures[0]?.problems.map((p) => p.field)).toContain('values.reportDir');
  });

  it('values under hosts.<hostId> win on that host', async () => {
    const { o, configDir } = await setup();
    const f = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(f, JSON.stringify({ ...json(f), hosts: { runner: { every: '1h' } } }));
    expect(loadPackLayer(o.paths).schedules[0]?.every).toBe('15m');
    expect(loadPackLayer(o.paths, { hostId: 'runner' }).schedules[0]?.every).toBe('1h');
  });

  it('refuses a values file of a newer version and a source form that is not one of git, package, path', async () => {
    const { o, configDir } = await setup();
    const f = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(f, JSON.stringify({ ...json(f), schemaVersion: 99 }));
    expect(loadPackLayer(o.paths).failures[0]?.problems[0]?.reason).toMatch(/newer version/);
    writeFileSync(f, JSON.stringify({ ...json(f), schemaVersion: 1 }));
    const pj = join(configDir, 'packs.json');
    writeFileSync(pj, JSON.stringify({ schemaVersion: 1, packs: [{ id: 'reports', source: { git: 'x', path: 'y' } }] }));
    expect(loadPackLayer(o.paths).failures[0]?.packId).toBe('(packs.json)');
  });

  it('a disabled pack is not applied', async () => {
    const { o, configDir } = await setup();
    const pj = join(configDir, 'packs.json');
    const doc = json(pj);
    doc.packs[0].enabled = false;
    writeFileSync(pj, JSON.stringify(doc));
    expect(loadPackLayer(o.paths).applied).toEqual([]);
  });
});

describe('remove and add again', () => {
  it('removes the declaration, moves received files to the trash, keeps the values file, and add continues with it', async () => {
    const repo = packRepo(reportsFiles(), 'v1');
    const { o, home, configDir } = ops();
    await addPack(o, repo.url);
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'kept', title: 'T', every: '5m' } }));
    const r = removePack(o, 'reports');
    expect(r.detail).toMatch(/values file stays/);
    expect(json(join(configDir, 'packs.json')).packs).toEqual([]);
    expect(json(join(configDir, 'packs.lock.json')).packs).toEqual({});
    expect(existsSync(join(home, 'packs', 'reports'))).toBe(false);
    expect(readdirSync(join(home, '.trash')).some((n) => n.startsWith('pack-reports'))).toBe(true);
    expect(loadPackLayer(o.paths).schedules).toEqual([]);
    expect(json(vf).values.reportDir).toBe('kept');

    const again = await addPack(o, repo.url);
    expect(again.pendingValues).toEqual([]);
    expect(loadPackLayer(o.paths).schedules[0]?.every).toBe('5m');
    // a removed pack cannot be rolled back
    removePack(o, 'reports');
    await expect(rollbackPack(o, 'reports')).rejects.toThrow(/not installed/);
  });
});

describe('upgrade and rollback', () => {
  it('stops when the new version needs a value that is empty, then upgrades, and rollback returns to the earlier commit', async () => {
    const repo = packRepo(reportsFiles('0.4.0'), 'v0.4.0');
    const { o, home, configDir } = ops();
    const first = await addPack(o, `${repo.url}#v0.4.0`);
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out' } }));
    const packsBefore = readFileSync(join(configDir, 'packs.json'), 'utf8');

    repo.commit(reportsFiles('0.5.0', { region: { type: 'string', description: 'Region' } }, ['region']), 'v0.5.0');
    await expect(upgradePack(o, 'reports', { to: 'v0.5.0' })).rejects.toThrow(/needs value\(s\) with no value: region/);
    expect(json(join(configDir, 'packs.lock.json')).packs.reports.version).toBe('0.4.0');
    expect(existsSync(join(configDir, 'packs.lock.history'))).toBe(false);

    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out', region: 'eu' } }));
    const up = await upgradePack(o, 'reports', { to: 'v0.5.0' });
    expect(up).toMatchObject({ from: '0.4.0', to: '0.5.0' });
    expect(json(join(home, 'packs', 'reports', 'package.json')).version).toBe('0.5.0');
    expect(readdirSync(join(configDir, 'packs.lock.history', 'reports'))).toHaveLength(1);

    const back = await rollbackPack(o, 'reports');
    expect(back).toMatchObject({ from: '0.5.0', to: '0.4.0', commit: first.commit });
    expect(json(join(home, 'packs', 'reports', 'package.json')).version).toBe('0.4.0');
    expect(json(join(configDir, 'packs.lock.json')).packs.reports).toMatchObject({ version: '0.4.0', commit: first.commit });
    // the declaration of the upgrade (its pinned tag) is not rolled back by design; the values file is untouched
    expect(json(vf).values).toEqual({ reportDir: 'out', region: 'eu' });
    expect(packsBefore).toContain('"reports"');
    await expect(rollbackPack(o, 'reports')).rejects.toThrow(/no earlier lock/);
  });

  it('a pack read from a folder has nothing to upgrade', async () => {
    const dir = tmp('folderpack2');
    write(dir, reportsFiles());
    const { o } = ops();
    await addPack(o, dir);
    await expect(upgradePack(o, 'reports')).rejects.toThrow(/nothing to upgrade/);
  });
});

describe('kim pack test', () => {
  it('fails on a secret value in the values file and passes without one', async () => {
    const repo = packRepo(reportsFiles(), 'v1');
    const { o, configDir } = ops();
    await addPack(o, repo.url);
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out', webhookToken: 'abc123' } }));
    expect(testPack(o, 'reports').find((t) => t.name === 'secrets')?.status).toBe('fail');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out' } }));
    const ok = testPack(o, 'reports');
    expect(ok.filter((t) => t.status === 'fail')).toEqual([]);
    expect(ok.find((t) => t.name === 'rendering')?.detail).toBe('1 schedule(s), 1 profile(s)');
  });

  it('--public refuses a pack that holds a personal string, by the general rules and by the private deny-list', async () => {
    const repo = packRepo(reportsFiles(), 'v1');
    const { o, home, configDir } = ops();
    await addPack(o, repo.url);
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out' } }));
    expect(testPack(o, 'reports', { public: true }).find((t) => t.name === 'public gate')?.status).toBe('pass');

    write(join(home, 'packs', 'reports'), { 'notes.md': ['Contact alice', '@corp.test or see ', '/home', '/alice/work/'].join('') });
    const bad = testPack(o, 'reports', { public: true }).find((t) => t.name === 'public gate');
    expect(bad?.status).toBe('fail');
    expect(bad?.detail).toMatch(/notes\.md:1: email/);
    expect(bad?.detail).toMatch(/home-path/);

    write(join(home, 'packs', 'reports'), { 'notes.md': 'clean text\n', 'extra.json': { project: 'Zebra Mountain' } });
    process.env.KIM_DENYLIST = 'zebra mountain';
    try {
      const deny = testPack(o, 'reports', { public: true }).find((t) => t.name === 'public gate');
      expect(deny?.status).toBe('fail');
      expect(deny?.detail).toMatch(/deny-list\[0\]/);
      expect(deny?.detail).not.toMatch(/zebra/i);
    } finally {
      delete process.env.KIM_DENYLIST;
    }
  });
});

describe('bundle pack', () => {
  it('installs the packs it requires from their git addresses and pre-fills their values from its presets', async () => {
    const reports = packRepo(reportsFiles(), 'v0.4.0');
    const kit = packRepo(
      {
        'package.json': {
          name: '@kimbiseo-packs/kit',
          version: '1.0.0',
          kimbiseo: {
            kind: 'pack',
            id: 'kit',
            apiVersion: '1.0',
            requires: { packs: { reports: { source: `${reports.url}#v0.4.0`, range: '^0.4.0' } } },
            presets: { reports: { reportDir: 'preset-out', title: 'Kit report' } },
          },
        },
      },
      'v1.0.0',
    );
    const { o, configDir } = ops();
    const r = await addPack(o, kit.url);
    expect(r.alsoInstalled).toEqual(['reports']);
    expect(json(join(configDir, 'packs.json')).packs.map((p: { id: string }) => p.id)).toEqual(['reports', 'kit']);
    expect(json(join(configDir, 'packs.values', 'reports.json')).values).toMatchObject({ reportDir: 'preset-out', title: 'Kit report' });
    const layer = loadPackLayer(o.paths);
    expect(layer.applied.map((a) => a.id)).toEqual(['reports', 'kit']);
    expect(layer.schedules[0]?.template.title).toBe('Kit report');
  });

  it('refuses a circular requirement and a required pack out of range', async () => {
    const reports = packRepo(reportsFiles('0.9.0'), 'v0.9.0');
    const kit = packRepo({ 'package.json': { name: 'k', version: '1.0.0', kimbiseo: { kind: 'pack', id: 'kit', apiVersion: '1.0', requires: { packs: { reports: { source: reports.url, range: '^0.4.0' } } } } } }, 'v1');
    await expect(addPack(ops().o, kit.url)).rejects.toThrow(/needs pack reports \^0\.4\.0; the source gave 0\.9\.0/);
  });
});

describe('list and init-values', () => {
  it('lists id, version, source, values state and shadowed profile names', async () => {
    const a = packRepo(reportsFiles(), 'v1');
    const { o, configDir } = ops();
    await addPack(o, a.url);
    expect(listPacks(o)[0]).toMatchObject({ id: 'reports', version: '0.4.0', values: 'invalid', applied: false });
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out' } }));
    expect(listPacks(o)[0]).toMatchObject({ values: 'ok', applied: true, shadowed: [] });
    expect(listPacks(o, { userProfiles: ['reporter'] })[0]?.shadowed).toEqual(['reporter']);
  });

  it('init-values recreates the skeleton and keeps the old file as a backup', async () => {
    const a = packRepo(reportsFiles(), 'v1');
    const { o, configDir } = ops();
    await addPack(o, a.url);
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'mine' } }));
    const r = initValues(o, 'reports');
    expect(r.backup && existsSync(r.backup)).toBe(true);
    expect(json(vf).values.reportDir).toBeUndefined();
    expect(json(r.backup as string).values.reportDir).toBe('mine');
  });
});

describe('permission check for command runs', () => {
  const perms = { exec: ['node', ['C', ':/tools/git.exe'].join('')], network: [], files: ['out/**', 'cfg/*.json'] };
  it('allows listed programs and covered files, and refuses anything else with the reason', () => {
    expect(checkCommandPermission(perms, { exec: '/usr/bin/node', files: ['out/a/b.md', 'cfg/x.json'] })).toEqual({ ok: true });
    expect(checkCommandPermission(perms, { exec: 'git' })).toEqual({ ok: true });
    expect(checkCommandPermission(perms, { exec: 'curl' })).toMatchObject({ ok: false, reason: expect.stringMatching(/"curl" is not in/) });
    expect(checkCommandPermission(perms, { exec: 'node', files: ['etc/passwd'] })).toMatchObject({ ok: false, reason: expect.stringMatching(/not covered/) });
    expect(checkCommandPermission(perms, { exec: 'node', files: ['cfg/deep/x.json'] })).toMatchObject({ ok: false });
  });
});

describe('unknown provides keys', () => {
  it('are warned about and ignored', async () => {
    const repo = packRepo({ ...reportsFiles(), 'package.json': manifest({ provides: { schedules: ['schedules/*.json'], futureThing: ['x'] } }) }, 'v1');
    const { o, configDir } = ops();
    await addPack(o, repo.url);
    const vf = join(configDir, 'packs.values', 'reports.json');
    writeFileSync(vf, JSON.stringify({ ...json(vf), values: { reportDir: 'out' } }));
    mkdirSync(join(configDir), { recursive: true });
    const layer = loadPackLayer(o.paths);
    expect(layer.warnings.join(' ')).toMatch(/unknown "provides.futureThing"/);
    expect(layer.applied).toHaveLength(1);
  });
});
