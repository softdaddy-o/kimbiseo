import type { CollectionSchema, FieldDef, Query, Rec, Storage, StoragePlugin, Tx } from '@kimbiseo/contracts';
import { ConflictError, checkField, isOpObject } from '@kimbiseo/contracts';
import type { PluginContext } from '@kimbiseo/contracts';

export const manifest: StoragePlugin['manifest'] = {
  slot: 'storage',
  apiVersion: '1.0.0',
  capabilities: { durable: false, exclusiveLock: false, readOnly: false },
};

const IDENT = /^_?[A-Za-z][A-Za-z0-9_]*$/;

interface Table {
  kind: 'collection' | 'log';
  keyField: 'id' | 'seq';
  fields: Record<string, FieldDef>;
  unique: string[][];
  rows: Map<string | number, Rec>;
  nextSeq: number;
}

interface Core {
  tables: Map<string, Table>;
  closed: boolean;
  /** Serializes transactions, like a database with one writer. */
  tail: Promise<unknown>;
}

const clone = <T>(v: T): T => structuredClone(v);

const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Rec)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1; // nulls sort last when ascending, like the SQL default
  if (b === null || b === undefined) return -1;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return stable(a) < stable(b) ? -1 : 1;
}

function matches(t: Table, row: Rec, where: Query['where']): boolean {
  for (const [field, cond] of Object.entries(where ?? {})) {
    const def: FieldDef | undefined = field === t.keyField ? { type: t.keyField === 'id' ? 'string' : 'int' } : t.fields[field];
    if (!def) throw new Error(`unknown field ${field}`);
    const v = row[field] ?? null;
    const norm = (x: unknown) => checkField(field, { ...def, nullable: true }, x);
    if (isOpObject(cond)) {
      if ('eq' in cond && !(cond.eq === null ? v === null : v !== null && same(v, norm(cond.eq)))) return false;
      if (cond.in && !cond.in.some((x) => v !== null && same(v, norm(x)))) return false;
      if ('lt' in cond && !(v !== null && cmp(v, norm(cond.lt)) < 0)) return false;
      if ('lte' in cond && !(v !== null && cmp(v, norm(cond.lte)) <= 0)) return false;
      if ('gt' in cond && !(v !== null && cmp(v, norm(cond.gt)) > 0)) return false;
      if ('gte' in cond && !(v !== null && cmp(v, norm(cond.gte)) >= 0)) return false;
      if (cond.isNull !== undefined && (v === null) !== cond.isNull) return false;
    } else if (cond === null) {
      if (v !== null) return false;
    } else if (v === null || !same(v, norm(cond))) return false;
  }
  return true;
}

class MemStorage implements Storage {
  constructor(
    private readonly core: Core,
    private readonly prefix: string,
  ) {}

  private qual(name: string): string {
    return this.prefix ? `${this.prefix}__${name}` : name;
  }

  namespace(name: string): Storage {
    if (!IDENT.test(name)) throw new Error(`invalid namespace: ${name}`);
    return new MemStorage(this.core, this.qual(name));
  }

  async define(schema: CollectionSchema[]): Promise<void> {
    for (const s of schema) {
      if (!IDENT.test(s.name)) throw new Error(`invalid identifier: ${s.name}`);
      for (const f of Object.keys(s.fields)) if (!IDENT.test(f)) throw new Error(`invalid identifier: ${f}`);
      const full = this.qual(s.name);
      const kind = s.kind ?? 'collection';
      const existing = this.core.tables.get(full);
      if (existing) {
        // A column added to a collection that already has rows reads as null in those rows, like an added database column.
        for (const [name, def] of Object.entries(s.fields)) {
          if (name in existing.fields || !def.nullable) continue;
          for (const row of existing.rows.values()) if (!(name in row)) row[name] = null;
        }
        existing.fields = { ...existing.fields, ...s.fields };
        for (const u of s.unique ?? []) if (!existing.unique.some((x) => same(x, u))) existing.unique.push(u);
      } else {
        this.core.tables.set(full, {
          kind,
          keyField: kind === 'log' ? 'seq' : 'id',
          fields: { ...s.fields },
          unique: [...(s.unique ?? [])],
          rows: new Map(),
          nextSeq: 1,
        });
      }
    }
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (this.core.closed) throw new Error('storage is closed');
    const run = async (): Promise<T> => {
      const snapshot = new Map([...this.core.tables].map(([k, t]) => [k, { ...t, rows: new Map([...t.rows].map(([id, r]) => [id, clone(r)])), unique: [...t.unique] }]));
      try {
        return await fn(this.txFor());
      } catch (e) {
        this.core.tables = snapshot;
        throw e;
      }
    };
    const result = this.core.tail.then(run, run);
    this.core.tail = result.catch(() => undefined);
    return result;
  }

  private table(name: string): Table {
    const t = this.core.tables.get(this.qual(name));
    if (!t) throw new Error(`unknown collection ${this.qual(name)}`);
    return t;
  }

