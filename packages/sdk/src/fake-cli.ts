import { fileURLToPath } from 'node:url';

/** Absolute path of a scripted stand-in for a provider CLI, for tests that must not spawn a real one. */
export const fakeProviderCliPath: string = fileURLToPath(new URL('../fixtures/fake-provider-cli.mjs', import.meta.url));
