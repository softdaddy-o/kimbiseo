import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureSchema, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Storage } from '@kimbiseo/contracts';
import { create } from '@kimbiseo/storage-pglite';

const open: Storage[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const boot = async (dir: string) => {
  const s = await create({ id: 'e', options: { dataDir: join(dir, 'db') }, clock: systemClock, logger: nullLogger });
  open.push(s);
  return s;
};

describe('define: a table made with an older value list takes the new one', () => {
  it('keeps old rows, accepts the added value and still refuses a value outside the list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.define([{ name: 't', fields: { mode: { type: 'string', enum: ['exclusive', 'shared'] }, why: { type: 'string', nullable: true, enum: ['a', 'b'] } } }]);
    await v1.transaction((tx) => tx.insert('t', { id: 'old', mode: 'shared', why: 'a' }));
    await v1.close();
    open.pop();

    const v2 = await boot(dir);
    const schema = [{ name: 't', fields: { mode: { type: 'string' as const, enum: ['exclusive', 'read', 'write'] }, why: { type: 'string' as const, nullable: true, enum: ['a', 'b', 'c'] } } }];
    await v2.define(schema);
    await v2.transaction((tx) => tx.insert('t', { id: 'new', mode: 'read', why: 'c' }));
    expect((await v2.transaction((tx) => tx.get('t', 'old')))?.mode).toBe('shared');
    await expect(v2.transaction((tx) => tx.insert('t', { id: 'bad', mode: 'nope', why: null }))).rejects.toThrow();
    // defining again with the same list changes nothing
    await v2.define(schema);
    expect((await v2.transaction((tx) => tx.find('t', {}))).length).toBe(2);
  });
});

