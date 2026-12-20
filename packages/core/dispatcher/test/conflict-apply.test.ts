import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunView, Storage, TaskView } from '@kimbiseo/contracts';
import { StoredConflictSchema, ownedUnitMap, conflictKey, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { createDispatcher } from '@kimbiseo/dispatcher';

// A run that ended `conflict` is applied as `run-end:conflict` with the holder of each conflict attributed from the ledger's units and the live runs (vcs-conflicts.md V29, 3.4).

let storage: Storage;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(async () => {
  await storage.close();
});

const NOW = '2030-01-01T00:00:00.000Z';
const KEY = 'aaaaaaaaaaaaaaaa';
const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't1', rev: 2, state: 'running', title: 'job', body: { prompt: 'job' }, lane: 'fast', tier: 'small', priority: 0, runId: 'r1', nextRunAt: null, ack: 'auto', createdAt: NOW, ...over }) as TaskView;

const conflict = (holder: Record<string, unknown>, kind = 'opened-in-other-unit') => {
  const resource = { type: 'path' as const, id: '//depot/Source/A.cpp' };
  const h = { sameIdentity: true, ...holder };
  return { key: conflictKey({ vcs: 'p4', kind, resource, holder: h } as never), vcs: 'p4', kind, resource, holder: h, phase: 'verify', at: NOW, detail: { user: 'someone' } };
};

const run = (over: Record<string, unknown> = {}): RunView =>
  ({
    id: 'r1', taskId: 't1', taskRev: 1, runKey: 't1:1:0', kind: 'work', status: 'ended', provider: 'fake', model: 'm', profile: 'worker-small', account: null, reservationId: null, runDir: '/x',
    pid: 100, childPid: 101, bornAt: NOW, childBornAt: NOW, attempt: 1, outcome: 'conflict', usage: null, modelsUsed: [], sessionId: null, reservedAt: NOW, startedAt: NOW, heartbeatAt: null, endedAt: NOW,
    machine: null, claimedBy: null, workerKind: null, workerId: null, workspace: { plugin: 'workspace-p4', project: 'p', units: [] },
    result: { summary: 'workspace conflict: opened-in-other-unit', phase: 'run', conflicts: [conflict({ unit: { type: 'change', ref: '72471' }, unitKey: KEY })], notes: [], supportsRecheck: true, adopt: true },
    ...over,
  }) as unknown as RunView;

async function applied(opts: { runs: RunView[]; changes?: Array<Record<string, unknown>> }): Promise<Array<{ event: string; evidence: Record<string, any> }>> {
  const sent: Array<{ event: string; evidence: Record<string, any> }> = [];
  const t = task();
  const ledger = {
    registerArtifact: async () => ({ ok: true, id: 'art-1' }),
    unitOwners: async () => ({ owners: [...ownedUnitMap(opts.changes ?? []).entries()].map(([unitKey, taskId]) => ({ unitKey, taskId, vcs: null, type: null, ref: null, machine: null, project: null })) }),
    transitions: async () => [],
    asks: async () => [],
    get: async () => t,
    projects: async () => [],
    find: async ({ states }: { states?: string[] }) => [t].filter((x) => !states || states.includes(x.state)),
    transition: async (req: { event: string; evidence: Record<string, any> }) => {
      sent.push({ event: req.event, evidence: req.evidence });
      return { ok: true, state: 'ready', rev: 3, rule: 'V29', replayed: false };
    },
  };
  const sessions = {
    active: async () => opts.runs.filter((r) => ['reserved', 'launching', 'running'].includes(r.status)),
    byTask: async ({ taskId }: { taskId: string }) => opts.runs.filter((r) => r.taskId === taskId),
    get: async ({ runId }: { runId: string }) => opts.runs.find((r) => r.id === runId) ?? null,
    refresh: async ({ runId }: { runId: string }) => ({ run: opts.runs.find((r) => r.id === runId) ?? null }),
    cancel: async () => ({ run: null }),
  };
  const tokens = { record: async () => ({ ok: true, recorded: true }), reserve: async () => ({ allow: true, reservationId: 'res', account: null, reasonCode: 'ok' }), release: async () => ({ ok: true }) };
  const d = await createDispatcher({
    storage,
    ledger: ledger as never,
    sessions: sessions as never,
    tokens: tokens as never,
    providers: () => [{ id: 'fake', capabilities: { structuredOutput: 'none' } }] as never,
    profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'] } },
    workDir: '/work',
  } as never);
  await d.tick();
  return sent.filter((s) => s.event.startsWith('run-end'));
}

