import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { FORMAT_VERSIONS, SCHEMA_VERSIONS, checkVersion, isBackupable, monotonicClock, nullLogger, readSchemaVersion } from '@kimbiseo/contracts';
import { ConfigError } from '@kimbiseo/contracts';
import type { Logger, Storage } from '@kimbiseo/contracts';
import { loadRegistry } from '@kimbiseo/registry';
import { appVersion } from './app-version.js';
import { defaultHome, loadConfig } from './config.js';
import type { LoadedConfig } from './config.js';

export const DEFAULT_STORAGE_ID = 'main-db';

const BACKUP_FORMAT = 'kimbiseo-backup';
const MAX_CONFIG_BYTES = 32 * 1024 * 1024;

const ManifestSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  /** `formatVersion` from format 2 on. Format 1 called it `version`; the reader accepts both. */
  formatVersion: z.number().int().optional(),
  version: z.number().int().optional(),
  createdAt: z.string(),
  storagePlugin: z.string(),
  db: z.object({ file: z.string(), sha256: z.string(), bytes: z.number().int() }),
  config: z.object({ file: z.string(), sha256: z.string(), files: z.number().int() }),
  /** Format 2: the program that wrote the backup. */
  app: z.object({ version: z.string() }).optional(),
  /** Format 2: the engine and data format of the dump. */
  engine: z.object({ name: z.string(), format: z.string() }).optional(),
  /** Format 2: the `_schema` version of each module's data in the dump. */
  schemas: z.record(z.string(), z.number().int()).optional(),
});

const ConfigBundleSchema = z.object({
  version: z.number().int(),
  files: z.array(z.object({ path: z.string(), sha256: z.string(), base64: z.string() })),
});

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

export class BackupError extends Error {
  override name = 'BackupError';
}

function* walkFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walkFiles(p);
    else yield p;
  }
}

export interface StorageSettingsInput {
  home: string;
  /** `storagePlugin` and `dataDir` of kimbiseo.json. */
  storagePlugin?: string | undefined;
  dataDir?: string | undefined;
  /** The entries of plugins.json, which may carry `options.dataDir` for the storage plugin. */
  pluginEntries: ReadonlyArray<{ id: string; options?: Record<string, unknown> | undefined }>;
}

/**
 * The one place that decides which storage plugin and which data folder a host uses.
 * kimbiseo.json `dataDir` and a plugins.json `options.dataDir` for the storage plugin may each be given;
 * when both are given and name different folders, nothing starts, backs up or restores.
 */
export function storageSettings(i: StorageSettingsInput): { id: string; dataDir: string } {
  const id = i.storagePlugin ?? DEFAULT_STORAGE_ID;
  const fromConfig = i.dataDir === undefined ? undefined : resolve(i.dataDir);
  const declared = i.pluginEntries.find((e) => e.id === id && typeof e.options?.dataDir === 'string');
  const fromPlugins = declared ? resolve(declared.options?.dataDir as string) : undefined;
  if (fromConfig && fromPlugins && fromConfig.toLowerCase() !== fromPlugins.toLowerCase()) {
    throw new ConfigError([
      {
        file: 'kimbiseo.json / plugins.json',
        field: 'dataDir',
        reason: `kimbiseo.json dataDir is ${fromConfig} but plugins.json options.dataDir of "${id}" is ${fromPlugins}; keep only one`,
      },
    ]);
  }
  return { id, dataDir: fromConfig ?? fromPlugins ?? resolve(join(i.home, 'data', 'db')) };
}

/** The storage settings a host would use, resolved the way `createHost` resolves them. */
export function resolveStorage(loaded: LoadedConfig): { id: string; dataDir: string } {
  return storageSettings({ home: loaded.home, storagePlugin: loaded.config.storagePlugin, dataDir: loaded.config.dataDir, pluginEntries: loaded.plugins.plugins });
}

