import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The module pages in a DOM with a fake server: routes, the nav, the "Same in the CLI" line, and one table per page.

const ANSWERS: Record<string, unknown> = {
  'sessions.active': [{ id: 'run-0001abcd', taskId: '7', status: 'running', provider: 'claude', model: 'm', account: 'a1', machine: 'mac', step: 'running', startedAt: '2026-12-12T00:00:00Z', reservedAt: '2026-12-12T00:00:00Z', heartbeatAt: null, pendingCancel: true, linkState: 'unreachable' }],
  'dispatcher.status': { activeRuns: 1, ready: 2, running: 3, inconsistencies: [{ row: 'r1', taskId: '9', runId: null, ageSec: 12.4, assignmentId: null }] },
  'dispatcher.placement': { providers: [{ id: 'claude', maxRuns: 3, live: 2 }, { id: 'codex', maxRuns: null, live: 0 }], machines: [{ id: 'pc', local: true, via: null, maxRuns: null, effectiveMax: null, live: 2, workspaces: [{ key: 'P-acme-*', plugin: 'workspace-p4' }, { key: '*', plugin: 'workspace-none' }] }, { id: 'mac', local: false, via: 'link-ssh', maxRuns: null, effectiveMax: 1, live: 0, workspaces: [] }] },
  'server.info': { pid: 42, version: '0.0.0', startedAt: '2026-12-12T00:00:00Z', rounds: 5, roundErrors: 0, lastRoundMs: 100, roundP95Ms: 200, draining: false },
  'health.report': { overall: { level: 'yellow', score: 80 }, computedAt: '2026-12-12T00:00:00Z', modules: { ledger: { level: 'green', score: 100, signals: [{ id: 'ledger.x', level: 'green', value: 1.234, unit: 'n', note: null }] } } },
  'tokens.status': [{ account: 'main', provider: 'claude', status: 'available', ceilingPct: 100, windows: [{ kind: '5h', state: 'measured', usedPct: 10.04, heldPct: 0, headroomPct: 89.96, resetAt: null, source: 'manual' }] }],
  'resources.machines': [{ id: 'pc', resources: [{ id: 'pc.editor', kind: 'editor', machine: null, present: true, available: false, busyReason: 'in use', observedAt: null }], held: [{ id: 'l1', resourceId: 'pc.editor', state: 'granted', holder: 'sess', taskId: '7', grantedAt: '2026-12-12T00:00:00Z', requestedAt: '2026-12-12T00:00:00Z', expiresAt: '2020-01-01T00:00:00Z' }], queued: [] }],
  'ledger.projects': [{ id: 'P-1', title: 'One', status: 'active', goal: { text: 'goal: x' }, settings: {} }],
  'ledger.milestones': [{ id: 'P-1/M2', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['P-1/M1'] }, { id: 'P-1/M1', order: 1, status: 'done', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] }],
  'resources.directives': [{ id: 'd1', resourceId: 'pc.editor', state: 'requested', requestedAt: '2026-12-12T00:00:00Z', reason: 'free it' }],
};
const opened: JSDOM[] = [];
const errors: string[] = [];
afterEach(() => {
  for (const d of opened.splice(0)) d.window.close();
  expect(errors.splice(0)).toEqual([]);
});
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function open(hash: string, answers: Record<string, unknown> = ANSWERS, failing: string[] = []) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e.message)));
  const calls: string[] = [];
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { dispatcher: 1, tokens: 1, resources: 1, server: 1, health: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${hash}`,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      (win as any).fetch = async (path: string) => {
        const [, , mod, , op] = path.split('/');
        calls.push(`${mod}.${op}`);
        const key = `${mod}.${op}`;
        if (failing.includes(key)) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom ' + key } }) };
        if (key in answers) return { ok: true, status: 200, json: async () => ({ ok: true, res: answers[key] }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, res: mod === 'ledger' && op === 'counts' ? { rows: [] } : [] }) };
      };
    },
  });
  opened.push(dom);
  const d = dom.window.document;
  (d.getElementById('token') as HTMLInputElement).value = 'tok';
  d.getElementById('login-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await tick();
  return { dom, d, calls };
}
const ROADMAP_FIND = [{ id: '5', state: 'done', milestone: 'P-1/M1' }, { id: '6', state: 'ready', milestone: 'P-1/M1' }];
const text = (d: Document) => d.getElementById('page')!.textContent!;

describe('module pages in a DOM', () => {
  const RM = {
    ...ANSWERS,
    'ledger.projects': [
      { id: 'P-1', title: 'One', status: 'active', goal: { text: 'goal: x', group: 'Work', tags: ['a'], order: 2 }, settings: {} },
      { id: 'P-2', title: 'Two', status: 'retired', goal: { track: 'team' }, settings: {} },
      { id: 'P-3', title: 'Three', status: 'planned', goal: { track: 'personal', order: 1 }, settings: {} },
    ],
    'ledger.find': ROADMAP_FIND,
    'ledger.milestones': [{ id: 'P-1/M2', projectId: 'P-1', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['P-1/M1'] }, { id: 'P-1/M1', projectId: 'P-1', order: 1, status: 'done', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] }],
    'ledger.counts': { rows: [{ project: 'P-1', state: 'ready', n: 1 }, { project: 'P-1', state: 'done', n: 1 }] },
  };

  it('roadmap list: one row per project in groups ordered by rank, ended ones hidden, with progress and the current milestone; the CLI line names the command of the view; a row opens the project', async () => {
    const { dom, d } = await open('#/roadmap', RM);
    expect(d.querySelector('#page h2')!.textContent).toBe('Roadmap');
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe('Same in the CLI: kim roadmap');
    expect(d.getElementById('nav-roadmap')!.className).toBe('navlink on');
    const names = [...d.querySelectorAll('.kw-rmgroup__name')].map((x) => x.textContent);
    expect(names).toEqual(['personal', 'Work']);
    const rows = [...d.querySelectorAll('.kw-rmrow')];
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain('One');
    expect(rows[1]!.textContent).toContain('#a');
    expect(rows[1]!.textContent).toContain('Now: Second');
    expect(rows[1]!.textContent).toContain('1/2');
    expect(text(d)).toContain('2 projects, 1 ended hidden');
    expect((rows[1] as HTMLAnchorElement).getAttribute('href')).toBe('#/roadmap/P-1');
    // the list shows no milestone detail: that is the second level
    expect(d.querySelector('#page table')).toBeNull();
    expect(text(d)).not.toContain('goal: x');
    (rows[1] as HTMLAnchorElement).click();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe('Same in the CLI: kim roadmap show P-1');
    expect(text(d)).toContain('goal: x');
    expect(d.querySelector('#page .kw-back')!.getAttribute('href')).toBe('#/roadmap');
    expect(text(d)).toContain('Group: Work');
    expect(text(d)).toContain('Rank: 2');
  });

  it('roadmap list: the controls change the grouping and filters, keep the focus in the search box over a refresh, and the CLI line follows', async () => {
    const { dom, d } = await open('#/roadmap', RM);
    const seg = [...d.querySelectorAll('.kw-seg__btn')].find((b) => b.textContent === 'Tag') as HTMLButtonElement;
    seg.click();
    await tick(10);
    expect([...d.querySelectorAll('.kw-rmgroup__name')].map((x) => x.textContent)).toEqual(['a', 'No group']);
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe('Same in the CLI: kim roadmap --group-by tag');
    const search = d.querySelector('#page input[type=search]') as HTMLInputElement;
    search.focus();
    search.value = 'three';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await tick(10);
    expect(d.querySelectorAll('.kw-rmrow')).toHaveLength(1);
    expect(d.querySelector('#page .kw-cli')!.textContent).toContain('--search three');
    // a refresh (hashchange triggers the same redraw path) leaves the focus and the text alone
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.activeElement).toBe(search);
    expect(search.value).toBe('three');
    const chip = [...d.querySelectorAll('.kw-chip')].find((b) => b.textContent!.startsWith('retired')) as HTMLButtonElement;
    search.value = '';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    chip.click();
    await tick(10);
    expect(d.querySelectorAll('.kw-rmrow')).toHaveLength(1);
    expect(d.querySelector('#page .kw-cli')!.textContent).toContain('--status retired');
  });

  it('roadmap list: the filter panel is closed until the Filters button opens it, and the button counts the changed choices', async () => {
    const { d } = await open('#/roadmap', RM);
    const tools = d.querySelector('#page .kw-toolbar') as HTMLElement;
    const btn = d.querySelector('#page .kw-toolbar__toggle') as HTMLButtonElement;
    expect(tools.classList.contains('kw-toolbar--open')).toBe(false);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    btn.click();
    expect(tools.classList.contains('kw-toolbar--open')).toBe(true);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    ([...d.querySelectorAll('.kw-seg__btn')].find((b) => b.textContent === 'Tag') as HTMLButtonElement).click();
    await tick(10);
    expect(btn.textContent).toContain('(1)');
  });

  const L = (rows: unknown[]) => ({ total: rows.length, rows });
  const PROGRESS = {
    schema: 'kim.report.progress/1', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [],
    projects: L([{ id: 'P-1', title: 'One', milestones: { done: 1, total: 2 }, current: { id: 'P-1/M2', order: 2, title: 'Second', status: 'active' }, next: null, running: L([{ id: '7', title: 'Run me', state: 'running', priority: 1 }]), candidates: L([]), blocked: L([{ id: '8', title: 'Blocked', state: 'waiting', priority: 1, why: 'owner', askId: 'a', askKind: 'decision' }]), recent: L([]) }]),
    owner: { decide: L([{ askId: 'a', taskId: '8', ownerKind: 'task', ownerId: '8', title: 'Blocked', kind: 'decision', question: 'Which way?', options: [], createdAt: '2026-12-11T00:00:00Z' }]), submit: L([]), act: L([]), review: L([]) },
    machines: [{ id: 'pc', resources: L([]), held: L([]), queued: L([]) }],
  };
  const AWAY = {
    schema: 'kim.report.away/1', at: '2026-12-12T00:00:00.000Z', partial: true, warnings: [{ source: 'health', message: 'down' }],
    since: { at: '2026-12-11T00:00:00.000Z', basis: 'option' }, decisions: L([]), done: L([{ id: '5', title: 'Done one', state: 'done', priority: 1, doneAt: '2026-12-11T10:00:00Z', rule: 'V9', actor: 'dispatcher', result: null }]),
    owner: {}, running: L([]), stalled: L([]), waiting: L([]), machines: [], problems: null,
  };

  it('report: the progress document is drawn field by field with the command line of the tab, the away tab asks with since and says what is partial', async () => {
    const { dom, d, calls } = await open('#/report', { ...ANSWERS, 'server.reportProgress': PROGRESS, 'server.reportAway': AWAY });
    expect(d.querySelector('#page h2')!.textContent).toBe('Report');
    expect(d.getElementById('nav-report')!.className).toBe('navlink on');
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe('Same in the CLI: kim report progress --limit 50 --projects 100');
    // the five sections in order, each with its count; the empty one is closed and says why
    expect([...d.querySelectorAll('#page .kw-sec__title')].map((x) => x.textContent)).toEqual(['Running now', 'Next to run', 'For the owner', 'Blocked', 'Waiting and held', 'Project progress', 'Machines']);
    expect((d.getElementById('rp-projects') as HTMLDetailsElement).open).toBe(true); // project progress is open by default
    expect([...d.querySelectorAll('#page .kw-sec__n')].map((x) => x.textContent)).toEqual(['1', '0', '1', '1', '0', '1', '1']);
    expect((d.getElementById('rp-now') as HTMLDetailsElement).open).toBe(true);
    expect((d.getElementById('rp-next') as HTMLDetailsElement).open).toBe(false);
    expect(d.getElementById('rp-next')!.textContent).toContain('Nothing is ready to run.');
    expect(d.getElementById('rp-now')!.textContent).toContain('Run me');
    expect(d.getElementById('rp-now')!.querySelector('.kw-who')!.textContent).toContain('KimBiseo');
    expect(d.getElementById('rp-blocked')!.textContent).toContain('Waits for the owner: Decision');
    expect(d.getElementById('rp-owner')!.textContent).toContain('Which way?');
    expect(d.querySelector('#page .kw-status')!.textContent).toBe('1 for you, 1 running, 1 blocked.');
    expect([...d.querySelectorAll('#page .kw-kpi__n')].map((x) => x.textContent)).toEqual(['1', '0', '1', '1', '0']);
    // a KPI opens its section; the open or closed state of a section is kept for the next visit
    ([...d.querySelectorAll('#page button.kw-kpi')][1] as HTMLButtonElement).click();
    expect((d.getElementById('rp-next') as HTMLDetailsElement).open).toBe(true);
    expect(JSON.parse(dom.window.localStorage.getItem('kim.reportOpen')!)).toEqual({ next: true });
    expect(d.getElementById('rp-now')!.querySelector('a.kw-row')!.getAttribute('href')).toBe('#/item/7');
    expect(calls).toContain('server.reportProgress');
    dom.window.location.hash = '#/report/away';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe('Same in the CLI: kim report away');
    expect(text(d)).toContain('Done one');
    expect(text(d)).toContain('PARTIAL');
    expect(text(d)).toContain('health: down');
    expect(text(d)).toContain('Not available without a server');
    (d.getElementById('rp-since') as HTMLInputElement).value = '07:30';
    d.querySelector('.kw-rpsince')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(60);
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe("Same in the CLI: kim report away --since '07:30'");
  });

  it('report: a since the server refuses is shown once with its reason and is not asked again at every refresh', async () => {
    let refused = 0;
    const { dom, d, calls } = await open('#/report/away', { ...ANSWERS, 'server.reportAway': AWAY, 'server.reportProgress': PROGRESS });
    (d.getElementById('rp-since') as HTMLInputElement).value = '25:00';
    const w = dom.window as any;
    const orig = w.fetch;
    w.fetch = async (path: string, init: any) => {
      if (path.endsWith('/reportAway') && JSON.parse(init.body).since === '25:00') { refused++; return { ok: false, status: 400, json: async () => ({ ok: false, error: { message: 'since needs an ISO time' } }) }; }
      return orig(path, init);
    };
    d.querySelector('.kw-rpsince')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    expect(text(d)).toContain('The since text was not accepted: since needs an ISO time');
    expect(d.getElementById('rp-since')).not.toBeNull();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(80);
    expect(refused).toBe(1);
    expect(calls).toContain('server.reportAway');
  });

  it('report: a long list shows five rows and opens the rest in place; change lists that are not ready are a closed count', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const cl = (n: number) => ({ change: String(73600 + n), description: 'change ' + n, files: 1, link: null, registered: false, taskId: null, workspace: 'ws' });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: 'no-live-run' }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([]), outside: L([1, 2, 3, 4, 5, 6, 7].map(cl)), notReady: L([8, 9].map((n) => ({ ...cl(n), notReady: ['description'] })), 52), review: L([]), decide: L([]), act: L([]) } };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const owner = d.getElementById('rp-owner')!;
    expect(owner.querySelector('.kw-sec__n')!.textContent).toBe('7');
    expect(owner.querySelectorAll('.kw-sec__body > .kw-row').length).toBe(5);
    const more = owner.querySelector('.kw-more button') as HTMLButtonElement;
    expect(more.textContent).toBe('Show 2 more');
    more.click();
    expect(owner.querySelectorAll('.kw-sec__body > .kw-row').length).toBe(7);
    expect(owner.querySelector('.kw-more')).toBeNull();
    const fold = owner.querySelector('details.kw-fold') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('CLs not ready: 52');
    expect(fold.querySelectorAll('.kw-row').length).toBe(0);
    fold.open = true; fold.dispatchEvent(new d.defaultView!.Event('toggle'));
    expect(fold.querySelectorAll('.kw-row').length).toBe(2);
    expect(fold.textContent).toContain('and 50 more');
  });

  it('report: an owner section with only change lists that are not ready is not shown as empty: the closed count is there', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([]), outside: L([]), notReady: L([{ change: '1', description: 'd', files: 1, link: null, registered: false, taskId: null, workspace: 'ws', notReady: ['x'] }], 3), review: L([]), decide: L([]), act: L([]) } };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const owner = d.getElementById('rp-owner') as HTMLDetailsElement;
    expect(owner.querySelector('.kw-sec__n')!.textContent).toBe('0');
    expect(owner.open).toBe(true);
    expect(owner.querySelector('details.kw-fold summary')!.textContent).toBe('CLs not ready: 3');
  });

  it('report: project progress lists every project by group, the busiest group open, each with its counts and first open tasks', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const proj = (id: string, group: string, status: string, rank: number, counts: object, top: unknown[], topTotal = top.length) => ({ id, title: 'Title ' + id, group, groupRank: group === 'Work' ? 1 : 2, status, rank, milestones: { done: 1, total: 4 }, current: { id: id + '/M2', order: 2, title: 'Milestone of ' + id, status: 'active' }, next: null, running: L([]), candidates: L([]), blocked: L([]), recent: L([]), counts, top: L(top, topTotal) });
    const t = (taskId: string, state: string) => ({ taskId, title: 'Task ' + taskId, state, priority: 500 });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([]), outside: L([]), review: L([]), decide: L([]), act: L([]) },
      projects: L([
        proj('P-small', 'Home', 'active', 1, { running: 0, waiting: 0, held: 0, ready: 1, backlog: 0 }, [t('5', 'ready')]),
        proj('P-empty', 'Home', 'active', 2, { running: 0, waiting: 0, held: 0, ready: 0, backlog: 0 }, []),
        proj('P-parked', 'Work', 'parked', 1, { running: 0, waiting: 0, held: 1, ready: 0, backlog: 0 }, [t('6', 'held')]),
        proj('P-busy', 'Work', 'active', 2, { running: 1, waiting: 0, held: 4, ready: 0, backlog: 12 }, [t('7', 'running'), t('8', 'held'), t('9', 'held')], 17),
      ]) };
    const { dom, d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const sec = d.getElementById('rp-projects')!;
    expect(sec.querySelector('.kw-sec__n')!.textContent).toBe('4');
    // the server's first group (groupRank) is open, though its rows came second; inside it active projects first, then the roadmap rank
    expect(sec.querySelector('.kw-sub')!.textContent).toContain('Work');
    const first = [...sec.querySelectorAll('.kw-sec__body > a.kw-row')].map((r) => r.getAttribute('href'));
    expect(first).toEqual(['#/roadmap/P-busy', '#/roadmap/P-parked']);
    const busy = sec.querySelector('.kw-sec__body > a.kw-row')!;
    expect(busy.textContent).toContain('Now: Milestone of P-busy');
    expect(busy.textContent).toContain('Running 1, waiting 0, held 4, backlog 12');
    expect(busy.textContent).not.toContain('ready');
    expect(busy.textContent).toContain('Milestones 1/4');
    const subs = [...sec.querySelectorAll('.kw-sec__body > .kw-subrows')[0].querySelectorAll('a.kw-row')].map((r) => r.getAttribute('href'));
    expect(subs).toEqual(['#/item/7', '#/item/8', '#/item/9']);
    expect(sec.querySelectorAll('.kw-sec__body > .kw-subrows')[0].textContent).toContain('and 14 more');
    expect(sec.querySelectorAll('.kw-sec__body > a.kw-row')[1].textContent).toContain('Parked');
    // the other groups are closed, with their count, and built when opened
    const fold = sec.querySelector('details.kw-fold') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('summary')!.textContent).toBe('Home: 2');
    fold.open = true; fold.dispatchEvent(new d.defaultView!.Event('toggle'));
    expect(fold.querySelector('a.kw-row')!.getAttribute('href')).toBe('#/roadmap/P-small');
    expect(fold.querySelectorAll('.kw-subrows')).toHaveLength(1); // a project with no open task gets no empty task box
    expect(JSON.parse(dom.window.localStorage.getItem('kim.reportOpen')!)['pg:Home']).toBe(true); // kept, so a redraw opens it again
  });

  it('report: a failing query shows its reason under the title', async () => {
    const { d } = await open('#/report', ANSWERS, ['server.reportProgress']);
    expect(text(d)).toContain('boom server.reportProgress');
  });

  it('roadmap list: an empty ledger says so, and the list is not drawn from the cache of another page', async () => {
    const { d } = await open('#/roadmap', { ...RM, 'ledger.projects': [] });
    expect(text(d)).toContain('No project');
  });

  it('roadmap detail: milestones in order with goal, deliverable, success and linked tasks, a back link; the same three queries as the CLI', async () => {
    const { d, calls } = await open('#/roadmap/P-1', { ...RM, 'ledger.projects': [RM['ledger.projects'][0]] });
    expect(d.querySelector('#page .kw-cli')!.textContent).toBe('Same in the CLI: kim roadmap show P-1');
    expect(new Set(calls.filter((c) => /^ledger\.(projects|milestones)$/.test(c)))).toEqual(new Set(['ledger.projects', 'ledger.milestones']));
    const t = text(d);
    expect(t).toContain('P-1 One');
    expect(t).toContain('2 tasks: 1 ready, 1 done');
    const rows = [...d.querySelectorAll('#page tbody tr')].map((r) => r.textContent!);
    expect(rows[0]).toContain('First');
    expect(rows[1]).toContain('Second');
    expect(rows[1]).toContain('depends on P-1/M1');
    expect(d.getElementById('nav-roadmap')!.className).toBe('navlink on');
  });

  it('roadmap detail: a project with 1000 tasks says the counts are cut', async () => {
    const find = Array.from({ length: 1000 }, (_, i) => ({ id: String(i + 1), state: 'done', milestone: null }));
    const { d } = await open('#/roadmap/P-1', { ...RM, 'ledger.projects': [RM['ledger.projects'][0]], 'ledger.find': find });
    expect(text(d)).toContain('1000 or more tasks');
    expect(text(d)).toContain('Without a milestone: 1000 tasks: 1000 done');
  });

  it('roadmap: an unknown project shows the reason under the page title', async () => {
    const { d } = await open('#/roadmap/P-9', { ...ANSWERS, 'ledger.projects': [] });
    expect(d.querySelector('#page h2')!.textContent).toBe('Roadmap');
    expect(text(d)).toContain('no project P-9');
  });

  it('each page shows its title and the CLI command that shows the same, and marks its menu entry', async () => {
    for (const [hash, title, cli] of [['resources', 'Resources', 'kim machines'], ['sessions', 'Sessions', 'kim sessions'], ['dispatcher', 'Dispatcher', 'kim status'], ['health', 'Health', 'kim health'], ['tokens', 'Tokens', 'kim tokens status']] as const) {
      const { d } = await open(`#/${hash}`);
      expect(d.getElementById('view-page')!.hidden).toBe(false);
      expect(d.getElementById('view-board')!.hidden).toBe(true);
      expect(d.querySelector('#page h2')!.textContent).toBe(title);
      expect(d.querySelector('#page .kw-cli')!.textContent).toContain(`Same in the CLI: ${cli}`);
      expect(d.getElementById(`nav-${hash}`)!.className).toBe('navlink on');
      expect(d.getElementById('nav-board')!.className).toBe('navlink');
    }
  });

  it('sessions: one row per active run, with the task link and the warnings', async () => {
    const { d } = await open('#/sessions');
    expect(text(d)).toContain('claude/m (a1)');
    expect(text(d)).toContain('on mac [running]');
    expect(text(d)).toContain('machine unreachable');
    expect(text(d)).toContain('cancel pending');
    expect((d.querySelector('#page a') as HTMLAnchorElement).getAttribute('href')).toBe('#/item/7');
  });

  it('resources: a machine with its resource, the held lease (overdue) and the directive; the same read as the CLI', async () => {
    const { d, calls } = await open('#/resources');
    expect(text(d)).toContain('pc');
    expect(text(d)).toContain('in use');
    expect(text(d)).toContain('overdue');
    expect(text(d)).toContain('free it');
    expect(calls).toEqual(expect.arrayContaining(['resources.machines', 'resources.directives']));
  });

  it('dispatcher: sessions per provider and per machine with the workspace keys, the same answer as kim placement; an old server without the query still shows the page', async () => {
    const { d } = await open('#/dispatcher');
    expect(d.querySelector('#page .kw-cli')!.textContent).toContain('kim status, kim placement');
    const t = text(d);
    expect(t).toContain('Sessions per provider');
    expect(t).toContain('claude');
    expect(t).toContain('P-acme-* -> workspace-p4');
    expect(t).toContain('1 (default)');
    expect(t).toContain('this machine');
    const old = await open('#/dispatcher', ANSWERS, ['dispatcher.placement']);
    expect(text(old.d)).toContain('Sessions per provider');
    expect(text(old.d)).toContain('Not read.');
    expect(text(old.d)).toContain('Tasks per state');
  });

  it('dispatcher, health and tokens show their numbers', async () => {
    const a = await open('#/dispatcher');
    expect(text(a.d)).toContain('pid 42');
    expect(text(a.d)).toContain('Active runs');
    expect(text(a.d)).toContain('12 s');
    const b = await open('#/health');
    expect(text(b.d)).toContain('yellow');
    expect(text(b.d)).toContain('ledger.x');
    const c = await open('#/tokens');
    expect(text(c.d)).toContain('main');
    expect(text(c.d)).toContain('10%');
  });

  it('shows an empty state without accounts or runs, and keeps the board and the notifier route working', async () => {
    const e = await open('#/tokens', { ...ANSWERS, 'tokens.status': [] });
    expect(text(e.d)).toContain('No accounts in the settings');
    const s = await open('#/sessions', { ...ANSWERS, 'sessions.active': [] });
    expect(text(s.d)).toContain('No run is active');
    const b = await open('');
    expect(b.d.getElementById('view-board')!.hidden).toBe(false);
    expect(b.d.getElementById('nav-board')!.className).toBe('navlink on');
    const i = await open('#/item/7');
    expect(i.d.getElementById('view-item')!.hidden).toBe(false);
  });

  it('a failed page query shows its reason under the page title, never the page before; a page that did not change keeps the focus', async () => {
    const { dom, d } = await open('#/resources', ANSWERS, ['health.report']);
    expect(d.querySelector('#page h2')!.textContent).toBe('Resources');
    dom.window.location.hash = '#/health';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.querySelector('#page h2')!.textContent).toBe('Health');
    expect(d.querySelector('#page .kw-cli')!.textContent).toContain('kim health');
    expect(text(d)).toContain('boom health.report');
    expect(text(d)).not.toContain('pc.editor');
    // a page that is the same on the next refresh is not redrawn: the focused link stays
    dom.window.location.hash = '#/sessions';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    const link = d.querySelector('#page a') as HTMLAnchorElement;
    link.focus();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.activeElement).toBe(link);
    expect(d.querySelector('#page a')).toBe(link);
  });

  it('tables carry table roles and the full run id is shown', async () => {
    const { d } = await open('#/sessions');
    expect(d.querySelector('#page table')!.getAttribute('role')).toBe('table');
    expect(d.querySelector('#page td')!.getAttribute('role')).toBe('cell');
    expect(text(d)).toContain('run-0001abcd');
  });
});
