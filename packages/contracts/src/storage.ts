// Storage interface shared by every module. Implementations are plugins.

export type FieldType = 'string' | 'int' | 'bool' | 'timestamp' | 'json';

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
  /** Throws ConflictError on a unique or primary key violation. */
  insert(collection: string, rec: Rec): Promise<void>;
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
  /** All or nothing. No nesting. Do not call other modules or do I/O inside `fn`. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** A handle that can only see collections under a module-specific prefix. */
  namespace(name: string): Storage;
  close(): Promise<void>;
}

export class ConflictError extends Error {
  override name = 'ConflictError';
}

export class StorageLockedError extends Error {
  override name = 'StorageLockedError';
}

export function isOpObject(v: unknown): v is Op {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v as object);
  return keys.length > 0 && keys.every((k) => ['eq', 'in', 'lt', 'lte', 'gt', 'gte', 'isNull'].includes(k));
}
