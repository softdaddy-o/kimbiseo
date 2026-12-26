import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type {
  Clock,
  Logger,
  Manifest,
  PluginContext,
  PluginPackageMeta,
  PluginSlot as Slot,
  Provider,
  ProviderCapabilities,
  ProviderLookup,
  ProviderPlugin,
  PolicyLookup,
  PolicyPlugin,
  PolicyPluginModule,
  ResourcePlugin,
  ResourcePluginLookup,
  ResourcePluginObject,
  Storage,
  StoragePlugin,
  TrackerLookup,
  TrackerPlugin,
  TrackerPluginModule,
  TransportKit,
  TransportPlugin,
  WorkspaceInstance,
  WorkspaceLookup,
  WorkspacePlugin,
  UsageLookup,
  JudgmentLookup,
  JudgmentPlugin,
  JudgmentEngine,
  ChannelKit,
  ChannelLookup,
  ChannelCapabilities,
  ChannelPlugin,
  SecretResolver,
  SecretsPlugin,
  MachineLink,
  MachineLinkLookup,
  MachineLinkPlugin,
  MediaStoreLookup,
  MediaStorePlugin,
  UsagePlugin,
  UsageReader,
} from '@kimbiseo/contracts';
import {
  API_VERSION_MAJOR,
  FORMAT_VERSIONS,
  ConfigError,
  ManifestSchema,
  PluginPackageMetaSchema,
  PluginSlot,
  parseJsonFile,
  upgradeConfigDoc,
  zodProblems,
} from '@kimbiseo/contracts';

/** The newest minor version of each slot API this host understands. A plugin asking for more only gets a warning. */
const HOST_API_MINOR = 1;

