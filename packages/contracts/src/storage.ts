// Storage interface shared by every module. Implementations are plugins.

/**
 * `intid`: a short integer id (a task number). Stored as `bigint`, read and written as a decimal string
 * (`"123"`, matching `^[1-9][0-9]{0,17}$`). A lookup value that is not such a string matches nothing.
 */
export type FieldType = 'string' | 'int' | 'bool' | 'timestamp' | 'json' | 'intid';

export interface FieldDef {
  type: FieldType;
  nullable?: boolean;
  /** Allowed values for string fields; the implementation rejects anything else. */
  enum?: readonly string[];
}

export interface CollectionSchema {
  name: string;
  /**
   * `collection`: rows keyed by a string `id` (implicit field).
   * `log`: append-only rows keyed by an increasing integer `seq` (implicit field).
   */
  kind?: 'collection' | 'log';
  /**
   * `string` (default): the caller supplies a string `id`.
   * `serial`: the `id` is an `intid` assigned by the storage; `insert` takes no `id` and returns the assigned one.
   */
  idKind?: 'string' | 'serial';
  fields: Record<string, FieldDef>;
  indexes?: string[][];
  unique?: string[][];
}

export type Rec = Record<string, unknown>;

export interface Op {
  eq?: unknown;
  in?: unknown[];
  lt?: unknown;
  lte?: unknown;
  gt?: unknown;
  gte?: unknown;
  isNull?: boolean;
}

export interface Query {
  /** field -> value (equality) or an operator object. */
  where?: Record<string, unknown | Op>;
  orderBy?: Array<{ field: string; dir?: 'asc' | 'desc' }>;
  limit?: number;
}

export interface Tx {
  get(collection: string, id: string): Promise<Rec | null>;
  find(collection: string, q?: Query): Promise<Rec[]>;
  /**
   * Throws ConflictError on a unique or primary key violation. On a `serial` collection the record has no `id`
   * (one is refused) and the assigned id is returned as a decimal string; on any other collection nothing is returned.
   */
  insert(collection: string, rec: Rec): Promise<string | void>;
  /** Conditional write: returns false when the row is missing or `expect` does not match. */
  update(collection: string, id: string, patch: Rec, expect?: Rec): Promise<boolean>;
  /** Appends to a log and returns the new `seq`. */
  append(log: string, entry: Rec): Promise<number>;
  read(log: string, afterSeq: number, limit: number): Promise<Rec[]>;
  /** Deletes log rows with `seq <= uptoSeq` and returns how many were removed. */
  trim(log: string, uptoSeq: number): Promise<number>;
}

export interface Storage {
  define(schema: CollectionSchema[]): Promise<void>;
  /** All or nothing. No nesting. Do not call other modules, do I/O or `define` inside `fn`: a `define` inside a transaction can wait forever on the define queue. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** A handle that can only see collections under a module-specific prefix. */
  namespace(name: string): Storage;
  close(): Promise<void>;
  /**
   * Optional. A storage that keeps enum checks NOT VALID (pglite, after a module removed a value) validates them again here;
   * `ensureSchema` calls it after the module's migrations, so a module does not have to call `define` twice.
   */
  revalidate?(): Promise<void>;
  /**
   * Optional. The column type this storage actually keeps for a field (`id` or `seq` included): `bigint`, `text`, `integer`,
   * `boolean` or `jsonb`; null when the collection or field is unknown. A new table is created with the declared type, an
   * existing column is never changed by `define`, so this can differ from the declared type on an older database.
   */
  storedType?(collection: string, field: string): Promise<string | null>;
  /** Optional. The enum checks of this namespace that are still NOT VALID because a row holds a value outside the list. */
  pendingChecks?(): Promise<PendingCheck[]>;
}

export interface PendingCheck {
  collection: string;
  field: string;
  /** Rows that hold a value outside the current list; none of them can be updated until they are rewritten. */
  rows: number;
}

export class ConflictError extends Error {
  override name = 'ConflictError';
}

export class StorageLockedError extends Error {
  override name = 'StorageLockedError';
}

export class ReadOnlyStorageError extends Error {
  override name = 'ReadOnlyStorageError';
}

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * The shared field rule every Storage implementation applies on write: returns the value to store
 * (`null` for an absent nullable field) or throws. JSON values pass through unchanged.
 */
export function checkField(field: string, f: FieldDef, v: unknown): unknown {
  if (v === undefined || v === null) {
    if (!f.nullable) throw new Error(`field ${field} is required`);
    return null;
  }
  switch (f.type) {
    case 'string':
      if (typeof v !== 'string') throw new Error(`field ${field} must be a string`);
      if (f.enum && !f.enum.includes(v)) throw new Error(`field ${field}: ${v} is not one of ${f.enum.join(',')}`);
      return v;
    case 'timestamp':
      if (typeof v !== 'string' || !ISO_TS.test(v)) throw new Error(`field ${field} must be an ISO UTC timestamp`);
      return v;
    case 'int':
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`field ${field} must be an integer`);
      return v;
    case 'bool':
      if (typeof v !== 'boolean') throw new Error(`field ${field} must be a boolean`);
      return v;
    case 'intid':
      if (typeof v !== 'string' || !isIntId(v)) throw new Error(`field ${field} must be a decimal task number string`);
      return v;
    case 'json':
      return v;
  }
}

const INT_ID = /^[1-9][0-9]{0,17}$/;

/** True for a decimal id string the `intid` type accepts (`"1"`, `"123"`; not `"0"`, `"007"`, `"12a"`, a number or a ULID). */
export function isIntId(v: unknown): v is string {
  return typeof v === 'string' && INT_ID.test(v);
}

/** Orders two `intid` strings by value (shorter is smaller, then text order). */
export function compareIntId(a: string, b: string): number {
  return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0;
}

/** What kind of files a dump holds. Two dumps are readable by the same engine only when `format` is equal. */
export interface EngineInfo {
  name: string;
  /** The on-disk data format, e.g. `postgres-17`. */
  format: string;
}

/** A storage that can dump its whole data directory (what `kim backup` needs). */
export interface BackupableStorage extends Storage {
  /** The engine and data format of the dump `dumpDataDir` makes. */
  engineInfo(): Promise<EngineInfo>;
  /** The whole database as a gzip-compressed tar archive. */
  dumpDataDir(): Promise<Uint8Array>;
}

/** The small part of a SQL database a one-time offline conversion needs. */
export interface RawSqlDb {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
  /** All or nothing; a throw inside rolls back. */
  transaction<T>(fn: (tx: RawSqlDb) => Promise<T>): Promise<T>;
}

/**
 * A storage that can hand out its SQL database (the database plugin). Only for an offline conversion such as `kim migrate task-ids`,
 * which changes column types across every module's tables; the storage contract has no DDL. Only the root handle has it.
 */
export interface RawSqlStorage extends Storage {
  rawSql<T>(fn: (db: RawSqlDb) => Promise<T>): Promise<T>;
}

export function isRawSqlStorage(s: Storage): s is RawSqlStorage {
  return typeof (s as Partial<RawSqlStorage>).rawSql === 'function';
}

export function isBackupable(s: Storage): s is BackupableStorage {
  return typeof (s as Partial<BackupableStorage>).dumpDataDir === 'function';
}

export function isOpObject(v: unknown): v is Op {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v as object);
  return keys.length > 0 && keys.every((k) => ['eq', 'in', 'lt', 'lte', 'gt', 'gte', 'isNull'].includes(k));
}
