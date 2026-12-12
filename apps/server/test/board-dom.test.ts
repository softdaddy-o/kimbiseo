import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The board screen in a DOM with a fake server: toolbar controls, grouping, search, filters, the saved view, and that a refresh never takes the focus from the search box.

const T = (id: string, title: string, state: string, project: string | null, priority: number, updatedAt: string) => ({ id, title, state, project, priority, updatedAt, createdAt: updatedAt, rev: 1 });
const TASKS = [
  T('1', 'Fix login page', 'running', 'web', 5, '2026-12-10T10:00:00.000Z'),
  T('2', 'Write the docs', 'ready', 'docs', 9, '2026-12-09T10:00:00.000Z'),
  T('3', 'Deploy server', 'waiting', 'web', 5, '2026-12-11T10:00:00.000Z'),
  T('4', 'Loose idea', 'backlog', null, 0, '2026-11-01T10:00:00.000Z'),
];
const opened: JSDOM[] = [];
const errors: string[] = [];
afterEach(() => {
  for (const d of opened.splice(0)) d.window.close();
  expect(errors.splice(0)).toEqual([]);
});

const PROGRESS2 = { schema: 'kim.report.progress/2', at: '2026-12-12T00:00:00.000Z', partial: false, warnings: [], machines: [], now: { runs: { total: 0, rows: [] }, empty: null }, next: { queue: { total: 0, rows: [] }, wakes: { total: 0, rows: [] }, waits: { total: 0, rows: [] } }, blocked: { total: 0, rows: [] }, held: { total: 0, groups: [], rows: { total: 0, rows: [] } },
  owner: { submit: { total: 0, rows: [] }, outside: { total: 2, rows: [{ change: '73600', description: 'a', files: 1, link: null, registered: false, taskId: null, workspace: 'ws' }, { change: '73601', description: 'b', files: 1, link: null, registered: false, taskId: null, workspace: 'ws' }] }, review: { total: 1, rows: [{ askId: 'a', taskId: '1', title: 'Fix login page', summary: null, since: '2026-12-12T00:00:00.000Z', options: [], state: 'running' }] }, decide: { total: 0, rows: [] }, act: { total: 0, rows: [] } } };
