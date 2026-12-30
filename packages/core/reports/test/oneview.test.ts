import { describe, expect, it } from 'vitest';
import { overviewDocument, renderOneView } from '@kimbiseo/reports';
import type { OverviewSource } from '@kimbiseo/reports';

// The overview (docs/architecture/overview-page.md): what the owner decides, the active roadmaps and the machines; and what the company view leaves out.

type Any = any;
const SETTINGS = { companyGroups: ['Work'], personalGroups: ['Home'] };
const AT = '2029-06-10T12:00:00.000Z';
const h = (hours: number): string => new Date(Date.parse(AT) + hours * 3_600_000).toISOString();
const project = (id: string, group: string | null, o: Any = {}): Any => ({ id, title: `Roadmap ${id}`, status: 'active', goal: group === null ? {} : { group }, settings: {}, ...o });
const step = (projectId: string, order: number, status: string): Any => ({ id: `${projectId}/M${order}`, projectId, order, status, goal: { title: `Step ${order} of ${projectId}` } });
const task = (id: string, p: string | null, o: Any = {}): Any => ({ id, title: `Task ${id}`, project: p, state: 'ready', updatedAt: h(-1), ...o });
const item = (id: string, projectId: string | null, o: Any = {}): Any => ({
  id: `ask:${id}`, kind: 'decide', taskId: null, projectId, title: `Title ${id}`, since: h(-2), dueAt: null, brief: null, input: { type: 'choice', options: [] },
  origin: { source: 'ask', askId: id, askKind: 'direction', ownerKind: 'task', ownerId: null, question: `Question ${id}?`, options: ['a', 'b'] }, ...o,
});
const lease = (resourceId: string, taskId: string | null, o: Any = {}): Any => ({ id: `l-${resourceId}`, requestKey: `r-${resourceId}`, resourceId, taskId, holder: 'session:1', dueAt: h(2), ...o });
const machine = (id: string, held: Any[] = [], queued: Any[] = []): Any => ({ id, resources: [], held, queued });

function source(d: { todo?: Any[]; projects?: Any[]; steps?: Any[]; tasks?: Any[]; done?: Any[]; machines?: Any[] }, broken: Record<string, string> = {}): OverviewSource {
  const give = (name: string, rows: Any) => async (): Promise<Any> => {
    if (broken[name]) throw new Error(broken[name]);
    return rows;
  };
  return {
    ledger: {
      todo: give('todo', d.todo ?? []), projects: give('projects', d.projects ?? []), find: give('find', d.tasks ?? []),
      milestones: async (q: Any) => (await give('milestones', d.steps ?? [])()).filter((m: Any) => m.projectId === q.projectId),
      get: async (q: Any) => (await give('get', d.done ?? [])()).find((t: Any) => t.id === q.id) ?? null,
    },
    resources: { machines: give('machines', d.machines ?? []) },
  } as Any;
}
const all = (d: Parameters<typeof source>[0], broken?: Record<string, string>) => overviewDocument(source(d, broken), { at: AT });
const company = (d: Parameters<typeof source>[0], broken?: Record<string, string>) => overviewDocument(source(d, broken), { at: AT, company: true, settings: SETTINGS });

