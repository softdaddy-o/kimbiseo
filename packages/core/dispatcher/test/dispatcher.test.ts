import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunView, Storage, TaskView } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { createDispatcher } from '@kimbiseo/dispatcher';

// The dispatcher is tested against scripted module clients, so each test can stop the saga at one exact step.

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
});

const NOW = '2030-01-01T00:00:00.000Z';

function task(over: Partial<TaskView> = {}): TaskView {
  return {
    id: 't1',
    rev: 1,
    state: 'ready',
    title: 'job',
    body: { prompt: 'job' },
    lane: 'fast',
    tier: 'small',
    priority: 0,
    runId: null,
    nextRunAt: null,
    ack: 'auto',
    createdAt: NOW,
    ...over,
    // A test names the old executor value; the dispatcher reads the set it stands for (assignee-model.md 3.1). A value it does not know is a kind that is not in the table.
    ...(over && 'executor' in over ? { assignees: executorSet((over as { executor?: string | null }).executor) } : {}),
  } as TaskView;
}

function executorSet(executor: string | null | undefined): string[] | null {
  if (executor === null || executor === undefined) return null;
  return executor === 'kim' ? ['kimbiseo:auto'] : executor === 'external' ? ['session:*', 'llm:*', 'person:*'] : [`${executor}:x`];
}

function run(over: Partial<RunView> = {}): RunView {
  return {
    id: 'r1',
    taskId: 't1',
    taskRev: 1,
    runKey: 't1:1:0',
    kind: 'work',
    status: 'running',
    provider: 'fake',
    model: 'm',
    profile: 'worker-small',
    account: null,
    reservationId: 'res1',
    runDir: '/x',
    pid: 100,
    childPid: 101,
    bornAt: NOW,
    childBornAt: NOW,
    attempt: 1,
    outcome: null,
    result: null,
    usage: null,
    modelsUsed: [],
    sessionId: null,
    reservedAt: NOW,
    startedAt: NOW,
    heartbeatAt: null,
    endedAt: null,
    ...over,
  } as RunView;
}

const ended = (over: Partial<RunView> = {}) =>
  run({
    status: 'ended',
    outcome: 'result',
    result: { summary: 'hello', text: 'hello', artifact: '/x/result.json', ack: 'auto', kind: 'done' },
    usage: { input: 10, cachedInput: 5, output: 3 },
    ...over,
  });

interface World {
  calls: string[];
  tasks: Map<string, TaskView>;
  runs: RunView[];
  failNextTransition: boolean;
  startResult: { ok: boolean; reason: string | null; run: RunView } | null;
  reserveRunKeys: string[];
  reserveRequests: Array<Record<string, unknown>>;
  /** When set, `reserveRun` refuses with this live run (the task already has a run). */
  refuseReserveWith?: RunView;
  /** Projects the scripted ledger answers with (`settings.executor` is the one field the dispatcher reads). */
  projects?: Array<{ id: string; settings: Record<string, unknown> }>;
  /** A run that appears right after the first `setExecutor` write (a claim that raced it); `holds` also makes the task `running`, so the undo is refused. */
  raceAfterWrite?: { holds: boolean };
  /** A transition event the scripted ledger refuses with this reason (the wake tests). */
  refuseEvent?: { event: string; reason: string };
  /** What the fake `sessions.cancel` answers as the run (a linked machine answers a run with `pendingCancel`). */
  cancelAnswer?: RunView | null;
  /** The task's `change` registrations the fake ledger answers with (V31 units); `unitOwners` follows the newest of each unit. */
  unitRows?: Array<{ unitKey: string; taskId: string; vcs: string; unitType: string; ref: string; machine: string | null; project: string | null; state: string; rev: number }>;
  /** The fake ledger's `unitOwners` throws. */
  unitOwnersError?: boolean;
  /** `reserveRun` takes the task's units away (and, with `'error'`, makes the ledger unreadable): the task gave a unit up while the run was being recorded. */
  unitsChangeOnReserve?: 'drop' | 'error';
  /** Every transition request that reached the scripted ledger, in order. */
  transitions?: Array<{ event: string; evidence: Record<string, unknown> }>;
  /** Calls of `setExecutor` that reached the ledger. */
  executorWrites?: Array<Record<string, unknown>>;
}

function world(initial: { tasks: TaskView[]; runs: RunView[] }): World {
  return {
    calls: [],
    tasks: new Map(initial.tasks.map((t) => [t.id, t])),
    runs: initial.runs,
    failNextTransition: false,
    startResult: null,
    reserveRunKeys: [],
    reserveRequests: [],
  };
}

async function build(w: World, startFailures = 3, extra: Record<string, unknown> = {}) {
  const log = (s: string) => w.calls.push(s);
  const ledger = {
    registerArtifact: async () => ({ ok: true, id: 'art-1' }),
    addThread: async (req: { commandId: string; text: string }) => {
      log(`thread ${req.commandId} ${req.text}`);
      return { ok: true, seq: 1 };
    },
    unitOwners: async (req: { taskId?: string }) => {
      if (w.unitOwnersError) throw new Error('ledger unreachable');
      const rows = w.unitRows ?? [];
      return { owners: [...new Set(rows.map((r) => r.unitKey))].flatMap((k) => { const last = rows.filter((r) => r.unitKey === k).sort((x, y) => x.rev - y.rev).at(-1)!; return last.state === 'released' || (req.taskId !== undefined && last.taskId !== req.taskId) ? [] : [{ unitKey: k, taskId: last.taskId, vcs: last.vcs, type: last.unitType, ref: last.ref, machine: last.machine, project: last.project }]; }) };
    },
    transitions: async () => [],
    asks: async () => [],
    get: async ({ id }: { id: string }) => w.tasks.get(id) ?? null,
    projects: async () => (w.projects ?? []).map((p) => ((p.settings as { executor?: string }).executor !== undefined && (p.settings as { assignees?: unknown }).assignees === undefined ? { ...p, settings: { ...p.settings, assignees: executorSet((p.settings as { executor?: string }).executor) } } : p)),
    setExecutor: async (req: Record<string, unknown>) => {
      (w.executorWrites ??= []).push(req);
      const t = w.tasks.get(req.taskId as string) as TaskView;
      const refused = (w.tasks.get(t.id) as TaskView).state === 'running' && String(req.commandId).endsWith(':undo');
      if (refused) return { ok: false, reason: 'running-task', state: t.state, rev: t.rev };
      w.tasks.set(t.id, { ...t, executor: req.executor, assignees: executorSet(req.executor as string | null) } as TaskView);
      if (w.raceAfterWrite && !String(req.commandId).endsWith(':undo')) {
        w.runs.push(run({ id: 'raced', taskId: t.id, status: 'running' }));
        if (w.raceAfterWrite.holds) w.tasks.set(t.id, { ...(w.tasks.get(t.id) as TaskView), state: 'running' } as TaskView);
      }
      return { ok: true, state: t.state, rev: t.rev };
    },
    setAssignees: async (req: Record<string, unknown>) => {
      (w.executorWrites ??= []).push(req);
      const t = w.tasks.get(req.taskId as string) as TaskView;
      if (t.state === 'running' && String(req.commandId).endsWith(':undo')) return { ok: false, reason: 'running-task', state: t.state, rev: t.rev };
      w.tasks.set(t.id, { ...t, assignees: req.assignees } as TaskView);
      return { ok: true, state: t.state, rev: t.rev };
    },
    setTier: async (req: Record<string, unknown>) => {
      const t = w.tasks.get(req.taskId as string) as TaskView;
      w.tasks.set(t.id, { ...t, tier: req.tier } as TaskView);
      if (w.raceAfterWrite && !String(req.commandId).endsWith(':undo')) w.runs.push(run({ id: 'raced', taskId: t.id, status: 'running' }));
      return { ok: true, state: t.state, rev: t.rev };
    },
    find: async ({ states }: { states?: string[] }) => [...w.tasks.values()].filter((t) => !states || states.includes(t.state)),
    transition: async (req: { commandId: string; event: string; taskId: string }) => {
      log(`transition ${req.event} ${req.commandId}`);
      (w.transitions ??= []).push({ event: req.event, evidence: (req as { evidence?: Record<string, unknown> }).evidence ?? {} });
      if (w.refuseEvent && w.refuseEvent.event === req.event) return { ok: false, reason: w.refuseEvent.reason, state: null, rev: null };
      if (w.failNextTransition) {
        w.failNextTransition = false;
        throw new Error('simulated crash');
      }
      const t = w.tasks.get(req.taskId) as TaskView;
      const next = { ...t, rev: t.rev + 1, state: req.event === 'run-start' ? 'running' : req.event === 'run-end:result' ? 'done' : t.state } as TaskView;
      if (req.event === 'run-start') (next as { runId: string | null }).runId = w.runs.find((r) => r.taskId === t.id)?.id ?? null;
      w.tasks.set(t.id, next);
      return { ok: true, state: next.state, rev: next.rev, rule: 'x', replayed: false };
    },
  };
  const sessions = {
    active: async () => w.runs.filter((r) => ['reserved', 'launching', 'running'].includes(r.status)),
    byTask: async ({ taskId }: { taskId: string }) => w.runs.filter((r) => r.taskId === taskId),
    get: async ({ runId }: { runId: string }) => w.runs.find((r) => r.id === runId) ?? null,
    refresh: async ({ runId }: { runId: string }) => ({ run: w.runs.find((r) => r.id === runId) ?? null }),
    start: async (req: { commandId: string; runId: string }) => {
      log(`start ${req.commandId}`);
      const res = w.startResult ?? { ok: true, reason: null, run: run({ id: req.runId }) };
      w.runs = w.runs.map((r) => (r.id === req.runId ? res.run : r));
      return res;
    },
    cancel: async (req: { commandId: string; runId: string; cause?: string }) => {
      log(`cancel ${req.commandId}`);
      if (req.cause) log(`cause ${req.commandId} ${req.cause}`);
      return { run: w.cancelAnswer ?? null };
    },
    reserveRun: async (req: { runKey: string; taskId: string; taskRev: number; attempt: number }) => {
      log(`reserveRun ${req.runKey}`);
      w.reserveRequests.push(req as unknown as Record<string, unknown>);
      w.reserveRunKeys.push(req.runKey);
      if (w.unitsChangeOnReserve === 'drop') w.unitRows = [];
      if (w.unitsChangeOnReserve === 'error') w.unitOwnersError = true;
      if (w.refuseReserveWith) return { run: w.refuseReserveWith, created: false, refused: 'task-has-live-run' };
      const r = run({ id: `new-${w.reserveRunKeys.length}`, runKey: req.runKey, status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, taskRev: req.taskRev, attempt: req.attempt });
      w.runs.push(r);
      return { run: r, created: true };
    },
  };
  const tokens = {
    record: async (req: { commandId: string }) => {
      log(`record ${req.commandId}`);
      return { ok: true, recorded: true };
    },
    reserve: async () => ({ allow: true, reservationId: 'res', account: null, reasonCode: 'ok' }),
    release: async (req: { commandId: string }) => {
      log(`release ${req.commandId}`);
      return { ok: true };
    },
  };
  const d = await createDispatcher({
    storage,
    ledger: ledger as never,
    sessions: sessions as never,
    tokens: tokens as never,
    providers: () => [{ id: 'fake', capabilities: { structuredOutput: 'none' } }] as never,
    profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] } },
    workDir: '/work',
    maxStartFailures: startFailures,
    ...extra,
  } as never);
  return d;
}