/** Opens the storage of a home the way a host would (and takes its exclusive lock). The caller closes it. For offline tools such as backup and `kim migrate task-ids`. */
export async function openHomeStorage(loaded: LoadedConfig, logger: Logger = nullLogger): Promise<{ id: string; storage: Storage }> {
  const r = await openStorage(loaded, logger);
  return { id: r.id, storage: r.storage };
}

async function openStorage(loaded: LoadedConfig, logger: Logger, extra: Record<string, unknown> = {}) {
  const { id, dataDir } = resolveStorage(loaded);
  const registry = await loadRegistry({
    explicit: loaded.plugins.plugins,
    pluginDirs: loaded.plugins.pluginDirs,
    dropInDir: join(loaded.home, 'plugins'),
    clock: monotonicClock(),
    logger,
    optionDefaults: { [id]: { dataDir, strictIndexes: loaded.config.strictIndexes } },
  });
  return registry.openStorage(id, extra);
}

export interface BackupOptions {
  home?: string;
  /** Folder to write the backup into; default is `backup.target` of the config, then `<home>/backups`. */
  to?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  now?: () => Date;
}

export interface BackupResult {
  dir: string;
  dbBytes: number;
  configFiles: number;
  warnings: string[];
}

/**
 * Writes one backup: a database dump (`dumpDataDir`) and the whole configuration folder, with checksums.
 * The database must not be in use by another process (the dump needs the exclusive lock).
 */
export async function backupHome(opts: BackupOptions = {}): Promise<BackupResult> {
  const loaded = loadConfig({ ...(opts.home ? { home: opts.home } : {}), ...(opts.env ? { env: opts.env } : {}) });
  const { id, storage } = await openStorage(loaded, opts.logger ?? nullLogger);
  try {
    return await backupFromStorage(loaded, id, storage, opts);
  } finally {
    await storage.close();
  }
}

/** The same backup, through a storage that is already open (the resident server holds the only handle on its database). */
export async function backupFromStorage(loaded: LoadedConfig, id: string, storage: Storage, opts: BackupOptions = {}): Promise<BackupResult> {
  const logger = opts.logger ?? nullLogger;
  const target = resolve(opts.to ?? loaded.config.backup?.target ?? join(loaded.home, 'backups'));
  const { dataDir } = resolveStorage(loaded);
  const warnings: string[] = [];
  if (parse(target).root.toLowerCase() === parse(dataDir).root.toLowerCase() && !loaded.config.backup?.target && !opts.to) {
    warnings.push(`backup target ${target} is on the same disk as the data; set backup.target to another disk`);
  } else if (parse(target).root.toLowerCase() === parse(dataDir).root.toLowerCase()) {
    warnings.push(`backup target ${target} is on the same disk as the data`);
  }

  {
    if (!isBackupable(storage)) throw new BackupError(`storage plugin ${id} cannot dump its data`);
    const engine = await storage.engineInfo();
    const schemas: Record<string, number> = {};
    for (const ns of Object.keys(SCHEMA_VERSIONS)) {
      const v = await readSchemaVersion(storage.namespace(ns), ns);
      if (v > 0) schemas[ns] = v;
    }
    const db = await storage.dumpDataDir();

    const files: Array<{ path: string; sha256: string; base64: string }> = [];
    let total = 0;
    if (existsSync(loaded.configDir)) {
      for (const file of walkFiles(loaded.configDir)) {
        const data = readFileSync(file);
        total += data.length;
        if (total > MAX_CONFIG_BYTES) throw new BackupError(`configuration folder is larger than ${MAX_CONFIG_BYTES} bytes; it should hold settings only`);
        files.push({ path: relative(loaded.configDir, file).split(sep).join('/'), sha256: sha256(data), base64: data.toString('base64') });
      }
    }
    const configJson = JSON.stringify({ version: 1, files });

    const now = (opts.now ?? (() => new Date()))();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '');
    const finalDir = join(target, `kimbiseo-${stamp}`);
    const partial = `${finalDir}.partial`;
    if (existsSync(finalDir)) throw new BackupError(`backup folder already exists: ${finalDir}`);
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'db.tar.gz'), db);
    writeFileSync(join(partial, 'config.json'), configJson);
    writeFileSync(
      join(partial, 'manifest.json'),
      JSON.stringify(
        {
          format: BACKUP_FORMAT,
          formatVersion: FORMAT_VERSIONS.backup,
          createdAt: now.toISOString(),
          app: { version: appVersion() },
          engine,
          schemas,
          storagePlugin: id,
          db: { file: 'db.tar.gz', sha256: sha256(db), bytes: db.length },
          config: { file: 'config.json', sha256: sha256(configJson), files: files.length },
        },
        null,
        2,
      ),
    );
    renameSync(partial, finalDir);
    logger.info('backup written', { event: 'server.backup.written', dir: finalDir, dbBytes: db.length, configFiles: files.length });
    return { dir: finalDir, dbBytes: db.length, configFiles: files.length, warnings };
  }
}

