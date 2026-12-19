import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ConfigError, FORMAT_VERSIONS, migrateReclaimable, parseJsonFile, upgradeConfigDoc, upgradeMachinesDoc } from '@kimbiseo/contracts';
import { defaultConfigDir, defaultHome } from './config.js';

export interface MigrateOptions {
  home?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Report only; change nothing. */
  dryRun?: boolean;
  now?: () => Date;
}

export interface MigrateResult {
  /** Files that were (or, in a dry run, would be) rewritten to the current schemaVersion. */
  migrated: string[];
  /** Files that were already current. */
  current: number;
  /** Files that could not be read or are newer than this program; nothing is changed when this is not empty. */
  problems: Array<{ file: string; reason: string }>;
  /** The folder that holds the copies of the files before they were rewritten, or null. */
  backupDir: string | null;
  schemaVersion: number;
}

/** The pack files have their own versions and are not touched here. */
const skip = (name: string): boolean => name.startsWith('packs') || name.startsWith('.');

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir).sort()) {
    if (skip(n)) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (n.endsWith('.json')) out.push(p);
  }
  return out;
}

/**
 * Brings every configuration file to the current `schemaVersion` on disk (core 4.18). All files are checked first;
 * when one is unreadable or newer, nothing is written. The files are copied to `<home>/config-backups/<time>/` before they are rewritten.
 */
export function migrateConfigFiles(opts: MigrateOptions = {}): MigrateResult {
  const env = opts.env ?? process.env;
  const home = resolve(opts.home ?? defaultHome(env));
  const configDir = resolve(opts.configDir ?? defaultConfigDir(home, env));
  const result: MigrateResult = { migrated: [], current: 0, problems: [], backupDir: null, schemaVersion: FORMAT_VERSIONS.config };
  if (!existsSync(configDir)) return result;
  const plan: Array<{ file: string; doc: unknown }> = [];
  for (const file of walk(configDir)) {
    try {
      // machines.json has a version of its own (FORMAT_VERSIONS.machines), upgraded by its own steps.
      const upgrade = relative(configDir, file) === 'machines.json' ? upgradeMachinesDoc : upgradeConfigDoc;
      const upgraded = upgrade(file, parseJsonFile(file, readFileSync(file, 'utf8')));
      // A resource file's removed `reclaimable` becomes `reclaimMode` (lease-reclaim.md 7.3).
      const reclaim = relative(configDir, file).split(/[\\/]/)[0] === 'resources.d' ? migrateReclaimable(upgraded.doc) : null;
      const doc = reclaim ?? upgraded.doc;
      const migrated = upgraded.migrated || reclaim !== null;
      if (migrated) plan.push({ file, doc });
      else result.current++;
    } catch (e) {
      result.problems.push({ file, reason: e instanceof ConfigError ? (e.problems[0]?.reason ?? e.message) : (e as Error).message });
    }
  }
  result.migrated = plan.map((p) => p.file);
  if (result.problems.length > 0 || opts.dryRun || plan.length === 0) return result;
  const stamp = (opts.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(home, 'config-backups', stamp);
  for (const { file } of plan) {
    const to = join(backupDir, relative(configDir, file));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file, to);
  }
  // Each file is written beside itself and renamed over the original, so a reader never sees half a file.
  for (const { file, doc } of plan) {
    const tmp = `${file}.migrating`;
    writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    renameSync(tmp, file);
  }
  result.backupDir = backupDir;
  return result;
}