export const PluginEntrySchema = z
  .object({
    id: z.string().min(1),
    /** Optional. When given it must equal the slot the plugin declares. */
    slot: PluginSlot.optional(),
    package: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    enabled: z.boolean().default(true),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .refine((e) => !(e.package && e.path), { message: 'give package or path, not both' });

export const PluginsFileSchema = z.object({
  /** Format version of this file (09 4.18). */
  schemaVersion: z.literal(FORMAT_VERSIONS.config),
  /** Folders searched like the drop-in folder: one level below them is one plugin per folder. */
  pluginDirs: z.array(z.string().min(1)).default([]),
  plugins: z.array(PluginEntrySchema).default([]),
});
export type PluginEntry = z.infer<typeof PluginEntrySchema>;
export type PluginsFile = z.infer<typeof PluginsFileSchema>;

/** The built-in plugin list (data file shipped with this package). */
export function defaultPluginsFile(): PluginsFile {
  return PluginsFileSchema.parse(JSON.parse(readFileSync(new URL('../plugins.default.json', import.meta.url), 'utf8')));
}

/**
 * Reads `plugins.json`. A missing file is an empty declaration. Relative `path` and `pluginDirs` entries
 * are taken relative to the folder holding the file. The same id twice is a configuration error.
 */
export function loadPluginsFile(file: string): PluginsFile {
  return readPluginsFile(file).file;
}

/** Like `loadPluginsFile`, and tells whether the file was written before versions and was upgraded in memory. */
export function readPluginsFile(file: string): { file: PluginsFile; migrated: boolean } {
  if (!existsSync(file)) return { file: PluginsFileSchema.parse({ schemaVersion: FORMAT_VERSIONS.config }), migrated: false };
  const up = upgradeConfigDoc(file, parseJsonFile(file, readFileSync(file, 'utf8')));
  const parsed = PluginsFileSchema.safeParse(up.doc);
  if (!parsed.success) throw new ConfigError(zodProblems(file, parsed.error));
  const base = dirname(resolve(file));
  const seen = new Set<string>();
  const problems = [];
  for (const [i, e] of parsed.data.plugins.entries()) {
    if (seen.has(e.id)) problems.push({ file, field: `plugins.${i}.id`, reason: `plugin id "${e.id}" is declared twice` });
    seen.add(e.id);
  }
  if (problems.length) throw new ConfigError(problems);
  return {
    migrated: up.migrated,
    file: {
      schemaVersion: parsed.data.schemaVersion,
      pluginDirs: parsed.data.pluginDirs.map((d) => resolve(base, d)),
      plugins: parsed.data.plugins.map((e) => (e.path ? { ...e, path: resolve(base, e.path) } : e)),
    },
  };
}

export type Origin = 'builtin' | 'drop-in' | 'explicit';

export interface PluginRow {
  id: string;
  slot: Slot | null;
  origin: Origin;
  /** Package name, or the folder the plugin was loaded from. */
  location: string;
  version: string | null;
  apiVersion: string | null;
  enabled: boolean;
  /** `available`: contained in the repository, not on by default, not loaded (core 4.12). */
  status: 'loaded' | 'failed' | 'disabled' | 'available';
  /** True when the id is in the default list, which is the only truth for "on by default". */
  defaultOn: boolean;
  message?: string;
  /** A loaded provider whose manifest says that a judgment run with it can read files outside its folder. */
  judgmentReadsFiles?: boolean;
  /** Same-id plugins from other sources that lost to this one. */
  shadowed: Array<{ origin: Origin; location: string }>;
}

export interface Registry {
  providers: ProviderLookup;
  trackers: TrackerLookup;
  policies: PolicyLookup;
  /** Opens workspace plugins by id with the options of a `machines.json` entry. */
  workspaces: WorkspaceLookup;
  /** Resource plugins, found by the `plugin` kind of a resource file (or by plugin id). */
  resources: ResourcePluginLookup;
  /** Loaded usage readers (core 4.15.16). */
  usage: UsageLookup;
  /** Loaded judgment engines (core-extensions 4.17.3). */
  judgment: JudgmentLookup;
  /** Loaded channel plugins (core-extensions 4.15.7); each opens one channel per `channels/<id>.json`. */
  channels: ChannelLookup;
  /** Opens machine-link plugins by id with the options of a machine's `link` entry (machine-transport.md, section 1). */
  links: MachineLinkLookup;
  /** Opens `media-store` plugins by id under the store id and options of `config/media.json` (media.md 2.2). */
  mediaStores: MediaStoreLookup;
  /** The secret resolver (4.15.14): the loaded `secrets` plugins, asked in load order; the first value found wins. With none loaded, no secret resolves. */
  secrets: SecretResolver;
  /** Opens the storage plugin chosen by id (or the only one loaded). `extraOptions` win over configured options. */
  openStorage(id?: string, extraOptions?: Record<string, unknown>): Promise<{ id: string; storage: Storage }>;
  /** The transport kit of the plugin with this id. */
  openTransport(id: string): Promise<{ id: string; kit: TransportKit }>;
  /** Manifest of a loaded plugin, for tests and `kim plugin test`. */
  manifestOf(id: string): Manifest | undefined;
  list(): PluginRow[];
  /** Load failures of non-storage plugins (they are skipped; the host still starts). */
  failures: Array<{ id: string; slot: string; message: string }>;
}

export interface RegistryOptions {
  /** Layer 1 (lowest). Defaults to the shipped list; pass `[]` for none. */
  builtin?: PluginEntry[];
  /** `<KIMBISEO_HOME>/plugins`: every non-dot folder in it is a plugin folder. */
  dropInDir?: string;
  /** Extra folders searched in order, after the drop-in folder. */
  pluginDirs?: string[];
  /** Roots laid out as `<root>/<slot>/<name>` that hold the repository plugins. A plugin found there that is not in the default list is `available`. */
  availableDirs?: string[];
  /** Layer 3 (highest): the `plugins.json` entries. */
  explicit?: PluginEntry[];
  clock: Clock;
  logger: Logger;
  /** Host-supplied option defaults per plugin id. Options set by the user win. */
  optionDefaults?: Record<string, Record<string, unknown>>;
  /** Directory used to resolve `package` entries (defaults to this package's location). */
  resolveFrom?: string;
  /** Throw when a storage plugin cannot load (the host's behaviour). `kim plugin list` turns this off. */
  failOnStorage?: boolean;
}

interface Located {
  dir: string;
  meta: PluginPackageMeta;
  version: string | null;
  entryFile: string;
}

type Where = { kind: 'package'; spec: string } | { kind: 'dir'; dir: string };

interface Candidate {
  id: string;
  origin: Origin;
  where: Where;
  slot?: Slot | undefined;
  options: Record<string, unknown>;
}

const locationOf = (w: Where): string => (w.kind === 'package' ? w.spec : w.dir);

function readPackageJson(dir: string): { name?: string; version?: string; kimbiseo?: unknown } {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) throw new Error(`no package.json in ${dir}`);
  return JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string; kimbiseo?: unknown };
}

