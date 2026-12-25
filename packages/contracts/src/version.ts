// Format versions of everything KimBiseo stores. A version is a plain integer written into the data
// itself; readers decide by the number, never by guessing the shape.
import { ContractError } from './contract.js';
import type { Storage, Tx } from './storage.js';

/** The newest version of each stored format this code reads and writes. A format that is not here has no version place. */
export const FORMAT_VERSIONS = {
  /** `schemaVersion` of kimbiseo.json, profiles/*.json, resources.d/*.json, plugins.json, kimbiseo.topology.json. */
  config: 1,
  /** `schemaVersion` of machines.json. It left the shared `config` number in version 2, where a machine entry became `{ link?, maxRuns?, workspaces, providers? }`. Version 3 adds `runner` (resident-runner.md); `link` is accepted until `link-ssh` is removed. */
  machines: 3,
  /** `formatVersion` of the run folder files spec.json, receipt.json, exit.json, result.json. */
  runFile: 1,
  /** `formatVersion` of the remote runner's state file (runs whose result the server has not confirmed). */
  runnerState: 1,
  /** `formatVersion` of the database lock file. */
  lock: 1,
  /** `formatVersion` of a backup manifest (the bundle head). Version 1 had no schema or engine information. */
  backup: 2,
  /** `formatVersion` of server.json, the file a running server writes so clients can find it (09 4.18). */
  serverInfo: 1,
  /** `formatVersion` of one item of the CLI retry queue (outbox) when the server is down. In version 1 `actor` was always `user`, whoever queued it. */
  outbox: 2,
  /** `formatVersion` of a settings-only backup file (`<backup target>/config/config-<time>.json`). */
  configBackup: 1,
  /** `formatVersion` of restore-test.json, the record of the last restore test next to the backups. */
  restoreTest: 1,
  /** `v` of a trace event row. */
  traceEvent: 1,
} as const;

/** The newest `_schema` version of each module's data this code knows. A backup head records these. */
export const SCHEMA_VERSIONS: Record<string, number> = {
  ledger: 20,
  sessions: 5,
  tokens: 3,
  trace: 1,
  tracker: 2,
  resources: 3,
  dispatcher: 3,
};

export type VersionStatus = 'current' | 'older' | 'newer' | 'missing' | 'invalid';

export interface VersionCheck {
  status: VersionStatus;
  /** The version found. 0 when it is missing (data written before versions existed), null when it is not a version. */
  found: number | null;
}

/** Compares a stored version with the newest one this code knows. `min` is the oldest version this code still reads (default 0). */
export function checkVersion(found: unknown, current: number): VersionCheck {
  if (found === undefined || found === null) return { status: 'missing', found: 0 };
  if (typeof found !== 'number' || !Number.isInteger(found) || found < 0) return { status: 'invalid', found: null };
  if (found > current) return { status: 'newer', found };
  return { status: found === current ? 'current' : 'older', found };
}

/** One step of an ordered migration list: it takes a document of version `from` and returns one of version `to`. */
export interface MigrationStep<T = Record<string, unknown>> {
  from: number;
  to: number;
  name: string;
  run(doc: T): T;
}

export class VersionError extends Error {
  override name = 'VersionError';
  constructor(
    message: string,
    readonly code: 'newer' | 'invalid' | 'gap',
  ) {
    super(message);
  }
}

/** A list must start at 0, go up one step at a time, and end at `current`. Called by every user of a list, so a broken list is found at start. */
export function assertSteps(steps: ReadonlyArray<Pick<MigrationStep, 'from' | 'to' | 'name'>>, current: number): void {
  let at = 0;
  for (const s of steps) {
    if (s.from !== at || s.to !== at + 1) throw new VersionError(`migration "${s.name}" goes ${s.from} -> ${s.to}, expected ${at} -> ${at + 1}`, 'gap');
    at = s.to;
  }
  if (at !== current) throw new VersionError(`the migration list ends at version ${at} but the current version is ${current}`, 'gap');
}

