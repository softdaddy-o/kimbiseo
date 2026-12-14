import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';
import integration from './integration.json' with { type: 'json' };

/** The unit level: everything except the integration files, with the guard that refuses processes and sockets. */
export default defineConfig({
  test: {
    ...base.test,
    exclude: [...(base.test?.exclude ?? []), ...integration.files],
    // Unit tests use memory storage and temp folders of their own, so files can run side by side.
    fileParallelism: true,
    isolate: false,
    testTimeout: 10_000,
    hookTimeout: 10_000,
    setupFiles: ['tools/vitest/guard-setup.ts'],
  },
});
