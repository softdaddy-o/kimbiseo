// `kim migrate task-ids`: converts an existing database to integer task ids (docs/architecture/task-ids.md section 3).
// A pglite-level conversion: raw SQL in one transaction across every module schema, with a backup first, refusals, a map file,
// the files outside the database, and the checks of the spec. The database must be offline (no server, no other process).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { ACTIVE_RUN_STATUSES as CONTRACT_ACTIVE_RUN_STATUSES, TASK_ID_COLUMNS, StorageLockedError, isRawSqlStorage, ledgerContract, pidExists, sessionsContract, SCHEMA_VERSIONS, tokensContract, trackerContract } from '@kimbiseo/contracts';
import type { RawSqlDb } from '@kimbiseo/contracts';
import { backupHome, loadConfig, openHomeStorage, readServerInfo, resolveStorage } from '@kimbiseo/host';
import type { LoadedConfig } from '@kimbiseo/host';


/** A refusal: nothing was written. */
export class MigrationRefused extends Error {
  override name = 'MigrationRefused';
}

type Q = Pick<RawSqlDb, 'query' | 'exec'>;

/** Opens the home's database (its exclusive lock is taken, so a running server refuses), runs `fn` on the raw SQL handle and closes it. */
async function withRawDatabase<T>(loaded: LoadedConfig, fn: (db: RawSqlDb) => Promise<T>): Promise<T> {
  const { storage } = await openHomeStorage(loaded);
  try {
    if (!isRawSqlStorage(storage)) throw new MigrationRefused('the storage plugin of this home does not give raw SQL access; only the database plugin can be converted');
    return await storage.rawSql(fn);
  } finally {
    await storage.close();
  }
}

/** The module versions before this change: a module that is not exactly here has pending steps that would be skipped. */
const BEFORE: Readonly<Record<string, { from: number; to: number; appVersion: string }>> = {
  ledger: { from: 4, to: SCHEMA_VERSIONS.ledger!, appVersion: ledgerContract.version },
  sessions: { from: 1, to: SCHEMA_VERSIONS.sessions!, appVersion: sessionsContract.version },
  tokens: { from: 2, to: SCHEMA_VERSIONS.tokens!, appVersion: tokensContract.version },
  tracker: { from: 1, to: SCHEMA_VERSIONS.tracker!, appVersion: trackerContract.version },
};

/** Spec 1.2: text columns whose task values are rewritten to the number (other values are kept). Kind `plain`: the whole value. */
const TEXT_COLUMNS: ReadonlyArray<{ ns: string; collection: string; field: string; kind: 'plain' | 'task-owner' | 'key-prefix' | 'wake-key' | 'policy-subject' }> = [
  { ns: 'ledger', collection: 'events', field: 'taskId', kind: 'plain' },
  { ns: 'ledger', collection: 'transitions', field: 'taskId', kind: 'plain' },
  { ns: 'ledger', collection: 'asks', field: 'ownerId', kind: 'task-owner' },
  { ns: 'dispatcher', collection: 'judgment_cursor', field: 'id', kind: 'plain' },
  { ns: 'resources', collection: 'leases', field: 'taskId', kind: 'plain' },
  { ns: 'notify', collection: 'notify_task_channels', field: 'id', kind: 'plain' },
  { ns: 'trace', collection: 'trace', field: 'taskId', kind: 'plain' },
  { ns: 'tracker', collection: 'policyHolds', field: 'key', kind: 'key-prefix' },
  { ns: 'tracker', collection: 'policyHolds', field: 'id', kind: 'key-prefix' },
  { ns: 'ledger', collection: 'asks', field: 'subject', kind: 'policy-subject' },
  { ns: 'ledger', collection: 'waits', field: 'wakeKey', kind: 'wake-key' },
];

/** Collections whose task column may hold the work item of an external session or a rejected typed id: a decimal value that names no task is kept. */
/** Every module's `trace_outbox` is found in the catalog (see `plan`), so a new module cannot be missed. */
const EXTERNAL_ITEM_COLUMNS: ReadonlySet<string> = new Set(['resources.leases', 'trace.trace']);

const tbl = (ns: string, collection: string): string => `${ns}__${collection}`;
const q = (name: string): string => `"${name.replace(/"/g, '""')}"`;
/** The migration refuses on every live status, `unknown` included (a run whose process is not known to be gone is still live). */
const ACTIVE_RUN_STATUSES: string[] = [...CONTRACT_ACTIVE_RUN_STATUSES];

