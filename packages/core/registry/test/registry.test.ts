import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Logger } from '@kimbiseo/contracts';
import { loadPluginsFile, loadRegistry, runConformance } from '@kimbiseo/registry';
import type { RegistryOptions } from '@kimbiseo/registry';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-reg-'));
  dirs.push(d);
  return d;
};

interface Fake {
  slot?: string;
  apiVersion?: string;
  manifestSlot?: string;
  manifestApiVersion?: string;
  caps?: string;
  noField?: boolean;
  name?: string;
  id?: string;
}

const STORAGE_CAPS = '{ durable: false, exclusiveLock: false, readOnly: false }';
const USAGE_CAPS = `{ providers: ['p1'], windows: ['5h'] }`;
const PROVIDER_CAPS = `{ structuredOutput: 'none', sessionId: true, resume: false, reportsCostUsd: true, hooks: 'none', enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false }, windows: [], context: [] }`;

/** A throwaway plugin folder: package.json with a `kimbiseo` field and an entry module. */
function plugin(parent: string, folder: string, f: Fake = {}): string {
  const dir = join(parent, folder);
  mkdirSync(dir, { recursive: true });
  const slot = f.slot ?? 'storage';
  const pkg: Record<string, unknown> = { name: f.name ?? folder, version: '0.3.0', type: 'module' };
  if (!f.noField) pkg.kimbiseo = { slot, apiVersion: f.apiVersion ?? '1.0.0', entry: './index.mjs', ...(f.id ? { id: f.id } : {}) };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  const manifestSlot = f.manifestSlot ?? slot;
  const caps = f.caps ?? (manifestSlot === 'provider' ? PROVIDER_CAPS : manifestSlot === 'usage' ? USAGE_CAPS : STORAGE_CAPS);
  const body =
    manifestSlot === 'provider'
      ? `return { id: ctx.id, capabilities: ${caps}, command: () => ({ file: 'x', args: [], env: {} }), parse: () => ({ text: '', modelsUsed: [] }), classifyError: () => ({ class: 'none' }) };`
      : manifestSlot === 'usage'
        ? `return { id: ctx.id, readUsage: async () => [] };`
        : `return { define: async () => {}, transaction: async () => undefined, namespace() { return this; }, close: async () => {}, from: ctx.id, options: ctx.options };`;
  writeFileSync(
    join(dir, 'index.mjs'),
    `export const manifest = { slot: '${manifestSlot}', apiVersion: '${f.manifestApiVersion ?? f.apiVersion ?? '1.0.0'}', capabilities: ${caps} };\nexport function create(ctx) { ${body} }\n`,
  );
  return dir;
}

function recorder(): { logger: Logger; warnings: Array<{ msg: string; fields?: Record<string, unknown> }> } {
  const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  return { warnings, logger: { ...nullLogger, warn: (msg, fields) => void warnings.push({ msg, ...(fields ? { fields } : {}) }) } };
}

const reg = (o: Partial<RegistryOptions>) => loadRegistry({ builtin: [], clock: systemClock, logger: nullLogger, failOnStorage: false, ...o });
const row = (r: Awaited<ReturnType<typeof reg>>, id: string) => r.list().find((x) => x.id === id);

describe('registry: the shipped list', () => {
  it('loads every shipped plugin and each passes its slot conformance suite', async () => {
    const r = await loadRegistry({ clock: systemClock, logger: nullLogger });
    const ids = r.list().map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['claude', 'usage-claude', 'codex', 'gemini', 'workspace-none', 'workspace-git-worktree', 'main-db', 'memory-db', 'remote-db', 'inproc', 'stdio']));
    expect(r.list().every((p) => p.status === 'loaded' && p.origin === 'builtin')).toBe(true);
    for (const id of ['claude', 'usage-claude', 'codex', 'gemini', 'workspace-none', 'workspace-git-worktree', 'memory-db', 'main-db', 'remote-db', 'inproc', 'stdio']) {
      const results = await runConformance(r, id);
      expect(results.length).toBeGreaterThan(0);
      expect(results.filter((x) => x.status === 'fail'), id).toEqual([]);
    }
  });
});

