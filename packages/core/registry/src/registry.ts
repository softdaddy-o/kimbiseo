import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { z } from 'zod';
import type {
  Clock,
  Logger,
  PluginContext,
  Provider,
  ProviderLookup,
  ProviderPlugin,
  Storage,
  StoragePlugin,
} from '@kimbiseo/contracts';
import { API_VERSION_MAJOR, ManifestSchema } from '@kimbiseo/contracts';

export const PluginEntrySchema = z
  .object({
    id: z.string().min(1),
    slot: z.enum(['provider', 'storage']),
    package: z.string().optional(),
    path: z.string().optional(),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .refine((e) => Boolean(e.package) !== Boolean(e.path), { message: 'exactly one of package or path is required' });

export const PluginsFileSchema = z.object({ plugins: z.array(PluginEntrySchema) });
export type PluginEntry = z.infer<typeof PluginEntrySchema>;
export type PluginsFile = z.infer<typeof PluginsFileSchema>;

/** The built-in plugin list (data file shipped with this package). */
export function defaultPluginsFile(): PluginsFile {
  return PluginsFileSchema.parse(JSON.parse(readFileSync(new URL('../plugins.default.json', import.meta.url), 'utf8')));
}

/** Reads a plugin list from `file`, or returns the built-in list when the file does not exist. */
export function loadPluginsFile(file: string): PluginsFile {
  if (!existsSync(file)) return defaultPluginsFile();
  const parsed = PluginsFileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`invalid plugin list ${file}: ${parsed.error.message}`);
  return parsed.data;
}

export interface RegistryFailure {
  id: string;
  slot: string;
  message: string;
}

export interface Registry {
  providers: ProviderLookup;
  /** Creates the storage plugin chosen by id (or the only one declared). Failure refuses to start. */
  openStorage(id?: string): Promise<{ id: string; storage: Storage }>;
  failures: RegistryFailure[];
}

export interface RegistryOptions {
  entries: PluginEntry[];
  clock: Clock;
  logger: Logger;
  /** Host-supplied option defaults per plugin id. Options in the plugin list win. */
  optionDefaults?: Record<string, Record<string, unknown>>;
  /** Directory used to resolve `package` entries (defaults to this package's location). */
  resolveFrom?: string;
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

async function importPlugin(entry: PluginEntry, resolveFrom?: string): Promise<Record<string, unknown>> {
  if (entry.path) return (await import(pathToFileURL(resolve(entry.path)).href)) as Record<string, unknown>;
  const spec = entry.package as string;
  if (resolveFrom) {
    const req = createRequire(pathToFileURL(resolve(resolveFrom, 'noop.js')).href);
    return (await import(pathToFileURL(req.resolve(spec)).href)) as Record<string, unknown>;
  }
  return (await import(spec)) as Record<string, unknown>;
}

/** Loads plugins from the declared list. Only `storage` failures are fatal; others are reported and skipped. */
export async function loadRegistry(opts: RegistryOptions): Promise<Registry> {
  const failures: RegistryFailure[] = [];
  const providers = new Map<string, Provider>();
  const storagePlugins = new Map<string, { plugin: StoragePlugin; entry: PluginEntry }>();

  const ctxFor = (entry: PluginEntry): PluginContext => ({
    id: entry.id,
    options: { ...(opts.optionDefaults?.[entry.id] ?? {}), ...entry.options },
    clock: opts.clock,
    logger: opts.logger,
  });

  for (const entry of opts.entries) {
    try {
      const mod = await importPlugin(entry, opts.resolveFrom);
      const manifest = ManifestSchema.parse(mod.manifest);
      if (manifest.slot !== entry.slot) throw new Error(`manifest slot ${manifest.slot} does not match ${entry.slot}`);
      if (manifest.apiVersion.split('.')[0] !== API_VERSION_MAJOR) throw new Error(`unsupported apiVersion ${manifest.apiVersion}`);
      if (typeof mod.create !== 'function') throw new Error('plugin does not export create');
      if (manifest.slot === 'provider') {
        const plugin = { manifest, create: mod.create } as ProviderPlugin;
        const provider = await plugin.create(ctxFor(entry));
        if (stableJson(provider.capabilities) !== stableJson(manifest.capabilities)) {
          throw new Error('provider capabilities differ from its manifest');
        }
        if (providers.has(entry.id) || storagePlugins.has(entry.id)) throw new Error(`duplicate plugin id ${entry.id}`);
        providers.set(entry.id, { ...provider, id: entry.id });
      } else {
        if (providers.has(entry.id) || storagePlugins.has(entry.id)) throw new Error(`duplicate plugin id ${entry.id}`);
        storagePlugins.set(entry.id, { plugin: { manifest, create: mod.create } as StoragePlugin, entry });
      }
    } catch (e) {
      const failure = { id: entry.id, slot: entry.slot, message: (e as Error).message };
      if (entry.slot === 'storage') throw new Error(`storage plugin ${entry.id} failed to load: ${failure.message}`);
      failures.push(failure);
      opts.logger.warn('plugin failed to load', { ...failure });
    }
  }

  return {
    failures,
    providers: {
      get: (id) => providers.get(id),
      list: () => [...providers.values()].map((p) => ({ id: p.id, capabilities: p.capabilities })),
    },
    async openStorage(id) {
      const chosen = id ? storagePlugins.get(id) : storagePlugins.size === 1 ? [...storagePlugins.values()][0] : undefined;
      if (!chosen) throw new Error(id ? `no storage plugin with id ${id}` : 'exactly one storage plugin must be declared or chosen');
      const storage = await chosen.plugin.create(ctxFor(chosen.entry));
      return { id: chosen.entry.id, storage };
    },
  };
}
