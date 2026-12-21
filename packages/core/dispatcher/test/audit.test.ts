import { describe, expect, it } from 'vitest';
import { auditSchedule, detectAuditFindings, recordAuditFindings, runAudit } from '@kimbiseo/dispatcher';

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
});

