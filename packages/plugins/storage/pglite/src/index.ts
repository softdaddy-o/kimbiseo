import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type {
  CollectionSchema,
  FieldDef,
  PluginContext,
  Query,
  Rec,
  Storage,
  StoragePlugin,
  Tx,
} from '@kimbiseo/contracts';
import { ConflictError, FORMAT_VERSIONS, StorageLockedError, checkField, checkVersion, isOpObject, processState, selfBornAt } from '@kimbiseo/contracts';
import type { BackupableStorage, EngineInfo } from '@kimbiseo/contracts';

export const manifest: StoragePlugin['manifest'] = {
  slot: 'storage',
  apiVersion: '1.0.0',
  capabilities: { durable: true, exclusiveLock: true, readOnly: false },
};

const IDENT = /^_?[A-Za-z][A-Za-z0-9_]*$/;

interface Table {
  sql: string;
  kind: 'collection' | 'log';
  keyField: 'id' | 'seq';
  fields: Record<string, FieldDef>;
  indexed: Set<string>;
}

interface Core {
  db: PGlite;
  tables: Map<string, Table>;
  strictIndexes: boolean;
  release: () => void;
  closed: boolean;
}

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`invalid identifier: ${name}`);
  return `"${name}"`;
}

function colType(f: FieldDef): string {
  switch (f.type) {
    case 'string':
    case 'timestamp':
      return 'text';
    case 'int':
      return 'integer';
    case 'bool':
      return 'boolean';
    case 'json':
      return 'jsonb';
  }
}

function toDb(field: string, f: FieldDef, v: unknown): unknown {
  const checked = checkField(field, f, v);
  return f.type === 'json' && checked !== null ? JSON.stringify(checked) : checked;
}

