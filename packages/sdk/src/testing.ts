// Everything a module test needs, in one place. Plugins are reached only through the registry
// (`createTestRegistry`), so no source or test file in this repository imports a plugin.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { MachineLink, MountableTransport, PluginContext, Storage } from '@kimbiseo/contracts';
import { createTestRegistry } from './test-registry.js';

export * from './index.js';
export { client } from '@kimbiseo/contracts';
export { loadFakeProvider } from './fake-provider.js';
export { providersOff } from './providers-off.js';
export type { FakeProviderOptions } from './fake-provider.js';

/**
 * How long a test waits for a condition before it gives up. It is a guard against a hang, never a measure of speed: a PC that is busy with an editor or another
 * test run answers ten times slower, and the condition still comes. It stays below the test timeout of `vitest.integration.config.ts`, so a condition that never
 * comes fails with its own message.
 */
export const WAIT_LIMIT_MS = 240_000;

/** Absolute path of the scripted stand-in provider CLI that ships in `@kimbiseo/provider-fake`. Test entry only: the main entry needs no such package. */
export const fakeProviderCliPath: string = join(createRequire(import.meta.url).resolve('@kimbiseo/provider-fake'), '..', '..', 'fixtures', 'cli.mjs');
export { storageCases, readOnlyStorageCases, resourceCases, transportCases, machineLinkCases, runCases, runConformance, storageReadHandlers } from '@kimbiseo/registry';
export type { MakeStorage, ResourceSubject, LinkMake } from '@kimbiseo/registry';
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

let linkRegistry: ReturnType<typeof createTestRegistry> | undefined;

/**
 * The link of the local machine (the `link-local` plugin, loaded through the registry) with `workRoot` as its work folder: what the sessions module
 * needs to start and stop a run on this machine. The work folder is the folder that holds the run folders (the `runRoot` of the sessions module).
 */
export async function createLocalLink(workRoot: string): Promise<MachineLink> {
  linkRegistry ??= createTestRegistry({
    plugins: [
      { id: 'test-link-local', package: '@kimbiseo/link-local' },
      { id: 'test-link-fake', package: '@kimbiseo/link-fake' },
    ],
  });
  const link = await (await linkRegistry).links.open('test-link-local', { workRoot });
  if (!link) throw new Error('the link-local plugin did not load');
  return link;
}

/** What a test reads and scripts of the `link-fake` plugin (its world). The same shape as the plugin's own type. */
export interface FakeLinkWorld {
  /** The run folders: path under the work folder (`runs/<id>/<name>`) to file text. */
  files: Map<string, string>;
  /** Process table: pid to process. */
  processes: Map<number, { runId: string; role: 'wrapper' | 'child'; alive: boolean }>;
  /** The next call of each listed op fails as scripted (consumed in order). */
  failNext: Array<{ op: 'probe' | 'exec' | 'put' | 'get' | 'spawnDetached' | 'status' | 'stop' | 'removeRun'; kind: 'unreachable' | 'failed'; message?: string; code?: 'lock-held' | 'script-error' }>;
  /** False: every call fails as unreachable. */
  reachable: boolean;
  /** Every call, in order. */
  calls: Array<{ op: string; target?: string }>;
  /** What `probe` reports about the machine (the fields a test wants to change). */
  probe: Record<string, unknown>;
  /** Every plugin script run through `exec`, with its values. */
  scripts: Array<{ op: string; name: string; values: Record<string, unknown> }>;
  /** What a plugin script answers (its JSON result). Without it the answer is `{ ok: true }`. */
  script?: (call: { op: string; name: string; values: Record<string, unknown> }) => unknown;
  /** What the op `disk-free` answers (the stopgap disk measurement); without it the machine has no drive. */
  diskFree?: { drives: Array<{ drive: string; freeBytes: number; totalBytes: number }> };
  nextPid: number;
}

/**
 * A scripted link of a linked machine (the `link-fake` plugin): the run folders are in memory and no process starts. The `world` of the link is what a
 * test scripts (`failNext`, `reachable`) and reads (`files`, `calls`).
 */
export async function createFakeLink(options: Record<string, unknown> = {}): Promise<MachineLink & { world: FakeLinkWorld }> {
  linkRegistry ??= createTestRegistry({
    plugins: [
      { id: 'test-link-local', package: '@kimbiseo/link-local' },
      { id: 'test-link-fake', package: '@kimbiseo/link-fake' },
    ],
  });
  const link = await (await linkRegistry).links.open('test-link-fake', options);
  if (!link) throw new Error('the link-fake plugin did not load');
  return link as MachineLink & { world: FakeLinkWorld };
}
