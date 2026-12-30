import { readFileSync } from 'node:fs';
// @ts-expect-error jsdom comes without types
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';
import { ENTRY_STATES, entryCell, EVENTS, MARKS, MARK_EVENTS, MARK_TABLE, renderTables, STATES, TABLE } from './request-table.js';
import type { EntryState, Event as Ev, Mark, MarkEvent, State } from './request-table.js';

// Every cell of the tables in docs/architecture/web-requests.md, run in the page itself: on the question cards of the board and on the to-do page, and for the
// entries on a comment, a new request and a title. The state is brought about with
// the hands of the reader and the answers of the server, and it is read off the page.

const WORDS = 'my words';
const CLOSED = 'This item was closed before, so this press was not stored.';
type Res = { ok: boolean; [k: string]: unknown };
interface Sending { id: string; req: any; answer(res: Res): void; away(): void; cut(): void; fail(): void }
type Entry = 'comment' | 'new request' | 'title';
type Surface = 'question cards' | 'to-do page' | Entry;
const ENTRIES: readonly Entry[] = ['comment', 'new request', 'title'];
const DAY = 86_400_000;
type Kept = Record<string, string>;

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
  asks: Array<(stored: boolean | null) => void> = []; // the page asks whether an id is stored
  asked: string[] = [];
  title = 'First task';
  deny: (key: string, value: string) => boolean = () => false; // the storage refuses this value
  dom!: any;
  start: string | null = null; // the page that is opened first; null: the one with the item
  constructor(readonly surface: Surface, readonly twoTaps = false) {}
  get entry() { return (ENTRIES as readonly string[]).includes(this.surface); }
  get item() { return this.surface === 'comment' ? 'comment:t1' : this.surface === 'title' ? 'title:t1' : this.surface === 'new request' ? 'request' : 'ask:a1'; }
  get key() { return `kim.words:${this.entry ? 'text' : 'own'} ${this.item}`; }

  private read(op: string, req: any): unknown {
    const ask = { id: 'a1', taskId: 't1', kind: 'direction', decision: null, question: 'Which way?', options: ['A', 'B'], recommend: null, subject: 's', createdAt: '' };
    if (op === 'asks') return req.status === 'open' ? (this.open ? [{ ...ask, status: 'open' }] : []) : [this.open ? { ...ask, status: 'open' } : { ...ask, status: 'answered', answer: { choice: 'B' } }];
    if (op === 'todo') return this.open ? [{ id: 'ask:a1', kind: 'decide', actors: ['user'], taskId: 't1', projectId: null, title: 'First task', targets: [], since: '2030-01-01T00:00:00.000Z', priority: 0, input: { type: 'choice', options: [{ id: 'A', recommended: false }, { id: 'B', recommended: false }] }, origin: { source: 'ask', askId: 'a1', askKind: 'direction', ownerKind: 'task', ownerId: 't1', question: 'Which way?', options: ['A', 'B'], words: 'question' }, dueAt: null, onDue: null, defaultOption: null, reversible: !this.twoTaps }] : [];
    if (op === 'get') return { id: 't1', title: this.title, state: 'waiting', project: 'p', rev: 1 };
    if (op === 'ownerCards') return { cards: {}, notes: [] };
    if (op === 'threadPage') return { rows: [], total: 0, older: 0, newer: 0 };
    return [];
  }
  /** What the browser has kept, with the token. */
  kept(): Kept { const s = this.dom.window.localStorage; return Object.fromEntries(Array.from({ length: s.length }, (_x, i) => [s.key(i), s.getItem(s.key(i))])); }
  async boot(kept: Kept = {}, old: string | null = null, inTab: Kept = {}) {
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (e: Error) => pageErrors.push(String(e.message)));
    this.dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { server: 1 }), {
      virtualConsole, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${this.start ?? this.home}`,
      beforeParse: (win: any) => {
        if (old !== null) win.sessionStorage.setItem('kim.answers', old);
        for (const [k, v] of Object.entries(kept)) win.localStorage.setItem(k, v);
        for (const [k, v] of Object.entries(inTab)) win.sessionStorage.setItem(k, v);
        const proto = Object.getPrototypeOf(win.localStorage); const set = proto.setItem; const page = this;
        proto.setItem = function (k: string, v: string) { if (page.deny(k, v)) throw new Error('QuotaExceededError'); set.call(this, k, v); };
        win.scrollTo = () => {};
        win.Element.prototype.scrollIntoView = () => {};
        const timer = win.setTimeout.bind(win);
        win.setTimeout = (fn: () => void, ms: number) => { if (ms === 30_000) { this.late.push(fn); return 0; } return timer(fn, ms); };
        win.fetch = (path: string, init: { body: string }) => {
          const op = path.split('/').pop()!; const req = JSON.parse(init.body);
          const good = (res: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, res }) });
          const bad = (status: number, message: string) => ({ ok: false, status, json: async () => ({ ok: false, error: { message } }) });
          if (op === 'commandStored') return new Promise((done) => { this.asked.push(req.commandId); this.asks.push((stored) => done(good({ stored }))); });
          if (['answerTodo', 'addThread', 'addInbox', 'setTitle'].includes(op)) return new Promise((done, cut) => this.sent.push({ id: req.commandId, req, answer: (res) => done(good(res)), away: () => done(bad(422, 'request invalid: too much')), cut: () => cut(new win.TypeError('Failed to fetch')), fail: () => done(bad(500, 'boom')) }));
          const answer = async () => { if (this.down) throw new win.TypeError('Failed to fetch'); return good(this.read(op, req)); };
          return this.held && op !== 'asks' ? new Promise((r) => this.held!.push(() => r(answer()))) : answer();
        };
      },
    });
    opened.push(this.dom);
    if (kept['kim.token'] === undefined) await this.signIn(); else await tick(20);
  }
  get home() { return this.surface === 'to-do page' ? '#/todo' : this.surface === 'question cards' ? '#/board' : this.surface === 'new request' ? '#/chat' : '#/item/t1'; }
  /** The page is loaded again with what the browser has kept. */
  async reload(change: (v: any) => void = () => {}) {
    const kept = this.kept();
    for (const k of Object.keys(kept)) if (/^kim\.(words|sent):/.test(k)) { const v = JSON.parse(kept[k]!); change(v); kept[k] = JSON.stringify(v); }
    this.dom.window.close(); this.held = null;
    await this.boot(kept);
  }
  asksBefore() { const e = new this.dom.window.Event('beforeunload', { cancelable: true }); this.dom.window.dispatchEvent(e); return e.defaultPrevented as boolean; }
  /** Another tab of this browser writes or removes a value. */
  async otherTab(key: string, value: unknown) {
    const newValue = value === null ? null : JSON.stringify(value); const s = this.dom.window.localStorage;
    if (newValue === null) s.removeItem(key); else s.setItem(key, newValue);
    this.dom.window.dispatchEvent(new this.dom.window.StorageEvent('storage', { key, newValue, storageArea: s }));
    await this.refresh();
  }
  async stored(v: boolean | null) { for (const say of this.asks.splice(0)) say(v); await tick(30); }
  get d(): Document { return this.dom.window.document; }
  async signIn() {
    (this.d.getElementById('token') as HTMLInputElement).value = 'tok';
    this.d.getElementById('login-form')!.dispatchEvent(new this.dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(20);
  }
  async refresh() { this.dom.window.dispatchEvent(new this.dom.window.Event('hashchange')); await tick(20); }
  async go(hash: string) { this.dom.window.location.hash = hash; await tick(20); }

  // ---- what the reader sees ----
  private get root() { return this.d.querySelector({ 'to-do page': '#page', 'question cards': '#questions', comment: '#comment-form', 'new request': '#send-form', title: '#item' }[this.surface])!; }
  field() { return this.root.querySelector(this.surface === 'title' ? '#item-title-input' : 'textarea') as HTMLTextAreaElement | null; }
  /** The words in the field that are not only the title that stands. */
  words() { const f = this.field(); return f && !(this.surface === 'title' && f.value === this.title) ? f.value : ''; }
  buttons() { return this.entry ? ([...this.root.querySelectorAll('form button')] as HTMLButtonElement[]).concat(this.surface === 'title' ? [] : [...this.root.querySelectorAll('button')] as HTMLButtonElement[]) : ([...this.root.querySelectorAll('button')] as HTMLButtonElement[]).filter((b) => /^(Tap again to confirm: )?[AB]$/.test(b.textContent!)); }
  option(o: string) { return this.buttons().find((b) => b.textContent!.endsWith(o))!; }
  flash() { return this.d.getElementById('flash')!.textContent!; }
  rows() {
    const box = this.d.getElementById('answers-open')!;
    return box.hidden ? [] : ([...box.children] as HTMLElement[]).map((li) => {
      const b = (t: string) => ([...li.querySelectorAll('button')] as HTMLButtonElement[]).find((x) => x.textContent === t);
      const again = b('Send exactly this again');
      const state: State = li.textContent!.includes('This was not stored.') ? 'refused' : li.textContent!.includes('You typed this for') ? 'left' : li.textContent!.includes('You typed this and') ? 'draft' : (b('Delete this') ?? b('Tap again to confirm: Delete this'))!.disabled ? 'resending' : 'unanswered';
      expect(li.querySelector('.q')!.textContent).toMatch({ comment: /^Comment on .*t1/, title: /^Title of .*t1 First task$/, 'new request': /^New request$/, 'question cards': /First task/, 'to-do page': /First task/ }[this.surface]);
      return { state, again, remove: (b('Delete this') ?? b('Tap again to confirm: Delete this'))!, text: li.querySelector('.kw-own-answer')!.textContent!, all: li.textContent! };
    });
  }
  /** The states that the page shows for the item; "nothing" is the empty list. */
  states(): State[] {
    const out: State[] = this.rows().map((r) => r.state);
    const values = [this.dom.window.localStorage, this.dom.window.sessionStorage].flatMap((s) => Array.from({ length: s.length }, (_x, i) => s.key(i) as string).filter((k) => k.startsWith('kim.sent:')).map((k) => JSON.parse(s.getItem(k)!)));
    const going = values.some((r) => r.state === 'sending');
    if (going) out.push('sending');
    const f = this.field();
    if (f) {
      const shut = [f, ...this.buttons()].map((n) => n.disabled);
      expect(new Set(shut).size).toBe(1); // all or none
      if (going || out.includes('resending')) expect(shut[0]).toBe(true);
      else if (shut[0]) { expect(this.flash()).toMatch(/^First task: Stored: /); expect(f.value).toBe(''); out.push('stored'); }
      else {
        if (this.buttons().some((b) => b.textContent!.startsWith('Tap again'))) out.push('armed');
        else if (this.words() !== '' && !this.rows().some((r) => r.text.includes(f.value))) out.push('draft');
      }
    }
    return out;
  }

  // ---- the hands of the reader ----
  type(text: string) { if (this.surface === 'title' && !this.field()) ([...this.root.querySelectorAll('#item-head button')] as HTMLButtonElement[]).find((b) => b.textContent === 'Rename')!.click(); const f = this.field()!; f.value = text; f.dispatchEvent(new this.dom.window.Event('input', { bubbles: true })); }
  async press(o = 'A') {
    if (this.entry) this.root.querySelector(this.surface === 'title' ? '#item-title-form' : '*')?.closest('form')!.dispatchEvent(new this.dom.window.Event('submit', { cancelable: true, bubbles: true })); else this.option(o).click();
    await tick();
  }
  async remove(n = 0) { this.rows()[n]!.remove.click(); this.rows()[n]!.remove.click(); await tick(); }
  /** A request that was sent twice and refused once; the other sending can still say "stored". */
  async twice() { this.type(WORDS); await this.press(); if (this.twoTaps) await this.press(); this.late.pop()!(); await tick(20); this.rows()[0]!.again!.click(); this.sent.at(-1)!.answer({ ok: false, reason: 'not-your-item' }); await tick(20); this.type(''); expect(this.states()).toEqual([]); }

  /** A request that got no answer, with an empty field; its sending can still be answered late. */
  async unanswered() { this.type(WORDS); await this.press(); if (this.twoTaps) await this.press(); this.late.pop()!(); await tick(20); if (!this.entry) this.type(''); }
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
/** The line at the top. Asked by its id a stored request has no state of the task to tell. */
const LINE: Record<string, RegExp> = {
  stored: /First task: Stored: A: my words(\. Task .*t1: Next)?$|^(Comment on .*t1( First task)?|Title of .*t1 First task|New request): Stored: my words$/, closed: new RegExp(`^First task: ${CLOSED} What stands is: B$`), no: /: This item is addressed to someone else\.$/,
  away: /: .*request invalid/, lost: /: No answer came \((the connection ended|boom|nothing for 30 seconds)\)\. .*"Send exactly this again"/,
};

async function run(surface: Surface, event: Ev, state: State, happen?: (s: Sending, p: Page) => void) {
  const p = new Page(surface, state === 'armed');
  const cell = p.entry ? entryCell(event, state as EntryState) : TABLE[event][state];
  await p.boot();
  const results = happen !== undefined;
  // A state without a request: the answer that comes late belongs to one that the reader deleted before.
  const over = results && 'cannot' in cell && state !== 'stored';
  if (over) { await p.unanswered(); await p.remove(); }
  const lateOk = (event === 'ok' || event === 'there') && !('cannot' in cell) && ['none', 'draft', 'armed', 'left'].includes(state);
  if (lateOk) await p.twice();
  await p.bring(state);
  p.asked.length = 0;
  const calls = p.sent.length; const flash = p.flash(); const before = p.states();
  const first = p.sent[0]?.id;

  if (event === 'there' || event === 'absent') {
    if ('cannot' in cell && state !== 'stored') expect(p.asks).toHaveLength(0); // no request to ask about; for "stored" one was asked before, and its answer comes too late
    await p.stored(event === 'there');
    if (!('cannot' in cell) && event === 'there') { expect(p.flash()).toMatch(LINE.stored!); p.held = null; await p.refresh(); expect(p.states()).toEqual([]); expect(p.sent).toHaveLength(calls); return; }
    if (state === 'unanswered') expect(p.rows()[0]!.all).toMatch(/KimBiseo looked at \d{4}-\d\d-\d\d \d\d:\d\d: this is not stored so far\./);
  } else if (results) {
    // of two sendings of one request the last one is awaited; in the other states only a late one is left
    happen(state === 'resending' || state === 'sending' ? p.sent.at(-1)! : p.sent[0]!, p);
    await tick(p.held ? 8 : 30);
    // the page then reads the list: "stored" is seen before that, so the read is looked at in its own rows
    if (!('cannot' in cell) && cell.next === 'stored') { expect(p.flash()).toMatch(LINE.stored!); expect(p.states()).toEqual([]); expect(p.words()).toBe(''); expect(p.sent).toHaveLength(calls); return; }
  } else if (event === 'press') { if (p.entry && state !== 'none' && p.words() === '') p.type('other'); if (p.buttons().length > 0) await p.press(); }
  else if (event === 'type') { if (p.surface === 'title' || (p.field() && !p.field()!.disabled)) { if (!p.field()?.disabled) p.type('other'); } }
  else if (event === 'resend') { p.rows()[0]?.again?.click(); await tick(); }
  else if (event === 'remove') { if (p.rows().length > 0) await p.remove(); }
  else if (event === 'open' || event === 'gone') { p.open = event === 'open'; p.held = null; await p.refresh(); }
  else if (event === 'offline' || event === 'online') {
    const waited = p.held !== null; p.held = null; p.down = true;
    await p.refresh();
    expect(p.d.getElementById('status')!.className).toBe('bad');
    if (event === 'online') { p.down = false; p.held = waited ? [] : null; p.dom.window.dispatchEvent(new p.dom.window.Event('online')); await tick(); }
  } else if (event === 'page') {
    const rows = p.rows().map((r) => r.text);
    if (state !== 'stored') p.down = true; // the box needs no connection
    await p.go(p.surface === 'new request' ? '#/board' : '#/chat');
    expect(p.rows().map((r) => r.text)).toEqual(rows);
    p.down = false;
    await p.go(p.home);
  } else if (event === 'reload' || event === 'close') {
    expect(p.asksBefore()).toBe(false); // everything is kept: nothing to ask
    await p.reload();
  } else if (event === 'expired') {
    await p.reload((v) => { v.at -= 31 * DAY; });
  } else if (event === 'tab') {
    if (state === 'none') await p.otherTab(p.key, { v: 2, item: { id: p.item, title: 'x', entry: p.entry }, field: p.entry ? 'text' : 'own', text: WORDS, at: Date.now() });
    else if (state === 'sending') await p.otherTab(p.key, null);
    else if (state === 'resending') await p.otherTab(`kim.sent:${first}`, null);
    else { p.held = null; await p.otherTab('kim.words:text comment:t9', { v: 2, item: { id: 'comment:t9', title: 'x', entry: true }, field: 'text', text: 'there', at: Date.now() }); if (state === 'stored') { expect(p.states()).toEqual([]); return; } } // the read ends "stored"
  } else if (event === 'signout') {
    p.d.getElementById('forget')!.click();
    expect(p.d.getElementById('app')!.hidden).toBe(true);
    expect(Object.keys(p.kept()).filter((k) => /^kim\.(words|sent):/.test(k))).toEqual([]);
    if (state === 'sending') { p.sent.at(-1)!.answer({ ok: false, reason: 'not-your-item' }); await tick(); await p.signIn(); expect(p.states()).toEqual(['draft']); expect(p.flash()).toMatch(LINE.no!); return; }
    await p.signIn();
  } else if (event === 'other') { p.open = false; await tick(); }

  if ('cannot' in cell) {
    expect(p.states()).toEqual(before);
    expect(p.flash()).toBe(flash);
    expect(p.sent).toHaveLength(calls);
    return;
  }
  const next: State[] = cell.next === 'none' ? [] : [cell.next];
  if (event === 'press' && cell.id && next[0] !== 'sending') next.push('sending'); // a request of its own beside the record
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
        it(`${STATES[state].name} + ${EVENTS[event]}${how} -> ${'cannot' in cell ? 'cannot happen' : STATES[cell.next].name}`, () => run(surface, event, state, happen));
      }
    }
  });
}

for (const surface of ENTRIES) {
  describe(`one entry: ${surface}`, () => {
    for (const event of Object.keys(EVENTS) as Ev[]) for (const state of ENTRY_STATES) {
      const cell = entryCell(event, state);
      if (event === 'closed' && 'cannot' in cell && state !== 'none' && state !== 'draft') continue; // the ledger never says so (resend-words.test.ts: it stores a comment on a finished task)
      for (const [how, happen] of RESULTS[event] ?? [['', undefined] as const]) {
        if (how === ' (30 seconds)' && state !== 'sending' && state !== 'resending') continue;
        it(`${STATES[state].name} + ${EVENTS[event]}${how} -> ${'cannot' in cell ? 'cannot happen' : STATES[cell.next].name}`, () => run(surface, event, state, happen));
      }
    }
  });
}

describe('kept or not, for each value', () => {
  const LINES: Record<Mark, RegExp | null> = { kept: null, older: /This browser could not keep your last changes\. .*only the text from \d{4}-.* is left\./, unkept: /This browser cannot keep these words\./ };
  const lineOf = (p: Page) => p.d.querySelector('.kw-kept')?.textContent ?? '';
  const wordsKey = (k: string) => k.startsWith('kim.words:');
  /** The storage takes the mark "older" but no new text. */
  const markOnly = (k: string, v: string) => wordsKey(k) && !v.includes('"older":true');
  const draftAt = async (surface: Surface, mark: Mark) => {
    const p = new Page(surface); await p.boot();
    if (mark !== 'unkept') p.type('first text');
    if (mark === 'older') p.deny = markOnly; else if (mark === 'unkept') p.deny = wordsKey;
    if (mark !== 'kept') p.type(WORDS);
    if (LINES[mark]) expect(lineOf(p)).toMatch(LINES[mark]!); else expect(lineOf(p)).toBe('');
    return p;
  };
  for (const surface of ['question cards', 'to-do page', ...ENTRIES] as const) for (const event of Object.keys(MARK_EVENTS) as MarkEvent[]) for (const mark of Object.keys(MARKS) as Mark[]) {
    const cell = MARK_TABLE[event][mark];
    it(`${surface}: a draft that is ${MARKS[mark].name} + ${MARK_EVENTS[event]} -> ${cell.draft}`, async () => {
      const p = await draftAt(surface, mark);
      if (event === 'load') {
        expect(p.asksBefore()).toBe(mark !== 'kept');
        p.deny = () => false;
        await p.reload();
        expect(p.words()).toBe(mark === 'unkept' ? '' : 'first text');
        if (mark === 'older') { expect(lineOf(p)).toMatch(/^This is an earlier text, from .*could not be kept\.$/); await p.refresh(); expect(lineOf(p)).toMatch(/^This is an earlier text/); p.type('first text, longer'); }
        expect(lineOf(p)).toBe('');
        return;
      }
      p.deny = event === 'written' ? () => false : event === 'refused' ? wordsKey : markOnly;
      p.type('newest text');
      expect(p.words()).toBe('newest text');
      if (LINES[cell.draft as Mark]) expect(lineOf(p)).toMatch(LINES[cell.draft as Mark]!); else expect(lineOf(p)).toBe('');
      const value = p.kept()[p.key]; // an older text is never there as if it were the newest
      expect(value === undefined ? null : [JSON.parse(value).text, JSON.parse(value).older === true]).toEqual(cell.draft === 'kept' ? ['newest text', false] : cell.draft === 'older' ? ['first text', true] : null);
    });
    if (cell.request === null) continue;
    it(`${surface}: a request that is ${MARKS[mark].name} + ${MARK_EVENTS[event]} -> ${cell.request}`, async () => {
      const p = new Page(surface); await p.boot();
      const all = () => true;
      if (mark === 'unkept') p.deny = all;
      await p.unanswered();
      const warned = () => /This browser cannot keep these words/.test(p.rows()[0]!.all);
      expect(warned()).toBe(mark === 'unkept');
      const id = p.sent[0]!.id;
      if (event === 'load') {
        expect(p.asksBefore()).toBe(mark === 'unkept');
        p.deny = () => false;
        await p.reload();
        expect(p.states()).toEqual(mark === 'kept' ? ['unanswered'] : []);
        expect(p.words()).toBe(''); // no draft beside a request that says the same, also when that one is lost
        return;
      }
      p.deny = event === 'refused' ? all : () => false;
      p.rows()[0]!.again!.click();
      p.sent.at(-1)!.answer({ ok: false, reason: 'not-your-item' });
      await tick(20);
      expect(p.sent.map((s) => s.id)).toEqual([id, id]); // sent all the same
      expect(p.rows().map((r) => r.state)).toEqual(['refused']);
      expect(warned()).toBe(cell.request === 'unkept');
    });
  }
  it('one value is kept and the next one is not: only that one is lost', async () => {
    const p = new Page('comment'); await p.boot();
    await p.unanswered();
    p.deny = wordsKey;
    p.type('not kept');
    expect(p.rows()[0]!.all).toContain('This browser keeps it until');
    expect(lineOf(p)).toMatch(LINES.unkept!);
    await p.go('#/board'); // its field is out of sight: the box has the words
    expect(p.rows().map((r) => [r.state, r.text])).toEqual([['unanswered', WORDS], ['draft', 'not kept']]);
    p.deny = () => false;
    await p.refresh(); // there is room again
    expect(p.rows().map((r) => r.text)).toEqual([WORDS]);
    expect(p.asksBefore()).toBe(false);
  });
});

describe('the notes of the entries', () => {
  const at = async (surface: Surface, state: State = 'none') => { const p = new Page(surface); await p.boot(); if (state !== 'none') await p.bring(state); return p; };
  it('two unanswered comments on two tasks survive a reload; one is found stored, the other is not', async () => {
    const p = await at('comment', 'unanswered');
    await p.go('#/item/t2');
    expect(p.words()).toBe('');
    p.type('second words'); await p.press(); p.late.pop()!(); await tick(20);
    await p.stored(null);
    await p.reload();
    const text = () => [...p.d.querySelectorAll('#answers-open .kw-own-answer')].map((n) => n.textContent);
    expect(text().sort()).toEqual([WORDS, 'second words']);
    const [a, b] = p.asked.map((id) => p.sent.findIndex((s) => s.id === id));
    expect([a, b].sort()).toEqual([0, 1]);
    p.asks[a === 0 ? 0 : 1]!(true); p.asks[a === 0 ? 1 : 0]!(false); await tick(30);
    expect(text()).toEqual(['second words']);
    expect(p.d.getElementById('answers-open')!.textContent).toContain('this is not stored so far');
    expect(p.flash()).toMatch(/Stored: my words$/);
  });
  it('the results of two requests stand beside each other until the next press', async () => {
    const p = await at('comment', 'sending');
    await p.go('#/item/t2');
    p.type('second words'); await p.press();
    p.sent[0]!.answer({ ok: false, reason: 'not-your-item' }); await tick(20);
    p.sent[1]!.answer(OK); await tick(30);
    expect([...p.d.querySelectorAll('#flash > div')].map((n) => [n.className, /Stored/.test(n.textContent!)])).toEqual([['note bad', false], ['note', true]]);
    await p.go('#/item/t1');
    expect(p.words()).toBe(WORDS); // the refused words are in their field
  });
  it.each([...ENTRIES, 'question cards', 'to-do page'] as const)('KimBiseo opened on another page first: the field takes words, keeps them and sends them (%s)', async (surface) => {
    const p = new Page(surface); p.start = '#/roadmap'; await p.boot();
    await p.go(p.home);
    p.type(WORDS);
    expect(p.kept()[p.key]).toContain(WORDS);
    await p.press();
    expect(p.sent).toHaveLength(1);
    expect(p.states()).toEqual(['sending']);
  });
  it('every task has a draft of its own, also after a reload', async () => {
    const p = await at('comment', 'draft');
    await p.go('#/item/t2');
    expect(p.words()).toBe('');
    p.type('for two');
    await p.go('#/item/t1');
    expect(p.words()).toBe(WORDS);
    await p.reload();
    await p.go('#/item/t2');
    expect(p.words()).toBe('for two');
  });
  it.each(ENTRIES)('words typed after a request without an answer stay when it is found stored (%s)', async (surface) => {
    const p = await at(surface, 'unanswered');
    p.type('other');
    await p.stored(true);
    expect(p.words()).toBe('other');
    expect(p.rows()).toEqual([]);
  });
  it('too long: nothing is sent, the words stay, and the line says why', async () => {
    for (const surface of ['comment', 'new request'] as const) {
      const p = await at(surface); const long = 'x'.repeat(4001);
      p.type(long); await p.press();
      expect(p.sent).toHaveLength(0);
      expect(p.flash()).toMatch(/4001 characters; at most 4000/);
      expect(p.words()).toBe(long);
    }
  });
  it('the box shows the beginning of long words, and all of them after a tap', async () => {
    const p = await at('comment'); const long = 'word '.repeat(100).trim();
    p.type(long); await p.press(); p.late.pop()!(); await tick(20);
    const more = p.d.querySelector('#answers-open details')!;
    expect(more.querySelector('summary')!.textContent).toBe(long.slice(0, 120) + '...');
    expect(more.querySelector('p')!.textContent).toBe(long);
  });
  it('a title that was changed elsewhere: refused, the title that stands is shown, and the next press starts from it', async () => {
    const p = await at('title', 'draft');
    p.title = 'Changed there';
    await p.press();
    expect(p.sent[0]!.req).toMatchObject({ title: WORDS, expect: 'First task' });
    p.sent[0]!.answer({ ok: false, reason: 'stale' }); await tick(30);
    expect(p.words()).toBe(WORDS);
    expect(p.d.getElementById('item-title-form')!.textContent).toContain('The title is now: Changed there');
    await p.press();
    expect(p.sent[1]!.req).toMatchObject({ title: WORDS, expect: 'Changed there' });
    expect(p.sent[1]!.id).not.toBe(p.sent[0]!.id);
  });
  it('a title form with words is open again after another page; Cancel and Escape give the words up', async () => {
    for (const how of ['Cancel', 'Escape']) {
      const p = await at('title', 'draft');
      await p.go('#/board'); await p.go('#/item/t1');
      expect(p.words()).toBe(WORDS);
      if (how === 'Cancel') ([...p.d.querySelectorAll('#item-title-form button')] as HTMLButtonElement[]).find((b) => b.textContent === 'Cancel')!.click();
      else p.field()!.dispatchEvent(new p.dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
      await tick(20);
      expect(p.field()).toBeNull();
      expect(p.kept()[p.key]).toBeUndefined();
    }
  });
  it('sent or deleted in another tab: it goes here too, also from a field that has the focus', async () => {
    const p = await at('comment', 'draft');
    p.field()!.focus();
    await p.otherTab(p.key, null);
    expect(p.words()).toBe('');
    await p.press();
    expect(p.sent).toHaveLength(0);
    const q = await at('comment', 'unanswered');
    await q.otherTab(`kim.sent:${q.sent[0]!.id}`, null);
    expect(q.states()).toEqual([]);
  });
  it('a tab that comes back to the front reads what others did without a message', async () => {
    const p = await at('comment', 'draft');
    p.dom.window.localStorage.removeItem(p.key);
    p.dom.window.document.dispatchEvent(new p.dom.window.Event('visibilitychange')); await tick(20);
    expect(p.states()).toEqual([]);
  });
  it('7 days before its end date a draft out of sight is in the box with the date', async () => {
    const p = await at('comment', 'draft');
    await p.go('#/board');
    expect(p.rows()).toEqual([]);
    await p.reload((v) => { v.at -= 24 * DAY; });
    await p.go('#/board');
    expect(p.rows().map((r) => [r.state, r.text])).toEqual([['draft', WORDS]]);
    expect(p.rows()[0]!.all).toMatch(/This browser keeps it until \d{4}-\d\d-\d\d\./);
  });
  it('"Remember on this device" off: a line says it, and what was kept moves to this tab', async () => {
    const p = await at('comment', 'unanswered');
    p.type('other');
    p.dom.window.localStorage.setItem('kim.token', 'tok');
    p.d.getElementById('login')!.hidden = false;
    const box = p.d.getElementById('remember') as HTMLInputElement;
    box.checked = false; box.dispatchEvent(new p.dom.window.Event('change'));
    expect(p.d.getElementById('remember-note')!.textContent).toMatch(/^This browser keeps words that you did not send\./);
    await p.signIn();
    expect(p.kept()).toEqual({});
    expect(p.dom.window.sessionStorage.length).toBe(2);
    expect(p.rows()[0]!.all).toContain('This is kept in this tab only.');
    expect(p.asksBefore()).toBe(true);
    expect(p.words()).toBe('other');
  });
  it('the value of the page before is taken over once, with the ids, and the ledger is not asked about it', async () => {
    const item = { id: 'ask:a1', title: 'First task', taskId: 't1', kind: 'decide', labels: {} };
    const old = JSON.stringify({ v: 1, drafts: { 'own ask:a1': { item, field: 'own', text: 'old draft' } }, recs: [{ id: 'web:old', item, op: 'answerTodo', body: { actor: 'user', itemId: 'ask:a1', choice: 'A', text: WORDS }, field: 'own', typed: WORDS, shown: 'A: my words', state: 'sending', attempt: 1 }] });
    const p = new Page('question cards'); await p.boot({}, old);
    expect(p.words()).toBe('old draft');
    expect(p.rows().map((r) => [r.state, r.text])).toEqual([['unanswered', 'A: my words']]);
    expect(p.dom.window.sessionStorage.getItem('kim.answers')).toBeNull();
    await p.reload();
    expect(p.asked).toEqual([]);
    p.rows()[0]!.again!.click();
    expect(p.sent.at(-1)!.req).toMatchObject({ commandId: 'web:old', choice: 'A' });
  });
});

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
    expect(p.kept()[p.key]).toBeUndefined();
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
      expect(p.rows()).toHaveLength(1); // the first tap asks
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
    await p.boot(old);
    expect(p.states()).toEqual([]);
    p.type(WORDS);
    for (const [k, v] of Object.entries(old)) expect(p.dom.window.localStorage.getItem(k)).toBe(v);
  });
  it('a storage that does not work: the page works from memory', async () => {
    const p = await at('question cards');
    p.deny = () => true;
    await p.unanswered();
    expect(p.rows().map((r) => r.state)).toEqual(['unanswered']);
  });
});
