import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REPORT_LOGIC_SCRIPT } from '../src/web/report-logic.js';

// The report page model alone: the five sections, the KPI strip and the status line from a report document (#1969, task 1965).

const ctx: Record<string, any> = {};
runInNewContext(REPORT_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const R = ctx.KimReport;
const L = (rows: unknown[], total = rows.length) => ({ total, rows });
const task = (id: string, title: string, state: string, priority: number, extra: object = {}) => ({ id, title, state, priority, ...extra });
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

function doc(over: object = {}) {
  return {
    schema: 'kim.report.progress/1', at: '2026-12-12T10:00:00.000Z', partial: false, warnings: [],
    projects: L([
      { id: 'P-1', title: 'One', running: L([task('7', 'Run me', 'running', 5)]), candidates: L([task('3', 'Low', 'ready', 1), task('4', 'High', 'ready', 9)]),
        blocked: L([task('8', 'Ask', 'waiting', 1, { why: 'owner', askId: 'a', askKind: 'decision' }), task('9', 'Timer', 'waiting', 1, { why: 'wait', label: 'a build', until: '2026-12-12T12:00:00.000Z' })]), recent: L([]) },
      { id: 'P-2', title: 'Two', running: L([task('7', 'Run me', 'running', 5)]), candidates: L([task('5', 'Mid', 'ready', 5), task('6', 'Idea', 'backlog', 50)], 3),
        blocked: L([task('10', 'Stopped', 'held', 1, { why: 'held', heldFrom: 'ready', holdUntil: null })]), recent: L([]) },
    ]),
    owner: { submit: L([{ ref: 'CL 73620', description: 'streaming fix', taskId: '8', title: 'Ask', registeredAt: '2026-12-12T09:00:00.000Z' }]), decide: L([{ askId: 'a', taskId: '8', title: 'Ask', kind: 'decision', question: 'Which way?', options: [], createdAt: '2026-12-12T08:00:00.000Z' }]), act: L([]), review: L([]) },
    machines: [],
    ...over,
  };
}

describe('the report page model', () => {
  it('counts a cut list as a lower bound, and keeps a ready task that waits on the owner out of the next-to-run list', () => {
    const d = doc({ projects: L([{ id: 'P-1', title: 'One', running: L([]), candidates: L([task('8', 'Ask', 'ready', 9), task('4', 'High', 'ready', 5)]),
      blocked: L([task('8', 'Ask', 'ready', 9, { why: 'owner', askId: 'a', askKind: 'decision' }), task('9', 'Timer', 'waiting', 1, { why: 'wait', label: 'x', until: '2026-12-12T12:00:00.000Z' })], 5), recent: L([]) }], 3) });
    const m = plain(R.model(d));
    const by = Object.fromEntries(m.sections.map((s: any) => [s.key, s]));
    expect(by.next.rows.map((r: any) => r.id)).toEqual(['4']);
    expect([by.blocked.total, by.blocked.cut, by.waiting.total, by.waiting.cut, by.now.cut]).toEqual([1, true, 1, true, true]);
    expect(m.kpis.find((k: any) => k.key === 'blocked')).toMatchObject({ n: 1, more: true, tone: 'bad' });
    expect(m.status.find((p: any) => p.msg.en === '{n} blocked').msg.vals.n).toBe('1+');
    const partOwner = plain(R.model(doc({ owner: { decide: L([]) } })));
    expect(partOwner.sections[2]).toMatchObject({ read: true, cut: true, total: 0 });
    expect(partOwner.status[0].msg.en).toBe('your to-do could not be read');
  });

  it('derives the five sections from a progress/1 document: running without repeats, next in dispatch order, owner groups, blocked, waiting and held', () => {
    const m = R.model(doc());
    expect(m.known).toBe(true);
    expect(m.sections.map((s: any) => s.key)).toEqual(['now', 'next', 'owner', 'blocked', 'waiting']);
    const [now, next, owner, blocked, waiting] = plain(m.sections);
    expect(now.rows.map((r: any) => [r.id, r.state, r.who.kind])).toEqual([['7', 'running', 'kim']]);
    expect(next.rows.map((r: any) => r.id)).toEqual(['4', '5', '3']);
    expect(next.rows[0].side).toEqual({ en: '#{n} in line', vals: { n: 1 } });
    expect(next.cut).toBe(true); // P-2 has 3 candidates and lists 2, so more may be ready
    expect(next.total).toBe(3); // only ready tasks are started by the dispatcher: the backlog candidate is not next
    expect(owner.groups.map((g: any) => [g.key, g.total])).toEqual([['submit', 1], ['decide', 1], ['act', 0], ['review', 0]]);
    expect(owner.total).toBe(2);
    expect(owner.groups[0].rows[0]).toMatchObject({ title: 'CL 73620 streaming fix', cl: 'CL 73620', href: '#/item/8' });
    expect(blocked.rows.map((r: any) => [r.id, r.lines[0].en])).toEqual([['8', 'Waits for the owner: {k}']]);
    expect(waiting.rows.map((r: any) => [r.id, r.state, r.side])).toEqual([['9', 'waiting', { at: '2026-12-12T12:00:00.000Z' }], ['10', 'held', null]]);
  });

  it('gives the KPI strip and the status line from the sections, with a tone only where a number asks for attention', () => {
    const m = plain(R.model(doc()));
    expect(m.kpis.map((k: any) => [k.key, k.n, k.tone])).toEqual([['now', 1, null], ['next', 3, null], ['owner', 2, 'accent'], ['blocked', 1, 'bad'], ['waiting', 2, 'warn']]);
    expect(m.status.map((p: any) => [p.msg.en, p.msg.vals.n ?? null, !!p.strong])).toEqual([
      ['{n} for you', 2, true], ['{n} running', 1, false], ['{n} next in line', '3+', false], ['{n} blocked', 1, true], ['{n} waiting or held', 2, false],
    ]);
    const idle = plain(R.model(doc({ projects: L([{ id: 'P-1', title: 'One', running: L([]), candidates: L([task('4', 'High', 'ready', 9)]), blocked: L([]), recent: L([]) }]), owner: { submit: L([]), decide: L([]), act: L([]), review: L([]) } })));
    // nothing runs while something is ready: that is the part to read
    expect(idle.status.map((p: any) => [p.msg.en, !!p.strong])).toEqual([['Nothing for you', false], ['nothing running', true], ['{n} next in line', false]]);
  });

  it('takes a stored assignee when the document has one (assigneeOf), and groups the owner tasks by state when the document lists them (ownerTasks)', () => {
    expect(plain(R.assigneeOf({ assignee: { kind: 'session', name: 'kim-dual' } }, { kind: 'kim' }))).toEqual({ kind: 'session', name: 'kim-dual' });
    expect(plain(R.assigneeOf({}, { kind: 'kim', name: 'KimBiseo' }))).toEqual({ kind: 'kim', name: 'KimBiseo' });
    expect(R.assigneeOf({ assignee: 'x' }, null)).toBeNull();
    const d = doc({ owner: { submit: L([]), tasks: L([task('1', 'Look', 'review', 5), task('2', 'Decide', 'waiting', 9), task('3', 'Later', 'backlog', 1), task('4', 'Look too', 'review', 7)], 6) } });
    const ot = plain(R.ownerTasks(d));
    expect(ot.groups.map((g: any) => [g.key, g.total, g.rows.map((r: any) => r.id)])).toEqual([['submit', 0, []], ['state:review', 2, ['4', '1']], ['state:waiting', 1, ['2']], ['state:backlog', 1, ['3']]]);
    expect([ot.total, ot.read]).toEqual([6, false]);
    const m = plain(R.model(d));
    expect(m.sections[2]).toMatchObject({ total: 6, cut: true });
    expect(m.sections[2].groups[1].rows[0].who).toEqual({ kind: 'owner', name: 'Owner' });
  });

  it('marks what could not be read instead of showing it as empty, and refuses a schema it does not know', () => {
    const m = plain(R.model(doc({ projects: undefined, owner: {} })));
    expect(m.sections.map((s: any) => s.read)).toEqual([false, false, false, false, false]);
    // an unread section is never shown as zero: the KPI has no number and the status line says it could not be read
    expect(m.kpis.map((k: any) => k.n)).toEqual([null, null, null, null, null]);
    expect(m.status.map((p: any) => p.msg.en)).toEqual(['your to-do could not be read', 'what runs could not be read']);
    expect(plain(R.model({ schema: 'kim.report.progress/9', at: 'x', warnings: [] }))).toMatchObject({ known: false, schema: 'kim.report.progress/9', sections: [] });
  });
});

describe('the report page model from progress/2', () => {
  const doc2 = (over: object = {}) => ({
    schema: 'kim.report.progress/2', at: '2026-12-12T11:00:00.000Z', partial: true, warnings: ['dispatcher.queue: not offered'],
    now: { runs: L([{ runId: 'r1', taskId: '1965', title: 'UX', kind: 'external', worker: { kind: 'session', id: 'declared:bb0c429e-4a56' }, machine: null, since: '2026-12-12T10:59:27.719Z', overdue: true },
      { runId: 'r2', taskId: '12', title: 'Build', kind: 'work', worker: { kind: 'kimbiseo', id: 'kim' }, machine: 'PC-2', since: '2026-12-12T10:00:00.000Z', overdue: false }]), empty: null },
    next: {
      queue: L([{ taskId: '3', title: 'First', priority: 9, project: 'P-1', executor: 'kim', status: 'next', reason: null, detail: null, since: null, notBefore: null },
        { taskId: '4', title: 'Skipped', priority: 5, project: null, executor: 'kim', status: 'skipped', reason: 'machine-full', detail: 'PC-2 is full', since: null, notBefore: null },
        { taskId: '5', title: 'Second', priority: 1, project: null, executor: 'kim', status: 'next', reason: null, detail: null, since: null, notBefore: null }], 4),
      wakes: L([{ taskId: '189', title: 'Night build', state: 'held', wakeAt: '2026-12-12T18:00:00.000Z', everySec: null, note: 'run it', effect: 'resume', external: false }]),
      waits: L([{ taskId: '9', title: 'Timer', kind: 'build', label: 'a build', until: '2026-12-12T12:00:00.000Z', onExpire: 'judgment', escalateAfter: null }]),
    },
    owner: { submit: L([{ change: 'CL 73620', description: 'streaming fix', files: 2, link: 'https://swarm/73620', registered: '2026-12-12T09:00:00.000Z', taskId: '8', workspace: 'ws' }]),
      review: L([{ askId: 'a1', taskId: '1966', title: 'Check it', summary: null, since: '2026-12-12T11:01:38.489Z', options: ['approve', 'changes'] }]), decide: L([]), act: L([]) },
    blocked: L([{ taskId: '30', title: 'Stuck', kind: 'judgment-wait', reason: 'two runs failed', since: '2026-12-12T08:00:00.000Z', next: { code: 'judgment-at', at: '2026-12-12T13:00:00.000Z' } }]),
    held: { total: 4, groups: [{ heldBy: 'import', count: 2 }, { heldBy: 'owner', count: 1 }, { heldBy: 'coordinator', count: 1 }],
      rows: L([{ taskId: '1851', title: 'Precompile', priority: 300, heldBy: 'coordinator', by: 'coordinator:1324', reason: 'user', heldAt: '2026-12-12T09:35:41.707Z' }, { taskId: '23', title: 'Split cheats', priority: 500, heldBy: 'owner', by: 'user', reason: 'waits for the new map', heldAt: '2026-12-11T01:52:10.050Z' }]) },
    machines: [],
    ...over,
  });

  it('maps the five answers: who runs what, the queue in order with the wakes, the owner groups, why a task is blocked, and who holds what', () => {
    const m = plain(R.model(doc2()));
    expect(m.known).toBe(true);
    const by: Record<string, any> = {}; m.sections.forEach((s: any) => { by[s.key] = s; });
    expect(by.now.rows.map((r: any) => [r.id, r.who])).toEqual([['1965', { kind: 'session', name: 'bb0c429e' }], ['12', { kind: 'kim', name: 'KimBiseo' }]]);
    expect(by.now.rows[0].lines.map((l: any) => l.en)).toEqual(['Past its due time']);
    expect(by.next.groups.map((g: any) => [g.key, g.total])).toEqual([['queue', 4], ['wakes', 1]]);
    expect(by.next.groups[0].rows.map((r: any) => r.side && r.side.vals.n)).toEqual([1, null, 2]);
    expect(by.next.groups[0].rows[1].lines[0]).toEqual({ en: 'The machine is at its limit of live runs.', vals: {} });
    expect(by.next).toMatchObject({ total: 5, cut: false, timed: true }); // a /2 total is exact; the view says how many more
    expect(by.owner.groups.map((g: any) => [g.key, g.total])).toEqual([['submit', 1], ['review', 1], ['decide', 0], ['act', 0]]);
    expect(by.owner.groups[0].rows[0]).toMatchObject({ cl: 'CL 73620', href: 'https://swarm/73620' });
    expect(by.owner.groups[1].rows[0].lines).toEqual([]);
    expect(by.owner).toMatchObject({ cut: true, partRead: true }); // outside was not sent
    expect(by.blocked.rows[0].lines[1]).toEqual({ en: 'A judgment run decides again at {t}', vals: { t: { at: '2026-12-12T13:00:00.000Z' }, c: 'judgment-at' } });
    expect(by.waiting.groups.map((g: any) => [g.key, g.total])).toEqual([['waits', 1], ['held', 4]]);
    const held = by.waiting.groups[1];
    expect(held.rows.map((r: any) => [r.who.kind, r.lines[0].en])).toEqual([['session', 'Held by hand'], ['owner', '{r}']]);
    expect(held.note).toEqual({ en: '{n} held by the import are counted, not listed', vals: { n: 2 } });
    expect(by.waiting.cut).toBe(false); expect(held).toMatchObject({ total: 4, listed: 2 });
    expect(m.status.map((p: any) => p.msg.en)).toEqual(['{n} for you', '{n} running', '{n} next in line', '{n} blocked', '{n} waiting or held']);
  });

  it('marks an absent answer as not read and an absent list as a lower bound, and says why nothing runs', () => {
    const m = plain(R.model(doc2({ now: { runs: L([]), empty: 'no-live-run' }, blocked: undefined, owner: undefined, next: { wakes: L([]) } })));
    const by: Record<string, any> = {}; m.sections.forEach((s: any) => { by[s.key] = s; });
    expect(by.now).toMatchObject({ read: true, total: 0 });
    expect(by.now.emptyNote).toMatch(/No live run/);
    expect(by.blocked.read).toBe(false);
    expect(by.owner.read).toBe(false);
    expect(by.next).toMatchObject({ read: true, total: 0, cut: true });
    expect(m.kpis.map((k: any) => k.n)).toEqual([0, 0, null, null, 4]);
  });
});

describe('the progress/2 adapter rules', () => {
  const base = { schema: 'kim.report.progress/2', at: '2026-12-12T11:00:00.000Z', partial: false, warnings: [], machines: [] };
  it('shows a task only in its most urgent section (owner, blocked, now, next, waiting) and counts the deduped rows', () => {
    const m = plain(R.model({ ...base,
      now: { runs: L([{ runId: 'r', taskId: '7', title: 'Run', kind: 'work', worker: { kind: 'kimbiseo', id: 'k' }, machine: null, since: null, overdue: false }]), empty: null },
      next: { queue: L([{ taskId: '7', title: 'Run', priority: 1, project: null, executor: 'kim', status: 'skipped', reason: 'task-has-live-run', detail: null, since: null, notBefore: null }, { taskId: '8', title: 'Check', priority: 1, project: null, executor: 'kim', status: 'next', reason: null, detail: null, since: null, notBefore: null }, { taskId: '3', title: 'Go', priority: 1, project: null, executor: 'kim', status: 'next', reason: null, detail: null, since: null, notBefore: null }], 6), wakes: L([{ taskId: '9', title: 'Held', state: 'held', wakeAt: '2026-12-12T18:00:00.000Z', everySec: null, note: null, effect: 'resume', external: false }]), waits: L([]) },
      owner: { submit: L([]), outside: L([]), review: L([{ askId: 'a', taskId: '8', title: 'Check', summary: null, since: null, options: [] }]), decide: L([]), act: L([]) },
      blocked: L([{ taskId: '8', title: 'Check', kind: 'held-by-system', reason: 'x', since: null, next: { code: 'owner-resume', at: null } }, { taskId: '9', title: 'Held', kind: 'held-by-system', reason: 'y', since: null, next: { code: 'owner-resume', at: null } }]),
      held: { total: 1, groups: [{ heldBy: 'system', count: 1 }], rows: L([{ taskId: '9', title: 'Held', priority: 1, heldBy: 'system', by: 'kim', reason: 'y', heldAt: null }]) },
    }));
    const by: Record<string, any> = {}; m.sections.forEach((s: any) => { by[s.key] = s; });
    expect([by.owner.total, by.blocked.total, by.now.total, by.next.total, by.waiting.total]).toEqual([1, 1, 1, 4, 0]);
    expect(by.blocked.rows.map((r: any) => r.id)).toEqual(['9']);
    expect(by.next.groups.map((g: any) => [g.key, g.rows.map((r: any) => r.id), g.total, g.listed])).toEqual([['queue', ['3'], 4, 4], ['wakes', [], 0, 0]]);
    expect(by.next.groups[0].rows[0].side).toEqual({ en: '#{n} in line', vals: { n: 1 } }); // task 8 left for the owner section, so 3 is first
  });

  it('knows every pass-over text the server writes, so each one is translated', () => {
    const src = readFileSync(new URL('../../../packages/core/reports/src/overview.ts', import.meta.url), 'utf8');
    const table = src.slice(src.indexOf('export const PASS_OVER'), src.indexOf('};', src.indexOf('export const PASS_OVER')));
    const server = [...table.matchAll(/'([a-z-]+)': '([^']+)'/g)].map((x) => [x[1], x[2]]);
    expect(server.length).toBeGreaterThan(0);
    for (const [code, text] of server) expect(R.passOverText(code), code).toBe(text);
  });
});

describe('one row per task', () => {
  it('keeps a task once inside a section too: its first group wins and the counts drop the repeat', () => {
    const m = plain(R.model({ schema: 'kim.report.progress/2', at: '2026-12-12T11:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: null },
      next: { queue: L([{ taskId: '9', title: 'Held', priority: 1, project: null, executor: 'kim', status: 'next', reason: null, detail: null, since: null, notBefore: null }]), wakes: L([{ taskId: '9', title: 'Held', state: 'held', wakeAt: '2026-12-12T18:00:00.000Z', everySec: null, note: null, effect: 'resume', external: false }]), waits: L([{ taskId: '5', title: 'W', kind: 'build', label: 'b', until: null, onExpire: 'judgment', escalateAfter: null }]) },
      owner: { submit: L([{ change: 'CL 1', description: '', files: 1, link: null, registered: null, taskId: '8', workspace: '' }]), outside: L([]), review: L([{ askId: 'a', taskId: '8', title: 'Check', summary: null, since: null, options: [] }]), decide: L([]), act: L([]) },
      blocked: L([]),
      held: { total: 1, groups: [{ heldBy: 'owner', count: 1 }], rows: L([{ taskId: '5', title: 'W', priority: 1, heldBy: 'owner', by: 'user', reason: 'user', heldAt: null }]) },
    }));
    const by: Record<string, any> = {}; m.sections.forEach((s: any) => { by[s.key] = s; });
    // a change-list row is about the change list: it stays, and it does not hide the task's own row
    expect(by.owner.groups.map((g: any) => [g.key, g.total])).toEqual([['submit', 1], ['outside', 0], ['review', 1], ['decide', 0], ['act', 0]]);
    expect([by.owner.total, by.next.total, by.waiting.total]).toEqual([2, 1, 1]);
    expect(by.next.groups.map((g: any) => g.rows.length)).toEqual([1, 0]);
    expect(by.waiting.groups.map((g: any) => g.rows.length)).toEqual([1, 0]);
  });
});

describe('the owner section of progress/2', () => {
  it('lists the registered change lists, then every change list that passed the P4 check, and names the state of each ask without its options', () => {
    const cl = (change: string, registered: boolean, taskId: string | null, files: number | null) => ({ change, description: 'd', files, link: null, registered, taskId, workspace: 'ws' });
    const m = plain(R.model({ schema: 'kim.report.progress/2', at: '2026-12-12T11:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([cl('CL 1', true, '8', 2)]), outside: L([cl('CL 2', false, null, 1), cl('CL 3', true, '8', null), cl('CL 4', false, null, 3)]), notReady: L([{ ...cl('CL 5', false, null, 1), notReady: ['description'] }], 9),
        review: L([{ askId: 'a', taskId: '6', title: 'Look', summary: 'built', since: null, options: ['approve', 'changes'] }]),
        decide: L([{ askId: 'b', taskId: '7', title: 'Pick', kind: 'decision', question: 'Which way?', options: ['A', 'B'], since: null }, { askId: 'c', taskId: '11', title: 'Held one', kind: 'decision', question: 'Go?', options: [], since: null, state: 'held' }]), act: L([]) },
    }));
    const o = m.sections.find((x: any) => x.key === 'owner');
    expect(o.groups.map((g: any) => [g.key, g.label.en, g.rows.length])).toEqual([['submit', 'Registered CLs ready to submit', 1], ['outside', 'My CLs that passed the P4 check', 3], ['review', 'Result waiting for review', 1], ['decide', 'Waiting for your answer', 2], ['act', 'Your action', 0], ['notReady', 'CLs not ready', 1]]);
    expect(o.groups[3].rows[1].state).toBe('held'); // the row's own state wins over the list's
    expect(o.total).toBe(7); // a change list that is not ready is listed, not counted
    expect(o.groups[5]).toMatchObject({ total: 9, uncounted: true });
    expect(o.groups[1].rows.map((r: any) => [r.lines.map((l: any) => l.en), r.side && r.side.en])).toEqual([[['Not registered: made outside KimBiseo'], '1 file'], [['#{id}'], null], [['Not registered: made outside KimBiseo'], '{n} files']]);
    expect(o.groups[2].rows[0]).toMatchObject({ state: 'review', lines: [{ en: '{q}', vals: { q: 'built' } }] });
    expect(o.groups[3].rows[0]).toMatchObject({ state: 'waiting', lines: [{ en: '{q}', vals: { q: 'Which way?' } }] });
    expect(JSON.stringify(o)).not.toMatch(/approve|changes|"A"|"B"/);
  });
});

