import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PAGES_LOGIC_SCRIPT } from '../src/web/pages-logic.js';
import { PAGES_VIEW_SCRIPT } from '../src/web/pages-view.js';

// The module pages without a page: what each one reads (only the queries the CLI reads, #1969), how machines are grouped, and the shapes of the rows.

const ctx: Record<string, any> = {};
runInNewContext(PAGES_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const P = ctx.KimPages;


describe('the decision page reads the stored decision', () => {
  it('reads artifactsGet beside the todo list for #/decision/<id>, and only then', async () => {
    const seen: string[] = [];
    const call = async (m: string, op: string, req: any) => { seen.push(`${m}.${op}${req?.id ? ':' + req.id : ''}`); return op === 'todo' ? [] : { id: req.id }; };
    await P.load('todo', call, '');
    // the owner cards come with the list of the owner's own items, and only then
    expect(seen).toEqual(['ledger.todo', 'ledger.todo', 'server.ownerCards']);
    seen.length = 0;
    const d = await P.load('todo', call, 'decision:d1');
    expect(seen).toEqual(['ledger.todo', 'ledger.artifactsGet:d1', 'server.ownerCards']);
    expect(d.decision).toEqual({ id: 'd1' });
    expect((await P.load('todo', async (_m: string, op: string) => { if (op === 'todo') return []; throw new Error('x'); }, 'decision:d1')).decision).toBeNull();
    // a server that cannot give cards shows the list without them; and the list of everyone's items asks for none
    expect((await P.load('todo', async (_m: string, op: string) => { if (op === 'todo') return []; throw new Error('x'); }, '')).cards).toBeNull();
    // when only the number cannot be read the list is still there, without the number
    expect(await P.load('todo', async (_m: string, op: string, req: any) => { if (op === 'todo' && req.actor === 'me') return []; throw new Error('x'); }, '')).toMatchObject({ items: [], anyone: null });
    P.setTodoActor('all');
    seen.length = 0;
    await P.load('todo', call, '');
    expect(seen).toEqual(['ledger.todo', 'ledger.todo']);
    // the list of any person is its own number: it is not read twice
    P.setTodoActor('person:*');
    seen.length = 0;
    expect((await P.load('todo', call, '')).anyone).toBe(0);
    expect(seen).toEqual(['ledger.todo']);
    // one question or decision opened while that list is chosen is read as the owner's, with its card, so it can be answered
    const asked: string[] = [];
    const one = await P.load('todo', async (m: string, op: string, req: any) => { if (op === 'todo') asked.push(req.actor); return call(m, op, req); }, 'decision:d1');
    expect(asked).toEqual(['me']);
    expect(one).toMatchObject({ actor: 'me', decision: { id: 'd1' } });
    expect(seen).toContain('server.ownerCards');
    P.setTodoActor('me');
  });
});

describe('module pages: what each reads', () => {
  it('lists the pages with the CLI commands that show the same content', () => {
    expect(P.PAGES.map((p: any) => [p.key, p.cli])).toEqual([
      ['overview', ['kim overview']],
      ['todo', ['kim todo']],
      ['roadmap', ['kim roadmap']],
      ['report', ['kim report progress', 'kim report away']],
      ['resources', ['kim machines', 'kim grant directives', 'kim grant list']],
      ['sessions', ['kim sessions']],
      ['dispatcher', ['kim status', 'kim placement']],
      ['health', ['kim health']],
      ['tokens', ['kim tokens status']],
    ]);
    expect(P.pageOf('nope')).toBeNull();
  });

  it('reads each page with contract queries only (module, op), the ones the CLI uses', async () => {
    const seen: string[] = [];
    const call = async (m: string, op: string, req: any) => {
      seen.push(`${m}.${op}`);
      if (m === 'ledger') return op === 'counts' ? { rows: [{ project: null, state: 'backlog', n: 2 }, { project: 'P', state: 'ready', n: 1 }, { project: 'P', state: 'ready', n: 1 }, { project: null, state: 'running', n: 2 }, { project: null, state: 'waiting', n: 2 }, { project: null, state: 'held', n: 2 }, { project: null, state: 'done', n: 9 }] } : [{}, {}];
      if (m === 'dispatcher') return { activeRuns: 1, ready: 2, running: 3, inconsistencies: [] };
      return [];
    };
    await P.load('sessions', call);
    await P.load('tokens', call);
    await P.load('health', async (m: string, op: string) => { seen.push(`${m}.${op}`); return {}; });
    const d = await P.load('dispatcher', call);
    await P.load('resources', call);
    expect(seen.sort()).toEqual([
      'dispatcher.placement', 'dispatcher.status', 'health.report', 'ledger.counts', 'resources.directives', 'resources.machines', 'server.info', 'sessions.active', 'tokens.status',
    ]);
    expect(d.tasks).toEqual({ backlog: 2, ready: 2, running: 2, waiting: 2, held: 2 });
    await expect(P.load('x', call)).rejects.toThrow('no such page');
  });

  it('keeps a page when a part cannot be read (server info, directives), and fails when the main query fails', async () => {
    const call = async (m: string, op: string) => {
      if (m === 'server' || op === 'directives') throw new Error('nope');
      if (m === 'dispatcher') return { activeRuns: 0, ready: 0, running: 0, inconsistencies: [] };
      if (op === 'counts') return { rows: [] };
      return [];
    };
    expect((await P.load('dispatcher', call)).server).toBeNull();
    expect(await P.load('resources', call)).toMatchObject({ directives: [], directivesRead: false });
    await expect(P.load('sessions', async () => { throw new Error('down'); })).rejects.toThrow('down');
  });
});

describe('module pages: roadmap', () => {
  const PROJECTS = [
    { id: 'P-1', title: 'One', status: 'active', goal: { text: 'goal: x', group: 'Work', tags: ['a'], order: 2 }, settings: {} },
    { id: 'P-2', title: 'Two', status: 'done', goal: { track: 'team' }, settings: {} },
    { id: 'P-3', title: 'Three', status: 'planned', goal: { track: 'personal', order: 1 }, settings: {} },
  ];
  const MS: Record<string, any[]> = {
    'P-1': [{ id: 'P-1/M2', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['P-1/M1'] }, { id: 'P-1/M1', order: 1, status: 'done', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] }],
    'P-2': [],
    'P-3': [{ id: 'P-3/M1', order: 1, status: 'active', goal: {}, dependsOn: [] }],
  };
  const TS: Record<string, any[]> = { 'P-1': [{ state: 'done', milestone: 'P-1/M1' }, { state: 'ready', milestone: 'P-1/M1' }, { state: 'held', milestone: null }], 'P-2': [], 'P-3': [{ state: 'running', milestone: 'P-3/M1' }] };
  const fake = (seen: string[]) => async (m: string, op: string, req: any) => {
    seen.push(`${m}.${op}:${JSON.stringify(req)}`);
    if (op === 'projects') return req.id ? PROJECTS.filter((p) => p.id === req.id) : PROJECTS;
    if (op === 'milestones') return req.projectId === undefined ? Object.entries(MS).flatMap(([projectId, l]) => l.map((m) => ({ ...m, projectId }))) : MS[req.projectId];
    if (op === 'counts') {
      const rows: any[] = [];
      for (const [project, l] of Object.entries(TS)) for (const state of new Set(l.map((t) => t.state))) rows.push({ project, state, n: l.filter((t) => t.state === state).length });
      return { rows };
    }
    return TS[req.project];
  };

  it('the list reads ledger.projects, ledger.milestones (all in one call) and ledger.counts, three calls as kim roadmap; the detail reads every state, as kim roadmap show', async () => {
    P.resetRoadmapCache();
    const seen: string[] = [];
    const list = await P.load('roadmap', fake(seen), '');
    expect(list.list).toHaveLength(3);
    expect(seen.sort()).toEqual([
      'ledger.counts:{"states":["backlog","ready","running","waiting"]}',
      'ledger.milestones:{"summary":true}',
      'ledger.projects:{}',
    ]);
    seen.length = 0;
    const one = await P.load('roadmap', fake(seen), 'P-2');
    expect(one.project).toBe('P-2');
    expect(seen[0]).toBe('ledger.projects:{"id":"P-2"}');
    expect(seen.find((x) => x.startsWith('ledger.find'))).toContain('"states":["backlog","ready","running","waiting","held","done"]');
    seen.length = 0;
    await expect(P.load('roadmap', fake(seen), 'P-9')).rejects.toThrow('no project P-9');
  });

  it('the list rows read group, tags and rank like the CLI: group, else track, else -; the rank is goal.order', async () => {
    P.resetRoadmapCache();
    const { list } = await P.load('roadmap', fake([]), '');
    expect(list.map((r: any) => [r.id, r.group, r.tags, r.rank, `${r.done}/${r.total}`, r.current, r.openTasks])).toEqual([
      ['P-1', 'Work', ['a'], 2, '1/2', 'Second', 1],
      ['P-2', 'team', [], null, '0/0', null, 0],
      ['P-3', 'personal', [], 1, '0/1', 'P-3/M1', 1],
    ]);
  });

  it('arranges like the CLI: ended hidden, groups by their best rank, - last, tags repeat a project, filters and the command line', async () => {
    P.resetRoadmapCache();
    const { list } = await P.load('roadmap', fake([]), '');
    const def = P.ROADMAP_DEFAULTS;
    const a = P.arrangeList(list, def);
    expect(a.groups.map((g: any) => g.name)).toEqual(['personal', 'Work']);
    expect(a.hidden).toBe(1);
    expect(P.arrangeList(list, { ...def, status: ['active', 'planned', 'parked', 'retired', 'done'] }).groups.map((g: any) => g.name)).toEqual(['personal', 'Work', 'team']);
    expect(P.arrangeList(list, { ...def, groupBy: 'tag' }).groups.map((g: any) => g.name)).toEqual(['a', '-']);
    expect(P.arrangeList(list, { ...def, group: 'Work' }).shown).toBe(1);
    expect(P.arrangeList(list, { ...def, q: 'second' }).shown).toBe(1);
    expect(P.arrangeList(list, { ...def, groupBy: 'none', sort: 'title' }).groups[0].rows.map((r: any) => r.id)).toEqual(['P-1', 'P-3']);
    expect(P.roadmapCli(def)).toBe('kim roadmap');
    expect(P.roadmapCli({ ...def, groupBy: 'tag', sort: 'tasks', status: ['retired', 'done'], group: 'Work', tag: 'a', q: "it's" })).toBe("kim roadmap --group-by tag --sort tasks --status retired,done --group Work --tag a --search 'it'\\''s'");
  });

  it('shapes the detail like the CLI: milestones by order, goal keys, task counts by state, tasks without a milestone, group tags rank', async () => {
    P.resetRoadmapCache();
    const [p1] = (await P.load('roadmap', fake([]), 'P-1')).projects;
    expect(p1.milestones.map((m: any) => m.id)).toEqual(['P-1/M1', 'P-1/M2']);
    expect(p1.milestones[0]).toMatchObject({ title: 'First', goal: 'g', deliverable: 'd', success: 's', tasks: { total: 2, open: 1, done: 1, byState: { done: 1, ready: 1 } } });
    expect(p1).toMatchObject({ goal: 'goal: x', group: 'Work', tags: ['a'], rank: 2, unassigned: { total: 1 }, truncated: false });
    expect(P.statesText(p1.milestones[0].tasks)).toBe('1 ready, 1 done');
  });

  it('reuses an answer for 15 seconds for the same page and asks again for another one or after a reset', async () => {
    P.resetRoadmapCache();
    const seen: string[] = [];
    await P.load('roadmap', fake(seen), '');
    const n = seen.length;
    await P.load('roadmap', fake(seen), '');
    expect(seen.length).toBe(n);
    await P.load('roadmap', fake(seen), 'P-2');
    expect(seen.length).toBeGreaterThan(n);
    const m = seen.length;
    P.resetRoadmapCache();
    await P.load('roadmap', fake(seen), 'P-2');
    expect(seen.length).toBeGreaterThan(m);
  });

  it('selects the newest report for a milestone and marks a file updated after attachment as stale', () => {
    const [p] = P.buildRoadmap([PROJECTS[0]], { 'P-1': MS['P-1'] }, { 'P-1': [{ id: 't1', state: 'done', milestone: 'P-1/M1' }] }, { 't1': [{ id: 'old', taskId: 't1', kind: 'report', path: 'report:t1/old.md', registeredAt: '2026-12-10T00:00:00Z', meta: { modifiedAt: '2026-12-09T00:00:00Z' } }, { id: 'new', taskId: 't1', kind: 'report', path: 'report:t1/new.md', registeredAt: '2026-12-11T00:00:00Z', meta: { modifiedAt: '2026-12-12T00:00:00Z' } }] });
    expect(p.milestones[0].report).toMatchObject({ id: 'new', modifiedAt: '2026-12-12T00:00:00.000Z', attachedAt: '2026-12-11T00:00:00.000Z', stale: true, href: '#/doc/t1/new' });
  });

  it('marks a project whose task query hit the limit, so the counts are not taken for all of its tasks', () => {
    const many = Array.from({ length: P.FIND_LIMIT }, () => ({ state: 'done', milestone: null }));
    const [p] = P.buildRoadmap([PROJECTS[0]], { 'P-1': [] }, { 'P-1': many });
    expect(p.truncated).toBe(true);
    expect(P.buildRoadmap([PROJECTS[0]], { 'P-1': [] }, { 'P-1': many.slice(1) })[0].truncated).toBe(false);
  });
});

