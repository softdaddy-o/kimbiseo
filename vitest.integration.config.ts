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
    // Real databases and processes: two files side by side. Each command-line case starts a node process with a PGlite database (about 3 s of CPU a command), so more
    // workers than this PC can serve only slow each other. Measured on one clean main (#2176): 4 workers 1560 s with tests up to 236.7 s; 2 workers 1370 s with no test over
    // 46.9 s. The receipt also lowers the priority of its steps (tools/receipt.mjs, the 12-11 stall), so fewer workers is the bound that keeps both.
    fileParallelism: true,
    maxWorkers: 2,
    // A test that starts processes can miss a time on a PC that is busy with an editor or another build, and the same test passes alone. One retry keeps a land deterministic
    // (a real defect fails twice); vitest lists every retried test in its report, so a test that needs the retry is seen, not hidden.
    retry: 1,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
