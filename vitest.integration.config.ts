import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';
import integration from './integration.json' with { type: 'json' };

/** The integration level: the files that start processes, servers or sockets (listed in integration.json). */
const shared = {
  ...base.test,
  // The run's own temporary folder first, so the database copied into each new home lies inside it.
  globalSetup: ['tools/vitest/run-tmp.ts', 'tools/vitest/seed-home.ts'],
  // A test that starts processes can miss a time on a PC that is busy with an editor or another build, and the same test passes alone. One retry keeps a land deterministic
  // (a real defect fails twice); vitest lists every retried test in its report, so a test that needs the retry is seen, not hidden.
  retry: 1,
  // A guard against a hang, not a measure of speed. It lies above WAIT_LIMIT_MS (@kimbiseo/sdk/testing), so a wait that never ends fails with its own message.
  testTimeout: 600_000,
  hookTimeout: 600_000,
};

/** The integration level: the files that start processes, servers or sockets (listed in integration.json). */
export default defineConfig({
  test: {
    projects: [
      {
        // Real databases and processes: two files side by side. Each command-line case starts a node process with a PGlite database (about 3 s of CPU a command), so more
        // workers than this PC can serve only slow each other. Measured on one clean main (#2176): 4 workers 1560 s with tests up to 236.7 s; 2 workers 1370 s with no test over
        // 46.9 s. The receipt also lowers the priority of its steps (tools/receipt.mjs, the 12-11 stall), so fewer workers is the bound that keeps both.
        test: { ...shared, name: 'integration', include: integration.files.filter((f) => !integration.serial.includes(f)), fileParallelism: true, maxWorkers: 2, sequence: { groupOrder: 0 } },
      },
      {
        // The files whose cases wait for a real server or process by the clock: each runs alone, after the others, so what else the run does is not in the measure.
        test: { ...shared, name: 'serial', include: integration.serial, fileParallelism: false, maxWorkers: 1, sequence: { groupOrder: 1 } },
      },
    ],
  },
});
