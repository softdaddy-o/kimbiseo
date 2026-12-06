import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GoldenFixture, Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { ledgerContract } from '@kimbiseo/contracts';
import { client, createInprocTransport, createPgliteStorage as createStorage, fixedClock, runGolden, sequentialIds } from '@kimbiseo/sdk/testing';
import { DEFAULT_RETRY, createLedger, decide } from '@kimbiseo/ledger';
import type { TaskView } from '@kimbiseo/ledger';

let storage: Storage;
beforeEach(async () => {
  storage = await createStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

async function boot() {
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock('2030-01-01T00:00:00.000Z', 0), ids: sequentialIds('task') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  return { t, c: client(ledgerContract, t) };
}

const fast = { commandId: 'c1', title: 'x', lane: 'fast' as const, actor: 'user', ack: 'auto' as const };

async function counts(): Promise<Record<string, number>> {
  const ns = storage.namespace('ledger');
  return ns.transaction(async (tx) => ({
    tasks: (await tx.find('tasks', { where: { state: { in: ['backlog', 'ready', 'running', 'waiting', 'held', 'done'] } } })).length,
    transitions: (await tx.read('transitions', 0, 1000)).length,
    events: (await tx.read('events', 0, 1000)).length,
    outbox: (await tx.read('trace_outbox', 0, 1000)).length,
    commands: (await tx.find('commands', { limit: 1000 })).length,
  }));
}

describe('ledger contract', () => {
  it('matches the golden lifecycle fixture', async () => {
    const { t } = await boot();
    const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/lifecycle.json', import.meta.url)), 'utf8')) as GoldenFixture;
    expect(await runGolden(t, fixture)).toEqual([]);
  });

  it('writes nothing the second time the same commandId is sent', async () => {
    const { c } = await boot();
    const first = await c.create(fast);
    const before = await counts();
    const second = await c.create(fast);
    expect(second).toEqual(first);
    expect(await counts()).toEqual(before);

    if (!first.ok) throw new Error('create failed');
    const tr = { commandId: 't1', taskId: first.id, event: 'run-start' as const, rev: 1, actor: 'dispatcher', evidence: { runId: 'r1' } };
    const a = await c.transition(tr);
    const mid = await counts();
    const b = await c.transition(tr);
    expect(b).toEqual(a);
    expect(await counts()).toEqual(mid);
  });

  it('refuses stale revisions and records the rejection as a failure trace', async () => {
    const { c } = await boot();
    const made = await c.create(fast);
    if (!made.ok) throw new Error('create failed');
    await c.transition({ commandId: 't1', taskId: made.id, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'r1' } });
    const stale = await c.transition({ commandId: 't2', taskId: made.id, event: 'hold', rev: 1, actor: 'dispatcher', evidence: { reason: 'x' } });
    expect(stale).toMatchObject({ ok: false, reason: 'rev-mismatch', state: 'running', rev: 2 });
    const rows = await c.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(rows.filter((r) => r.name === 'ledger.transition.rejected')).toHaveLength(1);
    expect(rows.filter((r) => r.name === 'ledger.transition.applied')).toHaveLength(2);
  });

  it('keeps an append-only transition and event log per task', async () => {
    const { c } = await boot();
    const made = await c.create(fast);
    if (!made.ok) throw new Error('create failed');
    await c.transition({ commandId: 't1', taskId: made.id, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'r1' } });
    await c.transition({ commandId: 't2', taskId: made.id, event: 'run-end:result', rev: 2, actor: 'dispatcher', evidence: { runId: 'r1' } });
    const rows = await c.transitions({ taskId: made.id });
    expect(rows.map((r) => `${r.from ?? 'none'}>${r.to}:${r.rule}`)).toEqual(['none>ready:V1', 'ready>running:V4', 'running>done:V6']);
    expect((await c.events({ afterSeq: 0, limit: 10 })).map((e) => e.type)).toEqual(['task.transitioned', 'task.transitioned', 'task.transitioned']);
  });
});

describe('transition table (pure)', () => {
  const base: TaskView = {
    id: 't', state: 'ready', rev: 1, lane: 'fast', priority: 500, title: 'x', body: {}, ack: 'auto', tier: 'small', nextRunAt: null,
    blockedBy: [], project: null, origin: 'local', heldFrom: null, heldAt: null, runId: null, createdAt: 'x', updatedAt: 'x',
  };
  const running: TaskView = { ...base, state: 'running', rev: 2, runId: 'r1' };
  const now = Date.parse('2030-01-01T00:00:00.000Z');
  const retry = { ...DEFAULT_RETRY };

  it('V4 needs a ready task, the current rev and a run id', () => {
    expect(decide(base, { event: 'run-start', rev: 1, evidence: { runId: 'r' } }, now, retry)).toMatchObject({ ok: true, rule: 'V4', to: 'running' });
    expect(decide(base, { event: 'run-start', rev: 1, evidence: {} }, now, retry)).toMatchObject({ ok: false });
    expect(decide(running, { event: 'run-start', rev: 2, evidence: { runId: 'r' } }, now, retry)).toMatchObject({ ok: false, reason: 'not-ready' });
  });

  it('V6 needs the same run and an auto ack', () => {
    expect(decide(running, { event: 'run-end:result', rev: 2, evidence: { runId: 'r1' } }, now, retry)).toMatchObject({ ok: true, rule: 'V6', to: 'done' });
    expect(decide(running, { event: 'run-end:result', rev: 2, evidence: { runId: 'other' } }, now, retry)).toMatchObject({ reason: 'run-mismatch' });
    expect(decide({ ...running, ack: 'user' }, { event: 'run-end:result', rev: 2, evidence: { runId: 'r1' } }, now, retry)).toMatchObject({ reason: 'ack-user-unsupported' });
  });

  it('V10 backs off exponentially, caps, and stops at the attempt limit', () => {
    const d = (attempt: number, event: 'run-end:fail' | 'run-end:lost' = 'run-end:fail', retryable = true) =>
      decide(running, { event, rev: 2, evidence: { runId: 'r1', attempt, retryable } }, now, retry);
    const at = (r: ReturnType<typeof d>) => (r.ok ? (r.patch.nextRunAt as string) : r.reason);
    expect(at(d(1))).toBe(new Date(now + 5 * 60_000).toISOString());
    expect(at(d(2))).toBe(new Date(now + 10 * 60_000).toISOString());
    expect(at(d(3))).toBe('retry-exhausted');
    expect(at(d(1, 'run-end:fail', false))).toBe('retry-exhausted');
    expect(d(1, 'run-end:lost', false)).toMatchObject({ ok: true, rule: 'V10' });
    expect(decide(running, { event: 'run-end:fail', rev: 2, evidence: { runId: 'r1', attempt: 1, retryable: true } }, now, { ...retry, baseMs: 60 * 60_000, capMs: 3_600_000 })).toMatchObject({ ok: true });
  });

  it('V15 needs a reason and works from any open state', () => {
    expect(decide(running, { event: 'hold', rev: 2, evidence: { reason: 'failed' } }, now, retry)).toMatchObject({ ok: true, rule: 'V15', to: 'held', patch: { heldFrom: 'running' } });
    expect(decide(running, { event: 'hold', rev: 2, evidence: {} }, now, retry)).toMatchObject({ reason: 'evidence-missing-reason' });
    expect(decide({ ...base, state: 'done' }, { event: 'hold', rev: 1, evidence: { reason: 'x' } }, now, retry)).toMatchObject({ reason: 'not-holdable' });
  });
});
