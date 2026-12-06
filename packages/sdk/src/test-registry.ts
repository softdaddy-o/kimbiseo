import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Clock, Logger } from '@kimbiseo/contracts';
import { loadRegistry } from '@kimbiseo/registry';
import type { PluginEntry, Registry } from '@kimbiseo/registry';

export interface TestRegistryOptions {
  /** Declarations as they would appear in `plugins.json` (the highest layer). */
  plugins?: Array<{ id: string; slot?: PluginEntry['slot']; package?: string; path?: string; enabled?: boolean; options?: Record<string, unknown> }>;
  /** Folders searched like the drop-in folder. */
  pluginDirs?: string[];
  /** A drop-in folder, for tests of that source. */
  dropInDir?: string;
  clock?: Clock;
  logger?: Logger;
  optionDefaults?: Record<string, Record<string, unknown>>;
  failOnStorage?: boolean;
}

/**
 * A registry that starts empty (no built-in list) and loads only what the test declares. Tests reach plugins
 * only this way: by package name or folder, never by importing a plugin.
 */
export function createTestRegistry(o: TestRegistryOptions = {}): Promise<Registry> {
  return loadRegistry({
    builtin: [],
    explicit: (o.plugins ?? []).map((p) => ({ enabled: true, options: {}, ...p })) as PluginEntry[],
    pluginDirs: o.pluginDirs ?? [],
    ...(o.dropInDir ? { dropInDir: o.dropInDir } : {}),
    clock: o.clock ?? systemClock,
    logger: o.logger ?? nullLogger,
    ...(o.optionDefaults ? { optionDefaults: o.optionDefaults } : {}),
    ...(o.failOnStorage !== undefined ? { failOnStorage: o.failOnStorage } : {}),
    resolveFrom: dirname(fileURLToPath(import.meta.url)),
  });
}