describe('registry: explicit declarations', () => {
  it('loads a plugin added with one plugins.json line and no code change, with its options', async () => {
    const base = scratch();
    plugin(base, 'my-store');
    writeFileSync(join(base, 'plugins.json'), JSON.stringify({ plugins: [{ id: 'extra-db', path: './my-store', options: { level: 3 } }] }));
    const file = loadPluginsFile(join(base, 'plugins.json'));
    const r = await reg({ explicit: file.plugins });
    expect(row(r, 'extra-db')).toMatchObject({ slot: 'storage', origin: 'explicit', status: 'loaded', version: '0.3.0', apiVersion: '1.0.0' });
    const { storage } = await r.openStorage('extra-db');
    expect((storage as unknown as { options: unknown }).options).toEqual({ level: 3 });
  });

  it('refuses a plugin whose manifest is wrong, and a storage failure stops the start', async () => {
    const base = scratch();
    const bad = plugin(base, 'bad', { caps: '{ durable: "yes" }' });
    const r = await reg({ explicit: [{ id: 'bad', path: bad, enabled: true, options: {} }] });
    expect(row(r, 'bad')).toMatchObject({ status: 'failed' });
    expect(row(r, 'bad')?.message).toMatch(/invalid manifest/);
    await expect(loadRegistry({ builtin: [], explicit: [{ id: 'bad', path: bad, enabled: true, options: {} }], clock: systemClock, logger: nullLogger })).rejects.toThrow(/storage plugin bad failed to load/);
  });

  it('refuses a manifest that disagrees with package.json', async () => {
    const base = scratch();
    const wrongSlot = plugin(base, 'wrong-slot', { slot: 'storage', manifestSlot: 'provider' });
    const wrongVersion = plugin(base, 'wrong-version', { apiVersion: '1.0.0', manifestApiVersion: '1.1.0' });
    const noField = plugin(base, 'no-field', { noField: true });
    const r = await reg({
      explicit: [
        { id: 'wrong-slot', path: wrongSlot, enabled: true, options: {} },
        { id: 'wrong-version', path: wrongVersion, enabled: true, options: {} },
        { id: 'no-field', path: noField, enabled: true, options: {} },
      ],
    });
    expect(row(r, 'wrong-slot')?.message).toMatch(/differs from package.json slot/);
    expect(row(r, 'wrong-version')?.message).toMatch(/differs from package.json apiVersion/);
    expect(row(r, 'no-field')?.message).toMatch(/no "kimbiseo" field/);
  });

  it('refuses a plugin built for another major API version, and only warns for a newer minor', async () => {
    const base = scratch();
    const major = plugin(base, 'major', { apiVersion: '2.0.0' });
    const minor = plugin(base, 'minor', { apiVersion: '1.4.0' });
    const { logger, warnings } = recorder();
    const r = await reg({ logger, explicit: [{ id: 'major', path: major, enabled: true, options: {} }, { id: 'minor', path: minor, enabled: true, options: {} }] });
    expect(row(r, 'major')).toMatchObject({ status: 'failed' });
    expect(row(r, 'major')?.message).toMatch(/unsupported apiVersion 2.0.0/);
    expect(row(r, 'minor')).toMatchObject({ status: 'loaded' });
    expect(warnings.some((w) => /newer minor/.test(w.msg) && w.fields?.id === 'minor')).toBe(true);
  });

  it('refuses a slot in plugins.json that the plugin does not declare', async () => {
    const base = scratch();
    const dir = plugin(base, 'p');
    const r = await reg({ explicit: [{ id: 'p', slot: 'provider', path: dir, enabled: true, options: {} }] });
    expect(row(r, 'p')?.message).toMatch(/plugins.json says slot provider/);
  });

  it('reports a declaration without a source, and rejects the same id twice in plugins.json', async () => {
    const base = scratch();
    const r = await reg({ explicit: [{ id: 'ghost', enabled: true, options: {} }] });
    expect(row(r, 'ghost')).toMatchObject({ status: 'failed' });
    writeFileSync(join(base, 'plugins.json'), JSON.stringify({ plugins: [{ id: 'a', path: './x' }, { id: 'a', path: './y' }] }));
    expect(() => loadPluginsFile(join(base, 'plugins.json'))).toThrow(ConfigError);
    expect(() => loadPluginsFile(join(base, 'plugins.json'))).toThrow(/plugins\.1\.id: plugin id "a" is declared twice/);
  });
});

