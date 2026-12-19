import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { nullLogger, sessionsContract, systemClock, workerOf } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, removeDirPatiently, sequentialIds } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';

// Runs of kind `external` (dual-execution.md section 13): opened by a claim, renewed by the claimer, lapsed only when a lease runs out, ended once.

const T0 = '2030-01-01T00:00:00.000Z';
const S1 = 'session:0f8fad5b-d9cb-469f-a165-70867728950e';
const S2 = 'declared:1f8fad5b-d9cb-469f-a165-70867728950e';
let storage: Storage;
let dir: string;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-ext-'));
});
afterEach(async () => {
  await storage.close();
  await removeDirPatiently(dir);
});

async function boot() {
  const clock = fixedClock(T0, 0);
  const s = await createSessions({ storage: storage.namespace('sessions'), providers: { get: () => undefined, list: () => [] }, runRoot: join(dir, 'runs'), clock, ids: sequentialIds('run') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, s.handlers);
  const c = client(sessionsContract, t);
  let n = 0;
  const open = (over: Record<string, unknown> = {}) =>
    c.openExternal({ commandId: `c${++n}`, runKey: `1:1:external:${n}`, taskId: '1', taskRev: 1, claimedBy: S1, workerKind: 'session', leaseTtlSec: 3600, ...over } as never);
  return { c, clock, open };
}

describe('external runs', () => {
  it('opens a running run with no process, a lease and the claimer; a person run has a stored id and no lease', async () => {
    const h = await boot();
    const r = await h.open();
    expect(r).toMatchObject({ created: true, run: { kind: 'external', status: 'running', claimedBy: S1, workerKind: 'session', workerId: null, leaseTtlSec: 3600, pid: null, attempt: 1 } });
    expect(workerOf(r.run)).toEqual({ kind: 'session', id: S1 });
    const p = await h.open({ taskId: '2', runKey: '2:1:external:1', claimedBy: 'user', workerKind: 'person', workerId: 'person:Mina', leaseTtlSec: null, due: '2030-01-08T00:00:00.000Z' });
    expect(p.run).toMatchObject({ workerKind: 'person', workerId: 'person:Mina', leaseTtlSec: null, due: '2030-01-08T00:00:00.000Z' });
    expect(workerOf(p.run)).toEqual({ kind: 'person', id: 'person:Mina' });
  });

  it('refuses a second live run of a task, returns the claimers own run on a repeat, and refuses a bad worker', async () => {
    const h = await boot();
    const a = await h.open();
    expect(await h.open({ runKey: '1:1:external:9' })).toMatchObject({ created: false, run: { id: a.run.id } });
    expect(await h.open({ runKey: '1:1:external:8', claimedBy: S2 })).toMatchObject({ created: false, refused: 'task-has-live-run', run: { id: a.run.id } });
    await expect(h.open({ taskId: '3', workerKind: 'person', workerId: 'Mina', leaseTtlSec: null })).rejects.toThrow(/person/);
    await expect(h.open({ taskId: '4', workerKind: 'session', workerId: 'x' })).rejects.toThrow(/no workerId/);
  });

  it('a run key answers the same claim only; a replay of a command answers the first answer; a terminal run is never reused', async () => {
    const h = await boot();
    const a = await h.open({ runKey: 'K' });
    expect(await h.open({ runKey: 'K', claimedBy: S2 })).toMatchObject({ created: false, refused: 'run-key-used' });
    expect(await h.open({ runKey: 'K', taskId: '2' })).toMatchObject({ created: false, refused: 'run-key-used' });
    expect(await h.open({ runKey: 'K' })).toMatchObject({ created: false, run: { id: a.run.id } });
    const first = await h.c.openExternal({ commandId: 'same', runKey: 'R2', taskId: '9', taskRev: 1, claimedBy: S1, workerKind: 'session', leaseTtlSec: 3600 } as never);
    expect(await h.c.openExternal({ commandId: 'same', runKey: 'R2', taskId: '9', taskRev: 1, claimedBy: S1, workerKind: 'session', leaseTtlSec: 3600 } as never)).toEqual(first);
    await h.c.endExternal({ commandId: 'e', runId: a.run.id, outcome: 'next' });
    expect(await h.open({ runKey: 'K' })).toMatchObject({ created: false, refused: 'run-key-used' });
  });

  it('a renewal written before the lapse keeps the run alive, even after the lease ran out; a replay of the end answers ended', async () => {
    const h = await boot();
    const a = await h.open();
    h.clock.advance(3700 * 1000);
    expect(await h.c.touch({ claimedBy: S1 })).toEqual({ renewed: 1 });
    expect((await h.c.refresh({ runId: a.run.id })).run).toMatchObject({ status: 'running' });
    const end = await h.c.endExternal({ commandId: 'e1', runId: a.run.id, outcome: 'next' });
    expect(end.ended).toBe(true);
    expect(await h.c.endExternal({ commandId: 'e1', runId: a.run.id, outcome: 'next' })).toMatchObject({ ended: true });
  });

  it('touch renews only the claimers runs that have a lease; a lease that ran out ends the run as lost, a run without a lease never lapses', async () => {
    const h = await boot();
    const a = await h.open();
    const p = await h.open({ taskId: '2', runKey: '2:1:external:1', claimedBy: 'user', workerKind: 'owner', workerId: 'owner', leaseTtlSec: null });
    h.clock.advance(3000 * 1000);
    expect(await h.c.touch({ claimedBy: S1 })).toEqual({ renewed: 1 });
    expect(await h.c.touch({ claimedBy: 'user' })).toEqual({ renewed: 0 });
    h.clock.advance(3500 * 1000);
    expect((await h.c.refresh({ runId: a.run.id })).run).toMatchObject({ status: 'running' });
    h.clock.advance(200 * 1000);
    expect((await h.c.refresh({ runId: a.run.id })).run).toMatchObject({ status: 'lost' });
    h.clock.advance(30 * 86_400 * 1000);
    expect((await h.c.refresh({ runId: p.run.id })).run).toMatchObject({ status: 'running' });
  });

  it('the end is one advance from running: a second end, and a lapse after an end, change nothing', async () => {
    const h = await boot();
    const a = await h.open();
    expect(await h.c.endExternal({ commandId: 'e1', runId: a.run.id, outcome: 'next' })).toMatchObject({ ended: true, run: { status: 'ended', outcome: 'next' } });
    expect(await h.c.endExternal({ commandId: 'e2', runId: a.run.id, outcome: 'result' })).toMatchObject({ ended: false, run: { status: 'ended', outcome: 'next' } });
    h.clock.advance(10 * 3600 * 1000);
    expect((await h.c.refresh({ runId: a.run.id })).run).toMatchObject({ status: 'ended' });
  });

  it('cancel ends a live external run without a process; active filters by kind and worker', async () => {
    const h = await boot();
    const a = await h.open();
    await h.open({ taskId: '2', runKey: '2:1:external:1', claimedBy: 'user', workerKind: 'person', workerId: 'person:Mina', leaseTtlSec: null });
    expect((await h.c.active({})).map((r) => r.kind)).toEqual(['external', 'external']);
    expect(await h.c.active({ kinds: ['work'] })).toEqual([]);
    expect((await h.c.active({ workerKind: 'person' })).map((r) => r.workerId)).toEqual(['person:Mina']);
    expect((await h.c.active({ workerId: S1 })).map((r) => r.id)).toEqual([a.run.id]);
    expect((await h.c.active({ workerId: 'person:Mina' })).length).toBe(1);
    expect(await h.c.active({ workerKind: 'kimbiseo' })).toEqual([]);
    expect((await h.c.cancel({ commandId: 'x', runId: a.run.id, reason: 'owner' })).run).toMatchObject({ status: 'cancelled' });
    expect((await h.c.active({})).length).toBe(1);
  });

  it('a cancel with a cause stores it on the run (a cancel that is not a failed start); one without leaves it null', async () => {
    const h = await boot();
    const a = await h.open();
    const b = await h.open({ taskId: '2', runKey: '2:1:external:1' });
    expect((await h.c.cancel({ commandId: 'c1', runId: a.run.id, reason: 'workspace-busy', cause: 'workspace-busy' })).run).toMatchObject({ status: 'cancelled', endCause: 'workspace-busy' });
    expect((await h.c.cancel({ commandId: 'c2', runId: b.run.id, reason: 'owner' })).run).toMatchObject({ status: 'cancelled', endCause: null });
    expect((await h.c.get({ runId: a.run.id }))).toMatchObject({ endCause: 'workspace-busy' });
    // first write wins: a later cancel with another cause does not replace it
    expect((await h.c.cancel({ commandId: 'c3', runId: a.run.id, reason: 'again', cause: 'start-refused' })).run).toMatchObject({ endCause: 'workspace-busy' });
  });
});
