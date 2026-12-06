import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { FORMAT_VERSIONS } from '@kimbiseo/contracts';

const DAY = 24 * 3_600_000;
const MAX_BYTES = 32 * 1024 * 1024;
const NAME = /^config-(\d{8}T\d{9}Z)\.json$/;

export interface ConfigBackupFile {
  formatVersion: number;
  createdAt: string;
  /** Hash over the paths and contents of all files: a changed settings folder has a new hash. */
  contentHash: string;
  files: Array<{ path: string; sha256: string; base64: string }>;
}

export interface ConfigBackupResult {
  /** The file written, or null when nothing was due. */
  written: string | null;
  reason: 'changed' | 'daily' | 'first' | null;
  removed: string[];
}

function* walk(dir: string, skip: string | null): Generator<string> {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    // The backup target may sit inside the settings folder: its bundles are not settings, and counting them would change the hash on every write.
    if (skip !== null && resolve(p) === skip) continue;
    if (statSync(p).isDirectory()) yield* walk(p, skip);
    else yield p;
  }
}

export function readConfigFolder(configDir: string, exclude?: string): { files: ConfigBackupFile['files']; contentHash: string } {
  const files: ConfigBackupFile['files'] = [];
  let total = 0;
  if (existsSync(configDir)) {
    for (const f of walk(configDir, exclude ? resolve(exclude) : null)) {
      const data = readFileSync(f);
      total += data.length;
      if (total > MAX_BYTES) throw new Error('the settings folder is larger than ' + MAX_BYTES + ' bytes; it should hold settings only');
      files.push({ path: relative(configDir, f).split(sep).join('/'), sha256: createHash('sha256').update(data).digest('hex'), base64: data.toString('base64') });
    }
  }
  const h = createHash('sha256');
  for (const f of files) h.update(f.path + '\0' + f.sha256 + '\n');
  return { files, contentHash: h.digest('hex') };
}

const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace('.', '');

function listBackups(dir: string): Array<{ name: string; file: string }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => NAME.test(n))
    .sort()
    .map((name) => ({ name, file: join(dir, name) }));
}

function readHead(file: string): { createdAt: string; contentHash: string } | null {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as Partial<ConfigBackupFile>;
    if (typeof doc.formatVersion !== 'number' || doc.formatVersion > FORMAT_VERSIONS.configBackup) return null;
    return typeof doc.createdAt === 'string' && typeof doc.contentHash === 'string' ? { createdAt: doc.createdAt, contentHash: doc.contentHash } : null;
  } catch {
    return null;
  }
}

/**
 * Settings-only backup (core 4.8): one JSON bundle in `<target>/config/`, written when the folder changed and at least once a day,
 * keeping the newest `keep` (30). Cheap to call often: it writes nothing when nothing is due.
 */
export function backupConfigFolder(configDir: string, target: string, now: Date, keep = 30): ConfigBackupResult {
  const dir = join(target, 'config');
  const existing = listBackups(dir);
  const last = existing.length ? readHead(existing[existing.length - 1]!.file) : null;
  const { files, contentHash } = readConfigFolder(configDir, target);
  let reason: ConfigBackupResult['reason'] = null;
  if (!last) reason = 'first';
  else if (last.contentHash !== contentHash) reason = 'changed';
  else if (now.getTime() - Date.parse(last.createdAt) >= DAY) reason = 'daily';
  if (!reason) return { written: null, reason: null, removed: [] };
  mkdirSync(dir, { recursive: true });
  const name = `config-${stamp(now)}.json`;
  const file = join(dir, name);
  const body: ConfigBackupFile = { formatVersion: FORMAT_VERSIONS.configBackup, createdAt: now.toISOString(), contentHash, files };
  writeFileSync(file + '.partial', JSON.stringify(body));
  renameSync(file + '.partial', file);
  const all = listBackups(dir);
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const r of removed) rmSync(r.file, { force: true });
  return { written: file, reason, removed: removed.map((r) => r.name) };
}
