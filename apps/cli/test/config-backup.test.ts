import { SCHEMA_VERSIONS } from '@kimbiseo/contracts';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { createHost } from '@kimbiseo/host';
import { kim, makeHome, runToEnd } from './helpers.js';
import type { TestHome } from './helpers.js';

/** A version of the ledger data that this program does not know yet. */
const NEWER = SCHEMA_VERSIONS.ledger! + 1;

const homes: TestHome[] = [];
const scratch: string[] = [];
const fresh = () => {
  const h = makeHome({ seed: false });
  homes.push(h);
  return h;
};
const tmp = (what: string) => {
  const d = mkdtempSync(join(tmpdir(), `kb-${what}-`));
  scratch.push(d);
  return d;
};
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const d of scratch.splice(0)) await removeDirPatiently(d);
});

/**
 * One home with a finished task and one backup of it, built once for the whole file. The tests that only read a backup or
 * restore it somewhere else copy it, so each of them no longer runs a task and a backup of its own.
 */
interface SharedBackup {
  home: TestHome;
  backupDir: string;
  scratch: string;
  taskId: string;
}
let sharedBackup: Promise<SharedBackup> | undefined;
/** The tests that depend on it all fail with the same first cause, named once: the shared backup could not be made. */
const shared = (): Promise<SharedBackup> =>
  (sharedBackup ??= (async () => {
    const home = makeHome({ seed: false });
    const scratch = mkdtempSync(join(tmpdir(), 'kb-shared-backup-'));
    try {
      const ran = await runToEnd(home, 'say hello in one word');
      if (ran.code !== 0) throw new Error(`the task did not finish (exit ${ran.code}): ${ran.stderr}`);
      const made = await kim(home, ['backup', '--to', scratch]);
      if (made.code !== 0) throw new Error(`kim backup failed (exit ${made.code}): ${made.stderr}`);
      return { home, backupDir: join(scratch, readdirSync(scratch)[0] as string), scratch, taskId: ran.taskId };
    } catch (e) {
      await home.cleanup();
      await removeDirPatiently(scratch);
      throw new Error(`the shared backup of this file could not be made: ${(e as Error).message}`);
    }
  })());
afterAll(async () => {
  const s = await sharedBackup?.catch(() => undefined);
  if (!s) return;
  await s.home.cleanup();
  await removeDirPatiently(s.scratch);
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
    const run = await kim(home, ['run']);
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
  // The shared home and backup are made here, with a limit of their own, so that no test's 120 s limit pays for them.
  beforeAll(async () => {
    await shared();
  }, 240_000);

  it('brings the same data and configuration back into an empty folder', async () => {
    // The home with its finished task and its backup are the file's shared ones (made once), so this test runs a restore and two reads, not a task and a backup as well.
    const { home, backupDir, taskId } = await shared();
    const before = await kim(home, ['show', taskId]);
    expect(before.stdout).toContain('state:  done');
    expect(backupDir.split(sep).pop()).toMatch(/^kimbiseo-\d{8}T\d{9}Z$/);
    expect(readdirSync(backupDir).sort()).toEqual(['config.json', 'db.tar.gz', 'manifest.json']);
    expect(JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'))).toMatchObject({
      format: 'kimbiseo-backup',
      formatVersion: 2,
      storagePlugin: 'main-db',
      app: { version: expect.any(String) },
      engine: { name: 'pglite', format: expect.stringMatching(/^postgres-[0-9]+$/) },
      schemas: { ledger: SCHEMA_VERSIONS.ledger!, sessions: 5, tokens: 3, trace: 1 },
    });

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

  describe('backup head versions', () => {
    async function backupCopy(): Promise<{ home: TestHome; copy: string; manifest: Record<string, unknown> }> {
      const { home, backupDir } = await shared();
      const copy = tmp('copy');
      cpSync(backupDir, copy, { recursive: true });
      return { home, copy, manifest: JSON.parse(readFileSync(join(copy, 'manifest.json'), 'utf8')) as Record<string, unknown> };
    }
    const restoreInto = async (home: TestHome, from: string) => {
      const empty = tmp('restored');
      const r = await kim({ home: empty, env: { ...home.env, KIMBISEO_HOME: empty }, cleanup: () => undefined }, ['restore', '--from', from]);
      return { r, empty };
    };

    it('an older (format 1) backup without schema or engine information restores', async () => {
      const { home, copy, manifest } = await backupCopy();
      const { formatVersion: _f, app: _a, engine: _e, schemas: _s, ...rest } = manifest;
      writeFileSync(join(copy, 'manifest.json'), JSON.stringify({ ...rest, version: 1 }));
      const { r, empty } = await restoreInto(home, copy);
      expect(r.code, r.stderr).toBe(0);
      expect(existsSync(join(empty, 'config'))).toBe(true);
    });

    it('a backup of a newer format is refused as newer, and nothing is written', async () => {
      const { home, copy, manifest } = await backupCopy();
      writeFileSync(join(copy, 'manifest.json'), JSON.stringify({ ...manifest, formatVersion: 99, somethingNew: true }));
      const { r, empty } = await restoreInto(home, copy);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/format 99.*newer version/);
      expect(existsSync(join(empty, 'config'))).toBe(false);
    });

    it('a backup without any format version is refused', async () => {
      const { home, copy, manifest } = await backupCopy();
      const { formatVersion: _f, ...rest } = manifest;
      writeFileSync(join(copy, 'manifest.json'), JSON.stringify(rest));
      const { r } = await restoreInto(home, copy);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/no valid format version/);
    });

    it('data of a newer module version is refused; a different engine format is refused and rolled back', async () => {
      const { home, copy, manifest } = await backupCopy();
      writeFileSync(join(copy, 'manifest.json'), JSON.stringify({ ...manifest, schemas: { ledger: NEWER } }));
      const a = await restoreInto(home, copy);
      expect(a.r.code).toBe(1);
      expect(a.r.stderr).toContain(`ledger data of version ${NEWER}`);
      expect(existsSync(join(a.empty, 'config'))).toBe(false);

      writeFileSync(join(copy, 'manifest.json'), JSON.stringify({ ...manifest, engine: { name: 'pglite', format: 'postgres-1' } }));
      const b = await restoreInto(home, copy);
      expect(b.r.code).toBe(1);
      expect(b.r.stderr).toMatch(/postgres-1/);
      expect(existsSync(join(b.empty, 'config'))).toBe(false);
    });
  });

  it('refuses to restore over existing configuration or data, and changes nothing', async () => {
    const { home, backupDir } = await shared();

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
    const { home, backupDir } = await shared();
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
