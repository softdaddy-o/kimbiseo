import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger, pidExists, processState, runnerContract, sessionsContract, sleep, systemClock } from '@kimbiseo/contracts';
import type { Handlers, Logger, ProviderLookup, RunView, Storage } from '@kimbiseo/contracts';
import { client, createLocalLink, loadFakeProvider, createInprocTransport, createTestStorage, removeDirPatiently, sequentialIds } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';
import { createRunner } from '@kimbiseo/runner';
import type { Runner, StepReport } from '@kimbiseo/runner';

type Assignment = ReturnType<typeof assignment>;

const dirs: string[] = [];
const storages: Storage[] = [];
const runners: Runner[] = [];
const sessionClients: Array<{ active(req: object): Promise<RunView[]>; byTask(req: { taskId: string }): Promise<RunView[]> }> = [];
const taskIds = new Set<string>();

/** What a timed-out wait needs to say why: the runner's log lines and its last step report. Only printed in the failure message; cleared after each test. */
const diag = { logs: [] as string[], reports: new Map<Runner, StepReport>() };
const collectingLogger: Logger = {
  debug: (msg, fields) => void diag.logs.push(`debug ${msg} ${JSON.stringify(fields ?? {})}`),
  info: (msg, fields) => void diag.logs.push(`info ${msg} ${JSON.stringify(fields ?? {})}`),
  warn: (msg, fields) => void diag.logs.push(`warn ${msg} ${JSON.stringify(fields ?? {})}`),
  error: (msg, fields) => void diag.logs.push(`error ${msg} ${JSON.stringify(fields ?? {})}`),
};
afterEach(async () => {
  diag.logs.length = 0;
  diag.reports.clear();
  for (const r of runners.splice(0)) await r.stop();
  // No process of any run the test made may outlive it: a child that is still alive holds its folder (the EBUSY of the folder removal below on Windows).
  // Every run of every task the test assigned is looked at, not only the active ones: the wrapper pid and the provider child pid, each checked against
  // the start time that was recorded (a live pid born at another time is a different process that reuses the number). A run that is finishing is waited for.
  const runs = new Map<string, RunView>();
  const collect = async () => {
    for (const c of sessionClients) {
      for (const v of await c.active({})) runs.set(v.id, v);
      for (const t of taskIds) for (const v of await c.byTask({ taskId: t })) runs.set(v.id, v);
    }
  };
  await collect();
  const stillAlive = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const v of runs.values()) {
      if (v.pid !== null && (await processState(v.pid, v.bornAt === null ? null : Date.parse(v.bornAt))) !== 'dead' && pidExists(v.pid)) out.push(`run ${v.id} wrapper pid ${v.pid}`);
      if (v.childPid !== null && (await processState(v.childPid, v.childBornAt === null ? null : Date.parse(v.childBornAt))) !== 'dead' && pidExists(v.childPid)) out.push(`run ${v.id} child pid ${v.childPid}`);
    }
    return out;
  };
  const deadline = Date.now() + 30_000;
  let alive = await stillAlive();
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(100);
    alive = await stillAlive();
  }
  sessionClients.splice(0);
  taskIds.clear();
  expect(alive, 'processes of runs that are still alive after the test and the runner stop').toEqual([]);
  for (const s of storages.splice(0)) await s.close();
  // A run that was stopped may still hold its folder for a moment (Windows); wait for it instead of a fixed short retry.
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

let n = 0;
function assignment(dir: string, prompt: string, timeoutSec = 30) {
  n++;
  taskIds.add(String(n));
  return {
    runKey: `task${n}:1:0`,
    taskId: String(n),
    taskRev: 1,
    provider: 'p1',
    model: 'test-model',
    profile: 'worker-small',
    account: null,
    reservationId: null,
    attempt: 1,
    spec: { prompt, cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec, runId: 'x' },
  };
}

