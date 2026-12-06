import { fileURLToPath } from 'node:url';

/** Absolute path of a scripted stand-in for a provider CLI, for tests that must not spawn a real one. */
export const fakeProviderCliPath: string = fileURLToPath(new URL('../fixtures/fake-provider-cli.mjs', import.meta.url));

/** A child host that serves a small `echo` module over stdin and stdout (for transport tests). */
export const echoHostPath: string = fileURLToPath(new URL('../fixtures/echo-host.mjs', import.meta.url));

const modulesDir = fileURLToPath(new URL('../fixtures/modules/', import.meta.url));

/** Two fake modules (and their golden fixtures) for tests of the module host and the transports. */
export const fakeModules = {
  alpha: { path: `${modulesDir}alpha.mjs`, golden: `${modulesDir}alpha.golden.json` },
  beta: { path: `${modulesDir}beta.mjs`, golden: `${modulesDir}beta.golden.json` },
} as const;
