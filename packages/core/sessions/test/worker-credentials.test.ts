import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FORMAT_VERSIONS, nullLogger, sleep, systemClock } from '@kimbiseo/contracts';
import { loadFakeProvider, client, createInprocTransport, createTestStorage as createStorage, sequentialIds, removeDirPatiently } from '@kimbiseo/sdk/testing';
import type { ContractClient, ProviderLookup, Storage } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { RUN_UNSET_ENV, WORKER_HANDOFF_ENV, createSessions, runUnset, withoutNames } from '@kimbiseo/sessions';
import type { SessionsOptions, WorkerCredentials } from '@kimbiseo/sessions';

// Unit level: no process is started. The wrapper is replaced by a launcher that records what it is given and, when asked, writes the exit file at once.

const dirs: string[] = [];
const storages: Storage[] = [];
afterEach(async () => {
  for (const s of storages.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

interface Launch {
  runId: string;
  runDir: string;
  env: NodeJS.ProcessEnv;
}

async function setup(o: { workerCredentials?: WorkerCredentials; noProvider?: boolean; endAtOnce?: boolean } = {}) {
  const storage = await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  storages.push(storage);
  const dir = mkdtempSync(join(tmpdir(), 'kb-wcred-'));
  dirs.push(dir);
  const provider = await loadFakeProvider({ id: 'p1' });
  const providers: ProviderLookup = o.noProvider ? { get: () => undefined, list: () => [] } : { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] };
  const launches: Launch[] = [];
  // The launcher ends the run at once, so a refresh never has to look for a process (a unit test starts none).
  const endAtOnce = o.endAtOnce ?? true;
  const opts: SessionsOptions = {
    storage: storage.namespace('sessions'),
    providers,
    runRoot: join(dir, 'runs'),
    ids: sequentialIds('run'),
    receiptTimeoutMs: 5000,
    ...(o.workerCredentials ? { workerCredentials: o.workerCredentials } : {}),
    launcher: ({ runId, runDir, env }) => {
      launches.push({ runId, runDir, env });
      if (endAtOnce) writeFileSync(join(runDir, 'exit.json'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, code: 1, signal: null, endedAt: new Date().toISOString(), timedOut: false, error: 'stopped by the test' }));
      return { exited: () => endAtOnce };
    },
  };
  const mod = await createSessions(opts);
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  const sessions: ContractClient<typeof sessionsContract> = client(sessionsContract, t);
  let n = 0;
  const reserve = async (timeoutSec = 30) => {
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
      spec: { prompt: 'hi', cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec, runId: 'x' },
    });
    return run;
  };
  return { sessions, reserve, launches, dir };
}

/** A credential store in memory: the calls it gets, and the tokens it handed out. */
function recorder(o: { failIssue?: boolean; failRevoke?: boolean } = {}) {
  const issued: Array<{ runId: string; ttlSec: number; token: string }> = [];
  const revoked: string[] = [];
  const api: WorkerCredentials = {
    async issue(runId, ttlSec) {
      if (o.failIssue) throw new Error('the store is down');
      const token = `tok-${runId}-${issued.length}-${'x'.repeat(24)}`;
      issued.push({ runId, ttlSec, token });
      return token;
    },
    async revoke(runId) {
      revoked.push(runId);
      if (o.failRevoke) throw new Error('the store is down');
    },
  };
  return { api, issued, revoked };
}

