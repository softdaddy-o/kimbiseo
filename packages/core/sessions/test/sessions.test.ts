import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { killTree, nullLogger, sleep, systemClock } from '@kimbiseo/contracts';
import {
  createFakeProvider,
  client,
  createInprocTransport,
  createPgliteStorage as createStorage,
  sequentialIds,
} from '@kimbiseo/sdk/testing';
import type { ContractClient, ProviderLookup, Storage } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { createSessions } from '@kimbiseo/sessions';


let storage: Storage;
let dir: string;
const allDirs: string[] = [];
let sessions: ContractClient<typeof sessionsContract>;

function lookup(executable = process.execPath): ProviderLookup {
  const provider = createFakeProvider({ id: 'p1', executable });
  return { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] };
}

async function setup(opts: { executable?: string; receiptTimeoutMs?: number } = {}) {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-sess-'));
  allDirs.push(dir);
  const mod = await createSessions({
    storage: storage.namespace('sessions'),
    providers: lookup(opts.executable),
    runRoot: join(dir, 'runs'),
    ids: sequentialIds('run'),
    receiptTimeoutMs: opts.receiptTimeoutMs ?? 20_000,
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  sessions = client(sessionsContract, t);
}

let n = 0;
async function reserve(prompt: string, timeoutSec = 30) {
  n++;
  const { run } = await sessions.reserveRun({
    commandId: `c${n}`,
    runKey: `task${n}:1:0`,
    taskId: `task${n}`,
    taskRev: 1,
    provider: 'p1',
    model: 'test-model',
    profile: 'worker-small',
    attempt: 1,
    spec: { prompt, cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec, runId: 'x' },
  });
  return run;
}

async function until(runId: string, pred: (s: string) => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const { run } = await sessions.refresh({ runId });
    if (run && pred(run.status)) return run;
    if (Date.now() > end) throw new Error(`run ${runId} stuck in ${run?.status}`);
    await sleep(50);
  }
}

beforeEach(() => setup());
afterEach(async () => {
  await storage.close();
  for (const d of allDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

describe('sessions', () => {
  it('runs a detached wrapper to completion and ends the run with a result and usage', async () => {
    const run = await reserve('hi');
    expect(run.status).toBe('reserved');
    const started = await sessions.start({ commandId: 's1', runId: run.id });
    expect(started.ok).toBe(true);
    expect(started.run.status).toBe('running');
    expect(started.run.pid).toBeGreaterThan(0);
    const ended = await until(run.id, (s) => s === 'ended');
    expect(ended.outcome).toBe('result');
    expect(ended.result).toMatchObject({ summary: 'hello' });
    expect(ended.usage).toMatchObject({ input: 12, cachedInput: 5, output: 3 });
    expect(ended.modelsUsed).toContain('test-model');
    for (const f of ['receipt.json', 'heartbeat', 'stdout.jsonl', 'exit.json', 'result.json']) expect(existsSync(join(ended.runDir, f))).toBe(true);
  });

  it('records one run per run key and replays a repeated command', async () => {
    const a = await reserve('x');
    const again = await sessions.reserveRun({
      commandId: `c${n}`,
      runKey: `task${n}:1:0`,
      taskId: `task${n}`,
      taskRev: 1,
      provider: 'p1',
      model: 'm',
      profile: 'worker-small',
      attempt: 1,
      spec: { prompt: 'x', cwd: dir, model: 'm', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 5, runId: 'x' },
    });
    expect(again.run.id).toBe(a.id);
    expect(await sessions.active({})).toHaveLength(1);
  });

  it('classifies a failing provider as a retryable failure', async () => {
    const run = await reserve('[fail]');
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, (s) => s === 'ended');
    expect(ended.outcome).toBe('fail');
    expect(ended.result).toMatchObject({ reason: 'crash', retryable: true });
  });

  it('reports a timeout as a retryable failure and ends the child', async () => {
    const run = await reserve('[sleep=20000]', 1);
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, (s) => s === 'ended');
    expect(ended.outcome).toBe('fail');
    expect(ended.result).toMatchObject({ reason: 'timeout', retryable: true });
  });

  it('declares a run lost only with positive evidence that the wrapper and child are gone', async () => {
    const run = await reserve('[sleep=20000]');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.run.pid).toBeGreaterThan(0);
    // Still alive: refresh must keep it running.
    expect((await sessions.refresh({ runId: run.id })).run?.status).toBe('running');
    killTree(started.run.pid as number);
    const gone = await until(run.id, (s) => s === 'lost');
    expect(gone.outcome).toBeNull();
    expect(gone.endedAt).not.toBeNull();
  });

  it('applies the exit file when the run finished while nobody was watching', async () => {
    const run = await reserve('[sleep=300]');
    await sessions.start({ commandId: 's', runId: run.id });
    // Wait for the wrapper to finish on its own, without calling refresh meanwhile.
    const exitFile = join(run.runDir, 'exit.json');
    const end = Date.now() + 20_000;
    while (!existsSync(exitFile) && Date.now() < end) await sleep(50);
    expect(JSON.parse(readFileSync(exitFile, 'utf8')).code).toBe(0);
    const { run: fresh } = await sessions.refresh({ runId: run.id });
    expect(fresh?.status).toBe('ended');
    expect(fresh?.outcome).toBe('result');
  });

  it.runIf(process.platform === 'win32')('opens no visible window for the wrapper or the provider process', async () => {
    const run = await reserve('[sleep=6000]');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const receipt = JSON.parse(readFileSync(join(run.runDir, 'receipt.json'), 'utf8')) as { wrapperPid: number; childPid: number };
    expect(started.run.pid).toBe(receipt.wrapperPid);
    const script = `foreach ($id in ${receipt.wrapperPid},${receipt.childPid}) { $p = Get-Process -Id $id -ErrorAction Stop; "$id $($p.MainWindowHandle)" }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    for (const line of out.trim().split(/\r?\n/)) expect(line.split(' ')[1]).toBe('0');
    await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test done' });
  });

  it('cancels a live run by pid', async () => {
    const run = await reserve('[sleep=20000]');
    await sessions.start({ commandId: 's', runId: run.id });
    const { run: cancelled } = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test' });
    expect(cancelled?.status).toBe('cancelled');
    await sleep(300);
    expect((await sessions.refresh({ runId: run.id })).run?.status).toBe('cancelled');
  });

  it('marks the run lost when the executable does not exist', async () => {
    await storage.close();
    await setup({ executable: 'definitely-not-a-real-program-xyz' });
    const run = await reserve('hi');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.ok).toBe(false);
    expect(started.run.status).toBe('lost');
  });
});