  private txFor(): Tx {
    const self = this;
    const checkUnique = (t: Table, c: string, rec: Rec, selfKey: string | number | null) => {
      for (const cols of t.unique) {
        const vals = cols.map((k) => rec[k] ?? null);
        if (vals.some((v) => v === null)) continue;
        for (const [key, other] of t.rows) {
          if (key === selfKey) continue;
          if (cols.every((k, i) => same(other[k] ?? null, vals[i]))) throw new ConflictError(`unique violation on ${c}`);
        }
      }
    };
    return {
      async get(c, id) {
        const t = self.table(c);
        if (t.kind !== 'collection') throw new Error(`${c} is a log`);
        const r = t.rows.get(id);
        return r ? clone(r) : null;
      },
      async find(c, q: Query = {}) {
        const t = self.table(c);
        let rows = [...t.rows.values()].filter((r) => matches(t, r, q.where));
        if (q.orderBy?.length) {
          for (const o of q.orderBy) if (o.field !== t.keyField && !t.fields[o.field]) throw new Error(`unknown field ${o.field}`);
          const order = q.orderBy;
          rows = rows.sort((a, b) => {
            for (const o of order) {
              const d = cmp(a[o.field], b[o.field]);
              if (d !== 0) return o.dir === 'desc' ? -d : d;
            }
            return 0;
          });
        } else if (t.kind === 'log') rows = rows.sort((a, b) => (a.seq as number) - (b.seq as number));
        if (q.limit !== undefined) rows = rows.slice(0, Math.max(0, Math.floor(q.limit)));
        return rows.map(clone);
      },
      async insert(c, rec) {
        const t = self.table(c);
        if (t.kind !== 'collection') throw new Error(`${c} is a log; use append`);
        const { id, ...rest } = rec;
        if (typeof id !== 'string' || !id) throw new Error('insert requires a string id');
        for (const k of Object.keys(rest)) if (!(k in t.fields)) throw new Error(`unknown field ${k} on ${c}`);
        const row: Rec = { id };
        for (const [n, f] of Object.entries(t.fields)) row[n] = clone(checkField(n, f, rest[n]));
        if (t.rows.has(id)) throw new ConflictError(`unique violation on ${c}`);
        checkUnique(t, c, row, null);
        t.rows.set(id, row);
      },
      async update(c, id, patch, expect) {
        const t = self.table(c);
        if (t.kind !== 'collection') throw new Error(`${c} is a log and cannot be updated`);
        const next: Rec = {};
        for (const [k, v] of Object.entries(patch)) {
          const f = t.fields[k];
          if (!f) throw new Error(`unknown field ${k} on ${c}`);
          next[k] = clone(checkField(k, f, v));
        }
        const exp: Rec = {};
        for (const [k, v] of Object.entries(expect ?? {})) {
          const f = t.fields[k];
          if (!f) throw new Error(`unknown field ${k} on ${c}`);
          exp[k] = checkField(k, { ...f, nullable: true }, v);
        }
        const row = t.rows.get(id);
        if (!row) return false;
        if (Object.keys(next).length === 0) return true;
        for (const [k, v] of Object.entries(exp)) if (!same(row[k] ?? null, v)) return false;
        const merged = { ...row, ...next };
        checkUnique(t, c, merged, id);
        t.rows.set(id, merged);
        return true;
      },
      async append(log, entry) {
        const t = self.table(log);
        if (t.kind !== 'log') throw new Error(`${log} is not a log`);
        for (const k of Object.keys(entry)) if (!(k in t.fields)) throw new Error(`unknown field ${k} on ${log}`);
        const row: Rec = {};
        for (const [n, f] of Object.entries(t.fields)) row[n] = clone(checkField(n, f, entry[n]));
        const seq = t.nextSeq++;
        row.seq = seq;
        checkUnique(t, log, row, null);
        t.rows.set(seq, row);
        return seq;
      },
      async read(log, afterSeq, limit) {
        const t = self.table(log);
        if (t.kind !== 'log') throw new Error(`${log} is not a log`);
        return [...t.rows.values()]
          .filter((r) => (r.seq as number) > afterSeq)
          .sort((a, b) => (a.seq as number) - (b.seq as number))
          .slice(0, Math.max(0, Math.floor(limit)))
          .map(clone);
      },
      async trim(log, uptoSeq) {
        const t = self.table(log);
        if (t.kind !== 'log') throw new Error(`${log} is not a log`);
        let n = 0;
        for (const seq of [...t.rows.keys()]) {
          if ((seq as number) <= uptoSeq) {
            t.rows.delete(seq);
            n++;
          }
        }
        return n;
      },
    };
  }

  async close(): Promise<void> {
    if (this.prefix) return;
    this.core.closed = true;
  }
}

export function create(_ctx: PluginContext): Promise<Storage> {
  return Promise.resolve(new MemStorage({ tables: new Map(), closed: false, tail: Promise.resolve() }, ''));
}
