import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { ConflictError, FORMAT_VERSIONS, StorageLockedError, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { CollectionSchema, Storage } from '@kimbiseo/contracts';
import { storageCases } from '@kimbiseo/sdk/testing';
import { create } from '@kimbiseo/storage-pglite';

const schema: CollectionSchema[] = [
  {
    name: 'things',
    fields: {
      state: { type: 'string', enum: ['a', 'b'] },
      n: { type: 'int' },
      flag: { type: 'bool' },
      at: { type: 'timestamp', nullable: true },
      data: { type: 'json' },
    },
    indexes: [['state']],
    unique: [['n']],
  },
  { name: 'journal', kind: 'log', fields: { text: { type: 'string' } } },
];

const open: Storage[] = [];
const scratch: string[] = [];
async function make(options: Record<string, unknown> = {}): Promise<Storage> {
  const s = await create({ id: 't', options: { strictIndexes: true, ...options }, clock: systemClock, logger: nullLogger });
  open.push(s);
  return s;
}
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('storage-pglite shares the Storage contract', () => {
  for (const c of storageCases) {
    it(c.name, () => c.run(() => create({ id: 'pg', options: {}, clock: systemClock, logger: nullLogger })));
  }
});

describe('storage-pglite', () => {
  it('inserts, reads, updates conditionally and finds with operators', async () => {
    const s = await make();
    await s.define(schema);
    await s.transaction(async (tx) => {
      await tx.insert('things', { id: 'x1', state: 'a', n: 1, flag: true, at: null, data: { k: [1, 2] } });
      await tx.insert('things', { id: 'x2', state: 'b', n: 2, flag: false, at: '2030-01-01T00:00:00.000Z', data: {} });
    });
    await s.transaction(async (tx) => {
      expect(await tx.get('things', 'x1')).toMatchObject({ id: 'x1', state: 'a', n: 1, flag: true, at: null, data: { k: [1, 2] } });
      expect(await tx.update('things', 'x1', { state: 'b' }, { state: 'a' })).toBe(true);
      expect(await tx.update('things', 'x1', { state: 'a' }, { state: 'a' })).toBe(false);
      const found = await tx.find('things', { where: { state: { in: ['b'] } }, orderBy: [{ field: 'n', dir: 'desc' }] });
      expect(found.map((r) => r.id)).toEqual(['x2', 'x1']);
      const dated = await tx.find('things', { where: { state: 'b', at: { isNull: false } } });
      expect(dated.map((r) => r.id)).toEqual(['x2']);
    });
  });

  it('rejects unique violations, bad enum values and unindexed finds', async () => {
    const s = await make();
    await s.define(schema);
    await s.transaction((tx) => tx.insert('things', { id: 'a', state: 'a', n: 1, flag: true, at: null, data: {} }));
    await expect(
      s.transaction((tx) => tx.insert('things', { id: 'b', state: 'a', n: 1, flag: true, at: null, data: {} })),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      s.transaction((tx) => tx.insert('things', { id: 'c', state: 'zzz', n: 3, flag: true, at: null, data: {} })),
    ).rejects.toThrow(/not one of/);
    await expect(s.transaction((tx) => tx.find('things', { where: { flag: true } }))).rejects.toThrow(/unindexed/);
  });

  it('rolls back a failed transaction', async () => {
    const s = await make();
    await s.define(schema);
    await expect(
      s.transaction(async (tx) => {
        await tx.insert('things', { id: 'r1', state: 'a', n: 10, flag: true, at: null, data: {} });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await s.transaction((tx) => tx.get('things', 'r1'))).toBeNull();
  });

  it('appends, reads and trims logs', async () => {
    const s = await make();
    await s.define(schema);
    const seqs = await s.transaction(async (tx) => [await tx.append('journal', { text: 'a' }), await tx.append('journal', { text: 'b' })]);
    expect(seqs[1]).toBeGreaterThan(seqs[0]!);
    expect((await s.transaction((tx) => tx.read('journal', seqs[0]!, 10))).map((r) => r.text)).toEqual(['b']);
    expect(await s.transaction((tx) => tx.trim('journal', seqs[0]!))).toBe(1);
  });

  it('keeps namespaces apart', async () => {
    const s = await make();
    const a = s.namespace('alpha');
    const b = s.namespace('beta');
    await a.define([{ name: 'rows', fields: { v: { type: 'int' } } }]);
    await b.define([{ name: 'rows', fields: { v: { type: 'int' } } }]);
    await a.transaction((tx) => tx.insert('rows', { id: '1', v: 1 }));
    expect(await b.transaction((tx) => tx.get('rows', '1'))).toBeNull();
    await expect(a.transaction((tx) => tx.get('journal', '1'))).rejects.toThrow(/unknown collection/);
  });

  it('persists to disk and enforces an exclusive data directory lock', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kb-store-'));
    scratch.push(base);
    const dir = join(base, 'db');
    const s1 = await make({ dataDir: dir });
    await s1.define(schema);
    await s1.transaction((tx) => tx.insert('things', { id: 'p', state: 'a', n: 7, flag: true, at: null, data: { ok: true } }));
    await expect(make({ dataDir: dir })).rejects.toBeInstanceOf(StorageLockedError);
    await s1.close();
    expect(existsSync(`${dir}.lock`)).toBe(false);
    const s2 = await make({ dataDir: dir });
    await s2.define(schema);
    expect(await s2.transaction((tx) => tx.get('things', 'p'))).toMatchObject({ n: 7, data: { ok: true } });
  });

  it('lock files carry formatVersion; an older lock without one is read; a newer one is never taken over', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kb-store-'));
    scratch.push(base);
    const dir = join(base, 'db');
    const s1 = await make({ dataDir: dir });
    expect(JSON.parse(readFileSync(`${dir}.lock`, 'utf8')).formatVersion).toBe(FORMAT_VERSIONS.lock);
    await s1.close();

    // missing version = an older program's lock; the owner is dead, so it is taken over
    writeFileSync(`${dir}.lock`, JSON.stringify({ pid: 2 ** 22 - 3, bornAt: Date.now() - 86_400_000 }));
    await (await make({ dataDir: dir })).close();

    // a newer program's lock is left alone even when its pid looks dead
    writeFileSync(`${dir}.lock`, JSON.stringify({ formatVersion: 99, pid: 2 ** 22 - 3, bornAt: Date.now() - 86_400_000 }));
    await expect(make({ dataDir: dir })).rejects.toBeInstanceOf(StorageLockedError);
    expect(existsSync(`${dir}.lock`)).toBe(true);
    // a version that is not a whole number is refused the same way
    writeFileSync(`${dir}.lock`, JSON.stringify({ formatVersion: 'x', pid: 2 ** 22 - 3, bornAt: 1 }));
    await expect(make({ dataDir: dir })).rejects.toBeInstanceOf(StorageLockedError);
  });

  it('takes over a lock whose owner is dead, but not while another process is already taking it over', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kb-store-'));
    scratch.push(base);
    const dir = join(base, 'db');
    const deadOwner = JSON.stringify({ pid: 2 ** 22 - 3, bornAt: Date.now() - 86_400_000 });

    writeFileSync(`${dir}.lock`, deadOwner);
    writeFileSync(`${dir}.lock.takeover`, ''); // a competitor holds the takeover guard
    await expect(make({ dataDir: dir })).rejects.toBeInstanceOf(StorageLockedError);
    expect(existsSync(`${dir}.lock`)).toBe(true); // the stale lock was left alone

    rmSync(`${dir}.lock.takeover`);
    const s = await make({ dataDir: dir });
    await s.define(schema);
    expect(existsSync(`${dir}.lock.takeover`)).toBe(false);
  });
});

