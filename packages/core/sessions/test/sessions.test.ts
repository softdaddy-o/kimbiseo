import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FORMAT_VERSIONS, findNodeProcessesByCommandLine, killTree, nullLogger, pidExists, sleep, systemClock } from '@kimbiseo/contracts';
import {
  loadFakeProvider,
  client,
  createInprocTransport,
  createTestStorage as createStorage,
  sequentialIds,
  createLocalLink,
} from '@kimbiseo/sdk/testing';
import type { ContractClient, ProviderLookup, Storage } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { createSessions } from '@kimbiseo/sessions';
import { endRuns } from './end-runs.js';
import type { ReservedRun } from './end-runs.js';
import { removeDirPatiently, WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';


let storage: Storage;
let dir: string;
const allDirs: string[] = [];
let sessions: ContractClient<typeof sessionsContract>;

async function lookup(executable = process.execPath): Promise<ProviderLookup> {
  const provider = await loadFakeProvider({ id: 'p1', executable });
  return { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] };
}

async function setup(opts: { executable?: string; receiptTimeoutMs?: number } = {}) {
  storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-sess-'));
  allDirs.push(dir);
  const mod = await createSessions({
    storage: storage.namespace('sessions'),
    providers: await lookup(opts.executable),
    runRoot: join(dir, 'runs'),
    link: await createLocalLink(join(dir, 'runs')),
    ids: sequentialIds('run'),
    receiptTimeoutMs: opts.receiptTimeoutMs ?? WAIT_LIMIT_MS,
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  sessions = client(sessionsContract, t);
}

const reserved: ReservedRun[] = [];
let n = 0;
// A run that has to be alive until its test ends it, however long a start or a process list takes on a busy PC: it waits for a file that nobody writes. It also ends when
// its wrapper is gone, so no child is left behind.
const LONG_RUN = `[waitfile=${join(tmpdir(), `kb-sess-never-${process.pid}`, 'release')}]`;
async function reserve(prompt: string, timeoutSec = 600) {
  n++;
  const { run } = await sessions.reserveRun({
    commandId: `c${n}`,
    runKey: `task${n}:1:0`,
    taskId: String(n),
    taskRev: 1,
    provider: 'p1',
    model: 'test-model',
    profile: 'worker-small',
    attempt: 1,
    spec: { prompt, cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec, runId: 'x' },
  });
  reserved.push({ sessions, id: run.id, runDir: run.runDir });
  return run;
}

async function until(runId: string, pred: (s: string) => boolean, ms = WAIT_LIMIT_MS) {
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
  try {
    await endRuns(reserved);
  } finally {
    await storage.close();
  }
  for (const d of allDirs.splice(0)) await removeDirPatiently(d);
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

  it('run files carry formatVersion; a wrapper refuses a newer spec; the wrapper constant matches the contract', async () => {
    const run = await reserve('hi');
    await sessions.start({ commandId: 'v1', runId: run.id });
    const ended = await until(run.id, (s) => s === 'ended');
    for (const f of ['spec.json', 'receipt.json', 'exit.json', 'result.json']) {
      expect(JSON.parse(readFileSync(join(ended.runDir, f), 'utf8')).formatVersion, f).toBe(FORMAT_VERSIONS.runFile);
    }
    const wrapperSrc = readFileSync(fileURLToPath(new URL('../src/wrapper.ts', import.meta.url)), 'utf8');
    expect(wrapperSrc).toContain(`const RUN_FILE_VERSION = ${FORMAT_VERSIONS.runFile};`);

    // A spec of a newer version: the wrapper writes exit.json with the reason and does not run the program.
    const dirNew = mkdtempSync(join(tmpdir(), 'kb-wrap-'));
    allDirs.push(dirNew);
    writeFileSync(join(dirNew, 'spec.json'), JSON.stringify({ formatVersion: 99, file: process.execPath, args: ['-e', '0'], env: {}, cwd: dirNew, timeoutSec: 5 }));
    const wrapper = fileURLToPath(new URL('../dist/wrapper.js', import.meta.url));
    const res = spawnSync(process.execPath, [wrapper, '--run-id', 'r', '--run-dir', dirNew], { encoding: 'utf8' });
    expect(res.status).toBe(3);
    const exit = JSON.parse(readFileSync(join(dirNew, 'exit.json'), 'utf8')) as { error: string; formatVersion: number };
    expect(exit.error).toMatch(/version 99/);
    expect(existsSync(join(dirNew, 'receipt.json'))).toBe(false);
  });

  it('the wrapper drops the variables the spec unsets (names and prefixes, any case) before it adds the spec environment', () => {
    const d = mkdtempSync(join(tmpdir(), 'kb-wrap-'));
    allDirs.push(d);
    const out = join(d, 'env.json');
    const script = `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`;
    writeFileSync(join(d, 'spec.json'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file: process.execPath, args: ['-e', script], env: { GIT_CONFIG_NOSYSTEM: '1', KEEP_ME: 'spec' }, unsetEnv: ['GIT_*', 'GH_TOKEN'], cwd: d, timeoutSec: 30 }));
    const wrapper = fileURLToPath(new URL('../dist/wrapper.js', import.meta.url));
    const res = spawnSync(process.execPath, [wrapper, '--run-id', 'r', '--run-dir', d], { encoding: 'utf8', env: { ...process.env, GIT_DIR: '/elsewhere', git_work_tree: '/x', GH_TOKEN: 'secret', OTHER: 'kept' }, windowsHide: true });
    expect(res.status).toBe(0);
    const env = JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>;
    const keys = Object.keys(env).map((k) => k.toUpperCase());
    expect(keys).not.toContain('GIT_DIR');
    expect(keys).not.toContain('GIT_WORK_TREE');
    expect(keys).not.toContain('GH_TOKEN');
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.KEEP_ME).toBe('spec');
    expect(env.OTHER).toBe('kept');
  });

  it('the wrapper gives the child the run credential as KIM_TOKEN after the unset list, and keeps it out of every file and out of its own environment', () => {
    const d = mkdtempSync(join(tmpdir(), 'kb-wrap-'));
    allDirs.push(d);
    const out = join(d, 'seen.json');
    // The child reports the hash of its token, never the value (the spec holds this script, so the value must not be in it).
    const script = `const e = process.env; require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ token: require('crypto').createHash('sha256').update(e.KIM_TOKEN || '').digest('hex'), handoff: Object.keys(e).some((k) => k.toUpperCase() === 'KIM_RUN_CREDENTIAL'), http: 'KIM_HTTP_TOKEN' in e, telegram: Object.keys(e).some((k) => k.startsWith('KIM_TELEGRAM_')), session: 'KIM_SESSION_ID' in e, runId: e.KIM_RUN_ID }))`;
    writeFileSync(join(d, 'spec.json'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file: process.execPath, args: ['-e', script], env: { KIM_RUN_ID: 'r' }, unsetEnv: ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_*', 'KIM_TOKEN', 'KIM_SESSION_ID', 'KIM_RUN_CREDENTIAL'], cwd: d, timeoutSec: 30 }));
    const wrapper = fileURLToPath(new URL('../dist/wrapper.js', import.meta.url));
    const res = spawnSync(process.execPath, [wrapper, '--run-id', 'r', '--run-dir', d], { encoding: 'utf8', env: { ...process.env, KIM_RUN_CREDENTIAL: 'run-credential-value', KIM_TOKEN: 'the-servers-own', KIM_HTTP_TOKEN: 'h', KIM_TELEGRAM_TOKEN: 't', KIM_SESSION_ID: 's' }, windowsHide: true });
    expect(res.status).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ token: createHash('sha256').update('run-credential-value').digest('hex'), handoff: false, http: false, telegram: false, session: false, runId: 'r' });
    for (const f of ['spec.json', 'exit.json', 'receipt.json', 'stderr.log', 'stdout.jsonl']) expect(readFileSync(join(d, f), 'utf8').includes('run-credential-value'), f).toBe(false);
  });

  it('a wrapper started with no credential gives the child no KIM_TOKEN of the server either', () => {
    const d = mkdtempSync(join(tmpdir(), 'kb-wrap-'));
    allDirs.push(d);
    const out = join(d, 'seen.json');
    const script = `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ token: 'KIM_TOKEN' in process.env }))`;
    writeFileSync(join(d, 'spec.json'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file: process.execPath, args: ['-e', script], env: {}, unsetEnv: ['KIM_TOKEN'], cwd: d, timeoutSec: 30 }));
    const wrapper = fileURLToPath(new URL('../dist/wrapper.js', import.meta.url));
    const res = spawnSync(process.execPath, [wrapper, '--run-id', 'r', '--run-dir', d], { encoding: 'utf8', env: { ...process.env, KIM_TOKEN: 'the-servers-own' }, windowsHide: true });
    expect(res.status).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ token: false });
  });

  it('records one run per run key and replays a repeated command', async () => {
    const a = await reserve('x');
    const again = await sessions.reserveRun({
      commandId: `c${n}`,
      runKey: `task${n}:1:0`,
      taskId: String(n),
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
    const run = await reserve(LONG_RUN, 1);
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, (s) => s === 'ended');
    expect(ended.outcome).toBe('fail');
    expect(ended.result).toMatchObject({ reason: 'timeout', retryable: true });
  });

  it('declares a run lost only with positive evidence that the wrapper and child are gone', async (ctx) => {
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.run.pid).toBeGreaterThan(0);
    // Still alive: refresh must keep it running.
    expect((await sessions.refresh({ runId: run.id })).run?.status).toBe('running');
    // Skip only when the process could not be ended AND is still there; a wrapper that died on its own is a failure.
    if (!killTree(started.run.pid as number) && pidExists(started.run.pid as number)) {
      // This environment does not let us end processes; the evidence this test needs cannot be produced.
      await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'skip' });
      ctx.skip();
    }
    const gone = await until(run.id, (s) => s === 'lost');
    expect(gone.outcome).toBeNull();
    expect(gone.endedAt).not.toBeNull();
  });

  it('applies the exit file when the run finished while nobody was watching', async () => {
    const run = await reserve('[sleep=300]');
    await sessions.start({ commandId: 's', runId: run.id });
    // Wait for the wrapper to finish on its own, without calling refresh meanwhile.
    const exitFile = join(run.runDir, 'exit.json');
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(exitFile) && Date.now() < end) await sleep(50);
    expect(JSON.parse(readFileSync(exitFile, 'utf8')).code).toBe(0);
    const { run: fresh } = await sessions.refresh({ runId: run.id });
    expect(fresh?.status).toBe('ended');
    expect(fresh?.outcome).toBe('result');
  });

  it.runIf(process.platform === 'win32')('opens no visible window for the wrapper or the provider process', async () => {
    // The child must outlive a slow Get-Process start on a busy PC (6 s was gone at 10 s under load); cancel at the end of the test ends it.
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const receipt = JSON.parse(readFileSync(join(run.runDir, 'receipt.json'), 'utf8')) as { wrapperPid: number; childPid: number };
    expect(started.run.pid).toBe(receipt.wrapperPid);
    const script = `foreach ($id in ${receipt.wrapperPid},${receipt.childPid}) { $p = Get-Process -Id $id -ErrorAction Stop; "$id $($p.MainWindowHandle)" }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    for (const line of out.trim().split(/\r?\n/)) expect(line.split(' ')[1]).toBe('0');
    await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test done' });
    const end = Date.now() + WAIT_LIMIT_MS;
    while (pidExists(receipt.wrapperPid) && Date.now() < end) await sleep(100);
    expect(pidExists(receipt.wrapperPid)).toBe(false);
  });

  it('cancels a live run by pid', async () => {
    const run = await reserve(LONG_RUN);
    await sessions.start({ commandId: 's', runId: run.id });
    const { run: cancelled } = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test' });
    expect(cancelled?.status).toBe('cancelled');
    await sleep(300);
    expect((await sessions.refresh({ runId: run.id })).run?.status).toBe('cancelled');
  });

  it('records start times from evidence and never makes one up', async () => {
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const receipt = JSON.parse(readFileSync(join(run.runDir, 'receipt.json'), 'utf8')) as { wrapperBornAt: string; childBornAt: string };
    expect(Number.isFinite(Date.parse(receipt.wrapperBornAt))).toBe(true);
    expect(Number.isFinite(Date.parse(receipt.childBornAt))).toBe(true);
    expect(started.run.bornAt).not.toBeNull();
    expect(started.run.childBornAt).not.toBeNull();
    // Both readings describe a process that started a moment ago, not "whenever we looked".
    expect(Math.abs(Date.parse(started.run.bornAt as string) - Date.parse(receipt.wrapperBornAt))).toBeLessThan(10_000);
    await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'done' });
  });

  /** Test helper: change recorded fields of a run, as if an earlier process had stored them. */
  async function patchRun(runId: string, patch: Record<string, unknown>, status = 'running') {
    await storage.namespace('sessions').transaction((tx) => tx.update('runs', runId, patch, { status }));
  }

  it('does not call a live run lost when its start time is unknown, and does not kill on that evidence', async () => {
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const wrapperPid = started.run.pid as number;
    await patchRun(run.id, { bornAt: null, childBornAt: null });
    expect((await sessions.refresh({ runId: run.id })).run?.status).toBe('running');
    // Cancel cannot verify the pid, so it must not kill it. The cancel marker stops the wrapper by itself.
    const { run: cancelled } = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test' });
    expect(cancelled?.status).toBe('cancelled');
    expect(pidExists(wrapperPid)).toBe(true);
    const end = Date.now() + WAIT_LIMIT_MS;
    while (pidExists(wrapperPid) && Date.now() < end) await sleep(100);
    expect(pidExists(wrapperPid)).toBe(false);
  });

  it('does not kill a process whose pid now has a different start time', async () => {
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const realWrapper = started.run.pid as number;
    // An unrelated process that now carries the pid the row remembers.
    const stranger = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { windowsHide: true, stdio: 'ignore' });
    const strangerPid = stranger.pid as number;
    try {
      const wrong = new Date(Date.now() - 3_600_000).toISOString();
      await patchRun(run.id, { pid: strangerPid, childPid: strangerPid, bornAt: wrong, childBornAt: wrong });
      const { run: cancelled } = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test' });
      expect(cancelled?.status).toBe('cancelled');
      await sleep(500);
      expect(pidExists(strangerPid)).toBe(true);
    } finally {
      killTree(strangerPid); // test cleanup, by pid
      killTree(realWrapper);
    }
  });

  it('stops a wrapper that is still starting when its run is cancelled before any receipt was recorded', async () => {
    // Not LONG_RUN: that child ends by itself when its wrapper is gone, and would hide a cancel that leaves the child running. This one stays unless it is ended.
    const run = await reserve('[sleep=600000]');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const wrapperPid = started.run.pid as number;
    const childPid = started.run.childPid as number;
    try {
      // Put the row back into the state of a run whose receipt was never seen.
      await patchRun(run.id, { status: 'launching', pid: null, childPid: null, bornAt: null, childBornAt: null });
      const { run: cancelled } = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'no-receipt' });
      expect(cancelled?.status).toBe('cancelled');
      const end = Date.now() + WAIT_LIMIT_MS;
      while ((pidExists(wrapperPid) || pidExists(childPid)) && Date.now() < end) await sleep(100);
      expect(pidExists(wrapperPid)).toBe(false);
      expect(pidExists(childPid)).toBe(false);
      const left = await findNodeProcessesByCommandLine(run.runDir);
      if (left !== null) expect(left).toEqual([]); // null: the process list is not readable here
    } finally {
      if (pidExists(childPid)) killTree(childPid); // test cleanup, by pid
    }
  });

  it('keeps pid and start times when a run finished before its receipt was ever recorded', async () => {
    const run = await reserve('[sleep=200]');
    await sessions.start({ commandId: 's', runId: run.id });
    const exitFile = join(run.runDir, 'exit.json');
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(exitFile) && Date.now() < end) await sleep(50);
    await patchRun(run.id, { status: 'launching', pid: null, childPid: null, bornAt: null, childBornAt: null });
    const { run: fresh } = await sessions.refresh({ runId: run.id });
    expect(fresh?.status).toBe('ended');
    expect(fresh?.pid).toBeGreaterThan(0);
    expect(fresh?.bornAt).not.toBeNull();
  });

  it('a run whose exit file is of a newer or invalid version stays as it is: not lost, not finished', async () => {
    for (const bad of [99, 'x']) {
      const run = await reserve('[sleep=200]');
      await sessions.start({ commandId: `s${bad}`, runId: run.id });
      const exitFile = join(run.runDir, 'exit.json');
      const end = Date.now() + WAIT_LIMIT_MS;
      while (!existsSync(exitFile) && Date.now() < end) await sleep(50);
      writeFileSync(exitFile, JSON.stringify({ formatVersion: bad, code: 0, signal: null, endedAt: new Date().toISOString(), timedOut: false }));
      await patchRun(run.id, { status: 'running' });
      const { run: after } = await sessions.refresh({ runId: run.id });
      expect(after?.status).toBe('running');
      expect(after?.outcome ?? null).toBeNull();
    }
  });

  it('does not adopt a receipt whose pid now belongs to a different process, and never kills it', async () => {
    const run = await reserve('hi');
    const stranger = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { windowsHide: true, stdio: 'ignore' });
    const strangerPid = stranger.pid as number;
    try {
      // The receipt says: a wrapper with this pid started in the year 2000. The live process is not that wrapper.
      mkdirSync(run.runDir, { recursive: true });
      writeFileSync(
        join(run.runDir, 'receipt.json'),
        JSON.stringify({ runId: run.id, wrapperPid: strangerPid, wrapperBornAt: '2000-01-01T00:00:00.000Z', childPid: strangerPid, childBornAt: '2000-01-01T00:00:00.000Z', startedAt: '2000-01-01T00:00:00.000Z' }),
      );
      await patchRun(run.id, { status: 'launching', startedAt: new Date().toISOString() }, 'reserved');
      const { run: after } = await sessions.refresh({ runId: run.id });
      expect(after?.status).toBe('lost');
      expect(after?.pid).toBeNull(); // the stranger was not recorded as this run's wrapper
      expect(pidExists(strangerPid)).toBe(true);
      const { run: cancelled } = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test' });
      expect(cancelled?.status).toBe('lost'); // already over: nothing to cancel, nothing killed
      expect(pidExists(strangerPid)).toBe(true);
    } finally {
      killTree(strangerPid); // test cleanup, by pid
    }
  });

  it('keeps the receipt identity when the OS agrees with it', async () => {
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const receipt = JSON.parse(readFileSync(join(run.runDir, 'receipt.json'), 'utf8')) as { wrapperBornAt: string };
    // The stored start time is the wrapper's own report (within clock tolerance), not a value taken from now.
    expect(started.run.bornAt).toBe(new Date(receipt.wrapperBornAt).toISOString());
    await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'done' });
  });

  it('adopts a live wrapper whose own start-time estimate is far off, because its command line names the run', async (ctx) => {
    // The run must outlive the OS readings below: on a loaded PC each takes many seconds, and the run is cancelled at the end.
    const run = await reserve(LONG_RUN);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const wrapperPid = started.run.pid as number;
    if ((await findNodeProcessesByCommandLine(run.runDir)) === null) {
      await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'skip' });
      ctx.skip(); // the process list is not readable here
    }
    const receiptPath = join(run.runDir, 'receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, wrapperBornAt: '2000-01-01T00:00:00.000Z' }));
    await patchRun(run.id, { status: 'launching', pid: null, childPid: null, bornAt: null, childBornAt: null });
    const { run: after } = await sessions.refresh({ runId: run.id });
    expect(after?.status).toBe('running');
    expect(after?.pid).toBe(wrapperPid);
    expect(Date.parse(after?.bornAt as string)).toBeGreaterThan(Date.now() - 3_600_000); // an OS reading, not the bad claim
    expect((await sessions.refresh({ runId: run.id })).run?.status).toBe('running');
    await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'done' });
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

describe('judgment runs in sessions', () => {
  it('a run reserved with kind judgment and no task is stored as a judgment run and is returned by active(); the default kind is work', async () => {
    const spec = { prompt: 'x', cwd: join(dir, 'work'), model: 'test-model', profile: 'judgment', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 30, runId: 'x' };
    const j = await sessions.reserveRun({ commandId: 'j1', runKey: 'judgment:k:1', taskId: null, taskRev: 0, provider: 'p1', model: 'test-model', profile: 'judgment', attempt: 1, kind: 'judgment', spec });
    expect(j.run).toMatchObject({ kind: 'judgment', taskId: null });
    const w = await sessions.reserveRun({ commandId: 'w1', runKey: '9:1:0', taskId: '9', taskRev: 1, provider: 'p1', model: 'test-model', profile: 'worker-small', attempt: 1, spec });
    expect(w.run.kind).toBe('work');
    expect((await sessions.get({ runId: j.run.id }))?.kind).toBe('judgment');
    expect((await sessions.active({})).map((r) => [r.id, r.kind]).sort()).toEqual([[j.run.id, 'judgment'], [w.run.id, 'work']].sort());
  });
});