function filesUnder(d: string): string[] {
  return readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

describe('the names a run does not inherit', () => {
  it('lists the server secrets, the declared session and the hand-off variable', () => {
    for (const n of ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_*', 'KIM_TOKEN', 'KIM_SESSION_ID', WORKER_HANDOFF_ENV]) expect(RUN_UNSET_ENV).toContain(n);
    expect(runUnset(['GIT_*', 'KIM_TOKEN'])).toEqual([...RUN_UNSET_ENV, 'GIT_*']);
  });

  it('drops names and prefixes without regard to case, and keeps the rest', () => {
    const out = withoutNames({ Kim_Http_Token: 'a', KIM_TELEGRAM_CHAT: 'b', kim_telegram_token: 'c', KIM_TOKEN: 'd', PATH: '/bin', OTHER: 'e' }, RUN_UNSET_ENV);
    expect(Object.keys(out).sort()).toEqual(['OTHER', 'PATH']);
  });
});

describe('a run gets its own worker credential', () => {
  it('issues one at start with a ttl a little over the timeout, and hands it to the wrapper in its start environment only', async () => {
    const rec = recorder();
    const { sessions, reserve, launches } = await setup({ workerCredentials: rec.api });
    const run = await reserve(45);
    await sessions.start({ commandId: 's1', runId: run.id });
    expect(rec.issued).toHaveLength(1);
    expect(rec.issued[0]).toMatchObject({ runId: run.id, ttlSec: 45 + 120 });
    expect(launches).toHaveLength(1);
    expect(launches[0]!.env[WORKER_HANDOFF_ENV]).toBe(rec.issued[0]!.token);
  });

  it('never writes the token to a file: the run folder holds no copy, and spec.json names what is unset', async () => {
    const rec = recorder();
    const { sessions, reserve, launches, dir } = await setup({ workerCredentials: rec.api });
    const run = await reserve();
    await sessions.start({ commandId: 's1', runId: run.id });
    const token = rec.issued[0]!.token;
    const files = filesUnder(join(dir, 'runs'));
    expect(files.some((f) => f.endsWith('spec.json'))).toBe(true);
    for (const f of files) expect(readFileSync(f, 'utf8').includes(token), f).toBe(false);
    const spec = JSON.parse(readFileSync(join(launches[0]!.runDir, 'spec.json'), 'utf8')) as { env: Record<string, string>; unsetEnv: string[] };
    for (const n of RUN_UNSET_ENV) expect(spec.unsetEnv).toContain(n);
    expect(spec.env.KIM_RUN_ID).toBe(run.id);
    expect(Object.keys(spec.env).map((k) => k.toUpperCase())).not.toContain('KIM_TOKEN');
    // The trace carries no token either.
    expect(JSON.stringify(await sessions.traceOutbox({ afterSeq: 0, limit: 1000 })).includes(token)).toBe(false);
  });

  it('the wrapper is started without the server secrets of this process', async () => {
    const saved = { ...process.env };
    process.env.KIM_HTTP_TOKEN = 'server-http';
    process.env.KIM_TELEGRAM_TOKEN = 'server-telegram';
    process.env.KIM_TOKEN = 'server-own';
    process.env.KIM_SESSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
    try {
      const rec = recorder();
      const { sessions, reserve, launches } = await setup({ workerCredentials: rec.api });
      const run = await reserve();
      await sessions.start({ commandId: 's1', runId: run.id });
      const names = Object.keys(launches[0]!.env).map((k) => k.toUpperCase());
      for (const n of ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_TOKEN', 'KIM_TOKEN', 'KIM_SESSION_ID']) expect(names, n).not.toContain(n);
      expect(names).toContain(WORKER_HANDOFF_ENV);
      expect(names).toContain('PATH'.toUpperCase());
    } finally {
      for (const k of ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_TOKEN', 'KIM_TOKEN', 'KIM_SESSION_ID']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('revokes the credential when the run ends', async () => {
    const rec = recorder();
    const { sessions, reserve } = await setup({ workerCredentials: rec.api, endAtOnce: true });
    const run = await reserve();
    await sessions.start({ commandId: 's1', runId: run.id });
    for (let i = 0; i < 100 && !rec.revoked.includes(run.id); i++) {
      await sessions.refresh({ runId: run.id });
      await sleep(20);
    }
    expect((await sessions.get({ runId: run.id }))?.status).toBe('ended');
    expect(rec.revoked).toContain(run.id);
  });

  it('revokes the credential when the run is marked lost (a start that cannot go on)', async () => {
    const rec = recorder();
    const { sessions, reserve } = await setup({ workerCredentials: rec.api, noProvider: true });
    const run = await reserve();
    const r = await sessions.start({ commandId: 's1', runId: run.id });
    expect(r.ok).toBe(false);
    expect((await sessions.get({ runId: run.id }))?.status).toBe('lost');
    expect(rec.issued).toHaveLength(0);
    expect(rec.revoked).toEqual([run.id]);
  });

  it('starts with no credential when there is no interface (a host without a store)', async () => {
    const { sessions, reserve, launches, dir } = await setup();
    const run = await reserve();
    const r = await sessions.start({ commandId: 's1', runId: run.id });
    expect(r.run.status).not.toBe('lost');
    expect(Object.keys(launches[0]!.env)).not.toContain(WORKER_HANDOFF_ENV);
    const spec = JSON.parse(readFileSync(join(dir, 'runs', run.id, 'spec.json'), 'utf8')) as { unsetEnv: string[] };
    expect(spec.unsetEnv).toContain('KIM_HTTP_TOKEN');
  });

  it('starts with no credential when the store fails to issue (fail-open)', async () => {
    const rec = recorder({ failIssue: true });
    const { sessions, reserve, launches } = await setup({ workerCredentials: rec.api });
    const run = await reserve();
    const r = await sessions.start({ commandId: 's1', runId: run.id });
    expect(r.run.status).not.toBe('lost');
    expect(launches).toHaveLength(1);
    expect(Object.keys(launches[0]!.env)).not.toContain(WORKER_HANDOFF_ENV);
  });

  it('a failing revoke does not stop the run from ending', async () => {
    const rec = recorder({ failRevoke: true });
    const { sessions, reserve } = await setup({ workerCredentials: rec.api, endAtOnce: true });
    const run = await reserve();
    await sessions.start({ commandId: 's1', runId: run.id });
    for (let i = 0; i < 100 && (await sessions.get({ runId: run.id }))?.status !== 'ended'; i++) {
      await sessions.refresh({ runId: run.id });
      await sleep(20);
    }
    expect((await sessions.get({ runId: run.id }))?.status).toBe('ended');
    expect(rec.revoked).toContain(run.id);
  });
});
