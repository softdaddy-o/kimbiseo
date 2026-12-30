import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceConflictError, conflictKey, nullLogger, sleep, systemClock } from '@kimbiseo/contracts';
import type { ContractClient, InspectResult, OwnedUnit, Provider, ProviderLookup, RunView, Storage, TraceEvent, VcsConflict, WorkspaceInstance, WorkspaceLookup } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { client, createLocalLink, createInprocTransport, createTestStorage, loadFakeProvider, removeDirPatiently, sequentialIds, WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';
import { endRuns } from './end-runs.js';
import type { ReservedRun } from './end-runs.js';

// The VCS conflict outcome of a run (vcs-conflicts.md 3.2 to 4.5): a typed prepare error, the claim of a run and its confirmation by `inspect`.

let storage: Storage;
let dir: string;
let sessions: ContractClient<typeof sessionsContract>;
const dirs: string[] = [];
const emptyGuards = { hooks: [], allowTools: [], denyCommands: [], allowModels: [] };

function conflict(over: Partial<Omit<VcsConflict, 'key'>> = {}): VcsConflict {
  const c = {
    vcs: 'p4' as const,
    kind: 'opened-in-other-unit' as const,
    resource: { type: 'path' as const, id: '//depot/a.cpp' },
    holder: { unit: { type: 'change' as const, ref: '72471' }, sameIdentity: true },
    phase: 'run' as const,
    at: '2026-12-12T00:00:00.000Z',
    ...over,
  };
  return { ...c, key: conflictKey(c) };
}

/** What the fake workspace does; each test sets it. */
const behaviour: { finalized: string[]; prepare?: () => Promise<void>; inspect?: (claim: { paths: string[]; units: string[] } | null) => Promise<InspectResult>; seenUnits?: OwnedUnit[] | undefined; withInspect: boolean } = { withInspect: true, finalized: [] };

function workspaces(): WorkspaceLookup {
  return {
    open: async () => {
      const inst: WorkspaceInstance = {
        prepare: async (task) => {
          behaviour.seenUnits = task.units;
          await behaviour.prepare?.();
          return { cwd: join(dir, 'work'), ref: { dir: join(dir, 'work') } };
        },
        finalize: async (_ref, outcome) => {
          behaviour.finalized.push(outcome);
          return { kept: true };
        },
        classify: async () => [],
        ...(behaviour.withInspect ? { inspect: async (_ref: unknown, claim: { paths: string[]; units: string[] } | null) => (behaviour.inspect ? behaviour.inspect(claim) : { violations: [], conflicts: [], notes: [] }) } : {}),
      };
      return inst;
    },
  } as unknown as WorkspaceLookup;
}

beforeEach(async () => {
  behaviour.prepare = undefined;
  behaviour.inspect = undefined;
  behaviour.seenUnits = undefined;
  behaviour.withInspect = true;
  behaviour.finalized = [];
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-vcs-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'work'), { recursive: true });
  const strict = await loadFakeProvider({ id: 'p1' });
  const fake: Provider = { ...strict, command: (spec) => strict.command({ ...spec, guards: emptyGuards, context: undefined, instructions: undefined }) };
  const providers: ProviderLookup = { get: (id) => (id === 'p1' ? fake : undefined), list: () => [{ id: 'p1', capabilities: fake.capabilities }] };
  const mod = await createSessions({ storage: storage.namespace('sessions'), providers, runRoot: join(dir, 'runs'), link: await createLocalLink(join(dir, 'runs')), ids: sequentialIds('run'), receiptTimeoutMs: WAIT_LIMIT_MS, workspaces: workspaces() });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  sessions = client(sessionsContract, t);
});
afterEach(async () => {
  try {
    await endRuns(reserved);
  } finally {
    await storage.close();
  }
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

const reserved: ReservedRun[] = [];
let n = 0;
async function reserve(prompt: string, units?: OwnedUnit[]) {
  n++;
  const { run } = await sessions.reserveRun({
    commandId: `vc${n}`,
    runKey: `vtask${n}:1:0`,
    taskId: String(n),
    taskRev: 1,
    provider: 'p1',
    model: 'test-model',
    profile: 'worker-small',
    attempt: 1,
    spec: { prompt, cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: emptyGuards, timeoutSec: 600, runId: 'x' } as never,
    workspace: { plugin: 'ws', options: {}, project: null, ...(units ? { units } : {}) },
  });
  reserved.push({ sessions, id: run.id, runDir: run.runDir });
  return run;
}
async function until(runId: string, pred: (r: RunView) => boolean, ms = WAIT_LIMIT_MS): Promise<RunView> {
  const end = Date.now() + ms;
  for (;;) {
    const { run } = await sessions.refresh({ runId });
    if (run && pred(run)) return run;
    if (Date.now() > end) throw new Error(`run ${runId} stuck in ${run?.status}`);
    await sleep(50);
  }
}
const finished = (r: RunView) => ['ended', 'lost', 'cancelled'].includes(r.status);
const named = async (name: string) => ((await sessions.traceOutbox({ afterSeq: 0, limit: 500 })) as unknown as TraceEvent[]).filter((e) => e.name === name);

describe('prepare', () => {
  it('a typed conflict ends the run as conflict at once: not lost, no process, the plugin got the units', async () => {
    const unit: OwnedUnit = { unitKey: '1111111111111111', vcs: 'p4', type: 'change', ref: '73620' };
    behaviour.prepare = async () => {
      throw new WorkspaceConflictError([conflict({ kind: 'unit-gone', phase: 'prepare' })]);
    };
    const run = await reserve('hi', [unit]);
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.ok).toBe(false);
    expect(started.run).toMatchObject({ status: 'ended', outcome: 'conflict', result: { phase: 'prepare', conflicts: [{ kind: 'unit-gone' }] } });
    expect(behaviour.seenUnits).toEqual([unit]);
    expect((await named('sessions.run.lost')).length).toBe(0);
    expect((await named('sessions.run.ended'))[0]).toMatchObject({ reason: 'workspace-conflict' });
  });

  it('any other prepare error is still a lost run', async () => {
    behaviour.prepare = async () => {
      throw new Error('p4 is down');
    };
    const run = await reserve('hi');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.run.status).toBe('lost');
    expect((await named('sessions.run.lost'))[0]).toMatchObject({ reason: 'workspace-prepare-failed' });
  });
});