export interface MigrateOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Do everything inside the transaction and the checks, then roll back; no backup, no map file, no file is written. */
  dryRun?: boolean;
  /** Extra folders that hold workspace meta files (`.kimbiseo/*.json` below them, or `*.json` in them). */
  workspaceDirs?: string[];
  /**
   * Rewrite only files inside the state folder. For a restored copy: its database still names the run folders and workspaces of the
   * original, which must not be touched. Files outside are counted as skipped.
   */
  homeFilesOnly?: boolean;
  /** Rewrite the files outside the state folder too (the run folders and workspaces the database names). Without this flag or `homeFilesOnly`, such files make the command refuse. */
  rewriteExternalFiles?: boolean;
  now?: () => Date;
  progress?: (line: string) => void;
}

export interface FileCount {
  scanned: number;
  /** Files that held at least one old id as a whole string (rewritten unless `dryRun`). */
  changed: number;
  /** Strings replaced. */
  strings: number;
  /** Files that could not be read as JSON: left untouched. */
  unreadable: string[];
}

export interface MigrateReport {
  dryRun: boolean;
  tasks: number;
  backup: string | null;
  mapFile: string | null;
  /** 1.1 columns converted, as `ns.collection.field`. */
  convertedColumns: string[];
  /** Values rewritten in 1.2 columns, by column. */
  rewritten: Record<string, number>;
  /** JSON strings replaced, by column. */
  jsonStrings: Record<string, number>;
  /** References to a task that does not exist: counted, and set to null (nullable columns only). */
  dangling: Record<string, number>;
  modules: string[];
  files: { outbox: FileCount; runs: FileCount; workspaces: FileCount; /** Files outside the state folder that were left alone (`homeFilesOnly`). */ skipped: number };
  /** Every check of the spec and whether it held. */
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

class Rollback extends Error {}

/** Replaces every string that equals an old task id, at any depth, by the number. Keys are not touched. */
export function rewriteJson(v: unknown, map: ReadonlyMap<string, string>, hits: { n: number }): unknown {
  if (typeof v === 'string') {
    const n = map.get(v);
    if (n === undefined) return v;
    hits.n++;
    return n;
  }
  if (Array.isArray(v)) return v.map((x) => rewriteJson(x, map, hits));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = k === 'policyAsk' ? rewritePolicyAsk(x, map, hits) : rewriteJson(x, map, hits);
    return out;
  }
  return v;
}

/** A policy ask names its hold by `key` = `<taskId>:field:hash`: the id part goes through the map like the hold's own key does. */
function rewritePolicyAsk(v: unknown, map: ReadonlyMap<string, string>, hits: { n: number }): unknown {
  const base = rewriteJson(v, map, hits);
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return base;
  const o = base as Record<string, unknown>;
  if (typeof o.key !== 'string') return base;
  const i = o.key.indexOf(':');
  const n = i > 0 ? map.get(o.key.slice(0, i)) : undefined;
  if (n === undefined) return base;
  hits.n++;
  return { ...o, key: n + o.key.slice(i) };
}

/** Counts the strings of a value that equal an old task id. */
function countKeys(v: unknown, map: ReadonlyMap<string, string>): number {
  const hits = { n: 0 };
  rewriteJson(v, map, hits);
  return hits.n;
}

async function tableExists(db: Q, name: string): Promise<boolean> {
  const r = await db.query<{ ok: string | null }>(`SELECT to_regclass($1)::text AS ok`, [`public.${q(name)}`]);
  return r.rows[0]?.ok != null;
}

