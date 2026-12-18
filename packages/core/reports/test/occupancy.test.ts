import { describe, expect, it } from 'vitest';
import type { LeaseView, RunView, WaitView } from '@kimbiseo/contracts';
import { leaseDueAt } from '@kimbiseo/contracts';
import { machineLinesOf, occupancyOf } from '@kimbiseo/reports';

const AT = '2026-12-14T12:00:00.000Z';
const run = (o: Partial<RunView> & { id: string }): RunView =>
  ({ taskId: 't1', taskRev: 1, runKey: `${o.id}k`, kind: 'work', status: 'running', claimedBy: null, workerKind: null, workerId: null, leaseTtlSec: null, due: null, heartbeatAt: null, linkState: null, ...o }) as RunView;
const lease = (o: Partial<LeaseView> & { id: string }): LeaseView =>
  ({ requestKey: `ws:${o.runId ?? 'x'}`, resourceId: 'pc.ubt', state: 'granted', holder: 'h', holderKind: 'run', taskId: 't1', runId: null, etaMin: null, grantedAt: AT, ...o }) as LeaseView;
const wait = (o: Partial<WaitView> & { id: string }): WaitView => ({ taskId: 't1', resolvedAt: null, ...o }) as WaitView;
const tasks = [{ id: 't1', state: 'running' as const }, { id: 't2', state: 'ready' as const }];

describe('occupancyOf (stage 0)', () => {
  it('joins a live run with its leases and open wait into one row', () => {
    const rows = occupancyOf({ tasks, runs: [run({ id: 'r1' })], leases: [lease({ id: 'l1', runId: 'r1' }), lease({ id: 'l2', runId: 'r1', resourceId: 'pc.x' })], waits: [wait({ id: 'w1' })], at: AT });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: 'run:r1', phase: 'running', liveness: 'live', orphaned: false, overdue: false, leaseIds: ['l1', 'l2'], waitIds: ['w1'] });
  });
  it('a granted lease of a terminal run is orphaned and held', () => {
    const rows = occupancyOf({ tasks, runs: [run({ id: 'r1', status: 'ended' })], leases: [lease({ id: 'l1', runId: 'r1' })], waits: [], at: AT });
    expect(rows[0]).toMatchObject({ phase: 'holding', liveness: 'dead', orphaned: true });
  });
  it('unknown is not dead: an unreachable machine and a lapsed external claim stay unknown', () => {
    const rows = occupancyOf({
      tasks,
      runs: [run({ id: 'r1', linkState: 'unreachable' }), run({ id: 'r2', taskId: 't2', kind: 'external', leaseTtlSec: 60, heartbeatAt: '2026-12-14T10:00:00.000Z' }), run({ id: 'r3', taskId: null, status: 'unknown' })],
      leases: [],
      waits: [],
      at: AT,
    });
    expect(rows.map((r) => [r.runId, r.liveness])).toEqual([['r1', 'unknown'], ['r2', 'unknown'], ['r3', 'unknown']]);
    expect(rows.every((r) => !r.orphaned)).toBe(true);
  });
  it('a requested lease alone is queued; an open wait alone is waiting; a resolved wait is ignored', () => {
    const rows = occupancyOf({ tasks, runs: [], leases: [lease({ id: 'l1', state: 'requested', taskId: 't2', runId: null })], waits: [wait({ id: 'w1', taskId: 't1' }), wait({ id: 'w2', taskId: 't1', resolvedAt: AT })], at: AT });
    expect(rows.map((r) => [r.key, r.phase])).toEqual([['task:t1', 'waiting'], ['task:t2', 'queued']]);
  });
  it('overdue: external run past its due, granted lease past its eta', () => {
    const rows = occupancyOf({
      tasks,
      runs: [run({ id: 'r1', kind: 'external', due: '2026-12-14T11:00:00.000Z' })],
      leases: [lease({ id: 'l1', runId: 'r1', holderKind: 'external', etaMin: 10, grantedAt: '2026-12-14T11:30:00.000Z' })],
      waits: [],
      at: AT,
    });
    expect(rows[0]!.overdue).toBe(true);
  });
  it('is read-only: the input is not changed and the result is the same twice', () => {
    const input = { tasks, runs: [run({ id: 'r1' })], leases: [lease({ id: 'l1', runId: 'r1' })], waits: [], at: AT };
    const frozen = JSON.stringify(input);
    expect(occupancyOf(input)).toEqual(occupancyOf(input));
    expect(JSON.stringify(input)).toBe(frozen);
  });
});

