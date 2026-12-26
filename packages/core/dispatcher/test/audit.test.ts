import { describe, expect, it } from 'vitest';
import { AUDIT_FACTS_BYTES, AUDIT_JUDGE_EVERY_MS, auditBrief, auditChanges, auditFacts, auditInstruction, auditSchedule, createAudit, findingProblems, validateSiteActions } from '@kimbiseo/dispatcher';
import type { AuditAdapter, AuditFinding, AuditRound, AuditRows } from '@kimbiseo/dispatcher';

const T0 = Date.parse('2030-01-10T00:00:00.000Z');
const H = 3_600_000;
const ago = (hours: number): string => new Date(T0 - hours * H).toISOString();
const empty: AuditRows = { tasks: [], projects: [], milestones: [], waits: [], asks: [], withCoordinator: [], thread: [], artifacts: [], runs: [], leases: [] };
const task = (over: Record<string, unknown> = {}) => ({ id: 7, state: 'running', title: 'Fix the sync', body: {}, project: 'p', milestone: null, updatedAt: ago(30), ...over });
const now = new Date(T0).toISOString();
type Facts = { tasks: Array<Record<string, unknown>>; projects: Array<Record<string, unknown>>; runs: Array<Record<string, unknown>>; grants: Array<Record<string, unknown>>; questions: Array<Record<string, unknown>>; finishedLast3Days: Array<Record<string, unknown>> };
const factsOf = (rows: Partial<AuditRows>, at = now) => {
  const f = auditFacts({ ...empty, ...rows }, at);
  return { ...f, context: f.context as unknown as Facts };
};

describe('the instruction of the audit (2168)', () => {
  it('takes the checks from the headings of the file of the user, and the built-in text while there is none', () => {
    const own = auditInstruction('\uFEFFGeneral words\r\n\r\n## Überfällig  \r\ntext\r\n### not a check\r\n```\r\n## in a code block\r\n```\r\n## Second ##\r\n');
    expect(own).toMatchObject({ source: 'file', checks: ['Überfällig', 'Second'] });
    for (const file of [null, '', 'words without a heading']) {
      const built = auditInstruction(file);
      expect(built.source).toBe('built-in');
      expect(built.checks).toContain('Task stands still');
    }
  });
});

