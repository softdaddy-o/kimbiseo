/** Code-determined operational audit. The detector is deliberately pure; prose is a later concern. */
export type AuditKind = 'stalled-task' | 'stalled-session' | 'empty-roadmap' | 'idle-milestone' | 'instruction-violation' | 'grant-held-too-long' | 'result-unsubmitted' | 'chair-item-missing-report';
export type AuditSeverity = 'info' | 'warning' | 'critical';
export type AuditOwner = 'coordinator' | 'worker' | 'chair' | 'resource-owner';
export interface AuditFinding {
  id: string; kind: AuditKind; severity: AuditSeverity; taskId: string | null; subjectId: string;
  source: { collection: string; keys: string[]; observedAt: string };
  evidence: Record<string, unknown>; owner: AuditOwner;
  action: { command: 'kim chat'; targetTaskId: string | null; reasonCode: string };
  state: 'open'; firstSeenAt: string; lastSeenAt: string;
}
export interface AuditSnapshot {
  tasks?: Array<Record<string, unknown>>; sessions?: Array<Record<string, unknown>>;
  projects?: Array<Record<string, unknown>>; milestones?: Array<Record<string, unknown>>;
  leases?: Array<Record<string, unknown>>; findings?: Array<Pick<AuditFinding, 'id' | 'firstSeenAt'>>;
  instructionViolations?: Array<{ id: string; taskId?: string | null; subjectId: string; severity?: AuditSeverity; evidence?: Record<string, unknown>; owner?: AuditOwner }>;
}
export interface AuditOptions { now: string; stallMs?: number; grantMs?: number }
const str = (v: unknown) => typeof v === 'string' ? v : null;
const age = (row: Record<string, unknown>, now: number) => { const t = str(row.updatedAt) ?? str(row.createdAt) ?? str(row.startedAt); return t ? now - Date.parse(t) : 0; };
const make = (kind: AuditKind, severity: AuditSeverity, subjectId: string, taskId: string | null, source: string, evidence: Record<string, unknown>, owner: AuditOwner, now: string, prior: Map<string, string>): AuditFinding => {
  const id = `audit:${kind}:${subjectId}`; const firstSeenAt = prior.get(id) ?? now;
  return { id, kind, severity, taskId, subjectId, source: { collection: source, keys: [subjectId], observedAt: now }, evidence, owner, action: { command: 'kim chat', targetTaskId: taskId, reasonCode: kind }, state: 'open', firstSeenAt, lastSeenAt: now };
};
export function detectAuditFindings(snapshot: AuditSnapshot, options: AuditOptions): AuditFinding[] {
  const nowMs = Date.parse(options.now); const stallMs = options.stallMs ?? 30 * 60_000; const grantMs = options.grantMs ?? 2 * 60 * 60_000;
  const prior = new Map((snapshot.findings ?? []).map(f => [f.id, f.firstSeenAt])); const out: AuditFinding[] = [];
  for (const t of snapshot.tasks ?? []) if (['running', 'waiting'].includes(String(t.state)) && age(t, nowMs) >= stallMs) out.push(make('stalled-task', 'warning', String(t.id), str(t.id), 'tasks', { state: t.state, ageMs: age(t, nowMs) }, 'coordinator', options.now, prior));
  for (const s of snapshot.sessions ?? []) if (['reserved', 'launching', 'running', 'unknown'].includes(String(s.state)) && age(s, nowMs) >= stallMs) out.push(make('stalled-session', 'warning', String(s.id), str(s.taskId), 'sessions', { state: s.state, ageMs: age(s, nowMs) }, 'coordinator', options.now, prior));
  for (const p of snapshot.projects ?? []) if (String(p.status) !== 'done' && !snapshot.milestones?.some(m => m.projectId === p.id && String(m.status) !== 'done' && String(m.status) !== 'dropped')) out.push(make('empty-roadmap', 'warning', String(p.id), null, 'projects', { status: p.status }, 'coordinator', options.now, prior));
  for (const m of snapshot.milestones ?? []) if (['pending', 'active'].includes(String(m.status)) && !snapshot.tasks?.some(t => t.milestone === m.id && String(t.state) !== 'done')) out.push(make('idle-milestone', 'info', String(m.id), null, 'milestones', { status: m.status }, 'coordinator', options.now, prior));
  for (const v of snapshot.instructionViolations ?? []) out.push(make('instruction-violation', v.severity ?? 'critical', v.subjectId, v.taskId ?? null, 'instructionViolations', v.evidence ?? {}, v.owner ?? 'coordinator', options.now, prior));
  for (const l of snapshot.leases ?? []) if (String(l.state) === 'granted' && age(l, nowMs) >= grantMs) out.push(make('grant-held-too-long', 'critical', String(l.id), null, 'leases', { ageMs: age(l, nowMs), resource: l.resource }, 'resource-owner', options.now, prior));
  for (const t of snapshot.tasks ?? []) if (String(t.state) === 'done' && t.resultSubmitted === false) out.push(make('result-unsubmitted', 'warning', String(t.id), str(t.id), 'tasks', {}, 'worker', options.now, prior));
  for (const t of snapshot.tasks ?? []) if (t.chairItem === true && t.reportLinked !== true) out.push(make('chair-item-missing-report', 'warning', String(t.id), str(t.id), 'tasks', {}, 'chair', options.now, prior));
  return out;
}

/** Window-less host scheduling declaration. The host invokes runAudit on each due slot. */
export const auditSchedule = { key: 'system/audit', everyMs: 30 * 60_000, missedPolicy: 'skip' as const };
export async function recordAuditFindings(findings: AuditFinding[], addThread: (req: { commandId: string; taskId: string; by: string; kind: 'system'; text: string; ref: unknown }) => Promise<unknown>): Promise<number> {
  let written = 0;
  for (const f of findings) if (f.taskId) { await addThread({ commandId: f.id, taskId: f.taskId, by: 'audit', kind: 'system', text: `[audit:${f.severity}] ${f.kind} (${f.subjectId})`, ref: f }); written += 1; }
  return written;
}