async function columnType(db: Q, table: string, column: string): Promise<string | null> {
  const r = await db.query<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2 AND attnum > 0 AND NOT attisdropped`, [`public.${q(table)}`, column]);
  return r.rows[0]?.type ?? null;
}

interface Plan {
  /** 1.1 columns that exist in this database. */
  intCols: Array<{ ns: string; collection: string; field: string; table: string; nullable: boolean }>;
  /** 1.2 columns that exist. */
  textCols: Array<(typeof TEXT_COLUMNS)[number] & { table: string }>;
  /** Modules whose schema row is moved. */
  modules: string[];
  tasksTable: string;
}

/** Reads the database and decides what to convert; throws MigrationRefused for every refusal of spec step 1 that the database decides. */
async function plan(db: Q): Promise<Plan> {
  const p: Plan = { intCols: [], textCols: [], modules: [], tasksTable: tbl('ledger', 'tasks') };
  if (!(await tableExists(db, p.tasksTable))) throw new MigrationRefused('this database has no ledger tasks table: nothing to migrate');
  let already = 0;
  let old = 0;
  for (const [ns, cols] of Object.entries(TASK_ID_COLUMNS)) {
    for (const [collection, field] of cols) {
      const table = tbl(ns, collection);
      if (!(await tableExists(db, table))) continue;
      const type = await columnType(db, table, field);
      if (type === null) continue;
      if (type === 'bigint') already++;
      else old++;
      const nullable = (await db.query<{ n: boolean }>(`SELECT NOT attnotnull AS n FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2`, [`public.${q(table)}`, field])).rows[0]?.n ?? false;
      p.intCols.push({ ns, collection, field, table, nullable: field === 'id' ? false : nullable });
    }
  }
  if (already > 0 && old === 0) throw new MigrationRefused('the task id columns are already integers: this database is migrated');
  if (already > 0) throw new MigrationRefused(`${already} task id column(s) are integers and ${old} are still text: the database is in a state this command does not know; restore a backup`);
  for (const c of TEXT_COLUMNS) {
    const table = tbl(c.ns, c.collection);
    if ((await tableExists(db, table)) && (await columnType(db, table, c.field)) !== null) p.textCols.push({ ...c, table });
  }
  // Every `<module>__trace_outbox` table of the catalog (not a fixed list): a module added later is not missed.
  const outboxes = await db.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE '%\\_\\_trace\\_outbox' ORDER BY table_name`);
  for (const t of outboxes.rows) {
    if ((await columnType(db, t.table_name, 'taskId')) === null) continue;
    p.textCols.push({ ns: t.table_name.slice(0, -'__trace_outbox'.length), collection: 'trace_outbox', field: 'taskId', kind: 'plain', table: t.table_name });
  }
  // Modules: exactly the version before this change. A namespace without tables never ran: skipped.
  for (const [ns, v] of Object.entries(BEFORE)) {
    const has = p.intCols.some((c) => c.ns === ns);
    const schemaTable = tbl(ns, '_schema');
    const row = (await tableExists(db, schemaTable)) ? (await db.query<{ version: number }>(`SELECT version FROM ${q(schemaTable)} WHERE id = $1`, [ns])).rows[0] : undefined;
    if (!has && row === undefined) continue;
    if (row === undefined) throw new MigrationRefused(`module ${ns} has tables but no version row; start the previous program version once to bring it up first`);
    if (Number(row.version) !== v.from) {
      throw new MigrationRefused(`module ${ns} data is version ${row.version} but this command needs exactly ${v.from}: its pending steps would be skipped; start the previous program version once to bring it up first`);
    }
    p.modules.push(ns);
  }
  if (!p.modules.includes('ledger')) throw new MigrationRefused('the ledger has no version row: nothing to migrate');
  return p;
}

async function refuseActiveRuns(db: Q): Promise<void> {
  const t = tbl('sessions', 'runs');
  if (!(await tableExists(db, t))) return;
  const r = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(t)} WHERE status = ANY($1::text[])`, [ACTIVE_RUN_STATUSES]);
  const n = r.rows[0]?.n ?? 0;
  if (n > 0) throw new MigrationRefused(`${n} run(s) are active (${ACTIVE_RUN_STATUSES.join(', ')}); stop the server and let them end or cancel them first`);
}

async function jsonColumns(db: Q): Promise<Array<{ table: string; column: string; pk: string }>> {
  const r = await db.query<{ table_name: string; column_name: string }>(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'jsonb' ORDER BY table_name, column_name`);
  const out: Array<{ table: string; column: string; pk: string }> = [];
  for (const c of r.rows) {
    const pk = (await columnType(db, c.table_name, 'seq')) !== null ? 'seq' : (await columnType(db, c.table_name, 'id')) !== null ? 'id' : null;
    if (pk !== null) out.push({ table: c.table_name, column: c.column_name, pk });
  }
  return out;
}