describe('dispatcher saga recovery', () => {
  it('S2: records usage before applying, and resends it with the same command id after an interrupted apply', async () => {
    const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [ended()] });
    const d = await build(w);
    w.failNextTransition = true;
    await expect(d.tick()).rejects.toThrow('simulated crash');
    // The crash happened after the usage was sent, and before the result reached the ledger.
    expect(w.calls).toEqual(['record usage:r1', 'transition run-end:result apply:r1']);

    w.calls.length = 0;
    await d.tick();
    expect(w.calls.slice(0, 2)).toEqual(['record usage:r1', 'transition run-end:result apply:r1']);
    expect(w.tasks.get('t1')?.state).toBe('done');
  });

  it('S1+S2: a run that ended before V4 was recorded is repaired, billed and applied in that order', async () => {
    const w = world({ tasks: [task({ state: 'ready', rev: 1 })], runs: [ended()] });
    const d = await build(w);
    await d.tick();
    expect(w.calls.slice(0, 3)).toEqual(['record usage:r1', 'transition run-start v4:t1:1:0', 'transition run-end:result apply:r1']);
    expect(w.tasks.get('t1')?.state).toBe('done');
  });

  describe('the run-end registration of the units a run worked in (vcs-conflicts.md 5)', () => {
    const MADE = (files: number, key = 'eeeeeeeeeeeeeeee') => ({ unitKey: key, vcs: 'p4', type: 'change', ref: '9001', files });
    const endedWith = (made: unknown[]) => ended({ workspace: { plugin: 'workspace-p4', project: 'p', units: [], made } } as Partial<RunView>);

    it('a unit with files is registered for the task before the end is applied, an empty one is not', async () => {
      const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [endedWith([MADE(2), MADE(0, 'ffffffffffffffff')])] });
      await (await build(w)).tick();
      const reg = w.calls.findIndex((c) => c === 'transition claim-unit unit:r1:eeeeeeeeeeeeeeee');
      expect(reg).toBeGreaterThan(-1);
      expect(w.calls.some((c) => c.includes('unit:r1:ffffffffffffffff'))).toBe(false);
      expect(reg).toBeLessThan(w.calls.findIndex((c) => c.startsWith('transition run-end:result')));
    });

    it('a unit another task owns is one system thread entry and the end is still applied; any other failure is only logged', async () => {
      const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [endedWith([MADE(1)])] });
      w.refuseEvent = { event: 'claim-unit', reason: 'unit-owned' };
      await (await build(w)).tick();
      expect(w.calls.some((c) => c.startsWith('thread unit-note:r1:eeeeeeeeeeeeeeee'))).toBe(true);
      expect(w.calls.some((c) => c.startsWith('transition run-end:result'))).toBe(true);
      const w2 = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [endedWith([MADE(1)])] });
      w2.failNextTransition = true;
      await (await build(w2)).tick();
      expect(w2.calls.some((c) => c.startsWith('transition run-end:result'))).toBe(true);
      expect(w2.calls.some((c) => c.startsWith('thread'))).toBe(false);
    });
  });

  it('S1: carries on with a reserved run instead of cancelling it', async () => {
    const reserved = run({ status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, startedAt: null });
    const w = world({ tasks: [task()], runs: [reserved] });
    w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
    const d = await build(w);
    await d.tick();
    expect(w.calls).toContain('start start:t1:1:0');
    expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
    // ...and then finishes the interrupted step 5.
    expect(w.calls).toContain('transition run-start v4:t1:1:0');
  });

  it('S1: repairs a missing V4 for a run that already has a receipt, and records that it re-attached', async () => {
    const w = world({ tasks: [task()], runs: [run({ status: 'running' })] });
    const d = await build(w);
    await d.tick();
    expect(w.calls).toEqual(['transition run-start v4:t1:1:0']);
    const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 50 });
    expect(out.map((e) => e.name)).toContain('dispatcher.run.reattached');
  });

  describe('occupancy v2 stage 3a: the V4 executor guard (N4)', () => {
    it('S1: a start whose V4 is refused because the executor changed after the candidate was read undoes the run, the token and the lease', async () => {
      const w = world({ tasks: [task()], runs: [] });
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      w.refuseEvent = { event: 'run-start', reason: 'executor-external' };
      const d = await build(w, 3);
      const r = await d.tick();
      expect(r.stalled).toMatch(/executor-external/);
      expect(w.calls).toContain('cancel cancel:new-1');
      expect(w.calls).toContain('cause cancel:new-1 start-refused');
      expect(w.calls).toContain('release release:new-1');
      expect(w.tasks.get('t1')?.state).toBe('ready');
    });

    it('settle: a run found with a ready task whose V4 repair is refused for the executor is cancelled, not left running', async () => {
      const w = world({ tasks: [task()], runs: [run({ status: 'running' })] });
      w.refuseEvent = { event: 'run-start', reason: 'executor-external' };
      const d = await build(w);
      await d.tick();
      expect(w.calls).toContain('cancel cancel:r1');
      expect(w.calls).toContain('release release:r1');
    });

    it('a run undone for the executor is not a failed start: the next real failure does not reach the limit early', async () => {
      const reserved = run({ id: 'r1', status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, startedAt: null });
      const w = world({ tasks: [task({ executor: 'external' } as Partial<TaskView>)], runs: [reserved] });
      const d = await build(w, 2);
      await d.tick();
      expect(w.calls).toContain('cancel cancel:r1');
      expect(w.calls).toContain('cause cancel:r1 start-refused');
      // the fake cancel leaves the run as it was: a real cancel ends it and stores the cause. The task is for kim again; its first real start fails.
      w.runs = [{ ...reserved, status: 'cancelled', endCause: 'start-refused' } as RunView];
      w.tasks.set('t1', task());
      w.startResult = { ok: false, reason: 'spawn-failed', run: run({ id: 'new-1', status: 'lost', pid: null }) };
      await d.tick();
      expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
    });

    it('the units the task owns on this machine and project go with the run, for a plugin that honours them (vcs-conflicts.md 5)', async () => {
      const K = 'aaaaaaaaaaaaaaaa';
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w.unitRows = [
        { unitKey: K, taskId: 't1', vcs: 'p4', unitType: 'change', ref: '73620', machine: null, project: 'p1', state: 'opened', rev: 1 },
        { unitKey: 'bbbbbbbbbbbbbbbb', taskId: 't1', vcs: 'p4', unitType: 'change', ref: '73621', machine: null, project: 'p2', state: 'opened', rev: 1 },
        { unitKey: 'cccccccccccccccc', taskId: 't1', vcs: 'p4', unitType: 'change', ref: '73622', machine: null, project: 'p1', state: 'opened', rev: 1 },
        { unitKey: 'cccccccccccccccc', taskId: 't1', vcs: 'p4', unitType: 'change', ref: '73622', machine: null, project: 'p1', state: 'released', rev: 2 },
      ];
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const mk = (adopt: boolean) => ({
        placement: { machineId: 'm1', machines: { schemaVersion: 3 as const, machines: { m1: { workspaces: { p1: { plugin: 'workspace-fake-vcs', options: {} } } } } } },
        workspaces: { conflictsOf: () => ({ kinds: [], adopt, vcs: 'p4' }), open: async () => undefined },
      });
      const d = await build(w, 3, mk(true));
      await d.tick();
      expect((w.reserveRequests[0]!.workspace as { units?: unknown[] }).units).toEqual([{ unitKey: K, vcs: 'p4', type: 'change', ref: '73620' }]);
      // a unit of another machine is not carried, and a ledger that cannot answer gives no units (the run starts)
      const w3 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w3.unitRows = [...(w.unitRows ?? []), { unitKey: 'dddddddddddddddd', taskId: 't1', vcs: 'p4', unitType: 'change', ref: '1', machine: 'other', project: 'p1', state: 'opened', rev: 1 }];
      w3.startResult = w.startResult;
      await (await build(w3, 3, mk(true))).tick();
      expect((w3.reserveRequests[0]!.workspace as { units: Array<{ ref: string }> }).units.map((u) => u.ref)).toEqual(['73620']);
      const w4 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w4.unitRows = w.unitRows;
      w4.unitOwnersError = true;
      w4.startResult = w.startResult;
      await (await build(w4, 3, mk(true))).tick();
      expect(w4.reserveRequests).toHaveLength(1);
      expect((w4.reserveRequests[0]!.workspace as { units?: unknown[] }).units).toBeUndefined();
      const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w2.unitRows = w.unitRows;
      w2.startResult = w.startResult;
      const d2 = await build(w2, 3, mk(false));
      await d2.tick();
      expect((w2.reserveRequests[0]!.workspace as { units?: unknown[] }).units).toBeUndefined();
    });

    it('a unit the task gave up while the run was being recorded: the run is cancelled with start-refused, the token released, no start; a ledger that cannot answer lets it go on', async () => {
      const mk = () => ({
        placement: { machineId: 'm1', machines: { schemaVersion: 3 as const, machines: { m1: { workspaces: { p1: { plugin: 'workspace-fake-vcs', options: {} } } } } } },
        workspaces: { conflictsOf: () => ({ kinds: [], adopt: true, vcs: 'p4' }), open: async () => undefined },
      });
      const row = { unitKey: 'aaaaaaaaaaaaaaaa', taskId: 't1', vcs: 'p4', unitType: 'change', ref: '73620', machine: null, project: 'p1', state: 'opened', rev: 1 };
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w.unitRows = [row];
      w.unitsChangeOnReserve = 'drop';
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const d = await build(w, 3, mk());
      await d.tick();
      expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
      expect(w.calls).toContain('cancel cancel:new-1');
      expect(w.calls).toContain('cause cancel:new-1 start-refused');
      expect(w.calls).toContain('release release:new-1');
      expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
      // unreadable at the second read: fail open, the run starts
      const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w2.unitRows = [row];
      w2.unitsChangeOnReserve = 'error';
      w2.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      await (await build(w2, 3, mk())).tick();
      expect(w2.calls.some((c) => c.startsWith('start '))).toBe(true);
      expect(w2.calls).not.toContain('cancel cancel:new-1');
    });

    it('a conflict at prepare is decided from ready at the start site (V29): no run-start and no failed start', async () => {
      const w = world({ tasks: [task()], runs: [] });
      const conflict = { key: 'k1', vcs: 'p4', kind: 'exclusive-lock', resource: { type: 'path', id: '//depot/A.cpp' }, holder: { sameIdentity: false }, phase: 'prepare', at: '2030-01-01T00:00:00.000Z' };
      w.startResult = { ok: false, reason: 'workspace-conflict', run: run({ id: 'new-1', status: 'ended', outcome: 'conflict', pid: null, childPid: null, result: { summary: 'conflict at prepare', phase: 'prepare', conflicts: [conflict], notes: [], supportsRecheck: true, adopt: false } } as Partial<RunView>) };
      const d = await build(w, 1);
      await d.tick();
      expect(w.calls.some((c) => c.startsWith('transition run-end:conflict apply:new-1'))).toBe(true);
      expect(w.calls.some((c) => c.startsWith('transition run-start'))).toBe(false);
      expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
    });

    it('a conflict at prepare that the ledger refuses, or that cannot be read, falls back to the old path (fail open): run-start, then the run-end:invalid settlement, and no failed start', async () => {
      const conflict = { key: 'k1', vcs: 'p4', kind: 'exclusive-lock', resource: { type: 'path', id: '//depot/A.cpp' }, holder: { sameIdentity: false }, phase: 'prepare', at: '2030-01-01T00:00:00.000Z' };
      for (const how of ['refused', 'unreadable']) {
        const w = world({ tasks: [task()], runs: [] });
        if (how === 'refused') w.refuseEvent = { event: 'run-end:conflict', reason: 'not-ready' };
        else w.unitOwnersError = true;
        w.startResult = { ok: false, reason: 'workspace-conflict', run: run({ id: 'new-1', status: 'ended', outcome: 'conflict', pid: null, childPid: null, result: { summary: 'conflict at prepare', phase: 'prepare', conflicts: [conflict], notes: [], supportsRecheck: true, adopt: false } } as Partial<RunView>) };
        const d = await build(w, 3);
        await d.tick();
        await d.tick();
        expect(w.calls.some((c) => c.startsWith('transition run-start'))).toBe(true);
        expect(w.calls.some((c) => c.startsWith('transition run-end:invalid'))).toBe(true);
        expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
      }
    });

    it('settle: a refusal for another reason (a stale rev) leaves the run alone', async () => {
      const w = world({ tasks: [task()], runs: [run({ status: 'running' })] });
      w.refuseEvent = { event: 'run-start', reason: 'rev-mismatch' };
      const d = await build(w);
      await d.tick();
      expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
    });
  });

  it('uses a new run key for each start attempt of the same task revision, counted from stored runs', async () => {
    const lost = (i: number) => run({ id: `old${i}`, runKey: `t1:1:${i}`, status: 'lost', pid: null, childPid: null, bornAt: null, childBornAt: null });
    const w = world({ tasks: [task()], runs: [lost(0)] });
    w.startResult = { ok: false, reason: 'no such program', run: run({ status: 'lost', pid: null }) };
    const d = await build(w, 3);
    await d.tick();
    expect(w.reserveRunKeys).toEqual(['t1:1:1']);
    // Second failure: nothing yet. Third failure (counted from stored runs): V11 from ready (a judgment wait); code never holds a task.
    expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
    w.runs = [lost(0), lost(1)];
    w.calls.length = 0;
    await d.tick();
    expect(w.reserveRunKeys.at(-1)).toBe('t1:1:2');
    expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(true);
    expect(w.calls.some((c) => c.startsWith('transition hold'))).toBe(false);
  });
});

describe('dispatcher: a cancel that is not a failed start is read from the stored run, not from memory', () => {
  it('runs cancelled with a stored endCause do not count toward the start failures; plain lost runs do', async () => {
    const stored = (i: number, endCause: 'workspace-busy' | null) => run({ id: `old${i}`, runKey: `t1:1:${i}`, status: 'cancelled', pid: null, childPid: null, bornAt: null, childBornAt: null, endCause });
    const w = world({ tasks: [task()], runs: [stored(0, 'workspace-busy'), stored(1, 'workspace-busy'), stored(2, 'workspace-busy')] });
    w.startResult = { ok: false, reason: 'no such program', run: run({ status: 'lost', pid: null }) };
    const d = await build(w, 3);
    await d.tick();
    // three busy cancels are not three failed starts: the key counts them (t1:1:3) but the task is not failed
    expect(w.reserveRunKeys).toEqual(['t1:1:3']);
    expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
  });
});