export interface RestoreOptions {
  home?: string;
  /** A backup folder written by `backupHome`. */
  from: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

export interface RestoreResult {
  home: string;
  dataDir: string;
  configFiles: number;
}

const isEmptyDir = (dir: string): boolean => !existsSync(dir) || (statSync(dir).isDirectory() && readdirSync(dir).length === 0);

/**
 * Restores a backup into an empty state folder: the configuration files, then the database.
 * Refuses, before writing anything, when the configuration folder or the data folder already has content.
 */
export async function restoreBackup(opts: RestoreOptions): Promise<RestoreResult> {
  const from = resolve(opts.from);
  const readIn = (name: string): Buffer => {
    const file = join(from, name);
    if (!existsSync(file)) throw new BackupError(`not a backup folder: ${from} has no ${name}`);
    return readFileSync(file);
  };
  const manifestRaw = readIn('manifest.json');
  const manifestDoc = JSON.parse(manifestRaw.toString('utf8')) as Record<string, unknown> | null;
  // The format version is read before the shape, so a newer backup is refused as newer, not as malformed.
  const head = manifestDoc && typeof manifestDoc === 'object' ? checkVersion(manifestDoc.formatVersion ?? manifestDoc.version, FORMAT_VERSIONS.backup) : null;
  if (head?.status === 'newer') throw new BackupError(`the backup in ${from} is format ${head.found}; this program reads up to ${FORMAT_VERSIONS.backup}. Restore it with a newer version.`);
  const manifest = ManifestSchema.safeParse(manifestDoc);
  if (!manifest.success) throw new BackupError(`unsupported backup manifest in ${from}: ${manifest.error.issues.map((i) => i.message).join('; ')}`);
  const m = manifest.data;
  const manifestVersion = m.formatVersion ?? m.version;
  const vcheck = checkVersion(manifestVersion, FORMAT_VERSIONS.backup);
  if (vcheck.status !== 'current' && vcheck.status !== 'older') throw new BackupError(`the backup in ${from} has no valid format version`);
  // The data in the backup must not be newer than this program: a newer module layout cannot be read. An older one is
  // migrated when the program starts, so it is restored as it is.
  for (const [ns, v] of Object.entries(m.schemas ?? {})) {
    const known = SCHEMA_VERSIONS[ns];
    if (known !== undefined && v > known) throw new BackupError(`the backup holds ${ns} data of version ${v}; this program reads up to ${known}. Restore it with a newer version.`);
  }
  const db = readIn(m.db.file);
  const configJson = readIn(m.config.file);
  if (sha256(db) !== m.db.sha256) throw new BackupError(`database dump in ${from} does not match its checksum`);
  if (sha256(configJson) !== m.config.sha256) throw new BackupError(`configuration bundle in ${from} does not match its checksum`);
  const bundle = ConfigBundleSchema.parse(JSON.parse(configJson.toString('utf8')));
  if (bundle.version > 1) throw new BackupError(`the configuration bundle in ${from} is version ${bundle.version}; this program reads up to 1`);

  const env = opts.env ?? process.env;
  const home = resolve(opts.home ?? defaultHome(env));
  const configDir = resolve(env.KIMBISEO_CONFIG_DIR ?? join(home, 'config'));
  if (!isEmptyDir(configDir)) throw new BackupError(`configuration folder is not empty: ${configDir}. Restore into an empty state folder.`);

  const writes: Array<{ file: string; data: Buffer }> = [];
  for (const f of bundle.files) {
    const clean = normalize(f.path);
    if (isAbsolute(clean) || clean.startsWith('..') || f.path.includes('\0')) throw new BackupError(`unsafe path in backup: ${f.path}`);
    const data = Buffer.from(f.base64, 'base64');
    if (sha256(data) !== f.sha256) throw new BackupError(`file ${f.path} in the backup does not match its checksum`);
    writes.push({ file: join(configDir, clean), data });
  }
  // Where the restored configuration says the data lives must be empty too, before anything is written.
  // The same function that starts the host and writes backups decides it.
  const staged = new Map(writes.map((w) => [relative(configDir, w.file).split(sep).join('/'), w.data]));
  const kimJson = readJson(staged.get('kimbiseo.json')) as { storagePlugin?: unknown; dataDir?: unknown } | undefined;
  const plugJson = readJson(staged.get('plugins.json')) as { plugins?: Array<{ id?: unknown; options?: Record<string, unknown> }> } | undefined;
  const planned = storageSettings({
    home,
    storagePlugin: typeof kimJson?.storagePlugin === 'string' ? kimJson.storagePlugin : undefined,
    dataDir: typeof kimJson?.dataDir === 'string' ? kimJson.dataDir : undefined,
    pluginEntries: (plugJson?.plugins ?? []).filter((e) => typeof e.id === 'string').map((e) => ({ id: e.id as string, options: e.options })),
  });
  if (planned.id !== m.storagePlugin) {
    throw new BackupError(`the backup holds a ${m.storagePlugin} database but the restored configuration uses storage ${planned.id}`);
  }
  if (!isEmptyDir(planned.dataDir)) throw new BackupError(`data folder is not empty: ${planned.dataDir}. Restore into an empty state folder.`);

  // Everything written from here is undone if the restore fails, so a failed restore can be retried.
  const configDirExisted = existsSync(configDir);
  const dataDirExisted = existsSync(planned.dataDir);
  const created: string[] = [];
  try {
    for (const w of writes) {
      mkdirSync(dirname(w.file), { recursive: true });
      writeFileSync(w.file, w.data);
      created.push(w.file);
    }
    mkdirSync(configDir, { recursive: true });

    const dumpFile = join(from, m.db.file);
    const loaded = loadConfig({ home, env });
    const resolved = resolveStorage(loaded);
    const { storage } = await openStorage(loaded, opts.logger ?? nullLogger, { restoreFrom: dumpFile });
    try {
      // A dump from another engine format is not loaded as it is; it must go through an export from the old program.
      if (m.engine && isBackupable(storage)) {
        const now = await storage.engineInfo();
        if (now.format !== m.engine.format) {
          throw new BackupError(`the backup was made with ${m.engine.format} but this program uses ${now.format}. Restore it with the older program, export the data, and import it here.`);
        }
      }
    } finally {
      await storage.close();
    }
    return { home, dataDir: resolved.dataDir, configFiles: writes.length };
  } catch (e) {
    for (const file of created) rmSync(file, { force: true });
    if (!configDirExisted) rmSync(configDir, { recursive: true, force: true });
    else removeEmptyDirs(configDir);
    if (!dataDirExisted) rmSync(planned.dataDir, { recursive: true, force: true });
    throw e;
  }
}

function removeEmptyDirs(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      removeEmptyDirs(p);
      if (readdirSync(p).length === 0) rmSync(p, { recursive: true, force: true });
    }
  }
}

function readJson(buf: Buffer | undefined): unknown {
  if (!buf) return undefined;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return undefined;
  }
}