async function rowCounts(db: Q): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const r = await db.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
  for (const t of r.rows) out.set(t.table_name, Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(t.table_name)}`)).rows[0]?.n ?? 0));
  return out;
}

// ---- files outside the database ---------------------------------------------------------------------------------

function emptyCount(): FileCount {
  return { scanned: 0, changed: 0, strings: 0, unreadable: [] };
}

/** Rewrites one JSON file by the rule of decision 6. `write` false counts only. Returns the strings replaced (0: file untouched). */
function rewriteFile(file: string, map: ReadonlyMap<string, string>, count: FileCount, write: boolean): number {
  count.scanned++;
  let text: string;
  let doc: unknown;
  try {
    text = readFileSync(file, 'utf8');
    doc = JSON.parse(text);
  } catch {
    count.unreadable.push(file);
    return 0;
  }
  const hits = { n: 0 };
  const next = rewriteJson(doc, map, hits);
  if (hits.n === 0) return 0;
  count.changed++;
  count.strings += hits.n;
  if (write) {
    const indent = /^\{\r?\n( +)"/.exec(text)?.[1]?.length ?? 0;
    const tmp = `${file}.migrate-tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, indent > 0 ? indent : undefined) + (text.endsWith('\n') ? '\n' : ''));
    renameSync(tmp, file);
  }
  return hits.n;
}

/** Files a rewritten value could still name: the number of old ids left as whole strings (for the final check). */
function countKeysInFile(file: string, map: ReadonlyMap<string, string>): number {
  try {
    return countKeys(JSON.parse(readFileSync(file, 'utf8')), map);
  } catch {
    return 0;
  }
}

function jsonFilesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/** The meta files of kept workspaces: `<root>/.kimbiseo/*.json` (git-clone, git-worktree) and `<stateDir>/*.json` (p4). */
function workspaceFiles(loaded: LoadedConfig, extra: string[]): string[] {
  const roots = new Set<string>();
  const add = (d: unknown): void => {
    if (typeof d === 'string' && d !== '') roots.add(resolve(d));
  };
  for (const e of loaded.plugins.plugins) {
    const o = (e.options ?? {}) as Record<string, unknown>;
    add(o.root);
    add(o.stateDir);
    add(o.dir);
  }
  add(loaded.config.workDir ?? join(loaded.home, 'work'));
  add(join(loaded.home, 'work', 'workspace-p4'));
  for (const d of extra) add(d);
  const files = new Set<string>();
  for (const r of roots) {
    if (!existsSync(r)) continue;
    for (const f of jsonFilesIn(join(r, '.kimbiseo'))) files.add(f);
    for (const f of jsonFilesIn(r)) files.add(f);
    // One level of folders below a root (a work folder that holds one root per workspace plugin).
    try {
      for (const n of readdirSync(r)) {
        const sub = join(r, n);
        if (statSync(sub).isDirectory() && n !== '.kimbiseo') {
          for (const f of jsonFilesIn(join(sub, '.kimbiseo'))) files.add(f);
          for (const f of jsonFilesIn(sub)) files.add(f);
        }
      }
    } catch {
      // unreadable folder: skipped
    }
  }
  return [...files];
}

// ---- the migration ----------------------------------------------------------------------------------------------

