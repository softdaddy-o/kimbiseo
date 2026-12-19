import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The page run in a DOM with a fake server: routing, the stale-answer guard, question drafts kept across a refresh, answering and sending.

interface Fake {
  asks: any[];
  tasks: Record<string, any>;
  calls: Array<{ op: string; req: any }>;
  delay: Record<string, Promise<void>>; // by task id: a detail that waits for this before it answers
  failOps: Set<string>;
  handIn?: any[];
  runs?: any[];
  thread?: Record<string, any[]>;
  byTask?: Record<string, any[]>;
  artifacts?: Record<string, any[]>; // by task id
  docs?: Record<string, any>; // by artifact id: the answer of server.reportDocument
  todoItems?: any[]; // the answer of ledger.todo (else one item per ask)
  answerTodoRes?: any; // the answer of ledger.answerTodo
}

const task = (id: string, title: string, state = 'running') => ({ id, title, state, project: 'p', rev: 3 });
const ask = (id: string, taskId: string, kind = 'result_review') => ({ id, taskId, kind, decision: kind === 'result_review' ? 'accept-result' : null, question: 'Which way?', options: kind === 'result_review' ? ['approve', 'changes'] : ['A', 'B'], status: 'open', subject: 'result-review:r1', createdAt: '' });

const opened: JSDOM[] = [];
const pageErrors: string[] = [];
afterEach(() => {
  for (const d of opened.splice(0)) d.window.close();
  const errs = pageErrors.splice(0);
  expect(errs).toEqual([]);
});

