// @ts-expect-error jsdom ships no types here
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The overview page (#/overview) in a DOM with a fake server: what it shows and links, and that nothing personal is on the screen with company work only.

type Any = any;
const NOW = Date.now();
const at = (hours: number): string => new Date(NOW + hours * 3_600_000).toISOString();
const decide = (id: string, o: Any = {}): Any => ({ id: `ask:${id}`, kind: 'decide', fixed: null, question: `Question ${id}?`, title: `Title ${id}`, taskId: '5', project: { id: 'w', title: 'Roadmap w' }, since: at(-3), dueAt: null, overdue: false, ...o });
const road = (id: string, o: Any = {}): Any => ({ id, title: `Roadmap ${id}`, steps: { done: 1, total: 4 }, current: { id: `${id}/M2`, title: `Step of ${id}` }, running: false, latest: null, quiet: o.running !== true, stopped: [], changedAt: at(-1), side: 'company', ...o });
const use = (o: Any = {}): Any => ({ taskId: '7', title: 'Bake the light', holder: 'session:0f8fad5b-d9cb', resources: ['pc.editor'], until: at(2), overdue: false, ...o });
const machine = (id: string, o: Any = {}): Any => ({ id, uses: [], waiting: 0, more: false, ...o });
const document_ = (company: boolean, o: Any = {}): Any => ({
  schema: 'kim.overview/1', at: new Date().toISOString(), view: company ? 'company' : 'all', ready: true, partial: false, warnings: [], rowsLeftOut: company, unknownRoadmaps: false, activityRead: true, notShown: ['work-without-roadmap'],
  decide: company ? [decide('1')] : [decide('1'), decide('2', { question: 'Secret question?', title: 'Secret title' })],
  roadmaps: company ? [road('w', { running: true })] : [road('w', { running: true }), road('home', { title: 'Secret roadmap', side: 'personal' })],
  machines: [machine('pc', { uses: [use()], more: company }), machine('mac')], ...o,
});

const opened: JSDOM[] = [];
const errors: string[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.window.close(); expect(errors.splice(0)).toEqual([]); });
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