function placeholder(f: FieldDef, n: number): string {
  return f.type === 'json' ? `$${n}::jsonb` : `$${n}`;
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

function buildWhere(t: Table, where: Query['where'], params: unknown[], strict: boolean, hasLimit: boolean): string {
  const entries = Object.entries(where ?? {});
  if (strict) {
    if (entries.length === 0 && !hasLimit) throw new Error('unindexed find: add a where clause or a limit');
    if (entries.length > 0 && !entries.some(([k]) => k === t.keyField || t.indexed.has(k))) {
      throw new Error(`unindexed find on ${t.sql}: none of ${entries.map(([k]) => k).join(',')} is indexed`);
    }
  }
  const parts: string[] = [];
  for (const [field, cond] of entries) {
    const def: FieldDef = field === t.keyField ? { type: t.keyField === 'id' ? 'string' : 'int' } : (t.fields[field] as FieldDef);
    if (!def) throw new Error(`unknown field ${field}`);
    const col = ident(field);
    const add = (op: string, v: unknown) => {
      params.push(toDbCond(field, def, v));
      parts.push(`${col} ${op} ${placeholder(def, params.length)}`);
    };
    if (isOpObject(cond)) {
      if ('eq' in cond) (cond.eq === null ? parts.push(`${col} IS NULL`) : add('=', cond.eq));
      if (cond.in) {
        if (cond.in.length === 0) parts.push('FALSE');
        else {
          const ph = cond.in.map((v) => {
            params.push(toDbCond(field, def, v));
            return placeholder(def, params.length);
          });
          parts.push(`${col} IN (${ph.join(',')})`);
        }
      }
      if ('lt' in cond) add('<', cond.lt);
      if ('lte' in cond) add('<=', cond.lte);
      if ('gt' in cond) add('>', cond.gt);
      if ('gte' in cond) add('>=', cond.gte);
      if (cond.isNull !== undefined) parts.push(`${col} IS ${cond.isNull ? '' : 'NOT '}NULL`);
    } else if (cond === null) parts.push(`${col} IS NULL`);
    else add('=', cond);
  }
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
}

function toDbCond(field: string, def: FieldDef, v: unknown): unknown {
  return toDb(field, { ...def, nullable: true }, v);
}

class PgStorage implements BackupableStorage {
  constructor(
    private readonly core: Core,
    private readonly prefix: string,
  ) {}

  private qual(name: string): string {
    return this.prefix ? `${this.prefix}__${name}` : name;
  }

  private table(name: string): Table {
    const t = this.core.tables.get(this.qual(name));
    if (!t) throw new Error(`unknown collection ${this.qual(name)}`);
    return t;
  }

  namespace(name: string): Storage {
    if (!IDENT.test(name)) throw new Error(`invalid namespace: ${name}`);
    return new PgStorage(this.core, this.qual(name));
  }

  async define(schema: CollectionSchema[]): Promise<void> {
    const { db, tables } = this.core;
    for (const s of schema) {
      const full = this.qual(s.name);
      const tbl = ident(full);
      const kind = s.kind ?? 'collection';
      const keyField = kind === 'log' ? 'seq' : 'id';
      const cols = Object.entries(s.fields).map(([name, f]) => {
        let ddl = `${ident(name)} ${colType(f)}${f.nullable ? '' : ' NOT NULL'}`;
        if (f.enum) ddl += ` CHECK (${ident(name)} IS NULL OR ${ident(name)} IN (${f.enum.map((v) => `'${v.replace(/'/g, "''")}'`).join(',')}))`;
        return ddl;
      });
      const key = kind === 'log' ? '"seq" serial PRIMARY KEY' : '"id" text PRIMARY KEY';
      await db.exec(`CREATE TABLE IF NOT EXISTS ${tbl} (${[key, ...cols].join(', ')})`);
      for (const [name, f] of Object.entries(s.fields)) {
        await db.exec(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${ident(name)} ${colType(f)}`);
      }
      const indexed = new Set<string>();
      const mk = async (cols2: string[], unique: boolean) => {
        const hash = createHash('sha1').update(`${full}:${cols2.join(',')}:${unique}`).digest('hex').slice(0, 16);
        await db.exec(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${ident('ix_' + hash)} ON ${tbl} (${cols2.map(ident).join(',')})`);
        if (cols2[0]) indexed.add(cols2[0]);
      };
      for (const c of s.indexes ?? []) await mk(c, false);
      for (const c of s.unique ?? []) await mk(c, true);
      tables.set(full, { sql: tbl, kind, keyField, fields: s.fields, indexed });
    }
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (this.core.closed) throw new Error('storage is closed');
    return this.core.db.transaction(async (t) => fn(this.txFor(t as unknown as Q)));
  }

  private txFor(q: Q): Tx {
    const self = this;
    const rowOut = (t: Table, row: Rec): Rec => row;
    return {
      async get(c, id) {
        const t = self.table(c);
        if (t.kind !== 'collection') throw new Error(`${c} is a log`);
        const r = await q.query(`SELECT * FROM ${t.sql} WHERE "id" = $1`, [id]);
        return r.rows.length ? rowOut(t, r.rows[0] as Rec) : null;
      },
      async find(c, query = {}) {
        const t = self.table(c);
        const params: unknown[] = [];
        let sql = `SELECT * FROM ${t.sql}${buildWhere(t, query.where, params, self.core.strictIndexes, query.limit !== undefined)}`;
        if (query.orderBy?.length) {
          sql += ` ORDER BY ${query.orderBy.map((o) => `${ident(o.field)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`;
        } else if (t.kind === 'log') sql += ' ORDER BY "seq" ASC';
        if (query.limit !== undefined) sql += ` LIMIT ${Math.max(0, Math.floor(query.limit))}`;
        return (await q.query(sql, params)).rows as Rec[];
      },
      async insert(c, rec) {
        const t = self.table(c);
        if (t.kind !== 'collection') throw new Error(`${c} is a log; use append`);
        const { id, ...rest } = rec;
        if (typeof id !== 'string' || !id) throw new Error('insert requires a string id');
        const names = Object.keys(t.fields);
        for (const k of Object.keys(rest)) if (!names.includes(k)) throw new Error(`unknown field ${k} on ${c}`);
        const params: unknown[] = [id];
        const ph = ['$1'];
        for (const n of names) {
          params.push(toDb(n, t.fields[n] as FieldDef, rest[n]));
          ph.push(placeholder(t.fields[n] as FieldDef, params.length));
        }
        try {
          await q.query(`INSERT INTO ${t.sql} ("id", ${names.map(ident).join(', ')}) VALUES (${ph.join(', ')})`, params);
        } catch (e) {
          if (isUniqueViolation(e)) throw new ConflictError(`unique violation on ${c}`);
          throw e;
        }
      },
      async update(c, id, patch, expect) {
        const t = self.table(c);
        if (t.kind !== 'collection') throw new Error(`${c} is a log and cannot be updated`);
        const params: unknown[] = [];
        const sets: string[] = [];
        for (const [k, v] of Object.entries(patch)) {
          const f = t.fields[k];
          if (!f) throw new Error(`unknown field ${k} on ${c}`);
          params.push(toDb(k, f, v));
          sets.push(`${ident(k)} = ${placeholder(f, params.length)}`);
        }
        if (!sets.length) return (await this.get(c, id)) !== null;
        params.push(id);
        let sql = `UPDATE ${t.sql} SET ${sets.join(', ')} WHERE "id" = $${params.length}`;
        for (const [k, v] of Object.entries(expect ?? {})) {
          const f = t.fields[k];
          if (!f) throw new Error(`unknown field ${k} on ${c}`);
          if (v === null) sql += ` AND ${ident(k)} IS NULL`;
          else {
            params.push(toDb(k, { ...f, nullable: true }, v));
            sql += ` AND ${ident(k)} = ${placeholder(f, params.length)}`;
          }
        }
        const r = await q.query(`${sql} RETURNING "id"`, params);
        return r.rows.length > 0;
      },
      async append(log, entry) {
        const t = self.table(log);
        if (t.kind !== 'log') throw new Error(`${log} is not a log`);
        const names = Object.keys(t.fields);
        for (const k of Object.keys(entry)) if (!names.includes(k)) throw new Error(`unknown field ${k} on ${log}`);
        const params: unknown[] = [];
        const ph: string[] = [];
        for (const n of names) {
          params.push(toDb(n, t.fields[n] as FieldDef, entry[n]));
          ph.push(placeholder(t.fields[n] as FieldDef, params.length));
        }
        const r = await q.query(`INSERT INTO ${t.sql} (${names.map(ident).join(', ')}) VALUES (${ph.join(', ')}) RETURNING "seq"`, params);
        return Number((r.rows[0] as { seq: number }).seq);
      },
      async read(log, afterSeq, limit) {
        const t = self.table(log);
        if (t.kind !== 'log') throw new Error(`${log} is not a log`);
        const r = await q.query(`SELECT * FROM ${t.sql} WHERE "seq" > $1 ORDER BY "seq" ASC LIMIT ${Math.max(0, Math.floor(limit))}`, [afterSeq]);
        return r.rows as Rec[];
      },
      async trim(log, uptoSeq) {
        const t = self.table(log);
        if (t.kind !== 'log') throw new Error(`${log} is not a log`);
        const r = await q.query(`DELETE FROM ${t.sql} WHERE "seq" <= $1 RETURNING "seq"`, [uptoSeq]);
        return r.rows.length;
      },
    };
  }

  async engineInfo(): Promise<EngineInfo> {
    if (this.core.closed) throw new Error('storage is closed');
    const r = await this.core.db.query<{ server_version: string }>('SHOW server_version');
    const major = String(r.rows[0]?.server_version ?? '').split('.')[0] || 'unknown';
    return { name: 'pglite', format: `postgres-${major}` };
  }

  async dumpDataDir(): Promise<Uint8Array> {
    if (this.core.closed) throw new Error('storage is closed');
    const blob = await this.core.db.dumpDataDir('gzip');
    return new Uint8Array(await blob.arrayBuffer());
  }

  async close(): Promise<void> {
    if (this.prefix) return; // namespace handles do not own the database
    if (this.core.closed) return;
    this.core.closed = true;
    try {
      await this.core.db.close();
    } finally {
      this.core.release();
    }
  }
}

// ---- Exclusive data directory lock (open 'wx' plus pid and start time) -------------------------------

/**
 * Removes a lock whose owner is positively dead. Only one process may do this at a time (a guard file), and it
 * re-reads the lock under the guard so a lock that a faster process has just taken is never removed.
 */
function takeOverStaleLock(lockPath: string, seen: { pid: number; bornAt: number } | null): void {
  const guard = `${lockPath}.takeover`;
  try {
    if (existsSync(guard) && Date.now() - statSync(guard).mtimeMs > 30_000) unlinkSync(guard);
  } catch {
    // another process cleaned it up
  }
  let fd: number;
  try {
    fd = openSync(guard, 'wx');
  } catch {
    throw new StorageLockedError('another process is taking over the database lock');
  }
  try {
    let now: { pid: number; bornAt: number } | null = null;
    try {
      now = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; bornAt: number };
    } catch {
      // gone or unreadable
    }
    const same = seen === null ? now === null : now !== null && now.pid === seen.pid && now.bornAt === seen.bornAt;
    if (!same) throw new StorageLockedError('the database lock changed hands');
    unlinkSync(lockPath);
  } finally {
    closeSync(fd);
    try {
      unlinkSync(guard);
    } catch {
      // already gone
    }
  }
}

async function acquireLock(lockPath: string): Promise<() => void> {
  const bornAt = await selfBornAt();
  const payload = JSON.stringify({ formatVersion: FORMAT_VERSIONS.lock, pid: process.pid, bornAt });
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, payload);
      closeSync(fd);
      const release = () => {
        try {
          const mine = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number };
          if (mine.pid === process.pid) unlinkSync(lockPath);
        } catch {
          // already gone
        }
      };
      process.once('exit', release);
      return release;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let owner: { pid: number; bornAt: number } | null = null;
      try {
        const doc = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; bornAt: number; formatVersion?: unknown };
        owner = doc;
        // A lock written by a newer program is not interpreted: its owner is treated as alive, so it is never taken over.
        const status = checkVersion(doc.formatVersion, FORMAT_VERSIONS.lock).status;
        if (status === 'newer' || status === 'invalid') throw new StorageLockedError('database lock was written by a newer version; stop that program first');
      } catch (err) {
        if (err instanceof StorageLockedError) throw err;
        // half-written lock: stale only when old enough
        if (existsSync(lockPath) && Date.now() - statSync(lockPath).mtimeMs > 10_000) owner = null;
        else throw new StorageLockedError('database lock is being written by another process');
      }
      if (owner) {
        const state = await processState(owner.pid, owner.bornAt);
        if (state !== 'dead') {
          throw new StorageLockedError(`database is in use by process ${owner.pid}${state === 'unknown' ? ' (state unknown)' : ''}`);
        }
      }
      takeOverStaleLock(lockPath, owner);
    }
  }
  throw new StorageLockedError('could not take the database lock');
}

export interface PgliteOptions {
  /** Directory for persistent data. Omit (or use `memory://`) for an in-memory database. */
  dataDir?: string;
  /** Reject finds that do not use an indexed field. Intended for tests and development. */
  strictIndexes?: boolean;
  /** Path of a `dumpDataDir` archive to load into a new, empty data directory. */
  restoreFrom?: string;
}

export async function create(ctx: PluginContext): Promise<BackupableStorage> {
  const options = ctx.options as PgliteOptions;
  const dir = options.dataDir && options.dataDir !== 'memory://' ? resolve(options.dataDir) : undefined;
  let release = () => {};
  if (dir) release = await acquireLock(`${dir}.lock`);
  try {
    let loadDataDir: File | undefined;
    if (options.restoreFrom) {
      if (dir && existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`cannot restore into a data directory that is not empty: ${dir}`);
      loadDataDir = new File([readFileSync(options.restoreFrom)], 'pgdata.tar.gz', { type: 'application/x-gtar' });
    }
    const db = await PGlite.create(dir ?? 'memory://', loadDataDir ? { loadDataDir } : {});
    return new PgStorage({ db, tables: new Map(), strictIndexes: options.strictIndexes === true, release, closed: false }, '');
  } catch (e) {
    release();
    throw e;
  }
}
