import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeProviderCliPath, removeDirPatiently } from '@kimbiseo/sdk/testing';
import { openBackend } from '../src/backend.js';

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
    env: { ...process.env, KIMBISEO_HOME: home, KIM_VALIDATE_RESPONSES: '1', KIM_STARTUP_GRACE_MS: '500' },
    cleanup: () => removeDirPatiently(home),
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

/**
 * Puts one task into the ledger of a throwaway home through the ledger's own JSON input (the same request a script or an adapter
 * sends), without any user command. It works with or without a resident server (the backend finds out which).
 */
export async function seedTask(home: TestHome, text: string, over: { state?: 'backlog' | 'ready' } = {}): Promise<string> {
  const opened = await openBackend({ home: home.home, env: home.env, graceMs: 3000 });
  if (!opened.ok) throw new Error(`could not open the ledger: ${opened.reason}`);
  const b = opened.backend;
  try {
    const created = await b.ledger.create({
      commandId: `seed:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
      title: text.length > 120 ? `${text.slice(0, 117)}...` : text,
      body: { prompt: text },
      lane: over.state ? 'normal' : 'fast',
      ...(over.state ? { state: over.state } : {}),
      actor: 'user',
      ack: 'auto',
    });
    if (!created.ok) throw new Error(`could not create the task: ${created.reason}`);
    return created.id;
  } finally {
    await b.close();
  }
}

/** Polls `kim show --json` until the task is `done` or `held` (a server is running the rounds). */
export async function waitSettled(home: TestHome, id: string, timeoutMs = 90_000): Promise<{ task: { state: string } } & Record<string, unknown>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await kim(home, ['show', id, '--json']);
    if (r.code === 0) {
      const doc = JSON.parse(r.stdout) as { task: { state: string } } & Record<string, unknown>;
      if (doc.task.state === 'done' || doc.task.state === 'held') return doc;
    }
    if (Date.now() > end) throw new Error(`task ${id} did not settle`);
    await new Promise((res) => setTimeout(res, 300));
  }
}

export interface RanTask extends Finished {
  taskId: string;
}

/**
 * Seeds one task, runs it to the end with `kim run` (no server), and returns what `kim show` and `kim trace` print for it.
 * The code is 0 only when the task is done.
 */
export async function runToEnd(home: TestHome, text: string): Promise<RanTask> {
  const taskId = await seedTask(home, text);
  const run = await kim(home, ['run']);
  const show = await kim(home, ['show', taskId]);
  const trace = await kim(home, ['trace', '--task', taskId]);
  const done = /state:\s+done/.test(show.stdout);
  return { taskId, code: done && run.code === 0 ? 0 : 1, stdout: `created task ${taskId}\n${show.stdout}trace:\n${trace.stdout}`, stderr: run.stderr + show.stderr };
}
