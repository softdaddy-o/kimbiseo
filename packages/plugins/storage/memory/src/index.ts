import type { CollectionSchema, FieldDef, Query, Rec, Storage, StoragePlugin, Tx } from '@kimbiseo/contracts';
import { ConflictError, checkField, compareIntId, isIntId, isOpObject } from '@kimbiseo/contracts';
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
  idKind: 'string' | 'serial';
  /** The next id of a `serial` collection. Never reused, also after a rolled-back insert. */
  nextId: number;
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

function keyDef(t: Table, field: string): FieldDef | undefined {
  if (field === t.keyField) return { type: t.keyField === 'seq' ? 'int' : t.idKind === 'serial' ? 'intid' : 'string' };
  return t.fields[field];
}

/** Compares two values of a field; an `intid` compares by number, like the bigint column of a database. */
function cmpField(def: FieldDef | undefined, a: unknown, b: unknown): number {
  if (def?.type === 'intid' && typeof a === 'string' && typeof b === 'string') return compareIntId(a, b);
  return cmp(a, b);
}

function matches(t: Table, row: Rec, where: Query['where']): boolean {
  for (const [field, cond] of Object.entries(where ?? {})) {
    const def = keyDef(t, field);
    if (!def) throw new Error(`unknown field ${field}`);
    const v = row[field] ?? null;
    // On an intid field a value that is not a decimal string matches nothing.
    const bad = (x: unknown): boolean => def.type === 'intid' && !isIntId(x);
    const norm = (x: unknown) => checkField(field, { ...def, nullable: true }, x);
    if (isOpObject(cond)) {
      if ('eq' in cond && !(cond.eq === null ? v === null : v !== null && !bad(cond.eq) && same(v, norm(cond.eq)))) return false;
      if (cond.in && !cond.in.some((x) => v !== null && !bad(x) && same(v, norm(x)))) return false;
      if ('lt' in cond && !(v !== null && !bad(cond.lt) && cmpField(def, v, norm(cond.lt)) < 0)) return false;
      if ('lte' in cond && !(v !== null && !bad(cond.lte) && cmpField(def, v, norm(cond.lte)) <= 0)) return false;
      if ('gt' in cond && !(v !== null && !bad(cond.gt) && cmpField(def, v, norm(cond.gt)) > 0)) return false;
      if ('gte' in cond && !(v !== null && !bad(cond.gte) && cmpField(def, v, norm(cond.gte)) >= 0)) return false;
      if (cond.isNull !== undefined && (v === null) !== cond.isNull) return false;
    } else if (cond === null) {
      if (v !== null) return false;
    } else if (v === null || bad(cond) || !same(v, norm(cond))) return false;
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
      const idKind = s.idKind ?? 'string';
      if (idKind === 'serial' && kind === 'log') throw new Error(`${s.name}: a log has no serial id`);
      const existing = this.core.tables.get(full);
      if (existing) {
        // A column added to a collection that already has rows reads as null in those rows (nullable or not), like an added database column.
        for (const name of Object.keys(s.fields)) {
          if (name in existing.fields) continue;
          for (const row of existing.rows.values()) if (!(name in row)) row[name] = null;
        }
        existing.fields = { ...existing.fields, ...s.fields };
        for (const u of s.unique ?? []) if (!existing.unique.some((x) => same(x, u))) existing.unique.push(u);
      } else {
        this.core.tables.set(full, {
          kind,
          keyField: kind === 'log' ? 'seq' : 'id',
          idKind,
          nextId: 1,
          fields: { ...s.fields },
          unique: [...(s.unique ?? [])],
          rows: new Map(),
          nextSeq: 1,
        });
      }
    }
  }

  async storedType(collection: string, field: string): Promise<string | null> {
    const t = this.core.tables.get(this.qual(collection));
    if (!t) return null;
    const def = keyDef(t, field);
    if (!def) return null;
    return { string: 'text', timestamp: 'text', int: 'integer', bool: 'boolean', json: 'jsonb', intid: 'bigint' }[def.type];
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (this.core.closed) throw new Error('storage is closed');
    const run = async (): Promise<T> => {
      const snapshot = new Map([...this.core.tables].map(([k, t]) => [k, { ...t, rows: new Map([...t.rows].map(([id, r]) => [id, clone(r)])), unique: [...t.unique] }]));
      try {
        return await fn(this.txFor());
      } catch (e) {
        // A number handed out inside the failed transaction is skipped forever, like a database identity.
        const used = new Map([...this.core.tables].map(([k, t]) => [k, t.nextId]));
        this.core.tables = snapshot;
        for (const [k, n] of used) {
          const t = snapshot.get(k);
          if (t && n > t.nextId) t.nextId = n;
        }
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
        if (t.idKind === 'serial' && !isIntId(id)) return null;
        const r = t.rows.get(id);
        return r ? clone(r) : null;
      },
      async find(c, q: Query = {}) {
        const t = self.table(c);
        let rows = [...t.rows.values()].filter((r) => matches(t, r, q.where));
        if (q.orderBy?.length) {
          for (const o of q.orderBy) if (!keyDef(t, o.field)) throw new Error(`unknown field ${o.field}`);
          const order = q.orderBy;
          rows = rows.sort((a, b) => {
            for (const o of order) {
              const d = cmpField(keyDef(t, o.field), a[o.field], b[o.field]);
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
        const { id: given, ...rest } = rec;
        const serial = t.idKind === 'serial';
        if (serial ? given !== undefined : typeof given !== 'string' || !given) throw new Error(serial ? `${c} assigns its own id; do not supply one` : 'insert requires a string id');
        for (const k of Object.keys(rest)) if (!(k in t.fields)) throw new Error(`unknown field ${k} on ${c}`);
        const checked: Rec = {};
        for (const [n, f] of Object.entries(t.fields)) checked[n] = clone(checkField(n, f, rest[n]));
        const id = serial ? String(t.nextId) : (given as string);
        const row: Rec = { id, ...checked };
        if (t.rows.has(id)) throw new ConflictError(`unique violation on ${c}`);
        checkUnique(t, c, row, null);
        // The number is spent even when the transaction later rolls back.
        if (serial) t.nextId++;
        t.rows.set(id, row);
        return serial ? id : undefined;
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
          if (f.type === 'intid' && v !== null && !isIntId(v)) return false;
          exp[k] = checkField(k, { ...f, nullable: true }, v);
        }
        if (t.idKind === 'serial' && !isIntId(id)) return false;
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
