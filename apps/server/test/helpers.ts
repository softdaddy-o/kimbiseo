import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { client, ledgerContract, serverContract } from '@kimbiseo/contracts';
import { createTestRegistry, fakeProviderCliPath } from '@kimbiseo/sdk/testing';
import { readServerInfo } from '@kimbiseo/host';
import { defaultPluginsFile } from '@kimbiseo/registry';

/**
 * The entries that switch off every shipped provider: they start the real programs of this machine and spend money. Which
 * entry is a provider is what its package declares, so a provider shipped later is switched off too.
 */
export function providersOff(shipped: Array<{ id: string; package?: string | undefined }> = defaultPluginsFile().plugins) {
  const resolve = createRequire(import.meta.url).resolve;
  const slot = (pkg: string) => (JSON.parse(readFileSync(join(dirname(resolve(pkg)), '..', 'package.json'), 'utf8')) as { kimbiseo: { slot: string } }).kimbiseo.slot;
  return shipped.filter((e) => slot(e.package!) === 'provider').map((e) => ({ id: e.id, enabled: false }));
}

export interface TestHome {
  home: string;
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

/** A throwaway state folder whose plugin list points the provider at the fake CLI. */
export function makeHome(o: { retryBaseSec?: number; maxAttempts?: number } = {}): TestHome {
  const home = mkdtempSync(join(tmpdir(), 'kb-srv-'));
  const config = join(home, 'config');
  mkdirSync(join(config, 'profiles'), { recursive: true });
  writeFileSync(
    join(config, 'plugins.json'),
    JSON.stringify({
      plugins: [
        { id: 'fake-llm', slot: 'provider', package: '@kimbiseo/provider-claude', options: { executable: process.execPath, prefixArgs: [fakeProviderCliPath] } },
        { id: 'main-db', slot: 'storage', package: '@kimbiseo/storage-pglite' },
        ...providersOff(),
      ],
    }),
  );
  writeFileSync(join(config, 'profiles', 'worker-small.json'), JSON.stringify({ model: 'test-model', timeoutSec: 60, prefer: ['fake-llm'], estimateTokens: 100 }));
  writeFileSync(
    join(config, 'kimbiseo.json'),
    JSON.stringify({ retry: { baseSec: o.retryBaseSec ?? 0, capSec: 0, maxAttempts: o.maxAttempts ?? 3 }, receiptTimeoutSec: 20, pollIntervalMs: 50, strictIndexes: false }),
  );
  return { home, env: { ...process.env, KIMBISEO_HOME: home, KIM_VALIDATE_RESPONSES: '1' }, cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
}

/** Connects to the running server of a state folder the way `kim` does. */
export async function connect(home: string, token?: string) {
  const info = readServerInfo(home);
  if (info.status !== 'ok') throw new Error(`no server.json: ${info.status}`);
  const registry = await createTestRegistry({ plugins: [{ id: 'socket', package: '@kimbiseo/transport-socket' }] });
  const kit = (await registry.openTransport('socket')).kit;
  const remote = await (kit.dial as NonNullable<typeof kit.dial>)({ endpoint: info.info.endpoint, token: token ?? info.info.token });
  return { remote, ledger: client(ledgerContract, remote), server: client(serverContract, remote), info: info.info };
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000, stepMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
