import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const scratch: string[] = [];
const fresh = (o: Parameters<typeof makeHome>[0] = {}) => {
  const h = makeHome(o);
  homes.push(h);
  return h;
};
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'kb-plug-'));
  scratch.push(d);
  return d;
};
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const d of scratch.splice(0)) await removeDirPatiently(d);
});

const npmCli = [process.env.npm_execpath, join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((c) => c && c.endsWith('npm-cli.js') && existsSync(c));
const memoryUrl = pathToFileURL(createRequire(import.meta.url).resolve('@kimbiseo/storage-memory')).href;

interface Fake {
  broken?: boolean;
  apiVersion?: string;
  noField?: boolean;
  id?: string;
}

/** A storage plugin folder that wraps the memory storage (or a broken stand-in for it). */
function plugin(parent: string, folder: string, f: Fake = {}): string {
  const dir = join(parent, folder);
  mkdirSync(dir, { recursive: true });
  const pkg: Record<string, unknown> = { name: folder, version: '2.1.0', type: 'module' };
  if (!f.noField) pkg.kimbiseo = { slot: 'storage', apiVersion: f.apiVersion ?? '1.0.0', entry: './index.mjs', ...(f.id ? { id: f.id } : {}) };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  writeFileSync(
    join(dir, 'index.mjs'),
    f.broken
      ? `import { manifest as m, create as c } from '${memoryUrl}';
export const manifest = { ...m, apiVersion: '${f.apiVersion ?? '1.0.0'}' };
export async function create(ctx) { const s = await c(ctx); return { ...s, transaction: () => Promise.reject(new Error('broken on purpose')), namespace: () => s.namespace('x') }; }
`
      : `import { manifest as m, create } from '${memoryUrl}';
export const manifest = { ...m, apiVersion: '${f.apiVersion ?? '1.0.0'}' };
export { create };
`,
  );
  return dir;
}

const pluginsJson = (home: TestHome) => JSON.parse(readFileSync(join(home.home, 'config', 'plugins.json'), 'utf8')) as { plugins: Array<Record<string, unknown>> };

describe('kim plugin list', () => {
  it('plugin list says of a provider, and of no other, that a judgment run with it can read files outside its folder', async () => {
    const home = fresh({ shippedProviders: ['claude', 'codex', 'gemini'] });
    const r = await kim(home, ['plugin', 'list']);
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.split(/\r?\n/);
    const said = lines.flatMap((l, i) => (l.includes('can read files outside its folder') ? [lines[i - 1]!.split(' ')[0]] : []));
    expect(said).toEqual(['codex']);
  });

  it('shows built-in, declared and drop-in plugins with their source, and skips dot folders', async () => {
    const home = fresh();
    plugin(join(home.home, 'plugins'), 'dropped');
    plugin(join(home.home, 'plugins'), '.trash');
    const r = await kim(home, ['plugin', 'list']);
    expect(r.code, r.stderr).toBe(0);
    const row = (id: string) => r.stdout.split('\n').find((l) => l.startsWith(id + ' '));
    expect(row('memory-db')).toMatch(/storage\s+builtin\s+on\s+loaded/);
    expect(row('inproc')).toMatch(/transport\s+builtin\s+on\s+loaded/);
    expect(row('dropped')).toMatch(/storage\s+drop-in\s+off\s+loaded\s+2\.1\.0\s+1\.0\.0/);
    expect(row('main-db')).toMatch(/storage\s+explicit\s+on\s+loaded/);
    expect(r.stdout).toContain('hides the builtin plugin of the same id');
    expect(row('.trash')).toBeUndefined();
  });

  it('lists a plugin added to plugins.json by hand, with no code change, and a broken one does not stop the others', async () => {
    const home = fresh();
    const dir = plugin(tmp(), 'manual');
    const bad = plugin(tmp(), 'bad-api', { apiVersion: '2.0.0' });
    const doc = pluginsJson(home);
    doc.plugins.push({ id: 'manual', path: dir }, { id: 'bad-api', path: bad });
    writeFileSync(join(home.home, 'config', 'plugins.json'), JSON.stringify(doc));
    const r = await kim(home, ['plugin', 'list']);
    expect(r.stdout).toMatch(/manual\s+storage\s+explicit\s+off\s+loaded/);
    expect(r.stdout).toMatch(/bad-api\s+storage\s+explicit\s+off\s+failed/);
    expect(r.stdout).toContain('unsupported apiVersion 2.0.0');
    expect(r.code).toBe(1);
  });

  it('shows a plugin switched off with enabled false as disabled, even a built-in one', async () => {
    const home = fresh();
    const doc = pluginsJson(home);
    doc.plugins.push({ id: 'memory-db', enabled: false });
    writeFileSync(join(home.home, 'config', 'plugins.json'), JSON.stringify(doc));
    const r = await kim(home, ['plugin', 'list']);
    expect(r.stdout).toMatch(/memory-db\s+\?\s+builtin\s+on\s+disabled/);
    const t = await kim(home, ['plugin', 'test', 'memory-db']);
    expect(t.code).toBe(1);
    expect(t.stderr).toMatch(/disabled/);
  });
});

describe('kim plugin add, test and remove', () => {
  it('registers a good plugin folder after its contract tests pass, and shows its source', async () => {
    const home = fresh();
    const dir = plugin(tmp(), 'my-store');
    const add = await kim(home, ['plugin', 'add', dir]);
    expect(add.code, add.stderr).toBe(0);
    expect(add.stdout).toContain('added my-store (storage) 2.1.0');
    expect(add.stdout).toContain(`source: ${dir}`);
    expect(add.stdout).toMatch(/integrity: sha256-[0-9a-f]{64}/);
    expect(add.stdout).toMatch(/contract tests: \d+ passed/);
    expect(pluginsJson(home).plugins.at(-1)).toEqual({ id: 'my-store', path: dir });
    expect((await kim(home, ['plugin', 'list'])).stdout).toMatch(/my-store\s+storage\s+explicit\s+off\s+loaded/);
    const test = await kim(home, ['plugin', 'test', 'my-store']);
    expect(test.code, test.stderr).toBe(0);
    expect(test.stdout).toMatch(/pass\s+storage: inserts, reads and updates conditionally/);
    expect(test.stdout).toMatch(/0 failed/);
    const again = await kim(home, ['plugin', 'add', dir]);
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/already declares "my-store"/);
  });

  it('refuses a plugin that fails its contract tests, a wrong API version and a folder with no manifest field, and registers nothing', async () => {
    const home = fresh();
    const before = readFileSync(join(home.home, 'config', 'plugins.json'), 'utf8');
    const broken = await kim(home, ['plugin', 'add', plugin(tmp(), 'broken', { broken: true })]);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toMatch(/fails its contract tests/);
    const major = await kim(home, ['plugin', 'add', plugin(tmp(), 'future', { apiVersion: '2.0.0' })]);
    expect(major.code).toBe(1);
    expect(major.stderr).toMatch(/unsupported apiVersion 2.0.0/);
    const bare = await kim(home, ['plugin', 'add', plugin(tmp(), 'bare', { noField: true })]);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toMatch(/no "kimbiseo" field/);
    expect(readFileSync(join(home.home, 'config', 'plugins.json'), 'utf8')).toBe(before);
  });

  it('removes a declaration, moves a drop-in folder to the trash, and refuses to remove a built-in plugin', async () => {
    const home = fresh();
    const dir = plugin(tmp(), 'declared');
    expect((await kim(home, ['plugin', 'add', dir])).code).toBe(0);
    const dropped = plugin(join(home.home, 'plugins'), 'dropped');

    const r1 = await kim(home, ['plugin', 'remove', 'declared']);
    expect(r1.code, r1.stderr).toBe(0);
    expect(pluginsJson(home).plugins.some((p) => p.id === 'declared')).toBe(false);
    expect(existsSync(dir)).toBe(true);

    const r2 = await kim(home, ['plugin', 'remove', 'dropped']);
    expect(r2.code, r2.stderr).toBe(0);
    expect(existsSync(dropped)).toBe(false);
    const trash = readdirSync(join(home.home, 'plugins', '.trash'));
    expect(trash).toHaveLength(1);
    expect(trash[0]).toMatch(/^dropped-/);
    expect((await kim(home, ['plugin', 'list'])).stdout).not.toMatch(/^dropped /m);

    const r3 = await kim(home, ['plugin', 'remove', 'memory-db']);
    expect(r3.code).toBe(1);
    expect(r3.stderr).toMatch(/built-in plugin/);
    expect(r3.stderr).toContain('"enabled": false');
    const r4 = await kim(home, ['plugin', 'remove', 'nonexistent']);
    expect(r4.code).toBe(1);
  });

  it.skipIf(!npmCli)('installs an npm package into the drop-in folder after checking it', async () => {
    const home = fresh();
    const src = plugin(tmp(), 'packed-store');
    const out = tmp();
    execFileSync(process.execPath, [npmCli as string, 'pack', '--pack-destination', out, '--ignore-scripts'], { cwd: src, stdio: 'pipe', windowsHide: true });
    const tarball = join(out, readdirSync(out).find((n) => n.endsWith('.tgz')) as string);

    const add = await kim(home, ['plugin', 'add', tarball], 180_000);
    expect(add.code, add.stderr + add.stdout).toBe(0);
    expect(add.stdout).toContain('added packed-store (storage) 2.1.0');
    expect(existsSync(join(home.home, 'plugins', 'packed-store', 'package.json'))).toBe(true);
    expect(readdirSync(join(home.home, 'plugins')).filter((n) => n.startsWith('.staging'))).toEqual([]);
    const list = await kim(home, ['plugin', 'list']);
    expect(list.stdout).toMatch(/packed-store\s+storage\s+drop-in\s+off\s+loaded\s+2\.1\.0/);
    expect((await kim(home, ['plugin', 'test', 'packed-store'])).code).toBe(0);
  });
});