describe('project progress', () => {
  it('takes the running and ready rows as the first tasks when the server sends no top, and keeps an old document readable', () => {
    const pm = plain(R.projectsOf({ projects: L([{ id: 'P-1', title: 'One', milestones: { done: 0, total: 2 }, current: null, running: L([task('7', 'Run me', 'running', 5)]), candidates: L([task('3', 'Low', 'ready', 1)]) }]) }));
    expect(pm.groups).toHaveLength(1);
    expect(pm.groups[0].name).toBe('');
    expect(pm.groups[0].projects[0]).toMatchObject({ id: 'P-1', counts: null, current: null, top: { rows: [{ id: '7', state: 'running' }, { id: '3', state: 'ready' }], total: 2 } });
    expect(R.projectsOf({})).toBeNull();
  });
});

describe('project progress: group order', () => {
  it('orders groups by the server groupRank, and without one keeps the order the rows came in (never a name or a count)', () => {
    const p = (id: string, group: string, groupRank?: number) => ({ id, title: id, group, ...(groupRank === undefined ? {} : { groupRank }), milestones: null, current: null });
    expect(plain(R.projectsOf({ projects: L([p('a', 'Home', 2), p('b', 'Work', 1), p('c', 'Home', 2)]) })).groups.map((g: any) => g.name)).toEqual(['Work', 'Home']);
    expect(plain(R.projectsOf({ projects: L([p('a', 'Zed'), p('b', 'Alpha')]) })).groups.map((g: any) => g.name)).toEqual(['Zed', 'Alpha']);
  });
});