const owned = (taskId: string, state = 'opened') => ({ taskId, kind: 'change', meta: { vcs: 'p4', ref: '72471', state, unitKey: KEY, rev: 1 } });

describe('dispatcher: a run that ended on a version-control conflict (V29)', () => {
  it('sends run-end:conflict with where it happened, what the plugin can do, and no raw detail', async () => {
    const [sent] = await applied({ runs: [run()], changes: [owned('t2')] });
    expect(sent!.event).toBe('run-end:conflict');
    expect(sent!.evidence).toMatchObject({ runId: 'r1', attempt: 1, phase: 'run', machine: null, project: 'p', plugin: 'workspace-p4', supportsRecheck: true, adopt: true });
    expect(sent!.evidence.summary).toContain('opened-in-other-unit');
    for (const c of sent!.evidence.conflicts) {
      expect(c).not.toHaveProperty('detail');
      expect(StoredConflictSchema.safeParse(c).success).toBe(true);
    }
  });

  it('attributes the holder: a unit another task owns is `task`', async () => {
    const [sent] = await applied({ runs: [run()], changes: [owned('t2')] });
    expect(sent!.evidence.conflicts[0].holderKind).toBe('task');
  });

  it('a unit nobody owns with this identity is `unclaimed`; a released one is too', async () => {
    expect((await applied({ runs: [run()] }))[0]!.evidence.conflicts[0].holderKind).toBe('unclaimed');
    expect((await applied({ runs: [run()], changes: [owned('t2', 'released')] }))[0]!.evidence.conflicts[0].holderKind).toBe('unclaimed');
  });

  it('a unit the live run of another task works in on the same machine and project is `run`; on another project it is not', async () => {
    const live = (project: string | null, machine: string | null = null) =>
      run({ id: 'r3', taskId: 't3', status: 'running', outcome: null, result: null, machine, workspace: { plugin: 'workspace-p4', project, units: [{ unitKey: 'bbbbbbbbbbbbbbbb', vcs: 'p4', type: 'change', ref: '72471' }] } });
    // `attributeHolder` needs a holder that is not owned by key; the conflict has no unit key here, only the ref the live run holds.
    const byRef = (): RunView => run({ result: { summary: 's', phase: 'run', conflicts: [conflict({ unit: { type: 'change', ref: '72471' } })], notes: [], supportsRecheck: false, adopt: false } });
    expect((await applied({ runs: [byRef(), live('p')] }))[0]!.evidence.conflicts[0].holderKind).toBe('run');
    expect((await applied({ runs: [byRef(), live('other')] }))[0]!.evidence.conflicts[0].holderKind).toBe('unknown');
    expect((await applied({ runs: [byRef(), live('p', 'build-pc')] }))[0]!.evidence.conflicts[0].holderKind).toBe('unknown');
  });

  it('a lock file holder is `lock` and another identity is `other-identity`', async () => {
    const lock = run({ result: { summary: 's', phase: 'run', conflicts: [conflict({ unit: { type: 'lock-file', ref: 'index.lock' } }, 'unit-busy')], notes: [], supportsRecheck: false, adopt: false } });
    expect((await applied({ runs: [lock] }))[0]!.evidence.conflicts[0].holderKind).toBe('lock');
    const other = run({ result: { summary: 's', phase: 'run', conflicts: [conflict({ sameIdentity: false }, 'exclusive-lock')], notes: [], supportsRecheck: false, adopt: false } });
    expect((await applied({ runs: [other] }))[0]!.evidence.conflicts[0].holderKind).toBe('other-identity');
  });

  it('a conflict at prepare stays on the old path (run-end:invalid, retried): V29 from `ready` belongs to the start site', async () => {
    const prep = run({ result: { summary: 's', phase: 'prepare', conflicts: [conflict({ unit: { type: 'change', ref: '72471' }, unitKey: KEY })], notes: [] } });
    const [sent] = await applied({ runs: [prep], changes: [owned('t2')] });
    expect(sent!.event).toBe('run-end:invalid');
  });

  it('a result without the capability flags reads as none', async () => {
    const r = run({ result: { summary: 's', phase: 'run', conflicts: [conflict({ unit: { type: 'change', ref: '72471' }, unitKey: KEY })], notes: [] } });
    const [sent] = await applied({ runs: [r], changes: [owned('t2')] });
    expect(sent!.evidence).toMatchObject({ phase: 'run', supportsRecheck: false, adopt: false });
  });
});