describe('dispatcher: runs on linked machines (start contract)', () => {
  const linked = (over: Partial<RunView> = {}) => run({ status: 'launching', machine: 'build-2', step: 'awaiting-receipt', ...over } as Partial<RunView>);

  it('a start that answers ok with a live run that has no receipt yet records V4 as for a local run, and never cancels it', async () => {
    const w = world({ tasks: [task()], runs: [] });
    w.startResult = { ok: true, reason: null, run: linked() };
    const d = await build(w);
    await d.tick();
    expect(w.calls).toContain('transition run-start v4:t1:1:0');
    expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
    expect(w.calls.some((c) => c.startsWith('release'))).toBe(false);
  });

  it('a start that ends with the run `unknown` is not cancelled and its budget is not released while the run may exist', async () => {
    const w = world({ tasks: [task()], runs: [] });
    w.startResult = { ok: true, reason: null, run: linked({ status: 'unknown', step: 'spawning' }) };
    const d = await build(w);
    await d.tick();
    expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
    expect(w.tasks.get('t1')?.state).toBe('running');
  });

  it('a failed start (ok false) whose run is `unknown` is never cancelled', async () => {
    const w = world({ tasks: [task()], runs: [] });
    w.startResult = { ok: false, reason: 'weird', run: linked({ status: 'unknown', step: 'spawning' }) };
    const d = await build(w);
    await d.tick();
    expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
    // A failed start of a run that did not start still cancels it, as before.
    const w2 = world({ tasks: [task()], runs: [] });
    w2.startResult = { ok: false, reason: 'weird', run: run({ status: 'launching', pid: null }) };
    const d2 = await build(w2);
    await d2.tick();
    expect(w2.calls.some((c) => c.startsWith('cancel'))).toBe(true);
  });

  it('a reserved run carried on after a restart whose start fails with the run `unknown` is not cancelled either', async () => {
    const reserved = run({ status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, startedAt: null });
    const w = world({ tasks: [task()], runs: [reserved] });
    w.startResult = { ok: false, reason: 'weird', run: linked({ status: 'unknown', step: 'spawning' }) };
    const d = await build(w);
    await d.tick();
    expect(w.calls).toContain('start start:t1:1:0');
    expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
  });

  it('one run per task: a refused reserve (the task has a live run, also an `unknown` one) starts nothing, releases only its own budget and skips the task', async () => {
    const live = run({ id: 'live-1', status: 'unknown', machine: 'build-2', runKey: 't1:1:0' } as Partial<RunView>);
    const w = world({ tasks: [task()], runs: [] });
    w.refuseReserveWith = live;
    const d = await build(w);
    const r = await d.tick();
    expect(w.reserveRunKeys).toEqual(['t1:1:0']);
    expect(w.calls.some((c) => c.startsWith('start'))).toBe(false);
    expect(w.calls.some((c) => c.startsWith('transition'))).toBe(false);
    expect(w.calls.some((c) => c.startsWith('cancel'))).toBe(false);
    // The token reservation of this try goes back under its own command id, never the id of the live run's release.
    expect(w.calls).toContain('release release:refused:t1:1:0');
    expect(w.calls).not.toContain('release release:live-1');
    expect(r.stalled).toMatch(/live run/);
    const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 50 });
    expect(out.filter((e) => e.name === 'dispatcher.candidate.skipped').some((e) => e.reason === 'task-has-live-run')).toBe(true);
  });
});