describe('project progress from projectProgress', () => {
  it('prefers projectProgress (every project) to projects, reads its array top with labels, and counts the rest from the counts', () => {
    const pp = { id: 'P-h', title: 'Hold me', status: 'planned', group: 'Work', rank: 3, milestones: { done: 1, total: 4 }, current: null,
      counts: { backlog: 10, ready: 0, running: 0, waiting: 1, held: 2, done: 5 },
      top: [{ taskId: '8', title: 'Look', priority: 900, state: 'waiting', stateLabel: 'In review' }, { taskId: '9', title: 'Stop', priority: 500, state: 'held', stateLabel: 'Held' }] };
    const pm = plain(R.projectsOf({ projects: L([{ id: 'P-a', title: 'Active only' }]), projectProgress: L([pp]) }));
    expect(pm.total).toBe(1);
    expect(pm.groups[0]).toMatchObject({ name: 'Work', projects: [{ id: 'P-h', status: 'planned', open: 13, top: { total: 13, rows: [{ id: '8', state: 'waiting', label: 'In review' }, { id: '9', state: 'held', label: 'Held' }] } }] });
  });
});

describe('project progress: the final projectProgress shape', () => {
  it('reads top as a list with its full total, orders by groupRank, and keeps the no-project row last', () => {
    const row = (id: string | null, group: string, groupRank: number, rank: number | null) => ({ id, title: id ?? '', status: 'active', group, groupRank, rank, milestones: { done: 0, total: 0 }, current: null,
      counts: { backlog: 4, ready: 0, running: 0, waiting: 0, held: 1, done: 0 }, top: { total: 5, rows: [{ taskId: '1', title: 'a', priority: 1, state: 'held', stateLabel: 'Held' }] } });
    const pm = plain(R.projectsOf({ projectProgress: L([row('P-w', 'Work', 0, 1), row('P-h', 'Home', 1, 2), row(null, '-', 2, null)]) }));
    expect(pm.groups.map((g: any) => g.name)).toEqual(['Work', 'Home', '-']);
    expect(pm.groups[0].projects[0].top).toEqual({ total: 5, rows: [{ id: '1', title: 'a', state: 'held', label: 'Held' }] });
    expect(pm.groups[2].projects[0]).toMatchObject({ id: null, title: '' });
  });
});
