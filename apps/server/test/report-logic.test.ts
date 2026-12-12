import { runInNewContext } from 'node:vm';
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