// The general mechanism for every module: `define` brings the check of each enum column to the current list (NOT VALID while a row
// still holds an old value); the module's migration rewrites the old values; the next `define` validates the check.
describe('define: the enum check flow for any module (ledger, resources, ...)', () => {
  const checks = async (dir: string) => {
    const db = await PGlite.create(join(dir, 'db'));
    try {
      return (await db.query<{ t: string; valid: boolean; def: string }>(`SELECT conrelid::regclass::text AS t, convalidated AS valid, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid::regclass::text <> '-' AND conrelid::regclass::text NOT LIKE '%_schema%' AND (pg_get_constraintdef(oid) LIKE '%IN%' OR pg_get_constraintdef(oid) LIKE '%ANY%') ORDER BY conrelid::regclass::text, conname`)).rows;
    } finally {
      await db.close();
    }
  };
  const ledgerV1 = [{ name: 'threads', fields: { kind: { type: 'string' as const, enum: ['note', 'question'] }, label: { type: 'string' as const, nullable: true } } }];
  const ledgerV2 = [{ name: 'threads', fields: { kind: { type: 'string' as const, enum: ['note', 'question', 'import'] }, label: { type: 'string' as const, nullable: true } } }];

  it('adds a value to an existing database: new rows accepted, check stays valid, no row touched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.namespace('ledger').define(ledgerV1);
    await v1.namespace('ledger').transaction((tx) => tx.insert('threads', { id: 'a', kind: 'note', label: null }));
    await v1.close();
    open.pop();
    const v2 = await boot(dir);
    const ledger = v2.namespace('ledger');
    await ledger.define(ledgerV2);
    await ledger.transaction((tx) => tx.insert('threads', { id: 'b', kind: 'import', label: null }));
    await expect(ledger.transaction((tx) => tx.insert('threads', { id: 'c', kind: 'other', label: null }))).rejects.toThrow();
    await v2.close();
    open.pop();
    expect((await checks(dir)).every((c) => c.valid)).toBe(true);
  });

  it('removes a value: the check is NOT VALID while an old row exists and valid after the migration rewrote it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.namespace('resources').define(ledgerV2);
    await v1.namespace('resources').transaction((tx) => tx.insert('threads', { id: 'old', kind: 'import', label: null }));
    await v1.close();
    open.pop();

    const v2 = await boot(dir);
    const ns = v2.namespace('resources');
    await ns.define(ledgerV1);
    // a row that still holds the removed value is readable; the check is not validated yet
    expect((await ns.transaction((tx) => tx.get('threads', 'old')))?.kind).toBe('import');
    await ns.transaction((tx) => tx.insert('threads', { id: 'fresh', kind: 'note', label: null }));
    await expect(ns.transaction((tx) => tx.insert('threads', { id: 'bad', kind: 'import', label: null }))).rejects.toThrow();
    await v2.close();
    open.pop();
    expect((await checks(dir)).map((c) => c.valid)).toEqual([false]);

    const v3 = await boot(dir);
    const ns3 = v3.namespace('resources');
    await ns3.define(ledgerV1); // still an old row: the validation fails quietly
    await ns3.transaction((tx) => tx.update('threads', 'old', { kind: 'note' })); // the module's migration
    await ns3.define(ledgerV1); // the define after the migration validates
    await v3.close();
    open.pop();
    expect((await checks(dir)).map((c) => c.valid)).toEqual([true]);
  });

  it('several modules, several enum columns, long and similar table names: each check is its own and unchanged lists are not touched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const long = 'a_long_collection_name_for_enum_check_names';
    const schema = (extra: string[]) => [
      { name: long, fields: { alpha_state: { type: 'string' as const, enum: ['x', 'y', ...extra] }, alpha_stage: { type: 'string' as const, enum: ['p', 'q'] } } },
      { name: `${long}_2`, fields: { alpha_state: { type: 'string' as const, enum: ['x', 'y'] }, alpha_stage: { type: 'string' as const, enum: ['p', 'q'] } } },
    ];
    const v1 = await boot(dir);
    for (const m of ['ledger', 'sessions']) await v1.namespace(m).define(schema([]));
    await v1.close();
    open.pop();
    const before = await checks(dir);
    const v2 = await boot(dir);
    await v2.namespace('ledger').define(schema(['z']));
    await v2.namespace('sessions').define(schema([]));
    await v2.close();
    open.pop();
    const after = await checks(dir);
    expect(after).toHaveLength(before.length);
    expect(after.filter((c) => c.def.includes("'z'"))).toHaveLength(1);
    expect(after.every((c) => c.valid)).toBe(true);
  });

  it('a removed value that no migration rewrites stays visible: pendingChecks names table, column and rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.namespace('ledger').define(ledgerV2);
    await v1.namespace('ledger').transaction(async (tx) => {
      await tx.insert('threads', { id: 'a', kind: 'import', label: null });
      await tx.insert('threads', { id: 'b', kind: 'import', label: null });
    });
    await v1.close();
    open.pop();

    const v2 = await boot(dir);
    const ns = v2.namespace('ledger');
    await ns.define(ledgerV1);
    expect(await ns.pendingChecks?.()).toEqual([{ collection: 'threads', field: 'kind', rows: 2 }]);
    // another namespace does not see it
    expect(await v2.namespace('other').pendingChecks?.()).toEqual([]);
    await ns.transaction((tx) => tx.update('threads', 'a', { kind: 'note' }));
    await ns.transaction((tx) => tx.update('threads', 'b', { kind: 'note' }));
    // no second define needed: revalidate validates what the migration cleared
    await ns.revalidate?.();
    expect(await ns.pendingChecks?.()).toEqual([]);
    await v2.close();
    open.pop();
    expect((await checks(dir)).map((c) => c.valid)).toEqual([true]);
  });

  it('ensureSchema validates the pending check after the migrations, so a module defines once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.namespace('ledger').define(ledgerV2);
    await v1.namespace('ledger').transaction((tx) => tx.insert('threads', { id: 'old', kind: 'import', label: null }));
    await v1.close();
    open.pop();

    const v2 = await boot(dir);
    const ns = v2.namespace('ledger');
    await ns.define(ledgerV1);
    await ensureSchema({
      storage: ns,
      namespace: 'ledger',
      current: 2,
      appVersion: 'test',
      now: () => new Date(),
      migrations: [
        { from: 0, to: 1, name: 'adopt', run: async () => undefined },
        { from: 1, to: 2, name: 'rewrite', run: async (tx) => void (await tx.update('threads', 'old', { kind: 'note' })) },
      ],
    });
    expect(await ns.pendingChecks?.()).toEqual([]);
    await v2.close();
    open.pop();
    expect((await checks(dir)).map((c) => c.valid)).toEqual([true]);
  });

  it('a column that lost its enum loses the old check: a value outside the old list can be written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.namespace('ledger').define(ledgerV1);
    await v1.close();
    open.pop();

    const v2 = await boot(dir);
    const ns = v2.namespace('ledger');
    await ns.define([{ name: 'threads', fields: { kind: { type: 'string' as const }, label: { type: 'string' as const, nullable: true } } }]);
    await ns.transaction((tx) => tx.insert('threads', { id: 'free', kind: 'anything', label: null }));
    expect(await ns.pendingChecks?.()).toEqual([]);
    await v2.close();
    open.pop();
    expect(await checks(dir)).toEqual([]);
  });

  it('two defines of the same table at the same time both succeed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-enum-'));
    scratch.push(dir);
    const v1 = await boot(dir);
    await v1.namespace('ledger').define(ledgerV2);
    await v1.close();
    open.pop();
    const v2 = await boot(dir);
    const ns = v2.namespace('ledger');
    await Promise.all([ns.define(ledgerV1), ns.define(ledgerV1)]);
    await ns.transaction((tx) => tx.insert('threads', { id: 'x', kind: 'note', label: null }));
    await expect(ns.transaction((tx) => tx.insert('threads', { id: 'bad', kind: 'import', label: null }))).rejects.toThrow();
  });
});