function boot(fake: Fake, hash = '') {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => pageErrors.push(String(e.message)));
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { server: 1 }), {
    virtualConsole,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: `http://page.invalid/${hash}`,
    beforeParse(win) {
      // jsdom has no layout: scrolling is a no-op here, not a page error
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      (win as any).fetch = async (path: string, init: { body: string }) => {
        const op = path.split('/').pop() as string;
        const req = JSON.parse(init.body);
        fake.calls.push({ op, req });
        if (fake.failOps.has(op)) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom' } }) };
        let res: unknown = [];
        if (op === 'asks') res = req.taskId ? fake.asks.filter((a) => a.taskId === req.taskId) : fake.asks;
        else if (op === 'answerTodo') res = fake.answerTodoRes ?? { ok: true, itemId: req.itemId, taskId: null, state: null, outcome: 'answered' };
        else if (op === 'todo') res = fake.todoItems ?? fake.asks.filter((a) => a.taskId).map((a) => ({ taskId: a.taskId, kind: a.kind === 'result_review' ? 'review' : 'decide' }));
        else if (op === 'find') res = req.states.includes('done') ? [] : Object.values(fake.tasks);
        else if (op === 'get') {
          if (fake.delay[req.id]) await fake.delay[req.id];
          res = fake.tasks[req.id] ?? null;
        } else if (op === 'submitRequests') res = fake.handIn ?? [];
        else if (op === 'active') res = fake.runs ?? [];
        else if (op === 'thread') res = fake.thread?.[req.taskId] ?? [];
        else if (op === 'artifactsList') res = fake.artifacts?.[req.taskId] ?? [];
        else if (op === 'reportDocument') res = fake.docs?.[req.artifactId] ?? { ok: false, reason: 'not-found' };
        else if (op === 'byTask') res = fake.byTask?.[req.taskId] ?? [];
        else if (op === 'transition') res = { ok: true, taskId: req.taskId, state: 'done' };
        else if (op === 'addInbox') res = { ok: true, id: 'i1' };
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
const fresh = (): Fake => ({ asks: [ask('a1', 't1')], tasks: { t1: task('t1', 'First task'), t2: task('t2', 'Second task') }, calls: [], delay: {}, failOps: new Set() });

describe('the chat page in a DOM', () => {
  it('signs in, shows the question card and the badge, and opens the board', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('app')!.hidden).toBe(false);
    expect(d.getElementById('nav-badge')!.textContent).toBe('1');
    expect(d.getElementById('questions')!.textContent).toContain('First task');
    expect(d.getElementById('board')!.textContent).toContain('Second task');
  });

  it('a running task shows who works it: a session, a person, or KimBiseo', async () => {
    const fake = fresh();
    fake.tasks.t3 = task('t3', 'Third task');
    fake.runs = [
      { id: 'r1', taskId: 't1', kind: 'external', claimedBy: 'declared:0f8fad5b-d9cb-469f-a165-70867728950e', workerKind: 'session', workerId: null },
      { id: 'r2', taskId: 't2', kind: 'external', claimedBy: 'coordinator:x', workerKind: 'person', workerId: 'person:Mina' },
      { id: 'r3', taskId: 't3', kind: 'local', claimedBy: null, workerKind: null, workerId: null },
    ];
    const dom = boot(fake);
    await signIn(dom);
    const text = dom.window.document.getElementById('board')!.textContent ?? '';
    expect(text).toContain('by session 0f8fad5b');
    expect(text).toContain('by person:Mina');
    expect(text).toContain('by KimBiseo');
  });

  it('lists only what the ledger gives as ready to hand in, and none when the query is missing', async () => {
    const fake = fresh();
    fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('handin-head')!.hidden).toBe(false);
    expect(d.getElementById('handin')!.textContent).toContain('Change list 123');
    expect(d.getElementById('handin')!.textContent).toContain('rev');
    fake.failOps.add('submitRequests');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.getElementById('handin-head')!.hidden).toBe(true);
    expect(d.getElementById('status')!.textContent).toBe('Connected');
  });

  it('keeps what is typed in a change request across a refresh', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    const change = [...d.querySelectorAll('#questions button')].find((b) => b.textContent === 'Request changes') as HTMLButtonElement;
    change.click();
    const box = d.querySelector('#questions textarea') as HTMLTextAreaElement;
    expect(box.hidden).toBe(false);
    box.value = 'please redo';
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    box.focus();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect((d.querySelector('#questions textarea') as HTMLTextAreaElement).value).toBe('please redo');
    // even when the cards are redrawn (focus elsewhere), the text and the opened box come back
    box.blur();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    const again = d.querySelector('#questions textarea') as HTMLTextAreaElement;
    expect(again).not.toBe(box);
    expect(again.value).toBe('please redo');
    expect(again.hidden).toBe(false);
  });

  it('accepting sends one approve answer for the task revision it read', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    const accept = [...d.querySelectorAll('#questions button')].find((b) => b.textContent === 'Accept') as HTMLButtonElement;
    accept.click();
    accept.click();
    expect(accept.disabled).toBe(true);
    await tick();
    const t = fake.calls.filter((c) => c.op === 'transition');
    expect(t).toHaveLength(1);
    expect(t[0]!.req).toMatchObject({ taskId: 't1', event: 'answer', rev: 3, evidence: { askId: 'a1', answer: { choice: 'approve' } } });
  });

  it('drops a slow answer for an item the user already left', async () => {
    const fake = fresh();
    let release!: () => void;
    fake.delay['t1'] = new Promise<void>((r) => (release = r));
    fake.asks = [];
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick();
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Second task');
    release();
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Second task');
    expect(d.getElementById('item')!.textContent).not.toContain('First task');
  });

  it('shows the written texts of a task with their line breaks and basic marks, and never as markup', async () => {
    const fake = fresh();
    fake.tasks['t2'] = { ...task('t2', 'Second task'), body: { prompt: 'Second task\n\nThe description\nsecond line', purpose: 'Why <b>it</b> matters' } };
    fake.byTask = { t2: [{ id: 'r-abcdef', status: 'ended', outcome: 'result', result: { summary: 'Done.', text: 'Done.\n\n- fixed **three** things\n- left `one`\n\n| a | b |\n|---|---|\n| 1 | 2 |' } }] };
    fake.thread = { t2: [{ seq: 1, at: '2026-12-14T00:00:00.000Z', by: 'user', kind: 'comment', text: 'line one\nline two\nsee [doc](https://x.test/a) <img src=x onerror=alert(1)> [bad](javascript:alert(1))' }] };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    const item = d.getElementById('item')!;
    // the description: the prompt without its repeated title line, with the break kept; a tag in the purpose stays text
    expect(item.textContent).toContain('The description');
    expect(item.innerHTML).toContain('The description<br>second line');
    expect(item.innerHTML).toContain('Why &lt;b&gt;it&lt;/b&gt; matters');
    // the result: the whole text, as a list and a table
    expect(item.querySelectorAll('ul.md-list li')).toHaveLength(2);
    expect(item.querySelector('ul.md-list strong')!.textContent).toBe('three');
    expect(item.querySelector('table.md-table td')!.textContent).toBe('1');
    // the comment: breaks kept, one safe link, no image, no script address
    expect(item.innerHTML).toContain('line one<br>line two<br>see ');
    const links = [...item.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://x.test/a']);
    expect(item.querySelector('img')).toBeNull();
    expect(item.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(item.textContent).toContain('[bad](javascript:alert(1))');
  });

  it('shows the failure of a run as written, not the text of an older field, and cuts a long result card to its first lines', async () => {
    const fake = fresh();
    fake.byTask = { t1: [{ id: 'r-111111', status: 'failed', outcome: null, result: { reason: 'other', detail: 'the build failed\nsee log', text: 'left over text' } }] };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    const item = d.getElementById('item')!;
    expect(item.innerHTML).toContain('Failed: other: the build failed<br>see log');
    expect(item.textContent).not.toContain('left over text');
  });

  it('a task body with a detail and a prompt that is only the title shows the detail once and not the title again', async () => {
    const fake = fresh();
    fake.tasks['t2'] = { ...task('t2', 'Second task'), body: { prompt: 'Second task', detail: 'The **detail** text' } };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    const item = d.getElementById('item')!;
    expect(item.querySelectorAll('strong')).toHaveLength(1);
    expect(item.textContent!.split('Second task').length - 1).toBe(1); // the heading only
  });

  it('shows the priority of the opened task, read only', async () => {
    const fake = fresh();
    fake.tasks['t2'] = { ...fake.tasks['t2'], priority: 730 };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('priority 730');
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(d.getElementById('item')!.textContent).not.toContain('priority');
  });

  it('renames the opened task with the same command as kim task title, keeps the typed text across a refresh, and shows a refusal', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    const rename = [...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement;
    rename.click();
    const input = d.getElementById('item-title-input') as HTMLInputElement;
    expect(input.value).toBe('Second task');
    input.value = 'Better name';
    input.dispatchEvent(new dom.window.Event('input'));
    input.blur();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect((d.getElementById('item-title-input') as HTMLInputElement).value).toBe('Better name'); // a redraw keeps what was typed
    // a refusal (not the owner) is shown and the form stays
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setTitle')) { fake.calls.push({ op: 'setTitle', req: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, res: { ok: false, reason: 'not-owner', state: null, rev: null } }) }; }
      return orig(path, init);
    })((dom.window as any).fetch);
    d.getElementById('item-title-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(60);
    expect(d.getElementById('item-title-form')!.textContent).toContain('Refused: not-owner');
    expect(fake.calls.filter((c) => c.op === 'setTitle').map((c) => [c.req.taskId, c.req.title])).toEqual([['t2', 'Better name']]);
    expect(fake.calls.find((c) => c.op === 'setTitle')!.req.commandId).toMatch(/^web:/);
    // Escape closes the form without a call
    d.getElementById('item-title-input')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    await tick(60);
    expect(d.getElementById('item-title-form')).toBeNull();
    expect(d.querySelector('#item-head h2')!.textContent).toContain('Second task');
  });

  it('edits the description of the opened task with setBody (expect = the stored text), keeps the draft over a refresh, and a stale answer shows the stored text', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    let n = 0;
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setBody')) {
        const req = JSON.parse(init.body);
        fake.calls.push({ op: 'setBody', req });
        const res = ++n === 1 ? { ok: false, reason: 'stale', state: null, rev: null } : { ok: true, taskId: req.taskId, state: 'ready', rev: 2 };
        return { ok: true, status: 200, json: async () => ({ ok: true, res }) };
      }
      return orig(path, init);
    })((dom.window as any).fetch);
    const edit = [...d.querySelectorAll('#item-body button')].find((b) => b.getAttribute('aria-label') === 'Edit task description t2') as HTMLButtonElement;
    expect(edit).toBeDefined();
    edit.click();
    const box = d.querySelector('#item-body textarea') as HTMLTextAreaElement;
    box.value = 'new words';
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect((d.querySelector('#item-body textarea') as HTMLTextAreaElement).value).toBe('new words');
    d.querySelector('#item-body form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    expect(d.querySelector('#item-body form')!.textContent).toContain('Changed meanwhile');
    expect((d.querySelector('#item-body textarea') as HTMLTextAreaElement).value).toBe('new words');
    d.querySelector('#item-body form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    const sent = fake.calls.filter((c) => c.op === 'setBody');
    expect(sent).toHaveLength(2);
    expect(sent[0]!.req.taskId).toBe('t2');
    expect(sent[0]!.req.actor).toBe('user');
    expect(sent[0]!.req.description).toBe('new words');
    expect(typeof sent[0]!.req.expect).toBe('string');
    expect(sent[1]!.req.commandId).not.toBe(sent[0]!.req.commandId);
    expect(d.querySelector('#item-body form')).toBeNull();
  });

  it('a refresh while the rename form is open (focus on Save) keeps the form, the typed text and the refusal', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setTitle')) return { ok: true, status: 200, json: async () => ({ ok: true, res: { ok: false, reason: 'not-owner', state: null, rev: null } }) };
      return orig(path, init);
    })((dom.window as any).fetch);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    const input = d.getElementById('item-title-input') as HTMLInputElement;
    input.value = 'Typed';
    input.dispatchEvent(new dom.window.Event('input'));
    const save = d.querySelector('#item-title-form button[type="submit"]') as HTMLButtonElement;
    save.focus();
    d.getElementById('item-title-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(60);
    const form = d.getElementById('item-title-form');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect(d.getElementById('item-title-form')).toBe(form); // not redrawn
    expect((d.getElementById('item-title-input') as HTMLInputElement).value).toBe('Typed');
    expect(d.getElementById('item-title-form')!.textContent).toContain('Refused: not-owner');
  });

  it('a rename form left open ends when another task is shown, so coming back shows the task again', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    expect(d.getElementById('item-title-form')).not.toBeNull();
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Second task');
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(d.getElementById('item-title-form')).toBeNull();
    expect(d.querySelector('#item-head h2')!.textContent).toContain('First task');
    expect(d.getElementById('item')!.textContent).toContain('State: ');
  });

  it('while the rename form is open the rest of the task page still updates', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    const form = d.getElementById('item-title-form');
    expect(d.getElementById('item')!.textContent).not.toContain('priority 640');
    fake.tasks['t1'] = { ...fake.tasks['t1'], priority: 640 };
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect(d.getElementById('item-title-form')).toBe(form);
    expect(d.getElementById('item')!.textContent).toContain('priority 640');
    expect(d.querySelectorAll('#item-head').length).toBe(1);
  });

  it('a rename that the ledger accepts closes the form and shows the new title', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setTitle')) { const req = JSON.parse(init.body); fake.tasks[req.taskId] = { ...fake.tasks[req.taskId], title: req.title }; return { ok: true, status: 200, json: async () => ({ ok: true, res: { ok: true, taskId: req.taskId, state: 'running', rev: 3, transitionSeq: 9, title: { from: 'First task', to: req.title } } }) }; }
      return orig(path, init);
    })((dom.window as any).fetch);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    (d.getElementById('item-title-input') as HTMLInputElement).value = '  Clear name  ';
    d.getElementById('item-title-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    expect(d.getElementById('item-title-form')).toBeNull();
    expect(d.querySelector('#item-head h2')!.textContent).toContain('Clear name');
  });

  it('shows the wake of a task as kim wake does, on the board card and in the opened task, read only', async () => {
    const fake = fresh();
    const at = new Date(2030, 1, 1, 9, 0, 0).toISOString();
    fake.tasks['t2'] = { ...fake.tasks['t2'], wakeAt: at, wakeEverySec: 86400, wakeNote: 'check the build' };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('board')!.textContent).toContain('wake 2030-02-01 09:00 every 1d');
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Wake: 2030-02-01 09:00 every 1d - check the build');
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(d.getElementById('item')!.textContent).not.toContain('Wake:');
  });

  it('falls back to the board on a malformed hash and keeps the page alive', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick();
    expect(d.getElementById('view-item')!.hidden).toBe(false);
    dom.window.location.hash = '#/item/%E0%A4%A';
    await tick();
    expect(d.getElementById('view-board')!.hidden).toBe(false);
    expect(d.getElementById('view-item')!.hidden).toBe(true);
  });

  it('a failing server shows the error and does not crash the page', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    fake.failOps.add('find');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    const d = dom.window.document;
    expect(d.getElementById('status')!.textContent).toBe('boom');
    fake.failOps.clear();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.getElementById('status')!.textContent).toBe('Connected');
  });

  it('sends a chat entry to the inbox and shows the note', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/chat';
    await tick();
    (d.getElementById('text') as HTMLTextAreaElement).value = 'hello';
    d.getElementById('send-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick();
    const sent = fake.calls.filter((c) => c.op === 'addInbox');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.req).toMatchObject({ text: 'hello', channel: 'cli', by: 'user' });
    expect(d.getElementById('note')!.textContent).toBe('Sent');
  });

  describe('attached reports', () => {
    const art = (id: string, extra: any = {}) => ({ id, taskId: 't1', projectId: null, runId: null, kind: 'report', path: 'report:t1/' + id + '.md', hash: 'h', meta: { title: 'Title of ' + id, format: 'md', bytes: 2048 }, registeredAt: '2029-06-10T12:00:00.000Z', ...extra });
    const doc = (o: any = {}) => ({ ok: true, artifactId: 'r1', taskId: 't1', name: 'design.md', title: 'The design', format: 'md', bytes: 40, hash: 'h', hashOk: true, registeredAt: '2029-06-10T12:00:00.000Z', by: 'session:abc', text: '# Heading\n\n- one\n- two\n\n<img src=x onerror=alert(1)>', ...o });

    it('lists the attached reports of a task with a link that opens them, apart from the other files', async () => {
      const fake = fresh();
      fake.artifacts = { t1: [art('r1'), { id: 'x1', taskId: 't1', runId: null, kind: 'log', path: 'out.log', meta: {}, registeredAt: '' }, { ...art('r2'), path: 'elsewhere/r2.md' }] };
      const dom = boot(fake, '#/item/t1');
      await signIn(dom);
      const d = dom.window.document;
      const links = Array.from(d.querySelectorAll('#item a')).filter((a) => (a as HTMLAnchorElement).getAttribute('href')!.startsWith('#/doc/'));
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Title of r1', '#/doc/t1/r1']]);
      expect(d.getElementById('item')!.textContent).toContain('out.log');
      expect(d.getElementById('item')!.textContent).toContain('2.0 KB');
    });

    it('opens a markdown report as formatted text, and never as markup', async () => {
      const fake = fresh();
      fake.docs = { r1: doc() };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const d = dom.window.document;
      expect(d.getElementById('view-doc')!.hidden).toBe(false);
      expect(d.getElementById('view-item')!.hidden).toBe(true);
      const box = d.getElementById('doc')!;
      expect(box.querySelector('h2')!.textContent).toBe('The design');
      expect(box.querySelectorAll('li').length).toBe(2);
      expect(box.querySelector('img')).toBeNull();
      expect(box.textContent).toContain('<img src=x onerror=alert(1)>');
      expect(box.querySelector('a.back')!.getAttribute('href')).toBe('#/item/t1');
      expect(fake.calls.filter((c) => c.op === 'reportDocument')[0]!.req).toEqual({ taskId: 't1', artifactId: 'r1' });
    });

    it('shows an html report rebuilt from a short list of elements: no script, style, frame, handler or unsafe link reaches the page', async () => {
      const fake = fresh();
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text: '<html><head><style>p{color:red}</style><script>window.hacked=1</script></head><body><div onclick="window.hacked=2"><h1 id="x">Hello</h1><p style="color:red">world <a href="javascript:window.hacked=3">bad</a> <a href="https://ok.invalid/p" onclick="window.hacked=4">good</a></p><table><tr><th>A</th><td>1</td></tr></table></div><iframe src="http://x.invalid"></iframe><img src="http://x.invalid/i.png"><svg><script>window.hacked=5</script></svg></body></html>' }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const d = dom.window.document;
      const box = d.getElementById('doc')!;
      const out = box.querySelector('.htmldoc')!;
      expect(out.querySelector('script, style, iframe, img, div')).toBeNull();
      expect(out.querySelector('svg')!.childNodes.length).toBe(0);
      expect(out.querySelector('h1')!.textContent).toBe('Hello');
      expect(out.querySelector('h1')!.getAttribute('id')).toBeNull();
      expect(out.querySelector('p')!.getAttribute('style')).toBeNull();
      expect(out.querySelector('table th')!.textContent).toBe('A');
      const links = Array.from(out.querySelectorAll('a'));
      expect(links.map((a) => a.getAttribute('href'))).toEqual([null, 'https://ok.invalid/p']);
      expect(links[1]!.getAttribute('rel')).toBe('noopener noreferrer');
      expect(links.every((a) => a.getAttribute('onclick') === null)).toBe(true);
      expect(out.textContent).not.toContain('hacked');
      expect(out.textContent).not.toContain('color:red');
      expect((dom.window as any).hacked).toBeUndefined();
    });

    it('shows an embedded raster image of an html report (data: png/jpeg/gif/webp) and nothing else that loads', async () => {
      const png = 'data:image/png;base64,iVBORw0KGgo=';
      const jpg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
      const html = '<body><p>shots</p><img src="' + png + '" alt="a shot" onerror="window.hacked=1" style="position:fixed"><img src="' + jpg + '">'
        + '<img src="https://x.invalid/i.png"><img src="//x.invalid/i.png"><img src="shot.png"><img src="javascript:window.hacked=2"><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">'
        + '<img src="data:image/JPG;base64,/9j/\n4AAQ">'
        + '<img src="data:text/html;base64,PGI+"><img src="data:image/png;base64,AA" srcset="https://x.invalid/a.png 2x"><picture><source srcset="https://x.invalid/b.png"><img src="https://x.invalid/c.png"></picture></body>';
      const fake = fresh();
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text: html }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const out = dom.window.document.querySelector('#doc .htmldoc')!;
      const imgs = Array.from(out.querySelectorAll('img'));
      expect(imgs.map((i) => i.getAttribute('src'))).toEqual([png, jpg, 'data:image/JPG;base64,/9j/4AAQ', 'data:image/png;base64,AA']);
      expect(imgs[0]!.getAttribute('alt')).toBe('a shot');
      for (const i of imgs) expect(i.getAttributeNames().filter((n) => !['src', 'alt', 'loading'].includes(n))).toEqual([]);
      expect(out.querySelector('source, picture')).toBeNull();
      expect((dom.window as any).hacked).toBeUndefined();
    });

    it('redraws the inline svg diagrams of the real review report (anonymised text) with the viewer theme and nothing unsafe', async () => {
      const fake = fresh();
      const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'report-with-diagrams.html'), 'utf8');
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const out = dom.window.document.querySelector('#doc .htmldoc')!;
      const svgs = Array.from(out.querySelectorAll('svg'));
      expect(svgs).toHaveLength(10);
      expect(out.querySelectorAll('svg text').length).toBe(205);
      expect(out.querySelectorAll('svg line, svg path, svg rect').length).toBe(123 + 100 + 78);
      expect(out.querySelector('style, script, foreignObject')).toBeNull();
      expect(svgs[0]!.getAttribute('viewBox')).toBe('0 0 940 676');
      // the report's class rules became attributes with the viewer's colours
      const bold = out.querySelector('svg text[font-weight="bold"]')!;
      expect(bold.getAttribute('fill')).toBe('var(--fg)');
      expect(bold.getAttribute('class')).toBeNull();
      const arrow = out.querySelector('svg path[fill="var(--accent)"]');
      expect(arrow).not.toBeNull();
      expect(out.querySelector('svg line[stroke="var(--accent)"]')!.getAttribute('fill')).toBe('none');
      for (const e of Array.from(out.querySelectorAll('svg, svg *'))) {
        for (const a of Array.from(e.attributes)) {
          expect(a.name.startsWith('on')).toBe(false);
          expect(['class', 'style', 'href', 'xlink:href']).not.toContain(a.name);
          expect(a.value).not.toMatch(/url\(|javascript|expression/i);
        }
      }
      expect(Array.from(out.querySelectorAll('svg text')).some((t) => /^t\d+$/.test(t.textContent ?? ''))).toBe(true);
    });

    it('keeps no script, handler, external reference, foreignObject, image or unknown colour name in an svg', async () => {
      const fake = fresh();
      const svg =
        '<svg viewBox="0 0 10 10" width="500" onload="window.hacked=1" style="position:fixed"><script>window.hacked=2</script><style>.a{fill:var(--fg);stroke:url(javascript:1);font:bold 12px x}.b{fill:var(--nope)}</style>' +
        '<foreignObject><div>html</div></foreignObject><image href="http://x.invalid/i.png"/><a href="javascript:window.hacked=3"><rect x="9" y="9" width="1" height="1"/></a><rect class="a" x="1" y="1" width="5" height="5" onclick="window.hacked=4" fill="url(http://x.invalid/f)"/>' +
        '<use href="#x"/><g><circle class="b" cx="5" cy="5" r="2" fill="red"/><text x="1" y="2" onmouseover="window.hacked=5">hi<tspan>there</tspan><script>window.hacked=6</script></text></g>' +
        '<marker id="m" markerWidth="4"><path d="M0 0 L4 2" marker-end="url(#m)" stroke="url(#evil)"/></marker></svg>';
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text: '<html><body>' + svg + '</body></html>' }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const out = dom.window.document.querySelector('#doc .htmldoc')!;
      expect(out.querySelector('script, foreignObject, image, use, a, div, style')).toBeNull();
      const root = out.querySelector('svg')!;
      expect(root.getAttribute('onload')).toBeNull();
      expect(root.getAttribute('style')).toBeNull();
      expect(root.getAttribute('width')).toBeNull();
      expect(out.querySelectorAll('rect')).toHaveLength(1);
      const rect = out.querySelector('rect')!;
      expect(rect.getAttribute('onclick')).toBeNull();
      expect(rect.getAttribute('fill')).toBe('var(--fg)');
      expect(rect.getAttribute('stroke')).toBeNull();
      expect(rect.getAttribute('font-weight')).toBe('bold');
      const circle = out.querySelector('circle')!;
      expect(circle.getAttribute('fill')).toBe('red');
      expect(out.querySelector('text')!.textContent).toBe('hithere');
      expect(out.querySelector('text')!.getAttribute('onmouseover')).toBeNull();
      expect(out.querySelector('marker')!.getAttribute('id')).toMatch(/^svg0-m$/);
      const path = out.querySelector('path')!;
      expect(path.getAttribute('marker-end')).toBe('url(#svg0-m)');
      expect(path.getAttribute('stroke')).toBeNull();
      expect((dom.window as any).hacked).toBeUndefined();
    });

    it('keeps a drawing in its box and refuses odd var() forms, unclosed comments and wrong rule order', async () => {
      const fake = fresh();
      const svg = '<svg viewBox="0 0 9 9" transform="translate(-900 -900) scale(40)" aria-label="ok label"><style>/* never closed .q{fill:red} .h{fill:var(--surface-2)} .f{fill:var(--fg,red)}</style><rect class="q" width="1" height="1"/></svg>' +
        '<svg viewBox="0 0 9 9"><style>.a{fill:var(--fg)} rect{fill:var(--bad)} .h{fill:var(--surface-2)} .f{fill:var(--fg,red)}</style><rect class="a" width="1" height="1"/><rect class="h" width="1" height="1"/><rect class="f" width="1" height="1"/><svg transform="scale(9)" viewBox="0 0 1 1"/></svg>';
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text: '<html><body>' + svg + '</body></html>' }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const out = dom.window.document.querySelector('#doc .htmldoc')!;
      const svgs = Array.from(out.querySelectorAll('svg'));
      expect(svgs.every((s) => s.getAttribute('transform') === null)).toBe(true);
      expect(svgs[0]!.getAttribute('aria-label')).toBe('ok label');
      const rects = Array.from(out.querySelectorAll('rect'));
      // the unclosed comment hides the rest of the first style: its .q rule (red) never applies, only the tag rule of the other style does
      expect(rects[0]!.getAttribute('fill')).toBe('var(--bad)');
      // class beats tag whatever the order; var() forms outside the table drop the declaration
      expect(rects[1]!.getAttribute('fill')).toBe('var(--fg)');
      expect(rects[2]!.getAttribute('fill')).toBe('var(--bad)');
      expect(rects[3]!.getAttribute('fill')).toBe('var(--bad)');
    });

    it('asks for the text of an open report once, not at each refresh', async () => {
      const fake = fresh();
      fake.docs = { r1: doc() };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      await tick(100);
      dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      await tick(100);
      expect(fake.calls.filter((c) => c.op === 'reportDocument')).toHaveLength(1);
      expect(dom.window.document.querySelector('#doc h2')!.textContent).toBe('The design');
    });

    it('says what is wrong when the stored file changed or cannot be opened', async () => {
      const fake = fresh();
      fake.docs = { r1: doc({ hashOk: false, format: 'txt', text: 'plain text' }), r2: { ok: false, reason: 'missing-file' } };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const d = dom.window.document;
      expect(d.getElementById('doc')!.textContent).toContain('changed after it was attached');
      expect(d.querySelector('#doc pre')!.textContent).toBe('plain text');
      dom.window.location.hash = '#/doc/t1/r2';
      await tick(100);
      expect(d.getElementById('doc')!.textContent).toContain('stored file is gone');
    });
  });
});