describe('the facts of the audit', () => {
  it('holds the tasks at work with their last entry, wait and questions; the backlog is only counted and the entries and the task of the audit are left out', () => {
    const f = factsOf({
      tasks: [task(), task({ id: 8, state: 'backlog' }), task({ id: 9, state: 'waiting' }), task({ id: 10, state: 'done', updatedAt: ago(5) }), task({ id: 11, state: 'done', updatedAt: ago(100) }), task({ id: 12, state: 'ready', body: { kind: 'audit' } })],
      projects: [{ id: 'p', title: 'P', status: 'active' }, { id: 'old', title: 'O', status: 'retired' }],
      milestones: [{ id: 'p/M1', projectId: 'p', order: 1, status: 'done' }, { id: 'p/M2', projectId: 'p', order: 2, status: 'pending', goal: { title: 'Next' } }, { id: 'p/M3', projectId: 'p', order: 3, status: 'pending' }],
      thread: [{ seq: 1, taskId: 7, by: 'coordinator:x', at: ago(29), text: 'on it' }, { seq: 2, taskId: 7, by: 'audit', at: ago(1), text: 'noise' }],
      waits: [{ taskId: 9, label: 'the build', until: ago(0.4), resolvedAt: null }],
      asks: [{ id: 'q1', taskId: 7, status: 'open', kind: 'direction', createdAt: ago(40), question: 'A or B?' }, { id: 'q2', taskId: null, status: 'open', kind: 'spec_gap', createdAt: ago(2), question: 'C?' }],
      withCoordinator: ['q2'],
      artifacts: [{ taskId: 10, kind: 'result' }],
    });
    expect(f.context.tasks.map((t) => t.id)).toEqual(['7', '9']);
    expect(f.context.tasks[0]).toMatchObject({ hoursSinceChange: 30, openQuestions: 1, lastEntry: { by: 'coordinator', hoursAgo: 29, text: 'on it' } });
    expect(f.context.tasks[1]).toMatchObject({ waitsFor: 'the build', waitEndsInHours: -1 }); // passed, so never 0
    expect(f.context.finishedLast3Days).toEqual([expect.objectContaining({ id: '10', hasResult: true, hasReport: false })]);
    expect(f.context.projects).toEqual([expect.objectContaining({ id: 'p', tasksAtWork: 3, tasksInBacklog: 1, milestonesPending: 2, milestonesNow: [expect.objectContaining({ id: 'p/M2', title: 'Next', openTasks: 0 })] })]);
    expect(f.context.questions.map((q) => q.askedOf)).toEqual(['owner', 'coordinator']);
    expect(f.subjects.get('question:q1')).toBe('7');
    expect(f.subjects.has('task:8')).toBe(false);
    expect(f.subjects.has('milestone:p/M3')).toBe(false);
  });

  it('a live run is in the facts by its stored `status`, with the hours since its last sign of life; an ended run is not', () => {
    const run = (over: object) => ({ id: 'r1', taskId: 7, kind: 'worker', status: 'running', startedAt: ago(9), reservedAt: ago(9), heartbeatAt: ago(5), ...over });
    const f = factsOf({ tasks: [task({})], runs: [run({}), run({ id: 'r2', status: 'ended', outcome: 'result', endedAt: ago(1) })] });
    expect(f.context.runs).toEqual([expect.objectContaining({ task: '7', status: 'running', hoursSinceStart: 9, hoursSinceSign: 5 })]);
  });

  it('the hours a grant is past its plan count from its start', () => {
    const f = factsOf({ leases: [{ id: 'l', state: 'granted', resourceId: 'pc', holder: 'h', grantedAt: ago(10), startedAt: ago(8), etaMin: 120, heartbeatAt: ago(0) }] });
    expect(f.context.grants[0]).toMatchObject({ heldForHours: 10, hoursPastPlan: 6, hoursSinceSign: 0 });
  });

  it('the stamp stays while only a little time passes, and changes with a step of age or with a fact', () => {
    const at = (h: number, over = {}) => factsOf({ tasks: [task({ updatedAt: ago(7), ...over })] }, new Date(T0 + h * H).toISOString()).stamp;
    expect(at(1)).toBe(at(0));
    expect(at(20)).not.toBe(at(0)); // more than a day old now
    expect(at(0, { state: 'held' })).not.toBe(at(0));
    const waits = (h: number) => factsOf({ tasks: [task({ state: 'waiting', updatedAt: ago(100) })], waits: [{ taskId: 7, label: 'x', until: ago(-1), resolvedAt: null }] }, new Date(T0 + h * H).toISOString()).stamp;
    expect(waits(0.5)).toBe(waits(0));
    expect(waits(1.5)).not.toBe(waits(0)); // the wait has passed
  });
});

const finding = (over: Record<string, unknown> = {}) => ({ op: 'finding', check: 'Still', subject: { kind: 'task', id: '7' }, severity: 'warning', who: 'coordinator', reason: 'no change for 30 hours', next: 'assign it', ...over });
const scope = { checks: ['Still', 'Other'], subjects: new Map<string, string | null>([['task:7', '7'], ['project:p', null]]) };

describe('the answer of an audit run', () => {
  it('is refused for a check that is not in the instruction, a subject that is not in the facts and a field outside its values', () => {
    const base = { projects: [], openTaskIds: [], entryIds: [], audit: scope };
    expect(validateSiteActions('audit', [finding()], base)).toEqual([]);
    expect(validateSiteActions('audit', [finding(), finding()], base).join()).toContain('already names this subject');
    expect(validateSiteActions('audit', [{ op: 'close', taskId: '7', evidence: 'x' }], base).join()).toContain('op not allowed at site audit');
    expect(findingProblems(finding({ check: 'Invented' }), scope).join()).toContain('check must be');
    expect(findingProblems(finding({ subject: { kind: 'task', id: '99' } }), scope).join()).toContain('subject must be');
    expect(findingProblems(finding({ severity: 'high', who: 'me', reason: 'a\nb', next: '' }), scope)).toHaveLength(4);
  });
});