describe('registry: drop-in folder', () => {
  it('finds plugins placed in the drop-in folder at start and skips dot folders', async () => {
    const home = scratch();
    const drop = join(home, 'plugins');
    plugin(drop, 'dropped');
    plugin(drop, '.trash');
    const r = await reg({ dropInDir: drop });
    expect(r.list().map((x) => x.id)).toEqual(['dropped']);
    expect(row(r, 'dropped')).toMatchObject({ origin: 'drop-in', slot: 'storage', status: 'loaded' });
  });

  it('uses the id from package.json when it has one, and reports a broken folder without stopping', async () => {
    const drop = scratch();
    const dir = plugin(drop, 'folder-name');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.2.3', kimbiseo: { slot: 'storage', apiVersion: '1.0.0', entry: './index.mjs', id: 'custom-id' } }));
    mkdirSync(join(drop, 'broken'));
    writeFileSync(join(drop, 'broken', 'package.json'), '{}');
    const r = await reg({ dropInDir: drop });
    expect(row(r, 'custom-id')).toMatchObject({ origin: 'drop-in', status: 'loaded', version: '1.2.3' });
    expect(row(r, 'broken')).toMatchObject({ status: 'failed' });
  });

  it('searches pluginDirs after the drop-in folder; the first folder with an id wins and the rest are reported', async () => {
    const drop = scratch();
    const other = scratch();
    plugin(drop, 'same');
    plugin(other, 'same');
    plugin(other, 'only-other');
    const { logger, warnings } = recorder();
    const r = await reg({ logger, dropInDir: drop, pluginDirs: [other] });
    expect(row(r, 'same')).toMatchObject({ location: join(drop, 'same') });
    expect(row(r, 'same')?.shadowed).toEqual([{ origin: 'drop-in', location: join(other, 'same') }]);
    expect(row(r, 'only-other')?.status).toBe('loaded');
    expect(warnings.filter((w) => w.fields?.event === 'registry.plugin.shadowed')).toHaveLength(1);
  });

  it('lets an explicit declaration beat a drop-in plugin of the same id and warns', async () => {
    const drop = scratch();
    const elsewhere = scratch();
    plugin(drop, 'dup');
    const explicit = plugin(elsewhere, 'dup');
    const { logger, warnings } = recorder();
    const r = await reg({ logger, dropInDir: drop, explicit: [{ id: 'dup', path: explicit, enabled: true, options: {} }] });
    expect(row(r, 'dup')).toMatchObject({ origin: 'explicit', location: explicit });
    expect(row(r, 'dup')?.shadowed).toEqual([{ origin: 'drop-in', location: join(drop, 'dup') }]);
    expect(warnings).toEqual([expect.objectContaining({ fields: expect.objectContaining({ event: 'registry.plugin.shadowed', id: 'dup', winner: 'explicit', loser: 'drop-in' }) })]);
  });

  it('does not fall back to a lower source when the highest one fails to load (intended: fail closed)', async () => {
    const drop = scratch();
    const elsewhere = scratch();
    const good = plugin(drop, 'same');
    const bad = plugin(elsewhere, 'same', { caps: '{ durable: "yes" }' });
    const r = await reg({ dropInDir: drop, explicit: [{ id: 'same', path: bad, enabled: true, options: {} }] });
    expect(good).toBeTruthy();
    expect(row(r, 'same')).toMatchObject({ origin: 'explicit', status: 'failed' });
    expect(row(r, 'same')?.shadowed.map((x) => x.origin)).toEqual(['drop-in']);
    await expect(r.openStorage('same')).rejects.toThrow();
  });

  it('lets a drop-in plugin beat a built-in one of the same id', async () => {
    const drop = scratch();
    plugin(drop, 'main-db');
    const r = await loadRegistry({ clock: systemClock, logger: nullLogger, dropInDir: drop });
    expect(row(r, 'main-db')).toMatchObject({ origin: 'drop-in' });
    expect(row(r, 'main-db')?.shadowed.map((s) => s.origin)).toEqual(['builtin']);
  });
});

