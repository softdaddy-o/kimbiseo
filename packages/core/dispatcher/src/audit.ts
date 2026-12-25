import { isDeepStrictEqual } from 'node:util';
import { stepText } from '@kimbiseo/contracts';
/** Code-determined operational audit. The detector is deliberately pure; prose is a later concern. */
export type AuditKind = 'stalled-task' | 'stalled-session' | 'empty-roadmap' | 'idle-milestone' | 'instruction-violation' | 'grant-held-too-long' | 'result-unsubmitted' | 'chair-item-missing-report';
export type AuditSeverity = 'info' | 'warning' | 'critical';
export type AuditOwner = 'coordinator' | 'worker' | 'chair' | 'resource-owner';
export interface AuditFinding {
  id: string; kind: AuditKind; severity: AuditSeverity; taskId: string | null; subjectId: string;
  source: { collection: string; keys: string[]; observedAt: string };
  evidence: Record<string, unknown>; owner: AuditOwner;
  action: { command: 'kim chat'; targetTaskId: string | null; reasonCode: string };
  state: 'open' | 'acknowledged' | 'resolved'; firstSeenAt: string; lastSeenAt: string;
}
export interface AuditSnapshot {
  tasks?: Array<Record<string, unknown>>; sessions?: Array<Record<string, unknown>>;
  projects?: Array<Record<string, unknown>>; milestones?: Array<Record<string, unknown>>;
  resultArtifacts?: Array<{ taskId?: string | null }>;
  auditTaskId?: string | null;
  leases?: Array<Record<string, unknown>>; /** The newest stored record of each finding, as it was stored. */
  findings?: Array<Pick<AuditFinding, 'id' | 'firstSeenAt' | 'state'> & Partial<AuditFinding>>;
  instructionViolations?: Array<{ id: string; taskId?: string | null; subjectId: string; severity?: AuditSeverity; evidence?: Record<string, unknown>; owner?: AuditOwner }>;
}
export interface AuditOptions { now: string; stallMs?: number; grantMs?: number }
const str = (v: unknown) => typeof v === 'string' ? v : null;
const idText = (v: unknown) => v === null || v === undefined ? null : String(v);
const age = (row: Record<string, unknown>, now: number) => { const t = str(row.updatedAt) ?? str(row.createdAt) ?? str(row.startedAt); const parsed = t ? Date.parse(t) : NaN; return Number.isFinite(parsed) ? Math.max(0, now - parsed) : 0; };
const make = (kind: AuditKind, severity: AuditSeverity, subjectId: string, taskId: string | null, source: string, keys: string[], evidence: Record<string, unknown>, owner: AuditOwner, now: string, prior: Map<string, Pick<AuditFinding, 'firstSeenAt' | 'state'>>): AuditFinding => {
  const id = `audit:${kind}:${subjectId}`; const last = prior.get(id); const old = last?.state === 'resolved' ? undefined : last; const firstSeenAt = old?.firstSeenAt ?? now;
  return { id, kind, severity, taskId, subjectId, source: { collection: source, keys, observedAt: now }, evidence, owner, action: { command: 'kim chat', targetTaskId: taskId, reasonCode: kind }, state: old?.state ?? 'open', firstSeenAt, lastSeenAt: now };
};
export function detectAuditFindings(snapshot: AuditSnapshot, options: AuditOptions): AuditFinding[] {
  const nowMs = Date.parse(options.now); const stallMs = options.stallMs ?? 30 * 60_000; const grantMs = options.grantMs ?? 2 * 60 * 60_000;
  const prior = new Map((snapshot.findings ?? []).map(f => [f.id, f])); const out: AuditFinding[] = [];
  for (const t of snapshot.tasks ?? []) if (['running', 'waiting'].includes(String(t.state)) && age(t, nowMs) >= stallMs) out.push(make('stalled-task', 'warning', String(t.id), idText(t.id), 'tasks', ['id','state','updatedAt'], { state: t.state, ageMs: age(t, nowMs) }, 'coordinator', options.now, prior));
  for (const s of snapshot.sessions ?? []) if (['reserved', 'launching', 'running', 'unknown'].includes(String(s.state)) && age(s, nowMs) >= stallMs) out.push(make('stalled-session', 'warning', String(s.id), idText(s.taskId), 'sessions', ['id','taskId','state','updatedAt'], { state: s.state, ageMs: age(s, nowMs) }, 'coordinator', options.now, prior));
  for (const p of snapshot.projects ?? []) if (String(p.status) !== 'done' && !snapshot.milestones?.some(m => m.projectId === p.id && String(m.status) !== 'done' && String(m.status) !== 'dropped')) out.push(make('empty-roadmap', 'warning', String(p.id), null, 'projects', ['id','status'], { status: p.status }, 'coordinator', options.now, prior));
  for (const m of snapshot.milestones ?? []) if (['pending', 'active'].includes(String(m.status)) && !snapshot.tasks?.some(t => t.milestone === m.id && String(t.state) !== 'done')) out.push(make('idle-milestone', 'info', String(m.id), null, 'milestones', ['id','projectId','status'], { status: m.status }, 'coordinator', options.now, prior));
  for (const v of snapshot.instructionViolations ?? []) out.push(make('instruction-violation', v.severity ?? 'critical', v.subjectId, v.taskId ?? null, 'instructionViolations', ['id','taskId','subjectId'], v.evidence ?? {}, v.owner ?? 'coordinator', options.now, prior));
  for (const l of snapshot.leases ?? []) if (String(l.state) === 'granted' && age(l, nowMs) >= grantMs) out.push(make('grant-held-too-long', 'critical', String(l.id), null, 'leases', ['id','resource','state','createdAt'], { ageMs: age(l, nowMs), resource: l.resource }, 'resource-owner', options.now, prior));
  for (const t of snapshot.tasks ?? []) if (String(t.state) === 'done' && t.resultSubmitted !== true && !snapshot.resultArtifacts?.some(a => idText(a.taskId) === idText(t.id))) out.push(make('result-unsubmitted', 'warning', String(t.id), idText(t.id), 'tasks/artifacts', ['id','resultSubmitted','resultArtifacts'], { resultSubmitted: t.resultSubmitted ?? null }, 'worker', options.now, prior));
  for (const t of snapshot.tasks ?? []) if (t.chairItem === true && t.reportLinked !== true) out.push(make('chair-item-missing-report', 'warning', String(t.id), idText(t.id), 'tasks', ['id','chairItem','reportLinked'], {}, 'chair', options.now, prior));
  return out;
}