describe('the states of a finding', () => {
  const step = (stored: AuditFinding[], reported: Array<Record<string, unknown>> | null, at: string, s = scope) => {
    const changed = auditChanges(stored, reported, s, at);
    return { changed, stored: [...new Map([...stored, ...changed].map((f) => [f.id, f])).values()] };
  };
  it('new, the same again, worse, missed once and back, missed twice, back again', () => {
    let r = step([], [finding()], 't1');
    expect(r.changed).toEqual([expect.objectContaining({ id: 'audit:Still:task:7', taskId: '7', state: 'open', firstSeenAt: 't1', missed: 0 })]);
    r = step(r.stored, [finding({ reason: 'the same in other words' })], 't2');
    expect(r.changed).toEqual([]);
    r = step(r.stored, [finding({ severity: 'critical' })], 't3');
    expect(r.changed).toEqual([expect.objectContaining({ severity: 'critical', firstSeenAt: 't1', at: 't3' })]);
    r = step(r.stored, [], 't4');
    expect(r.changed).toEqual([expect.objectContaining({ state: 'open', missed: 1 })]);
    r = step(r.stored, [finding({ severity: 'critical' })], 't5');
    expect(r.changed).toEqual([expect.objectContaining({ state: 'open', missed: 0 })]);
    r = step(r.stored, [], 't6');
    r = step(r.stored, [], 't7');
    expect(r.changed).toEqual([expect.objectContaining({ state: 'resolved', note: 'not-reported' })]);
    expect(step(r.stored, [], 't8').changed).toEqual([]);
    expect(step(r.stored, [finding()], 't9').changed).toEqual([expect.objectContaining({ state: 'open', firstSeenAt: 't9' })]);
  });
  it('a collection closes what is gone and counts no miss', () => {
    const { stored } = step([], [finding(), finding({ check: 'Other', subject: { kind: 'project', id: 'p' } })], 't1');
    expect(step(stored, null, 't2').changed).toEqual([]);
    expect(step(stored, null, 't2', { ...scope, checks: ['Other'] }).changed).toEqual([expect.objectContaining({ check: 'Still', state: 'resolved', note: 'check-removed' })]);
    expect(step(stored, null, 't2', { ...scope, subjects: new Map([['task:7', '7']]) }).changed).toEqual([expect.objectContaining({ check: 'Other', state: 'resolved', note: 'subject-closed' })]);
  });
  it('an acknowledged finding stays acknowledged while it is reported', () => {
    const { stored } = step([], [finding()], 't1');
    const known = stored.map((f) => ({ ...f, state: 'acknowledged' as const }));
    expect(step(known, [finding()], 't2').changed).toEqual([]);
    expect(step(known, [finding({ severity: 'critical' })], 't2').changed[0]).toMatchObject({ state: 'acknowledged', severity: 'critical' });
  });
});