/** Reads and validates the `kimbiseo` field of the package.json in `dir`. */
export function readPluginMeta(dir: string): { meta: PluginPackageMeta; version: string | null } {
  const pkg = readPackageJson(dir);
  if (pkg.kimbiseo === undefined) throw new Error(`package.json in ${dir} has no "kimbiseo" field`);
  const parsed = PluginPackageMetaSchema.safeParse(pkg.kimbiseo);
  if (!parsed.success) {
    throw new Error(`invalid "kimbiseo" field in ${join(dir, 'package.json')}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  }
  return { meta: parsed.data, version: pkg.version ?? null };
}

function locate(where: Where, resolveFrom: string): Located {
  if (where.kind === 'dir') {
    const { meta, version } = readPluginMeta(where.dir);
    return { dir: where.dir, meta, version, entryFile: resolve(where.dir, meta.entry) };
  }
  const req = createRequire(pathToFileURL(resolve(resolveFrom, 'noop.js')).href);
  let dir = dirname(req.resolve(where.spec));
  for (;;) {
    const file = join(dir, 'package.json');
    if (existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as { name?: string }).name === where.spec) break;
    const up = dirname(dir);
    if (up === dir) throw new Error(`cannot find the package.json of ${where.spec}`);
    dir = up;
  }
  const { meta, version } = readPluginMeta(dir);
  return { dir, meta, version, entryFile: resolve(dir, meta.entry) };
}

/**
 * A provider instance may declare fewer abilities than its manifest (for example when a needed option is not set),
 * never more. Returns what is wrong, or null.
 */
export function capabilitiesOutsideManifest(inst: ProviderCapabilities, man: ProviderCapabilities): string | null {
  for (const k of ['structuredOutput', 'sessionId', 'resume', 'reportsCostUsd', 'hooks'] as const) {
    if (inst[k] !== man[k]) return k;
  }
  if (stableJson(inst.windows) !== stableJson(man.windows)) return 'windows';
  for (const k of Object.keys(man.enforces) as Array<keyof ProviderCapabilities['enforces']>) {
    if (inst.enforces[k] && !man.enforces[k]) return `enforces.${k}`;
  }
  const extra = inst.context.filter((i) => !man.context.includes(i));
  return extra.length ? `context: ${extra.join(', ')}` : null;
}

/** JSON with sorted object keys, so equal values compare equal whatever their property order. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function checkApiVersion(apiVersion: string, logger: Logger, id: string): void {
  const [major, minor] = apiVersion.split('.');
  if (major !== API_VERSION_MAJOR) throw new Error(`unsupported apiVersion ${apiVersion} (this host speaks major ${API_VERSION_MAJOR})`);
  if (Number(minor ?? 0) > HOST_API_MINOR) {
    logger.warn('plugin asks for a newer minor API; unknown optional abilities are ignored', { id, apiVersion });
  }
}

/** Plugin folders one level below `dir`, skipping names that start with a dot. */
function scanDir(dir: string): Array<{ name: string; dir: string }> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((n) => !n.startsWith('.'))
    .map((n) => ({ name: n, dir: join(dir, n) }))
    .filter((e) => statSync(e.dir).isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Gathers the three plugin sources, picks one plugin per id (explicit over drop-in over built-in),
 * and loads the chosen ones with a dynamic import. Only `storage` failures stop the start.
 */
export async function loadRegistry(opts: RegistryOptions): Promise<Registry> {
  const resolveFrom = opts.resolveFrom ?? dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const rows: PluginRow[] = [];
  const failures: Registry['failures'] = [];
  const providers = new Map<string, Provider>();
  const usageReaders = new Map<string, UsageReader>();
  const judgmentEngines = new Map<string, JudgmentEngine>();
  const channelKits = new Map<string, { kit: ChannelKit; capabilities: ChannelCapabilities }>();
  const secretResolvers: SecretResolver[] = [];
  const usageCatalog = new Map<string, { providers: string[]; windows: string[] }>();
  const storagePlugins = new Map<string, { plugin: StoragePlugin; options: Record<string, unknown> }>();
  const transportKits = new Map<string, TransportKit>();
  const workspacePlugins = new Map<string, { plugin: WorkspacePlugin; options: Record<string, unknown> }>();
  const workspaceInstances = new Map<string, WorkspaceInstance>();
  const resourcePlugins = new Map<string, ResourcePlugin>();
  const linkPlugins = new Map<string, { plugin: MachineLinkPlugin; options: Record<string, unknown> }>();
  const mediaStorePlugins = new Map<string, { plugin: MediaStorePlugin; options: Record<string, unknown> }>();
  const manifests = new Map<string, Manifest>();
  const trackers = new Map<string, TrackerPlugin>();
  const policies = new Map<string, PolicyPlugin>();
  const failOnStorage = opts.failOnStorage ?? true;

  const explicit = opts.explicit ?? [];
  const disabled = new Set(explicit.filter((e) => !e.enabled).map((e) => e.id));
  const overlays = new Map(explicit.filter((e) => !e.package && !e.path).map((e) => [e.id, e] as const));

  // Candidates per id in priority order.
  const byId = new Map<string, Candidate[]>();
  const add = (c: Candidate) => byId.set(c.id, [...(byId.get(c.id) ?? []), c]);
  const dropInFailures: PluginRow[] = [];

  for (const e of explicit) {
    if (!e.package && !e.path) continue;
    add({
      id: e.id,
      origin: 'explicit',
      where: e.path ? { kind: 'dir', dir: resolve(e.path) } : { kind: 'package', spec: e.package as string },
      slot: e.slot,
      options: e.options,
    });
  }
  const seenDirs = new Set<string>();
  for (const root of [opts.dropInDir, ...(opts.pluginDirs ?? [])]) {
    if (!root || seenDirs.has(resolve(root))) continue;
    seenDirs.add(resolve(root));
    for (const entry of scanDir(root)) {
      let id = entry.name;
      try {
        id = readPluginMeta(entry.dir).meta.id ?? entry.name;
      } catch (e) {
        dropInFailures.push({
          id,
          slot: null,
          origin: 'drop-in',
          location: entry.dir,
          version: null,
          apiVersion: null,
          enabled: !disabled.has(id),
          defaultOn: false,
          status: 'failed',
          message: (e as Error).message,
          shadowed: [],
        });
        continue;
      }
      add({ id, origin: 'drop-in', where: { kind: 'dir', dir: entry.dir }, options: {} });
    }
  }
  const builtinList = opts.builtin ?? defaultPluginsFile().plugins;
  const defaultIds = new Set(builtinList.map((e) => e.id));
  const defaultPackages = new Set(builtinList.map((e) => e.package).filter((p): p is string => !!p));
  for (const e of builtinList) {
    if (!e.package && !e.path) continue;
    add({
      id: e.id,
      origin: 'builtin',
      where: e.path ? { kind: 'dir', dir: resolve(e.path) } : { kind: 'package', spec: e.package as string },
      slot: e.slot,
      options: e.options,
    });
  }
  const availableRows: PluginRow[] = [];
  for (const root of opts.availableDirs ?? []) {
    for (const slotDir of scanDir(root)) {
      for (const entry of scanDir(slotDir.dir)) {
        let found;
        let name: string | undefined;
        try {
          name = readPackageJson(entry.dir).name;
          found = readPluginMeta(entry.dir);
        } catch {
          continue; // a folder that is not a plugin package is not listed
        }
        const id = found.meta.id ?? entry.name;
        if ((name && defaultPackages.has(name)) || defaultIds.has(id) || byId.has(id)) continue;
        const overlay = overlays.get(id);
        if (overlay && overlay.enabled) {
          add({ id, origin: 'builtin', where: { kind: 'dir', dir: entry.dir }, options: {} });
        } else if (!availableRows.some((r) => r.id === id)) {
          availableRows.push({ id, slot: found.meta.slot, origin: 'builtin', location: entry.dir, version: found.version, apiVersion: found.meta.apiVersion, enabled: false, defaultOn: false, status: 'available', shadowed: [] });
        }
      }
    }
  }
  rows.push(...dropInFailures, ...availableRows);

  // An explicit entry with neither package nor path needs a source somewhere else.
  for (const [id, e] of overlays) {
    if (e.enabled && !byId.has(id)) {
      const message = `plugins.json declares "${id}" with no package or path, and no other source provides it`;
      rows.push({ id, slot: e.slot ?? null, origin: 'explicit', location: '', version: null, apiVersion: null, enabled: true, defaultOn: defaultIds.has(id), status: 'failed', message, shadowed: [] });
      failures.push({ id, slot: e.slot ?? 'unknown', message });
      opts.logger.warn('plugin failed to load', { id, message });
    }
  }

  for (const [id, candidates] of byId) {
    const winner = candidates[0] as Candidate;
    const shadowed = candidates.slice(1).map((c) => ({ origin: c.origin, location: locationOf(c.where) }));
    for (const s of shadowed) {
      opts.logger.warn('plugin shadowed by a higher-priority source', { event: 'registry.plugin.shadowed', id, winner: winner.origin, loser: s.origin, loserLocation: s.location });
    }
    const row: PluginRow = {
      id,
      slot: null,
      origin: winner.origin,
      location: locationOf(winner.where),
      version: null,
      apiVersion: null,
      enabled: !disabled.has(id),
      defaultOn: defaultIds.has(id),
      status: 'loaded',
      shadowed,
    };
    rows.push(row);
    if (disabled.has(id)) {
      row.status = 'disabled';
      continue;
    }
    const options = {
      ...(opts.optionDefaults?.[id] ?? {}),
      ...(winner.origin === 'explicit' ? {} : winner.options),
      ...(overlays.get(id)?.options ?? {}),
      ...(winner.origin === 'explicit' ? winner.options : {}),
    };
    const ctx: PluginContext = { id, options, clock: opts.clock, logger: opts.logger };
    try {
      const found = locate(winner.where, resolveFrom);
      row.slot = found.meta.slot;
      row.version = found.version;
      row.apiVersion = found.meta.apiVersion;
      if (winner.slot && winner.slot !== found.meta.slot) throw new Error(`plugins.json says slot ${winner.slot} but the plugin declares ${found.meta.slot}`);
      checkApiVersion(found.meta.apiVersion, opts.logger, id);
      const mod = (await import(pathToFileURL(found.entryFile).href)) as Record<string, unknown>;
      const parsed = ManifestSchema.safeParse(mod.manifest);
      if (!parsed.success) throw new Error(`invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      const manifest = parsed.data;
      if (manifest.slot !== found.meta.slot) throw new Error(`manifest slot ${manifest.slot} differs from package.json slot ${found.meta.slot}`);
      if (manifest.apiVersion !== found.meta.apiVersion) throw new Error(`manifest apiVersion ${manifest.apiVersion} differs from package.json apiVersion ${found.meta.apiVersion}`);
      checkApiVersion(manifest.apiVersion, opts.logger, id);
      if (typeof mod.create !== 'function') throw new Error('plugin does not export create');
      if (manifest.slot === 'provider') {
        const provider = await ({ manifest, create: mod.create } as unknown as ProviderPlugin).create(ctx);
        const diff = capabilitiesOutsideManifest(provider.capabilities, manifest.capabilities);
        if (diff) throw new Error(`provider capabilities differ from its manifest: ${diff}`);
        providers.set(id, { ...provider, id });
        if (manifest.capabilities.judgmentReadsFiles) row.judgmentReadsFiles = true;
      } else if (manifest.slot === 'usage') {
        const reader = await ({ manifest, create: mod.create } as unknown as UsagePlugin).create(ctx);
        usageReaders.set(id, { ...reader, id });
        usageCatalog.set(id, { providers: manifest.capabilities.providers, windows: manifest.capabilities.windows });
      } else if (manifest.slot === 'judgment') {
        const engine = await ({ manifest, create: mod.create } as unknown as JudgmentPlugin).create(ctx);
        if (typeof engine.prepare !== 'function') throw new Error('judgment plugin does not implement prepare');
        if (Boolean(engine.capabilities?.llm) !== manifest.capabilities.llm) throw new Error('judgment capability "llm" differs from its manifest');
        judgmentEngines.set(id, engine);
      } else if (manifest.slot === 'channel') {
        const kit = await ({ manifest, create: mod.create } as unknown as ChannelPlugin).create(ctx);
        if (typeof kit.open !== 'function') throw new Error('channel plugin does not implement open');
        channelKits.set(id, { kit, capabilities: manifest.capabilities });
      } else if (manifest.slot === 'secrets') {
        const resolver = await ({ manifest, create: mod.create } as unknown as SecretsPlugin).create(ctx);
        if (typeof resolver.resolve !== 'function') throw new Error('secrets plugin does not implement resolve');
        secretResolvers.push(resolver);
      } else if (manifest.slot === 'storage') {
        storagePlugins.set(id, { plugin: { manifest, create: mod.create } as unknown as StoragePlugin, options });
      } else if (manifest.slot === 'tracker') {
        const plugin = await ({ manifest, create: mod.create } as unknown as TrackerPluginModule).create(ctx);
        if (typeof plugin.fetch !== 'function' || typeof plugin.mapRemote !== 'function' || typeof plugin.mapState !== 'function' || typeof plugin.pushStatus !== 'function' || typeof plugin.pushComment !== 'function') throw new Error('tracker plugin does not implement the TrackerPlugin interface');
        if (manifest.capabilities.mark !== (typeof plugin.mark === 'function')) throw new Error('tracker capability "mark" differs from the plugin');
        if (manifest.capabilities.conditionalMark && !manifest.capabilities.mark) throw new Error('tracker capability "conditionalMark" needs "mark"');
        trackers.set(id, { ...plugin, id });
      } else if (manifest.slot === 'policy') {
        const plugin = await ({ manifest, create: mod.create } as unknown as PolicyPluginModule).create(ctx);
        if (typeof plugin.check !== 'function') throw new Error('policy plugin does not implement check');
        if (stableJson([...plugin.actions].sort()) !== stableJson([...manifest.capabilities.actions].sort()) || stableJson([...plugin.irreversible].sort()) !== stableJson([...manifest.capabilities.irreversible].sort())) {
          throw new Error('policy actions differ from the manifest');
        }
        const unknown = plugin.irreversible.filter((a) => !plugin.actions.includes(a));
        if (unknown.length) throw new Error(`policy irreversible actions not in actions: ${unknown.join(', ')}`);
        policies.set(id, plugin);
      } else if (manifest.slot === 'workspace') {
        workspacePlugins.set(id, { plugin: { manifest, create: mod.create } as unknown as WorkspacePlugin, options });
      } else if (manifest.slot === 'machine-link') {
        linkPlugins.set(id, { plugin: { manifest, create: mod.create } as unknown as MachineLinkPlugin, options });
      } else if (manifest.slot === 'media-store') {
        mediaStorePlugins.set(id, { plugin: { manifest, create: mod.create } as unknown as MediaStorePlugin, options });
      } else if (manifest.slot === 'resource') {
        const plugin = await ({ manifest, create: mod.create } as unknown as ResourcePluginObject).create({ id, options });
        if (Boolean(plugin.bind) !== manifest.capabilities.bind || Boolean(plugin.stop) !== manifest.capabilities.stop) throw new Error('resource plugin capabilities differ from its manifest');
        resourcePlugins.set(id, plugin);
      } else {
        transportKits.set(id, await ({ manifest, create: mod.create } as unknown as TransportPlugin).create(ctx));
      }
      manifests.set(id, manifest);
    } catch (e) {
      row.status = 'failed';
      row.message = (e as Error).message;
      if (row.slot === 'storage' && failOnStorage) throw new Error(`storage plugin ${id} failed to load: ${row.message}`);
      failures.push({ id, slot: row.slot ?? 'unknown', message: row.message });
      opts.logger.warn('plugin failed to load', { id, slot: row.slot, message: row.message });
    }
  }

  return {
    failures,
    list: () => rows.map((r) => ({ ...r, shadowed: [...r.shadowed] })),
    manifestOf: (id) => manifests.get(id),
    trackers: {
      get: (id) => trackers.get(id),
      list: () => [...trackers.keys()].map((id) => ({ id, capabilities: (manifests.get(id) as Extract<Manifest, { slot: 'tracker' }>).capabilities })),
    },
    policies: {
      get: (id) => policies.get(id),
      list: () => [...policies.keys()].map((id) => ({ id, capabilities: (manifests.get(id) as Extract<Manifest, { slot: 'policy' }>).capabilities })),
      plugins: () => [...policies.values()],
    },
    providers: {
      get: (id) => providers.get(id),
      list: () => [...providers.values()].map((p) => ({ id: p.id, capabilities: p.capabilities })),
    },
    workspaces: {
      conflictsOf: (id) => workspacePlugins.get(id)?.plugin.manifest.capabilities.conflicts,
      async open(id, extra, machine) {
        const found = workspacePlugins.get(id);
        if (!found) return undefined;
        // For a linked machine only a plugin that says it can work through a link is opened; any other would prepare folders on the server.
        if (machine && found.plugin.manifest.capabilities.remote !== true) return undefined;
        // The options of a plugin on another machine are only the ones its `machines.json` entry gives: the host's own defaults (a server folder) never travel to a target.
        const options = machine ? { ...extra } : { ...found.options, ...extra };
        const key = `${machine ? `machine:${machine.id}` : ''}${id} ${stableJson(options)}`;
        let inst = workspaceInstances.get(key);
        if (!inst) {
          inst = await found.plugin.create({ id, options, clock: opts.clock, logger: opts.logger, ...(machine ? { link: machine.link } : {}) });
          workspaceInstances.set(key, inst);
        }
        return inst;
      },
    },
    links: {
      async open(id, extra) {
        const found = linkPlugins.get(id);
        if (!found) return undefined;
        // A link keeps per-machine state of its own, so each open is a new instance; the caller keeps the one it opened.
        const link: MachineLink = await found.plugin.create({ id, options: { ...found.options, ...extra }, clock: opts.clock, logger: opts.logger });
        return link;
      },
    },
    mediaStores: {
      async open(pluginId, store) {
        const found = mediaStorePlugins.get(pluginId);
        if (!found) return undefined;
        return found.plugin.create({ id: store.id, options: { ...found.options, ...store.options }, clock: opts.clock, logger: opts.logger });
      },
    },
    resources: {
      get: (kind) => [...resourcePlugins.values()].find((p) => p.kind === kind) ?? resourcePlugins.get(kind),
    },
    usage: {
      get: (id) => usageReaders.get(id),
      list: () => [...usageCatalog.entries()].map(([id, c]) => ({ id, providers: [...c.providers], windows: [...c.windows] })),
    },
    judgment: {
      get: (id) => judgmentEngines.get(id),
      list: () => [...judgmentEngines.entries()].map(([id, e]) => ({ id, llm: e.capabilities.llm })),
    },
    channels: {
      get: (id) => channelKits.get(id)?.kit,
      list: () => [...channelKits.entries()].map(([id, c]) => ({ id, capabilities: { ...c.capabilities } })),
    },
    secrets: {
      async resolve(name) {
        for (const r of secretResolvers) {
          const v = await r.resolve(name);
          if (v !== undefined) return v;
        }
        return undefined;
      },
    },
    async openStorage(id, extraOptions) {
      const chosen = id ? storagePlugins.get(id) : storagePlugins.size === 1 ? [...storagePlugins.entries()][0]?.[1] : undefined;
      const chosenId = id ?? [...storagePlugins.keys()][0];
      if (!chosen || !chosenId) throw new Error(id ? `no storage plugin with id ${id}` : 'exactly one storage plugin must be loaded or chosen');
      const storage = await chosen.plugin.create({ id: chosenId, options: { ...chosen.options, ...(extraOptions ?? {}) }, clock: opts.clock, logger: opts.logger });
      return { id: chosenId, storage };
    },
    async openTransport(id) {
      const kit = transportKits.get(id);
      if (!kit) throw new Error(`no transport plugin with id ${id}`);
      return { id, kit };
    },
  };
}