describe('the units a run worked in', () => {
  const made = { unitKey: '3333333333333333', vcs: 'p4' as const, type: 'change' as const, ref: '9001', files: 2 };

  it('inspect reports them and the run record keeps them, whatever the outcome, for the dispatcher to register', async () => {
    behaviour.inspect = async () => ({ violations: [], conflicts: [], notes: [], units: [made] });
    const run = await reserve('hi');
    expect(run.workspace?.made).toEqual([]);
    await sessions.start({ commandId: 's', runId: run.id });
    const done = await until(run.id, finished);
    expect(done.outcome).toBe('result');
    expect(done.workspace).toMatchObject({ plugin: 'ws', units: [], made: [made] });
    expect((await sessions.get({ runId: run.id }))?.workspace?.made).toEqual([made]);
  });

  it('a violation reports none (the run is policy), and a plugin without units leaves the record as it was', async () => {
    behaviour.inspect = async () => ({ violations: ['edited a file it must not'], conflicts: [], notes: [], units: [made] });
    const bad = await reserve('hi');
    await sessions.start({ commandId: 's1', runId: bad.id });
    expect(await until(bad.id, finished)).toMatchObject({ outcome: 'policy', workspace: { made: [] } });
    behaviour.inspect = undefined;
    const none = await reserve('hi');
    await sessions.start({ commandId: 's2', runId: none.id });
    expect((await until(none.id, finished)).workspace?.made).toEqual([]);
  });
});