describe('the overview document', () => {
  it('a question says what is decided: the sentence written for the owner, else the question itself', async () => {
    const brief = { gaps: [], rereadSince: null, brief: { state: 'ready', what: 'Which colour?', options: [], recommend: 'a' } };
    const doc = await all({ projects: [project('p', 'Work')], todo: [item('1', 'p', { brief }), item('2', 'p')] });
    expect(doc.decide!.map((r) => [r.question, r.project?.title])).toEqual([['Which colour?', 'Roadmap p'], ['Question 2?', 'Roadmap p']]);
  });

  it('a question that asks for values is not a plan to approve; a plan comes last, and the overdue ones first inside a kind', async () => {
    const spec = (id: string, options: string[]) => item(id, 'p', { kind: 'answer', origin: { ...item(id, 'p').origin, askKind: 'spec_gap', words: 'spec', options } });
    const doc = await all({ projects: [project('p', 'Work')], todo: [spec('plan', ['accept-recommended']), spec('values', []), item('late', 'p', { dueAt: h(-1) }), item('a', 'p')].reverse() });
    expect(doc.decide!.map((r) => [r.id, r.fixed, r.overdue])).toEqual([['ask:late', null, true], ['ask:a', null, false], ['ask:values', 'values', false], ['ask:plan', 'plan', false]]);
    const text = renderOneView(doc).join('\n');
    expect(text).toContain('plan to approve: Title plan');
    expect(text).toContain('plan that needs answers: Title values');
  });

  it('a question KimBiseo always asks is named by its kind, without its stored sentence; the sentence written for the owner still comes first', async () => {
    const asked = (id: string, words: string, o = {}) => item(id, 'p', { origin: { ...item(id, 'p').origin, words }, ...o });
    const brief = { gaps: [], rereadSince: null, brief: { state: 'ready', what: 'Go on without it?', options: [], recommend: 'a' } };
    const doc = await all({ projects: [project('p', 'Work')], todo: [asked('own', 'question'), asked('w', 'wait'), asked('b', 'wait', { brief }), asked('r', 'review', { kind: 'review' })] });
    expect(doc.decide!.map((r) => [r.id, r.fixed, r.question])).toEqual([['ask:own', null, 'Question own?'], ['ask:w', 'wait', null], ['ask:b', 'wait', 'Go on without it?'], ['ask:r', 'result', null]]);
    expect(renderOneView(doc).join('\n')).toContain('result to accept: Title r');
  });

  it('active roadmaps with the first step that is not finished; those with running work first, then the last change', async () => {
    const doc = await all({
      projects: [project('old', null), project('new', null), project('run', null), project('held', null), project('over', null), project('parked', null, { status: 'parked' })],
      steps: [step('run', 3, 'pending'), step('run', 1, 'done'), step('run', 2, 'active'), step('run', 4, 'dropped')],
      tasks: [task('1', 'new', { updatedAt: h(-3) }), task('2', 'old', { updatedAt: h(-90) }), task('3', 'run', { state: 'running', updatedAt: h(-200) }), task('5', 'over', { updatedAt: h(-300) })],
      done: [task('4', 'held', { state: 'done' })],
      machines: [machine('pc', [lease('pc.a', '4'), lease('pc.b', '5', { dueAt: h(-1) })])],
    });
    expect(doc.roadmaps!.map((r) => [r.id, r.running])).toEqual([['run', true], ['held', true], ['new', false], ['old', false], ['over', false]]);
    expect(doc.roadmaps!.find((r) => r.id === 'run')).toMatchObject({ steps: { done: 1, total: 3 }, current: { id: 'run/M2', title: 'Step 2 of run' } });
  });

  it('a task and a holder of the same name are two uses, and two holders for one task are two uses, each with its earliest end', async () => {
    const doc = await all({
      tasks: [task('7', null)],
      machines: [machine('pc', [
        lease('pc.a', '7', { holder: 'x', dueAt: h(3) }), lease('pc.b', '7', { holder: 'x', dueAt: h(1) }), lease('pc.c', null, { holder: '7', dueAt: null }), lease('pc.d', '7', { holder: 'y', dueAt: h(-1) }),
      ], [lease('pc.a', '7', { requestKey: 'q' }), lease('pc.b', '7', { requestKey: 'q' })])],
    });
    const [m] = doc.machines!;
    expect(m!.uses.map((u) => [u.taskId, u.holder, u.until, u.overdue, u.resources])).toEqual([['7', 'x', h(1), false, ['pc.a', 'pc.b']], ['7', 'y', h(-1), true, ['pc.d']], [null, '7', null, false, ['pc.c']]]);
    expect(m!.waiting).toBe(1);
  });

  it('a source that fails leaves its part without data and is never shown as empty; the other parts stay', async () => {
    const doc = await all({ projects: [project('p', null)] }, { todo: 'down' });
    expect([doc.partial, doc.decide, doc.roadmaps!.length, doc.machines]).toEqual([true, null, 1, []]);
    expect(renderOneView(doc).join('\n')).toContain('ledger.todo: down');
    expect((await all({}, { machines: 'x' })).machines).toBeNull();
    expect((await all({}, { projects: 'x' })).roadmaps).toBeNull();
    expect((await all({ projects: [project('p', null)] }, { find: 'x' })).roadmaps![0]!.running).toBeNull();
  });

  it('says what it does not show yet, and a list that is cut', async () => {
    const doc = await all({ projects: [project('p', null)], todo: Array.from({ length: 1000 }, (_x, i) => item(String(i), 'p')) });
    expect(doc.warnings).toEqual([{ source: 'ledger.todo', message: '1000 or more items wait for the owner' }]);
    expect(renderOneView(doc).at(-1)).toBe('Not shown yet: work that has stopped, work without a roadmap.');
  });
});

