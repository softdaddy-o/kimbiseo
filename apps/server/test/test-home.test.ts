import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPluginsFile, loadRegistry } from '@kimbiseo/registry';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { describe, expect, it } from 'vitest';
import { makeHome, providersOff } from './helpers.js';

describe('a test home', () => {
  it('switches off a provider that is shipped later, by what its package declares', () => {
    const later = [{ id: 'another', package: '@kimbiseo/provider-codex' }, { id: 'db', package: '@kimbiseo/storage-pglite' }];
    expect(providersOff(later)).toEqual([{ id: 'another', enabled: false }]);
  });

  it('loads no provider but the fake one', async () => {
    const home = makeHome();
    try {
      const { plugins } = loadPluginsFile(join(home.home, 'config', 'plugins.json'));
      const registry = await loadRegistry({ explicit: plugins, clock: systemClock, logger: nullLogger, failOnStorage: false, resolveFrom: dirname(fileURLToPath(import.meta.url)) });
      expect(registry.providers.list().map((p) => p.id)).toEqual(['fake-llm']);
    } finally {
      home.cleanup();
    }
  });
});
