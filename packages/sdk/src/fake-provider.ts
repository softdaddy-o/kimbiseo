import type { Provider } from '@kimbiseo/contracts';
import { createTestRegistry } from './test-registry.js';

export interface FakeProviderOptions {
  id?: string;
  /** Program that runs the scripted CLI. Defaults to the current Node runtime. */
  executable?: string;
  /** Accept guards and context the fake does not enforce (see the provider-fake options). */
  lenient?: boolean;
}

/**
 * Loads the scripted provider plugin (`@kimbiseo/provider-fake`) through the registry and returns it. This is the only
 * way core tests get a fake provider, so there is one fake and it is the one that passes the provider conformance suite.
 */
export async function loadFakeProvider(options: FakeProviderOptions = {}): Promise<Provider> {
  const id = options.id ?? 'fake';
  const registry = await createTestRegistry({
    plugins: [{ id, package: '@kimbiseo/provider-fake', options: { ...(options.executable ? { executable: options.executable } : {}), ...(options.lenient ? { lenient: true } : {}) } }],
  });
  const provider = registry.providers.get(id);
  if (!provider) throw new Error(`the fake provider did not load: ${JSON.stringify(registry.failures)}`);
  return provider;
}
