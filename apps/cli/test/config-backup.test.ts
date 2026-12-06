import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '@kimbiseo/host';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const scratch: string[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
const tmp = (what: string) => {
  const d = mkdtempSync(join(tmpdir(), `kb-${what}-`));
  scratch.push(d);
  return d;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const readTree = (dir: string, base = dir): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, readTree(p, base));
    else out[relative(base, p).split(sep).join('/')] = readFileSync(p, 'utf8');
  }
  return out;
};

describe('a bad configuration', () => {
  it('refuses to start and says which file, which field and why; kim config check says the same', async () => {
    const home = fresh();
    writeFileSync(join(home.home, 'config', 'kimbiseo.json'), JSON.stringify({ retry: { baseSec: 'soon' }, pollIntervalMs: 1 }));
    const run = await kim(home, ['do', 'say hi']);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('nothing was started');
    expect(run.stderr).toContain(join(home.home, 'config', 'kimbiseo.json'));
    expect(run.stderr).toContain('retry.baseSec');
    expect(run.stderr).toContain('pollIntervalMs');
    expect(existsSync(join(home.home, 'data'))).toBe(false);
    const check = await kim(home, ['config', 'check']);
    expect(check.code).toBe(2);
    expect(check.stderr).toContain('retry.baseSec');
  });

  it('says ok for a good configuration', async () => {
    const home = fresh();
    const check = await kim(home, ['config', 'check']);
    expect(check.code).toBe(0);
    expect(check.stdout).toContain('configuration ok');
  });
});

describe('kim backup and kim restore', () => {
  it('brings the same data and configuration back into an empty folder', async () => {
    const home = fresh();
    const done = await kim(home, ['do', 'say hello in one word']);
    expect(done.code).toBe(0);
    const taskId = /created task (\w+)/.exec(done.stdout)?.[1] as string;
    const before = await kim(home, ['show', taskId]);
    expect(before.stdout).toContain('state:  done');

    const target = tmp('backups');
    const backup = await kim(home, ['backup', '--to', target]);
    expect(backup.code, backup.stderr).toBe(0);
    const [dirName] = readdirSync(target);
    expect(dirName).toMatch(/^kimbiseo-\d{8}T\d{9}Z$/);
    const backupDir = join(target, dirName as string);
    expect(readdirSync(backupDir).sort()).toEqual(['config.json', 'db.tar.gz', 'manifest.json']);
    expect(JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'))).toMatchObject({ format: 'kimbiseo-backup', version: 1, storagePlugin: 'main-db' });

    const empty = tmp('restored');
    const env = { ...home.env, KIMBISEO_HOME: empty };
    const restored: TestHome = { home: empty, env, cleanup: () => undefined };
    const restore = await kim(restored, ['restore', '--from', backupDir]);
    expect(restore.code, restore.stderr).toBe(0);

    expect(readTree(join(empty, 'config'))).toEqual(readTree(join(home.home, 'config')));
    const after = await kim(restored, ['show', taskId]);
    expect(after.code, after.stderr).toBe(0);
    expect(after.stdout).toBe(before.stdout);
    expect((await kim(restored, ['config', 'check'])).code).toBe(0);
  });

  it('refuses to restore over existing configuration or data, and changes nothing', async () => {
    const home = fresh();
    expect((await kim(home, ['do', 'say hello in one word'])).code).toBe(0);
    const target = tmp('backups');
    expect((await kim(home, ['backup', '--to', target])).code).toBe(0);
    const backupDir = join(target, readdirSync(target)[0] as string);

    const again = await kim(home, ['restore', '--from', backupDir]);
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/not empty/);

    const half = tmp('half');
    mkdirSync(join(half, 'data', 'db'), { recursive: true });
    writeFileSync(join(half, 'data', 'db', 'x'), 'x');
    const partial = await kim({ home: half, env: { ...home.env, KIMBISEO_HOME: half }, cleanup: () => undefined }, ['restore', '--from', backupDir]);
    expect(partial.code).toBe(1);
    expect(partial.stderr).toMatch(/data folder is not empty/);
    expect(existsSync(join(half, 'config'))).toBe(false);
  });

  it('refuses a damaged backup', async () => {
    const home = fresh();
    const target = tmp('backups');
    expect((await kim(home, ['backup', '--to', target])).code).toBe(0);
    const backupDir = join(target, readdirSync(target)[0] as string);
    const copy = tmp('copy');
    cpSync(backupDir, copy, { recursive: true });
    writeFileSync(join(copy, 'db.tar.gz'), 'not a dump');
    const empty = tmp('restored');
    const run = await kim({ home: empty, env: { ...home.env, KIMBISEO_HOME: empty }, cleanup: () => undefined }, ['restore', '--from', copy]);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/checksum/);
    expect(existsSync(join(empty, 'config'))).toBe(false);
  });

  it('cannot back up a database that another process holds, and says so', async () => {
    const home = fresh();
    const host = await createHost({ home: home.home, env: home.env });
    try {
      const run = await kim(home, ['backup', '--to', tmp('backups')]);
      expect(run.code).toBe(3);
      expect(run.stderr).toMatch(/in use by process/);
    } finally {
      await host.close();
    }
  });
});