describe('kim plugin test --resource (MG5 rehearsal finding F3)', () => {
  it('tests a resource plugin against a resource file of the home; an unknown resource or one of another plugin is refused', async () => {
    const home = fresh();
    const pluginsFile = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
    plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world: { m1: { present: true, available: true } }, failing: ['m2'] } });
    writeFileSync(pluginsFile, JSON.stringify(plugins));
    const dir = join(home.home, 'config', 'resources.d');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'm1.json'), JSON.stringify({ schemaVersion: 1, id: 'm1', plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
    writeFileSync(join(dir, 'm2.json'), JSON.stringify({ schemaVersion: 1, id: 'm2', plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
    writeFileSync(join(dir, 'p1.json'), JSON.stringify({ schemaVersion: 1, id: 'p1', plugin: 'process', capacity: 1, readCapacity: 1, startWithinMin: null }));
    const ok = await kim(home, ['plugin', 'test', 'fake-res', '--resource', 'm1']);
    expect(ok.code, ok.stderr + ok.stdout).toBe(0);
    expect(ok.stdout).toMatch(/0 failed/);
    // the given file is the one observed: m2 is a resource the fake fails on
    const failing = await kim(home, ['plugin', 'test', 'fake-res', '--resource', 'm2']);
    expect(failing.code).toBe(1);
    expect(failing.stdout).toMatch(/cannot observe m2/);
    const missing = await kim(home, ['plugin', 'test', 'fake-res', '--resource', 'nope']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/no resource nope in .*resources\.d/);
    const other = await kim(home, ['plugin', 'test', 'fake-res', '--resource', 'p1']);
    expect(other.code).toBe(1);
    expect(other.stderr).toMatch(/resource p1 is for plugin process, not fake/);
    const notResource = await kim(home, ['plugin', 'test', 'main-db', '--resource', 'm1']);
    expect(notResource.code).toBe(1);
    expect(notResource.stderr).toMatch(/--resource needs a resource plugin; main-db is not one/);
  });
});