/** The server side as a test double: it keeps a queue of work and records what the runner reports. */
function fakeServer() {
  const state = {
    queue: [] as Assignment[],
    cancel: [] as string[],
    log: [] as string[],
    receipts: [] as RunView[],
    results: [] as RunView[],
    heartbeats: [] as Array<{ runId: string; liveness: string }>,
    /** Calls that throw while this is true: the link is down. */
    down: false,
    claims: [] as number[],
    cacheHits: [] as string[],
  };
  const guard = () => {
    if (state.down) throw new Error('link down');
  };
  // A server that answers a repeated command id from its cache, without doing the work again.
  const cache = new Map<string, unknown>();
  const once = async <T>(id: string, fn: () => T | Promise<T>): Promise<T> => {
    if (cache.has(id)) {
      state.cacheHits.push(id);
      return cache.get(id) as T;
    }
    const r = await fn();
    cache.set(id, r);
    return r;
  };
  const handlers: Handlers<typeof runnerContract> = {
    async hello({ commandId }) {
      guard();
      return once(commandId, () => {
        state.log.push('hello');
        return { ok: true };
      });
    },
    async claim({ commandId, max }) {
      guard();
      return once(commandId, () => {
        state.claims.push(max);
        const assignments = state.queue.splice(0, max);
        const cancel = state.cancel.splice(0);
        return { assignments, cancel };
      });
    },
    async receipt({ run }) {
      guard();
      state.log.push(`receipt:${run.id}`);
      state.receipts.push(run);
      return { ok: true };
    },
    async heartbeat({ runId, liveness }) {
      guard();
      state.heartbeats.push({ runId, liveness });
      return { ok: true };
    },
    async result({ run }) {
      guard();
      state.log.push(`result:${run.id}`);
      state.results.push(run);
      return { ok: true };
    },
  };
  const t = createInprocTransport({ validateResponses: true });
  t.mount(runnerContract, handlers);
  return { state, link: client(runnerContract, t) };
}

async function setup(opts: { maxConcurrent?: number; staleSec?: number; pollMs?: number; stateFile?: string } = {}) {
  const storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  storages.push(storage);
  const dir = mkdtempSync(join(tmpdir(), 'kb-runner-'));
  dirs.push(dir);
  const provider = await loadFakeProvider({ id: 'p1', executable: process.execPath });
  const providers: ProviderLookup = { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] };
  const mod = await createSessions({ storage: storage.namespace('sessions'), providers, runRoot: join(dir, 'runs'), link: await createLocalLink(join(dir, 'runs')), ids: sequentialIds('run'), receiptTimeoutMs: 20_000 });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  const sessions = client(sessionsContract, t);
  sessionClients.push(sessions);
  const server = fakeServer();
  const make = () => {
    const r = createRunner({ runnerId: 'runner-a', machineId: 'pc-render', link: server.link, sessions, logger: collectingLogger, ...opts });
    const step = r.step.bind(r);
    r.step = async () => {
      const report = await step();
      diag.reports.set(r, report);
      return report;
    };
    runners.push(r);
    return r;
  };
  return { dir, sessions, server, make };
}

/** The state of every runner and run the test has, for the message of a timed-out wait. */
async function describeState(): Promise<string> {
  const lines: string[] = [];
  try {
    for (const r of runners) lines.push(`runner tracking [${r.tracking().join(', ')}], last report ${JSON.stringify(diag.reports.get(r) ?? null)}`);
    const runs = new Map<string, RunView>();
    for (const c of sessionClients) {
      for (const v of await c.active({})) runs.set(v.id, v);
      for (const t of taskIds) for (const v of await c.byTask({ taskId: t })) runs.set(v.id, v);
    }
    for (const v of runs.values()) lines.push(`run ${v.id} task ${v.taskId} status ${v.status}`);
    if (runs.size === 0) lines.push('no run');
  } catch (e) {
    lines.push(`state unavailable: ${(e as Error).message}`);
  }
  lines.push(`log (last 30 of ${diag.logs.length}):`, ...diag.logs.slice(-30));
  return lines.join('\n');
}

