import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeProviderCliPath, removeDirPatiently } from '@kimbiseo/sdk/testing';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
export const kimBin = join(root, 'apps', 'cli', 'dist', 'bin.js');
export const fakeCli = fakeProviderCliPath;

export interface TestHome {
  home: string;
  env: NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}

export interface HomeOptions {
  retryBaseSec?: number;
  maxAttempts?: number;
  receiptTimeoutSec?: number;
  executable?: string;
  prefixArgs?: string[];
}

/** A throwaway state folder whose plugin list points the provider at the fake CLI. */
export function makeHome(o: HomeOptions = {}): TestHome {
  const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
  const config = join(home, 'config');
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'plugins.json'),
    JSON.stringify({
      plugins: [
        { id: 'fake-llm', slot: 'provider', package: '@kimbiseo/provider-claude', options: { executable: o.executable ?? process.execPath, prefixArgs: o.prefixArgs ?? [fakeCli] } },
        { id: 'main-db', slot: 'storage', package: '@kimbiseo/storage-pglite' },
      ],
    }),
  );
  mkdirSync(join(config, 'profiles'), { recursive: true });
  writeFileSync(join(config, 'profiles', 'worker-small.json'), JSON.stringify({ model: 'test-model', timeoutSec: 60, prefer: ['fake-llm'], estimateTokens: 100 }));
  writeFileSync(
    join(config, 'kimbiseo.json'),
    JSON.stringify({
      retry: { baseSec: o.retryBaseSec ?? 0, capSec: 0, maxAttempts: o.maxAttempts ?? 3 },
      receiptTimeoutSec: o.receiptTimeoutSec ?? 20,
      pollIntervalMs: 50,
      strictIndexes: false,
    }),
  );
  return {
    home,
    env: { ...process.env, KIMBISEO_HOME: home, KIM_VALIDATE_RESPONSES: '1' },
    cleanup: () => removeDirPatiently(home),
    env: { ...process.env, KIMBISEO_HOME: home, KIM_VALIDATE_RESPONSES: '1', KIM_STARTUP_GRACE_MS: '500' },
    cleanup: () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `kim <args>` to completion. */
export function kim(home: TestHome, args: string[], timeoutMs = 90_000): Promise<Finished> {
  return new Promise((resolveP, reject) => {
    const child = spawn(process.execPath, [kimBin, ...args], { env: home.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const t = setTimeout(() => {
      child.kill();
      reject(new Error(`kim ${args.join(' ')} timed out\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(t);
      resolveP({ code, stdout, stderr });
    });
  });
}

/** Starts `kim <args>` and returns the live process with captured output. */
export function kimBackground(home: TestHome, args: string[]) {
  const child = spawn(process.execPath, [kimBin, ...args], { env: home.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => (out.stdout += d));
  child.stderr.on('data', (d) => (out.stderr += d));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  return { child, out, exited };
}

export async function waitFor<T>(what: string, fn: () => T | undefined | null | false, timeoutMs = 30_000, stepMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean) : [];
}