describe('a run that claims a conflict', () => {
  it('ends conflict when inspect confirms it, with the conflicts and notes in its result', async () => {
    behaviour.inspect = async (claim) => ({ violations: [], conflicts: claim ? [conflict()] : [], notes: ['a note'] });
    const run = await reserve('[claim] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    const done = await until(run.id, finished);
    expect(done).toMatchObject({ outcome: 'conflict', result: { phase: 'run', conflicts: [{ kind: 'opened-in-other-unit' }], notes: ['a note'] } });
  });

  it('the workspace is told conflict, which keeps the unit', async () => {
    behaviour.inspect = async () => ({ violations: [], conflicts: [conflict()], notes: [] });
    const run = await reserve('[claim] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    await until(run.id, finished);
    await until(run.id, () => behaviour.finalized.length > 0);
    expect(behaviour.finalized).toEqual(['conflict']);
    expect((await named('sessions.run.ended'))[0]).toMatchObject({ reason: 'workspace-conflict', inputs: { exit: 'conflict' } });
  });

  it('an answer that only quotes a claim is a result, and its work is kept', async () => {
    behaviour.inspect = async () => ({ violations: [], conflicts: [conflict()], notes: [] });
    const run = await reserve('[claim=prose] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    expect(await until(run.id, finished)).toMatchObject({ outcome: 'result' });
  });

  it('a claim that does not fit is invalid and retryable, never a result', async () => {
    const run = await reserve('[claim=bad] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    const done = await until(run.id, finished);
    expect(done).toMatchObject({ outcome: 'invalid', result: { retryable: true } });
    expect((done.result as { detail: string }).detail).toContain('conflict claim is not valid');
  });

  it('notes of inspect are kept in the trace of a run that ended as a result', async () => {
    behaviour.inspect = async () => ({ violations: [], conflicts: [], notes: ['opened in another client'] });
    const run = await reserve('hi');
    await sessions.start({ commandId: 's', runId: run.id });
    await until(run.id, finished);
    expect((await named('sessions.run.ended'))[0]).toMatchObject({ inputs: { workspaceNotes: ['opened in another client'] } });
  });

  it('passes the claimed paths to inspect', async () => {
    let seen: { paths: string[]; units: string[] } | null = null;
    behaviour.inspect = async (claim) => {
      seen = claim;
      return { violations: [], conflicts: [], notes: [] };
    };
    const run = await reserve('[claim] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    await until(run.id, finished);
    expect(seen).toEqual({ paths: ['//depot/a.cpp'], units: [] });
  });

  it('an unconfirmed claim is a retryable failure, so a model cannot skip work by claiming', async () => {
    const run = await reserve('[claim] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    const done = await until(run.id, finished);
    expect(done).toMatchObject({ outcome: 'fail', result: { reason: 'other', retryable: true } });
    expect((done.result as { detail: string }).detail).toContain('conflict-unconfirmed');
  });

  it('a capability claim ends as a result that carries the missing abilities, for the dispatcher to read; a claim that does not fit is invalid and retried', async () => {
    const run = await reserve('[nocap] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    const done = await until(run.id, finished);
    expect(done).toMatchObject({ outcome: 'result', result: { abilities: ['shell', 'jk'], summary: 'cannot run jk', kind: 'blocked' } });
    const bad = await reserve('[nocap=bad] hi');
    await sessions.start({ commandId: 's2', runId: bad.id });
    expect(await until(bad.id, finished)).toMatchObject({ outcome: 'invalid', result: { retryable: true } });
  });

  it('a run keeps the kind it stated: done only from its own outcome line, unstated when nobody asked for it, no result when it says not done or forgets the line', async () => {
    const said = await reserve('hi, end with KIM-OUTCOME: <word>');
    await sessions.start({ commandId: 's', runId: said.id });
    expect(await until(said.id, finished)).toMatchObject({ outcome: 'result', result: { kind: 'done' } });
    const silent = await reserve('hi');
    await sessions.start({ commandId: 's2', runId: silent.id });
    expect(await until(silent.id, finished)).toMatchObject({ outcome: 'result', result: { kind: 'unstated' } });
    const not = await reserve('[notdone] hi, end with KIM-OUTCOME: <word>');
    await sessions.start({ commandId: 's3', runId: not.id });
    expect(await until(not.id, finished)).toMatchObject({ outcome: 'fail', result: { retryable: false } });
    const forgot = await reserve('[noverdict] hi, end with KIM-OUTCOME: <word>');
    await sessions.start({ commandId: 's4', runId: forgot.id });
    expect(await until(forgot.id, finished)).toMatchObject({ outcome: 'invalid', result: { retryable: true } });
  });

  it('a plugin without inspect cannot confirm: the claim is unconfirmed', async () => {
    behaviour.withInspect = false;
    const run = await reserve('[claim] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    expect(await until(run.id, finished)).toMatchObject({ outcome: 'fail', result: { retryable: true } });
  });

  it('violations beat conflicts: the run ends policy whatever it claimed', async () => {
    behaviour.inspect = async () => ({ violations: ['a file was moved out of a foreign change'], conflicts: [conflict()], notes: [] });
    const run = await reserve('[claim] hi');
    await sessions.start({ commandId: 's', runId: run.id });
    expect(await until(run.id, finished)).toMatchObject({ outcome: 'policy' });
  });

  it('a run with no claim is judged as before, and notes do not change the outcome', async () => {
    behaviour.inspect = async () => ({ violations: [], conflicts: [conflict()], notes: ['only a note'] });
    const run = await reserve('hi');
    await sessions.start({ commandId: 's', runId: run.id });
    expect(await until(run.id, finished)).toMatchObject({ outcome: 'result' });
  });
});
