import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defaultPluginsFile } from '@kimbiseo/registry';

/**
 * The `plugins.json` entries that switch off every shipped provider, for the home of a test: they start the real programs of
 * this machine and spend money. Which entry is a provider is what its package declares, so a provider shipped later is switched
 * off too.
 */
export function providersOff(shipped: Array<{ id: string; package?: string | undefined }> = defaultPluginsFile().plugins): Array<{ id: string; enabled: false }> {
  const resolve = createRequire(import.meta.url).resolve;
  const slot = (pkg: string) => (JSON.parse(readFileSync(join(dirname(resolve(pkg)), '..', 'package.json'), 'utf8')) as { kimbiseo: { slot: string } }).kimbiseo.slot;
  return shipped.filter((e) => slot(e.package!) === 'provider').map((e) => ({ id: e.id, enabled: false as const }));
}
