import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { killTree, nullLogger, parseTraceInputs, pidExists, sessionsContract, sleep, systemClock } from '@kimbiseo/contracts';
import type { ContractClient, Storage } from '@kimbiseo/contracts';
import { client, createLocalLink, loadFakeProvider, createInprocTransport, createTestStorage, removeDirPatiently, sequentialIds, WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';
import { fakeProviderCliPath } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';
import { endRuns } from './end-runs.js';
import type { ReservedRun } from './end-runs.js';

// The events of a run that the observation needs (core 4.4): start and end carry their times, a run with no output for a while is
// reported once per stretch, and a lost run carries the class of its loss.

const open: Storage[] = [];
const dirs: string[] = [];
const reserved: ReservedRun[] = [];
afterEach(async () => {
  try {
    await endRuns(reserved);
  } finally {
    for (const s of open.splice(0)) await s.close();
  }
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

async function setup(o: { idleAfterMs?: number; executable?: string } = {}) {
  const storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  open.push(storage);
  const dir = mkdtempSync(join(tmpdir(), 'kb-sev-'));
  dirs.push(dir);
  const provider = await loadFakeProvider({ id: 'p1', executable: o.executable ?? process.execPath });
  const mod = await createSessions({
    storage: storage.namespace('sessions'),
    providers: { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] },
    runRoot: join(dir, 'runs'),
    link: await createLocalLink(join(dir, 'runs')),
    ids: sequentialIds('run'),
    receiptTimeoutMs: WAIT_LIMIT_MS,
    ...(o.idleAfterMs !== undefined ? { idleAfterMs: o.idleAfterMs } : {}),
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  const sessions: ContractClient<typeof sessionsContract> = client(sessionsContract, t);
  let n = 0;
  const reserve = async (prompt: string) => {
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
      spec: { prompt, cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 600, runId: 'x' },
    });
    reserved.push({ sessions, id: run.id, runDir: run.runDir });
    return run;
  };
  const events = async (name: string) => (await sessions.traceOutbox({ afterSeq: 0, limit: 500 })).filter((e) => e.name === name);
  const until = async (runId: string, pred: (s: string) => boolean, ms = WAIT_LIMIT_MS) => {
    const end = Date.now() + ms;
    for (;;) {
      const { run } = await sessions.refresh({ runId });
      if (run && pred(run.status)) return run;
      if (Date.now() > end) throw new Error(`run ${runId} stuck in ${run?.status}`);
      await sleep(50);
    }
  };
  return { sessions, reserve, events, until };
}

describe('sessions.run.started and sessions.run.ended carry their times', () => {
  it('the start says how long the run waited after it was reserved, and the end says the wall time, how it ended and the tokens', async () => {
    const h = await setup();
    const run = await h.reserve('hi');
    await sleep(20);
    await h.sessions.start({ commandId: 's1', runId: run.id });
    const [started] = await h.events('sessions.run.started');
    expect(started!.inputs).toEqual(expect.objectContaining({ provider: 'p1', profile: 'worker-small' }));
    expect((started!.inputs as { reservedToStartMs: number }).reservedToStartMs).toBeGreaterThanOrEqual(20);
    await h.until(run.id, (s) => s === 'ended');
    const [ended] = await h.events('sessions.run.ended');
    const inputs = ended!.inputs as { wallMs: number; idleMs: number; exit: string; tokens: number };
    expect(inputs.exit).toBe('result');
    expect(inputs.tokens).toBe(15); // 12 input + 3 output
    expect(inputs.wallMs).toBeGreaterThanOrEqual(0);
    expect(inputs.idleMs).toBe(0);
  });
});

describe('sessions.run.idle', () => {
  it('is written once for a stretch with no output, matches its schema, and the end adds the stretch to idleMs', async () => {
    const h = await setup({ idleAfterMs: 150 });
    // The run lives until this test lets it go (below), not for a fixed time: a fixed 5 s run could end before a loaded machine let the test see it running.
    const release = join(mkdtempSync(join(tmpdir(), 'kb-sev-rel-')), 'release');
    dirs.push(join(release, '..'));
    const run = await h.reserve(`[waitfile=${release}]`);
    // A test that fails before it lets the run go must not leave the run waiting: the file is written and the run cancelled in the finally below.
    try {
      await h.sessions.start({ commandId: 's1', runId: run.id });
      // The idle watch looks only at a run whose start receipt has arrived (status running). Under load the process start alone can take longer
      // than any fixed idle wait, so wait for that readiness first, and give the idle event its own wait from there.
      const readyBy = Date.now() + WAIT_LIMIT_MS;
      for (;;) {
        const { run: now } = await h.sessions.refresh({ runId: run.id });
        if (now?.status === 'running') break;
        // Any other status than reserved or launching means the run is over before it was seen running: say so, instead of waiting for a timeout.
        if (!now || (now.status !== 'reserved' && now.status !== 'launching')) throw new Error(`the run ended before it was seen running: status ${now?.status ?? 'missing'}`);
        if (Date.now() > readyBy) throw new Error(`the run did not start within ${WAIT_LIMIT_MS} ms: status ${now.status}`);
        await sleep(50);
      }
      const end = Date.now() + WAIT_LIMIT_MS;
      while ((await h.events('sessions.run.idle')).length === 0) {
        const { run: now } = await h.sessions.refresh({ runId: run.id });
        if (Date.now() > end) throw new Error(`no idle event within ${WAIT_LIMIT_MS} ms of the run being seen running: status ${now?.status}`);
        await sleep(50);
      }
      for (let i = 0; i < 5; i++) {
        await h.sessions.refresh({ runId: run.id }); // more looks inside the same stretch add nothing
        await sleep(20);
      }
      const idle = await h.events('sessions.run.idle');
      expect(idle).toHaveLength(1);
      expect(idle[0]).toEqual(expect.objectContaining({ kind: 'decision', runId: run.id, outcome: 'idle' }));
      expect(parseTraceInputs('sessions.run.idle', idle[0]!.inputs)).toEqual({ ok: true });
      expect((idle[0]!.inputs as { sinceOutputMs: number }).sinceOutputMs).toBeGreaterThanOrEqual(150);
      writeFileSync(release, 'go');
      await h.until(run.id, (s) => s === 'ended');
      const [ended] = await h.events('sessions.run.ended');
      expect((ended!.inputs as { idleMs: number }).idleMs).toBeGreaterThan(0);
      expect(await h.events('sessions.run.idle')).toHaveLength(1);
    } finally {
      writeFileSync(release, 'go');
      await h.sessions.cancel({ commandId: 's1-end', runId: run.id, reason: 'the test is over' });
    }
  });

  it('a run that keeps producing output is never idle', async () => {
    const h = await setup({ idleAfterMs: 60_000 });
    const run = await h.reserve('hi');
    await h.sessions.start({ commandId: 's1', runId: run.id });
    await h.until(run.id, (s) => s === 'ended');
    expect(await h.events('sessions.run.idle')).toEqual([]);
  });
});

describe('sessions.run.lost carries the class of the loss', () => {
  it('a start that never got going is `start-failed`', async () => {
    const h = await setup({ executable: 'definitely-not-a-real-program-xyz' });
    const run = await h.reserve('hi');
    await h.sessions.start({ commandId: 's', runId: run.id });
    const [lost] = await h.events('sessions.run.lost');
    expect(lost!.error).toEqual({ class: 'start-failed', message: 'executable-not-found' });
    expect(lost!.inputs).toEqual(expect.objectContaining({ lastHeartbeatMs: null }));
  });

  it('a wrapper that disappeared is `vanished`, with the time since its last heartbeat', async (ctx) => {
    const h = await setup();
    // The run must still be alive when it is ended below, however long the start and the process list take: it waits for a file that is never written.
    const never = mkdtempSync(join(tmpdir(), 'kb-sev-never-'));
    dirs.push(never);
    const run = await h.reserve(`[waitfile=${join(never, 'release')}]`);
    const started = await h.sessions.start({ commandId: 's', runId: run.id });
    await h.sessions.refresh({ runId: run.id });
    if (!killTree(started.run.pid as number) && pidExists(started.run.pid as number)) {
      await h.sessions.cancel({ commandId: 'x', runId: run.id, reason: 'skip' });
      ctx.skip();
    }
    await h.until(run.id, (s) => s === 'lost');
    const [lost] = await h.events('sessions.run.lost');
    expect(lost!.error).toEqual({ class: 'vanished', message: 'wrapper-gone' });
  });
});

// [waitfile=...] of the scripted CLI is bounded (#2176): a test that fails before it writes the release file must not leave the fake provider waiting for ever.
describe('the scripted CLI [waitfile=...] is bounded', () => {
  it('ends as a failed run when the release file never comes before [waitmax]', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'kb-fake-wait-')), 'never');
    const r = spawnSync(process.execPath, [fakeProviderCliPath], { input: `[waitfile=${missing}] [waitmax=400]`, encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('release file never came');
  });

  it('ends when the process that started it is gone, whatever [waitmax] says', async () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'kb-fake-wait-')), 'never');
    // A middle process starts the fake with a long bound, prints its pid and exits at once; the fake must follow it.
    const middle = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, [${JSON.stringify(fakeProviderCliPath)}], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, windowsHide: true }); c.stdin.write(${JSON.stringify(`[waitfile=${missing}] [waitmax=600000]`)}); c.stdin.end(); console.log(c.pid); setTimeout(() => process.exit(0), 300);`;
    const out = spawnSync(process.execPath, ['-e', middle], { encoding: 'utf8', timeout: 30_000 });
    const pid = Number(out.stdout.trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    const end = Date.now() + WAIT_LIMIT_MS;
    while (pidExists(pid) && Date.now() < end) await sleep(100);
    expect(pidExists(pid)).toBe(false);
  });
});