describe('storage-pglite integer ids', () => {
  const jobs: CollectionSchema[] = [{ name: 'jobs', idKind: 'serial', fields: { ref: { type: 'intid', nullable: true }, note: { type: 'string' } }, indexes: [['ref']] }];

  it('reads bigint as a decimal string, also above the safe integer range', async () => {
    const s = await make({ dataDir: undefined });
    await s.define(jobs);
    const big = '9007199254740993'; // 2^53 + 1: a number or a BigInt would be wrong or not JSON-safe
    await s.transaction(async (tx) => {
      const id = await tx.insert('jobs', { ref: big, note: 'a' });
      expect(id).toBe('1');
      const row = await tx.get('jobs', '1');
      expect(row?.ref).toBe(big);
      expect(typeof row?.id).toBe('string');
      expect(JSON.stringify(row)).toContain(`"ref":"${big}"`);
      expect((await tx.find('jobs', { where: { ref: big } })).length).toBe(1);
    });
  });

  it('keeps a text column of an older table as it is and reports it', async () => {
    const s = await make();
    await s.define([{ name: 'jobs', fields: { ref: { type: 'string', nullable: true }, note: { type: 'string' } } }]);
    await s.transaction((tx) => tx.insert('jobs', { id: '01HOLD', ref: '01HOLD', note: 'x' }));
    // The same collection now declares integer ids: `define` never changes the type of an existing column.
    await s.define(jobs);
    expect(await s.storedType?.('jobs', 'id')).toBe('text');
    expect(await s.storedType?.('jobs', 'ref')).toBe('text');
    expect(await s.storedType?.('jobs', 'note')).toBe('text');
  });

  it('puts the new column type on a new table: bigint id with an identity, bigint reference', async () => {
    const s = await make();
    await s.define(jobs);
    expect(await s.storedType?.('jobs', 'id')).toBe('bigint');
    expect(await s.storedType?.('jobs', 'ref')).toBe('bigint');
    await expect(s.transaction((tx) => tx.insert('jobs', { id: '7', ref: null, note: 'x' }))).rejects.toThrow(/assigns its own id/);
  });

  it('keeps the identity after a restart of a persistent database', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kb-intid-'));
    scratch.push(base);
    const dir = join(base, 'db');
    const a = await make({ dataDir: dir });
    await a.define(jobs);
    await a.transaction(async (tx) => {
      await tx.insert('jobs', { ref: null, note: 'a' });
      await tx.insert('jobs', { ref: null, note: 'b' });
    });
    await a.close();
    const b = await make({ dataDir: dir });
    await b.define(jobs);
    expect(await b.transaction((tx) => tx.insert('jobs', { ref: null, note: 'c' }))).toBe('3');
  });
});
