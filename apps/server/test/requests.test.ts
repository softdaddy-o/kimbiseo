import { readFileSync } from 'node:fs';
// @ts-expect-error jsdom comes without types
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';
import { EVENTS, renderTables, STATES, TABLE } from './request-table.js';
import type { Event as Ev, State } from './request-table.js';

// Every cell of the tables in docs/architecture/web-requests.md, run in the page itself: on the question cards of the board and on the to-do page. The state is brought about with
// the hands of the reader and the answers of the server, and it is read off the page.

const WORDS = 'my words';
const CLOSED = 'This item was closed before, so this press was not stored.';
type Res = { ok: boolean; [k: string]: unknown };
interface Sending { id: string; req: any; answer(res: Res): void; away(): void; cut(): void; fail(): void }
type Surface = 'question cards' | 'to-do page';

const opened: any[] = [];
const pageErrors: string[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.window.close(); expect(pageErrors.splice(0)).toEqual([]); });
const tick = (ms = 8) => new Promise((r) => setTimeout(r, ms));

class Page {
  sent: Sending[] = [];
  open = true; // the item is open in the ledger
  down = false; // reads fail
  held: Array<() => void> | null = null; // reads wait
  late: Array<() => void> = []; // the 30 second timers
  dom!: any;
  constructor(readonly surface: Surface, readonly twoTaps = false) {}