function boot(tasks = TASKS, saved?: object, progress: unknown = PROGRESS2) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e.message)));
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { server: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://page.invalid/',
    beforeParse(win) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      if (saved) win.localStorage.setItem('kim.boardView', JSON.stringify(saved));
      (win as any).fetch = async (path: string, init: { body: string }) => {
        const op = path.split('/').pop() as string;
        const req = JSON.parse(init.body);
        let res: unknown = [];
        if (op === 'find') res = req.states.includes('done') ? [] : tasks;
        else if (op === 'reportProgress') { if (progress === 'fail') return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom' } }) }; res = progress; }
        else if (op === 'get') res = tasks.find((t) => t.id === req.id) ?? null;
        return { ok: true, status: 200, json: async () => ({ ok: true, res }) };
      };
    },
  });
  opened.push(dom);
  return dom;
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function signIn(dom: JSDOM) {
  const d = dom.window.document;
  (d.getElementById('token') as HTMLInputElement).value = 'tok';
  d.getElementById('login-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await tick();
}
const cards = (d: Document) => [...d.querySelectorAll('#board a.card')].map((a) => a.querySelector('.ct')!.textContent);
const groups = (d: Document) => [...d.querySelectorAll('#board .kw-group__name')].map((n) => n.textContent);
const change = (dom: JSDOM, el: Element, value: string) => { (el as HTMLSelectElement).value = value; el.dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
const typeInto = (dom: JSDOM, el: Element, value: string) => { (el as HTMLInputElement).value = value; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
const select = (d: Document, label: string) => [...d.querySelectorAll('.kw-field')].find((f) => f.querySelector('.kw-label')?.textContent === label)!.querySelector('select')!;
const press = (d: Document, name: string, label: string) => ([...d.querySelectorAll(`[aria-label="${name}"] button`)].find((b) => b.textContent === label) as HTMLButtonElement);

describe('the board screen', () => {
  it('shows the tasks in state columns by default, newest change first, with the controls in place', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    expect(groups(d)).toEqual(['For you', 'Next', 'Running', 'Waiting', 'Held', 'Backlog', 'Done (recent)']);
    expect(cards(d)).toEqual(['#2 Write the docs', '#1 Fix login page', '#3 Deploy server', '#4 Loose idea']);
    expect(d.querySelector('.kw-count')!.textContent).toBe('4 tasks');
    expect(d.querySelector('[role="search"]')).not.toBeNull();
    expect(d.getElementById('board')!.className).toContain('kw-board--columns');
  });

  it('opens with a one-glance head: the status line and the key numbers, and a number shows only its column until pressed again', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    const head = d.getElementById('board-head')!;
    // the owner's number is the report's (two change lists and one result), one source for both pages
    expect(head.querySelector('.kw-status')!.textContent).toBe('3 for you, 1 running, 1 next in line, 1 waiting or held.');
    const kpis = [...head.querySelectorAll('button.kw-kpi')] as HTMLButtonElement[];
    expect(kpis.map((k) => k.textContent)).toEqual(['3For you', '1Running', '1Next', '1Waiting', '0Held']);
    expect(kpis.map((k) => k.getAttribute('aria-pressed'))).toEqual([null, 'false', 'false', 'false', 'false']);
    kpis[1].focus();
    kpis[1].click();
    expect(cards(d)).toEqual(['#1 Fix login page']);
    expect(d.activeElement!.textContent).toBe('1Running'); // the focus stays on the pressed number
    const again = [...d.querySelectorAll('#board-head button.kw-kpi')] as HTMLButtonElement[];
    expect(again[1].getAttribute('aria-pressed')).toBe('true');
    expect(head.querySelector('.kw-status')!.textContent).toBe('3 for you, 1 running, 1 next in line, 1 waiting or held.'); // the head counts every task, not the filtered ones
    again[1].click();
    expect(cards(d)).toHaveLength(4);
    expect((d.querySelector('#board-head button.kw-kpi[aria-pressed="true"]'))).toBeNull();
  });

  it('shows ? for the owner when the report cannot be read, never a smaller count of its own, and the owner number opens the report', async () => {
    const dom = boot(TASKS, undefined, 'fail');
    await signIn(dom);
    const d = dom.window.document;
    const head = d.getElementById('board-head')!;
    expect(head.querySelector('.kw-status')!.textContent).toBe('Your to-do could not be read, 1 running, 1 next in line, 1 waiting or held.');
    const mine = head.querySelector('button.kw-kpi') as HTMLButtonElement;
    expect(mine.textContent).toBe('?For you');
    mine.click();
    expect(dom.window.location.hash).toBe('#/report');
  });

  it('forgets the owner number at sign-out: the next sign-in asks the report again and never shows the old number', async () => {
    const doc = JSON.parse(JSON.stringify(PROGRESS2));
    const dom = boot(TASKS, undefined, doc);
    await signIn(dom);
    const d = dom.window.document;
    const mine = () => (d.querySelector('#board-head button.kw-kpi') as HTMLButtonElement).textContent;
    expect(mine()).toBe('3For you');
    (d.getElementById('forget') as HTMLButtonElement).click();
    doc.owner.outside = { total: 0, rows: [] }; // the next account: only the result waits
    await signIn(dom);
    expect(mine()).toBe('1For you');
  });

  it('shows the kim ls command of the current view', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    expect(d.querySelector('.kw-toolbar .kw-cli')!.textContent).toBe('Same in the CLI: kim ls --state backlog,ready,running,waiting,held --limit 1000, kim ls --state done --recent 20');
    typeInto(dom, d.querySelector('input[type=search]')!, 'web');
    change(dom, select(d, 'Sort by'), 'priority');
    expect(d.querySelector('.kw-toolbar .kw-cli')!.textContent).toBe('Same in the CLI: kim ls --state backlog,ready,running,waiting,held --limit 1000 --search web --sort priority, kim ls --state done --recent 20 --search web --sort priority');
  });

  it('searches by number, title or project while typing, and says how many match; clearing brings everything back', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    const box = d.querySelector('input[type=search]')!;
    typeInto(dom, box, 'web');
    expect(cards(d)).toEqual(['#1 Fix login page', '#3 Deploy server']);
    expect(d.querySelector('.kw-count')!.textContent).toBe('Showing 2 of 4 tasks');
    typeInto(dom, box, '#4');
    expect(cards(d)).toEqual(['#4 Loose idea']);
    typeInto(dom, box, 'nothing like it');
    expect(d.querySelector('.kw-empty')!.textContent).toContain('No task matches');
    (d.querySelector('.kw-search__clear') as HTMLButtonElement).click();
    expect(cards(d)).toHaveLength(4);
  });

  it('groups by project and by priority, and sorts inside the groups', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    change(dom, select(d, 'Group by'), 'project');
    expect(groups(d)).toEqual(['docs', 'web', 'No project']);
    change(dom, select(d, 'Sort by'), 'title');
    press(d, 'Sort direction', 'Low to high').click();
    expect(cards(d)).toEqual(['#2 Write the docs', '#3 Deploy server', '#1 Fix login page', '#4 Loose idea']);
    change(dom, select(d, 'Group by'), 'priority');
    expect(groups(d)).toEqual(['Priority 9', 'Priority 5', 'Priority 0']);
  });

  it('filters by state chip, project and priority, and clears them with one button', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    const chip = [...d.querySelectorAll('.kw-chip')].find((c) => c.firstChild!.textContent === 'Running') as HTMLButtonElement;
    expect(chip.lastChild!.textContent).toBe('1');
    chip.click();
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(cards(d)).toEqual(['#1 Fix login page']);
    chip.click();
    change(dom, select(d, 'Project'), '+web');
    expect(cards(d)).toEqual(['#1 Fix login page', '#3 Deploy server']);
    change(dom, select(d, 'Priority at least'), '5');
    expect(cards(d)).toHaveLength(2);
    const reset = [...d.querySelectorAll('.kw-toolbar__foot button')][0] as HTMLButtonElement;
    expect(reset.hidden).toBe(false);
    reset.click();
    expect(cards(d)).toHaveLength(4);
    expect(reset.hidden).toBe(true);
  });

  it('keeps the view in this browser: the next load starts with it, and a damaged saved view falls back to the default', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    change(dom, select(d, 'Group by'), 'project');
    typeInto(dom, d.querySelector('input[type=search]')!, 'docs');
    const saved = JSON.parse(dom.window.localStorage.getItem('kim.boardView')!);
    expect(saved).toEqual({ layout: 'columns', groupBy: 'project', sortBy: 'updated', dir: 'desc' }); // filters and search are not kept
    const again = boot(TASKS, { ...saved, q: 'docs', project: 'docs', states: ['done'] }); // even an old stored filter is ignored
    await signIn(again);
    expect(groups(again.window.document)).toEqual(['docs', 'web', 'No project']);
    expect((again.window.document.querySelector('input[type=search]') as HTMLInputElement).value).toBe('');
    const broken = boot(TASKS, { groupBy: 42, states: 'x' });
    await signIn(broken);
    expect(groups(broken.window.document)[0]).toBe('For you');
  });

  it('a refresh keeps the typed search and the focus in the box, and redraws the new data', async () => {
    const tasks = [...TASKS];
    const dom = boot(tasks);
    await signIn(dom);
    const d = dom.window.document;
    const box = d.querySelector('input[type=search]') as HTMLInputElement;
    box.focus();
    typeInto(dom, box, 'deploy');
    tasks.push(T('5', 'Deploy docs', 'ready', 'docs', 1, '2026-12-12T00:00:00.000Z'));
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.activeElement).toBe(box);
    expect(box.value).toBe('deploy');
    expect(cards(d)).toEqual(['#5 Deploy docs', '#3 Deploy server']);
  });

  it('a refresh keeps the focus on a group header and does not write an unchanged count again', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    const head = d.querySelector('.kw-group__head') as HTMLButtonElement;
    head.focus();
    const key = head.getAttribute('data-fk');
    let writes = 0;
    new dom.window.MutationObserver(() => writes++).observe(d.querySelector('.kw-count')!, { childList: true, characterData: true, subtree: true });
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.activeElement).not.toBe(head);
    expect(d.activeElement!.getAttribute('data-fk')).toBe(key);
    expect(writes).toBe(0);
  });

  it('chips are named with their count and the search box takes at most 200 characters', async () => {
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    expect([...d.querySelectorAll('.kw-chip')].map((c) => c.getAttribute('aria-label'))).toContain('Running, 1');
    expect(d.querySelector('input[type=search]')!.getAttribute('maxlength')).toBe('200');
  });

  it('has a list layout, collapses a group on its header and offers "show more" past a page of cards', async () => {
    const many = Array.from({ length: 45 }, (_, i) => T(String(100 + i), `Task ${i}`, 'ready', 'p', 1, `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`));
    const dom = boot(many);
    await signIn(dom);
    const d = dom.window.document;
    expect(cards(d)).toHaveLength(40);
    const more = d.querySelector('.kw-group__more') as HTMLButtonElement;
    expect(more.textContent).toBe('Show 5 more');
    more.click();
    expect(cards(d)).toHaveLength(45);
    press(d, 'Layout', 'List').click();
    expect(d.getElementById('board')!.className).toContain('kw-board--list');
    const head = [...d.querySelectorAll('.kw-group__head')].find((h) => h.textContent!.includes('Next')) as HTMLButtonElement;
    head.click();
    expect(cards(d)).toHaveLength(0);
    expect([...d.querySelectorAll('.kw-group__head')].find((h) => h.textContent!.includes('Next'))!.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows an empty board with a hint, and the notifier link #/item/<n> still opens the task', async () => {
    const empty = boot([]);
    await signIn(empty);
    expect(empty.window.document.querySelector('.kw-empty')!.textContent).toContain('No tasks yet');
    const dom = boot();
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/3';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.getElementById('view-item')!.hidden).toBe(false);
    expect(d.getElementById('item')!.textContent).toContain('Deploy server');
  });
});
