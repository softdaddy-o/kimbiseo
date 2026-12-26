import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stepText } from '@kimbiseo/contracts';

/**
 * The operational audit (docs/architecture/audit-persona.md). What is checked and how it is judged is text a user can edit (`config/audit.md`, else the
 * built-in checks); a judgment run reads it with the facts. Code collects the facts, decides when to ask, checks the answer and records it.
 */

type Row = Record<string, unknown>;

export const AUDIT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export const AUDIT_ACTORS = ['coordinator', 'worker', 'owner', 'resource-holder'] as const;
export const AUDIT_SUBJECTS = ['task', 'project', 'milestone', 'run', 'grant', 'question'] as const;
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];
export type AuditActor = (typeof AUDIT_ACTORS)[number];
export type AuditSubjectKind = (typeof AUDIT_SUBJECTS)[number];

/** One finding as it is stored. The newest record of an `id` is the finding; a record is written only when it changes. */
export interface AuditFinding {
  id: string;
  check: string;
  subject: { kind: AuditSubjectKind; id: string };
  /** The task the finding is told on, null when its subject belongs to none. */
  taskId: string | null;
  severity: AuditSeverity;
  who: AuditActor;
  reason: string;
  next: string;
  state: 'open' | 'acknowledged' | 'resolved';
  /** Judgments in a row that did not report it. */
  missed: number;
  firstSeenAt: string;
  /** When this record was written. */
  at: string;
  /** Why it is resolved or who acknowledged it. */
  note: string | null;
}

/** One judgment that ended with an answer. The newest one says when the next is due and what it had read. */
export interface AuditRound {
  at: string;
  source: AuditInstruction['source'];
  /** The state of the instruction and the facts it judged; the same key means that nothing changed. */
  key: string;
  summary: string;
  reported: number;
  opened: number;
  resolved: number;
  /** The subjects that did not fit into what the run read (`kind:id`). Nothing was said about them, and they come first in the next judgment. */
  leftOut?: string[];
  tokens: { input: number; cachedInput: number; output: number } | null;
}

/** The raw rows of the ledger, the runs and the grants that the facts are made from. */
export interface AuditRows {
  tasks: Row[];
  projects: Row[];
  milestones: Row[];
  waits: Row[];
  asks: Row[];
  /** The ids of the open questions that a coordinator has to work on before the owner sees them (question-brief.md). */
  withCoordinator: string[];
  /** The entries of the tasks that are at work, in any order. */
  thread: Row[];
  /** Results and reports. */
  artifacts: Row[];
  runs: Row[];
  leases: Row[];
}

export interface AuditAdapter {
  load(): Promise<AuditRows>;
  /** The text of the user's instruction file, null when there is none. A file that cannot be read throws. */
  instruction(): Promise<string | null>;
  /** The newest record of every finding, and the newest round. */
  findings(): Promise<AuditFinding[]>;
  lastRound(): Promise<AuditRound | null>;
  saveFinding(f: AuditFinding): Promise<void>;
  saveRound(r: AuditRound): Promise<void>;
  addThread(req: { commandId: string; taskId: string; by: string; kind: 'system'; text: string; ref: Record<string, unknown> }): Promise<unknown>;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Collecting needs no model; a judgment comes at most this often, and only when something changed since the last one. */
export const auditSchedule = { key: 'system/audit', everyMs: HOUR / 2, missedPolicy: 'skip' as const, template: { title: 'Operational audit', body: { kind: 'audit' }, lane: 'normal' as const, project: null } };
export const AUDIT_JUDGE_EVERY_MS = 6 * HOUR;
/** Judgment runs that may be started in one such span before the audit waits for the next one. */
const TRIES = 2;
/** A finding is resolved when this many judgments in a row do not report it. */
const MISSES = 2;

// ---- the instruction ---------------------------------------------------------------------------------------------------------

export interface AuditInstruction {
  text: string;
  source: 'file' | 'built-in';
  /** The checks: the `## ` headings, as written. */
  checks: string[];
}

export const builtInChecks = (): string => readFileSync(new URL('../persona/kimbiseo/audit-checks.md', import.meta.url), 'utf8');

const headings = (text: string): string[] => {
  let fenced = false;
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const name = fenced ? undefined : /^##\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (name !== undefined) out.push(name);
  }
  return [...new Set(out)];
};

