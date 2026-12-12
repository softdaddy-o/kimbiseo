import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeProviderCliPath, removeDirPatiently } from '@kimbiseo/sdk/testing';
import { CommanderError } from 'commander';
import { openBackend } from '../src/backend.js';
import { main } from '../src/main.js';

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

/**
 * Runs `kim <args>` to completion in this process: the same `main` the binary calls, with the home's environment applied and
 * the output and exit code captured. Starting a node process and loading every module for each command was most of the time
 * of the command-line tests. Commands that must be proven as a process (exit code of the binary, signals) use `kimProcess`.
 * One call at a time: it swaps process-wide state (environment, output, exit code) and restores it.
 */
let inProcess: Promise<unknown> = Promise.resolve();
/** The `main` call of the last command, kept until it has really ended, also after a timeout. */
let running: Promise<unknown> = Promise.resolve();
// Shorter than the test timeout of every configuration, so a stuck command fails here with its output, not as a bare test timeout.
const KIM_LIMIT_MS = 50_000;
export function kim(home: TestHome, args: string[], timeoutMs = KIM_LIMIT_MS): Promise<Finished> {
  // KIM_TEST_PROCESS=1 runs every command as a node process again, to measure the old way or to compare behavior.
  if (process.env.KIM_TEST_PROCESS === '1') return kimProcess(home, args, timeoutMs);
  const run = inProcess.then(async () => {
    // A command that timed out may still be running and holds the process-wide output, environment and exit code: never
    // start the next one on top of it.
    const ended = await Promise.race([running.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 20_000))]);
    if (!ended) throw new Error(`kim ${args.join(' ')} not started: an earlier command is still running`);
    const t0 = Date.now();
    try {
      return await runInProcess(home, args, timeoutMs);
    } finally {
      if (process.env.KIM_TEST_TRACE === '1') process.stderr.write(`[kim ${Date.now() - t0} ms] ${args.join(' ')}\n`);
    }
  });
  inProcess = run.catch(() => undefined);
  return run;
}

async function runInProcess(home: TestHome, args: string[], timeoutMs: number): Promise<Finished> {
  const savedEnv = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(home.env)) {
    if (process.env[k] !== v) {
      savedEnv.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  for (const k of Object.keys(process.env)) {
    if (!(k in home.env)) {
      savedEnv.set(k, process.env[k]);
      delete process.env[k];
    }
  }
  const out = process.stdout.write;
  const err = process.stderr.write;
  const exitCode = process.exitCode;
  let stdout = '';
  let stderr = '';
  const take = (into: 'out' | 'err') =>
    ((chunk: string | Uint8Array, enc?: unknown, cb?: unknown) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (into === 'out') stdout += text;
      else stderr += text;
      const done = typeof enc === 'function' ? enc : cb;
      if (typeof done === 'function') (done as () => void)();
      return true;
    }) as typeof process.stdout.write;
  process.stdout.write = take('out');
  process.stderr.write = take('err');
  process.exitCode = undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`kim ${args.join(' ')} timed out\n${stdout}\n${stderr}`)), timeoutMs);
    });
    const ended = main(args).catch((e: unknown) => {
      if (e instanceof CommanderError) process.exitCode = e.exitCode;
      else {
        stderr += `error: ${(e as Error).message}\n`;
        process.exitCode = 1;
      }
    });
    running = ended;
    await Promise.race([ended, timeout]);
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0;
    return { code, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    process.stdout.write = out;
    process.stderr.write = err;
    process.exitCode = exitCode;
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Runs `kim <args>` to completion as a node process, like a user does. */
export function kimProcess(home: TestHome, args: string[], timeoutMs = 90_000): Promise<Finished> {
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
export async function seedTask(home: TestHome, text: string, over: { state?: 'backlog' | 'ready'; needs?: Array<{ resource: string; mode: 'exclusive' | 'shared' }>; ack?: 'auto' | 'user' } = {}): Promise<string> {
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
      ...(over.needs ? { needs: over.needs } : {}),
      actor: 'user',
      ack: over.ack ?? 'auto',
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
      // A task that used its retries waits on a judgment (V11), so 'waiting' is settled too.
      if (doc.task.state === 'done' || doc.task.state === 'held' || doc.task.state === 'waiting') return doc;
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
  return { taskId, code: done && run.code === 0 ? 0 : 1, stdout: `${show.stdout}trace:\n${trace.stdout}`, stderr: run.stderr + show.stderr };
}

/** `main` deps that read no pack layer: tests that call `main` without a home of their own must not read the user's real configuration. */
export const noPackCommands = { loadLayer: () => ({ commands: [], warnings: [] }) as never };
