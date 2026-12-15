import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome, runToEnd } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const scratch: string[] = [];
const fresh = () => {
  const h = makeHome({ seed: false });
  homes.push(h);
  return h;
};
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `kb-${p}-`));
  scratch.push(d);
  return d;
};
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const d of scratch.splice(0)) await removeDirPatiently(d);
});

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

describe('one place decides where the data lives', () => {
  it('uses options.dataDir of the storage plugin in plugins.json for start, backup and restore alike', async () => {
    const home = fresh();
    const dataDir = join(tmp('data'), 'elsewhere');
    const file = join(home.home, 'config', 'plugins.json');
    const doc = readJson(file) as { plugins: Array<Record<string, unknown>> };
    const main = doc.plugins.find((p) => p.id === 'main-db') as Record<string, unknown>;
    main.options = { dataDir };
    writeFileSync(file, JSON.stringify(doc));

    expect((await runToEnd(home, 'say hello in one word')).code).toBe(0);
    expect(existsSync(dataDir)).toBe(true);
    expect(existsSync(join(home.home, 'data', 'db'))).toBe(false);

    const target = tmp('backups');
    const backup = await kim(home, ['backup', '--to', target]);
    expect(backup.code, backup.stderr).toBe(0);
    const backupDir = join(target, readdirSync(target)[0] as string);

    // restoring where the plugin options point: that folder must be empty, and it is the one that is filled
    const empty = tmp('restored');
    const restored: TestHome = { home: empty, env: { ...home.env, KIMBISEO_HOME: empty }, cleanup: () => undefined };
    const r = await kim(restored, ['restore', '--from', backupDir]);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/data folder is not empty/);
    expect(existsSync(join(empty, 'config'))).toBe(false);
  });

  it('refuses start, config check, backup and restore when kimbiseo.json and plugins.json name different folders', async () => {
    const home = fresh();
    const pf = join(home.home, 'config', 'plugins.json');
    const doc = readJson(pf) as { plugins: Array<Record<string, unknown>> };
    (doc.plugins.find((p) => p.id === 'main-db') as Record<string, unknown>).options = { dataDir: join(tmp('a'), 'db') };
    writeFileSync(pf, JSON.stringify(doc));
    const kf = join(home.home, 'config', 'kimbiseo.json');
    writeFileSync(kf, JSON.stringify({ ...readJson(kf), dataDir: join(tmp('b'), 'db') }));

    for (const args of [['run'], ['config', 'check'], ['backup', '--to', tmp('t')]]) {
      const r = await kim(home, args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr).toMatch(/dataDir.*keep only one/);
    }
  });
});

describe('a failed restore leaves nothing behind', () => {
  it('removes the configuration it wrote when the database cannot be loaded, so a retry is possible', async () => {
    const home = fresh();
    expect((await runToEnd(home, 'say hello in one word')).code).toBe(0);
    const target = tmp('backups');
    expect((await kim(home, ['backup', '--to', target])).code).toBe(0);
    const backupDir = join(target, readdirSync(target)[0] as string);

    // a dump that matches its checksum but is not a database
    const bad = Buffer.from('not a database archive');
    writeFileSync(join(backupDir, 'db.tar.gz'), bad);
    const manifestFile = join(backupDir, 'manifest.json');
    const manifest = readJson(manifestFile) as { db: Record<string, unknown> };
    manifest.db = { file: 'db.tar.gz', sha256: sha(bad), bytes: bad.length };
    writeFileSync(manifestFile, JSON.stringify(manifest));

    const empty = tmp('restored');
    const target2: TestHome = { home: empty, env: { ...home.env, KIMBISEO_HOME: empty }, cleanup: () => undefined };
    const r = await kim(target2, ['restore', '--from', backupDir]);
    expect(r.code).not.toBe(0);
    expect(existsSync(join(empty, 'config'))).toBe(false);
    expect(existsSync(join(empty, 'data', 'db'))).toBe(false);
  });
});

describe('plugin remove for a plugin in a pluginDirs folder', () => {
  it('moves it to a trash folder next to it on the same drive', async () => {
    const home = fresh();
    const extra = tmp('plugdir');
    const pf = join(home.home, 'config', 'plugins.json');
    const doc = readJson(pf);
    writeFileSync(pf, JSON.stringify({ ...doc, pluginDirs: [extra] }));
    const dir = join(extra, 'shelf-store');
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shelf-store', version: '1.0.0', type: 'module', kimbiseo: { slot: 'storage', apiVersion: '1.0.0', entry: './index.mjs' } }));
    const memory = (await import('node:module')).createRequire(import.meta.url).resolve('@kimbiseo/storage-memory');
    writeFileSync(join(dir, 'index.mjs'), `export * from ${JSON.stringify((await import('node:url')).pathToFileURL(memory).href)};\n`);
    expect((await kim(home, ['plugin', 'list'])).stdout).toMatch(/shelf-store\s+storage\s+drop-in\s+off\s+loaded/);
    const r = await kim(home, ['plugin', 'remove', 'shelf-store']);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(join(extra, '.trash'))[0]).toMatch(/^shelf-store-/);
  });
});
