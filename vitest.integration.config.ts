import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';
import integration from './integration.json' with { type: 'json' };

/** The integration level: the files that start processes, servers or sockets (listed in integration.json). */
export default defineConfig({
  test: {
    ...base.test,
    include: integration.files,
    // One opened database, built once, that the command-line tests copy into each new home instead of creating it again.
    globalSetup: ['tools/vitest/seed-home.ts'],
    // Real databases and processes: a few files side by side (each command-line case starts a process and a database, so more workers only slow each other), each with a generous limit.
    fileParallelism: true,
    maxWorkers: 4,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