/** Runs the steps from `found` up to `current`. A newer version is refused; nothing is guessed. */
export function migrateDoc<T>(doc: T, found: number, steps: ReadonlyArray<MigrationStep<T>>, current: number): T {
  assertSteps(steps, current);
  if (found > current) throw new VersionError(`version ${found} is newer than the ${current} this program knows`, 'newer');
  let out = doc;
  for (const s of steps) if (s.from >= found) out = s.run(out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Database: one `_schema` row per namespace

export const SCHEMA_COLLECTION = '_schema';

export const schemaCollection = {
  name: SCHEMA_COLLECTION,
  fields: {
    version: { type: 'int' as const },
    appliedAt: { type: 'timestamp' as const },
    appVersion: { type: 'string' as const },
  },
};

/** A database migration step. It runs inside one transaction with the version write, so a failed step changes nothing. */
export interface DbMigration {
  from: number;
  to: number;
  name: string;
  /**
   * Optional. Runs before the transaction of the step (so it may ask the storage about its catalog, which a transaction must not do).
   * A step that throws here changes nothing and the namespace stays at the last good version.
   */
  check?(storage: Storage): Promise<void>;
  run(tx: Tx): Promise<void>;
}

export interface EnsureSchemaOptions {
  /** A storage handle already scoped to the module's namespace. */
  storage: Storage;
  namespace: string;
  /** Ordered list: 0 -> 1 -> 2 ... Step 0 -> 1 adopts data that was written before versions existed. */
  migrations: ReadonlyArray<DbMigration>;
  current: number;
  appVersion: string;
  now: () => Date;
}

/**
 * Checks the namespace's version and brings it to `current`. Call it right after `define` of the module's collections.
 * A database newer than the code refuses to start (`VersionError`). Each step is its own transaction together with
 * the version row, so a step that fails leaves the namespace at the last good version.
 */
export async function ensureSchema(o: EnsureSchemaOptions): Promise<{ from: number; to: number }> {
  assertSteps(o.migrations, o.current);
  await o.storage.define([schemaCollection]);
  const row = await o.storage.transaction((tx) => tx.get(SCHEMA_COLLECTION, o.namespace));
  const found = row ? Number(row.version) : 0;
  const check = checkVersion(found, o.current);
  if (check.status === 'newer') throw new VersionError(`the ${o.namespace} data is version ${found}; this program reads up to ${o.current}. Install a newer version or restore a backup.`, 'newer');
  if (check.status === 'invalid') throw new VersionError(`the ${o.namespace} data has an invalid version`, 'invalid');
  let at = found;
  if (row && at === o.current) return { from: found, to: at };
  for (const step of o.migrations) {
    if (step.from < at) continue;
    await step.check?.(o.storage);
    await o.storage.transaction(async (tx) => {
      await step.run(tx);
      const patch = { version: step.to, appliedAt: o.now().toISOString(), appVersion: o.appVersion };
      if (await tx.get(SCHEMA_COLLECTION, o.namespace)) await tx.update(SCHEMA_COLLECTION, o.namespace, patch);
      else await tx.insert(SCHEMA_COLLECTION, { id: o.namespace, ...patch });
    });
    at = step.to;
  }
  // A storage that held an enum check NOT VALID until the migration rewrote old rows validates it now.
  await o.storage.revalidate?.();
  return { from: found, to: at };
}

/** The version a namespace is at (0 when it has no `_schema` row). */
export async function readSchemaVersion(storage: Storage, namespace: string): Promise<number> {
  await storage.define([schemaCollection]);
  const row = await storage.transaction((tx) => tx.get(SCHEMA_COLLECTION, namespace));
  return row ? Number(row.version) : 0;
}

/** The major part of a semver string (`2.1.0` -> 2). Used for the `v` of event rows. */
export function majorOf(semver: string): number {
  return Number.parseInt(semver.split('.')[0] ?? '0', 10);
}

// ---------------------------------------------------------------------------------------------
// Append-only rows carry `v`, the version of the row's kind. A row written before versions has none, which reads as 0.

/** The `v` field every append-only collection has. Nullable because a column cannot be added as required to a table that has rows. */
export const rowVersionField = { type: 'int' as const, nullable: true };

/** The version of a stored row (0 when the row has none). */
export function rowVersion(rec: Record<string, unknown>): number {
  const v = rec.v;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
}

/** True when this program may interpret the row. A row of a newer version is left in the store untouched and skipped by readers. */
export function rowReadable(rec: Record<string, unknown>, current: number): boolean {
  return rowVersion(rec) <= current;
}

/** Step 0 -> 1 for a module whose first versioned layout is the layout it already had: it only stamps the version. */
export const ADOPT_UNVERSIONED: DbMigration = { from: 0, to: 1, name: 'adopt unversioned data', run: async () => {} };

// ---------------------------------------------------------------------------------------------
// Task ids are short integers (docs/architecture/task-ids.md)

/**
 * Every column that holds only task numbers and so has type `bigint` (spec 1.1), by namespace. The module schemas declare them
 * as `intid`; this list is what the schema steps check and what `kim migrate task-ids` converts. `notify` has no schema version.
 */
export const TASK_ID_COLUMNS: Readonly<Record<string, ReadonlyArray<readonly [collection: string, field: string]>>> = {
  ledger: [
    ['tasks', 'id'],
    ['waits', 'taskId'],
    ['asks', 'taskId'],
    ['inbox', 'taskId'],
    ['thread', 'taskId'],
    ['artifacts', 'taskId'],
    ['imports', 'taskId'],
  ],
  sessions: [['runs', 'taskId']],
  tokens: [
    ['reservations', 'taskId'],
    ['usage', 'taskId'],
  ],
  tracker: [
    ['links', 'taskId'],
    ['assignments', 'taskId'],
    ['policyHolds', 'taskId'],
  ],
  notify: [['notify_deliveries', 'taskId']],
};

/** The one message a module gives when its task id columns are still the old text columns. */
export const TASK_IDS_MIGRATE_MESSAGE = 'run `kim migrate task-ids`';

/**
 * The check of the schema step that moves a module to integer task ids. It passes when every listed column is already `bigint`
 * (a new install, or a database that `kim migrate task-ids` has converted). A column that is still `text` refuses with a
 * ContractError, so a new program never stamps an unmigrated database as migrated. A storage that cannot report its column
 * types (no `storedType`) passes: nothing can be judged, and the work goes on.
 */
export function requireTaskIdColumns(columns: ReadonlyArray<readonly [collection: string, field: string]>): (storage: Storage) => Promise<void> {
  return async (storage) => {
    if (!storage.storedType) return;
    const old: string[] = [];
    for (const [collection, field] of columns) {
      const type = await storage.storedType(collection, field);
      if (type !== null && type !== 'bigint') old.push(`${collection}.${field}`);
    }
    if (old.length > 0) throw new ContractError(`task ids are still text in ${old.join(', ')}: ${TASK_IDS_MIGRATE_MESSAGE}`);
  };
}