describe('the rounds of the audit', () => {
  function world() {
    const w = { nowMs: T0, rows: { ...empty, tasks: [task()] } as AuditRows, file: '## Still\nx\n' as string | null, loads: 0, broken: false, saveBroken: false, saved: [] as AuditFinding[], rounds: [] as AuditRound[], told: [] as string[], warned: 0 };
    const adapter: AuditAdapter = {
      load: async () => { w.loads++; if (w.broken) throw new Error('no read'); return w.rows; },
      instruction: async () => w.file,
      findings: async () => [...new Map(w.saved.map((f) => [f.id, f])).values()],
      lastRound: async () => w.rounds.at(-1) ?? null,
      saveFinding: async (f) => { if (w.saveBroken) throw new Error('no write'); w.saved.push(JSON.parse(JSON.stringify(f)) as AuditFinding); },
      saveRound: async (r) => void w.rounds.push(r),
      addThread: async (req) => void w.told.push(req.text),
    };
    const audit = createAudit(adapter, () => new Date(w.nowMs), () => void w.warned++);
    const judge = async (reported: Array<Record<string, unknown>>) => {
      const key = await audit.due(() => 0);
      if (key === null) return null;
      const q = await audit.question(key);
      await q.answer('one line', reported, { input: 1, cachedInput: 0, output: 1 });
      return q;
    };
    return { w, audit, judge };
  }

  it('collects every 30 minutes without a model', () => expect(auditSchedule).toMatchObject({ key: 'system/audit', everyMs: 1_800_000, missedPolicy: 'skip' }));

  it('judges after the first collection, then 6 hours later at the earliest and only after a change', async () => {
    const { w, audit, judge } = world();
    expect(await audit.due(() => 0)).toBeNull(); // nothing collected yet
    await audit.collect();
    const q = await judge([finding()]);
    expect(q!.context).toMatchObject({ checks: ['Still'], instruction: '## Still\nx', openFindings: [] });
    expect(w.told).toEqual(['[audit:warning] Still: no change for 30 hours -> assign it (task 7)']);
    w.rows = { ...w.rows, tasks: [task({ state: 'waiting' })] };
    w.nowMs += AUDIT_JUDGE_EVERY_MS - 1;
    await audit.collect();
    expect(await audit.due(() => 0)).toBeNull(); // changed, but too soon
    w.nowMs += 1;
    expect(await judge([finding()])).not.toBeNull();
    expect(w.told).toHaveLength(1); // told once
    w.nowMs += AUDIT_JUDGE_EVERY_MS;
    await audit.collect();
    expect(await audit.due(() => 0)).toBeNull(); // nothing changed
    w.file = '## Still\nx\n## Mine\nmy own check\n';
    await audit.collect();
    expect((await judge([]))!.scope.checks).toEqual(['Still', 'Mine']); // a new check is a change, and no code was touched
    expect(w.rounds.map((r) => [r.reported, r.opened, r.resolved])).toEqual([[1, 1, 0], [1, 0, 0], [0, 0, 0]]);
  });

  it('a removed check closes its findings at the next collection', async () => {
    const { w, audit, judge } = world();
    await audit.collect();
    await judge([finding()]);
    w.file = '## Other\nx\n';
    expect(await audit.collect()).toEqual({ closed: 1 });
    expect((await audit.findings())[0]).toMatchObject({ state: 'resolved', note: 'check-removed' });
  });

  it('a file that is empty for one look closes nothing; at the second look the built-in checks apply', async () => {
    const { w, audit, judge } = world();
    await audit.collect();
    await judge([finding()]);
    w.file = '';
    await expect(audit.collect()).rejects.toThrow('no check any more');
    w.file = '## Still\nx\n';
    expect(await audit.collect()).toEqual({ closed: 0 });
    w.file = null;
    await expect(audit.collect()).rejects.toThrow('no check any more');
    expect(await audit.collect()).toEqual({ closed: 1 });
  });

  it('a round that cannot be read stores nothing and closes nothing', async () => {
    const { w, audit, judge } = world();
    await audit.collect();
    await judge([finding()]);
    w.broken = true;
    await expect(audit.collect()).rejects.toThrow('no read');
    expect(w.saved).toHaveLength(1);
  });

  it('a finding on a held or finished task is in the list only; nothing is written on the task', async () => {
    const { w, audit, judge } = world();
    w.rows = { ...w.rows, tasks: [task({ id: 7, state: 'held' }), task({ id: 8, state: 'done' }), task({ id: 9, state: 'waiting' })] };
    await audit.collect();
    await judge(['7', '8', '9'].map((id) => ({ ...finding(), subject: { kind: 'task', id } })));
    expect(w.saved.map((f) => [f.taskId, f.state])).toEqual([['7', 'open'], ['8', 'open'], ['9', 'open']]);
    expect(w.told).toEqual([expect.stringContaining('task 9')]);
  });

  it('facts that cannot be read for a judgment are said, and nothing is asked until a collection succeeds', async () => {
    const { w, audit, judge } = world();
    await audit.collect();
    const key = (await audit.due(() => 0))!;
    w.broken = true;
    await expect(audit.question(key)).rejects.toThrow('no read');
    expect(audit.lastFailure()?.why).toContain('no read');
    expect(await audit.due(() => 0)).toBeNull();
    w.broken = false;
    await audit.collect();
    expect(await judge([])).not.toBeNull();
    expect(audit.lastFailure()).toBeNull();
  });

  it('a finding that could not be stored is not told, and the next judgment makes it again', async () => {
    const { w, audit, judge } = world();
    await audit.collect();
    w.saveBroken = true;
    await judge([finding()]);
    expect([w.saved.length, w.told.length, w.warned]).toEqual([0, 0, 1]);
    w.saveBroken = false;
    w.nowMs += AUDIT_JUDGE_EVERY_MS; // nothing changed, and nobody asked
    expect(await judge([finding()])).not.toBeNull();
    expect([w.saved.length, w.told.length]).toEqual([1, 1]);
  });

  it('what does not fit is left out by whole rows, said, not counted as missed, refused in the answer, and read first in the next judgment', async () => {
    const { w, audit, judge } = world();
    const many = Array.from({ length: 400 }, (_, i) => task({ id: i + 1, title: `Task ${i + 1} ${'x'.repeat(80)}` }));
    w.rows = { ...w.rows, tasks: many.slice(0, 5) };
    await audit.collect();
    await judge(many.slice(0, 5).map((t) => finding({ subject: { kind: 'task', id: String(t.id) } })));
    expect(w.rounds.at(-1)).toMatchObject({ leftOut: [] });
    delete w.rounds.at(-1)!.leftOut; // as a round before the cap was stored
    expect(await audit.lastRound()).toMatchObject({ leftOut: [] });
    w.rows = { ...w.rows, tasks: many };
    const asked: Array<{ left: Set<string>; read: string[] }> = [];
    for (let i = 0; i < 3; i++) {
      w.nowMs += AUDIT_JUDGE_EVERY_MS; // nothing changes after the first of these: what was left out is the reason to judge again
      await audit.collect();
      const q = (await audit.question((await audit.due(() => 0))!));
      const ctx = q.context as unknown as { facts: Facts; openFindings: Array<{ subject: { id: string } }>; leftOut: Record<string, number> };
      const read = ctx.facts.tasks.map((t) => String(t.id));
      const left = q.scope.leftOut as Set<string>;
      expect(Buffer.byteLength(JSON.stringify([ctx.facts.tasks, ctx.openFindings]))).toBeLessThan(AUDIT_FACTS_BYTES + 1000);
      expect(ctx.leftOut).toEqual({ task: 400 - read.length });
      expect(ctx.openFindings.every((f) => read.includes(f.subject.id))).toBe(true);
      expect(findingProblems(finding({ subject: { kind: 'task', id: [...left][0]!.slice(5) } }), q.scope).join()).toContain('subject must be');
      const before = await audit.findings();
      await q.answer('nothing', [], null);
      for (const f of await audit.findings()) {
        const old = before.find((x) => x.id === f.id)!;
        if (left.has(`task:${f.subject.id}`)) expect(f).toEqual(old);
        else if (old.state === 'open') expect(f.missed + (f.state === 'resolved' ? 1 : 0)).toBe(old.missed + 1);
      }
      expect(w.rounds.at(-1)!.leftOut).toEqual([...left]);
      asked.push({ left, read });
    }
    expect([...asked[0]!.left].filter((k) => !asked[1]!.read.includes(k.slice(5)) && !asked[2]!.read.includes(k.slice(5)))).toEqual([]);
  });

  it('grants and questions are read before tasks, and a project is left out together with its milestones and their findings', () => {
    const f = factsOf({ tasks: [task()], projects: [{ id: 'p', title: 'P', status: 'active' }], milestones: [{ id: 'p/M1', projectId: 'p', order: 1, status: 'active' }], leases: [{ id: 'l', state: 'granted', resourceId: 'pc', holder: 'h', grantedAt: ago(1) }] });
    const open = [{ check: 'Still', subject: { kind: 'milestone', id: 'p/M1' }, severity: 'info', reason: 'x' }] as unknown as AuditFinding[];
    const one = Buffer.byteLength(JSON.stringify([f.context.grants[0], []]));
    expect(auditBrief(f as never, open, [], one)).toMatchObject({ facts: { grants: [{ id: 'l' }], projects: [], tasks: [] }, openFindings: [], leftOut: ['project:p', 'milestone:p/M1', 'task:7'] });
    expect(auditBrief(f as never, open, ['task:7'], 10_000)).toMatchObject({ openFindings: [{ subject: { id: 'p/M1' } }], leftOut: [] });
  });

  it('every row has its turn, also when the facts are many times the cap', () => {
    const f = factsOf({ tasks: Array.from({ length: 30 }, (_, i) => task({ id: i + 1 })) });
    const max = 5 * Buffer.byteLength(JSON.stringify([f.context.tasks[29], []])) + 5;
    const seen = new Set<string>();
    let before: string[] = [];
    for (let i = 0; i < 6; i++) {
      const b = auditBrief(f as never, [], before, max);
      for (const t of b.facts.tasks as Array<{ id: string }>) seen.add(t.id);
      before = b.leftOut;
    }
    expect(seen.size).toBe(30);
  });

  it('a request is judged at once, one time; two runs that failed end the tries of a span or a request', async () => {
    const { w, audit, judge } = world();
    await audit.collect();
    expect(await audit.due(() => 2)).toBeNull();
    await judge([]);
    audit.request();
    expect(await judge([])).not.toBeNull();
    expect(await audit.due(() => 0)).toBeNull();
    audit.request();
    const first = await audit.due(() => 0);
    w.nowMs += 1000;
    audit.request();
    expect(await audit.due(() => 0)).toBe(first); // asked twice is one request
    await audit.question(first!);
    audit.request();
    const second = await audit.due(() => 0);
    expect(second).not.toBe(first); // the run may have read the old text
    expect(await audit.due(() => 2)).toBeNull();
    expect(await audit.due(() => 0)).toBeNull(); // the request is given up
    expect(w.rounds).toHaveLength(2);
  });

  it('acknowledges an open finding only', async () => {
    const { audit, judge } = world();
    await audit.collect();
    await judge([finding()]);
    expect(await audit.acknowledge('audit:Still:task:7', 'coordinator:x')).toBe('ok');
    expect(await audit.acknowledge('audit:Still:task:7', 'coordinator:x')).toBe('not-open');
    expect(await audit.acknowledge('nope', 'coordinator:x')).toBe('unknown-finding');
    expect((await audit.findings())[0]).toMatchObject({ state: 'acknowledged', note: 'coordinator:x' });
  });
});
