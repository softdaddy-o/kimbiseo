import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/** Absolute path of a scripted stand-in for a provider CLI, for tests that must not spawn a real one. */
export const fakeProviderCliPath: string = createRequire(import.meta.url).resolve('@kimbiseo/provider-fake/cli');

/** A scripted stand-in for the Codex and Gemini CLIs: run it as `node <path> <codex|gemini>`. */
export const fakeDialectCliPath: string = fileURLToPath(new URL('../fixtures/fake-dialect-cli.mjs', import.meta.url));

/** A child host that serves a small `echo` module over stdin and stdout (for transport tests). */
export const echoHostPath: string = fileURLToPath(new URL('../fixtures/echo-host.mjs', import.meta.url));

const modulesDir = fileURLToPath(new URL('../fixtures/modules/', import.meta.url));

/** Two fake modules (and their golden fixtures) for tests of the module host and the transports. */
export const fakeModules = {
  alpha: { path: `${modulesDir}alpha.mjs`, golden: `${modulesDir}alpha.golden.json` },
  beta: { path: `${modulesDir}beta.mjs`, golden: `${modulesDir}beta.golden.json` },
} as const;