/** The user's file replaces the built-in checks as a whole. A file without one heading holds no check, so it is taken as not written yet: the built-in ones apply. */
export function auditInstruction(file: string | null): AuditInstruction {
  const own = file?.replace(/^\uFEFF/, '') ?? '';
  const checks = headings(own);
  if (checks.length > 0) return { text: own.trim(), source: 'file', checks };
  const text = builtInChecks().trim();
  return { text, source: 'built-in', checks: headings(text) };
}

// ---- the facts ---------------------------------------------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const idOf = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const obj = (v: unknown): Row => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const cut = (s: string, n: number): string => {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length <= n ? line : `${line.slice(0, n - 1)}…`;
};
/** The task states an audit looks at one by one; the backlog is only counted. */
export const AT_WORK = ['ready', 'running', 'waiting', 'held'];
const LIVE_RUN = ['reserved', 'launching', 'running', 'unknown'];

export interface AuditFacts {
  /** What the run reads. */
  context: Row;
  /** The subjects a finding may name, each with the task it is told on. */
  subjects: Map<string, string | null>;
  /** The tasks that take an entry of the audit: those somebody works on or waits for. A finding on a held, finished or unstarted task is in the list of the audit only. */
  told: Set<string>;
  /** The facts without the running clock: an age counts only by its step (2 and 6 hours, 1, 3, 7 and 30 days), so that waiting alone is a change too, but not in every round. */
  stamp: string;
}

export const subjectKey = (kind: string, id: string): string => `${kind}:${id}`;

/** 0 up to 2 hours, then one step more at each bound. A time that has passed (below 0) has steps of its own, so the moment it passes is a change. */
const step = (hours: number): number => (hours < 0 ? -1 - step(-hours) : [2, 6, 24, 72, 168, 720].filter((h) => hours >= h).length);
const stampOf = (v: unknown): string => createHash('sha256').update(JSON.stringify(v, (k, x: unknown) => (typeof x === 'number' && /hours/i.test(k) ? step(x) : x))).digest('hex').slice(0, 32);