describe('module pages: leases', () => {
  it('says a lease is overdue only with a real due time (the server derives dueAt) in the past', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    expect(P.overdue({ dueAt: '2026-12-09T00:00:00Z' }, now)).toBe(true);
    expect(P.overdue({ dueAt: '2026-12-11T00:00:00Z' }, now)).toBe(false);
    expect(P.overdue({ dueAt: null }, now)).toBe(false);
    expect(P.overdue({ dueAt: 'garbage' }, now)).toBe(false);
    // the page has no copy of the due rule: a lease without dueAt is never overdue here, whatever else it carries
    expect(P.overdue({ expiresAt: '2026-12-09T00:00:00Z' }, now)).toBe(false);
  });
});

describe('module pages: rows', () => {
  it('gives a tone to every health level and prints percents with one decimal', () => {
    expect(['green', 'yellow', 'red', 'unknown'].map(P.levelTone)).toEqual(['ok', 'warn', 'bad', 'muted']);
    expect(P.pct(12.34)).toBe('12.3%');
    expect(P.pct(null)).toBe('-');
  });
  it('the drawing code builds no markup from text', () => {
    expect(PAGES_VIEW_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });
});

describe('the report cache across a sign-out', () => {
  it('does not keep an answer that was asked before the sign-out and came after it', async () => {
    const c: Record<string, any> = {};
    runInNewContext(PAGES_LOGIC_SCRIPT, { window: c, globalThis: c });
    const P = c.KimPages;
    let release: (v: unknown) => void = () => {};
    let asked = 0;
    const slow = () => { asked++; return new Promise((r) => { release = r; }); };
    const pending = P.progressDoc(slow);
    P.resetRoadmapCache(); // sign-out while the answer is on its way
    release({ schema: 'kim.report.progress/2', who: 'old account' });
    await pending;
    const fresh = await P.progressDoc(async () => { asked++; return { schema: 'kim.report.progress/2', who: 'new account' }; });
    expect(fresh.who).toBe('new account');
    expect(asked).toBe(2);
    const page = await P.load('report', async () => { asked++; return { schema: 'kim.report.progress/2', who: 'never' }; }, '');
    expect(page.doc.who).toBe('new account'); // the new answer is cached and shared with the report page
  });
});