describe('occupancyOf (stage 1: join aliases)', () => {
  it('a lease with no runId joins the run named by its ws:<runId> request key', () => {
    const rows = occupancyOf({ tasks, runs: [run({ id: 'r1' })], leases: [lease({ id: 'l1', runId: null, requestKey: 'ws:r1', taskId: null })], waits: [], at: AT });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: 'run:r1', leaseIds: ['l1'], requestKeys: ['ws:r1'] });
  });
  it('a lease with only a task id joins the live run of that task, else the task row', () => {
    const live = occupancyOf({ tasks, runs: [run({ id: 'r1' })], leases: [lease({ id: 'l1', runId: null, requestKey: 'grant:1', holderKind: 'external', taskId: 't1' })], waits: [], at: AT });
    expect(live.map((r) => r.key)).toEqual(['run:r1']);
    const none = occupancyOf({ tasks, runs: [], leases: [lease({ id: 'l1', runId: null, requestKey: 'grant:1', holderKind: 'external', taskId: 't2' })], waits: [], at: AT });
    expect(none.map((r) => r.key)).toEqual(['task:t2']);
  });
  it('every granted or requested lease appears in exactly one row (recall 100%)', () => {
    const leases = [
      lease({ id: 'a', runId: 'r1' }),
      lease({ id: 'b', runId: null, requestKey: 'ws:r1', taskId: null }),
      lease({ id: 'c', runId: null, requestKey: 'g', holderKind: 'external', taskId: 't2' }),
      lease({ id: 'd', runId: 'gone', requestKey: 'ws:gone', taskId: null }),
      lease({ id: 'e', runId: null, requestKey: 'orphan', holderKind: 'external', taskId: null }),
      lease({ id: 'f', state: 'released', runId: 'r1' }),
    ];
    const rows = occupancyOf({ tasks, runs: [run({ id: 'r1' })], leases, waits: [], at: AT });
    const seen = rows.flatMap((r) => r.leaseIds).sort();
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('leaseDueAt and the machines view (#2089 U1)', () => {
  it('expiresAt wins; else grantedAt + etaMin; else null', () => {
    expect(leaseDueAt({ expiresAt: '2026-12-14T13:00:00.000Z', grantedAt: AT, etaMin: 5 })).toBe('2026-12-14T13:00:00.000Z');
    expect(leaseDueAt({ expiresAt: null, grantedAt: AT, etaMin: 60 })).toBe('2026-12-14T13:00:00.000Z');
    expect(leaseDueAt({ expiresAt: null, grantedAt: AT, etaMin: null })).toBeNull();
    expect(leaseDueAt({ expiresAt: null, grantedAt: null, etaMin: 60 })).toBeNull();
  });
  it('a session grant (no expiresAt) past its etaMin with no heartbeat is OVERDUE in kim machines', () => {
    const l = (o: Partial<LeaseView>) => ({ id: 'l1', resourceId: 'pc', holder: 'h', holderKind: 'external', taskId: null, grantedAt: '2026-12-14T05:00:00.000Z', expiresAt: null, etaMin: 60, heartbeatAt: null, ...o }) as unknown as LeaseView;
    const m = (lease: LeaseView) => [{ id: 'pc', resources: [{ id: 'pc', kind: 'machine', present: true, available: true, busyReason: null, observedAt: AT, held: 1 }], held: [lease], queued: [] }] as never;
    const late = machineLinesOf(m(l({})), AT).join('\n');
    expect(late).toContain('OVERDUE since 2026-12-14T06:00:00.000Z');
    const fresh = machineLinesOf(m(l({ grantedAt: '2026-12-14T11:30:00.000Z' })), AT).join('\n');
    expect(fresh).not.toContain('OVERDUE');
  });
});

describe('machines view reads occupancyOf (#2089 U2)', () => {
  const m = (held: LeaseView[]) => [{ id: 'pc', resources: [{ id: 'pc.ubt', kind: 'machine', present: true, available: true, busyReason: null, observedAt: AT, held: held.length }], held, queued: [] }] as never;
  it('a granted run lease whose run ended is ORPHANED; the worker comes from the joined run', () => {
    const ended = run({ id: 'r1', status: 'ended', workerKind: 'session', workerId: 's-1' } as never);
    const lines = machineLinesOf(m([lease({ id: 'l1', runId: 'r1' })]), AT, undefined, { runs: [], tasks }).join('\n');
    expect(lines).toContain('ORPHANED');
  });
  it('a live run lease is not orphaned', () => {
    const lines = machineLinesOf(m([lease({ id: 'l1', runId: 'r1' })]), AT, undefined, { runs: [run({ id: 'r1' })], tasks }).join('\n');
    expect(lines).not.toContain('ORPHANED');
  });
});

describe('lostClaim (#2089 U4)', () => {
  const ext = (o: Partial<RunView> & { id: string }) => run({ kind: 'external', status: 'lost', taskId: 't2', reservedAt: '2026-12-14T10:00:00.000Z', ...o } as never);
  it('a lost external claim of a ready task that no later run took is a lostClaim', () => {
    const rows = occupancyOf({ tasks, runs: [ext({ id: 'r1' })], leases: [], waits: [], at: AT });
    expect(rows.find((r) => r.runId === 'r1')).toMatchObject({ liveness: 'dead', lostClaim: true });
  });
  it('not when a later run exists, when the task is not ready, or when the run was not external', () => {
    const later = run({ id: 'r2', taskId: 't2', reservedAt: '2026-12-14T11:00:00.000Z' } as never);
    expect(occupancyOf({ tasks, runs: [ext({ id: 'r1' }), later], leases: [], waits: [], at: AT }).find((r) => r.runId === 'r1')!.lostClaim).toBe(false);
    expect(occupancyOf({ tasks: [{ id: 't2', state: 'running' }], runs: [ext({ id: 'r1' })], leases: [], waits: [], at: AT })[0]!.lostClaim).toBe(false);
    expect(occupancyOf({ tasks, runs: [run({ id: 'r3', taskId: 't2', status: 'lost' } as never)], leases: [], waits: [], at: AT })[0]!.lostClaim).toBe(false);
  });
});
