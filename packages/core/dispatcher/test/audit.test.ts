import { describe, expect, it } from 'vitest';
import { auditSchedule, detectAuditFindings, recordAuditFindings, runAudit } from '@kimbiseo/dispatcher';
import type { AuditFinding, AuditSnapshot } from '@kimbiseo/dispatcher';

describe('operational audit', () => {
  const now = '2030-01-01T02:00:00.000Z';
  it('decides findings from ledger state and keeps stable ids', () => {
    const f = detectAuditFindings({
      tasks: [{ id: '7', state: 'running', updatedAt: '2030-01-01T00:00:00.000Z' }, { id: '8', state: 'done', resultSubmitted: false }],
      projects: [{ id: 'p', status: 'planned' }], milestones: [], leases: [{ id: 'l', state: 'granted', createdAt: '2029-12-31T20:00:00.000Z' }],
    }, { now });
    expect(f.map(x => x.kind)).toEqual(expect.arrayContaining(['stalled-task', 'result-unsubmitted', 'empty-roadmap', 'grant-held-too-long']));
    expect(detectAuditFindings({ tasks: [{ id: '7', state: 'running', updatedAt: '2030-01-01T00:00:00.000Z' }], findings: [{ id: f[0]!.id, firstSeenAt: '2029-12-01T00:00:00.000Z', state: 'open' }] }, { now })[0]!.firstSeenAt).toBe('2029-12-01T00:00:00.000Z');
  });
  it('records remediation as ledger chat/system entries, never session edits', async () => {
    const calls: unknown[] = [];
    const n = await recordAuditFindings(detectAuditFindings({ tasks: [{ id: '7', state: 'running', updatedAt: '2030-01-01T00:00:00.000Z' }] }, { now }), async x => { calls.push(x); });
    expect(n).toBe(1); expect(calls[0]).toMatchObject({ taskId: '7', by: 'audit', kind: 'system', text: '[audit:warning] stalled-task (7)' });
  });
  it('does not re-append an already observed open finding', async () => {
    const calls: unknown[] = [];
    const finding = detectAuditFindings({ tasks: [{ id: '7', state: 'running', updatedAt: '2030-01-01T00:00:00.000Z' }] }, { now })[0]!;
    const n = await recordAuditFindings([{ ...finding, firstSeenAt: '2029-12-01T00:00:00.000Z' }], async x => calls.push(x));
    expect(n).toBe(0);
    expect(calls).toHaveLength(0);
  });
  it('flags a completed task when the submission marker is absent', () => {
    expect(detectAuditFindings({ tasks: [{ id: '9', state: 'done' }] }, { now }).map(x => x.kind)).toContain('result-unsubmitted');
    expect(detectAuditFindings({ tasks: [{ id: 9, state: 'done' }], resultArtifacts: [{ taskId: '9' }] }, { now }).map(x => x.kind)).not.toContain('result-unsubmitted');
  });
  it('runs windowlessly on a deterministic 30-minute slot', () => expect(auditSchedule).toMatchObject({ key: 'system/audit', everyMs: 1_800_000, missedPolicy: 'skip' }));
  it('persists the code-determined lifecycle record before recording the thread', async () => {
    const saved: string[] = [];
    await runAudit(async () => ({ tasks: [{ id: 7, state: 'running', updatedAt: '2030-01-01T00:00:00.000Z' }] }), async () => undefined, { now, persist: async (f) => { saved.push(f.id); } });
    expect(saved).toEqual(['audit:stalled-task:7']);
  });
  /** Rounds against a store that keeps plain JSON, as the ledger does; the newest record of each finding is what a round reads. */
  function auditStore() {
    const rows: AuditFinding[] = [];
    const told: unknown[] = [];
    const newest = () => [...new Map(rows.map((f) => [f.id, f])).values()];
    const round = (at: string, facts: AuditSnapshot) => runAudit(async () => ({ ...facts, findings: newest() }), async (x) => { told.push(x); }, { now: at, persist: async (f) => { rows.push(JSON.parse(JSON.stringify(f)) as AuditFinding); } });
    return { rows, told, round };
  }
  const T = (n: number) => `2030-01-01T0${2 + Math.floor(n / 2)}:${n % 2 === 0 ? '00' : '30'}:00.000Z`;
  const task = (over: Record<string, unknown> = {}) => ({ id: 7, state: 'running', updatedAt: '2030-01-01T00:00:00.000Z', ...over });

  it('stores a finding when it is new, says something else, is gone, or is back, and nothing in the rounds between (2168)', async () => {
    const s = auditStore();
    for (const n of [0, 1, 2]) expect(await s.round(T(n), { tasks: [task()] })).toHaveLength(1);
    expect(s.rows.map((f) => f.state)).toEqual(['open']); // its age grew, which is no change
    await s.round(T(3), { tasks: [task({ state: 'waiting' })] });
    await s.round(T(4), { tasks: [task({ state: 'waiting' })] });
    expect(s.rows.map((f) => [f.state, f.evidence.state])).toEqual([['open', 'running'], ['open', 'waiting']]);
    await s.round(T(5), { tasks: [] });
    await s.round(T(6), { tasks: [] });
    expect(s.rows.at(-1)).toMatchObject({ state: 'resolved', firstSeenAt: T(0), lastSeenAt: T(5) });
    expect(s.rows).toHaveLength(3);
    await s.round(T(7), { tasks: [task()] });
    await s.round(T(8), { tasks: [task()] });
    expect(s.rows).toHaveLength(4);
    expect(s.rows.at(-1)).toMatchObject({ state: 'open', firstSeenAt: T(7) });
  });
  it('several events of one type are one finding: the last one, stored once', async () => {
    const s = auditStore();
    const facts = { instructionViolations: [1, 2].map((n) => ({ id: String(n), subjectId: 'policy.x', evidence: { n } })) };
    await s.round(T(0), facts);
    await s.round(T(1), facts);
    expect(s.rows.map((f) => f.evidence)).toEqual([{ n: 2 }]);
  });
  it('a finding that could not be stored is stored by the next round', async () => {
    const stored: AuditFinding[] = [];
    let broken = true;
    const round = (at: string) => runAudit(async () => ({ tasks: [{ id: 7, state: 'running', updatedAt: '2030-01-01T00:00:00.000Z' }], findings: stored }), async () => undefined, { now: at, persist: async (f) => { if (broken) throw new Error('x'); stored.push(f); } });
    await round(now);
    broken = false;
    await round('2030-01-01T02:30:00.000Z');
    expect(stored).toHaveLength(1);
  });
});