export async function migrateTaskIds(opts: MigrateOptions = {}): Promise<MigrateReport> {
  const say = opts.progress ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const loaded = loadConfig({ ...(opts.home ? { home: opts.home } : {}), ...(opts.env ? { env: opts.env } : {}) });
  const { dataDir } = resolveStorage(loaded);
  const dryRun = opts.dryRun === true;

  // 1. Refuse: a running server.
  const info = readServerInfo(loaded.home);
  if (info.status === 'ok' && pidExists(info.info.pid)) throw new MigrationRefused(`the server (pid ${info.info.pid}) is running; stop it first`);
  if (!existsSync(dataDir)) throw new MigrationRefused(`there is no database at ${dataDir}`);
  const lockedMessage = (e: unknown): never => {
    if (e instanceof StorageLockedError) throw new MigrationRefused(`${e.message}; stop the server and every kim process first`);
    throw e;
  };

  // 1. Refuse: the database decides (read only).
  say('checking the database');
  if (opts.homeFilesOnly && opts.rewriteExternalFiles) throw new MigrationRefused('--home-files-only and --rewrite-external-files exclude each other');
  const homeRoot = resolve(loaded.home) + sep;
  const inScope = (f: string): boolean => resolve(f).toLowerCase().startsWith(homeRoot.toLowerCase()) || !!opts.rewriteExternalFiles;
  let outsideRunDirs: string[] = [];
  await withRawDatabase(loaded, async (db) => {
    await plan(db);
    await refuseActiveRuns(db);
    const runsTable = tbl('sessions', 'runs');
    if (await tableExists(db, runsTable)) outsideRunDirs = (await db.query<{ runDir: string }>(`SELECT "runDir" FROM ${q(runsTable)} WHERE "runDir" IS NOT NULL AND "runDir" <> ''`)).rows.map((r) => r.runDir);
  }).catch(lockedMessage);
  // A restored copy names the run folders and workspaces of the original: rewriting them would change the original's files.
  const insideHome = (f: string): boolean => resolve(f).toLowerCase().startsWith(homeRoot.toLowerCase());
  const outside = [...outsideRunDirs.filter((d) => !insideHome(d)), ...workspaceFiles(loaded, opts.workspaceDirs ?? []).filter((f) => !insideHome(f))];
  if (outside.length > 0 && !opts.homeFilesOnly && !opts.rewriteExternalFiles) {
    throw new MigrationRefused(
      `${outside.length} run folder(s) or workspace file(s) named by this database lie outside the state folder (for example ${outside[0]}). If this is a restored copy, they belong to the original: use --home-files-only to leave them alone. If this is the real state folder, use --rewrite-external-files to rewrite them`,
    );
  }

  // 2. Backup (the same dump and configuration copy as the deploy backup).
  let backup: string | null = null;
  if (!dryRun) {
    say('writing a backup');
    backup = (await backupHome({ home: loaded.home, ...(opts.env ? { env: opts.env } : {}) })).dir;
  }

  const report: MigrateReport = {
    dryRun,
    tasks: 0,
    backup,
    mapFile: null,
    convertedColumns: [],
    rewritten: {},
    jsonStrings: {},
    dangling: {},
    modules: [],
    files: { outbox: emptyCount(), runs: emptyCount(), workspaces: emptyCount(), skipped: 0 },
    checks: [],
  };
  const check = (name: string, ok: boolean, detail: string): void => {
    report.checks.push({ name, ok, detail });
    if (!ok) throw new MigrationRefused(`check failed: ${name}: ${detail}`);
  };

  let runFiles: string[] = [];
  let map = new Map<string, string>();
  const stamp = now().toISOString().replace(/[-:]/g, '').replace('.', '');

  await withRawDatabase(loaded, async (db) => {
    try {
      await db.transaction(async (tx) => {
        const p = await plan(tx);
        await refuseActiveRuns(tx);
        report.modules = p.modules;
        const before = await rowCounts(tx);

        // 3. The map: oldId -> n by creation order, then by the old id.
        say('numbering the tasks');
        const tasks = (await tx.query<{ id: string }>(`SELECT id FROM ${q(p.tasksTable)} ORDER BY "createdAt", id`)).rows;
        report.tasks = tasks.length;
        map = new Map(tasks.map((t, i) => [t.id, String(i + 1)]));
        const decimal = tasks.find((t) => /^[0-9]+$/.test(t.id));
        if (decimal) throw new MigrationRefused(`task id ${decimal.id} is already a decimal number and cannot be told from a new number; this command does not handle it`);
        await tx.exec(`CREATE TEMP TABLE task_id_map (old text PRIMARY KEY, n bigint NOT NULL) ON COMMIT DROP`);
        for (let i = 0; i < tasks.length; i += 500) {
          const slice = tasks.slice(i, i + 500);
          await tx.query(
            `INSERT INTO task_id_map (old, n) VALUES ${slice.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2})`).join(', ')}`,
            slice.flatMap((t, j) => [t.id, i + j + 1]),
          );
        }

        // An external work item whose value is a decimal inside 1..N would read as a new task number after the migration: refuse and name it.
        const clash: string[] = [];
        for (const c of p.textCols) {
          if (!(EXTERNAL_ITEM_COLUMNS.has(`${c.ns}.${c.collection}`) || c.collection === 'trace_outbox')) continue;
          const vals = (await tx.query<{ v: string }>(`SELECT DISTINCT ${q(c.field)} AS v FROM ${q(c.table)} WHERE CASE WHEN ${q(c.field)} ~ '^[1-9][0-9]{0,17}$' THEN ${q(c.field)}::bigint <= $1 ELSE false END ORDER BY 1 LIMIT 20`, [tasks.length])).rows;
          if (vals.length > 0) clash.push(`${c.ns}.${c.collection}.${c.field}: ${vals.map((x) => x.v).join(', ')}`);
        }
        check('no external work item has a value inside the new task numbers 1..N', clash.length === 0, clash.length === 0 ? `none in 1..${tasks.length}` : `${clash.join('; ')} (these would read as task numbers; the owner decides what to do with them before the migration)`);

        // 4. Every 1.1 column: dangling references are counted and nulled (or the migration fails), the rest go through the map.
        say('rewriting the task references');
        for (const c of p.intCols) {
          const key = `${c.ns}.${c.collection}.${c.field}`;
          if (c.field === 'id') continue; // the primary key is converted last
          const dang = Number((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(c.table)} WHERE ${q(c.field)} IS NOT NULL AND ${q(c.field)} NOT IN (SELECT old FROM task_id_map)`)).rows[0]?.n ?? 0);
          if (dang > 0) {
            report.dangling[key] = dang;
            if (!c.nullable) throw new MigrationRefused(`${dang} row(s) of ${key} name a task that does not exist and the column cannot be empty; nothing was written`);
            await tx.exec(`UPDATE ${q(c.table)} SET ${q(c.field)} = NULL WHERE ${q(c.field)} IS NOT NULL AND ${q(c.field)} NOT IN (SELECT old FROM task_id_map)`);
          }
          const r = await tx.query(`UPDATE ${q(c.table)} t SET ${q(c.field)} = m.n::text FROM task_id_map m WHERE t.${q(c.field)} = m.old`);
          report.rewritten[key] = r.affectedRows ?? 0;
        }

        // 5. Every 1.2 column: task values go through the map, the others are kept.
        for (const c of p.textCols) {
          const key = `${c.ns}.${c.collection}.${c.field}`;
          const col = q(c.field);
          let sql: string;
          if (c.kind === 'plain') sql = `UPDATE ${q(c.table)} t SET ${col} = m.n::text FROM task_id_map m WHERE t.${col} = m.old`;
          else if (c.kind === 'task-owner') sql = `UPDATE ${q(c.table)} t SET ${col} = m.n::text FROM task_id_map m WHERE t.${col} = m.old AND t."ownerKind" = 'task'`;
          else if (c.kind === 'key-prefix') sql = `UPDATE ${q(c.table)} t SET ${col} = m.n::text || substr(t.${col}, length(m.old) + 1) FROM task_id_map m WHERE starts_with(t.${col}, m.old || ':')`;
          else if (c.kind === 'policy-subject') {
            // `policy:<action>:<taskId>:<field>:<hash>`: the id is the third part.
            const pre = `(length(split_part(t.${col}, ':', 1)) + length(split_part(t.${col}, ':', 2)) + 2)`;
            sql = `UPDATE ${q(c.table)} t SET ${col} = substr(t.${col}, 1, ${pre}) || m.n::text || substr(t.${col}, ${pre} + length(m.old) + 1) FROM task_id_map m WHERE starts_with(t.${col}, 'policy:') AND split_part(t.${col}, ':', 3) = m.old`;
          } else sql = `UPDATE ${q(c.table)} t SET ${col} = 'task:' || m.n::text FROM task_id_map m WHERE t.${col} = 'task:' || m.old`;
          const r = await tx.query(sql);
          report.rewritten[key] = r.affectedRows ?? 0;
        }

        // Every JSON column of every table: a string equal to an old task id becomes the number.
        say('rewriting the stored documents');
        const jcols = await jsonColumns(tx);
        for (const jc of jcols) {
          let last: string | null = null;
          let replaced = 0;
          for (;;) {
            const rows: Array<{ pk: string | number; v: unknown }> = (
              await tx.query<{ pk: string | number; v: unknown }>(
                `SELECT ${q(jc.pk)} AS pk, ${q(jc.column)} AS v FROM ${q(jc.table)} WHERE ${q(jc.column)} IS NOT NULL${last === null ? '' : ` AND ${q(jc.pk)} > $1`} ORDER BY ${q(jc.pk)} LIMIT 500`,
                last === null ? [] : [last],
              )
            ).rows;
            if (rows.length === 0) break;
            for (const row of rows) {
              const hits = { n: 0 };
              const next = rewriteJson(row.v, map, hits);
              if (hits.n > 0) {
                replaced += hits.n;
                await tx.query(`UPDATE ${q(jc.table)} SET ${q(jc.column)} = $1::jsonb WHERE ${q(jc.pk)} = $2`, [JSON.stringify(next), row.pk]);
              }
            }
            last = String(rows[rows.length - 1]!.pk);
          }
          if (replaced > 0) report.jsonStrings[`${jc.table}.${jc.column}`] = replaced;
        }

        // 6. The task numbers become the primary key, the 1.1 columns become bigint, and the identity starts after the last number.
        say('changing the column types');
        for (const c of p.intCols) {
          if (c.field === 'id') await tx.exec(`UPDATE ${q(c.table)} t SET id = m.n::text FROM task_id_map m WHERE t.id = m.old`);
        }
        for (const c of p.intCols) {
          await tx.exec(`ALTER TABLE ${q(c.table)} ALTER COLUMN ${q(c.field)} TYPE bigint USING ${q(c.field)}::bigint`);
          report.convertedColumns.push(`${c.ns}.${c.collection}.${c.field}`);
        }
        await tx.exec(`ALTER TABLE ${q(p.tasksTable)} ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (START WITH ${tasks.length + 1})`);

        // 7. The new schema version of every changed module.
        for (const ns of p.modules) {
          const v = BEFORE[ns]!;
          await tx.query(`UPDATE ${q(tbl(ns, '_schema'))} SET version = $1, "appliedAt" = $2, "appVersion" = $3 WHERE id = $4`, [v.to, now().toISOString(), v.appVersion, ns]);
        }

        // The ended runs' folders (spec.json, result.json) are read from the database while it can still be asked.
        const runsTable = tbl('sessions', 'runs');
        if (await tableExists(tx, runsTable)) {
          const rows = (await tx.query<{ runDir: string }>(`SELECT "runDir" FROM ${q(runsTable)} WHERE status <> ALL($1::text[])`, [ACTIVE_RUN_STATUSES])).rows;
          runFiles = rows.flatMap((r) => [join(r.runDir, 'spec.json'), join(r.runDir, 'result.json')]).filter((f) => existsSync(f));
        }

        // Checks, on the state this transaction would commit.
        say('checking');
        const after = await rowCounts(tx);
        const diffs = [...before].filter(([t, n]) => after.get(t) !== n).map(([t, n]) => `${t}: ${n} -> ${after.get(t) ?? 'gone'}`);
        check('row count of every table is equal before and after', diffs.length === 0 && before.size === after.size, diffs.join('; ') || `${before.size} tables`);
        const badRefs: string[] = [];
        for (const c of p.intCols) {
          if (c.field === 'id') continue;
          const n = Number((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(c.table)} WHERE ${q(c.field)} IS NOT NULL AND ${q(c.field)} NOT IN (SELECT id FROM ${q(p.tasksTable)})`)).rows[0]?.n ?? 0);
          if (n > 0) badRefs.push(`${c.ns}.${c.collection}.${c.field}: ${n}`);
        }
        const text = (c: (typeof p.textCols)[number]): string => (c.kind === 'key-prefix' ? `split_part(${q(c.field)}, ':', 1)` : c.kind === 'policy-subject' ? `split_part(${q(c.field)}, ':', 3)` : c.kind === 'wake-key' ? `substr(${q(c.field)}, 6)` : q(c.field));
        const guard = (c: (typeof p.textCols)[number]): string => (c.kind === 'task-owner' ? `AND "ownerKind" = 'task'` : c.kind === 'wake-key' ? `AND ${q(c.field)} LIKE 'task:%'` : c.kind === 'policy-subject' ? `AND ${q(c.field)} LIKE 'policy:%'` : '');
        const badText: string[] = [];
        const keysLeft: string[] = [];
        const keptExternal: Record<string, number> = {};
        for (const c of p.textCols) {
          const decimalOnly = `${text(c)} ~ '^[1-9][0-9]{0,17}$'`;
          // The cast only runs where the CASE says the value is a decimal (no reliance on the order of AND).
          const unknown = Number((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(c.table)} WHERE CASE WHEN ${decimalOnly} ${guard(c)} THEN ${text(c)}::bigint NOT IN (SELECT id FROM ${q(p.tasksTable)}) ELSE false END`)).rows[0]?.n ?? 0);
          // A decimal value that names no task in an external-work-item column is a work item of someone else: kept, counted, not a failure.
          if (unknown > 0 && (EXTERNAL_ITEM_COLUMNS.has(`${c.ns}.${c.collection}`) || c.collection === 'trace_outbox')) keptExternal[`${c.ns}.${c.collection}.${c.field}`] = unknown;
          else if (unknown > 0) badText.push(`${c.ns}.${c.collection}.${c.field}: ${unknown}`);
          const left = Number((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(c.table)} WHERE ${text(c)} IN (SELECT old FROM task_id_map) ${guard(c)}`)).rows[0]?.n ?? 0);
          if (left > 0) keysLeft.push(`${c.ns}.${c.collection}.${c.field}: ${left}`);
        }
        check('every non-null task reference of a task column names an existing task', badRefs.length === 0, badRefs.join('; ') || `${p.intCols.length - 1} columns`);
        check('every decimal value of a mixed column names an existing task', badText.length === 0, badText.join('; ') || `${p.textCols.length} columns${Object.keys(keptExternal).length > 0 ? `; kept as external work items: ${Object.entries(keptExternal).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}`);
        check('no old id is left in a mixed column, in blockedBy, wakeKey or policyHolds.key', keysLeft.length === 0, keysLeft.join('; ') || 'none left');
        let jsonLeft = 0;
        const jleft: string[] = [];
        for (const jc of jcols) {
          let last: string | null = null;
          for (;;) {
            const rows: Array<{ pk: string | number; v: unknown }> = (
              await tx.query<{ pk: string | number; v: unknown }>(
                `SELECT ${q(jc.pk)} AS pk, ${q(jc.column)} AS v FROM ${q(jc.table)} WHERE ${q(jc.column)} IS NOT NULL${last === null ? '' : ` AND ${q(jc.pk)} > $1`} ORDER BY ${q(jc.pk)} LIMIT 500`,
                last === null ? [] : [last],
              )
            ).rows;
            if (rows.length === 0) break;
            for (const row of rows) {
              const n = countKeys(row.v, map);
              if (n > 0) {
                jsonLeft += n;
                jleft.push(`${jc.table}.${jc.column}`);
              }
            }
            last = String(rows[rows.length - 1]!.pk);
          }
        }
        check('no map key is left in any JSON value as a whole string', jsonLeft === 0, jsonLeft === 0 ? 'none left' : [...new Set(jleft)].join('; '));
        const types = await Promise.all(p.intCols.map(async (c) => ((await columnType(tx, c.table, c.field)) === 'bigint' ? null : `${c.ns}.${c.collection}.${c.field}`)));
        check('every task id column is bigint', types.every((t) => t === null), types.filter(Boolean).join('; ') || `${p.intCols.length} columns`);
        const versions = await Promise.all(p.modules.map(async (ns) => Number((await tx.query<{ version: number }>(`SELECT version FROM ${q(tbl(ns, '_schema'))} WHERE id = $1`, [ns])).rows[0]?.version)));
        check('every changed module is at its new version', p.modules.every((ns, i) => versions[i] === BEFORE[ns]!.to), p.modules.map((ns, i) => `${ns} ${versions[i]}`).join(', '));

        // 8. The map file, written before the commit: a failure to write it undoes everything.
        if (!dryRun) {
          const dir = join(loaded.home, 'backups');
          mkdirSync(dir, { recursive: true });
          const file = join(dir, `task-id-map-${stamp}.json`);
          const tmp = `${file}.tmp`;
          writeFileSync(tmp, JSON.stringify({ formatVersion: 1, createdAt: now().toISOString(), tasks: tasks.length, map: Object.fromEntries(map) }, null, 2));
          renameSync(tmp, file);
          report.mapFile = file;
        }
        if (dryRun) throw new Rollback('dry run');
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }).catch(lockedMessage);

  // 9. The files outside the database (after the commit). A dry run only counts.
  say('rewriting the files outside the database');
  const write = !dryRun;
  const outbox = join(loaded.home, 'outbox');
  const skipped = [...runFiles, ...workspaceFiles(loaded, opts.workspaceDirs ?? [])].filter((f) => !inScope(f)).length;
  report.files.skipped = skipped;
  report.checks.push({ name: 'files outside the state folder left alone', ok: true, detail: skipped === 0 ? 'none' : `${skipped} file(s) skipped (--home-files-only)` });
  if (skipped > 0) say(`skipped ${skipped} file(s) outside the state folder (--home-files-only)`);
  runFiles = runFiles.filter(inScope);
  const wsFiles = workspaceFiles(loaded, opts.workspaceDirs ?? []).filter(inScope);
  for (const f of jsonFilesIn(outbox)) rewriteFile(f, map, report.files.outbox, write);
  for (const f of runFiles) rewriteFile(f, map, report.files.runs, write);
  for (const f of wsFiles) rewriteFile(f, map, report.files.workspaces, write);
  if (write) {
    let left = 0;
    for (const f of [...jsonFilesIn(outbox), ...runFiles, ...wsFiles]) left += countKeysInFile(f, map);
    report.checks.push({ name: 'no map key is left in the files outside the database as a whole string', ok: left === 0, detail: left === 0 ? 'none left' : `${left} left` });
    if (left > 0) throw new MigrationRefused(`the database is migrated but ${left} old id(s) are left in files outside it; the backup is ${backup}`);
  }
  return report;
}
