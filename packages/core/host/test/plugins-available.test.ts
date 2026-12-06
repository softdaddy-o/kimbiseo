import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginCommandError, addPlugin, listPlugins, removePlugin } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-avail-'));
  dirs.push(d);
  return d;
};

/** A repository layout with one usage plugin that is not on by default. */
function repo(): string {
  const root = scratch();
  const dir = join(root, 'usage', 'extra');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@t/usage-extra', version: '1.2.3', type: 'module', kimbiseo: { slot: 'usage', apiVersion: '1.0.0', entry: './index.mjs', id: 'usage-extra' } }));
  writeFileSync(
    join(dir, 'index.mjs'),
    `export const manifest = { slot: 'usage', apiVersion: '1.0.0', capabilities: { providers: ['p1'], windows: ['5h'] } };\nexport function create(ctx) { return { id: ctx.id, readUsage: async () => [] }; }\n`,
  );
  return root;
}

const row = async (home: string, repositoryRoot: string, all: boolean, id: string) => (await listPlugins({ home, repositoryRoot, all })).find((r) => r.id === id);

describe('available plugins in kim plugin', () => {
  it('shows an available plugin only with --all, turns it on with add <id>, and off again with remove <id>', async () => {
    const home = scratch();
    const repositoryRoot = repo();
    expect(await row(home, repositoryRoot, false, 'usage-extra')).toBeUndefined();
    expect(await row(home, repositoryRoot, true, 'usage-extra')).toMatchObject({ status: 'available', defaultOn: false, origin: 'builtin', slot: 'usage' });

    const added = await addPlugin('usage-extra', { home, repositoryRoot });
    expect(added).toMatchObject({ id: 'usage-extra', slot: 'usage', kind: 'available', version: '1.2.3' });
    expect(added.conformance.some((c) => c.status === 'pass')).toBe(true);
    const doc = JSON.parse(readFileSync(join(home, 'config', 'plugins.json'), 'utf8')) as { schemaVersion: number; plugins: Array<Record<string, unknown>> };
    expect(doc.plugins).toContainEqual({ id: 'usage-extra', enabled: true });
    expect(doc.schemaVersion).toBe(1);
    expect(await row(home, repositoryRoot, false, 'usage-extra')).toMatchObject({ status: 'loaded', defaultOn: false, origin: 'builtin' });

    const removed = await removePlugin('usage-extra', { home, repositoryRoot });
    expect(removed.action).toBe('declaration-removed');
    expect(await row(home, repositoryRoot, false, 'usage-extra')).toBeUndefined();
    expect(await row(home, repositoryRoot, true, 'usage-extra')).toMatchObject({ status: 'available' });
  });

  it('still refuses to remove a plugin that is on by default', async () => {
    const home = scratch();
    await expect(removePlugin('memory-db', { home, repositoryRoot: scratch() })).rejects.toBeInstanceOf(PluginCommandError);
  });
});