export function auditFacts(rows: AuditRows, now: string): AuditFacts {
  const nowMs = Date.parse(now);
  const since = (v: unknown): number | null => {
    const t = Date.parse(str(v) ?? '');
    return Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / HOUR)) : null;
  };
  const until = (v: unknown): number | null => {
    const t = Date.parse(str(v) ?? '');
    // Away from zero, so that a time that is still ahead is never 0 and one that has passed is below 0.
    return Number.isFinite(t) ? Math.sign(t - nowMs) * Math.ceil(Math.abs(t - nowMs) / HOUR) : null;
  };
  const subjects = new Map<string, string | null>();
  const name = (kind: AuditSubjectKind, id: string, taskId: string | null): string => {
    subjects.set(subjectKey(kind, id), taskId);
    return id;
  };
  const group = <T extends Row>(list: T[], key: (r: T) => string | null): Map<string, T[]> => {
    const out = new Map<string, T[]>();
    for (const r of list) {
      const k = key(r);
      if (k !== null) out.set(k, [...(out.get(k) ?? []), r]);
    }
    return out;
  };
  const byId = (a: Row, b: Row): number => String(a.id).localeCompare(String(b.id), 'en', { numeric: true });

  // The entries of the audit itself are no progress of the task.
  const last = new Map<string, Row>();
  for (const e of rows.thread) {
    const id = idOf(e.taskId);
    if (id !== null && e.by !== 'audit' && Number(e.seq ?? 0) >= Number(last.get(id)?.seq ?? -1)) last.set(id, e);
  }
  const waits = new Map(rows.waits.filter((w) => !w.resolvedAt).map((w) => [idOf(w.taskId), w]));
  const asks = rows.asks.filter((a) => a.status === 'open').sort(byId);
  const files = group(rows.artifacts, (a) => idOf(a.taskId));
  const has = (id: string, kind: string): boolean => (files.get(id) ?? []).some((a) => a.kind === kind);
  const runs = group(rows.runs.filter((r) => r.kind !== 'judgment'), (r) => idOf(r.taskId));
  const isAudit = (t: Row): boolean => obj(t.body).kind === 'audit';

  const tasks = rows.tasks.filter((t) => AT_WORK.includes(String(t.state)) && !isAudit(t)).sort(byId).map((t) => {
    const id = name('task', String(t.id), String(t.id));
    const entry = last.get(id);
    const wait = waits.get(id);
    const failed = (runs.get(id) ?? []).filter((r) => (r.status === 'lost' || ['fail', 'invalid', 'policy'].includes(String(r.outcome))) && (since(r.endedAt) ?? Infinity) < 24).length;
    const open = asks.filter((a) => idOf(a.taskId) === id).length;
    return {
      id,
      title: cut(String(t.title), 100),
      state: t.state,
      project: t.project ?? null,
      milestone: t.milestone ?? null,
      assignees: t.assignees ?? null,
      hoursSinceChange: since(t.updatedAt),
      ...(t.state === 'held' ? { heldForHours: since(t.heldAt) } : {}),
      ...(wait ? { waitsFor: cut(String(wait.label), 120), waitEndsInHours: until(wait.until) } : {}),
      ...(open > 0 ? { openQuestions: open } : {}),
      ...(failed > 0 ? { runsFailedLastDay: failed } : {}),
      hasReport: has(id, 'report') || has(id, 'result'),
      lastEntry: entry ? { by: String(entry.by).split(':').slice(0, 1).join(''), hoursAgo: since(entry.at), text: cut(String(entry.text), 160) } : null,
    };
  });
  const finished = rows.tasks.filter((t) => t.state === 'done' && !isAudit(t) && (since(t.updatedAt) ?? Infinity) < 72).sort(byId).map((t) => {
    const id = name('task', String(t.id), String(t.id));
    return { id, title: cut(String(t.title), 80), outcome: t.importOutcome ?? 'done', hasResult: has(id, 'result'), hasReport: has(id, 'report') };
  });
  const open = rows.tasks.filter((t) => t.state !== 'done');
  const ofMilestone = group(open, (t) => idOf(t.milestone));
  const ofProject = group(open, (t) => idOf(t.project));
  const roads = group(rows.milestones, (m) => idOf(m.projectId));
  const projects = rows.projects.filter((p) => !['done', 'retired'].includes(String(p.status))).sort(byId).map((p) => {
    const id = name('project', String(p.id), null);
    const road = (roads.get(id) ?? []).sort((a, b) => Number(a.order) - Number(b.order));
    const pending = road.filter((m) => m.status === 'pending');
    const mine = ofProject.get(id) ?? [];
    // A project that is not active is listed, so that a check can name it, but its roadmap is not at work.
    if (p.status !== 'active') return { id, title: cut(String(p.title), 80), status: p.status, tasksAtWork: mine.filter((t) => AT_WORK.includes(String(t.state))).length };
    return {
      id,
      title: cut(String(p.title), 80),
      status: p.status,
      tasksAtWork: mine.filter((t) => AT_WORK.includes(String(t.state))).length,
      tasksInBacklog: mine.filter((t) => t.state === 'backlog').length,
      hoursSinceTaskChange: mine.reduce<number | null>((least, t) => { const h = since(t.updatedAt); return h === null ? least : Math.min(least ?? h, h); }, null),
      milestonesDone: road.filter((m) => m.status === 'done').length,
      milestonesPending: pending.length,
      // The active milestones, else the one that comes next: the others wait for their turn and are no gap.
      milestonesNow: (road.some((m) => m.status === 'active') ? road.filter((m) => m.status === 'active') : pending.slice(0, 1)).map((m) => ({ id: name('milestone', String(m.id), null), title: cut(str(obj(m.goal).title) ?? String(m.id), 80), status: m.status, openTasks: (ofMilestone.get(String(m.id)) ?? []).length })),
    };
  });
  const liveRuns = rows.runs.filter((r) => LIVE_RUN.includes(String(r.status)) && r.kind !== 'judgment').sort(byId).map((r) => ({
    id: name('run', String(r.id), idOf(r.taskId)), task: idOf(r.taskId), status: r.status, worker: r.workerKind ?? 'kim', hoursSinceStart: since(r.startedAt ?? r.reservedAt), hoursSinceSign: since(r.heartbeatAt ?? r.startedAt ?? r.reservedAt),
  }));
  const grants = rows.leases.filter((l) => l.state === 'granted').sort(byId).map((l) => {
    const start = Date.parse(str(l.startedAt) ?? str(l.grantedAt) ?? '');
    const planned = typeof l.etaMin === 'number' && Number.isFinite(start) ? Math.round((nowMs - start - l.etaMin * 60_000) / HOUR) : null;
    return { id: name('grant', String(l.id), idOf(l.taskId)), resource: l.resourceId, holder: l.holder, task: idOf(l.taskId), heldForHours: since(l.grantedAt), hoursPastPlan: planned, hoursSinceSign: since(l.heartbeatAt ?? l.startedAt ?? l.grantedAt) };
  });
  const questions = asks.map((a) => ({
    id: name('question', String(a.id), idOf(a.taskId)), task: idOf(a.taskId), kind: a.kind, askedOf: a.assignee ?? (rows.withCoordinator.includes(String(a.id)) ? 'coordinator' : 'owner'), hoursOpen: since(a.createdAt), text: cut(String(a.question), 160), hasReport: a.taskId !== null && has(String(a.taskId), 'report'),
  }));
  const facts = { tasks, finishedLast3Days: finished, projects, runs: liveRuns, grants, questions };
  const told = new Set(tasks.filter((t) => t.state !== 'held').map((t) => t.id));
  return { context: { now, ...facts }, subjects, told, stamp: stampOf(facts) };
}

