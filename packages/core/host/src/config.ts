import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { estimateTokens } from '@kimbiseo/dispatcher';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { AccountsFileSchema, ChannelFileSchema, ConfigError, FORMAT_VERSIONS, MachinesFileSchema, PersonaFileSchema, ResourceDefSchema, MediaFileSchema, defaultMediaConfig, ProfileBodySchema, upgradeConfigDoc, upgradeMachinesDoc, isSecretKey, parseJsonFile, zodProblems } from '@kimbiseo/contracts';
import type { AccountConfig, ChannelFile, ConfigProblem, MediaConfig, MachinesFile, ProfileBody, ResourceDef } from '@kimbiseo/contracts';
import { loadPackLayer } from '@kimbiseo/packs';
import type { LayerRole, PackLayer } from '@kimbiseo/packs';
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
        /** Kept for older files; scheduled backups follow the hourly and daily retention of the server. */
        keepDays: z.number().int().min(1).optional(),
        /** Minutes between backups made by the resident server. Default 60; 0 turns them off. */
        everyMinutes: z.number().int().min(0).optional(),
        /** Days between the restore tests of the newest backup. Default 7; 0 turns them off. */
        restoreTestEveryDays: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
    retry: z
      .object({ baseSec: z.number().min(0).default(300), capSec: z.number().min(0).default(3600), maxAttempts: z.number().int().min(1).default(3) })
      .strict()
      .default({ baseSec: 300, capSec: 3600, maxAttempts: 3 }),
    /** The judgment batch (roadmap CH2b-2): how often and how many judgment runs the user sites may start. */
    judgment: z
      .object({
        /** Seconds between the start of one judgment run and the next. Default 10. */
        minGapSec: z.number().min(0).optional(),
        /** Judgment runs in 24 hours; at the cap the entries stay `new`. Default 200. */
        dailyMax: z.number().int().min(1).optional(),
        /** Judgment runs that may be started for one entry before it is given up. Default 3. */
        maxAttempts: z.number().int().min(1).optional(),
        /** Judgment runs that started and then failed that one entry may cause before it is given up. Default 6. */
        maxRunFailures: z.number().int().min(1).optional(),
        /** Seconds to wait after the first attempt on an entry (doubles each time). Default 60. */
        backoffBaseSec: z.number().min(0).optional(),
        /** The longest wait between two attempts on one entry, in seconds. Default 1800. */
        backoffMaxSec: z.number().min(0).optional(),
        /** Plugin id of the judgment engine; default: the first loaded one. */
        engine: z.string().min(1).optional(),
        /** How many recent exchanges of the author J1 reads (0 to 50). Default 12. */
        recentCount: z.number().int().min(0).max(50).optional(),
        /** Hours after which a `clarifying` entry with no follow-up is closed. Default 72. */
        clarifyExpireHours: z.number().min(1).optional(),
        /** Minutes between two runs of the wait site J3 (`judgmentMinGapMin`). Default 10. */
        waitMinGapMin: z.number().min(0).optional(),
        /** Runs of the wait site J3 in 24 hours (`judgmentDailyMax`), apart from the user sites' cap. Default 48. */
        waitDailyMax: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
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
  /** Notification and chat channels from `channels/*.json` (core-extensions 4.15.7): the file name without `.json` is the channel id. */
  channels: Array<{ id: string; file: string; doc: ChannelFile }>;
  /** `media.json` (media.md 2.3) with every default filled in. */
  media: MediaConfig;
  /** Prices from `prices.json`, overlaid on the shipped table; absent when the file is. */
  prices: PriceTable | undefined;
  /** Path of the topology file when one exists (loaded by `loadTopologyFile`). */
  topologyFile: string | null;
  /** What installed packs add (core defaults < pack layer < user files). Packs that failed are listed in `failures`; the start goes on. */
  packLayer: PackLayer;
  /** Display wording: the packs' message lists, then the user's `messages/*.json` on top. */
  messages: Record<string, string>;
  /** The built-in persona's layers 1 and 3 resolved (core-extensions 4.17.3), and the pack roles that loaded (4.17.4). */
  persona: PersonaLayers;
  /** Pack settings that a user file of the same name hides (the user file wins). */
  /** Overlapping keys (core 4.7): `by` is the layer that won, `over` the layer that lost. */
  shadowed: Array<{ kind: 'profile' | 'message' | 'persona' | 'judgmentPrompt'; name: string; by: 'user' | 'pack'; over: 'core' | 'pack'; pack: string }>;
}

/** The persona values after layers 1 (`persona.json`) and 3 (packs) are applied over the built-in persona. */
export interface PersonaLayers {
  /** Absent when no layer sets it: the built-in value applies. */
  name?: string;
  tone?: string;
  /** Pack instructions in pack order, then the `persona.json` files. */
  appended: string[];
  /** Site prompts that replace the built-in ones (the last pack that sets a site wins). */
  sitePrompts: Partial<Record<'inbox' | 'thread' | 'wait', string>>;
  roles: LayerRole[];
  /** From `persona.json` when it sets one. */
  recentCount?: number;
}

/**
 * Applies the persona layers (core-extensions 4.17.3, decided by code): name and tone built-in < packs (later wins) < `persona.json`;
 * site prompts built-in < packs (later wins), never changed by settings; appended instructions packs first, then settings. Every
 * value that loses is listed in `shadowed`.
 */
export function resolvePersonaLayers(layer: Pick<PackLayer, 'persona' | 'judgmentPrompts' | 'roles'>, file: { name?: string; tone?: string } | undefined, fileInstructions: string[], shadowed: LoadedConfig['shadowed']): PersonaLayers {
  const out: PersonaLayers = { appended: [], sitePrompts: {}, roles: [...layer.roles] };
  const owner: Record<string, string> = {};
  for (const p of layer.persona) {
    for (const key of ['name', 'tone'] as const) {
      const v = p[key];
      if (v === undefined) continue;
      shadowed.push({ kind: 'persona', name: key, by: 'pack', over: owner[key] ? 'pack' : 'core', pack: owner[key] ?? p.packId });
      out[key] = v;
      owner[key] = p.packId;
    }
    out.appended.push(...p.instructions);
  }
  for (const key of ['name', 'tone'] as const) {
    const v = file?.[key];
    if (v === undefined) continue;
    shadowed.push({ kind: 'persona', name: key, by: 'user', over: owner[key] ? 'pack' : 'core', pack: owner[key] ?? '' });
    out[key] = v;
  }
  out.appended.push(...fileInstructions);
  const siteOwner: Record<string, string> = {};
  for (const jp of layer.judgmentPrompts) {
    shadowed.push({ kind: 'judgmentPrompt', name: jp.site, by: 'pack', over: siteOwner[jp.site] ? 'pack' : 'core', pack: siteOwner[jp.site] ?? jp.packId });
    out.sitePrompts[jp.site] = jp.text;
    siteOwner[jp.site] = jp.packId;
  }
  return out;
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

function parseWith<T>(file: string, raw: unknown, schema: z.ZodType<T>, problems: ConfigProblem[], upgrade: typeof upgradeConfigDoc = upgradeConfigDoc): T | undefined {
  if (raw === undefined) return undefined;
  let doc: unknown;
  try {
    doc = upgrade(file, raw).doc;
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

/** `media.json` of the settings folder, checked; the defaults when there is no file. undefined: it has problems (added to `problems`). */
export function readMediaConfig(configDir: string, problems: ConfigProblem[]): MediaConfig | undefined {
  const file = join(configDir, 'media.json');
  return existsSync(file) ? parseWith(file, readJson(file, problems), MediaFileSchema, problems) : defaultMediaConfig();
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
  const packLayer = loadPackLayer({ home, configDir }, { hostId: env.KIMBISEO_HOST_ID ?? 'main' });
  const userProfileFiles = jsonFilesIn(join(configDir, 'profiles'));
  const userProfileNames = new Set(userProfileFiles.map((f) => basename(f, '.json')));
  const shadowed: LoadedConfig['shadowed'] = [];
  const packProfileOwner = new Map<string, string>();
  for (const pp of packLayer.profiles) {
    const parsedPack = ProfileSchema.safeParse(pp.doc);
    if (!parsedPack.success) {
      packLayer.failures.push({ packId: pp.packId, problems: zodProblems(pp.file, parsedPack.error) });
      continue;
    }
    if (userProfileNames.has(pp.name)) shadowed.push({ kind: 'profile', name: pp.name, by: 'user', over: 'pack', pack: pp.packId });
    else if (packProfileOwner.has(pp.name)) shadowed.push({ kind: 'profile', name: pp.name, by: 'pack', over: 'pack', pack: packProfileOwner.get(pp.name) as string });
    else if (pp.name in profiles) shadowed.push({ kind: 'profile', name: pp.name, by: 'pack', over: 'core', pack: pp.packId });
    packProfileOwner.set(pp.name, pp.packId);
    const { schemaVersion: _pv, ...body } = parsedPack.data;
    profiles[pp.name] = body;
  }
  for (const file of userProfileFiles) {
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

  const channels: LoadedConfig['channels'] = [];
  for (const file of jsonFilesIn(join(configDir, 'channels'))) {
    const doc = parseWith(file, readJson(file, problems), ChannelFileSchema, problems);
    const id = basename(file, '.json');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) problems.push({ file, field: 'id', reason: 'a channel file name uses lowercase letters, digits and dashes' });
    else if (doc) channels.push({ id, file, doc });
  }

  const warnings: ConfigProblem[] = [];
  for (const r of resources) {
    for (const g of r.gatedBy) {
      if (!resources.some((o) => o.id === g && o.enabled)) warnings.push({ file: join(configDir, 'resources.d'), field: `${r.id}.gatedBy`, reason: `names "${g}", which is not a registered resource; leases of ${r.id} will be refused (presence-unknown)` });
    }
  }

  const machinesFile = join(configDir, 'machines.json');
  const machinesRaw = existsSync(machinesFile) ? readJson(machinesFile, problems) : undefined;
  const machines = (machinesRaw !== undefined ? parseWith(machinesFile, machinesRaw, MachinesFileSchema, problems, upgradeMachinesDoc) : undefined) ?? { schemaVersion: FORMAT_VERSIONS.machines, machines: {} };
  for (const [id, m] of Object.entries((machinesRaw as { machines?: Record<string, { quietHours?: unknown } | null> } | undefined)?.machines ?? {})) {
    if (m?.quietHours !== undefined && machines.machines[id] && !machines.machines[id].quietHours) warnings.push({ file: machinesFile, field: `machines.${id}.quietHours`, reason: 'cannot be read, so the machine has no quiet hours (it needs `from` and `to` as HH:MM and `until` as YYYY-MM-DD)' });
  }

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

  const media = readMediaConfig(configDir, problems) ?? defaultMediaConfig();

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

  const messages: Record<string, string> = { ...packLayer.messages };
  for (const file of jsonFilesIn(join(configDir, 'messages'))) {
    const doc = parseWith(file, readJson(file, problems), z.object({ schemaVersion: z.literal(FORMAT_VERSIONS.config) }).catchall(z.string()), problems);
    if (doc) {
      for (const [k, v] of Object.entries(doc)) {
        if (k === 'schemaVersion') continue;
        if (k in packLayer.messages) shadowed.push({ kind: 'message', name: k, by: 'user', over: 'pack', pack: '' });
        messages[k] = v as string;
      }
    }
  }

  const personaFile = join(configDir, 'persona.json');
  const personaDoc = existsSync(personaFile) ? parseWith(personaFile, readJson(personaFile, problems), PersonaFileSchema, problems) : undefined;
  const personaInstructions: string[] = [];
  for (const rel of personaDoc?.instructions ?? []) {
    const p = resolve(configDir, rel);
    try {
      personaInstructions.push(readFileSync(p, 'utf8').trim());
    } catch (e) {
      problems.push({ file: personaFile, field: 'instructions', reason: `cannot read ${rel}: ${(e as Error).message}` });
    }
  }
  const persona = resolvePersonaLayers(packLayer, personaDoc, personaInstructions, shadowed);
  if (personaDoc?.recentCount !== undefined) {
    if (config?.judgment?.recentCount !== undefined && config.judgment.recentCount !== personaDoc.recentCount) shadowed.push({ kind: 'persona', name: 'recentCount', by: 'user', over: 'core', pack: '' });
    persona.recentCount = personaDoc.recentCount;
  }
  // Size budget (core-extensions 4.17.3): pack and settings additions together at most about 4K tokens. Over it the run still
  // starts (fail-open); the size is reported here so it can be seen before it costs.
  const additions = [...persona.appended, ...Object.values(persona.sitePrompts)].join('\n');
  const addTokens = estimateTokens(additions);
  if (addTokens > 4_000) warnings.push({ file: personaFile, field: 'persona', reason: `the persona additions of packs and settings are about ${addTokens} tokens, over the 4K budget; judgment runs still start, but each one carries them` });

  if (problems.length > 0 || !config) throw new ConfigError(problems);
  return { home, configDir, config, profiles, resources, warnings, machines, plugins, accounts, channels, media, prices, topologyFile: existsSync(topologyFile) ? topologyFile : null, packLayer, messages, persona, shadowed };
}

let cachedDefaults: Record<string, ProfileConfig> | undefined;

/** The profiles that ship with the host (a data file). */
export function defaultProfiles(): Record<string, ProfileConfig> {
  cachedDefaults ??= z
    .object({ schemaVersion: z.literal(FORMAT_VERSIONS.config), profiles: z.record(z.string(), ProfileBodySchema) })
    .parse(JSON.parse(readFileSync(new URL('../profiles.default.json', import.meta.url), 'utf8'))).profiles;
  return cachedDefaults;
}