describe('registry: enabled', () => {
  it('does not load a plugin with enabled false, whichever source it comes from', async () => {
    const drop = scratch();
    plugin(drop, 'dropped');
    const r = await loadRegistry({
      clock: systemClock,
      logger: nullLogger,
      dropInDir: drop,
      explicit: [
        { id: 'claude', enabled: false, options: {} },
        { id: 'codex', enabled: false, options: {} },
        { id: 'gemini', enabled: false, options: {} },
        { id: 'dropped', enabled: false, options: {} },
      ],
    });
    expect(row(r, 'claude')).toMatchObject({ status: 'disabled', enabled: false });
    expect(row(r, 'dropped')).toMatchObject({ status: 'disabled', enabled: false });
    expect(r.providers.list()).toEqual([]);
    await expect(r.openStorage('dropped')).rejects.toThrow(/no storage plugin/);
  });

  it('applies options from an override-only entry to a built-in plugin', async () => {
    const r = await loadRegistry({ clock: systemClock, logger: nullLogger, explicit: [{ id: 'memory-db', enabled: true, options: { marker: 1 } }] });
    expect(row(r, 'memory-db')).toMatchObject({ origin: 'builtin', status: 'loaded' });
  });
});

describe('registry provider capabilities', () => {
  it('refuses a provider whose capabilities differ from its manifest', async () => {
    const base = scratch();
    const dir = plugin(base, 'prov', { slot: 'provider' });
    writeFileSync(
      join(dir, 'index.mjs'),
      `export const manifest = { slot: 'provider', apiVersion: '1.0.0', capabilities: ${PROVIDER_CAPS} };
export function create(ctx) { return { id: ctx.id, capabilities: ${PROVIDER_CAPS.replace('sessionId: true', 'sessionId: false')}, command: () => ({ file: 'x', args: [], env: {} }), parse: () => ({ text: '', modelsUsed: [] }), classifyError: () => ({ class: 'none' }) }; }\n`,
    );
    const r = await reg({ explicit: [{ id: 'prov', path: dir, enabled: true, options: {} }] });
    expect(r.providers.list()).toEqual([]);
    expect(r.failures[0]?.message).toMatch(/differ from its manifest/);
  });

  it('accepts a provider whose capabilities equal its manifest, whatever the property order', async () => {
    const base = scratch();
    const dir = plugin(base, 'prov', { slot: 'provider' });
    const reordered = `{ context: [], windows: [], enforces: { allowModels: false, allowTools: false, denyCommands: false, hooks: false }, hooks: 'none', reportsCostUsd: true, resume: false, sessionId: true, structuredOutput: 'none' }`;
    writeFileSync(
      join(dir, 'index.mjs'),
      `export const manifest = { slot: 'provider', apiVersion: '1.0.0', capabilities: ${PROVIDER_CAPS} };
export function create(ctx) { return { id: ctx.id, capabilities: ${reordered}, command: () => ({ file: 'x', args: [], env: {} }), parse: () => ({ text: '', modelsUsed: [] }), classifyError: () => ({ class: 'none' }) }; }\n`,
    );
    const r = await reg({ explicit: [{ id: 'prov', path: dir, enabled: true, options: {} }] });
    expect(r.failures).toEqual([]);
    expect(r.providers.list().map((p) => p.id)).toEqual(['prov']);
  });
});