describe('the todo page in a DOM', () => {
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, kind: 'decide', actors: ['person:owner'], taskId: 't1', title: 'First task', targets: [], input: { type: 'choice', options: [{ id: 'A', recommended: true }, { id: 'B', recommended: false }] },
    since: '2026-12-10T00:00:00.000Z', priority: 1, origin: { source: 'ask', askId: id.slice(4), askKind: 'decision', ownerKind: 'task', ownerId: 't1', question: 'Which way?', options: ['A', 'B'] },
    dueAt: null, onDue: null, defaultOption: null, reversible: true, ...over,
  });
  const buttons = (d: Document) => [...d.querySelectorAll('#page button')] as HTMLButtonElement[];
  const byText = (d: Document, t: string) => buttons(d).find((b) => (b.textContent ?? '').includes(t))!;

  it('draws the groups and the CLI line, and a reversible answer is one answerTodo call', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1'), item('ask:q2', { kind: 'review', title: 'Second task', taskId: 't2' })];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('nav-todo')!.className).toContain('on');
    expect(d.getElementById('page')!.textContent).toContain('kim todo');
    expect(d.getElementById('page')!.textContent).toContain('2 open, 0 overdue');
    fake.todoItems = [item('ask:q2', { kind: 'review', title: 'Second task', taskId: 't2' })];
    byText(d, 'A (recommended)').click();
    await tick(60);
    const call = fake.calls.find((c) => c.op === 'answerTodo')!;
    expect(call.req).toMatchObject({ commandId: 'todo-answer:ask:q1', itemId: 'ask:q1', choice: 'A', actor: 'user' });
    expect(d.getElementById('page')!.textContent).toContain('1 open');
  });

  it('an irreversible answer needs a second tap; a refusal shows its reason on the item', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1', { reversible: false })];
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    byText(d, 'B').click();
    await tick();
    expect(fake.calls.some((c) => c.op === 'answerTodo')).toBe(false);
    expect(byText(d, 'B').textContent).toContain('Tap again');
    byText(d, 'B').click();
    await tick(60);
    expect(fake.calls.filter((c) => c.op === 'answerTodo')).toHaveLength(1);
    expect(d.getElementById('page')!.textContent).toContain('This item is not open any more.');
  });

  it('the detail of an item, and an id that is not open any more', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1')];
    const dom = boot(fake, '#/todo/ask%3Aq1');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('page')!.textContent).toContain('kim todo show ask:q1');
    expect(d.getElementById('page')!.textContent).toContain('Which way?');
    dom.window.location.hash = '#/todo/ask%3Agone';
    await tick(80);
    expect(d.getElementById('page')!.textContent).toContain('not open any more');
  });

  it('a failed todo read shows no list and no buttons, and the status says the refresh failed', async () => {
    const fake = fresh();
    fake.failOps.add('todo');
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.querySelectorAll('#page button')).toHaveLength(0);
    expect(d.getElementById('status')!.textContent).not.toBe('Connected');
  });

  it('the actor picker: Everyone reads the list of every actor and the CLI line says so; Me goes back', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1')];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(fake.calls.filter((c) => c.op === 'todo' && c.req.actor === 'me').length).toBeGreaterThan(0);
    byText(d, 'Everyone').click();
    await tick(80);
    expect(fake.calls.filter((c) => c.op === 'todo').pop()!.req).toMatchObject({ actor: 'all' });
    expect(d.getElementById('page')!.textContent).toContain('kim todo --actor all');
    expect(byText(d, 'Everyone').getAttribute('aria-pressed')).toBe('true');
    byText(d, 'Me').click();
    await tick(80);
    expect(fake.calls.filter((c) => c.op === 'todo').pop()!.req).toMatchObject({ actor: 'me' });
  });

  it('the disarm timer belongs to the page: leaving the page or opening another item removes it and the arm', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1', { reversible: false }), item('ask:q2', { reversible: false })];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    const setT = dom.window.setTimeout.bind(dom.window);
    // count the timers the page has pending: set minus cleared or fired
    const live = new Set<unknown>();
    (dom.window as any).setTimeout = (fn: () => void, ms: number) => { const id: any = setT(() => { live.delete(id); fn(); }, ms); if (ms >= 5000) live.add(id); return id; };
    const clearT = dom.window.clearTimeout.bind(dom.window);
    (dom.window as any).clearTimeout = (id: unknown) => { live.delete(id); clearT(id as number); };
    byText(d, 'A').click(); // the first tap arms
    await tick();
    expect(live.size).toBe(1);
    dom.window.location.hash = '#/todo/ask%3Aq2'; // another item
    await tick(80);
    expect(live.size).toBe(0);
    dom.window.location.hash = '#/todo';
    await tick(80);
    expect(byText(d, 'A').textContent).not.toContain('Tap again');
    byText(d, 'A').click();
    await tick();
    expect(live.size).toBe(1);
    dom.window.location.hash = '#/board'; // another page
    await tick(80);
    expect(live.size).toBe(0);
    d.getElementById('page')!.textContent = 'MARK';
    await tick(100);
    expect(d.getElementById('page')!.textContent).toBe('MARK'); // nothing draws into the page after it was left
    expect(fake.calls.some((c) => c.op === 'answerTodo')).toBe(false);
  });
});