async function until(pred: () => boolean | Promise<boolean>, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}\n${await describeState()}`);
    await sleep(60);
  }
}

/** Ends the runs a runner tracks, on the machine, when the test says so. A run is made long (sleep=20000) so that how slowly the start is answered under load never decides the outcome. */
async function endTracked(runner: Runner, sessions: { cancel(req: { commandId: string; runId: string; reason: string }): Promise<unknown> }): Promise<string[]> {
  const ids = runner.tracking();
  for (const runId of ids) await sessions.cancel({ commandId: `test-end:${runId}`, runId, reason: 'the test ends the run' });
  return ids;
}

describe('remote runner', () => {
  it('a wait that times out says what the runner and its runs were doing', async () => {
    const { dir, server, make, sessions } = await setup();
    server.state.queue.push(assignment(dir, '[sleep=20000] hi'));
    const runner = make();
    await runner.step();
    const err = await until(() => false, 'never', 300).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/^timed out: never\n/);
    expect(err?.message).toMatch(/runner tracking \[.*\], last report \{"linked":true/);
    expect(err?.message).toMatch(/log \(last 30 of \d+\):/);
    expect(err?.message).toMatch(/run \S+ task \d+ status /);
    await endTracked(runner, sessions);
  });

  it('takes an assignment, starts it locally, and reports receipt, heartbeat and result in that order', async () => {
    const { dir, server, make } = await setup();
    const runner = make();
    server.state.queue.push(assignment(dir, 'hi'));
    await until(async () => (await runner.step()).results > 0 || server.state.results.length > 0, 'result');
    expect(server.state.log[0]).toBe('hello');
    const iRec = server.state.log.findIndex((l) => l.startsWith('receipt:'));
    const iRes = server.state.log.findIndex((l) => l.startsWith('result:'));
    expect(iRec).toBeGreaterThan(0);
    expect(iRes).toBeGreaterThan(iRec);
    const done = server.state.results[0]!;
    expect(done).toMatchObject({ status: 'ended', outcome: 'result' });
    expect(done.result).toMatchObject({ summary: 'hello' });
    expect(done.usage).toMatchObject({ input: 12, cachedInput: 5, output: 3 });
    expect(server.state.receipts[0]).toMatchObject({ id: done.id });
    expect(runner.tracking()).toEqual([]);
  });

  it('decides liveness locally: a run with a fresh heartbeat file is alive, one with an old file is unknown, never dead', async () => {
    const fresh = await setup({ staleSec: 3600 });
    const r1 = fresh.make();
    fresh.server.state.queue.push(assignment(fresh.dir, '[sleep=20000] hi'));
    await until(async () => {
      await r1.step();
      return fresh.server.state.heartbeats.length > 0;
    }, 'heartbeat of a fresh run');
    expect(fresh.server.state.heartbeats[0]?.liveness).toBe('alive');
    await endTracked(r1, fresh.sessions);
    await until(async () => (await r1.step(), fresh.server.state.results.length > 0), 'result');

    const stale = await setup({ staleSec: 0 });
    const r2 = stale.make();
    stale.server.state.queue.push(assignment(stale.dir, '[sleep=20000] hi'));
    await until(async () => {
      await r2.step();
      return stale.server.state.heartbeats.length > 0;
    }, 'heartbeat of a stale run');
    expect(stale.server.state.heartbeats.every((h) => h.liveness === 'unknown')).toBe(true);
    await endTracked(r2, stale.sessions);
    await until(async () => (await r2.step(), stale.server.state.results.length > 0), 'result');
  });

  it('keeps local runs going when the link is down and delivers the result once it is back', async () => {
    const { dir, server, make, sessions } = await setup();
    const runner = make();
    server.state.queue.push(assignment(dir, '[sleep=20000] hi'));
    await runner.step(); // claim + start while the link is up; the run lives for 20 s, so it is still there however long the start took
    const [runId] = runner.tracking();
    expect(runId).toBeDefined();
    expect(server.state.results).toHaveLength(0);
    server.state.down = true;
    let report = await runner.step();
    expect(report.linked).toBe(false);
    // The run ends while nobody can be told.
    await endTracked(runner, sessions);
    await until(async () => (await sessions.refresh({ runId: runId! })).run?.status === 'cancelled', 'local run ended');
    for (let i = 0; i < 3; i++) report = await runner.step();
    expect(report.linked).toBe(false);
    expect(server.state.results).toHaveLength(0);
    expect(runner.tracking()).toHaveLength(1);
    server.state.down = false;
    await until(async () => (await runner.step(), server.state.results.length > 0), 'result after link is back');
    expect(server.state.results[0]).toMatchObject({ id: runId, status: 'cancelled' });
    expect(runner.tracking()).toEqual([]);
  });

  it('a run that the server cancels ends cancelled and is reported as such', async () => {
    const { dir, server, make } = await setup();
    const runner = make();
    server.state.queue.push(assignment(dir, '[sleep=20000] hi'));
    await runner.step();
    const [id] = runner.tracking();
    server.state.cancel.push(id!);
    await until(async () => (await runner.step(), server.state.results.length > 0), 'cancelled result');
    expect(server.state.results[0]).toMatchObject({ id, status: 'cancelled' });
  });

  it('asks for no more than it has room for', async () => {
    const { dir, server, make, sessions } = await setup({ maxConcurrent: 1 });
    const runner = make();
    server.state.queue.push(assignment(dir, '[sleep=20000] one'), assignment(dir, 'two'));
    await runner.step();
    expect(server.state.claims[0]).toBe(1);
    await runner.step();
    expect(server.state.claims[1]).toBe(0);
    expect(server.state.queue).toHaveLength(1);
    await endTracked(runner, sessions);
    await until(async () => (await runner.step(), server.state.results.length > 0), 'first result');
    await until(async () => (await runner.step(), server.state.results.length > 1), 'second result');
    expect(server.state.queue).toHaveLength(0);
  });

  it('a restarted runner takes back the runs the machine already has and reports their results', async () => {
    const { dir, server, make, sessions } = await setup();
    const first = make();
    server.state.queue.push(assignment(dir, '[sleep=20000] hi'));
    await first.step();
    expect(first.tracking()).toHaveLength(1);
    await first.stop();
    const second = make(); // no memory of the first one
    expect(second.tracking()).toEqual([]);
    await second.step();
    expect(second.tracking()).toHaveLength(1); // adopted: the run is still on the machine
    await endTracked(second, sessions);
    await until(async () => (await second.step(), server.state.results.length > 0), 'result from the adopted run');
    expect(server.state.results).toHaveLength(1);
  });

  it('a restart does not repeat hello or claim command ids, so a caching server still hands out new work', async () => {
    const { dir, server, make } = await setup();
    const first = make();
    await first.step();
    await first.stop();
    const second = make();
    server.state.queue.push(assignment(dir, 'hi'));
    await until(async () => (await second.step(), server.state.results.length > 0), 'result handed out after the restart');
    expect(server.state.cacheHits).toEqual([]);
  });

  it('a run that ended while the link was down is still reported after a restart and a recovered link', async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), 'kb-runner-state-')), 'runner.json');
    dirs.push(join(stateFile, '..'));
    const { dir, server, make, sessions } = await setup({ stateFile });
    const first = make();
    server.state.queue.push(assignment(dir, '[sleep=20000] hi'));
    await first.step();
    const [runId] = first.tracking();
    expect(runId).toBeDefined();
    server.state.down = true;
    await first.step();
    await endTracked(first, sessions);
    await until(async () => (await sessions.refresh({ runId: runId! })).run?.status === 'cancelled', 'local run ended');
    await first.step(); // result report fails
    expect(server.state.results).toHaveLength(0);
    await first.stop();
    const second = make(); // restart: the run is no longer active in sessions
    expect((await sessions.active({})).length).toBe(0);
    server.state.down = false;
    await until(async () => (await second.step(), server.state.results.length > 0), 'result after restart');
    expect(server.state.results[0]).toMatchObject({ id: runId, status: 'cancelled' });
    expect(second.tracking()).toEqual([]);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({ formatVersion: 1, runs: [] });
  });

  it('a state file of a newer version is left alone', async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), 'kb-runner-state-')), 'runner.json');
    dirs.push(join(stateFile, '..'));
    writeFileSync(stateFile, JSON.stringify({ formatVersion: 9, runs: ['x'] }));
    const { server, make } = await setup({ stateFile });
    const r = make();
    await r.step();
    expect(r.tracking()).toEqual([]);
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).formatVersion).toBe(9);
    void server;
  });

  it('reports the same result again without harm: the command id is the run', async () => {
    const { dir, server, make } = await setup();
    const runner = make();
    server.state.queue.push(assignment(dir, 'hi'));
    await until(async () => (await runner.step(), server.state.results.length > 0), 'result');
    expect(server.state.results.filter((r) => r.id === server.state.results[0]!.id)).toHaveLength(1);
  });

  it('start() runs steps by itself until stop()', async () => {
    const { dir, server, make } = await setup({ pollMs: 30 });
    const runner = make();
    server.state.queue.push(assignment(dir, 'hi'));
    runner.start();
    await until(() => server.state.results.length > 0, 'result from the loop');
    await runner.stop();
    const claims = server.state.claims.length;
    await sleep(200);
    expect(server.state.claims.length).toBe(claims);
  });
});