/** What one judgment reads of the facts, in bytes of JSON with the open findings on them. The first live audit read 56,000 (54,000 tokens in all with the prompt). */
export const AUDIT_FACTS_BYTES = 64_000;
const LISTS: Array<[list: string, kind: AuditSubjectKind]> = [['grants', 'grant'], ['runs', 'run'], ['questions', 'question'], ['projects', 'project'], ['tasks', 'task'], ['finishedLast3Days', 'task']];

/**
 * The facts and open findings that fit into `max`. Whole rows are left out, never a part of one: first come the rows that `before` names (left out of the last judgment) in its order, then the lists in the order above.
 * What is left out is named, so that nobody takes silence about it for a good word, and no finding on it counts as missed.
 */
export function auditBrief(facts: AuditFacts, open: readonly AuditFinding[], before: readonly string[], max = AUDIT_FACTS_BYTES): { facts: Row; openFindings: Row[]; leftOut: string[] } {
  // The place in `before`: what was left out longest stands first in it, so that every row has its turn however many there are.
  const place = new Map(before.map((k, i) => [k, i]));
  const rows = LISTS.flatMap(([list, kind]) => (facts.context[list] as Row[]).map((row) => {
    const keys = [subjectKey(kind, String(row.id)), ...((row.milestonesNow ?? []) as Row[]).map((m) => subjectKey('milestone', String(m.id)))];
    const findings = open.filter((f) => keys.includes(subjectKey(f.subject.kind, f.subject.id))).map((f) => ({ check: f.check, subject: f.subject, severity: f.severity, reason: f.reason }));
    return { row, keys, findings, turn: Math.min(...keys.map((k) => place.get(k) ?? Infinity)) };
  }));
  const read = new Set<Row>();
  const openFindings: Row[] = [];
  const leftOut: string[] = [];
  let left = max;
  for (const r of [...rows.filter((x) => x.turn < Infinity).sort((a, b) => a.turn - b.turn), ...rows.filter((x) => x.turn === Infinity)]) {
    const size = Buffer.byteLength(JSON.stringify([r.row, r.findings]));
    if (size > left) {
      leftOut.push(...r.keys);
      continue;
    }
    left -= size;
    read.add(r.row);
    openFindings.push(...r.findings);
  }
  const shown = Object.fromEntries(LISTS.map(([list]) => [list, (facts.context[list] as Row[]).filter((row) => read.has(row))]));
  return { facts: { ...facts.context, ...shown }, openFindings, leftOut };
}

