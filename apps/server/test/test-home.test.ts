import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPluginsFile, loadRegistry } from '@kimbiseo/registry';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { providersOff } from '@kimbiseo/sdk/testing';
import { describe, expect, it } from 'vitest';
import { writeHomeFiles } from '../../cli/test/home-files.js';
import { makeHome } from './helpers.js';

/** The providers a home with these files would load. */
async function providersOf(home: string): Promise<string[]> {
  const { plugins } = loadPluginsFile(join(home, 'config', 'plugins.json'));
  const registry = await loadRegistry({ explicit: plugins, clock: systemClock, logger: nullLogger, failOnStorage: false, resolveFrom: dirname(fileURLToPath(import.meta.url)) });
  return registry.providers.list().map((p) => p.id);
}

describe('a test home', () => {
  it('switches off a provider that is shipped later, by what its package declares', () => {
    const later = [{ id: 'another', package: '@kimbiseo/provider-codex' }, { id: 'db', package: '@kimbiseo/storage-pglite' }];
    expect(providersOff(later)).toEqual([{ id: 'another', enabled: false }]);
  });

  it('of the server tests loads no provider but the fake one', async () => {
    const home = makeHome();
    try {
      expect(await providersOf(home.home)).toEqual(['fake-llm']);
    } finally {
      home.cleanup();
    }
  });

  it('of the command-line tests loads no provider but the fake one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
    try {
      writeHomeFiles(home);
      expect(await providersOf(home)).toEqual(['fake-llm']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
