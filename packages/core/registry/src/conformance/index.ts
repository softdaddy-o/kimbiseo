import type { Transport } from '@kimbiseo/contracts';
import type { Registry } from '../registry.js';
import { readOnlyStorageCases, storageCases } from './storage.js';
import { transportCases } from './transport.js';
import type { ConformanceResult } from './types.js';
import { runCases } from './types.js';

export type { ConformanceCase, ConformanceResult, ConformanceStatus } from './types.js';
export { runCases } from './types.js';
export { readOnlyStorageCases, storageCases } from './storage.js';
export type { MakeStorage } from './storage.js';
export { transportCases } from './transport.js';

/** A stand-in owner for read-only storages: every read finds nothing. */
const emptyReader: Transport = {
  async call(_module, op) {
    return op === 'get' ? null : [];
  },
};

/**
 * Runs the slot's conformance suite against a loaded plugin. A suite that needs a real external system or a
 * later milestone is reported as skipped, never as passed.
 */
export async function runConformance(registry: Registry, id: string): Promise<ConformanceResult[]> {
  const manifest = registry.manifestOf(id);
  if (!manifest) return [{ suite: 'load', name: 'plugin is loaded', status: 'fail', message: `no loaded plugin with id ${id}` }];
  if (manifest.slot === 'storage') {
    const make = async () => (await registry.openStorage(id, { dataDir: 'memory://', transport: emptyReader })).storage;
    return runCases('storage', manifest.capabilities.readOnly ? readOnlyStorageCases : storageCases, make);
  }
  if (manifest.slot === 'transport') {
    const { kit } = await registry.openTransport(id);
    return runCases('transport', transportCases, kit);
  }
  return [{ suite: manifest.slot, name: 'conformance suite', status: 'skip', message: `the ${manifest.slot} suite arrives with its milestone` }];
}
