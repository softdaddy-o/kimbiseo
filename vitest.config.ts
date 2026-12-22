import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tools/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    globalSetup: ['tools/vitest/run-tmp.ts'],
    fileParallelism: false,
    // Servers that tests start keep the test run's priority instead of raising themselves to the live server's level.
    // No server a test starts runs the background schedules (packs, audit): they create and dispatch work at times of their own, which changes shared state in the middle of a test. One place for every test builder; a test of a schedule turns them on for its own server (KIM_BACKGROUND: 'on').
    env: { KIM_SERVER_PRIORITY: 'inherit', KIM_BACKGROUND: 'off' },
  },
});
