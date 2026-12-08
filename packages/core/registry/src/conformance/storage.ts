import assert from 'node:assert/strict';
import type { CollectionSchema, Storage } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

export type MakeStorage = () => Promise<Storage>;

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
    indexes: [['state'], ['n']],
    unique: [['n']],
  },
  { name: 'journal', kind: 'log', fields: { text: { type: 'string' } } },
];

const thing = (id: string, n: number, over: Record<string, unknown> = {}) => ({ id, state: 'a', n, flag: true, at: null, data: {}, ...over });

async function rejects(p: Promise<unknown>, test: (e: Error) => boolean, what: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    assert.ok(test(e as Error), `${what}: unexpected error ${(e as Error).name}: ${(e as Error).message}`);
    return;
  }
  assert.fail(`${what}: expected a rejection`);
}

/** Runs `body` with a fresh storage and closes it afterwards. */
async function withStorage(make: MakeStorage, body: (s: Storage) => Promise<void>): Promise<void> {
  const s = await make();
  try {
    await body(s);
  } finally {
    await s.close();
  }
}

/** Behaviour every writable Storage implementation must share. */
export const storageCases: ConformanceCase<MakeStorage>[] = [
  {
    name: 'inserts, reads and updates conditionally',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define(schema);
        await s.transaction(async (tx) => {
          await tx.insert('things', thing('x1', 1, { data: { k: [1, 2] } }));
          await tx.insert('things', thing('x2', 2, { state: 'b', flag: false, at: '2030-01-01T00:00:00.000Z' }));
        });
        await s.transaction(async (tx) => {
          assert.deepEqual(await tx.get('things', 'x1'), { id: 'x1', state: 'a', n: 1, flag: true, at: null, data: { k: [1, 2] } });
          assert.equal(await tx.get('things', 'missing'), null);
          assert.equal(await tx.update('things', 'x1', { state: 'b' }, { state: 'a' }), true);
          assert.equal(await tx.update('things', 'x1', { state: 'a' }, { state: 'a' }), false);
          assert.equal(await tx.update('things', 'missing', { state: 'a' }), false);
          assert.equal((await tx.get('things', 'x1'))?.state, 'b');
        });
      }),
  },
  {
    name: 'finds with operators, order and limit',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define(schema);
        await s.transaction(async (tx) => {
          await tx.insert('things', thing('x1', 1));
          await tx.insert('things', thing('x2', 2, { state: 'b', at: '2030-01-01T00:00:00.000Z' }));
          await tx.insert('things', thing('x3', 3, { state: 'b' }));
        });
        await s.transaction(async (tx) => {
          const ids = async (q: Parameters<typeof tx.find>[1]) => (await tx.find('things', q)).map((r) => r.id);
          assert.deepEqual(await ids({ where: { state: 'b' }, orderBy: [{ field: 'n', dir: 'desc' }] }), ['x3', 'x2']);
          assert.deepEqual(await ids({ where: { state: { in: ['a', 'b'] } }, orderBy: [{ field: 'n' }], limit: 2 }), ['x1', 'x2']);
          assert.deepEqual(await ids({ where: { n: { gt: 1, lte: 2 } } }), ['x2']);
          assert.deepEqual(await ids({ where: { n: { lt: 2 } } }), ['x1']);
          assert.deepEqual(await ids({ where: { n: { gte: 3 } } }), ['x3']);
          assert.deepEqual(await ids({ where: { state: 'b', at: { isNull: false } } }), ['x2']);
          assert.deepEqual(await ids({ where: { state: 'b', at: { isNull: true } } }), ['x3']);
          assert.deepEqual(await ids({ where: { state: { in: [] } } }), []);
          assert.deepEqual(await ids({ where: { id: 'x1' } }), ['x1']);
        });
      }),
  },
  {
    name: 'refuses duplicate keys and unique values with ConflictError',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define(schema);
        await s.transaction((tx) => tx.insert('things', thing('a', 1)));
        const conflict = (e: Error) => e.name === 'ConflictError';
        await rejects(s.transaction((tx) => tx.insert('things', thing('a', 2))), conflict, 'same id');
        await rejects(s.transaction((tx) => tx.insert('things', thing('b', 1))), conflict, 'same unique value');
      }),
  },
  {
    name: 'refuses bad values, missing fields and unknown fields',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define(schema);
        await rejects(s.transaction((tx) => tx.insert('things', thing('c', 3, { state: 'zzz' }))), (e) => /not one of/.test(e.message), 'enum');
        await rejects(s.transaction((tx) => tx.insert('things', thing('c', 3, { n: 1.5 }))), (e) => /integer/.test(e.message), 'int');
        await rejects(s.transaction((tx) => tx.insert('things', thing('c', 3, { at: 'yesterday' }))), (e) => /timestamp/.test(e.message), 'timestamp');
        await rejects(s.transaction((tx) => tx.insert('things', { id: 'c', state: 'a' })), (e) => /required/.test(e.message), 'missing field');
        await rejects(s.transaction((tx) => tx.insert('things', thing('c', 3, { nope: 1 }))), (e) => /unknown field/.test(e.message), 'unknown field');
        await rejects(s.transaction((tx) => tx.get('nowhere', 'x')), () => true, 'unknown collection');
      }),
  },
  {
    name: 'rolls back a failed transaction and returns the value of a good one',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define(schema);
        await rejects(
          s.transaction(async (tx) => {
            await tx.insert('things', thing('r1', 10));
            throw new Error('boom');
          }),
          (e) => e.message === 'boom',
          'rollback',
        );
        assert.equal(await s.transaction((tx) => tx.get('things', 'r1')), null);
        assert.equal(await s.transaction(async () => 42), 42);
      }),
  },
  {
    name: 'a field added to a collection that has rows reads as null in the old rows, whether the field is nullable or not',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define([{ name: 'old', fields: { a: { type: 'int' } } }]);
        await s.transaction((tx) => tx.insert('old', { id: 'x', a: 1 }));
        await s.define([{ name: 'old', fields: { a: { type: 'int' }, b: { type: 'timestamp', nullable: true }, c: { type: 'string' } } }]);
        const row = await s.transaction((tx) => tx.get('old', 'x'));
        assert.equal(row?.b, null);
        assert.equal(row?.c, null);
        const found = await s.transaction((tx) => tx.find('old', { where: { b: null } }));
        assert.equal(found.length, 1);
      }),
  },
  {
    name: 'appends, reads and trims logs with increasing seq',
    run: (make) =>
      withStorage(make, async (s) => {
        await s.define(schema);
        const seqs = await s.transaction(async (tx) => [await tx.append('journal', { text: 'a' }), await tx.append('journal', { text: 'b' }), await tx.append('journal', { text: 'c' })]);
        assert.ok(seqs[0]! < seqs[1]! && seqs[1]! < seqs[2]!);
        assert.deepEqual((await s.transaction((tx) => tx.read('journal', seqs[0]!, 10))).map((r) => r.text), ['b', 'c']);
        assert.deepEqual((await s.transaction((tx) => tx.read('journal', 0, 2))).map((r) => r.text), ['a', 'b']);
        assert.equal(await s.transaction((tx) => tx.trim('journal', seqs[1]!)), 2);
        assert.deepEqual((await s.transaction((tx) => tx.read('journal', 0, 10))).map((r) => r.text), ['c']);
        await rejects(s.transaction((tx) => tx.insert('journal', { id: 'x', text: 't' })), () => true, 'insert into a log');
      }),
  },
  {
    name: 'keeps namespaces apart',
    run: (make) =>
      withStorage(make, async (s) => {
        const a = s.namespace('alpha');
        const b = s.namespace('beta');
        const rows = [{ name: 'rows', fields: { v: { type: 'int' as const } } }];
        await a.define(rows);
        await b.define(rows);
        await a.transaction((tx) => tx.insert('rows', { id: '1', v: 1 }));
        assert.equal(await b.transaction((tx) => tx.get('rows', '1')), null);
        assert.deepEqual(await a.transaction((tx) => tx.get('rows', '1')), { id: '1', v: 1 });
        await rejects(a.transaction((tx) => tx.get('journal', '1')), () => true, 'collection of another namespace');
      }),
  },
  {
    name: 'refuses use after close',
    async run(make) {
      const s = await make();
      await s.define(schema);
      await s.close();
      await rejects(s.transaction(async () => 1), () => true, 'transaction after close');
    },
  },
];

/** Behaviour of a read-only Storage: every write is refused, whatever the namespace. */
export const readOnlyStorageCases: ConformanceCase<MakeStorage>[] = [
  {
    name: 'refuses every write and definition',
    run: (make) =>
      withStorage(make, async (s) => {
        const refused = (e: Error) => e.name === 'ReadOnlyStorageError';
        await rejects(s.define(schema), refused, 'define');
        await rejects(s.namespace('n').define(schema), refused, 'define in a namespace');
        await rejects(s.transaction((tx) => tx.insert('things', thing('a', 1))), refused, 'insert');
        await rejects(s.transaction((tx) => tx.update('things', 'a', { n: 2 })), refused, 'update');
        await rejects(s.transaction((tx) => tx.append('journal', { text: 'x' })), refused, 'append');
        await rejects(s.transaction((tx) => tx.trim('journal', 5)), refused, 'trim');
        await rejects(s.namespace('n').transaction((tx) => tx.insert('things', thing('a', 1))), refused, 'insert in a namespace');
      }),
  },
];
