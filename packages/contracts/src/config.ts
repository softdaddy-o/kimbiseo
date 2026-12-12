import type { z } from 'zod';

export interface ConfigProblem {
  file: string;
  /** Dotted path of the field, or empty for the whole file. */
  field: string;
  reason: string;
}

/** A configuration file that cannot be used. Says where and why, for every problem found. */
export class ConfigError extends Error {
  override name = 'ConfigError';
  constructor(public readonly problems: ConfigProblem[]) {
    super(formatProblems(problems));
  }
}

export function formatProblems(problems: ConfigProblem[]): string {
  return problems.map((p) => `${p.file}${p.field ? `: ${p.field}` : ''}: ${p.reason}`).join('\n');
}

export function zodProblems(file: string, error: z.ZodError): ConfigProblem[] {
  return error.issues.map((i) => ({ file, field: i.path.join('.'), reason: i.message }));
}

/** Parses JSON text; a syntax error becomes a problem with the position when the runtime reports one. */
export function parseJsonFile(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ConfigError([{ file, field: '', reason: `not valid JSON: ${(e as Error).message}` }]);
  }
}

// ---------------------------------------------------------------------------------------------
// Versions of configuration files (09 4.18). Every file has a top-level `schemaVersion`.

import { FORMAT_VERSIONS, VersionError, checkVersion, migrateDoc } from './version.js';
import type { MigrationStep } from './version.js';

/** The ordered steps that bring any configuration file to the current version. Step 0 -> 1 adds the version to files written before there was one. */
export const CONFIG_MIGRATIONS: ReadonlyArray<MigrationStep> = [
  { from: 0, to: 1, name: 'add schemaVersion', run: (d) => ({ schemaVersion: 1, ...d }) },
];

/**
 * `machines.json` has its own version (`FORMAT_VERSIONS.machines`). Version 0 (no version) and 1 put `project -> workspace` directly under each machine;
 * version 2 puts it under `workspaces` next to `link`, `maxRuns` and `providers`; version 3 adds `runner` and changes nothing else, so a version 2 file only gets the new number. Done in memory, like every configuration upgrade: the file on disk is
 * rewritten (after a copy) only by `kim config migrate`. A file that is newer than this program is refused, so an older program never misreads it.
 */
export function upgradeMachinesDoc(file: string, raw: unknown): { doc: unknown; migrated: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { doc: raw, migrated: false };
  const found = (raw as Record<string, unknown>).schemaVersion;
  const check = checkVersion(found, FORMAT_VERSIONS.machines);
  if (check.status === 'invalid') throw new ConfigError([{ file, field: 'schemaVersion', reason: 'must be a whole number' }]);
  if (check.status === 'newer') {
    throw new ConfigError([{ file, field: 'schemaVersion', reason: `is ${check.found}; this program reads up to ${FORMAT_VERSIONS.machines}. It was written by a newer version.` }]);
  }
  if (check.status === 'current') return { doc: raw, migrated: false };
  const doc = raw as Record<string, unknown>;
  // Version 2 differs from 3 by the number only. An explicit test, so that a later format cannot send a version 2 file down the version 1 step below.
  if (found === 2) return { doc: { ...doc, schemaVersion: FORMAT_VERSIONS.machines }, migrated: true };
  const machines = doc.machines;
  if (machines !== undefined && (typeof machines !== 'object' || machines === null || Array.isArray(machines))) return { doc: raw, migrated: false };
  const upgraded: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries((machines ?? {}) as Record<string, unknown>)) {
    // A machine that is not an object is left as it is: the schema names the problem.
    upgraded[id] = entry && typeof entry === 'object' && !Array.isArray(entry) ? { workspaces: entry } : entry;
  }
  return { doc: { ...doc, schemaVersion: FORMAT_VERSIONS.machines, machines: upgraded }, migrated: true };
}

/**
 * Reads the version of a parsed configuration file and brings it to the current one in memory (the file on disk is not
 * touched; `kim config migrate` does that later). A newer or malformed version is refused with the file name.
 * A value that is not an object is returned as it is, so the file's own schema can say what is wrong.
 */
export function upgradeConfigDoc(file: string, raw: unknown): { doc: unknown; migrated: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { doc: raw, migrated: false };
  const found = (raw as Record<string, unknown>).schemaVersion;
  const check = checkVersion(found, FORMAT_VERSIONS.config);
  if (check.status === 'invalid') throw new ConfigError([{ file, field: 'schemaVersion', reason: 'must be a whole number' }]);
  if (check.status === 'newer') {
    throw new ConfigError([{ file, field: 'schemaVersion', reason: `is ${check.found}; this program reads up to ${FORMAT_VERSIONS.config}. It was written by a newer version.` }]);
  }
  if (check.status === 'current') return { doc: raw, migrated: false };
  try {
    return { doc: migrateDoc(raw as Record<string, unknown>, check.found as number, CONFIG_MIGRATIONS, FORMAT_VERSIONS.config), migrated: true };
  } catch (e) {
    if (e instanceof VersionError) throw new ConfigError([{ file, field: 'schemaVersion', reason: e.message }]);
    throw e;
  }
}