interface Server { overview: (company: boolean, req: Any) => Any; fail?: string; hold?: Promise<void> }
async function open(server: Server, hash = '#/overview', stored: Record<string, string> = {}) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Any) => errors.push(String(e.message)));
  const calls: Array<{ key: string; body: Any }> = [];
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { dispatcher: 1, tokens: 1, resources: 1, server: 1, health: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${hash}`,
    beforeParse(win: Any) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      for (const [k, v] of Object.entries(stored)) win.localStorage.setItem(k, v);
      win.fetch = async (path: string, init?: { body?: string }) => {
        const [, , mod, , op] = path.split('/');
        const key = `${mod}.${op}`;
        const body = init?.body ? JSON.parse(init.body) : null;
        calls.push({ key, body });
        if (server.fail) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: server.fail } }) };
        if (key === 'server.overview') { const doc = server.overview(body.company, body); if (server.hold) await server.hold; return { ok: true, status: 200, json: async () => ({ ok: true, res: doc }) }; }
        const asks = [{ id: 'q', kind: 'decision', taskId: '9', question: 'Secret question?', options: ['a'], recommend: 'a', status: 'open', subject: 's', decision: null, createdAt: at(-1), items: null }];
        const res = key === 'ledger.counts' ? { rows: [] } : key === 'ledger.asks' ? asks : key === 'ledger.attention' ? { items: [] } : key === 'server.ownerCards' ? { cards: {}, notes: [] } : [];
        return { ok: true, status: 200, json: async () => ({ ok: true, res }) };
      };
    },
  });
  opened.push(dom);
  const d = dom.window.document;
  (d.getElementById('token') as HTMLInputElement).value = 'tok';
  d.getElementById('login-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await tick();
  const page = () => d.getElementById('page')!;
  const press = (label: string) => [...page().querySelectorAll('button')].find((b) => b.textContent === label)!.click();
  const go = async (to: string) => { dom.window.location.hash = to; await tick(60); };
  /** Every text a person can see: the page without what `hidden` or the company view takes off the screen. */
  const seen = () => {
    const copy = d.body.cloneNode(true) as HTMLElement;
    const company = d.body.classList.contains('kw-company');
    copy.querySelectorAll(`script, style, [hidden]${company ? ', #nav-badge, #answers-open, #flash' : ''}`).forEach((n) => n.remove());
    return `${d.title} ${copy.textContent}`;
  };
  return { dom, d, calls, page, press, go, seen, hrefs: () => [...page().querySelectorAll('a')].map((a) => a.getAttribute('href')) };
}
const plain: Server = { overview: (company) => document_(company) };

describe('the overview page', () => {
  it('shows, filters and sorts roadmap tags and clears a personal filter when switching to company work', async () => {
    const work = road('w', { running: true, tags: ['perf'] });
    const home = road('home', { tags: ['private tag'], side: 'personal' });
    const p = await open({ overview: (company, req) => document_(company, {
      roadmapTags: company ? ['perf'] : ['perf', 'private tag'],
      roadmaps: company ? [work] : [work, home].filter((r) => !req.tag || r.tags.includes(req.tag)),
    }) });
    const change = async (control: string, value: string) => {
      const select = p.page().querySelector<HTMLSelectElement>(`[data-ov-control="${control}"]`)!;
      select.value = value;
      select.dispatchEvent(new p.dom.window.Event('change', { bubbles: true }));
      await tick();
    };
    expect(p.page().querySelector('.kw-ov-tags')).toBeNull();
    await change('show', 'show');
    expect(p.page().querySelector('.kw-ov-tags')!.textContent).toBe('perf');
    await change('tag', 'private tag');
    expect(p.hrefs()).toContain('#/roadmap/home');
    expect(p.hrefs()).not.toContain('#/roadmap/w');
    await change('sort', 'tag');
    expect(p.calls.filter((c) => c.key === 'server.overview').at(-1)?.body).toEqual({ company: false, tag: 'private tag', sort: 'tag' });
    expect(p.page().textContent).toContain("kim overview --tag 'private tag' --sort tag --show-tags");
    p.press('Company work only');
    await tick();
    expect(p.calls.filter((c) => c.key === 'server.overview').at(-1)?.body).toEqual({ company: true, sort: 'tag' });
    expect(p.page().textContent).not.toContain('private tag');
    expect(p.page().textContent).toContain('kim overview --company --sort tag --show-tags');
    expect(p.hrefs()).toContain('#/roadmap/w');
  });

  it('stands first in the menu, and the start page stays the board', async () => {
    const p = await open(plain, '');
    expect(p.d.querySelector('#nav a')!.getAttribute('href')).toBe('#/overview');
    expect(p.d.getElementById('view-board')!.hidden).toBe(false);
    expect(p.calls.some((c) => c.key === 'server.overview')).toBe(false);
  });

  it('shows what is decided, the roadmaps and the machines, each with its link, and has nothing to answer or type', async () => {
    const p = await open(plain);
    const text = p.page().textContent!;
    for (const x of ['Question 1?', 'Decision', 'Roadmap w', 'Work is running', 'Now: Step of w', '1 of 4 steps done', 'Bake the light', 'editor', 'No KimBiseo reservation', 'Not shown here: work without an active roadmap.']) expect(text).toContain(x);
    expect(p.hrefs()).toEqual(['#/todo/ask%3A1', '#/todo/ask%3A2', '#/item/7', '#/roadmap/w', '#/roadmap/home']);
    expect(p.page().querySelectorAll('input, textarea, form')).toHaveLength(0);
    expect([...p.page().querySelectorAll('button')].map((b) => b.textContent)).toEqual(['All work', 'Company work only']);
    expect(p.page().querySelector('details.kw-ov-rest summary')!.textContent).toBe('1 roadmaps without work or a new entry for a day');
  });

  it('a question for values is not called a plan to approve; an unknown group and a time that is over are named', async () => {
    const p = await open({ overview: (c) => document_(c, {
      decide: [decide('v', { kind: 'answer', fixed: 'values', question: null }), decide('p', { kind: 'answer', fixed: 'plan', question: null }), decide('late', { dueAt: at(-1), overdue: true })],
      roadmaps: [road('x', { running: null, quiet: null, stopped: null, side: 'unknown', current: null })],
      machines: [machine('pc', { uses: [use({ taskId: null, title: null, holder: 'person:anna', resources: ['pc', 'pc.editor'], overdue: true, until: at(-1) })], waiting: 2 })],
    }) });
    const rows = [...p.page().querySelectorAll('.kw-ov-row')].map((r) => r.textContent!);
    expect(rows[0]).toContain('Specification gap');
    expect(rows[0]).toContain('A plan needs your answers.');
    expect(rows[1]).toContain('The plan is ready. Do you approve it?');
    expect(rows[1]).toContain('Title p');
    expect(rows[1]).toContain('Plan to approve');
    expect(rows[2]).toContain('Was due');
    expect(rows[4]).toContain('Group unknown');
    expect(rows[4]).toContain('No open step');
    expect(p.page().querySelector('details.kw-ov-rest')).toBeNull(); // what runs is not known: nothing is folded away as not running
    for (const x of ['anna', 'the whole machine', 'Should have ended', '2 requests wait for it']) expect(rows[3]).toContain(x);
  });

  it('the newest entry and the stopped work of a roadmap are shown with their reason; such a roadmap is not folded away', async () => {
    const p = await open({ overview: (c) => document_(c, { roadmaps: [
      road('a', { quiet: false, latest: { taskId: '8', title: 'Write the guide', at: at(-2), line: 'Draft two is ready' } }),
      road('b', { stopped: [{ taskId: '9', title: 'Old test', words: { key: 'waiting — {what}', vals: { what: 'the lab' } }, text: 'x' }, { taskId: '10', title: 'Other', words: null, text: null }] }),
      road('c'),
    ] }) });
    const text = p.page().textContent!;
    for (const x of ['Draft two is ready', 'Newest entry 2 h ago', 'Stopped work: 2', 'Old test', 'the lab', 'The reason is on the page of the task.', '1 roadmaps without work or a new entry for a day']) expect(text).toContain(x);
    expect(p.hrefs()).toEqual(expect.arrayContaining(['#/item/8', '#/item/9', '#/item/10']));
    expect(p.page().querySelector('details.kw-ov-rest')!.textContent).toContain('Roadmap c');
    expect(p.page().querySelector('details.kw-ov-rest')!.textContent).not.toContain('Roadmap b');
  });

  it('the roadmaps stand in the order of the document, and with company work only no entry of a personal one is on the screen', async () => {
    const wrote = (id: string, hours: number, line: string, o: Any = {}) => road(id, { quiet: false, latest: { taskId: id, title: id, at: at(hours), line }, ...o });
    const rows = [wrote('home', -1, 'Secret entry', { title: 'Secret roadmap', side: 'personal' }), wrote('v', -2, 'Second entry'), wrote('w', -5, 'First entry')];
    const p = await open({ overview: (c) => document_(c, { roadmaps: c ? rows.slice(1) : rows }) });
    const shown = () => [...p.page().querySelectorAll('.kw-ov-new__line')].map((x) => x.textContent);
    expect(shown()).toEqual(['Secret entry', 'Second entry', 'First entry']);
    p.press('Company work only');
    await tick();
    expect(shown()).toEqual(['Second entry', 'First entry']);
    expect(p.seen()).not.toContain('Secret');
  });

  it('a part that could not be read says so and is not shown as empty', async () => {
    const p = await open({ overview: (c) => document_(c, { decide: null, partial: true, warnings: [{ source: 'ledger.todo', message: 'boom at a secret place' }] }) });
    expect(p.page().textContent).toContain('This part could not be read.');
    expect(p.page().textContent).toContain('Not everything could be read, so rows can be missing: what you decide');
    expect(p.page().textContent).not.toContain('Nothing waits for you.');
    expect(p.page().textContent).not.toContain('boom');
  });

  it('a redraw keeps the open fold and the focus; the document is read again after another page was open', async () => {
    let n = 1;
    const p = await open({ overview: (c) => document_(c, { decide: [decide(String(n))] }) });
    (p.page().querySelector('details.kw-ov-rest') as HTMLDetailsElement).open = true;
    await tick();
    n = 2;
    await p.go('#/board');
    await p.go('#/overview');
    expect(p.page().textContent).toContain('Question 2?');
    expect((p.page().querySelector('details.kw-ov-rest') as HTMLDetailsElement).open).toBe(true);
    const reads = p.calls.filter((c) => c.key === 'server.overview').length;
    const link = p.page().querySelector('a[href="#/roadmap/w"]') as HTMLElement;
    link.focus();
    p.dom.window.dispatchEvent(new p.dom.window.Event('hashchange'));
    await tick();
    expect(p.d.activeElement!.getAttribute('href')).toBe('#/roadmap/w');
    expect(p.calls.filter((c) => c.key === 'server.overview')).toHaveLength(reads); // used again for 20 seconds
  });
});

describe('the overview with company work only', () => {
  it('asks for company work, keeps the choice in this browser, and says what is filtered', async () => {
    const p = await open(plain);
    expect(p.seen()).toContain('Secret');
    p.press('Company work only');
    await tick();
    expect(p.calls.filter((c) => c.key === 'server.overview').map((c) => c.body.company)).toEqual([false, true]);
    expect(p.dom.window.localStorage.getItem('kim.overviewView')).toBe('company');
    expect(p.seen()).not.toContain('Secret');
    for (const x of ['Some rows are not shown, because they are personal or their roadmap is not known.', 'Only this page is filtered. The pages behind the links show all work.', 'It has reservations or requests that are not shown here.', 'kim overview --company']) expect(p.page().textContent).toContain(x);
    const again = await open(plain, '#/overview', { 'kim.overviewView': 'company' });
    expect(again.calls.filter((c) => c.key === 'server.overview').map((c) => c.body.company)).toEqual([true]);
  });

  it('the number of open questions in the menu and in the tab is off the screen, and comes back on the other pages', async () => {
    const p = await open(plain, '#/overview', { 'kim.overviewView': 'company' });
    expect(p.d.body.classList.contains('kw-company')).toBe(true);
    expect(p.d.title).toBe('Overview · KimBiseo');
    await p.go('#/board');
    expect(p.d.body.classList.contains('kw-company')).toBe(false);
    expect(p.d.getElementById('nav-badge')!.textContent).toBe('1');
  });

  it('the press takes the personal rows away at once, and an answer to the other choice that comes late is not drawn', async () => {
    let free = () => {};
    const server: Server = { overview: (c) => document_(c) };
    const p = await open(server, '#/overview', { 'kim.overviewView': 'company' });
    server.hold = new Promise((r) => { free = r; });
    p.press('All work'); // this answer is held back
    p.press('Company work only');
    expect(p.seen()).not.toContain('Secret');
    expect(p.page().textContent).toContain('Reading ...');
    delete server.hold;
    free();
    await tick(80);
    expect(p.seen()).not.toContain('Secret');
    p.press('All work');
    await tick();
    expect(p.seen()).toContain('Secret');
    server.hold = new Promise(() => {});
    p.press('Company work only');
    expect(p.seen()).not.toContain('Secret'); // before any answer
  });

  it('coming from another page shows nothing of it while the document is on its way', async () => {
    const server: Server = { overview: (c) => document_(c) };
    const p = await open(server, '#/resources', { 'kim.overviewView': 'company' });
    p.page().textContent = 'Secret of another page';
    server.hold = new Promise(() => {});
    p.dom.window.location.hash = '#/overview';
    await tick();
    expect(p.seen()).not.toContain('Secret');
  });

  it('an error does not bring its words on the screen', async () => {
    const server: Server = { overview: (c) => document_(c) };
    const p = await open(server, '#/overview', { 'kim.overviewView': 'company' });
    server.fail = 'Secret task failed';
    p.dom.window.dispatchEvent(new p.dom.window.Event('hashchange'));
    await tick();
    expect(p.seen()).not.toContain('Secret');
    expect(p.d.getElementById('status')!.textContent).toBe('The server could not be read.');
  });

  it('without the setting it shows nothing and names the file; an unknown group is said without its name', async () => {
    const none = await open({ overview: (c) => document_(c, { ready: false, partial: true, decide: null, roadmaps: null, machines: null }) }, '#/overview', { 'kim.overviewView': 'company' });
    expect(none.page().textContent).toContain('overview.json');
    expect(none.page().querySelector('.kw-ov-pane')).toBeNull();
    const unknown = await open({ overview: (c) => document_(c, { unknownRoadmaps: true }) }, '#/overview', { 'kim.overviewView': 'company' });
    expect(unknown.page().textContent).toContain('A roadmap has an unknown group and is not shown. All work shows which one it is.');
  });
});