describe('dispatcher placement (machines.json)', () => {
  const machines = (m: Record<string, Record<string, { plugin: string; options?: Record<string, unknown> }>>) => ({
    schemaVersion: 3 as const,
    machines: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { workspaces: Object.fromEntries(Object.entries(v).map(([p, e]) => [p, { plugin: e.plugin, options: e.options ?? {} }])) }])),
  });

  it('queue lists ready tasks in dispatch order with the reason the last round passed one over, and external ones last', async () => {
    const w = world({ tasks: [task({ id: 'a', project: 'p1', priority: 5 } as Partial<TaskView>), task({ id: 'b', priority: 9, executor: 'external' } as Partial<TaskView>), task({ id: 'c', priority: 1 } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ other: { p1: { plugin: 'workspace-none' } } }) } });
    const before = await d.handlers.queue({ limit: 10 }, undefined as never);
    expect(before.rows.map((r) => [r.taskId, r.status])).toEqual([['a', 'next'], ['c', 'next'], ['b', 'external']]);
    await d.tick();
    const after = await d.handlers.queue({ limit: 10 }, undefined as never);
    expect(after.rows[0]).toMatchObject({ taskId: 'a', status: 'skipped', reason: 'workspace-unmapped' });
    expect(after.rows.at(-1)).toMatchObject({ taskId: 'b', status: 'external', reason: null });
    // every row carries the effective set of actors
    expect(Object.fromEntries(after.rows.map((r) => [r.taskId, r.assignees]))).toEqual({ a: ['kimbiseo:auto'], b: ['session:*', 'llm:*', 'person:*'] });
  });

  it('a ready task whose project no machine maps is passed over with a note in its thread in the same round, once, saying what is missing (never silent)', async () => {
    const w = world({ tasks: [task({ id: 'u1', project: 'P-nowhere' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ other: { p1: { plugin: 'workspace-none' } } }) } });
    await d.tick();
    await d.tick();
    const notes = w.calls.filter((c) => c.startsWith('thread unmapped:'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/No workspace is mapped for project P-nowhere on machine m1.*machines\.json/);
    expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0]).toMatchObject({ taskId: 'u1', status: 'skipped', reason: 'workspace-unmapped' });
  });

  it('changeLink fills the submitLink of the workspace entry that serves the project, without listing anything', async () => {
    const w = world({ tasks: [], runs: [] });
    const entry = (link?: string) => ({ plugin: 'workspace-p4', ...(link ? { options: { submitLink: link } } : {}) });
    const none = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ m1: { 'p4-read': entry() } }) } });
    expect(await none.handlers.changeLink({ items: [{ ref: '5', project: null }] }, undefined as never)).toEqual({ rows: [{ ref: '5', link: null }] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ m1: { 'P-a': entry('http://a/{change}/go'), 'P-b*': entry('http://b/{change}'), '*': entry('http://any/{change}') } }) } });
    expect(await d.handlers.changeLink({ items: [{ ref: '5', project: 'P-a' }, { ref: '6', project: 'P-b2' }, { ref: '7', project: null }, { ref: '8', project: 'P-zzz' }, { ref: '9' }, { ref: '10', project: '' }] }, undefined as never)).toEqual({
      rows: [{ ref: '5', link: 'http://a/5/go' }, { ref: '6', link: 'http://b/6' }, { ref: '7', link: null }, { ref: '8', link: null }, { ref: '9', link: null }, { ref: '10', link: null }],
    });
  });

  it('changeLink gives no link for a template with {workspace} when the entry does not say how to ask the page', async () => {
    const w = world({ tasks: [], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ m1: { 'P-a': { plugin: 'workspace-p4', options: { submitLink: 'http://a/{change}?w={workspace}' } } } }) } });
    expect(await d.handlers.changeLink({ items: [{ ref: '5', project: 'P-a' }] }, undefined as never)).toEqual({ rows: [{ ref: '5', link: null }] });
  });

  it('pendingChanges lists what the workspace plugin lists and says when no workspace can', async () => {
    const w = world({ tasks: [], runs: [] });
    const none = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ m1: { 'p4-read': { plugin: 'workspace-p4' } } }) } });
    expect(await none.handlers.pendingChanges({}, undefined as never)).toEqual({ available: false, error: null, rows: [] });
    const workspaces = { open: async () => ({ pending: async () => [{ change: '5', description: 'one', files: 2, ready: true, notReady: [], link: 'x/5' }] }) };
    const d = await build(w, 3, { workspaces, placement: { machineId: 'm1', machines: machines({ m1: { 'p4-read': { plugin: 'workspace-p4', options: { listPending: true } }, other: { plugin: 'workspace-p4' }, 'docs-code': { plugin: 'workspace-git-clone' } } }) } });
    expect(await d.handlers.pendingChanges({}, undefined as never)).toEqual({ available: true, error: null, rows: [{ workspace: 'p4-read', change: '5', description: 'one', files: 2, ready: true, notReady: [], link: 'x/5' }] });
  });

  it('pendingChanges shares one read between callers and keeps a failure for a short time', async () => {
    const w = world({ tasks: [], runs: [] });
    let opens = 0;
    const workspaces = { open: async () => { opens += 1; throw new Error('p4 down'); } };
    const d = await build(w, 3, { workspaces, placement: { machineId: 'm1', machines: machines({ m1: { 'p4-read': { plugin: 'workspace-p4', options: { listPending: true } } } }) } });
    const [x, y] = await Promise.all([d.handlers.pendingChanges({}, undefined as never), d.handlers.pendingChanges({}, undefined as never)]);
    expect(x.error).toBe('the change list read failed');
    expect(y).toEqual(x);
    await d.handlers.pendingChanges({}, undefined as never);
    expect(opens).toBe(1);
  });

  it('queue forgets the reason of a task that left ready', async () => {
    const w = world({ tasks: [task({ id: 'a', project: 'p1', priority: 5 } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ other: { p1: { plugin: 'workspace-none' } } }) } });
    await d.tick();
    expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0]).toMatchObject({ status: 'skipped' });
    const held = w.tasks.get('a')!;
    w.tasks.set('a', { ...held, state: 'held' } as TaskView);
    await d.tick();
    w.tasks.set('a', held);
    expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0]).toMatchObject({ status: 'next' });
  });

  describe('quiet hours (placement.md 2b)', () => {
    const setup = async (h: number, runs: RunView[] = []) => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs });
      const now = { at: new Date(2030, 0, 1, h, 0) };
      const file = machines({ m1: { p1: { plugin: 'workspace-none' } } });
      const quiet = { ...file, machines: { m1: { ...file.machines.m1, quietHours: { from: '23:00', to: '04:30', until: '2030-01-31' } } } };
      const d = await build(w, 3, { placement: { machineId: 'm1', machines: quiet }, clock: { ...systemClock, now: () => now.at } });
      return { w, d, now };
    };

    it('starts no run inside them, says why, and starts it after them without anybody doing something', async () => {
      const { w, d, now } = await setup(23);
      const r = await d.tick();
      expect(w.reserveRunKeys).toEqual([]);
      expect(r.stalled).toMatch(/machine m1 is quiet from 23:00 to 04:30/);
      expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0]).toMatchObject({ status: 'skipped', reason: 'machine-quiet' });
      expect((await d.handlers.placement({}, undefined as never)).machines[0]).toMatchObject({ id: 'm1', quietHours: { from: '23:00', to: '04:30', until: '2030-01-31' } });
      now.at = new Date(2030, 0, 2, 4, 31);
      await d.tick();
      expect(w.reserveRunKeys).toHaveLength(1);
    });

    it('starts a run by day', async () => {
      const { w, d } = await setup(12);
      await d.tick();
      expect(w.reserveRunKeys).toHaveLength(1);
    });

    it('a start that the sessions module undid because of them is no failed start: the budget goes back and the task stays ready', async () => {
      for (const existing of [[], [run({ status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, startedAt: null, reservationId: 'res' } as Partial<RunView>)]]) {
        const { w, d } = await setup(12, existing);
        w.startResult = { ok: false, reason: 'machine-quiet', run: run({ id: 'gone', status: 'cancelled', pid: null, childPid: null, bornAt: null, childBornAt: null, reservationId: 'res' } as Partial<RunView>) };
        for (let i = 0; i < 4; i++) await d.tick();
        expect(w.calls.some((c) => c.startsWith('release'))).toBe(true);
        expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
        expect(w.tasks.get('t1')?.state).toBe('ready');
      }
    });
  });

  it('does not start a task whose project has no workspace on this machine, and says so once per change', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ other: { p1: { plugin: 'workspace-none' } } }) } });
    const first = await d.tick();
    await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
    expect(first.stalled).toMatch(/no workspace for project p1 on machine m1/);
    const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 50 });
    const skipped = out.filter((e) => e.name === 'dispatcher.candidate.skipped');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ reason: 'workspace-unmapped', taskId: 't1', inputs: { project: 'p1', machineId: 'm1' } });
  });

  describe('workspace lease (workspace-lease.md)', () => {
    type L = { id: string; requestKey: string; resourceId: string; state: string; holder: string; holderKind: 'run' | 'external'; runId: string | null; requestedAt: string };
    const lease = (o: Partial<L> = {}): L => ({ id: 'l1', requestKey: 'ext', resourceId: 'pc.workspace.a', state: 'granted', holder: 'sess', holderKind: 'external', runId: null, requestedAt: '2000-01-01T00:00:00.000Z', ...o });
    const fakeResources = (leases: L[], over: Record<string, unknown> = {}) => {
      const calls: string[] = [];
      return {
        calls,
        leases,
        client: {
          leases: async (q: { resourceId?: string; requestKey?: string; state?: string }) => leases.filter((l) => (!q.resourceId || l.resourceId === q.resourceId) && (!q.requestKey || l.requestKey === q.requestKey) && (!q.state || l.state === q.state)),
          request: async (req: { requestKey: string; holder: { key: string; runId: string | null }; needs: Array<{ resource: string }>; ttlSec?: number }) => {
            calls.push(`request ${req.requestKey} ${req.needs[0]?.resource} ${req.ttlSec}`);
            const l = lease({ id: `l-${req.requestKey}`, requestKey: req.requestKey, resourceId: req.needs[0]?.resource ?? '', holder: req.holder.key, holderKind: 'run', runId: req.holder.runId, state: 'granted' });
            leases.push(l);
            return { leases: [l], rejected: [], errors: [], refusal: null, reply: null };
          },
          releaseBundle: async (req: { requestKey: string; reason: string }) => {
            const open = leases.filter((x) => x.requestKey === req.requestKey && (x.state === 'granted' || x.state === 'requested'));
            for (const l of open) {
              calls.push(`release ${l.id} ${req.reason}`);
              l.state = 'released';
            }
            calls.push(`bundle ${req.requestKey} ${open.length}`);
            return { ok: true, refusal: null, released: open.map((l) => ({ leaseId: l.id, resourceId: l.resourceId, from: 'granted' })) };
          },
          heartbeat: async (req: { leaseId: string }) => { calls.push(`heartbeat ${req.leaseId}`); return { ok: true, state: 'granted', refusal: null }; },
          release: async (req: { leaseId: string; reason: string }) => {
            calls.push(`release ${req.leaseId} ${req.reason}`);
            const l = leases.find((x) => x.id === req.leaseId);
            if (l) l.state = 'released';
            return { lease: l ?? null, refusal: null, alreadyReleased: false };
          },
          ...over,
        },
      };
    };
    const placement = () => ({ machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a' } }, p2: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a' } } } }) });

    it('WL0: a workspace that another holder uses or waits for is not started in; nothing is reserved', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const r = fakeResources([lease({ state: 'requested', holder: 'sess-x' })]);
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      const first = await d.tick();
      expect(w.reserveRunKeys).toEqual([]);
      expect(r.calls).toEqual([]);
      expect(first.stalled).toMatch(/workspace pc.workspace.a is in use by sess-x/);
      const q = await d.handlers.queue({ limit: 10 }, undefined as never);
      expect(q.rows[0]).toMatchObject({ status: 'skipped', reason: 'workspace-busy' });
    });

    it('WL0b: while a machine of the start set is being checked no run is made and no pause begins; the next round starts it, and a question that fails holds nothing back', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const waiting = ['pc.workspace.a'];
      const r = fakeResources([], { uncheckedFor: async () => ({ waitingFor: [...waiting] }) });
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      const first = await d.tick();
      expect(w.reserveRunKeys).toEqual([]);
      expect(r.calls).toEqual([]);
      expect(first.stalled).toBe('waiting for the check of pc.workspace.a');
      expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0]).toMatchObject({ status: 'skipped', reason: 'resource-check' });
      waiting.length = 0;
      await d.tick();
      expect(w.reserveRunKeys).toHaveLength(1);
      const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const r2 = fakeResources([], { uncheckedFor: async () => { throw new Error('no answer'); } });
      await (await build(w2, 3, { placement: placement(), resources: r2.client })).tick();
      expect(w2.reserveRunKeys).toHaveLength(1);
    });

    it('WL2: a request that is held only because the check ran out undoes the run without the busy pause; one that another holder stops begins it', async () => {
      for (const [holdDetail, started] of [[{ cause: 'not-checked' }, 2], [{ cause: 'busy' }, 1]] as const) {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        const r = fakeResources([], { request: async (req: { requestKey: string }) => ({ leases: [{ ...lease({ id: `l-${req.requestKey}`, requestKey: req.requestKey, state: 'requested' }), holdDetail }], rejected: [], errors: [], refusal: null, reply: null }) });
        const d = await build(w, 3, { placement: placement(), resources: r.client });
        await d.tick();
        expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0], holdDetail.cause).toMatchObject({ status: 'skipped', reason: holdDetail.cause === 'busy' ? 'workspace-busy' : 'resource-check' });
        w.runs.length = 0; // the undone run has ended; the world of this test does not end it by itself
        await d.tick();
        expect(w.reserveRunKeys, holdDetail.cause).toHaveLength(started);
      }
    });

    it('WL0 busyOn: a lease or a waiting request on a resource named in options.busyOn passes the workspace over; a free list starts the run', async () => {
      const busyPlacement = () => ({ machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a', busyOn: ['pc.ubt', 'pc.editor'] } } } }) });
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const r = fakeResources([lease({ id: 'u1', resourceId: 'pc.ubt', state: 'granted', holder: 'sess-a' })]);
      const d = await build(w, 3, { placement: busyPlacement(), resources: r.client });
      const first = await d.tick();
      expect(w.reserveRunKeys).toEqual([]);
      expect(r.calls).toEqual([]);
      expect(first.stalled).toMatch(/workspace pc.workspace.a is in use by sess-a \(pc.ubt\)/);
      // the waiting request of the second resource counts too, a released lease does not
      const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const r2 = fakeResources([lease({ id: 'e1', resourceId: 'pc.editor', state: 'requested', holder: 'sess-q' })]);
      const second = await (await build(w2, 3, { placement: busyPlacement(), resources: r2.client })).tick();
      expect(second.stalled).toMatch(/\(pc.editor\)/);
      const w3 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w3.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const r3 = fakeResources([lease({ id: 'u2', resourceId: 'pc.ubt', state: 'released' })]);
      await (await build(w3, 3, { placement: busyPlacement(), resources: r3.client })).tick();
      expect(r3.calls[0]).toBe('request ws:new-1 pc.workspace.a 605');
    });

    it('WL1: a free workspace is leased for the run (the run id is the request id) before it starts, and WL6 releases the lease when the run is no longer live', async () => {
      const w = world({ tasks: [task({ project: 'p2' } as Partial<TaskView>)], runs: [] });
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const r = fakeResources([]);
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      await d.tick();
      expect(r.calls[0]).toBe('request ws:new-1 pc.workspace.a 605');
      expect(w.calls.indexOf('start start:t1:1:0')).toBeGreaterThan(-1);
      // the run is live: the next round keeps the lease alive
      await d.tick();
      expect(r.calls).toContain('heartbeat l-ws:new-1');
      // the run ended: the lease is given back within one round
      w.runs = w.runs.map((x) => (x.id === 'new-1' ? { ...x, status: 'ended' } : x));
      await d.tick();
      expect(r.calls).toContain('release l-ws:new-1 returned');
      expect(r.leases.find((l) => l.id === 'l-ws:new-1')?.state).toBe('released');
      // WL6 gives the whole start bundle back in one call (M3), not lease by lease.
      expect(r.calls).toContain('bundle ws:new-1 1');
    });

    it('WL2: the workspace taken between the check and the request undoes the run without counting a failed start', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const r = fakeResources([], {
        request: async (req: { requestKey: string }) => ({ leases: [lease({ id: 'wait1', requestKey: req.requestKey, state: 'requested', holderKind: 'run' })], rejected: [], errors: [], refusal: null, reply: null }),
      });
      const d = await build(w, 1, { placement: placement(), resources: r.client });
      const first = await d.tick();
      expect(first.stalled).toMatch(/was taken while the run was starting/);
      expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
      expect(w.calls.some((c) => c.startsWith('cancel cancel:new-1'))).toBe(true);
      expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
    });

    it('WL3: a resources module that cannot answer lets the run start without a lease, and the trace says so', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const r = fakeResources([], { leases: async () => { throw new Error('down'); } });
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      await d.tick();
      expect(w.calls).toContain('start start:t1:1:0');
      const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 50 });
      expect(out.find((e) => e.name === 'dispatcher.workspace.lease_unknown')).toMatchObject({ reason: 'workspace-lease-unknown' });
    });

    it('a rejected request (unknown resource) also starts without a lease', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const r = fakeResources([], { request: async () => ({ leases: [], rejected: [{ need: 'pc.workspace.a', reason: 'unknown-resource' }], errors: [], refusal: null, reply: null }) });
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      await d.tick();
      expect(w.calls).toContain('start start:t1:1:0');
    });

    it('an entry without the option takes no lease', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
      const r = fakeResources([]);
      const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-none' } } }) }, resources: r.client });
      await d.tick();
      expect(r.calls).toEqual([]);
      expect(w.calls).toContain('start start:t1:1:0');
    });

    it('WL0 reads the open leases by state: a long history of closed leases does not hide a live one', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      const all = [lease({ id: 'old', state: 'released' }), lease({ id: 'live', state: 'granted', holder: 'sess-y' })];
      const queries: Array<{ state?: string }> = [];
      // the fake answers a read without a state with the closed history only (as a page cut at the oldest does)
      const r = fakeResources([], { leases: async (q: { state?: string }) => { queries.push(q); return q.state ? all.filter((l) => l.state === q.state) : all.filter((l) => l.state === 'released'); } });
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      const first = await d.tick();
      expect(first.stalled).toMatch(/workspace pc.workspace.a is in use by sess-y/);
      expect(w.reserveRunKeys).toEqual([]);
      expect([...new Set(queries.map((q) => q.state))].sort()).toEqual(['granted', 'requested']);
      expect(queries.every((q) => q.state !== undefined)).toBe(true);
    });

    it('S2: a task that lost the workspace race keeps its place: a younger task for the same workspace does not take it during the cooldown, and the older one starts first after it', async () => {
      const older = task({ id: 'old', project: 'p1', createdAt: '2029-01-01T00:00:00.000Z' } as Partial<TaskView>);
      const younger = task({ id: 'young', project: 'p1', createdAt: '2029-06-01T00:00:00.000Z' } as Partial<TaskView>);
      const w = world({ tasks: [older, younger], runs: [] });
      let requests = 0;
      const r = fakeResources([], {
        request: async (req: { requestKey: string; holder: { key: string; runId: string | null }; needs: Array<{ resource: string }> }) => {
          requests++;
          // The first request (the older task's) finds the workspace taken; later ones are granted.
          if (requests === 1) return { leases: [lease({ id: 'wait1', requestKey: req.requestKey, state: 'requested', holderKind: 'run' })], rejected: [], errors: [], refusal: null, reply: null };
          const l = lease({ id: `l-${req.requestKey}`, requestKey: req.requestKey, resourceId: req.needs[0]?.resource ?? '', holder: req.holder.key, holderKind: 'run', runId: req.holder.runId, state: 'granted' });
          r.leases.push(l);
          return { leases: [l], rejected: [], errors: [], refusal: null, reply: null };
        },
      });
      let nowMs = Date.parse('2030-01-01T00:00:00.000Z');
      const d = await build(w, 1, { placement: placement(), resources: r.client, clock: { ...systemClock, now: () => new Date(nowMs) } });
      const first = await d.tick();
      // Only the older task asked; the younger one was held back behind it, not started.
      expect(requests).toBe(1);
      expect(w.reserveRunKeys).toHaveLength(1);
      expect(w.reserveRunKeys[0]).toMatch(/^old:/);
      expect(first.stalled).toMatch(/kept for task old/);
      const q = await d.handlers.queue({ limit: 10 }, undefined as never);
      expect(q.rows.filter((x) => x.reason === 'workspace-queued')).toHaveLength(1);
      // After the cooldown the older task goes first again.
      w.runs = w.runs.map((x) => ({ ...x, status: 'cancelled' }));
      nowMs += 61_000;
      await d.tick();
      expect(w.reserveRunKeys[1]).toMatch(/^old:/);
    });

    it('S2: a task for another workspace is not held back by the cooldown of the first', async () => {
      const older = task({ id: 'old', project: 'p1', createdAt: '2029-01-01T00:00:00.000Z' } as Partial<TaskView>);
      const other = task({ id: 'other', project: 'p2', createdAt: '2029-06-01T00:00:00.000Z' } as Partial<TaskView>);
      const w = world({ tasks: [older, other], runs: [] });
      let requests = 0;
      const r = fakeResources([], {
        request: async (req: { requestKey: string; holder: { key: string; runId: string | null }; needs: Array<{ resource: string }> }) => {
          requests++;
          if (requests === 1) return { leases: [lease({ id: 'wait1', requestKey: req.requestKey, state: 'requested', holderKind: 'run' })], rejected: [], errors: [], refusal: null, reply: null };
          const l = lease({ id: `l-${req.requestKey}`, requestKey: req.requestKey, resourceId: req.needs[0]?.resource ?? '', holder: req.holder.key, holderKind: 'run', runId: req.holder.runId, state: 'granted' });
          r.leases.push(l);
          return { leases: [l], rejected: [], errors: [], refusal: null, reply: null };
        },
      });
      const pl = { machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a' } }, p2: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.b' } } } }) };
      const d = await build(w, 1, { placement: pl, resources: r.client });
      await d.tick();
      expect(w.reserveRunKeys.map((k) => k.split(':')[0])).toEqual(['old', 'other']);
    });

    it('a start that found the workspace taken waits a minute before the next try: no run is made and cancelled every round', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      let requests = 0;
      const r = fakeResources([], {
        request: async (req: { requestKey: string }) => { requests++; return { leases: [lease({ id: 'wait1', requestKey: req.requestKey, state: 'requested', holderKind: 'run' })], rejected: [], errors: [], refusal: null, reply: null }; },
      });
      let nowMs = Date.parse('2030-01-01T00:00:00.000Z');
      const d = await build(w, 1, { placement: placement(), resources: r.client, clock: { ...systemClock, now: () => new Date(nowMs) } });
      const first = await d.tick();
      expect(first.stalled).toMatch(/was taken while the run was starting/);
      expect(requests).toBe(1);
      // the fake cancel leaves the run as it was: a real cancel ends it
      w.runs = w.runs.map((x) => ({ ...x, status: 'cancelled' }));
      // 30 s later: the task is passed over without a new run, request or start
      nowMs += 30_000;
      await d.tick();
      expect(requests).toBe(1);
      expect(w.calls.filter((c) => c.startsWith('reserveRun')).length).toBe(1);
      expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
      // after the minute the start is tried again
      nowMs += 31_000;
      await d.tick();
      expect(requests).toBe(2);
    });

    describe('occupancy v2 stage 2: WL4/WL6 follow the whole ws:<runId> bundle (N1)', () => {
      const bundlePlacement = () => ({ machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a', busyOn: ['pc.ubt', 'pc.editor'] } } } }) });
      const bundle = (runId: string, extra: Partial<L> = {}) => [
        lease({ id: `a-${runId}`, requestKey: `ws:${runId}`, resourceId: 'pc.workspace.a', holderKind: 'run', runId, holder: 'k' , ...extra}),
        lease({ id: `u-${runId}`, requestKey: `ws:${runId}`, resourceId: 'pc.ubt', holderKind: 'run', runId, holder: 'k', ...extra }),
        lease({ id: `e-${runId}`, requestKey: `ws:${runId}`, resourceId: 'pc.editor', holderKind: 'run', runId, holder: 'k', ...extra }),
      ];
      const freshWorld = () => world({ tasks: [], runs: [run({ id: 'r1', status: 'running', taskId: null, runKey: 'k1' })] });

      it('heartbeats every granted lease of a live run, busyOn resources included', async () => {
        const w = freshWorld();
        const r = fakeResources(bundle('r1'));
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client });
        await d.tick();
        expect(r.calls.filter((c) => c.startsWith('heartbeat')).sort()).toEqual(['heartbeat a-r1', 'heartbeat e-r1', 'heartbeat u-r1']);
      });

      it('releases the whole bundle when the run is no longer live', async () => {
        const w = freshWorld();
        w.runs = [run({ id: 'r1', status: 'ended', taskId: null, runKey: 'k1' })];
        const r = fakeResources(bundle('r1'));
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client });
        await d.tick();
        expect(r.calls.filter((c) => c.startsWith('release')).sort()).toEqual(['release a-r1 returned', 'release e-r1 returned', 'release u-r1 returned']);
      });

      it('after a crash in the middle of a release, the next round closes the leases that are left (found by a busyOn id)', async () => {
        const w = freshWorld();
        w.runs = [];
        const all = bundle('r1');
        all[0]!.state = 'released';
        const r = fakeResources(all);
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client });
        await d.tick();
        expect(r.calls.filter((c) => c.startsWith('release')).sort()).toEqual(['release e-r1 returned', 'release u-r1 returned']);
      });

      it('a lease of the bundle on a resource that the settings no longer name is still closed (the bundle is read by its request key)', async () => {
        const w = freshWorld();
        w.runs = [];
        const all = [lease({ id: 'a-r1', requestKey: 'ws:r1', resourceId: 'pc.workspace.a', holderKind: 'run', runId: 'r1' }), lease({ id: 'z-r1', requestKey: 'ws:r1', resourceId: 'pc.gone', holderKind: 'run', runId: 'r1' })];
        const r = fakeResources(all);
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client });
        await d.tick();
        expect(r.calls.filter((c) => c.startsWith('release')).sort()).toEqual(['release a-r1 returned', 'release z-r1 returned']);
      });

      it('a run-kind lease of another client on a busyOn resource (not a ws: key) is not released', async () => {
        const w = freshWorld();
        w.runs = [];
        const r = fakeResources([lease({ id: 'x2', resourceId: 'pc.ubt', holderKind: 'run', requestKey: 'someone-else', runId: null, requestedAt: '2000-01-01T00:00:00.000Z' })]);
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client });
        await d.tick();
        expect(r.calls).toEqual([]);
      });

      it('a lease of an external holder on a busyOn resource is never touched', async () => {
        const w = freshWorld();
        w.runs = [];
        const r = fakeResources([lease({ id: 'x1', resourceId: 'pc.ubt', holderKind: 'external', requestKey: 'ext' })]);
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client });
        await d.tick();
        expect(r.calls).toEqual([]);
      });

      it('with occupancyBundleLeases off only the resources that guard a workspace are followed (the old way)', async () => {
        const w = freshWorld();
        const r = fakeResources(bundle('r1'));
        const d = await build(w, 3, { placement: bundlePlacement(), resources: r.client, occupancyBundleLeases: false });
        await d.tick();
        expect(r.calls.filter((c) => c.startsWith('heartbeat'))).toEqual(['heartbeat a-r1']);
      });
    });

    describe('occupancy v2 stage 3b: busyOn ids are checked against the defined resources (N2)', () => {
      const p = () => ({ machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a', busyOn: ['pc.ubt', 'pc.typo'] } } } }) });
      const defs = (ids: string[], active = true) => ids.map((id) => ({ id, active }));
      const noticesOf = async (d: Awaited<ReturnType<typeof build>>) => (await d.handlers.traceOutbox({ afterSeq: 0, limit: 200 })).filter((e) => e.name === 'dispatcher.workspace.config_invalid');

      it('validateStartResourceSet names the ids that no active resource defines', async () => {
        const { validateStartResourceSet } = await import('@kimbiseo/dispatcher');
        expect(validateStartResourceSet(['a', 'b'], new Set(['a', 'b']))).toEqual({ ok: true });
        expect(validateStartResourceSet(['a', 'x', 'y'], new Set(['a']))).toEqual({ ok: false, bad: ['x', 'y'] });
        expect(validateStartResourceSet([], new Set())).toEqual({ ok: true });
      });

      it('warn (the default without the atomic bundle): the run starts, one owner notice names the id, and it is not repeated every round', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const r = fakeResources([], { resources: async () => defs(['pc.workspace.a', 'pc.ubt']) });
        const d = await build(w, 3, { placement: p(), resources: r.client, atomicWorkspaceBundle: false });
        await d.tick();
        expect(w.calls).toContain('start start:t1:1:0');
        w.tasks.set('t1', task({ project: 'p1' } as Partial<TaskView>));
        await d.tick();
        const n = await noticesOf(d);
        expect(n).toHaveLength(1);
        expect(n[0]).toMatchObject({ kind: 'failure', reason: 'busyOn-unregistered', inputs: { ids: ['pc.typo'] } });
      });

      it('block: no run is made, the task is passed over as workspace-config, and the owner notice is one', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        const r = fakeResources([], { resources: async () => defs(['pc.workspace.a', 'pc.ubt']) });
        const d = await build(w, 3, { placement: p(), resources: r.client, startResourceCheck: 'block' });
        const a = await d.tick();
        await d.tick();
        await d.tick();
        expect(w.reserveRunKeys).toEqual([]);
        expect(a.stalled).toMatch(/pc.typo/);
        expect((await d.handlers.queue({ limit: 10 }, undefined as never)).rows[0]).toMatchObject({ status: 'skipped', reason: 'workspace-config' });
        expect(await noticesOf(d)).toHaveLength(1);
      });

      it('an inactive resource counts as not defined; all ids defined gives no notice', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const r = fakeResources([], { resources: async () => [...defs(['pc.workspace.a', 'pc.typo']), { id: 'pc.ubt', active: false }] });
        const d = await build(w, 3, { placement: p(), resources: r.client });
        await d.tick();
        expect((await noticesOf(d))[0]).toMatchObject({ inputs: { ids: ['pc.ubt'] } });
        const before = (await noticesOf(d)).length;
        const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        const r2 = fakeResources([], { resources: async () => defs(['pc.workspace.a', 'pc.ubt', 'pc.typo']) });
        const d2 = await build(w2, 3, { placement: p(), resources: r2.client });
        await d2.tick();
        expect(await noticesOf(d2)).toHaveLength(before);
      });

      it('a resource list that cannot be read is not a reason to stop (fail open): the run starts with no notice', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const r = fakeResources([], { resources: async () => { throw new Error('down'); } });
        const d = await build(w, 3, { placement: p(), resources: r.client, startResourceCheck: 'block' });
        await d.tick();
        expect(w.calls).toContain('start start:t1:1:0');
        expect(await noticesOf(d)).toHaveLength(0);
      });

      it('an unregistered options.resource itself is not blocked: it keeps the WL3 fail-open (the request is rejected, the run starts without a lease)', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const r = fakeResources([], { resources: async () => defs(['pc.ubt', 'pc.typo']), request: async () => ({ leases: [], rejected: [{ need: 'pc.workspace.a', reason: 'unknown-resource' }], errors: [], refusal: null, reply: null }) });
        const d = await build(w, 3, { placement: p(), resources: r.client, startResourceCheck: 'block' });
        await d.tick();
        expect(w.calls).toContain('start start:t1:1:0');
      });

      it('warn: the unregistered busyOn id is left out of the request, so the rest of the bundle is still held', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const checked: string[][] = [];
        const asked: string[][] = [];
        const r = fakeResources([], {
          resources: async () => defs(['pc.workspace.a', 'pc.ubt']),
          uncheckedFor: async (q: { resourceIds: string[] }) => { checked.push(q.resourceIds); return { waitingFor: q.resourceIds.filter((id) => id === 'pc.typo') }; },
          request: async (req: { requestKey: string; needs: Array<{ resource: string }> }) => { asked.push(req.needs.map((n) => n.resource)); return { leases: req.needs.map((n) => lease({ id: n.resource, requestKey: req.requestKey, resourceId: n.resource, state: 'granted', holderKind: 'run', runId: 'new-1' })), rejected: [], errors: [], refusal: null, reply: null }; },
        });
        const d = await build(w, 3, { placement: p(), resources: r.client, startResourceCheck: 'warn' });
        await d.tick();
        expect(asked).toEqual([['pc.workspace.a', 'pc.ubt']]);
        expect(checked).toEqual(asked); // what is left out of the request is not waited for either
      });

      it('off: nothing is read', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        let reads = 0;
        const r = fakeResources([], { resources: async () => { reads++; return []; } });
        const d = await build(w, 3, { placement: p(), resources: r.client, startResourceCheck: 'off' });
        await d.tick();
        expect(reads).toBe(0);
      });
    });

    describe('occupancy v2 stage 3c: one atomic request for the whole start set, and the fail-open of D1', () => {
      const p = () => ({ machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-p4', options: { resource: 'pc.workspace.a', busyOn: ['pc.ubt', 'pc.editor'] } } } }) });
      const defs = [{ id: 'pc.workspace.a', active: true }, { id: 'pc.ubt', active: true }, { id: 'pc.editor', active: true }];
      /** A request fake that keeps every need as its own lease of the one request key, all in `state`. */
      const bundleRequest = (leases: L[], requests: Array<{ requestKey: string; resources: string[]; mode: string[] }>, state: 'granted' | 'requested') => async (req: { requestKey: string; holder: { key: string; runId: string | null }; needs: Array<{ resource: string; mode: string }> }) => {
        requests.push({ requestKey: req.requestKey, resources: req.needs.map((n) => n.resource), mode: req.needs.map((n) => n.mode) });
        const made = req.needs.map((n) => lease({ id: `l-${req.requestKey}-${n.resource}`, requestKey: req.requestKey, resourceId: n.resource, holder: req.holder.key, holderKind: 'run', runId: req.holder.runId, state }));
        leases.push(...made);
        return { leases: made, rejected: [], errors: [], refusal: null, reply: null };
      };

      it('WL1 asks for the workspace and every busyOn resource in one request, all exclusive', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const requests: Array<{ requestKey: string; resources: string[]; mode: string[] }> = [];
        const all: L[] = [];
        const r = fakeResources(all, { request: bundleRequest(all, requests, 'granted'), resources: async () => defs });
        const d = await build(w, 3, { placement: p(), resources: r.client });
        await d.tick();
        expect(requests).toEqual([{ requestKey: 'ws:new-1', resources: ['pc.workspace.a', 'pc.ubt', 'pc.editor'], mode: ['exclusive', 'exclusive', 'exclusive'] }]);
        expect(w.calls).toContain('start start:t1:1:0');
      });

      it('a race: another holder wins one of the resources after WL0: no lease stays granted, no start, token and run undone', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        const requests: Array<{ requestKey: string; resources: string[]; mode: string[] }> = [];
        const all: L[] = [];
        const r = fakeResources(all, { request: bundleRequest(all, requests, 'requested'), resources: async () => defs });
        const d = await build(w, 3, { placement: p(), resources: r.client });
        const first = await d.tick();
        expect(first.stalled).toMatch(/was taken while the run was starting/);
        expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
        expect(w.calls).toContain('cancel cancel:new-1');
        expect(w.calls).toContain('cause cancel:new-1 workspace-busy');
        expect(w.calls).toContain('release release:new-1');
        expect(all.filter((l) => l.state === 'granted')).toHaveLength(0);
        expect(all.filter((l) => l.state === 'released')).toHaveLength(3);
        expect(w.calls.some((c) => c.startsWith('transition start-failed'))).toBe(false);
      });

      it('D1: resources that cannot answer the request: the run starts without a lease, the trace says so, no stop', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const all: L[] = [];
        const r = fakeResources(all, { request: async () => { throw new Error('timeout'); }, resources: async () => defs });
        const d = await build(w, 3, { placement: p(), resources: r.client });
        await d.tick();
        expect(w.calls).toContain('start start:t1:1:0');
        const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 50 });
        expect(out.find((e) => e.name === 'dispatcher.workspace.lease_unknown')).toMatchObject({ outcome: 'started-without-lease', inputs: { why: 'timeout' } });
      });

      it('with atomicWorkspaceBundle off only the workspace resource is requested (the old way)', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        const requests: Array<{ requestKey: string; resources: string[]; mode: string[] }> = [];
        const all: L[] = [];
        const r = fakeResources(all, { request: bundleRequest(all, requests, 'granted') });
        const d = await build(w, 3, { placement: p(), resources: r.client, atomicWorkspaceBundle: false });
        await d.tick();
        expect(requests[0]?.resources).toEqual(['pc.workspace.a']);
      });

      it('a busyOn id that no resource defines: no run, one notice, no request (the bundle would be refused for good)', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        const requests: Array<{ requestKey: string; resources: string[]; mode: string[] }> = [];
        const all: L[] = [];
        const r = fakeResources(all, { request: bundleRequest(all, requests, 'granted'), resources: async () => defs.slice(0, 2) });
        const d = await build(w, 3, { placement: p(), resources: r.client });
        await d.tick();
        await d.tick();
        expect(w.reserveRunKeys).toEqual([]);
        expect(requests).toEqual([]);
        expect((await d.handlers.traceOutbox({ afterSeq: 0, limit: 200 })).filter((e) => e.name === 'dispatcher.workspace.config_invalid')).toHaveLength(1);
      });

      describe('settle of a reserved run after a crash (N3)', () => {
        const reservedRun = () => run({ id: 'r1', status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, startedAt: null });
        const status = (state: 'open' | 'held' | 'ended' | null, refusal: 'unknown-request' | null = null) => async () => ({ refusal, state, event: null, reason: null, reply: null, leases: [] });
        const go = async (over: Record<string, unknown>, tasks = [task()]) => {
          const w = world({ tasks, runs: [reservedRun()] });
          w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
          const all: L[] = [lease({ id: 'wl1', requestKey: 'ws:r1', resourceId: 'pc.workspace.a', holderKind: 'run', runId: 'r1', state: 'requested' })];
          const r = fakeResources(all, over);
          const d = await build(w, 3, { placement: p(), resources: r.client });
          await d.tick();
          return { w, r, d };
        };

        it('request held: the run starts', async () => {
          const { w } = await go({ requestStatus: status('held') });
          expect(w.calls).toContain('start start:t1:1:0');
        });
        it('request still open (busy): no start, the bundle is withdrawn, the token released and the run cancelled', async () => {
          const { w, r } = await go({ requestStatus: status('open') });
          expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
          expect(w.calls).toContain('cancel cancel:r1');
          expect(w.calls).toContain('cause cancel:r1 workspace-busy');
          expect(r.calls).toContain('release wl1 withdrawn');
        });
        it('request ended: no start, the run is cancelled', async () => {
          const { w } = await go({ requestStatus: status('ended') });
          expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
          expect(w.calls).toContain('cancel cancel:r1');
          expect(w.calls).toContain('cause cancel:r1 workspace-lease-ended');
        });
        it('no request at all (unknown-request): the run starts as before', async () => {
          const { w } = await go({ requestStatus: status(null, 'unknown-request') });
          expect(w.calls).toContain('start start:t1:1:0');
        });
        it('the status cannot be read: D1, the run starts and the trace says so', async () => {
          const { w, d } = await go({ requestStatus: async () => { throw new Error('down'); } });
          expect(w.calls).toContain('start start:t1:1:0');
          expect((await d.handlers.traceOutbox({ afterSeq: 0, limit: 100 })).find((e) => e.name === 'dispatcher.workspace.lease_unknown')).toMatchObject({ outcome: 'started-without-lease', inputs: { why: 'down' } });
        });
        it('the task has no executor of its own and its project is external: the run is cancelled, never started', async () => {
          const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [reservedRun()] });
          w.projects = [{ id: 'p1', settings: { executor: 'external' } }];
          w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
          const r = fakeResources([lease({ id: 'wl1', requestKey: 'ws:r1', resourceId: 'pc.workspace.a', holderKind: 'run', runId: 'r1', state: 'requested' })], { requestStatus: status('held') });
          const d = await build(w, 3, { placement: p(), resources: r.client });
          await d.tick();
          expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
          expect(w.calls).toContain('cancel cancel:r1');
        });

        describe('crash between reserveRun and the request: nothing exists in resources yet', () => {
          const withWorkspace = () => run({ id: 'r1', status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null, startedAt: null, workspace: { plugin: 'workspace-p4', project: 'p1', units: [], made: [] } } as Partial<RunView>);
          const setup = async (request: (req: { requestKey: string }) => Promise<unknown>, all: L[] = []) => {
            const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [withWorkspace()] });
            w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
            const asked: string[][] = [];
            const r = fakeResources(all, {
              requestStatus: status(null, 'unknown-request'),
              request: async (req: { requestKey: string; needs: Array<{ resource: string }> }) => { asked.push(req.needs.map((n) => n.resource)); return request(req); },
            });
            const d = await build(w, 3, { placement: p(), resources: r.client });
            await d.tick();
            return { w, asked, all, d };
          };
          it('the lease is asked for now, with the same key; granted: the run starts', async () => {
            const { w, asked } = await setup(async (req) => ({ leases: [lease({ id: 'g', requestKey: req.requestKey, state: 'granted', holderKind: 'run', runId: 'r1' })], rejected: [], errors: [], refusal: null, reply: null }));
            expect(asked).toEqual([['pc.workspace.a', 'pc.ubt', 'pc.editor']]);
            expect(w.calls).toContain('start start:t1:1:0');
          });
          it('an unregistered busyOn id is left out of the request on resume too (the same ids as the start path)', async () => {
            const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [withWorkspace()] });
            w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
            const asked: string[][] = [];
            const r = fakeResources([], {
              requestStatus: status(null, 'unknown-request'),
              resources: async () => [{ id: 'pc.workspace.a', active: true }, { id: 'pc.ubt', active: true }],
              request: async (req: { requestKey: string; needs: Array<{ resource: string }> }) => { asked.push(req.needs.map((n) => n.resource)); return { leases: req.needs.map((n) => lease({ id: n.resource, requestKey: req.requestKey, resourceId: n.resource, state: 'granted', holderKind: 'run', runId: 'r1' })), rejected: [], errors: [], refusal: null, reply: null }; },
            });
            await (await build(w, 3, { placement: p(), resources: r.client })).tick();
            expect(asked).toEqual([['pc.workspace.a', 'pc.ubt']]);
            expect(w.calls).toContain('start start:t1:1:0');
          });
          it('a machine without a recent check (a server that has just started): the run stays reserved, and the round after the check starts it; no busy pause', async () => {
            const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [withWorkspace()] });
            w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
            let waitingFor = ['pc.workspace.a'];
            let requests = 0;
            const r = fakeResources([], {
              requestStatus: status(null, 'unknown-request'),
              uncheckedFor: async () => ({ waitingFor }),
              request: async (req: { requestKey: string }) => { requests++; return { leases: [lease({ id: 'g', requestKey: req.requestKey, state: 'granted', holderKind: 'run', runId: 'r1' })], rejected: [], errors: [], refusal: null, reply: null }; },
            });
            const d = await build(w, 3, { placement: p(), resources: r.client });
            await d.tick();
            expect(requests).toBe(0);
            expect(w.calls.some((c) => c.startsWith('start ') || c.startsWith('cancel '))).toBe(false);
            waitingFor = [];
            await d.tick();
            expect(requests).toBe(1);
            expect(w.calls).toContain('start start:t1:1:0');
          });
          it.each([['not-checked', 1], ['busy', 0]] as const)('undone while held as %s: new runs in the next round: %i', async (cause, made) => {
            const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [withWorkspace()] });
            w.startResult = { ok: true, reason: null, run: run({ status: 'running' }) };
            const r = fakeResources([], { requestStatus: async () => ({ refusal: null, state: 'open', event: null, reason: null, reply: null, leases: [{ ...lease({ id: 'q', requestKey: 'ws:r1', state: 'requested', holderKind: 'run', runId: 'r1' }), holdDetail: { cause } }] }) });
            const d = await build(w, 3, { placement: p(), resources: r.client });
            await d.tick();
            expect(w.calls).toContain('cancel cancel:r1');
            w.runs.length = 0;
            await d.tick();
            expect(w.reserveRunKeys).toHaveLength(made);
          });
          it('another holder has it: the run is never started, it is undone (token released, run cancelled)', async () => {
            const all: L[] = [];
            const { w } = await setup(async (req) => { const l = lease({ id: 'q', requestKey: req.requestKey, state: 'requested', holderKind: 'run', runId: 'r1' }); all.push(l); return { leases: [l], rejected: [], errors: [], refusal: null, reply: null }; }, all);
            expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
            expect(w.calls).toContain('cancel cancel:r1');
            expect(w.calls).toContain('release release:r1');
            expect(all.some((l) => l.state === 'released')).toBe(true);
          });
          it('resources cannot answer: D1, the run starts and the trace says so', async () => {
            const { w, d } = await setup(async () => { throw new Error('down'); });
            expect(w.calls).toContain('start start:t1:1:0');
            expect((await d.handlers.traceOutbox({ afterSeq: 0, limit: 100 })).find((e) => e.name === 'dispatcher.workspace.lease_unknown')).toMatchObject({ outcome: 'started-without-lease' });
          });
        });
        it('the task became external while the run sat reserved: the run is cancelled, never started', async () => {
          const { w } = await go({ requestStatus: status('held') }, [task({ executor: 'external' } as Partial<TaskView>)]);
          expect(w.calls.some((c) => c.startsWith('start '))).toBe(false);
          expect(w.calls).toContain('cancel cancel:r1');
        });
      });
    });

    describe('M2: the lease of a cancelled run is returned only when the cancel is confirmed', () => {
      it('WL2 busy: the cancel of the undone run is asked first; a cancel still pending keeps the request, a confirmed one withdraws it', async () => {
        const busy = { request: async (req: { requestKey: string }) => ({ leases: [lease({ id: 'wait1', requestKey: req.requestKey, state: 'requested', holderKind: 'run' })], rejected: [], errors: [], refusal: null, reply: null }) };
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.cancelAnswer = run({ id: 'new-1', status: 'launching', pid: null, pendingCancel: true });
        const r = fakeResources([], busy);
        await (await build(w, 1, { placement: placement(), resources: r.client })).tick();
        expect(r.calls.some((c) => c.startsWith('bundle '))).toBe(false);
        const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        const r2 = fakeResources([], busy);
        await (await build(w2, 1, { placement: placement(), resources: r2.client })).tick();
        expect(r2.calls).toContain('bundle ws:new-1 0');
      });

      it('a failed start whose run is still there on a linked machine (pendingCancel): the lease stays held and the trace says why', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: false, reason: 'spawn-failed', run: run({ id: 'new-1', status: 'launching', pid: null }) };
        w.cancelAnswer = run({ id: 'new-1', status: 'launching', pid: null, pendingCancel: true });
        const r = fakeResources([]);
        const d = await build(w, 3, { placement: placement(), resources: r.client });
        await d.tick();
        expect(w.calls).toContain('cancel cancel:new-1');
        expect(r.calls.some((c) => c.startsWith('release '))).toBe(false);
        expect(r.leases.find((l) => l.requestKey === 'ws:new-1')?.state).toBe('granted');
      });

      it('a cancel that answers a finished run returns the lease at once', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: false, reason: 'spawn-failed', run: run({ id: 'new-1', status: 'launching', pid: null }) };
        w.cancelAnswer = run({ id: 'new-1', status: 'cancelled', pid: null, pendingCancel: true });
        const r = fakeResources([]);
        const d = await build(w, 3, { placement: placement(), resources: r.client });
        await d.tick();
        expect(r.calls).toContain('release l-ws:new-1 returned');
      });

      it('a V4 refusal after the start with a cancel still pending keeps the lease; the cancel comes before any release', async () => {
        const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
        w.startResult = { ok: true, reason: null, run: run({ id: 'new-1', status: 'running' }) };
        w.refuseEvent = { event: 'run-start', reason: 'rev-mismatch' };
        w.cancelAnswer = run({ id: 'new-1', status: 'running', pendingCancel: true });
        const r = fakeResources([]);
        const d = await build(w, 3, { placement: placement(), resources: r.client });
        await d.tick();
        expect(w.calls).toContain('cancel cancel:new-1');
        expect(r.calls.some((c) => c.startsWith('release '))).toBe(false);
      });
    });

    it('a start that fails gives the lease back at once', async () => {
      const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
      w.startResult = { ok: false, reason: 'spawn-failed', run: run({ id: 'new-1', status: 'launching', pid: null }) };
      const r = fakeResources([]);
      const d = await build(w, 3, { placement: placement(), resources: r.client });
      await d.tick();
      expect(r.calls).toContain('release l-ws:new-1 returned');
    });
  });

  it('hands the mapped workspace of this machine to the run, and uses the default folder when the task has no project', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machines({ m1: { p1: { plugin: 'workspace-git-worktree', options: { repo: '/r' } } }, other: { p1: { plugin: 'workspace-none' } } }) } });
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ workspace: { plugin: 'workspace-git-worktree', options: { repo: '/r' }, project: 'p1' } });

    const w2 = world({ tasks: [task()], runs: [] });
    const d2 = await build(w2, 3, { placement: { machineId: 'm1', machines: machines({}) } });
    await d2.tick();
    expect(w2.reserveRequests[0]).toMatchObject({ workspace: null });
  });
});

