import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBackupable, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { CollectionSchema, Storage } from '@kimbiseo/contracts';
import { create } from '@kimbiseo/storage-pglite';

const schema: CollectionSchema[] = [{ name: 'things', fields: { n: { type: 'int' }, note: { type: 'string' } } }];
const open: Storage[] = [];
const scratch: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'kb-pgproc-'));
  scratch.push(d);
  return d;
};
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const make = async (options: Record<string, unknown>) => {
  const s = await create({ id: 'pg', options, clock: systemClock, logger: nullLogger });
  open.push(s);
  return s;
};

/** Runs a snippet in a second node process that opens the same plugin. Returns what it printed and its exit code. */
function child(body: string): { code: number | null; out: string; err: string } {
  const code = `
import { create } from '@kimbiseo/storage-pglite';
const ctx = (o) => ({ id: 'child', options: o, clock: { now: () => new Date() }, logger: { debug() {}, info() {}, warn() {}, error() {} } });
${body}
`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: process.cwd(), encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe('storage-pglite with real processes', () => {
  it('keeps data across a process that wrote it and ended, and a later process reads it', async () => {
    const dir = join(tmp(), 'db');
    const writer = child(`
      const s = await create(ctx({ dataDir: ${JSON.stringify(dir)} }));
      await s.define(${JSON.stringify(schema)});
      await s.transaction((tx) => tx.insert('things', { id: 'a', n: 7, note: 'written by another process' }));
      await s.close();
      console.log('written');
    `);
    expect(writer.out, writer.err).toBe('written');
    expect(existsSync(`${dir}.lock`)).toBe(false);
    const s = await make({ dataDir: dir });
    await s.define(schema);
    expect(await s.transaction((tx) => tx.get('things', 'a'))).toMatchObject({ n: 7, note: 'written by another process' });
  });

  it('refuses a second process while the first holds the database, and lets it in after the first closes', async () => {
    const dir = join(tmp(), 'db');
    const first = await make({ dataDir: dir });
    await first.define(schema);
    const probe = (): string =>
      child(`
        try {
          const s = await create(ctx({ dataDir: ${JSON.stringify(dir)} }));
          await s.close();
          console.log('opened');
        } catch (e) {
          console.log(e.name + ': ' + e.message);
        }
      `).out;
    expect(probe()).toMatch(/^StorageLockedError: database is in use by process \d+/);
    await first.close();
    expect(probe()).toBe('opened');
  });

  it('takes over the lock of a process that died without closing', async () => {
    const dir = join(tmp(), 'db');
    const crashed = child(`
      const s = await create(ctx({ dataDir: ${JSON.stringify(dir)} }));
      await s.define(${JSON.stringify(schema)});
      await s.transaction((tx) => tx.insert('things', { id: 'kept', n: 1, note: 'before the crash' }));
      process.kill(process.pid, 'SIGKILL');
    `);
    expect(crashed.code).not.toBe(0);
    expect(existsSync(`${dir}.lock`)).toBe(true);
    const s = await make({ dataDir: dir });
    await s.define(schema);
    expect(await s.transaction((tx) => tx.get('things', 'kept'))).toMatchObject({ note: 'before the crash' });
  });
});

describe('storage-pglite dump and restore', () => {
  it('restores a dumpDataDir archive into an empty folder with the same rows', async () => {
    const base = tmp();
    const source = await make({ dataDir: join(base, 'source') });
    expect(isBackupable(source)).toBe(true);
    await source.define(schema);
    await source.transaction(async (tx) => {
      for (let i = 0; i < 50; i++) await tx.insert('things', { id: `r${i}`, n: i, note: `row ${i}` });
    });
    if (!isBackupable(source)) throw new Error('not backupable');
    const dump = await source.dumpDataDir();
    expect(dump.length).toBeGreaterThan(1000);
    const file = join(base, 'dump.tar.gz');
    writeFileSync(file, dump);
    await source.close();

    const restored = await make({ dataDir: join(base, 'restored'), restoreFrom: file });
    await restored.define(schema);
    const rows = await restored.transaction((tx) => tx.find('things', { orderBy: [{ field: 'n' }] }));
    expect(rows).toHaveLength(50);
    expect(rows[49]).toEqual({ id: 'r49', n: 49, note: 'row 49' });
  });

  it('refuses to restore into a folder that already has data', async () => {
    const base = tmp();
    const s = await make({ dataDir: join(base, 'db') });
    await s.define(schema);
    if (!isBackupable(s)) throw new Error('not backupable');
    const file = join(base, 'dump.tar.gz');
    writeFileSync(file, await s.dumpDataDir());
    await s.close();
    await expect(make({ dataDir: join(base, 'db'), restoreFrom: file })).rejects.toThrow(/not empty/);
  });
});
