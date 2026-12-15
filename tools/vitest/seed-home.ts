import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { writeHomeFiles } from '../../apps/cli/test/home-files.js';

/**
 * Integration level: the first open of a new home creates and migrates the database, which is seconds of every command-line case.
 * This runs one command in a throwaway home, keeps its opened database, and tells the test workers where it is
 * (KIM_TEST_SEED_DIR, read by makeHome). When the seed cannot be built the variable stays unset and every home is created by its
 * first command, as before. The seed is made by the built program (`dist`), so run `npm run build` first, as `test:integration` does.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const bin = join(root, 'apps', 'cli', 'dist', 'bin.js');
  const home = mkdtempSync(join(tmpdir(), 'kb-seedsrc-'));
  const seed = mkdtempSync(join(tmpdir(), 'kb-seed-'));
  try {
    if (existsSync(bin)) {
      // Any failure leaves the seed unset: the tests still run, each home paying its first open.
      writeHomeFiles(home);
      const r = spawnSync(process.execPath, [bin, 'list'], { env: { ...process.env, KIMBISEO_HOME: home }, windowsHide: true, timeout: 120_000 });
      if (r.status === 0 && existsSync(join(home, 'data'))) {
        cpSync(join(home, 'data'), seed, { recursive: true });
        process.env.KIM_TEST_SEED_DIR = seed;
      }
    }
  } catch {
    delete process.env.KIM_TEST_SEED_DIR;
  } finally {
    await removeDirPatiently(home).catch(() => undefined);
  }
  return async () => {
    delete process.env.KIM_TEST_SEED_DIR;
    await removeDirPatiently(seed);
  };
}
