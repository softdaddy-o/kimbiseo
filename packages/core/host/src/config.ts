import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AccountsFileSchema, ConfigError, FORMAT_VERSIONS, MachinesFileSchema, ResourceDefSchema, ProfileBodySchema, upgradeConfigDoc, isSecretKey, parseJsonFile, zodProblems } from '@kimbiseo/contracts';
import type { AccountConfig, ConfigProblem, MachinesFile, ProfileBody, ResourceDef } from '@kimbiseo/contracts';
import { loadPluginsFile } from '@kimbiseo/registry';
import type { PluginsFile } from '@kimbiseo/registry';
import { PriceTableSchema } from '@kimbiseo/tokens';
import type { PriceTable } from '@kimbiseo/tokens';

/** A secret is never written in a config file; the file names where to find it. */
export const SecretRefSchema = z.object({ env: z.string().min(1) }).strict();

export const ConfigSchema = z
  .object({
    /** Format version of this file (09 4.18). */
    schemaVersion: z.literal(FORMAT_VERSIONS.config),
    server: z
      .object({
        /** Where clients reach the server (reserved: the server arrives with a later milestone). */
        address: z.string().min(1).optional(),
        bind: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /** Id of this machine in `machines.json`. Defaults to the host name. */
    machineId: z.string().min(1).optional(),
    dataDir: z.string().optional(),
    runDir: z.string().optional(),
    workDir: z.string().optional(),
    storagePlugin: z.string().optional(),
    backup: z
      .object({
        /** Folder `kim backup` writes into. Should be on another disk than the data. */
        target: z.string().min(1).optional(),
        /** How long scheduled backups are kept (reserved: scheduled backups arrive with M4). */
        keepDays: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
    retry: z
      .object({ baseSec: z.number().min(0).default(300), capSec: z.number().min(0).default(3600), maxAttempts: z.number().int().min(1).default(3) })
      .strict()
      .default({ baseSec: 300, capSec: 3600, maxAttempts: 3 }),
    receiptTimeoutSec: z.number().min(1).default(30),
    pollIntervalMs: z.number().int().min(10).default(500),
    strictIndexes: z.boolean().default(false),
  })
  .strict();
export type Config = z.infer<typeof ConfigSchema>;

export { ProfileBodySchema };
export type ProfileConfig = ProfileBody;
/** A profile file: the body plus the file's version. */
export const ProfileSchema = ProfileBodySchema.extend({ schemaVersion: z.literal(FORMAT_VERSIONS.config) }).strict();

// The resource file format lives in contracts (the `resource` slot); the host only reads the files.
export { ResourceDefSchema };
export type { ResourceDef };

export interface LoadedConfig {
  home: string;
  configDir: string;
  config: Config;
  /** Defaults overlaid with `profiles/*.json` (file name without `.json` is the profile name). */
  profiles: Record<string, ProfileConfig>;
  resources: ResourceDef[];
  /** Things that are allowed but probably wrong (a `gatedBy` that names no resource). */
  warnings: ConfigProblem[];
  /** `machines.json`: the default workspace per (machine, project). Empty when the file is absent. */
  machines: MachinesFile;
  plugins: PluginsFile;
  /** Accounts from `accounts/*.json` (core 4.15.16). */
  accounts: AccountConfig[];
  /** Prices from `prices.json`, overlaid on the shipped table; absent when the file is. */
  prices: PriceTable | undefined;
  /** Path of the topology file when one exists (loaded by `loadTopologyFile`). */
  topologyFile: string | null;
}

export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.KIMBISEO_HOME ?? join(homedir(), '.kimbiseo'));
}

export function defaultConfigDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.KIMBISEO_CONFIG_DIR ?? join(home, 'config'));
}

/** Finds string values that sit under a secret-looking key. Such a value belongs in the environment, not in a file. */
export function findPlainSecrets(file: string, value: unknown, path: string[] = []): ConfigProblem[] {
  const out: ConfigProblem[] = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...findPlainSecrets(file, v, [...path, String(i)])));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(k) && typeof v === 'string') {
        out.push({ file, field: [...path, k].join('.'), reason: `looks like a secret value; write a reference such as {"env": "NAME"} and keep the value in the environment` });
      } else out.push(...findPlainSecrets(file, v, [...path, k]));
    }
  }
  return out;
}

function readJson(file: string, problems: ConfigProblem[]): unknown {
  try {
    return parseJsonFile(file, readFileSync(file, 'utf8'));
  } catch (e) {
    if (e instanceof ConfigError) problems.push(...e.problems);
    else problems.push({ file, field: '', reason: (e as Error).message });
    return undefined;
  }
}

function parseWith<T>(file: string, raw: unknown, schema: z.ZodType<T>, problems: ConfigProblem[]): T | undefined {
  if (raw === undefined) return undefined;
  let doc: unknown;
  try {
    doc = upgradeConfigDoc(file, raw).doc;
  } catch (e) {
    if (e instanceof ConfigError) problems.push(...e.problems);
    else throw e;
    return undefined;
  }
  const parsed = schema.safeParse(doc);
  if (!parsed.success) {
    problems.push(...zodProblems(file, parsed.error));
    return undefined;
  }
  problems.push(...findPlainSecrets(file, raw));
  return parsed.data;
}

