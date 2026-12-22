import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { PGlite, types } from '@electric-sql/pglite';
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
import { ConflictError, FORMAT_VERSIONS, StorageLockedError, checkField, checkVersion, isIntId, isOpObject, processState, selfBornAt } from '@kimbiseo/contracts';
import type { EngineInfo, PendingCheck, RawSqlDb, RawSqlStorage } from '@kimbiseo/contracts';
import type { BackupableStorage } from '@kimbiseo/contracts';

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
  /** `serial`: `id` is a bigint identity assigned by the database. */
  idKind: 'string' | 'serial';
  fields: Record<string, FieldDef>;
  indexed: Set<string>;
}

interface Core {
  db: PGlite;
  tables: Map<string, Table>;
  /** Defines run one after another: two at once would race on the same CHECK. */
  defining: Promise<unknown>;
  /** Enum checks added NOT VALID that still wait for a migration to rewrite old rows; key `<table>:<field>`. */
  pending: Map<string, { full: string; sql: string; field: string; ck: string; list: string[] }>;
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
    case 'intid':
      return 'bigint';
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
    const def = keyDef(t, field);
    if (!def) throw new Error(`unknown field ${field}`);
    const col = ident(field);
    // On an intid field a value that is not a decimal string matches nothing (it never reaches the database as a bad bigint).
    const bad = (v: unknown): boolean => def.type === 'intid' && !isIntId(v);
    const add = (op: string, v: unknown) => {
      if (bad(v)) {
        parts.push('FALSE');
        return;
      }
      params.push(toDbCond(field, def, v));
      parts.push(`${col} ${op} ${placeholder(def, params.length)}`);
    };
    if (isOpObject(cond)) {
      if ('eq' in cond) (cond.eq === null ? parts.push(`${col} IS NULL`) : add('=', cond.eq));
      if (cond.in) {
        const good = cond.in.filter((v) => !bad(v));
        if (good.length === 0) parts.push('FALSE');
        else {
          const ph = good.map((v) => {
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

/** The field definition a where clause uses for a key or a declared field. */
function keyDef(t: Table, field: string): FieldDef | undefined {
  if (field === t.keyField) return { type: t.keyField === 'seq' ? 'int' : t.idKind === 'serial' ? 'intid' : 'string' };
  return t.fields[field];
}

class PgStorage implements BackupableStorage, RawSqlStorage {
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

  private owns(full: string): boolean {
    return !this.prefix || full.startsWith(`${this.prefix}__`);
  }

  /** Try VALIDATE for the pending enum checks of the tables of this handle (all of them when `only` is not given). */
  private async validatePending(only?: string): Promise<void> {
    for (const [key, p] of [...this.core.pending]) {
      if (only ? p.full !== only : !this.owns(p.full)) continue;
      try {
        await this.core.db.exec(`ALTER TABLE ${p.sql} VALIDATE CONSTRAINT ${ident(p.ck)}`);
        this.core.pending.delete(key);
      } catch {
        // A row still holds a value outside the list: the module's migration has not rewritten it. It stays listed in pendingChecks.
      }
    }
  }

  async revalidate(): Promise<void> {
    await this.validatePending();
    const left = await this.pendingChecks();
    for (const p of left) console.warn(`[storage-pglite] enum check of ${p.collection}.${p.field} is NOT VALID: ${p.rows} row(s) hold a value outside the list and cannot be updated`);
  }

  async storedType(collection: string, field: string): Promise<string | null> {
    const t = this.core.tables.get(this.qual(collection));
    if (!t) return null;
    const r = await this.core.db.query<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2 AND attnum > 0 AND NOT attisdropped`, [t.sql, field]);
    return r.rows[0]?.type ?? null;
  }

  async pendingChecks(): Promise<PendingCheck[]> {
    const out: PendingCheck[] = [];
    for (const p of this.core.pending.values()) {
      if (!this.owns(p.full)) continue;
      const list = p.list.map((v) => `'${v.replace(/'/g, "''")}'`).join(',');
      const r = await this.core.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${p.sql} WHERE ${ident(p.field)} IS NOT NULL AND ${ident(p.field)} NOT IN (${list})`);
      const collection = this.prefix ? p.full.slice(this.prefix.length + 2) : p.full;
      out.push({ collection, field: p.field, rows: r.rows[0]?.n ?? 0 });
    }
    return out;
  }

  namespace(name: string): Storage {
    if (!IDENT.test(name)) throw new Error(`invalid namespace: ${name}`);
    return new PgStorage(this.core, this.qual(name));
  }

  define(schema: CollectionSchema[]): Promise<void> {
    const run = this.core.defining.then(() => this.defineNow(schema));
    this.core.defining = run.catch(() => undefined);
    return run;
  }

  private async defineNow(schema: CollectionSchema[]): Promise<void> {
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
      const idKind = s.idKind ?? 'string';
      if (idKind === 'serial' && kind === 'log') throw new Error(`${s.name}: a log has no serial id`);
      const key = kind === 'log' ? '"seq" serial PRIMARY KEY' : idKind === 'serial' ? '"id" bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY' : '"id" text PRIMARY KEY';
      await db.exec(`CREATE TABLE IF NOT EXISTS ${tbl} (${[key, ...cols].join(', ')})`);
      for (const [name, f] of Object.entries(s.fields)) {
        await db.exec(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${ident(name)} ${colType(f)}`);
      }
      // A column that a later version allows to be null (a question owned by a milestone has no task) loses its NOT NULL.
      const notNull = new Set(
        (await db.query<{ attname: string }>(`SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attnotnull`, [tbl])).rows.map((r) => r.attname),
      );
      for (const [name, f] of Object.entries(s.fields)) if (f.nullable && notNull.has(name)) await db.exec(`ALTER TABLE ${tbl} ALTER COLUMN ${ident(name)} DROP NOT NULL`);
      // A table made by an earlier version keeps its old value list in the CHECK of a column. Bring a column whose list differs to the
      // current list, so a module that adds a value can write it. The new check is NOT VALID: a row that holds an old value stays readable
      // until the module's migration has rewritten it; `revalidate` (called by `ensureSchema` after the migrations, and by the next `define`)
      // validates it. A column whose list is unchanged is not touched. A column that lost its enum loses the old check.
      for (const [name, f] of Object.entries(s.fields)) {
        const found = (
          await db.query<{ conname: string; def: string; valid: boolean }>(
            `SELECT conname, pg_get_constraintdef(oid) AS def, convalidated AS valid FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c' AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2)]::int2[]`,
            [tbl, name],
          )
        ).rows;
        if (!f.enum) {
          // The only CHECK this storage puts on a column is an enum list.
          for (const c of found) await db.exec(`ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${ident(c.conname)}`);
          this.core.pending.delete(`${full}:${name}`);
          continue;
        }
        const listOf = (vals: readonly string[]): string => JSON.stringify([...vals].sort());
        const same = found.length === 1 && listOf([...found[0]!.def.matchAll(/'((?:[^']|'')*)'::text/g)].map((m) => m[1]!.replace(/''/g, "'"))) === listOf(f.enum);
        let ck = found[0]?.conname ?? '';
        if (!same) {
          for (const c of found) await db.exec(`ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${ident(c.conname)}`);
          ck = `ck_${createHash('sha1').update(`${full}:${name}`).digest('hex').slice(0, 16)}`;
          await db.exec(`ALTER TABLE ${tbl} ADD CONSTRAINT ${ident(ck)} CHECK (${ident(name)} IS NULL OR ${ident(name)} IN (${f.enum.map((v) => `'${v.replace(/'/g, "''")}'`).join(',')})) NOT VALID`);
        } else if (found[0]!.valid) {
          this.core.pending.delete(`${full}:${name}`);
          continue;
        }
        this.core.pending.set(`${full}:${name}`, { full, sql: tbl, field: name, ck, list: [...f.enum] });
      }
      await this.validatePending(full);
      const indexed = new Set<string>();
      const mk = async (cols2: string[], unique: boolean) => {
        const hash = createHash('sha1').update(`${full}:${cols2.join(',')}:${unique}`).digest('hex').slice(0, 16);
        await db.exec(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${ident('ix_' + hash)} ON ${tbl} (${cols2.map(ident).join(',')})`);
        if (cols2[0]) indexed.add(cols2[0]);
      };
      for (const c of s.indexes ?? []) await mk(c, false);
      for (const c of s.unique ?? []) await mk(c, true);
      tables.set(full, { sql: tbl, kind, keyField, idKind, fields: s.fields, indexed });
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
        if (t.idKind === 'serial' && !isIntId(id)) return null;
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
        const serial = t.idKind === 'serial';
        if (serial ? id !== undefined : typeof id !== 'string' || !id) throw new Error(serial ? `${c} assigns its own id; do not supply one` : 'insert requires a string id');
        const names = Object.keys(t.fields);
        for (const k of Object.keys(rest)) if (!names.includes(k)) throw new Error(`unknown field ${k} on ${c}`);
        const params: unknown[] = serial ? [] : [id];
        const ph: string[] = serial ? [] : ['$1'];
        for (const n of names) {
          params.push(toDb(n, t.fields[n] as FieldDef, rest[n]));
          ph.push(placeholder(t.fields[n] as FieldDef, params.length));
        }
        try {
          const cols = serial ? names.map(ident) : ['"id"', ...names.map(ident)];
          const r = await q.query(`INSERT INTO ${t.sql} (${cols.join(', ')}) VALUES (${ph.join(', ')})${serial ? ' RETURNING "id"' : ''}`, params);
          if (serial) return String((r.rows[0] as { id: unknown }).id);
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
        if (t.idKind === 'serial' && !isIntId(id)) return false;
        if (!sets.length) return (await this.get(c, id)) !== null;
        params.push(id);
        let sql = `UPDATE ${t.sql} SET ${sets.join(', ')} WHERE "id" = $${params.length}`;
        for (const [k, v] of Object.entries(expect ?? {})) {
          const f = t.fields[k];
          if (!f) throw new Error(`unknown field ${k} on ${c}`);
          if (v === null) sql += ` AND ${ident(k)} IS NULL`;
          else if (f.type === 'intid' && !isIntId(v)) return false;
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

  /** The database itself, for an offline conversion (`kim migrate task-ids`). The int8 columns come back as decimal strings. */
  async rawSql<T>(fn: (db: RawSqlDb) => Promise<T>): Promise<T> {
    if (this.prefix) throw new Error('raw SQL is only available on the root storage handle');
    if (this.core.closed) throw new Error('storage is closed');
    return fn(this.core.db as unknown as RawSqlDb);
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
        // The exit hook is only a safety net for a program that never released; a released lock must not leave a listener behind.
        process.removeListener('exit', release);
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

/** Throws one clear error when the file is not a readable gzip archive. Reads it in pieces; nothing is kept. */
async function assertGzip(file: string): Promise<void> {
  try {
    await pipeline(
      createReadStream(file),
      createGunzip(),
      new Writable({
        write(_chunk, _enc, done) {
          done();
        },
      }),
    );
  } catch (e) {
    throw new Error(`the database archive ${file} is not a readable gzip archive: ${(e as Error).message}`);
  }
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
      // PGlite reads the archive in a stream it does not hand back: a damaged file makes it fail twice, once as the error we
      // catch and once as a rejection nobody can catch. Reading the archive through gunzip first turns a damaged one into one error.
      await assertGzip(options.restoreFrom);
      loadDataDir = new File([readFileSync(options.restoreFrom)], 'pgdata.tar.gz', { type: 'application/x-gtar' });
    }
    // int8 comes back as a decimal string (never a BigInt, never a lossy number): task ids are strings in code.
    // The engine's own words are kept: PGlite reports a failed start as one fixed sentence, which says nothing about the cause.
    const said: string[] = [];
    const onStderr = (line: unknown): boolean => {
      said.push(String(line));
      if (said.length > 20) said.shift();
      return false;
    };
    const db = await PGlite.create(dir ?? 'memory://', { onStderr, parsers: { [types.INT8]: (v: string) => v }, ...(loadDataDir ? { loadDataDir } : {}) } as never).catch((e: Error) => {
      e.message = `${e.message} (data directory ${dir ?? 'memory'}; engine: ${said.join(' | ').slice(-1500) || 'silent'})`;
      throw e;
    });
    return new PgStorage({ db, tables: new Map(), pending: new Map(), defining: Promise.resolve(), strictIndexes: options.strictIndexes === true, release, closed: false }, '');
  } catch (e) {
    release();
    throw e;
  }
}
