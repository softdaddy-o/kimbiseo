// Everything a module test needs, in one place. Plugins are reached only through the registry
// (`createTestRegistry`), so no source or test file in this repository imports a plugin.
import type { MountableTransport, PluginContext, Storage } from '@kimbiseo/contracts';
import { createTestRegistry } from './test-registry.js';

export * from './index.js';
export { client } from '@kimbiseo/contracts';
export { storageCases, readOnlyStorageCases, transportCases, runCases, runConformance, storageReadHandlers } from '@kimbiseo/registry';
export type { MakeStorage } from '@kimbiseo/registry';
export { FakeJiraWorld, para as jiraDoc, startFakeJira } from './fake-jira.js';
export type { FakeComment, FakeIssueRow, FakeJira, RequestRecord } from './fake-jira.js';

const registry = await createTestRegistry({
  plugins: [
    { id: 'test-inproc', package: '@kimbiseo/transport-inproc' },
    { id: 'test-stdio', package: '@kimbiseo/transport-stdio' },
    { id: 'test-socket', package: '@kimbiseo/transport-socket' },
    { id: 'test-memory', package: '@kimbiseo/storage-memory' },
    { id: 'test-db', package: '@kimbiseo/storage-pglite' },
  ],
});
const inproc = (await registry.openTransport('test-inproc')).kit;

/** A same-process transport with modules mounted on it. */
export const createInprocTransport = (opts: { validateResponses?: boolean } = {}): MountableTransport => (inproc.local as NonNullable<typeof inproc.local>)(opts);

/** A fresh database storage (the PGlite plugin, in memory unless the options give a data folder). */
export async function createTestStorage(ctx: Pick<PluginContext, 'options'> & Partial<PluginContext> = { options: {} }): Promise<Storage> {
  return (await registry.openStorage('test-db', ctx.options)).storage;
}

/** A fresh in-memory storage (the memory plugin). */
export async function createMemoryStorage(): Promise<Storage> {
  return (await registry.openStorage('test-memory')).storage;
}
