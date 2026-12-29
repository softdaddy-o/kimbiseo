import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { machineLines } from '@kimbiseo/reports';
import { chatPageHtml } from '../src/chat-page.js';

// The module pages in a DOM with a fake server: routes, the nav, the "Same in the CLI" line, and one table per page.

const ANSWERS: Record<string, unknown> = {
  'sessions.active': [{ id: 'run-0001abcd', taskId: '7', status: 'running', provider: 'claude', model: 'm', account: 'a1', machine: 'mac', step: 'running', startedAt: '2026-12-12T00:00:00Z', reservedAt: '2026-12-12T00:00:00Z', heartbeatAt: null, pendingCancel: true, linkState: 'unreachable' }],
  'dispatcher.status': { activeRuns: 1, ready: 2, running: 3, inconsistencies: [{ row: 'r1', taskId: '9', runId: null, ageSec: 12.4, assignmentId: null }] },
  'dispatcher.placement': { providers: [{ id: 'claude', maxRuns: 3, live: 2 }, { id: 'codex', maxRuns: null, live: 0 }], machines: [{ id: 'pc', local: true, via: null, maxRuns: null, effectiveMax: null, live: 2, workspaces: [{ key: 'P-acme-*', plugin: 'workspace-p4' }, { key: '*', plugin: 'workspace-none' }] }, { id: 'mac', local: false, via: 'link-ssh', maxRuns: null, effectiveMax: 1, live: 0, workspaces: [] }] },
  'server.info': { pid: 42, version: '0.0.0', startedAt: '2026-12-12T00:00:00Z', rounds: 5, roundErrors: 0, lastRoundMs: 100, roundP95Ms: 200, draining: false },
  'health.report': { overall: { level: 'yellow', score: 80 }, computedAt: '2026-12-12T00:00:00Z', modules: { ledger: { level: 'green', score: 100, signals: [{ id: 'ledger.x', level: 'green', value: 1.234, unit: 'n', note: null }] } } },
  'tokens.status': [{ account: 'main', provider: 'claude', status: 'available', ceilingPct: 100, windows: [{ kind: '5h', state: 'measured', usedPct: 10.04, heldPct: 0, headroomPct: 89.96, resetAt: null, source: 'manual' }] }],
  'resources.machines': [{ id: 'pc', resources: [{ id: 'pc.editor', kind: 'editor', machine: null, present: true, available: false, busyReason: 'in use', observedAt: null }], held: [{ id: 'l1', resourceId: 'pc.editor', state: 'granted', holder: 'sess', taskId: '7', grantedAt: '2026-12-12T00:00:00Z', requestedAt: '2026-12-12T00:00:00Z', expiresAt: '2020-01-01T00:00:00Z', dueAt: '2020-01-01T00:00:00Z' }], queued: [] }],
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
  const posts: { key: string; body: any }[] = [];
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { dispatcher: 1, tokens: 1, resources: 1, server: 1, health: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${hash}`,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      (win as any).fetch = async (path: string, init?: { body?: string }) => {
        const [, , mod, , op] = path.split('/');
        calls.push(`${mod}.${op}`);
        const key = `${mod}.${op}`;
        let sent: any = null;
        try { sent = init?.body ? JSON.parse(init.body) : null; } catch { sent = null; }
        posts.push({ key, body: sent });
        if (typeof answers[key] === 'function') return { ok: true, status: 200, json: async () => ({ ok: true, res: (answers[key] as (b: any) => unknown)(sent) }) };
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
  return { dom, d, calls, posts };
}
const ROADMAP_FIND = [{ id: '5', state: 'done', milestone: 'P-1/M1' }, { id: '6', state: 'ready', milestone: 'P-1/M1' }];
/** Day and clock time where the reader is. */
const localTime = (iso: string): string => { const t = new Date(iso); const p = (n: number) => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`; };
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
    const chip = [...d.querySelectorAll('.kw-chip')].find((b) => b.textContent!.startsWith('Retired')) as HTMLButtonElement;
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

  describe('inline text edits (web-edit.md)', () => {
    const button = (d: Document, label: string) => [...d.querySelectorAll('#page button')].find((b) => b.getAttribute('aria-label') === label) as HTMLButtonElement;
    const submit = (dom: JSDOM, form: Element) => form.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    const editProject = (answer: (b: any) => unknown) => ({ ...RM, 'ledger.editProject': answer });

    it('a milestone goal is edited with Save: editMilestone gets the stored text as expect and the new one as set; Escape and Cancel write nothing', async () => {
      const { dom, d, posts } = await open('#/roadmap/P-1', editProject(() => ({ ok: true, id: 'x', changed: [] })));
      const edit = button(d, 'Edit milestone goal P-1/M1');
      expect(edit).toBeDefined();
      edit.click();
      const box = d.querySelector('#page .kw-editform textarea') as HTMLTextAreaElement;
      expect(box.value).toBe('g');
      box.value = 'g2';
      box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      // Escape ends the editor, nothing was sent
      box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(d.querySelector('#page .kw-editform')).toBeNull();
      expect(posts.filter((p) => p.key === 'ledger.editMilestone')).toHaveLength(0);
      button(d, 'Edit milestone goal P-1/M1').click();
      const box2 = d.querySelector('#page .kw-editform textarea') as HTMLTextAreaElement;
      expect(box2.value).toBe('g');
      box2.value = 'g2';
      box2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      submit(dom, d.querySelector('#page .kw-editform')!);
      await tick();
      const sent = posts.filter((p) => p.key === 'ledger.editMilestone');
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body.id).toBe('P-1/M1');
      expect(sent[0]!.body.actor).toBe('user');
      expect(sent[0]!.body.expect).toEqual({ goal: 'g' });
      expect(sent[0]!.body.set).toEqual({ goal: 'g2' });
      expect(typeof sent[0]!.body.commandId).toBe('string');
    });

    it('an unchanged text is not sent', async () => {
      const { dom, d, posts } = await open('#/roadmap/P-1', editProject(() => ({ ok: true, id: 'x', changed: [] })));
      button(d, 'Edit project title P-1').click();
      submit(dom, d.querySelector('#page .kw-editform')!);
      await tick();
      expect(posts.filter((p) => p.key === 'ledger.editProject')).toHaveLength(0);
      expect(d.querySelector('#page .kw-editform')).toBeNull();
    });

    it('a stale answer keeps the draft, shows the stored text, and the next Save expects the stored text', async () => {
      let n = 0;
      const { dom, d, posts } = await open('#/roadmap/P-1', editProject(() => (++n === 1 ? { ok: false, reason: 'stale', state: null, rev: null, current: { title: 'Other' } } : { ok: true, id: 'P-1', changed: ['title'] })));
      button(d, 'Edit project title P-1').click();
      const input = d.querySelector('#page .kw-editform input') as HTMLInputElement;
      input.value = 'Mine';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      submit(dom, d.querySelector('#page .kw-editform')!);
      await tick();
      expect(d.querySelector('#page .kw-editform')!.textContent).toContain('Changed meanwhile');
      expect(d.querySelector('#page .kw-editform pre')!.textContent).toBe('Other');
      expect((d.querySelector('#page .kw-editform input') as HTMLInputElement).value).toBe('Mine');
      submit(dom, d.querySelector('#page .kw-editform')!);
      await tick();
      const sent = posts.filter((p) => p.key === 'ledger.editProject');
      expect(sent).toHaveLength(2);
      expect(sent[0]!.body.expect).toEqual({ title: 'One' });
      expect(sent[1]!.body.expect).toEqual({ title: 'Other' });
      expect(sent[1]!.body.set).toEqual({ title: 'Mine' });
      expect(sent[1]!.body.commandId).not.toBe(sent[0]!.body.commandId);
    });

    it('a refusal is shown and the editor stays open with the draft', async () => {
      const { dom, d } = await open('#/roadmap/P-1', editProject(() => ({ ok: false, reason: 'not-owner', state: null, rev: null })));
      button(d, 'Edit project text P-1').click();
      const box = d.querySelector('#page .kw-editform textarea') as HTMLTextAreaElement;
      box.value = 'new text';
      box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      submit(dom, d.querySelector('#page .kw-editform')!);
      await tick();
      expect(d.querySelector('#page .kw-editform .note')!.textContent).toContain('not-owner');
      expect((d.querySelector('#page .kw-editform textarea') as HTMLTextAreaElement).value).toBe('new text');
    });

    it('an open editor survives a refresh with its draft', async () => {
      const { dom, d } = await open('#/roadmap/P-1', editProject(() => ({ ok: true, id: 'x', changed: [] })));
      button(d, 'Edit project text P-1').click();
      const box = d.querySelector('#page .kw-editform textarea') as HTMLTextAreaElement;
      box.value = 'draft';
      box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      await tick();
      expect((d.querySelector('#page .kw-editform textarea') as HTMLTextAreaElement).value).toBe('draft');
    });
  });

  const L = (rows: unknown[]) => ({ total: rows.length, rows });
  const PROGRESS = {
    schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [],
    now: { runs: L([{ runId: 'r1', taskId: '7', title: 'Run me', kind: 'work', worker: { kind: 'kimbiseo', id: 'kim', actor: 'kimbiseo:auto' }, machine: 'pc', since: '2026-12-11T23:00:00.000Z', overdue: false }]), empty: null },
    next: { queue: L([]), wakes: L([]), waits: L([]) },
    owner: { submit: L([]), review: L([]), decide: L([{ askId: 'a', taskId: '8', title: 'Blocked', state: 'waiting', kind: 'decision', question: 'Which way?', options: [], since: '2026-12-11T00:00:00Z' }]), act: L([]) },
    blocked: L([{ taskId: '8', title: 'Blocked', kind: 'passed-over', reason: 'The machine is at its limit of live runs.', since: null, next: { code: 'each-round', at: null } }]),
    held: { total: 0, groups: [], rows: L([]) },
    projects: L([{ id: 'P-1', title: 'One', milestones: { done: 1, total: 2 }, current: { id: 'P-1/M2', order: 2, title: 'Second', status: 'active' }, next: null, running: L([{ id: '7', title: 'Run me', state: 'running', priority: 1 }]), candidates: L([]), blocked: L([]), recent: L([]) }]),
    projectProgress: L([{ id: 'P-1', title: 'One', status: 'active', group: 'Work', groupRank: 0, rank: 1, milestones: { done: 1, total: 2 }, current: { id: 'P-1/M2', order: 2, title: 'Second', status: 'active' }, counts: { backlog: 0, ready: 0, running: 1, waiting: 1, held: 0, done: 3 }, top: L([{ taskId: '7', title: 'Run me', priority: 1, state: 'running', stateLabel: 'Running' }]) }]),
    machines: [{ id: 'pc', resources: L([{ id: 'gpu', kind: 'gpu', present: true, available: true, busyReason: null, observedAt: '2026-12-11T23:00:00.000Z' }]), held: L([]), queued: L([]) }],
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
    // the CLI sections in order; a section of one list counts it, a section of several lists counts each list under its label
    expect([...d.querySelectorAll('#page .kw-sec__title')].map((x) => x.textContent)).toEqual(['Running now', 'Next', 'Waiting on the owner', 'Stuck', 'Held', 'Projects', 'All projects', 'Machines']);
    expect([...d.querySelectorAll('#page .kw-sec__n')].map((x) => x.textContent)).toEqual(['1', '', '', '1', '0', '1 of 1', '1', '1']);
    expect((d.getElementById('rp-projects') as HTMLDetailsElement).open).toBe(true); // all projects is open by default
    expect((d.getElementById('rp-busy') as HTMLDetailsElement).open).toBe(false);
    expect((d.getElementById('rp-now') as HTMLDetailsElement).open).toBe(true);
    expect((d.getElementById('rp-next') as HTMLDetailsElement).open).toBe(false);
    expect([...d.getElementById('rp-next')!.querySelectorAll('.kw-sub')].map((x) => x.textContent)).toEqual(['Ready queue0', 'Scheduled wakes0', 'Waits0']);
    expect(d.getElementById('rp-now')!.textContent).toContain('Run me');
    expect(d.getElementById('rp-now')!.textContent).toContain('on pc');
    expect(d.getElementById('rp-now')!.querySelector('.kw-who')!.textContent).toContain('KimBiseo');
    expect(d.getElementById('rp-blocked')!.textContent).toContain('The machine is at its limit of live runs.');
    expect(d.getElementById('rp-blocked')!.textContent).toContain('Tried again every round; it starts when the reason is gone.');
    expect(d.getElementById('rp-owner')!.textContent).toContain('Which way?');
    expect(d.getElementById('rp-held')!.textContent).toContain('0 held: none');
    expect(d.getElementById('rp-machines')!.textContent).toContain('gpu (gpu): free');
    // the CLI has no status line and no key numbers, so the report page has none
    expect(d.querySelector('#page .kw-status')).toBeNull();
    expect(d.querySelector('#page .kw-kpi')).toBeNull();
    // the open or closed state of a section is kept for the next visit
    const next = d.getElementById('rp-next') as HTMLDetailsElement;
    next.open = true; next.dispatchEvent(new dom.window.Event('toggle'));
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

  it('report: a long list shows five rows and opens the rest in place, and says how many the server did not send', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const cl = (n: number) => ({ change: String(73600 + n), description: 'change ' + n, taskId: String(n) });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: 'no-live-run' }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([1, 2, 3, 4, 5, 6, 7].map(cl), 52), review: L([]), decide: L([]), act: L([]) } };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const owner = d.getElementById('rp-owner')!;
    expect(owner.querySelector('.kw-sub')!.textContent).toBe('Change lists registered as ready52');
    expect(owner.querySelectorAll('.kw-sec__body > .kw-row').length).toBe(5);
    expect(owner.querySelector('.kw-sec__body > .kw-row')!.textContent).toContain('73601 change 1');
    const more = owner.querySelector('.kw-more button') as HTMLButtonElement;
    expect(more.textContent).toBe('Show 2 more');
    more.click();
    expect(owner.querySelectorAll('.kw-sec__body > .kw-row').length).toBe(7);
    expect(owner.querySelector('.kw-more')).toBeNull();
    expect(owner.textContent).toContain('and 45 more');
    expect(d.getElementById('rp-now')!.textContent).toContain('None. No KimBiseo run is live.');
  });

  it('report: a list the document does not carry is not read, never none', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: true, warnings: [{ source: 'asks', message: 'down' }],
      next: { queue: L([]) }, owner: { submit: L([]) } };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const now = d.getElementById('rp-now') as HTMLDetailsElement;
    expect(now.querySelector('.kw-sec__n')!.textContent).toBe('?');
    expect(now.open).toBe(false);
    const owner = d.getElementById('rp-owner')!;
    expect([...owner.querySelectorAll('.kw-sub')].map((x) => x.textContent)).toEqual(['Change lists registered as ready0', 'Results waiting for the owner?', 'Questions waiting for the owner?', 'Things only the owner can do?']);
    expect(owner.textContent).toContain('Not read (see warnings)');
    expect(d.getElementById('rp-held')!.textContent).toContain('Not read (see warnings)');
    expect(d.getElementById('rp-machines')!.textContent).toContain('Not read (see warnings)');
  });

  it('report: all projects in the order of the document, one row each with the CLI fields and first open tasks', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const proj = (id: string, group: string, status: string, rank: number, counts: object, top: unknown[], topTotal = top.length) => ({ id, title: 'Title ' + id, group, groupRank: group === 'Work' ? 0 : 1, status, rank, milestones: { done: 1, total: 4 }, current: { id: id + '/M2', order: 2, title: 'Milestone of ' + id, status: 'active' }, counts: { backlog: 0, ready: 0, running: 0, waiting: 0, held: 0, done: 0, ...counts }, top: L(top, topTotal) });
    const t = (taskId: string, state: string, stateLabel: string) => ({ taskId, title: 'Task ' + taskId, state, priority: 500, stateLabel });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([]), review: L([]), decide: L([]), act: L([]) },
      projects: L([{ id: 'P-busy', title: 'Title P-busy', milestones: { done: 1, total: 4 }, current: null, next: null, running: L([{ id: '7', title: 'Task 7', state: 'running', priority: 500 }]), candidates: L([]), blocked: L([]), recent: L([]) }], 4),
      projectProgress: L([
        proj('P-parked', 'Work', 'parked', 1, { held: 1 }, [t('6', 'held', 'Held')]),
        proj('P-busy', 'Work', 'active', 2, { running: 1, held: 4, backlog: 12 }, [t('7', 'running', 'Running'), t('8', 'waiting', 'In review'), t('9', 'held', 'Held')], 17),
        proj('P-small', 'Home', 'active', 1, { ready: 1 }, [t('5', 'ready', 'Ready')]),
        proj('P-empty', 'Home', 'active', 2, {}, []),
      ]) };
    const { dom, d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const sec = d.getElementById('rp-projects')!;
    expect(sec.querySelector('.kw-sec__n')!.textContent).toBe('4');
    // one flat list in the document's order, the group on each row, as the CLI prints it
    expect(sec.querySelector('.kw-sub')).toBeNull();
    expect([...sec.querySelectorAll('.kw-sec__body > a.kw-row')].map((r) => r.getAttribute('href'))).toEqual(['#/roadmap/P-parked', '#/roadmap/P-busy', '#/roadmap/P-small', '#/roadmap/P-empty']);
    const busy = sec.querySelectorAll('.kw-sec__body > a.kw-row')[1];
    for (const s of ['Active', 'Rank 2  P-busy - Work', 'Now: Milestone of P-busy', 'Backlog 12, ready 0, running 1, waiting 0, held 4, done 0', 'Milestones 1/4']) expect(busy.textContent).toContain(s);
    expect(sec.querySelectorAll('.kw-sec__body > a.kw-row')[0].textContent).toContain('Parked');
    const subs = sec.querySelectorAll('.kw-sec__body > .kw-subrows')[1];
    expect([...subs.querySelectorAll('a.kw-row')].map((r) => r.getAttribute('href'))).toEqual(['#/item/7', '#/item/8', '#/item/9']);
    expect(subs.textContent).toContain('In review');
    expect(subs.textContent).toContain('and 14 more tasks that are not done');
    expect(sec.querySelectorAll('.kw-subrows')).toHaveLength(3); // a project with no open task gets no empty task box
    expect(dom.window.localStorage.getItem('kim.reportOpen')).toBeNull();
    // Projects: the busiest ones as the CLI prints them, each with its lists in a disclosure
    const busySec = d.getElementById('rp-busy')!;
    expect(busySec.querySelector('.kw-sec__n')!.textContent).toBe('1 of 4');
    expect(busySec.querySelector('details.kw-fold summary')!.textContent).toBe('Running 1, Candidates 0, Blocked 0, Recent 0');
    expect(busySec.textContent).toContain('and 3 more projects');
  });

  it('report: machines print each list as the CLI does, and a lease time still to come is a clock, never an age', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const later = new Date(Date.now() + 3 * 3600e3).toISOString();
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) }, owner: { submit: L([]), review: L([]), decide: L([]), act: L([]) },
      machines: [{ id: 'pc', resources: L([]), held: L([{ leaseId: 'l1', resourceId: 'editor', holder: 'task:7', taskId: '7', title: 'Bake', grantedAt: null, expiresAt: later, dueAt: later, overdue: false, worker: null }], 3), queued: L([]) }] };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const mt = d.getElementById('rp-machines')!.textContent!;
    expect(mt).toContain('held (3):');
    expect(mt).toContain('queued: none');
    expect(mt).toMatch(/until (\d{1,2}\/\d{1,2} )?\d{1,2}:\d{2}/);
    expect(mt).toContain('and 2 more');
    expect(d.getElementById('rp-now')!.querySelector('.kw-sec__empty')!.textContent).toBe('None.');
  });

  it('report: machines and the no-project row print what the CLI text prints', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const later = new Date(Date.now() + 3 * 3600e3).toISOString();
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) }, owner: { submit: L([]), review: L([]), decide: L([]), act: L([]) },
      projectProgress: L([{ id: null, title: 'Tasks of no project', status: 'none', group: '-', groupRank: 1, rank: null, milestones: { done: 0, total: 0 }, current: null, counts: { backlog: 0, ready: 0, running: 0, waiting: 0, held: 0, done: 2 }, top: L([]) }]),
      machines: [
        { id: 'pc', disks: [{ drive: 'D', freeGiB: 90.04, level: 'yellow', sampledAt: new Date(Date.now() - 120e3).toISOString(), note: null }, { drive: 'E', freeGiB: null, level: 'unknown', sampledAt: '2026-12-11T00:00:00.000Z', note: 'pc E: the last sample is older than 30 minutes' }], resources: L([{ id: 'editor', kind: 'editor', present: true, available: false, busyReason: 'baking', observedAt: '2026-12-12T00:00:00.000Z' }, { id: 'gpu', kind: 'gpu', present: false, available: null, busyReason: null, observedAt: null }]),
          held: L([{ leaseId: 'l1', resourceId: 'editor', holder: 'task:7', taskId: '7', title: 'Bake', grantedAt: null, expiresAt: later, dueAt: later, overdue: false, worker: { kind: 'session', id: 's-1', actor: 'session:s-1' } }], 3),
          queued: L([{ leaseId: 'l2', resourceId: 'editor', holder: 'task:9', taskId: '9', title: 'Next bake', requestedAt: '2026-12-12T00:00:00.000Z', blockedReason: 'editor busy', etaMin: 20 }]) },
        { id: 'mac', resources: L([]), held: L([]), queued: L([]) },
      ] };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const items = [...d.getElementById('rp-machines')!.querySelectorAll('h4, li')].map((x) => x.textContent!);
    // every line the CLI prints for the machines is a line of the page, up to the time (the page shows a clock or an age where the CLI prints the ISO time)
    const cli = machineLines(P2.machines as any).slice(1).map((l: string) => l.trim().replace(/ (until|since|asked) \d{4}-\S+?(,|$)/, ' $1 TIME$2').replace(/OVERDUE since \S+/, 'OVERDUE since TIME').replace(/, sampled [^)]+\)/, ', sampled TIME)')
      .replace('(yellow,', '(Warning,').replace(/\btask:(\d)/g, 'Task #$1').replace('session:s-1', 'Session s-1')); // people and states in words
    const page = items.map((l) => l.replace(/ (until|asked) (\d{1,2}\/\d{1,2} )?(\d{1,2}:\d{2}|[^,]+? ago|just now)(,|$)/, ' $1 TIME$4').replace(/, sampled [^)]+\)/, ', sampled TIME)'));
    expect(page).toEqual(cli);
    expect(page).toContain('disk D: 90 GiB free (Warning, sampled TIME)');
    expect(page).toContain('disk: not measured');
    expect(d.getElementById('rp-machines')!.textContent).toContain('memory: not measured');
    const row = d.getElementById('rp-projects')!.querySelector('a.kw-row, div.kw-row')!;
    expect(row.textContent).toContain('Tasks of no project');
    expect(row.textContent).toContain('-  (no project) - -');
    expect(row.textContent).toContain('none');
  });

  it('report: a task number is always a link to the task, and a change list shows its submit link only when it is http or https', async () => {
    const L = (rows: unknown[], total = rows.length) => ({ total, rows });
    const P2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [],
      now: { runs: L([]), empty: null }, next: { queue: L([]), wakes: L([]), waits: L([]) }, blocked: L([]), held: { total: 0, groups: [], rows: L([]) },
      owner: { submit: L([{ change: '73620', description: 'fix', taskId: '8', link: 'https://swarm/73620' }, { change: '73621', description: 'odd', taskId: '9', link: 'javascript:alert(1)' }, { change: '73622', description: 'none', taskId: null, link: null }]), review: L([]), decide: L([]), act: L([]) } };
    const { d } = await open('#/report', { ...ANSWERS, 'server.reportProgress': P2 });
    const rows = [...d.getElementById('rp-owner')!.querySelectorAll('.kw-sec__body > .kw-row')];
    expect(rows.map((r) => r.tagName)).toEqual(['DIV', 'DIV', 'DIV']);
    expect(rows.map((r) => r.querySelector('.kw-row__id')?.getAttribute('href') ?? null)).toEqual(['#/item/8', '#/item/9', null]);
    const link = rows[0].querySelector('a.kw-row__meta')!;
    expect([link.getAttribute('href'), link.getAttribute('target'), link.textContent]).toEqual(['https://swarm/73620', '_blank', 'https://swarm/73620']);
    expect(rows[1].querySelector('a.kw-row__meta')!.hasAttribute('href')).toBe(false);
    expect(rows[1].textContent).toContain('javascript:alert(1)');
    expect(rows[2].querySelector('a.kw-row__meta')).toBeNull();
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
    expect(t).toContain('2 tasks: Ready 1, Done 1');
    const rows = [...d.querySelectorAll('#page tbody tr')].map((r) => r.textContent!);
    expect(rows[0]).toContain('First');
    expect(rows[1]).toContain('Second');
    expect(rows[1]).toContain('depends on P-1/M1');
    expect(d.getElementById('nav-roadmap')!.className).toBe('navlink on');
  });

  it('roadmap detail: the newest task report is linked with modification and attachment times, and stale is shown', async () => {
    const answers = { ...RM, 'ledger.projects': [RM['ledger.projects'][0]], 'ledger.artifactsList': [{ id: 'r1', taskId: '5', kind: 'report', path: 'report:5/a.md', registeredAt: '2026-12-11T00:00:00Z', meta: { modifiedAt: '2026-12-12T00:00:00Z' } }] };
    const { d } = await open('#/roadmap/P-1', answers);
    const row = [...d.querySelectorAll('#page tbody tr')][0]!;
    const link = [...row.querySelectorAll('a')].find((a) => a.textContent === 'Report') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('#/doc/5/r1');
    expect(row.textContent).toContain('attached after file update');
    expect([...row.querySelectorAll('[title]')].map((x) => x.getAttribute('title'))).toEqual(expect.arrayContaining([localTime('2026-12-12T00:00:00.000Z'), localTime('2026-12-11T00:00:00.000Z')]));
  });

  it('roadmap detail: a project with 1000 tasks says the counts are cut', async () => {
    const find = Array.from({ length: 1000 }, (_, i) => ({ id: String(i + 1), state: 'done', milestone: null }));
    const { d } = await open('#/roadmap/P-1', { ...RM, 'ledger.projects': [RM['ledger.projects'][0]], 'ledger.find': find });
    expect(text(d)).toContain('1000 or more tasks');
    expect(text(d)).toContain('Without a milestone: 1000 tasks: Done 1000');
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
    expect(text(a.d)).toContain('number 42');
    expect(text(a.d)).toContain('Active runs');
    expect(text(a.d)).toContain('12 s');
    const b = await open('#/health');
    expect(text(b.d)).toContain('Warning');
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