  private read(op: string, req: any): unknown {
    const ask = { id: 'a1', taskId: 't1', kind: 'direction', decision: null, question: 'Which way?', options: ['A', 'B'], recommend: null, subject: 's', createdAt: '' };
    if (op === 'asks') return req.status === 'open' ? (this.open ? [{ ...ask, status: 'open' }] : []) : [this.open ? { ...ask, status: 'open' } : { ...ask, status: 'answered', answer: { choice: 'B' } }];
    if (op === 'todo') return this.open ? [{ id: 'ask:a1', kind: 'decide', actors: ['user'], taskId: 't1', projectId: null, title: 'First task', targets: [], since: '2030-01-01T00:00:00.000Z', priority: 0, input: { type: 'choice', options: [{ id: 'A', recommended: false }, { id: 'B', recommended: false }] }, origin: { source: 'ask', askId: 'a1', askKind: 'direction', ownerKind: 'task', ownerId: 't1', question: 'Which way?', options: ['A', 'B'], words: 'question' }, dueAt: null, onDue: null, defaultOption: null, reversible: !this.twoTaps }] : [];
    if (op === 'get') return { id: 't1', title: 'First task', state: 'waiting', project: 'p', rev: 1 };
    if (op === 'ownerCards') return { cards: {}, notes: [] };
    return [];
  }
  async boot(kept: string | null = null, settings: Record<string, string> = {}) {
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (e: Error) => pageErrors.push(String(e.message)));
    this.dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { server: 1 }), {
      virtualConsole, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${this.home}`,
      beforeParse: (win: any) => {
        if (kept !== null) win.sessionStorage.setItem('kim.answers', kept);
        for (const [k, v] of Object.entries(settings)) win.localStorage.setItem(k, v);
        win.scrollTo = () => {};
        win.Element.prototype.scrollIntoView = () => {};
        const timer = win.setTimeout.bind(win);
        win.setTimeout = (fn: () => void, ms: number) => { if (ms === 30_000) { this.late.push(fn); return 0; } return timer(fn, ms); };
        win.fetch = (path: string, init: { body: string }) => {
          const op = path.split('/').pop()!; const req = JSON.parse(init.body);
          const good = (res: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, res }) });
          const bad = (status: number, message: string) => ({ ok: false, status, json: async () => ({ ok: false, error: { message } }) });
          if (op === 'answerTodo') return new Promise((done, cut) => this.sent.push({ id: req.commandId, req, answer: (res) => done(good(res)), away: () => done(bad(422, 'request invalid: too much')), cut: () => cut(new win.TypeError('Failed to fetch')), fail: () => done(bad(500, 'boom')) }));
          const answer = async () => { if (this.down) throw new win.TypeError('Failed to fetch'); return good(this.read(op, req)); };
          return this.held && op !== 'asks' ? new Promise((r) => this.held!.push(() => r(answer()))) : answer();
        };
      },
    });
    opened.push(this.dom);
    await this.signIn();
  }
  get home() { return this.surface === 'to-do page' ? '#/todo' : '#/board'; }
  get d(): Document { return this.dom.window.document; }
  async signIn() {
    (this.d.getElementById('token') as HTMLInputElement).value = 'tok';
    this.d.getElementById('login-form')!.dispatchEvent(new this.dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(20);
  }
  async refresh() { this.dom.window.dispatchEvent(new this.dom.window.Event('hashchange')); await tick(20); }
  async go(hash: string) { this.dom.window.location.hash = hash; await tick(20); }

  // ---- what the reader sees ----
  private get root() { return this.d.querySelector(this.surface === 'to-do page' ? '#page' : '#questions')!; }
  field() { return this.root.querySelector('textarea') as HTMLTextAreaElement | null; }
  buttons() { return ([...this.root.querySelectorAll('button')] as HTMLButtonElement[]).filter((b) => /^(Tap again to confirm: )?[AB]$/.test(b.textContent!)); }
  option(o: string) { return this.buttons().find((b) => b.textContent!.endsWith(o))!; }
  flash() { return this.d.getElementById('flash')!.textContent!; }
  rows() {
    const box = this.d.getElementById('answers-open')!;
    return box.hidden ? [] : ([...box.children] as HTMLElement[]).map((li) => {
      const b = (t: string) => ([...li.querySelectorAll('button')] as HTMLButtonElement[]).find((x) => x.textContent === t);
      const again = b('Send exactly this again');
      const state: State = li.textContent!.includes('This was not stored.') ? 'refused' : li.textContent!.includes('You typed this') ? 'left' : b('Delete this')!.disabled ? 'resending' : 'unanswered';
      expect(li.textContent).toContain('First task');
      return { state, again, remove: b('Delete this')!, text: li.querySelector('.kw-own-answer')!.textContent! };
    });
  }
  /** The states that the page shows for the item; "nothing" is the empty list. */
  states(): State[] {
    const out: State[] = this.rows().map((r) => r.state);
    const recs = JSON.parse(this.dom.window.sessionStorage.getItem('kim.answers') ?? '{"recs":[]}').recs as Array<{ state: string }>;
    const going = recs.some((r) => r.state === 'sending');
    if (going) out.push('sending');
    const f = this.field();
    if (f) {
      const shut = [f, ...this.buttons()].map((n) => n.disabled);
      if (going || out.includes('resending')) expect(shut).toEqual([true, true, true]);
      else if (shut[0]) { expect(shut).toEqual([true, true, true]); expect(this.flash()).toMatch(/^First task: Stored: /); expect(f.value).toBe(''); out.push('stored'); }
      else {
        expect(shut).toEqual([false, false, false]);
        if (this.buttons().some((b) => b.textContent!.startsWith('Tap again'))) out.push('armed');
        else if (f.value !== '' && !this.rows().some((r) => r.text.includes(f.value))) out.push('draft');
      }
    }
    return out;
  }

  // ---- the hands of the reader ----
  type(text: string) { const f = this.field()!; f.value = text; f.dispatchEvent(new this.dom.window.Event('input', { bubbles: true })); }
  async press(o = 'A') { this.option(o).click(); await tick(); }

  /** A request that got no answer, with an empty field; its sending can still be answered late. */
  async unanswered() { this.type(WORDS); await this.press(); if (this.twoTaps) await this.press(); this.late.pop()!(); await tick(20); this.type(''); }
  async bring(state: State) {
    if (state === 'draft' || state === 'armed' || state === 'sending' || state === 'left') this.type(WORDS);
    if (state === 'armed' || state === 'sending') await this.press();
    if (state === 'left') { this.open = false; await this.refresh(); }
    if (state === 'unanswered' || state === 'resending' || state === 'refused' || state === 'stored') await this.unanswered();
    if (state === 'resending' || state === 'refused' || state === 'stored') { this.rows()[0]!.again!.click(); await tick(); }
    if (state === 'refused') { this.sent.at(-1)!.answer({ ok: false, reason: 'not-your-item' }); await tick(20); }
    if (state === 'stored') { this.held = []; this.sent.at(-1)!.answer({ ok: true, itemId: 'ask:a1', taskId: 't1', state: 'ready', outcome: 'answered' }); await tick(); }
    expect(this.states()).toEqual(state === 'none' ? [] : [state]);
  }
}

const OK: Res = { ok: true, itemId: 'ask:a1', taskId: 't1', state: 'ready', outcome: 'answered' };
const RESULTS: Partial<Record<Ev, Array<[string, (s: Sending, p: Page) => void]>>> = {
  ok: [['', (s) => s.answer(OK)]],
  closed: [['', (s, p) => { p.open = false; p.held = []; s.answer({ ok: false, reason: 'not-open' }); }]], // before the next read, which takes the item away,
  no: [['', (s) => s.answer({ ok: false, reason: 'not-your-item' })]],
  away: [['', (s) => s.away()]],
  lost: [[' (the connection ends)', (s) => s.cut()], [' (the server fails)', (s) => s.fail()], [' (30 seconds)', (_s, p) => p.late.at(-1)?.()]],
};
const LINE: Record<string, RegExp> = {
  stored: /^First task: Stored: A: my words\. Task .*t1: Next$/, closed: new RegExp(`^First task: ${CLOSED} What stands is: B$`), no: /^First task: This item is addressed to someone else\.$/,
  away: /^First task: .*request invalid/, lost: /^First task: No answer came \((the connection ended|boom|nothing for 30 seconds)\)\. .*"Send exactly this again"/,
};

async function run(surface: Surface, event: Ev, state: State, happen?: (s: Sending, p: Page) => void) {
  const cell = TABLE[event][state];
  const p = new Page(surface, state === 'armed');
  await p.boot();
  const results = happen !== undefined;
  // A state without a request: the answer that comes late belongs to one that the reader deleted before.
  const over = results && 'cannot' in cell && state !== 'stored';
  if (over) { await p.unanswered(); p.rows()[0]!.remove.click(); }
  await p.bring(state);
  const calls = p.sent.length; const flash = p.flash(); const before = p.states();
  const first = p.sent[0]?.id;

  if (results) {
    // of two sendings of one request the last one is awaited; in the other states only a late one is left
    happen(state === 'resending' || state === 'sending' ? p.sent.at(-1)! : p.sent[0]!, p);
    await tick(p.held ? 8 : 30);
    // the page then reads the list: "stored" is seen before that, so the read is looked at in its own rows
    if (!('cannot' in cell) && cell.next === 'stored') { expect(p.flash()).toMatch(LINE.stored!); expect(p.states()).toEqual([]); expect(p.field()!.value).toBe(''); expect(p.sent).toHaveLength(calls); return; }
  } else if (event === 'press') { if (p.buttons().length > 0) await p.press(); }
  else if (event === 'type') { if (p.field() && !p.field()!.disabled) p.type('other'); }
  else if (event === 'resend') { p.rows()[0]?.again?.click(); await tick(); }
  else if (event === 'remove') { p.rows()[0]?.remove.click(); await tick(); }
  else if (event === 'open' || event === 'gone') { p.open = event === 'open'; p.held = null; await p.refresh(); }
  else if (event === 'offline' || event === 'online') {
    const waited = p.held !== null; p.held = null; p.down = true;
    await p.refresh();
    expect(p.d.getElementById('status')!.className).toBe('bad');
    if (event === 'online') { p.down = false; p.held = waited ? [] : null; p.dom.window.dispatchEvent(new p.dom.window.Event('online')); await tick(); }
  } else if (event === 'page') {
    const rows = p.rows().map((r) => r.text);
    if (state !== 'stored') p.down = true; // the box needs no connection
    await p.go('#/chat');
    expect(p.rows().map((r) => r.text)).toEqual(rows);
    p.down = false;
    await p.go(p.home);
  } else if (event === 'reload') {
    const kept = p.dom.window.sessionStorage.getItem('kim.answers');
    p.dom.window.close(); p.held = null;
    await p.boot(kept);
  } else if (event === 'close') {
    const e = new p.dom.window.Event('beforeunload', { cancelable: true });
    p.dom.window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(state !== 'none' && state !== 'stored');
    return;
  } else if (event === 'signout') {
    p.d.getElementById('forget')!.click();
    expect(p.d.getElementById('app')!.hidden).toBe(true);
    expect(p.dom.window.sessionStorage.getItem('kim.answers')).toBeNull();
    if (state === 'sending') { p.sent.at(-1)!.answer({ ok: false, reason: 'not-your-item' }); await tick(); await p.signIn(); expect(p.states()).toEqual(['draft']); expect(p.flash()).toMatch(LINE.no!); return; }
    await p.signIn();
  } else if (event === 'other') { p.open = false; await tick(); }

  if ('cannot' in cell) {
    expect(p.states()).toEqual(before);
    expect(p.flash()).toBe(flash);
    expect(p.sent).toHaveLength(calls);
    return;
  }
  const next: State[] = cell.next === 'none' || cell.next === 'ended' ? [] : [cell.next];
  if (event === 'press' && next[0] !== 'sending') next.push('sending'); // a request of its own beside the record
  if (event === 'type' && next[0] !== 'draft' && next[0] !== 'armed') next.push('draft');
  expect(p.states()).toEqual(next);
  if (cell.id) {
    expect(p.sent).toHaveLength(calls + 1);
    if (cell.id === 'same') expect(p.sent.at(-1)!.req).toEqual(p.sent[0]!.req); else expect(p.sent.slice(0, -1).map((s) => s.id)).not.toContain(p.sent.at(-1)!.id);
  } else expect(p.sent).toHaveLength(calls);
  if (cell.says === 'offline') expect(p.d.getElementById('status')!.className).toBe('bad');
  else if (cell.says) expect(p.flash()).toMatch(LINE[cell.says]!);
  else if (results) expect(p.flash()).toBe(flash);
  else if (event === 'press' || event === 'resend') expect(p.flash()).toBe('');
  if (event === 'press' && state === 'unanswered') expect(p.rows()[0]!.again!.disabled).toBe(true); // one request of an item at a time
  else if (first && next.includes('unanswered')) { p.rows()[0]!.again!.click(); expect(p.sent.at(-1)!.id).toBe(first); } // whatever happened, the button sends the first id
}

for (const surface of ['question cards', 'to-do page'] as const) {
  describe(`one answer on the ${surface}`, () => {
    for (const event of Object.keys(EVENTS) as Ev[]) for (const state of Object.keys(STATES) as State[]) {
      if (state === 'armed' && surface === 'question cards') continue; // two taps exist on the to-do page only
      for (const [how, happen] of RESULTS[event] ?? [['', undefined] as const]) {
        if (how === ' (30 seconds)' && state !== 'sending' && state !== 'resending') continue; // nobody waits
        const cell = TABLE[event][state];
        it(`${STATES[state].name} + ${EVENTS[event]}${how} -> ${'cannot' in cell ? 'cannot happen' : cell.next === 'ended' ? 'ended' : STATES[cell.next].name}`, () => run(surface, event, state, happen));
      }
    }
  });
}

describe('the notes of the cells', () => {
  const at = async (surface: Surface, state: State = 'none', twoTaps = false) => { const p = new Page(surface, twoTaps); await p.boot(); if (state !== 'none') await p.bring(state); return p; };
  const both = ['question cards', 'to-do page'] as const;

  it('the document has the tables of request-table.ts', () => {
    const doc = readFileSync(new URL('../../../docs/architecture/web-requests.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(doc).toContain(`-->\n${renderTables()}<!-- end of tables -->`);
  });
  it.each(both)('blanks alone are no draft: not kept, not sent, not shown (%s)', async (surface) => {
    const p = await at(surface, 'draft');
    p.type(' \n ');
    expect(JSON.parse(p.dom.window.sessionStorage.getItem('kim.answers')!).drafts).toEqual({});
    await p.press();
    expect(p.sent[0]!.req).not.toHaveProperty('text');
    p.sent[0]!.answer({ ok: false, reason: 'not-your-item' });
    await tick(20);
    expect(p.field()!.value).toBe('');
  });
  it.each(both)('an answer empties the field only of the words it took; other words stay (%s)', async (surface) => {
    const p = await at(surface, 'unanswered');
    p.type('other');
    p.rows()[0]!.again!.click();
    p.sent.at(-1)!.answer(OK);
    await tick(30);
    expect(p.field()!.value).toBe('other');
    expect(p.rows()).toEqual([]);
  });
  it.each(both)('the same words of an unanswered request in the field: refused, they are a draft and not shown twice (%s)', async (surface) => {
    const p = await at(surface, 'sending');
    p.late.pop()!();
    await tick(20);
    expect(p.field()!.value).toBe(WORDS);
    p.rows()[0]!.again!.click();
    p.sent.at(-1)!.answer({ ok: false, reason: 'not-your-item' });
    await tick(20);
    expect(p.states()).toEqual(['draft']);
  });
  it.each(both)('deleting a request: the words in a field that is drawn stay; of an item that is gone they go too (%s)', async (surface) => {
    for (const gone of [false, true]) {
      const p = await at(surface, 'sending');
      p.late.pop()!();
      await tick(20);
      if (gone) { p.open = false; await p.refresh(); }
      expect(p.rows()).toHaveLength(1); // the words once
      p.rows()[0]!.remove.click();
      expect(p.states()).toEqual(gone ? [] : ['draft']);
    }
  });
  it.each(both)('on its way while the item leaves the list: refused, the words are kept without their item (%s)', async (surface) => {
    const p = await at(surface, 'sending');
    p.open = false;
    await p.refresh();
    p.sent[0]!.answer({ ok: false, reason: 'not-open' });
    await tick(30);
    expect(p.flash()).toMatch(LINE.closed!);
    expect(p.states()).toEqual(['left']);
    expect(p.rows()[0]!.text).toBe(WORDS);
  });
  it.each(both)('two unanswered requests of one item each have their own id and buttons; while one is on its way the other waits (%s)', async (surface) => {
    const p = await at(surface, 'unanswered');
    p.type('other');
    await p.press('B');
    p.late.pop()!();
    await tick(20);
    p.type('');
    expect(p.rows().map((r) => [r.state, r.text])).toEqual([['unanswered', 'A: my words'], ['unanswered', 'B: other']]);
    p.rows()[1]!.again!.click();
    expect(p.rows().map((r) => r.again!.disabled)).toEqual([true, true]);
    expect(p.sent.at(-1)!.req).toEqual(p.sent[1]!.req);
    p.open = false;
    p.sent.at(-1)!.answer(OK);
    await tick(30);
    expect(p.rows().map((r) => r.text)).toEqual(['A: my words']);
    p.rows()[0]!.again!.click(); // also when its item is gone
    expect(p.sent.at(-1)!.req).toEqual(p.sent[0]!.req);
  });
  it('the first tap: without words it ends in nothing, another button starts it anew, and the second tap sends what the field holds then', async () => {
    const p = await at('to-do page', 'none', true);
    await p.press('A');
    await p.press('B');
    expect(p.sent).toHaveLength(0);
    expect(p.option('B').textContent).toMatch(/^Tap again/);
    expect(p.option('A').textContent).toBe('A');
    p.type('changed');
    await p.press('B');
    expect(p.sent.map((s) => s.req)).toMatchObject([{ choice: 'B', text: 'changed' }]);
    const q = await at('to-do page', 'none', true);
    await q.press('A');
    q.open = false;
    await q.refresh();
    expect(q.states()).toEqual([]);
  });
  it('the first load after the page before: its settings stay as they are, and the page starts without a draft', async () => {
    const old: Record<string, string> = { 'kim-theme': 'dark', 'kim.roadmapView': '{"groupBy":"track","sort":"order"}', 'kim.reportOpen': '{"x":true}' };
    const p = new Page('question cards');
    await p.boot(null, old);
    expect(p.states()).toEqual([]);
    p.type(WORDS);
    for (const [k, v] of Object.entries(old)) expect(p.dom.window.localStorage.getItem(k)).toBe(v);
  });
  it('a storage that does not work: the page works from memory', async () => {
    const p = await at('question cards');
    const proto = Object.getPrototypeOf(p.dom.window.sessionStorage);
    proto.setItem = () => { throw new Error('denied'); };
    await p.unanswered();
    expect(p.rows().map((r) => r.state)).toEqual(['unanswered']);
  });
});
