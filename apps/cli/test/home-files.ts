import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeProviderCliPath } from '@kimbiseo/sdk/testing';

const fakeCli = fakeProviderCliPath;

export interface HomeOptions {
  retryBaseSec?: number;
  maxAttempts?: number;
  receiptTimeoutSec?: number;
  executable?: string;
  prefixArgs?: string[];
  /** false: leave the database to be created by the first command (the case tests that first open). */
  seed?: boolean;
}

/** The configuration files of a test home: the fake provider, the pglite storage, one profile and short timers. */
export function writeHomeFiles(home: string, o: HomeOptions = {}): void {
  const config = join(home, 'config');
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'plugins.json'),
    JSON.stringify({
      plugins: [
        { id: 'fake-llm', slot: 'provider', package: '@kimbiseo/provider-claude', options: { executable: o.executable ?? process.execPath, prefixArgs: o.prefixArgs ?? [fakeCli] } },
        { id: 'main-db', slot: 'storage', package: '@kimbiseo/storage-pglite' },
      ],
    }),
  );
  mkdirSync(join(config, 'profiles'), { recursive: true });
  writeFileSync(join(config, 'profiles', 'worker-small.json'), JSON.stringify({ model: 'test-model', timeoutSec: 60, prefer: ['fake-llm'], estimateTokens: 100 }));
  writeFileSync(
    join(config, 'kimbiseo.json'),
    JSON.stringify({
      retry: { baseSec: o.retryBaseSec ?? 0, capSec: 0, maxAttempts: o.maxAttempts ?? 3 },
      receiptTimeoutSec: o.receiptTimeoutSec ?? 20,
      pollIntervalMs: 50,
      strictIndexes: false,
    }),
  );
}