describe('the company view', () => {
  const request = (id: string, projectId: string, target: string): Any => item(id, projectId, { id: `request:${id}`, kind: 'request', title: `milestone.set ${target}`, origin: { source: 'request', requestId: id, op: 'milestone.set', by: 'x', target } });
  const mixed = {
    projects: [project('w', 'Work'), project('priv', 'Home'), project('typo', 'work'), project('none', null), project('track', null, { goal: { track: 'Work' } })],
    steps: [step('w', 1, 'active'), step('priv', 1, 'active')],
    tasks: [task('1', 'w'), task('2', 'priv', { title: 'Secret 2' }), task('3', null, { title: 'Secret 3' })],
    todo: [item('ok', 'w'), item('p', 'priv', { title: 'Secret p' }), item('n', null, { title: 'Secret n' }), item('gone', 'deleted', { title: 'Secret gone' }), request('r1', 'w', 'w/M1'), request('r2', 'w', 'priv/M1')],
    machines: [machine('pc', [lease('pc.a', '1'), lease('pc.secret', '2'), lease('pc.other', null, { holder: 'Secret holder' })], [lease('pc.a', '3')]), machine('mac', [lease('mac.a', '404')]), machine('idle')],
  };

  it('holds only rows whose roadmap is in a named group; any other or unknown one is left out, and this is said without a count', async () => {
    const doc = await company(mixed);
    expect(doc.decide!.map((r) => r.id)).toEqual(['ask:ok', 'request:r1']);
    expect(doc.roadmaps!.map((r) => r.id).sort()).toEqual(['track', 'w']);
    expect(doc.machines!.map((m) => [m.id, m.uses.map((u) => u.taskId), m.waiting, m.more])).toEqual([['pc', ['1'], 0, true], ['mac', [], 0, true], ['idle', [], 0, false]]);
    expect(doc.rowsLeftOut).toBe(true);
    const whole = JSON.stringify(doc) + renderOneView(doc).join('\n');
    for (const word of ['Secret', 'secret', 'priv', 'typo', 'none', '404']) expect(whole).not.toContain(word);
    expect(renderOneView(doc)).toContain('Some rows are not shown: they are personal, or their roadmap is not known.');
    expect((await all(mixed)).rowsLeftOut).toBe(false);
  });

  it('a group in no list is unknown: the whole view says it at the roadmap, the company view says only that there is one', async () => {
    const whole = await overviewDocument(source(mixed), { at: AT, settings: SETTINGS });
    expect(Object.fromEntries(whole.roadmaps!.map((r) => [r.id, r.side]))).toEqual({ w: 'company', priv: 'personal', typo: 'unknown', none: 'unknown', track: 'company' });
    expect(renderOneView(whole).join('\n')).toContain('Roadmap typo (typo), group unknown');
    const work = await company(mixed);
    expect(work.unknownRoadmaps).toBe(true);
    expect(renderOneView(work).join('\n')).toContain('An active roadmap has a group that is not known to be company or personal work');
    expect((await company({ projects: [project('w', 'Work'), project('priv', 'Home'), project('old', null, { status: 'parked' })] })).unknownRoadmaps).toBe(false);
    expect((await all(mixed)).roadmaps!.every((r) => r.side === null)).toBe(true);
  });

  it('a project that became personal while the document was read is left out', async () => {
    const src = source(mixed);
    let group = 'Work';
    const todo = src.ledger.todo;
    (src.ledger as Any).todo = async (q: Any) => { const r = await todo(q); group = 'Home'; return r; };
    (src.ledger as Any).projects = async () => [project('w', group)];
    const doc = await overviewDocument(src, { at: AT, company: true, settings: SETTINGS });
    expect([doc.decide, doc.roadmaps]).toEqual([[], []]);
  });

  it('without a named group, or when the projects cannot be read, it shows nothing and says so', async () => {
    for (const settings of [null, undefined]) {
      const doc = await overviewDocument(source(mixed), { at: AT, company: true, settings });
      expect([doc.ready, doc.partial, doc.decide, doc.roadmaps, doc.machines]).toEqual([false, true, null, null, null]);
      expect(renderOneView(doc).join('\n')).toContain('Company work is not set up');
    }
    const blind = await company(mixed, { projects: 'x' });
    expect([blind.ready, blind.decide, blind.roadmaps, blind.machines]).toEqual([true, null, null, null]);
  });

  it('the words of an error and the length of a cut list are not given: they can tell about personal work', async () => {
    const doc = await company({ ...mixed, todo: Array.from({ length: 1000 }, (_x, i) => item(String(i), 'priv')) }, { machines: 'Secret path' });
    expect(doc.warnings).toEqual([{ source: 'ledger.todo', message: 'the list was too long to be read in full' }, { source: 'resources.machines', message: 'could not be read' }]);
  });
});
