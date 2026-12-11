import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The page run in a DOM with a fake server: routing, the stale-answer guard, question drafts kept across a refresh, answering and sending.

interface Fake {
  asks: any[];
  tasks: Record<string, any>;
  calls: Array<{ op: string; req: any }>;
  delay: Record<string, Promise<void>>; // by task id: a detail that waits for this before it answers
  failOps: Set<string>;
}

const task = (id: string, title: string, state = 'running') => ({ id, title, state, project: 'p', rev: 3 });
const ask = (id: string, taskId: string, kind = 'result_review') => ({ id, taskId, kind, question: 'Which way?', options: kind === 'result_review' ? ['approve', 'changes'] : ['A', 'B'], status: 'open', subject: 'result-review:r1', createdAt: '' });

function boot(fake: Fake, hash = '') {
  const dom = new JSDOM(chatPageHtml('N', 2, 1), {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: `http://page.invalid/${hash}`,
    beforeParse(win) {
      (win as any).fetch = async (path: string, init: { body: string }) => {
        const op = path.split('/').pop() as string;
        const req = JSON.parse(init.body);
        fake.calls.push({ op, req });
        if (fake.failOps.has(op)) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom' } }) };
        let res: unknown = [];
        if (op === 'asks') res = req.taskId ? fake.asks.filter((a) => a.taskId === req.taskId) : fake.asks;
        else if (op === 'find') res = req.states.includes('done') ? [] : Object.values(fake.tasks);
        else if (op === 'get') {
          if (fake.delay[req.id]) await fake.delay[req.id];
          res = fake.tasks[req.id] ?? null;
        } else if (op === 'transition') res = { taskId: req.taskId, state: 'done' };
        else if (op === 'addInbox') res = { ok: true, id: 'i1' };
        return { ok: true, status: 200, json: async () => ({ ok: true, res }) };
      };
    },
  });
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
    dom.window.close();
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
    expect(again.value).toBe('please redo');
    expect(again.hidden).toBe(false);
    dom.window.close();
  });

  it('accepting sends one approve answer for the task revision it read', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    (([...d.querySelectorAll('#questions button')].find((b) => b.textContent === 'Accept')) as HTMLButtonElement).click();
    await tick();
    const t = fake.calls.filter((c) => c.op === 'transition');
    expect(t).toHaveLength(1);
    expect(t[0]!.req).toMatchObject({ taskId: 't1', event: 'answer', rev: 3, evidence: { askId: 'a1', answer: { choice: 'approve' } } });
    dom.window.close();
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
    dom.window.close();
  });

  it('falls back to the board on a malformed hash and keeps the page alive', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/%E0%A4%A';
    await tick();
    expect(d.getElementById('view-board')!.hidden).toBe(false);
    expect(d.getElementById('view-item')!.hidden).toBe(true);
    dom.window.close();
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
    dom.window.close();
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
    expect(fake.calls.filter((c) => c.op === 'addInbox')).toHaveLength(1);
    expect(d.getElementById('note')!.textContent).toBe('Sent');
    dom.window.close();
  });
});
