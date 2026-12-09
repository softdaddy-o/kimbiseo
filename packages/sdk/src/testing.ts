// Everything a module test needs, in one place. Plugins are reached only through the registry
// (`createTestRegistry`), so no source or test file in this repository imports a plugin.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { MountableTransport, PluginContext, Storage } from '@kimbiseo/contracts';
import { createTestRegistry } from './test-registry.js';

export * from './index.js';
export { client } from '@kimbiseo/contracts';
export { loadFakeProvider } from './fake-provider.js';
export type { FakeProviderOptions } from './fake-provider.js';

/** Absolute path of the scripted stand-in provider CLI that ships in `@kimbiseo/provider-fake`. Test entry only: the main entry needs no such package. */
export const fakeProviderCliPath: string = join(createRequire(import.meta.url).resolve('@kimbiseo/provider-fake'), '..', '..', 'fixtures', 'cli.mjs');
export { storageCases, readOnlyStorageCases, resourceCases, transportCases, runCases, runConformance, storageReadHandlers } from '@kimbiseo/registry';
export type { MakeStorage, ResourceSubject } from '@kimbiseo/registry';
export { FakeJiraWorld, para as jiraDoc, startFakeJira } from './fake-jira.js';
export type { FakeComment, FakeIssueRow, FakeJira, RequestRecord } from './fake-jira.js';

const registry = await createTestRegistry({
  plugins: [
    { id: 'test-inproc', package: '@kimbiseo/transport-inproc' },
    { id: 'test-memory', package: '@kimbiseo/storage-memory' },
  ],
});
const inproc = (await registry.openTransport('test-inproc')).kit;

// The database plugin carries a WebAssembly engine that takes seconds to load, so only a test that asks for it pays.
let databaseRegistry: ReturnType<typeof createTestRegistry> | undefined;

/** A same-process transport with modules mounted on it. */
export const createInprocTransport = (opts: { validateResponses?: boolean } = {}): MountableTransport => (inproc.local as NonNullable<typeof inproc.local>)(opts);

/**
 * A fresh storage for a unit test: the memory plugin, which passes the same storage contract suite as the database plugin
 * and starts in microseconds. A test that needs the real database (a data folder, locks, restart, index strictness) calls
 * `createDatabaseStorage` and belongs to the integration level.
 */
export async function createTestStorage(ctx: Pick<PluginContext, 'options'> & Partial<PluginContext> = { options: {} }): Promise<Storage> {
  if (ctx.options && 'dataDir' in ctx.options) return createDatabaseStorage(ctx);
  return createMemoryStorage();
}

/** A fresh database storage (the PGlite plugin, in memory unless the options give a data folder). Slow to start; integration level. */
export async function createDatabaseStorage(ctx: Pick<PluginContext, 'options'> & Partial<PluginContext> = { options: {} }): Promise<Storage> {
  databaseRegistry ??= createTestRegistry({ plugins: [{ id: 'test-db', package: '@kimbiseo/storage-pglite' }] });
  return (await (await databaseRegistry).openStorage('test-db', ctx.options)).storage;
}

/** A fresh in-memory storage (the memory plugin). */
export async function createMemoryStorage(): Promise<Storage> {
  return (await registry.openStorage('test-memory')).storage;
}
