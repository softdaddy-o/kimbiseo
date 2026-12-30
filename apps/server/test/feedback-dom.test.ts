// @ts-expect-error jsdom ships no types here
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The page of a feedback request (#/feedback/<id>) in a DOM with a fake server: what the owner sees, writes and sends. How a text is kept is tested in feedback-logic.test.ts.

type Any = any;
const AT = new Date().toISOString();
const opened: JSDOM[] = [];
const errors: string[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.window.close(); expect(errors.splice(0)).toEqual([]); });
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const item = (id: string, o: Any = {}): Any => ({ id, title: `Document ${id}`, summary: null, link: null, questions: [], draft: null, draftAt: null, rev: 0, texts: [], ...o });

async function open(items: Any[], over: Any = {}, hash = '#/feedback/f1') {
  const request: Any = { v: 1, by: 'session:x', state: 'open', title: 'Read these', intro: 'Say what is wrong.', items, closedAt: null, closedBy: null, closeReason: null, ...over };
  const calls: Array<{ op: string; body: Any }> = [];
  const state = { down: false };
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Any) => errors.push(String(e.message)));
  const doc = () => ({ id: 'f1', taskId: '7', at: AT, turn: 'owner', items: items.length, written: items.filter((i) => i.texts.length > 0).length, drafts: 0, request: JSON.parse(JSON.stringify(request)) });
  const answer = (op: string, body: Any): Any => {
    if (op === 'feedback') return body.id === 'f1' ? doc() : null;
    if (op === 'draftFeedback') { const i = items.find((x) => x.id === body.item); i.rev++; i.draft = body.text; return { ok: true, rev: i.rev, at: AT }; }
    if (op === 'sendFeedback') return { ok: true, revs: Object.fromEntries(body.items.map((s: Any) => { const i = items.find((x) => x.id === s.item); i.rev++; i.draft = null; i.texts = [...i.texts, { text: s.text, at: AT }]; return [i.id, i.rev]; })) };
    if (op === 'closeFeedback') { Object.assign(request, { state: 'closed', closedAt: AT, closedBy: 'user' }); return { ok: true, id: 'f1' }; }
    return op === 'counts' ? { rows: [] } : op === 'attention' ? { items: [] } : op === 'ownerCards' ? { cards: {}, notes: [] } : [];
  };
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { server: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${hash}`,
    beforeParse(win: Any) {
      win.scrollTo = () => {}; win.Element.prototype.scrollIntoView = () => {};
      win.fetch = async (path: string, init?: { body?: string }) => {
        const op = path.split('/').pop()!;
        const body = init?.body ? JSON.parse(init.body) : null;
        calls.push({ op, body });
        if (state.down) throw new TypeError('no connection');
        const res = answer(op, body);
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
  const row = (id: string) => d.getElementById(`fb-${id}`)!.closest('li') as HTMLElement;
  const field = (id: string) => d.getElementById(`fb-${id}`) as HTMLTextAreaElement;
  return {
    dom, d, page, row, field, state, items, request,
    writes: () => calls.filter((c) => /Feedback$/.test(c.op)),
    type: (id: string, text: string) => { field(id).value = text; field(id).dispatchEvent(new dom.window.Event('input', { bubbles: true })); },
    button: (label: string, within: Element = page()) => [...within.querySelectorAll('button')].find((b) => b.textContent === label)! as HTMLButtonElement,
    refresh: async () => { dom.window.dispatchEvent(new dom.window.Event('hashchange')); await tick(); },
  };
}

describe('the page of a feedback request', () => {
  it('shows the list with written or not yet, the document, its questions and what was sent; the first one without a text is open', async () => {
    const p = await open([item('1', { texts: [{ text: 'one\ntwo', at: AT }] }), item('2', { summary: 'Short.', link: 'https://docs.example/2', questions: ['Too long?'] }), item('3')]);
    expect([...p.page().querySelectorAll('.kw-fb-list summary')].map((s) => s.textContent)).toEqual(['1. Document 1Written', '2. Document 2Not yet', '3. Document 3Not yet']);
    expect([...p.page().querySelectorAll('.kw-fb-list details')].map((x) => (x as HTMLDetailsElement).open)).toEqual([false, true, false]);
    expect(p.row('1').textContent).toContain('one\ntwo');
    expect(p.row('2').textContent).toContain('Too long?');
    const a = p.row('2').querySelector('a')!;
    expect([a.getAttribute('href'), a.target, a.rel]).toEqual(['https://docs.example/2', '_blank', 'noopener noreferrer']);
    expect(p.page().textContent).toContain('1 of 3 written');
    expect(p.d.getElementById('nav-todo')!.className).toContain('on');
  });

  it('a text sent before on another page is shown as written, with its time', async () => {
    const p = await open([item('1', { sentBefore: { text: 'Too long.', at: AT } }), item('2')]);
    expect(p.row('1').querySelector('summary')!.textContent).toBe('1. Document 1Written');
    for (const x of ['Too long.', 'on another page', 'Add something to it']) expect(p.row('1').textContent).toContain(x);
    expect([...p.page().querySelectorAll('.kw-fb-list details')].map((x) => (x as HTMLDetailsElement).open)).toEqual([false, true]);
  });

  it('a text is sent as typed; the field is empty and the text stands above it', async () => {
    const p = await open([item('1'), item('2')]);
    expect(p.button('Send', p.row('1')).disabled).toBe(true);
    p.type('1', 'too slow <b>');
    expect(p.row('1').textContent).toContain('Not sent');
    p.button('Send', p.row('1')).click(); await tick();
    expect(p.writes()).toMatchObject([{ op: 'sendFeedback', body: { id: 'f1', by: 'user', items: [{ item: '1', text: 'too slow <b>', rev: 0 }] } }]);
    expect(p.field('1').value).toBe('');
    expect(p.row('1').querySelector('.kw-fb-sent')!.textContent).toBe('too slow <b>');
    expect(p.row('1').textContent).toContain('Add something to it');
    expect(p.page().textContent).toContain('Sent: 1');
  });

  it('all typed texts go in one sending', async () => {
    const p = await open([item('1'), item('2'), item('3')]);
    p.type('1', 'a');
    expect(p.button('Send all (1)').hidden).toBe(true);
    p.type('3', 'c');
    p.button('Send all (2)').click(); await tick();
    expect(p.writes()).toHaveLength(1);
    expect(p.writes()[0]!.body.items.map((i: Any) => i.item)).toEqual(['1', '3']);
  });

  it('a read of the page, one that fails too, leaves the field, its words and the focus where they are', async () => {
    const p = await open([item('1'), item('2')]);
    const node = p.field('1'); node.focus();
    p.type('1', 'half a sent');
    await p.refresh();
    p.state.down = true; await p.refresh();
    expect(p.field('1')).toBe(node);
    expect([node.value, p.d.activeElement === node]).toEqual(['half a sent', true]);
  });

  it('what was typed comes back after a restart, with its place open', async () => {
    const p = await open([item('1'), item('2'), item('3', { draft: 'from the phone', draftAt: AT, rev: 1 })]);
    expect(p.field('3').value).toBe('from the phone');
    expect((p.row('3').querySelector('details') as HTMLDetailsElement).open).toBe(true);
    expect(p.row('3').textContent).toContain('not sent yet');
  });

  it('two texts of one document are both shown, and one is chosen', async () => {
    const p = await open([item('1')]);
    p.type('1', 'desk');
    Object.assign(p.items[0], { draft: 'phone', rev: 1 });
    await p.refresh();
    expect(p.row('1').textContent).toContain('Another device has a different text');
    expect(p.row('1').querySelector('.kw-fb-other')!.textContent).toContain('phone');
    expect(p.button('Send', p.row('1')).disabled).toBe(true);
    p.button('Take the other text', p.row('1')).click();
    expect(p.field('1').value).toBe('phone');
  });

  it('"This is all" needs a second tap, is not offered while words are not sent, and the closed page takes no words', async () => {
    const p = await open([item('1'), item('2')]); // also without any text: the owner may want to write nothing
    p.type('2', 'x');
    expect(p.button('This is all').hidden).toBe(true);
    p.type('2', '');
    p.button('This is all').click(); await tick();
    expect(p.writes().filter((c) => c.op === 'closeFeedback')).toHaveLength(0);
    p.button('Tap again to confirm: This is all').click(); await tick();
    expect(p.writes().filter((c) => c.op === 'closeFeedback')).toHaveLength(1);
    expect(p.page().textContent).toContain('This request is closed since');
    expect(p.field('2').hidden && p.field('2').readOnly).toBe(true);
    expect((p.page().querySelector('.kw-fb-bar') as HTMLElement).hidden).toBe(true);
  });

  it('an unknown request is named as such; signing out leaves no typed word in the browser', async () => {
    const none = await open([item('1')], {}, '#/feedback/other');
    expect(none.page().textContent).toBe('There is no such feedback request.');
    const p = await open([item('1')]);
    p.type('1', 'secret');
    const kept = () => Object.keys(p.dom.window.localStorage).concat(Object.keys(p.dom.window.sessionStorage)).filter((k) => k.startsWith('kim.feedback:'));
    expect(kept()).toHaveLength(1);
    (p.d.getElementById('forget') as HTMLElement).click(); await tick();
    expect(kept()).toEqual([]);
  });
});