/** Window-less host scheduling declaration. The host invokes runAudit on each due slot. */
export const auditSchedule = { key: 'system/audit', everyMs: 30 * 60_000, missedPolicy: 'skip' as const, template: { title: 'Operational audit', body: { kind: 'audit' }, lane: 'normal' as const, project: null } };
export function transitionAuditFinding(finding: AuditFinding, event: 'acknowledge' | 'resolve'): AuditFinding {
  if (event === 'acknowledge' && finding.state === 'open') return { ...finding, state: 'acknowledged' };
  if (event === 'resolve' && finding.state !== 'resolved') return { ...finding, state: 'resolved' };
  return finding;
}
const firstSeen = (f: AuditFinding): boolean => f.firstSeenAt === f.lastSeenAt;
/** What a record says about its finding. An age grows in every round and is no change; the round trip through the store makes both sides plain JSON. */
const saying = (f: Partial<AuditFinding>): unknown => JSON.parse(JSON.stringify({ severity: f.severity, taskId: f.taskId, owner: f.owner, evidence: { ...f.evidence, ageMs: undefined } }));

/**
 * The records a round stores (audit-persona.md): a finding that is new or back, one that says something else than its newest record, and one that is gone
 * (its record with the state `resolved`). A finding that is as it was stores nothing. `stored` is the newest record of each finding.
 */
export function auditChanges(found: readonly AuditFinding[], stored: NonNullable<AuditSnapshot['findings']>, now: string): AuditFinding[] {
  const prior = new Map(stored.map((f) => [f.id, f]));
  // Several facts of one round may give the same finding (events of one type): the last one is the finding.
  const current = new Map(found.map((f) => [f.id, f]));
  const changed = [...current.values()].filter((f) => {
    const old = prior.get(f.id);
    return old === undefined || old.state === 'resolved' || !isDeepStrictEqual(saying(f), saying(old));
  });
  const gone = stored.filter((f): f is AuditFinding => f.state !== 'resolved' && !current.has(f.id) && f.evidence !== undefined).map((f) => ({ ...transitionAuditFinding(f, 'resolve'), lastSeenAt: now }));
  return [...changed, ...gone];
}

export async function recordAuditFindings(findings: AuditFinding[], addThread: (req: { commandId: string; taskId: string; by: string; kind: 'system'; text: string; ref: unknown }) => Promise<unknown>): Promise<number> {
  let written = 0;
  for (const f of findings) if (f.taskId && f.state === 'open' && firstSeen(f)) {
    try { await addThread({ commandId: f.id, taskId: f.taskId, by: 'audit', kind: 'system', text: stepText('audit-finding', { note: f.severity, reason: f.kind, subject: f.subjectId }), ref: f }); }
    catch { continue; }
    written += 1;
  }
  return written;
}

/** Host adapter: load a snapshot, decide, then append system entries. No session is edited. */
export async function runAudit(load: () => Promise<AuditSnapshot>, addThread: Parameters<typeof recordAuditFindings>[1], options: AuditOptions & { persist?: (finding: AuditFinding) => Promise<void> }): Promise<AuditFinding[]> {
  const snapshot = await load();
  const findings = detectAuditFindings(snapshot, options);
  if (options.persist) {
    for (const finding of auditChanges(findings, snapshot.findings ?? [], options.now)) {
      try { await options.persist(finding); } catch { /* persistence is best-effort; the thread path still reports the finding */ }
    }
  }
  await recordAuditFindings(findings, addThread);
  return findings;
}