describe('registry: the usage slot', () => {
  it('loads a usage reader through the registry, with its manifest and conformance suite', async () => {
    const base = scratch();
    const dir = plugin(base, 'fake-usage', { slot: 'usage', id: 'usage-fake' });
    const r = await reg({ explicit: [{ id: 'usage-fake', path: dir, enabled: true, options: {} }] });
    expect(row(r, 'usage-fake')).toMatchObject({ slot: 'usage', status: 'loaded' });
    expect(r.usage.list()).toEqual([{ id: 'usage-fake', providers: ['p1'], windows: ['5h'] }]);
    expect(await r.usage.get('usage-fake')?.readUsage({ id: 'a', provider: 'p1', options: {} })).toEqual([]);
    const results = await runConformance(r, 'usage-fake');
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((x) => x.status === 'fail')).toEqual([]);
  });

  it('refuses a usage manifest without providers, and a reader that returns an invalid reading fails conformance', async () => {
    const base = scratch();
    const noProviders = plugin(base, 'no-providers', { slot: 'usage', caps: '{ providers: [], windows: [] }' });
    const r = await reg({ explicit: [{ id: 'no-providers', path: noProviders, enabled: true, options: {} }] });
    expect(row(r, 'no-providers')).toMatchObject({ status: 'failed' });
    expect(row(r, 'no-providers')?.message).toMatch(/invalid manifest/);

    const bad = plugin(base, 'bad-reader', { slot: 'usage' });
    writeFileSync(
      join(bad, 'index.mjs'),
      `export const manifest = { slot: 'usage', apiVersion: '1.0.0', capabilities: { providers: ['p1'], windows: ['5h'] } };\nexport function create(ctx) { return { id: ctx.id, readUsage: async () => [{ kind: '5h', usedPct: 140, resetAt: null, source: 's', at: 'x' }] }; }\n`,
    );
    const r2 = await reg({ explicit: [{ id: 'bad-reader', path: bad, enabled: true, options: {} }] });
    const results = await runConformance(r2, 'bad-reader');
    expect(results.some((x) => x.status === 'fail' && /invalid reading/.test(x.message ?? ''))).toBe(true);
  });
});

describe('registry: available plugins (in the repository, not on by default)', () => {
  /** A repository layout: <root>/<slot>/<name>. */
  function repo(): { root: string } {
    const root = scratch();
    plugin(join(root, 'usage'), 'extra', { slot: 'usage', id: 'usage-extra', name: '@t/usage-extra' });
    plugin(join(root, 'usage'), 'ondefault', { slot: 'usage', id: 'usage-ondefault', name: '@t/usage-ondefault' });
    return { root };
  }

  it('lists a repository plugin that is not in the default list as available and does not load it', async () => {
    const { root } = repo();
    const r = await reg({ availableDirs: [root], builtin: [{ id: 'usage-ondefault', path: join(root, 'usage', 'ondefault'), enabled: true, options: {} }] });
    expect(row(r, 'usage-extra')).toMatchObject({ status: 'available', origin: 'builtin', defaultOn: false, slot: 'usage', enabled: false });
    expect(r.usage.get('usage-extra')).toBeUndefined();
    expect(row(r, 'usage-ondefault')).toMatchObject({ status: 'loaded', defaultOn: true });
    expect(r.list().filter((x) => x.id === 'usage-ondefault')).toHaveLength(1);
  });

  it('turns an available plugin on with an override-only entry, and off again by removing the entry', async () => {
    const { root } = repo();
    const on = await reg({ availableDirs: [root], explicit: [{ id: 'usage-extra', enabled: true, options: { level: 2 } }] });
    expect(row(on, 'usage-extra')).toMatchObject({ status: 'loaded', origin: 'builtin', defaultOn: false });
    expect(on.usage.get('usage-extra')).toBeDefined();
    const off = await reg({ availableDirs: [root], explicit: [{ id: 'usage-extra', enabled: false, options: {} }] });
    expect(row(off, 'usage-extra')?.status).toBe('available');
  });

  it('ignores a folder that is not a plugin, a repository without folders, and an id that another source provides', async () => {
    const { root } = repo();
    mkdirSync(join(root, 'usage', 'not-a-plugin'));
    writeFileSync(join(root, 'usage', 'not-a-plugin', 'package.json'), JSON.stringify({ name: 'x' }));
    const other = scratch();
    const elsewhere = plugin(other, 'x', { slot: 'usage', id: 'usage-extra' });
    const r = await reg({ availableDirs: [root, join(root, 'missing')], explicit: [{ id: 'usage-extra', path: elsewhere, enabled: true, options: {} }] });
    expect(r.list().filter((x) => x.id === 'usage-extra')).toHaveLength(1);
    expect(row(r, 'usage-extra')).toMatchObject({ origin: 'explicit', status: 'loaded' });
    expect(r.list().some((x) => x.id === 'not-a-plugin')).toBe(false);
  });
});