/** How many of each kind, as `{task: 12, project: 1}`. */
const kindsOf = (keys: readonly string[]): Record<string, number> => keys.reduce<Record<string, number>>((n, k) => ({ ...n, [k.split(':')[0]!]: (n[k.split(':')[0]!] ?? 0) + 1 }), {});

// ---- the answer --------------------------------------------------------------------------------------------------------------

/** What an answer may name (`SiteFacts.audit`). */
export interface AuditScope {
  checks: string[];
  subjects: ReadonlyMap<string, string | null>;
  /** The subjects the run did not read: it may not name them, and its silence says nothing about them. */
  leftOut?: ReadonlySet<string>;
}

/** What is wrong with one `finding` action, empty when it can be recorded. */
export function findingProblems(a: Row, scope: AuditScope): string[] {
  const out: string[] = [];
  const line = (key: string, max: number): void => {
    const v = a[key];
    if (typeof v !== 'string' || v.trim() === '' || /[\r\n]/.test(v) || v.length > max) out.push(`${key} must be one line of at most ${max} characters`);
  };
  if (!scope.checks.includes(String(a.check))) out.push('check must be one of the names in `checks`');
  const subject = obj(a.subject);
  const key = subjectKey(String(subject.kind), String(subject.id));
  if (!scope.subjects.has(key) || scope.leftOut?.has(key)) out.push('subject must be {kind, id} of something in the facts');
  if (!(AUDIT_SEVERITIES as readonly unknown[]).includes(a.severity)) out.push(`severity must be ${AUDIT_SEVERITIES.join(', ')}`);
  if (!(AUDIT_ACTORS as readonly unknown[]).includes(a.who)) out.push(`who must be ${AUDIT_ACTORS.join(', ')}`);
  line('reason', 300);
  line('next', 300);
  return out;
}

/** The transition table of a finding, for one judgment (`reported`) or one collection (`reported` null). Returns only the records that changed. */
export function auditChanges(stored: readonly AuditFinding[], reported: readonly Row[] | null, scope: AuditScope, now: string): AuditFinding[] {
  const out: AuditFinding[] = [];
  const said = new Map<string, Row>();
  for (const a of reported ?? []) said.set(`audit:${String(a.check)}:${subjectKey(String(obj(a.subject).kind), String(obj(a.subject).id))}`, a);
  const prior = new Map(stored.map((f) => [f.id, f]));
  for (const f of stored) {
    if (f.state === 'resolved') continue;
    const gone = !scope.checks.includes(f.check) ? 'check-removed' : !scope.subjects.has(subjectKey(f.subject.kind, f.subject.id)) ? 'subject-closed' : null;
    if (gone) out.push({ ...f, state: 'resolved', note: gone, at: now });
    else if (reported && !said.has(f.id) && !scope.leftOut?.has(subjectKey(f.subject.kind, f.subject.id))) out.push(f.missed + 1 >= MISSES ? { ...f, state: 'resolved', note: 'not-reported', at: now } : { ...f, missed: f.missed + 1, at: now });
  }
  for (const [id, a] of said) {
    const old = prior.get(id);
    const subject = obj(a.subject) as unknown as AuditFinding['subject'];
    const says = { severity: a.severity as AuditSeverity, who: a.who as AuditActor, reason: String(a.reason).trim(), next: String(a.next).trim() };
    if (!old || old.state === 'resolved') {
      const taskId = scope.subjects.get(subjectKey(String(subject.kind), String(subject.id))) ?? null;
      out.push({ id, check: String(a.check), subject: { kind: subject.kind, id: String(subject.id) }, taskId, ...says, state: 'open', missed: 0, firstSeenAt: now, at: now, note: null });
    } else if (old.missed > 0 || old.severity !== says.severity || old.who !== says.who) {
      // The same thing in other words is no change; a finding that became worse, or has another person to act, is.
      out.push({ ...old, ...says, missed: 0, at: now });
    }
  }
  return out;
}