describe('dispatcher without links or maxRuns', () => {
  it('a stuck reserved run never makes the next candidate skip as machine-full, and sessions.active is not read per candidate', async () => {
    const w = world({ tasks: [task({ id: 't1' }), task({ id: 't2', createdAt: '2030-01-01T00:00:01.000Z' } as Partial<TaskView>)], runs: [] });
    w.startResult = { ok: false, reason: 'weird', run: run({ id: 'new-1', status: 'reserved', pid: null, childPid: null, bornAt: null, childBornAt: null }) };
    const machines = { schemaVersion: 3 as const, machines: { m1: { workspaces: { '*': { plugin: 'workspace-none', options: {} } } } } };
    const d = await build(w, 3, { placement: { machineId: 'm1', machines } });
    const r = await d.tick();
    expect(r.stalled ?? '').not.toMatch(/maxRuns/);
    const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(out.some((e) => e.reason === 'machine-full')).toBe(false);
    expect(w.reserveRunKeys.length).toBeGreaterThanOrEqual(1);
  });
});

describe('dispatcher placement on linked machines (machine-transport.md, 5.1)', () => {
  type Entry = { link?: { plugin: string }; maxRuns?: number; quietHours?: { from: string; to: string; until: string }; workspaces?: Record<string, { plugin: string; options?: Record<string, unknown> }> };
  const file = (m: Record<string, Entry>) => ({
    schemaVersion: 3 as const,
    machines: Object.fromEntries(
      Object.entries(m).map(([k, v]) => [
        k,
        {
          ...(v.link ? { link: { plugin: v.link.plugin, options: {} } } : {}),
          ...(v.maxRuns !== undefined ? { maxRuns: v.maxRuns } : {}), ...(v.quietHours ? { quietHours: v.quietHours } : {}),
          workspaces: Object.fromEntries(Object.entries(v.workspaces ?? {}).map(([pr, e]) => [pr, { plugin: e.plugin, options: e.options ?? {} }])),
        },
      ]),
    ),
  });
  const LINK = { plugin: 'link-ssh' };
  const remoteProvider = { id: 'fake', capabilities: { structuredOutput: 'none', remote: true } };
  const localProvider = { id: 'fake', capabilities: { structuredOutput: 'none' } };
  const any = { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'], placement: 'any' } };
  const ready = (ids: string[]) => ({ ready: async (id: string) => ids.includes(id) });
  const setup = (machines: Record<string, Entry>, o: { provider?: unknown; profiles?: unknown; ready?: string[] } = {}) => ({
    placement: { machineId: 'm1', machines: file(machines), linked: ready(o.ready ?? ['b2']) },
    providers: () => [o.provider ?? remoteProvider],
    profiles: o.profiles ?? any,
  });

  it('keeps a run local when this machine has a mapping, even for a profile that says any', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, setup({ m1: { workspaces: { p1: { plugin: 'workspace-none' } } }, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-none' } } } }));
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ workspace: { plugin: 'workspace-none' } });
    expect(w.reserveRequests[0]).not.toHaveProperty('machine');
  });

  it('places the run on the first ready linked machine that maps the project when this machine does not, passing machine and its workspace', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d = await build(
      w,
      3,
      setup(
        { m1: {}, b1: { link: LINK, workspaces: { p1: { plugin: 'workspace-git-worktree', options: { repo: '/r1' } } } }, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-git-worktree', options: { repo: '/r2' } } } } },
        { ready: ['b2'] },
      ),
    );
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ machine: 'b2', workspace: { plugin: 'workspace-git-worktree', options: { repo: '/r2' }, project: 'p1' } });
  });

  it('quiet hours of this machine send a run that may leave to a linked machine, but not to one that is quiet as well', async () => {
    const quietHours = { from: '23:00', to: '04:30', until: '2030-01-31' };
    const clock = { ...systemClock, now: () => new Date(2030, 0, 1, 23, 0) };
    const p1 = { p1: { plugin: 'workspace-none' } };
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    await (await build(w, 3, { ...setup({ m1: { quietHours, workspaces: p1 }, b2: { link: LINK, workspaces: p1 } }), clock })).tick();
    expect(w.reserveRequests[0]).toMatchObject({ machine: 'b2' });
    const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    await (await build(w2, 3, { ...setup({ m1: { quietHours, workspaces: p1 }, b2: { link: LINK, quietHours, workspaces: p1 } }), clock })).tick();
    expect(w2.reserveRunKeys).toEqual([]);
  });

  it('a profile that keeps its runs local never leaves this machine', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, setup({ m1: {}, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-none' } } } }, { profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] } } }));
    const r = await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
    expect(r.stalled).toMatch(/no workspace for project p1 on machine m1/);
  });

  it('a task without a project goes to a linked machine, with the shared folder there, when this machine is at its own cap', async () => {
    const w = world({ tasks: [task()], runs: [run({ id: 'local-1', taskId: 'other', status: 'running' })] });
    const d = await build(w, 3, setup({ m1: { maxRuns: 1 }, b2: { link: LINK } }));
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ machine: 'b2', workspace: { plugin: 'workspace-none', options: {}, project: null } });
  });

  it('skips a task when this machine is full and no linked machine can take it, saying machine-full', async () => {
    const w = world({ tasks: [task()], runs: [run({ id: 'local-1', taskId: 'other', status: 'running' })] });
    const d = await build(w, 3, setup({ m1: { maxRuns: 1 } }));
    const r = await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
    expect(r.stalled).toMatch(/at its maxRuns/);
  });

  it('respects maxRuns of a linked machine (default 1) and skips one whose link is not ready', async () => {
    const busy = run({ id: 'r-b2', taskId: 'other', status: 'launching', machine: 'b2' } as Partial<RunView>);
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [busy] });
    const d = await build(w, 3, setup({ m1: {}, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-none' } } }, b3: { link: LINK, maxRuns: 2, workspaces: { p1: { plugin: 'workspace-none' } } } }, { ready: ['b2', 'b3'] }));
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ machine: 'b3' });
    const w2 = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d2 = await build(w2, 3, setup({ m1: {}, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-none' } } } }, { ready: [] }));
    await d2.tick();
    expect(w2.reserveRunKeys).toEqual([]);
  });

  it('never places a run whose providers cannot run remotely, and tries only remote providers on a linked machine', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, setup({ m1: {}, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-none' } } } }, { provider: localProvider }));
    await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
  });

  it('without linked machines in the host (no links), a profile that says any behaves exactly like local', async () => {
    const w = world({ tasks: [task({ project: 'p1' } as Partial<TaskView>)], runs: [] });
    const cfg = setup({ m1: {}, b2: { link: LINK, workspaces: { p1: { plugin: 'workspace-none' } } } });
    delete (cfg.placement as { linked?: unknown }).linked;
    const d = await build(w, 3, cfg);
    await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
  });
});

describe('dispatcher: provider limits and workspace patterns (placement.md)', () => {
  const machinesWith = (extra: Record<string, unknown>, workspaces: Record<string, { plugin: string; options?: Record<string, unknown> }> = {}) => ({
    schemaVersion: 3 as const,
    machines: { m1: { workspaces: Object.fromEntries(Object.entries({ '*': { plugin: 'workspace-none' }, ...workspaces }).map(([k, e]) => [k, { plugin: e.plugin, options: e.options ?? {} }])) } },
    ...extra,
  });
  const two = [{ id: 'fake', capabilities: { structuredOutput: 'none' } }, { id: 'other', capabilities: { structuredOutput: 'none' } }];
  const both = { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake', 'other'] } };

  it('does not start on a provider at its limit, tries the next fitting provider, and says so when all are full', async () => {
    const busy = run({ id: 'r-fake', taskId: 'x', status: 'running', provider: 'fake' });
    const w = world({ tasks: [task()], runs: [busy] });
    const d = await build(w, 3, { providers: () => two, profiles: both, placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 1 } } }) } });
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ provider: 'other' });
    const w2 = world({ tasks: [task()], runs: [busy] });
    const d2 = await build(w2, 3, { providers: () => [two[0]], profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] } }, placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 1 } } }) } });
    const r = await d2.tick();
    expect(w2.reserveRunKeys).toEqual([]);
    expect(r.stalled).toBe('every fitting provider is at its limit');
    const out = await d2.handlers.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(out.some((e) => e.reason === 'provider-full')).toBe(true);
  });

  it('a limit above the live count lets a second run start while another lives, and a judgment run is not counted', async () => {
    const live = run({ id: 'r-fake', taskId: 'x', status: 'running', provider: 'fake' });
    const w = world({ tasks: [task()], runs: [live, run({ id: 'r-j', taskId: 'y', kind: 'judgment', status: 'running', provider: 'fake' } as Partial<RunView>)] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 2 } } }) } });
    await d.tick();
    expect(w.reserveRunKeys.length).toBe(1);
  });

  it('an external run is not counted toward a provider cap', async () => {
    const ext = run({ id: 'r-ext', taskId: 'e1', runKey: 'e1:1:external:1', kind: 'external', status: 'running', provider: 'fake' } as Partial<RunView>);
    const w = world({ tasks: [task()], runs: [ext] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 1 } } }) } });
    await d.tick();
    expect(w.reserveRunKeys.length).toBe(1);
  });

  it('writes the provider-full trace once, not on every tick', async () => {
    const busy = run({ id: 'r-fake', taskId: 'x', status: 'running', provider: 'fake' });
    const w = world({ tasks: [task()], runs: [busy] });
    const d = await build(w, 3, { providers: () => [two[0]], profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] } }, placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 1 } } }) } });
    await d.tick();
    await d.tick();
    const out = await d.handlers.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(out.filter((e) => e.reason === 'provider-full').length).toBe(1);
  });

  it('a provider without its own cap keeps one live run while only provider caps are set', async () => {
    const busy = run({ id: 'r-other', taskId: 'x', status: 'running', provider: 'other' });
    const w = world({ tasks: [task()], runs: [busy] });
    const d = await build(w, 3, { providers: () => [two[1]], profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['other'] } }, placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 3 } } }) } });
    await d.tick();
    expect(w.reserveRunKeys.length).toBe(0);
  });

  it('without providerLimits and machine caps nothing changes: one live run at a time, and placement says no limits', async () => {
    const busy = run({ id: 'r-fake', taskId: 'x', status: 'running', provider: 'fake' });
    const w = world({ tasks: [task()], runs: [busy] });
    const d = await build(w, 3, { providers: () => two, profiles: both, placement: { machineId: 'm1', machines: machinesWith({}) } });
    await d.tick();
    expect(w.reserveRunKeys.length).toBe(0);
    const p = await d.handlers.placement({});
    expect(p.providers.every((x) => x.maxRuns === null)).toBe(true);
    expect(p.machines[0]).toMatchObject({ id: 'm1', local: true, maxRuns: null, effectiveMax: 1 });
  });

  it('placement reports provider limits with live counts and the machine cap in force', async () => {
    const w = world({ tasks: [], runs: [run({ id: 'r-fake', taskId: 'x', status: 'running', provider: 'fake' })] });
    const d = await build(w, 3, { providers: () => two, placement: { machineId: 'm1', machines: machinesWith({ providerLimits: { fake: { maxRuns: 3 } } }, { 'P-acme-*': { plugin: 'workspace-p4' } }) } });
    const p = await d.handlers.placement({});
    expect(p.providers).toEqual([{ id: 'fake', maxRuns: 3, live: 1 }, { id: 'other', maxRuns: null, live: 0 }]);
    expect(p.machines).toEqual([{ id: 'm1', local: true, via: null, maxRuns: null, effectiveMax: null, live: 1, quietHours: null, workspaces: [{ key: '*', plugin: 'workspace-none' }, { key: 'P-acme-*', plugin: 'workspace-p4' }] }]);
  });

  it('a project that matches a prefix pattern gets that workspace, and the exact key wins over the pattern', async () => {
    const w = world({ tasks: [task({ project: 'P-acme-hlod' } as Partial<TaskView>)], runs: [] });
    const d = await build(w, 3, { placement: { machineId: 'm1', machines: machinesWith({}, { 'P-acme-*': { plugin: 'workspace-p4', options: { a: 1 } }, 'P-acme-hlod': { plugin: 'workspace-git-clone' } }) } });
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ workspace: { plugin: 'workspace-git-clone', project: 'P-acme-hlod' } });
    const w2 = world({ tasks: [task({ project: 'P-acme-other' } as Partial<TaskView>)], runs: [] });
    const d2 = await build(w2, 3, { placement: { machineId: 'm1', machines: machinesWith({}, { 'P-acme-*': { plugin: 'workspace-p4', options: { a: 1 } } }) } });
    await d2.tick();
    expect(w2.reserveRequests[0]).toMatchObject({ workspace: { plugin: 'workspace-p4', options: { a: 1 }, project: 'P-acme-other' } });
  });

  it('a workspace entry names the profile of its projects; the exact <tier>@<project> wins, and a missing profile file means the tier profile', async () => {
    const profiles = { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] }, 'worker-small@p4-read': { model: 'm', timeoutSec: 7, prefer: ['fake'] }, 'worker-small@P-acme-x': { model: 'm', timeoutSec: 9, prefer: ['fake'] } };
    const placement = { machineId: 'm1', machines: { schemaVersion: 3 as const, machines: { m1: { workspaces: { 'P-acme-*': { plugin: 'workspace-p4', options: {}, profile: 'p4-read' }, 'Q-*': { plugin: 'workspace-p4', options: {}, profile: 'absent' } } } } } };
    const w = world({ tasks: [task({ project: 'P-acme-a' } as Partial<TaskView>)], runs: [] });
    await (await build(w, 3, { profiles, placement })).tick();
    expect(w.reserveRequests[0]).toMatchObject({ profile: 'worker-small@p4-read' });
    const w2 = world({ tasks: [task({ project: 'P-acme-x' } as Partial<TaskView>)], runs: [] });
    await (await build(w2, 3, { profiles, placement })).tick();
    expect(w2.reserveRequests[0]).toMatchObject({ profile: 'worker-small@P-acme-x' });
    const w3 = world({ tasks: [task({ project: 'Q-1' } as Partial<TaskView>)], runs: [] });
    await (await build(w3, 3, { profiles, placement })).tick();
    expect(w3.reserveRequests[0]).toMatchObject({ profile: 'worker-small' });
  });
});