function jsonFilesIn(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
    .sort()
    .map((n) => join(dir, n));
}

export interface LoadConfigOptions {
  home?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Reads and validates every configuration file. All problems are collected and reported together, each
 * with the file, the field and the reason, so one start attempt shows everything to fix.
 */
export function loadConfig(opts: LoadConfigOptions = {}): LoadedConfig {
  const env = opts.env ?? process.env;
  const home = resolve(opts.home ?? defaultHome(env));
  const configDir = resolve(opts.configDir ?? defaultConfigDir(home, env));
  const problems: ConfigProblem[] = [];

  const mainFile = join(configDir, 'kimbiseo.json');
  const rawMain = existsSync(mainFile) ? readJson(mainFile, problems) : {};
  const config = parseWith(mainFile, rawMain, ConfigSchema, problems);

  const profiles: Record<string, ProfileConfig> = { ...defaultProfiles() };
  for (const file of jsonFilesIn(join(configDir, 'profiles'))) {
    const p = parseWith(file, readJson(file, problems), ProfileSchema, problems);
    if (p) {
      const { schemaVersion: _v, ...body } = p;
      profiles[basename(file, '.json')] = body;
    }
  }

  const resources: ResourceDef[] = [];
  const seen = new Map<string, string>();
  for (const file of jsonFilesIn(join(configDir, 'resources.d'))) {
    const parsedRes = parseWith(file, readJson(file, problems), ResourceDefSchema, problems);
    if (!parsedRes) continue;
    const { schemaVersion: _rv, ...r } = parsedRes;
    const earlier = seen.get(r.id);
    if (earlier) problems.push({ file, field: 'id', reason: `resource id "${r.id}" is already defined in ${earlier}` });
    seen.set(r.id, file);
    resources.push(r);
  }

  const warnings: ConfigProblem[] = [];
  for (const r of resources) {
    for (const g of r.gatedBy) {
      if (!resources.some((o) => o.id === g && o.enabled)) warnings.push({ file: join(configDir, 'resources.d'), field: `${r.id}.gatedBy`, reason: `names "${g}", which is not a registered resource; leases of ${r.id} will be refused (presence-unknown)` });
    }
  }

  const machinesFile = join(configDir, 'machines.json');
  const machines = (existsSync(machinesFile) ? parseWith(machinesFile, readJson(machinesFile, problems), MachinesFileSchema, problems) : undefined) ?? { schemaVersion: FORMAT_VERSIONS.config, machines: {} };

  const accounts: AccountConfig[] = [];
  const accountFiles = new Map<string, string>();
  for (const file of jsonFilesIn(join(configDir, 'accounts'))) {
    const parsedAcc = parseWith(file, readJson(file, problems), AccountsFileSchema, problems);
    if (!parsedAcc) continue;
    for (const a of parsedAcc.accounts) {
      const earlier = accountFiles.get(a.id);
      if (earlier) problems.push({ file, field: 'accounts', reason: `account id "${a.id}" is already defined in ${earlier}` });
      accountFiles.set(a.id, file);
      accounts.push(a);
    }
  }

  let prices: PriceTable | undefined;
  const pricesFile = join(configDir, 'prices.json');
  if (existsSync(pricesFile)) prices = parseWith(pricesFile, readJson(pricesFile, problems), PriceTableSchema, problems);

  let plugins: PluginsFile = { schemaVersion: FORMAT_VERSIONS.config, pluginDirs: [], plugins: [] };
  const pluginsFile = join(configDir, 'plugins.json');
  try {
    plugins = loadPluginsFile(pluginsFile);
    if (existsSync(pluginsFile)) problems.push(...findPlainSecrets(pluginsFile, JSON.parse(readFileSync(pluginsFile, 'utf8'))));
  } catch (e) {
    if (e instanceof ConfigError) problems.push(...e.problems);
    else throw e;
  }

  const topologyFile = join(configDir, 'kimbiseo.topology.json');

  if (problems.length > 0 || !config) throw new ConfigError(problems);
  return { home, configDir, config, profiles, resources, warnings, machines, plugins, accounts, prices, topologyFile: existsSync(topologyFile) ? topologyFile : null };
}

let cachedDefaults: Record<string, ProfileConfig> | undefined;

/** The profiles that ship with the host (a data file). */
export function defaultProfiles(): Record<string, ProfileConfig> {
  cachedDefaults ??= readDefaultProfiles(fileURLToPath(new URL('../profiles.default.json', import.meta.url)));
  return cachedDefaults;
}

/** Reads and checks a defaults file; a rejection names the file and the field like every other configuration file. */
export function readDefaultProfiles(file: string): Record<string, ProfileConfig> {
  const parsed = z
    .object({ schemaVersion: z.literal(FORMAT_VERSIONS.config), profiles: z.record(z.string(), ProfileBodySchema) })
    .safeParse(parseJsonFile(file, readFileSync(file, 'utf8')));
  if (!parsed.success) throw new ConfigError(zodProblems(file, parsed.error));
  return parsed.data.profiles;
}
