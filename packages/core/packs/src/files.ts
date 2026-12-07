import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ConfigError, FORMAT_VERSIONS, parseJsonFile, upgradeConfigDoc, zodProblems } from '@kimbiseo/contracts';

export interface PackPaths {
  /** The state folder (`KIMBISEO_HOME`): drop-in packs, the trash. */
  home: string;
  /** The settings folder: `packs.json`, `packs.lock.json`, `packs.values/`. */
  configDir: string;
}

export const packsFile = (p: PackPaths) => join(p.configDir, 'packs.json');
export const lockFile = (p: PackPaths) => join(p.configDir, 'packs.lock.json');
export const lockHistoryDir = (p: PackPaths, id: string) => join(p.configDir, 'packs.lock.history', id);
export const valuesPath = (p: PackPaths, id: string) => join(p.configDir, 'packs.values', `${id}.json`);
export const dropInDir = (p: PackPaths, id: string) => join(p.home, 'packs', id);
export const trashDir = (p: PackPaths) => join(p.home, '.trash');

/** Exactly one key says where a pack came from (packs.md 1.3). Any other form is refused. */
export const PackSourceSchema = z.union([
  z.object({ git: z.string().min(1) }).strict(),
  z.object({ package: z.string().min(1) }).strict(),
  z.object({ path: z.string().min(1) }).strict(),
]);
export type PackSource = z.infer<typeof PackSourceSchema>;

export const PackEntrySchema = z
  .object({
    id: z.string().min(1),
    /** Built-in packs (`packs/<id>/` of the repository) have no source. */
    source: PackSourceSchema.optional(),
    enabled: z.boolean().default(true),
    valuesFile: z.string().optional(),
  })
  .strict();
export type PackEntry = z.infer<typeof PackEntrySchema>;

export const PacksFileSchema = z.object({ schemaVersion: z.literal(FORMAT_VERSIONS.config), packs: z.array(PackEntrySchema).default([]) }).strict();
export type PacksFile = z.infer<typeof PacksFileSchema>;

export const LockEntrySchema = z
  .object({
    version: z.string(),
    source: PackSourceSchema.optional(),
    /** The commit a git source was resolved to; the only integrity device until tag signing (M10). */
    commit: z.string().optional(),
    integrity: z.string().optional(),
    installedAt: z.string(),
    permissions: z.object({ exec: z.array(z.string()), network: z.array(z.string()), files: z.array(z.string()) }).strict(),
  })
  .strict();
export type LockEntry = z.infer<typeof LockEntrySchema>;
export const LockFileSchema = z.object({ schemaVersion: z.literal(FORMAT_VERSIONS.config), packs: z.record(z.string(), LockEntrySchema).default({}) }).strict();
export type LockFile = z.infer<typeof LockFileSchema>;

export const ValuesFileSchema = z
  .object({
    schemaVersion: z.literal(FORMAT_VERSIONS.config),
    /** What each value means (JSON has no comments). Written by `init-values`, ignored when read. */
    descriptions: z.record(z.string(), z.string()).optional(),
    values: z.record(z.string(), z.unknown()).default({}),
    /** Values per host id of the placement; they override `values` on that host. */
    hosts: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  })
  .strict();
export type ValuesFile = z.infer<typeof ValuesFileSchema>;

function readDoc<T>(file: string, schema: z.ZodType<T>, empty: T): T {
  if (!existsSync(file)) return empty;
  const raw = parseJsonFile(file, readFileSync(file, 'utf8'));
  const parsed = schema.safeParse(upgradeConfigDoc(file, raw).doc);
  if (!parsed.success) throw new ConfigError(zodProblems(file, parsed.error));
  return parsed.data;
}

export function writeJson(file: string, doc: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
  renameSync(tmp, file);
}

export const readPacksFile = (p: PackPaths): PacksFile => readDoc(packsFile(p), PacksFileSchema, { schemaVersion: FORMAT_VERSIONS.config, packs: [] });
export const readLockFile = (p: PackPaths): LockFile => readDoc(lockFile(p), LockFileSchema, { schemaVersion: FORMAT_VERSIONS.config, packs: {} });
export const readValuesFile = (p: PackPaths, id: string): ValuesFile | null => (existsSync(valuesPath(p, id)) ? readDoc(valuesPath(p, id), ValuesFileSchema, { schemaVersion: FORMAT_VERSIONS.config, values: {}, hosts: {} }) : null);
export const writePacksFile = (p: PackPaths, f: PacksFile): void => writeJson(packsFile(p), f);
export const writeLockFile = (p: PackPaths, f: LockFile): void => writeJson(lockFile(p), f);
export const writeValuesFile = (p: PackPaths, id: string, f: ValuesFile): void => writeJson(valuesPath(p, id), f);