// ---- the rounds --------------------------------------------------------------------------------------------------------------

export interface AuditQuestion {
  context: Row;
  scope: AuditScope;
  answer(summary: string, findings: Row[], tokens: AuditRound['tokens']): Promise<void>;
  /** The run gave no answer that can be recorded. */
  failed(why: string): void;
}

export interface Audit {
  /** Collects the facts (no model) and closes what is gone. Throws when something cannot be read; then nothing is stored. */
  collect(): Promise<{ closed: number }>;
  /** The key of the judgment that is due now, or null. Cheap: it is asked in every round. `tries` says how many runs were started for a key. */
  due(tries: (key: string) => number): Promise<string | null>;
  /** Collects the facts again and says what the judgment run of this key reads. */
  question(key: string): Promise<AuditQuestion>;
  /** Asks for a judgment now, whatever changed since the last one. */
  request(): void;
  findings(): Promise<AuditFinding[]>;
  lastRound(): Promise<AuditRound | null>;
  /** The last judgment that failed since the start of the server and after the last good one. */
  lastFailure(): { at: string; why: string } | null;
  instruction(): Promise<AuditInstruction>;
  acknowledge(id: string, by: string): Promise<'ok' | 'unknown-finding' | 'not-open'>;
}

export function createAudit(d: AuditAdapter, now: () => Date, warn: (text: string, error: Error) => void): Audit {
  let current: { facts: AuditFacts; instruction: AuditInstruction } | null = null;
  let requested: string | null = null;
  /** The key a run was started for; a request that comes after that is a new one, because the run may have read the old text. */
  let running: string | null = null;
  let failure: { at: string; why: string } | null = null;
  let doubted = false;
  /** The facts could not be read for a judgment: none is asked for until a collection succeeds, so an outage uses no try and does not repeat every round. */
  let unread = false;
  /** The newest round; undefined until it was read from the store. */
  let last: AuditRound | null | undefined;

  /** Stores the records and tells a new finding on its task. Returns the ones that were stored. */
  async function record(changes: AuditFinding[], told: Set<string>): Promise<AuditFinding[]> {
    const saved: AuditFinding[] = [];
    for (const f of changes) {
      try {
        await d.saveFinding(f);
        saved.push(f);
        if (f.taskId && told.has(f.taskId) && f.state === 'open' && f.firstSeenAt === f.at) {
          await d.addThread({ commandId: `${f.id}:${f.firstSeenAt}`, taskId: f.taskId, by: 'audit', kind: 'system', text: stepText('audit-finding', { note: f.severity, reason: `${f.check}: ${f.reason} -> ${f.next}`, subject: `${f.subject.kind} ${f.subject.id}` }), ref: f as unknown as Row });
        }
      } catch (e) {
        warn(`the audit finding ${f.id} was not recorded in full`, e as Error);
      }
    }
    return saved;
  }

  async function collect(): Promise<{ closed: number }> {
    const instruction = auditInstruction(await d.instruction());
    // An editor may empty or replace the file for a moment while it saves. The checks of the user are given up only when the next look says so too, or their findings would close and come back.
    if (instruction.source === 'built-in' && current?.instruction.source === 'file' && !doubted) {
      doubted = true;
      throw new Error('audit.md holds no check any more; if that is still so at the next look, the built-in checks apply');
    }
    doubted = false;
    const at = now();
    const facts = auditFacts(await d.load(), at.toISOString());
    const closed = await record(auditChanges(await d.findings(), null, { checks: instruction.checks, subjects: facts.subjects }, at.toISOString()), facts.told);
    current = { facts, instruction };
    unread = false;
    return { closed: closed.length };
  }

  return {
    collect,
    async due(tries) {
      if (unread) return null;
      const nowMs = now().getTime();
      if (requested !== null && tries(requested) >= TRIES) requested = null;
      if (requested === null) {
        if (!current) return null;
        if (last === undefined) last = await d.lastRound();
        if (last && nowMs - Date.parse(last.at) < AUDIT_JUDGE_EVERY_MS) return null;
        if (last && last.key === roundKey(current)) return null;
      }
      const key = requested ?? `audit:${Math.floor(nowMs / AUDIT_JUDGE_EVERY_MS)}`;
      return tries(key) >= TRIES ? null : key;
    },
    async question(key) {
      running = key;
      // The facts of the last collection are up to half an hour old; a judgment reads new ones.
      let open: AuditFinding[];
      try {
        await collect();
        open = (await d.findings()).filter((f) => f.state !== 'resolved');
        if (last === undefined) last = await d.lastRound();
      } catch (e) {
        unread = true;
        failure = { at: now().toISOString(), why: `the facts could not be read: ${(e as Error).message}` };
        throw e;
      }
      const { facts, instruction } = current!;
      const brief = auditBrief(facts, open, last?.leftOut ?? []);
      const scope: AuditScope = { checks: instruction.checks, subjects: facts.subjects, leftOut: new Set(brief.leftOut) };
      return {
        scope,
        context: { checks: instruction.checks, instruction: instruction.text, openFindings: brief.openFindings, facts: brief.facts, ...(brief.leftOut.length > 0 ? { leftOut: kindsOf(brief.leftOut) } : {}) },
        async answer(summary, reported, tokens) {
          const at = now().toISOString();
          const changes = auditChanges(await d.findings(), reported, scope, at);
          const saved = await record(changes, facts.told);
          // A record that could not be stored is no finding yet: without its key the round counts as one before a change, so the next span judges again. So does one that did not read everything.
          const round: AuditRound = { at, source: instruction.source, key: saved.length === changes.length && brief.leftOut.length === 0 ? roundKey({ facts, instruction }) : '', summary, reported: reported.length, opened: saved.filter((f) => f.state === 'open' && f.firstSeenAt === f.at).length, resolved: saved.filter((f) => f.state === 'resolved').length, leftOut: brief.leftOut, tokens };
          last = round;
          await d.saveRound(round);
          failure = null;
          running = null;
          if (requested === key) requested = null;
        },
        failed: (why) => void (failure = { at: now().toISOString(), why }),
      };
    },
    // A request that no run was started for is the same request, so asking again starts no further run.
    request: () => void (requested = requested !== null && requested !== running ? requested : `audit:asked:${now().toISOString()}`),
    findings: () => d.findings(),
    // A round stored before there was a cap has no `leftOut`.
    lastRound: async () => {
      const r = await d.lastRound();
      return r && { ...r, leftOut: r.leftOut ?? [] };
    },
    lastFailure: () => failure,
    instruction: async () => auditInstruction(await d.instruction()),
    async acknowledge(id, by) {
      const f = (await d.findings()).find((x) => x.id === id);
      if (!f) return 'unknown-finding';
      if (f.state !== 'open') return 'not-open';
      await d.saveFinding({ ...f, state: 'acknowledged', note: by, at: now().toISOString() });
      return 'ok';
    },
  };
}

const roundKey = (c: { facts: AuditFacts; instruction: AuditInstruction }): string => stampOf([c.instruction.text, c.facts.stamp]);