describe('dispatcher: a run that broke its guards', () => {
  it('goes to a judgment wait (policy), never to a retry', async () => {
    const policy = ended({ outcome: 'policy', result: { reason: 'policy', retryable: false, detail: 'a model outside the allowed list ran: x' } as never, modelsUsed: ['x'] });
    const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [policy] });
    const d = await build(w);
    await d.tick();
    expect(w.calls).toContain('transition run-end:policy apply:r1');
  });
});

describe('executor: a task meant for a local session is never started (dual-execution.md, X1)', () => {
  const skipped = async (d: Awaited<ReturnType<typeof build>>) => (await d.handlers.traceOutbox({ afterSeq: 0, limit: 50 })).filter((e) => e.name === 'dispatcher.candidate.skipped');

  it('a live external run of another task does not take the one-run slot, and the dispatcher leaves it alone (no refresh, no cancel)', async () => {
    const ext = run({ id: 'x1', taskId: 'e1', runKey: 'e1:1:external:1', kind: 'external', claimedBy: 'declared:0f8fad5b-d9cb-469f-a165-70867728950e', workerKind: 'session', status: 'running' });
    const w = world({ tasks: [task({ id: 'e1', state: 'running', rev: 2, runId: 'x1', executor: 'external' } as Partial<TaskView>), task({ id: 'k1', executor: 'kim' } as Partial<TaskView>)], runs: [ext] });
    const d = await build(w);
    await d.tick();
    expect(w.reserveRunKeys).toEqual(['k1:1:0']);
    expect(w.runs.find((r) => r.id === 'x1')!.status).toBe('running');
  });

  it('an executor value it does not know is skipped, never started', async () => {
    const w = world({ tasks: [task({ id: 'x1', executor: 'robot' } as unknown as Partial<TaskView>), task({ id: 'k1', executor: 'kim' } as Partial<TaskView>)], runs: [] });
    const d = await build(w);
    await d.tick();
    expect(w.reserveRunKeys).toEqual(['k1:1:0']);
  });

  it('skips a task whose own executor is external, and starts one whose executor is kim whatever its project says', async () => {
    const w = world({ tasks: [task({ id: 's1', executor: 'external' } as Partial<TaskView>), task({ id: 'k1', executor: 'kim', project: 'p1' } as Partial<TaskView>)], runs: [] });
    w.projects = [{ id: 'p1', settings: { executor: 'external' } }];
    const d = await build(w);
    await d.tick();
    expect(w.reserveRunKeys).toEqual(['k1:1:0']);
  });

  it('A2d: a pin to a profile this dispatcher does not serve is skipped (assignee-not-served) and shown in the queue; a pin to a served profile is started', async () => {
    const w = world({ tasks: [task({ id: 'ghost', assignees: ['kimbiseo:ghost'] } as Partial<TaskView>), task({ id: 'pin', assignees: ['kimbiseo:worker-small'] } as Partial<TaskView>), task({ id: 'person', assignees: ['person:Mina'] } as Partial<TaskView>)], runs: [] });
    const d = await build(w);
    await d.tick();
    expect(w.reserveRunKeys).toEqual(['pin:1:0']);
    const q = await d.handlers.queue({ limit: 50 } as never);
    const row = (id: string) => q.rows.find((r: { taskId: string }) => r.taskId === id) as { status: string; reason: string | null };
    expect(row('ghost')).toMatchObject({ status: 'skipped', reason: 'assignee-not-served' });
    expect(row('person')).toMatchObject({ status: 'external' });
  });

  it('a task without its own executor follows its project: session is skipped, no setting or no project is started', async () => {
    const w = world({ tasks: [task({ id: 'a', project: 'ps' } as Partial<TaskView>)], runs: [] });
    w.projects = [{ id: 'ps', settings: { executor: 'external' } }];
    await (await build(w)).tick();
    expect(w.reserveRunKeys).toEqual([]);

    // a project without the setting, and a task without a project, are both `kim`
    for (const t of [task({ id: 'b', project: 'pk' } as Partial<TaskView>), task({ id: 'c' })]) {
      const w2 = world({ tasks: [t], runs: [] });
      w2.projects = [{ id: 'pk', settings: {} }];
      await (await build(w2)).tick();
      expect(w2.reserveRunKeys).toEqual([`${t.id}:1:0`]);
    }
  });

  it('a skipped task is not a stall and is not read as pending by drain', async () => {
    const w = world({ tasks: [task({ executor: 'external' } as Partial<TaskView>)], runs: [] });
    const d = await build(w);
    const r = await d.tick();
    expect(r).toMatchObject({ started: 0, stalled: null });
    expect(await d.drain()).toEqual({ stalled: null });
  });

  it('setTier refuses while a run of the task is live, sets it otherwise, and puts it back when a run raced the write', async () => {
    const w = world({ tasks: [task()], runs: [run({ status: 'running' })] });
    expect(await (await build(w)).handlers.setTier({ commandId: 'c1', taskId: 't1', actor: 'user', tier: 'large', reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'task-has-live-run' });
    const w2 = world({ tasks: [task()], runs: [] });
    expect(await (await build(w2)).handlers.setTier({ commandId: 'c2', taskId: 't1', actor: 'user', tier: 'large', reason: '' }, undefined as never)).toMatchObject({ ok: true });
    expect((w2.tasks.get('t1') as TaskView).tier).toBe('large');
    const w3 = world({ tasks: [task()], runs: [] });
    w3.raceAfterWrite = { holds: false };
    const before = (w3.tasks.get('t1') as TaskView).tier;
    expect(await (await build(w3)).handlers.setTier({ commandId: 'c3', taskId: 't1', actor: 'user', tier: before === 'large' ? 'small' : 'large', reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'task-has-live-run' });
    expect((w3.tasks.get('t1') as TaskView).tier).toBe(before);
  });

  it('setExecutor refuses while a run of the task is live, writes as the caller principal and undoes a write that raced a claim', async () => {
    const w = world({ tasks: [task()], runs: [run({ status: 'running' })] });
    const d = await build(w);
    expect(await d.handlers.setExecutor({ commandId: 'c1', taskId: 't1', actor: 'user', executor: 'external', reason: '' }, { principal: { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: null } } as never)).toMatchObject({ ok: false, reason: 'task-has-live-run' });
    expect(w.executorWrites ?? []).toEqual([]);

    const w2 = world({ tasks: [task()], runs: [] });
    const d2 = await build(w2);
    const ok = await d2.handlers.setExecutor({ commandId: 'c2', taskId: 't1', actor: 'user', executor: 'external', reason: 'mine' }, { principal: { kind: 'coordinator', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c' } } as never);
    expect(ok).toMatchObject({ ok: true });
    expect(w2.executorWrites![0]).toMatchObject({ actor: 'coordinator:0f8fad5b-d9cb-469f-a165-70867728950e', executor: 'external', reason: 'mine' });
    // a claim that starts right after the write: the value goes back and the caller is told
    const w3 = world({ tasks: [task()], runs: [] });
    w3.raceAfterWrite = { holds: false };
    const d3 = await build(w3);
    expect(await d3.handlers.setExecutor({ commandId: 'c4', taskId: 't1', actor: 'user', executor: 'external', reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'task-has-live-run' });
    expect(w3.executorWrites!.map((x) => [x.commandId, x.executor ?? x.assignees])).toEqual([['c4', 'external'], ['c4:undo', null]]);
    expect((w3.tasks.get('t1') as TaskView & { assignees: unknown }).assignees).toBeNull();
    // the run already holds the task, so the ledger refuses the undo and the answer says the value stayed
    const w4 = world({ tasks: [task()], runs: [] });
    w4.raceAfterWrite = { holds: true };
    const d4 = await build(w4);
    expect(await d4.handlers.setExecutor({ commandId: 'c5', taskId: 't1', actor: 'user', executor: 'external', reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'run-started-value-kept' });
    expect(await d2.handlers.setExecutor({ commandId: 'c3', taskId: 'nope', actor: 'user', executor: 'kim', reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'unknown-task' });
  });

  it('setAssignees takes the same path: refused while a run is live, written as the caller principal, an unknown task refused', async () => {
    const w = world({ tasks: [task()], runs: [run({ status: 'running' })] });
    const d = await build(w);
    expect(await d.handlers.setAssignees({ commandId: 'a1', taskId: 't1', actor: 'user', assignees: ['person:*'], reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'task-has-live-run' });
    expect(w.executorWrites ?? []).toEqual([]);
    const w2 = world({ tasks: [task()], runs: [] });
    const d2 = await build(w2);
    const ok = await d2.handlers.setAssignees({ commandId: 'a2', taskId: 't1', actor: 'user', assignees: ['person:*', 'llm:*'], reason: 'pair' }, { principal: { kind: 'coordinator', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c' } } as never);
    expect(ok).toMatchObject({ ok: true });
    expect(w2.executorWrites![0]).toMatchObject({ actor: 'coordinator:0f8fad5b-d9cb-469f-a165-70867728950e', assignees: ['person:*', 'llm:*'], reason: 'pair' });
    expect(await d2.handlers.setAssignees({ commandId: 'a3', taskId: 'nope', actor: 'user', assignees: null, reason: '' }, undefined as never)).toMatchObject({ ok: false, reason: 'unknown-task' });
  });
});

describe('wake: V27 is retired (held-and-waiting.md)', () => {
  it('the round sends no wake, even for a task that still carries an old wake time: a wake is a time wait that the wait step releases', async () => {
    const w = world({ tasks: [task({ id: 'w1', state: 'done', wakeAt: '2020-01-01T00:00:00.000Z', wakeEverySec: null, wakeNote: 'again' } as Partial<TaskView>)], runs: [] });
    const d = await build(w);
    await d.tick();
    expect(w.calls.filter((c) => c.startsWith('transition wake'))).toEqual([]);
  });
});

// Abilities (abilities.md): the profile is chosen by what the task needs, and a run that lacks a tool never becomes a result for review.
describe('abilities: the start gate and the capability claim', () => {
  const READ = ['Read', 'Grep', 'Glob'];
  const small = { model: 'm', timeoutSec: 5, prefer: ['fake'], context: { tools: READ } };
  const smallShell = { model: 'm', timeoutSec: 5, prefer: ['fake'], context: { tools: [...READ, 'Bash'] } };
  const fakeProvider = [{ id: 'fake', capabilities: { structuredOutput: 'none', context: ['tools'] } }];
  const needing = (abilities: string[], over: Partial<TaskView> = {}) => task({ body: { prompt: 'job', abilities }, ...over });

  it('starts a task that needs the shell on the narrowest profile of its tier that has it, not on the tier profile', async () => {
    const w = world({ tasks: [needing(['shell', 'kim'])], runs: [] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small, 'worker-small-shell': smallShell } });
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ profile: 'worker-small-shell' });
  });

  it('a task that needs nothing keeps the profile of its tier even when a wider profile exists', async () => {
    const w = world({ tasks: [task()], runs: [] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small, 'worker-small-shell': smallShell } });
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ profile: 'worker-small' });
  });

  it('a work run with nothing declared goes to a profile with edit and shell when the tier has one', async () => {
    const w = world({ tasks: [task()], runs: [] });
    const full = { model: 'm', timeoutSec: 5, prefer: ['fake'], context: { tools: [...READ, 'Edit', 'Write', 'Bash'] } };
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small, 'worker-small-full': full } });
    await d.tick();
    expect(w.reserveRequests[0]).toMatchObject({ profile: 'worker-small-full' });
  });

  it('does not start a task whose need no profile of its tier gives; the round says why, the thread says it once, and the queue row is the alert', async () => {
    const w = world({ tasks: [needing(['shell'])], runs: [] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small } });
    const r = await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
    expect(r.stalled).toMatch(/no-capable-profile: shell/);
    await d.tick();
    expect(w.calls.filter((c) => c.startsWith('thread nocap:')).length).toBe(1);
  });

  it('a profile that the task is pinned to is never swapped: a pin that lacks the need does not start the task', async () => {
    const w = world({ tasks: [needing(['shell'], { assignees: ['kimbiseo:worker-small'] } as never)], runs: [] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small, 'worker-small-shell': smallShell } });
    const r = await d.tick();
    expect(w.reserveRunKeys).toEqual([]);
    expect(r.stalled).toMatch(/profile-lacks-abilities: shell/);
  });

  it('a run whose profile lacked what it names ends as a hand-back to the covering profile, in one step with the assignee pin', async () => {
    const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [ended({ result: { summary: 'no shell', text: 'no shell here', artifact: null, ack: 'auto', kind: 'done', abilities: ['shell'] } as never })] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small, 'worker-small-shell': smallShell } });
    await d.tick();
    const t = (w.transitions ?? []).find((x) => x.event.startsWith('run-end'));
    expect(t).toMatchObject({ event: 'run-end:next', evidence: { assignTo: { assignees: ['kimbiseo:worker-small-shell'] } } });
  });

  it('with no covering profile the run fails without a retry (a judgment wait), never as a result for review', async () => {
    const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [ended({ result: { summary: 'x', text: 'no shell', artifact: null, ack: 'auto', kind: 'done', abilities: ['shell'] } as never })] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small } });
    await d.tick();
    const t = (w.transitions ?? []).find((x) => x.event.startsWith('run-end'));
    expect(t).toMatchObject({ event: 'run-end:fail', evidence: { retryable: false, reason: 'tool' } });
  });

  it('a claim that the run profile cannot explain (it had the shell) is an ordinary result, so a task never loops between profiles', async () => {
    const w = world({ tasks: [task({ state: 'running', rev: 2, runId: 'r1' })], runs: [ended({ profile: 'worker-small-shell', result: { summary: 'x', text: 'x', artifact: null, ack: 'auto', kind: 'done', abilities: ['shell'] } as never })] });
    const d = await build(w, 3, { providers: () => fakeProvider, profiles: { 'worker-small': small, 'worker-small-shell': smallShell } });
    await d.tick();
    const t = (w.transitions ?? []).find((x) => x.event.startsWith('run-end'));
    expect(t?.event).toBe('run-end:result');
  });
});
